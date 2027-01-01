import assert from 'node:assert/strict';
import test from 'node:test';

import { CreateSessionResponse, OperationId, type Session } from '@cloud-swe/protocol';
import { z } from 'zod';

import { readEnv } from '../src/env.ts';
import { putEnvironment, setNetworkSecret, setVariable } from '../src/environments/environments.ts';
import { imageRef } from '../src/harness/entries.ts';
import { fromAgent } from '../src/harness/said.ts';
import { send } from '../src/harness/threads.ts';
import { redactForTrace, startTelemetry, stopTelemetry } from '../src/telemetry.ts';
import { realPng, upload } from './support/images.ts';
import { lifecycleRig } from './support/lifecycle-rig.ts';
import { brokenAnswer, modelAnswer } from './support/model-answer.ts';
import { call, model, runEnded, sandboxSettled, waitFor } from './support/rig.ts';
import { settings, token } from './support/server.ts';

const Value = z.object({
  stringValue: z.string().optional(),
  intValue: z.coerce.number().optional(),
  doubleValue: z.number().optional(),
  arrayValue: z.object({ values: z.array(z.object({ stringValue: z.string() })) }).optional(),
});

const Export = z.object({
  resourceSpans: z.array(
    z.object({
      scopeSpans: z.array(
        z.object({
          spans: z.array(
            z.object({
              name: z.string(),
              traceId: z.string(),
              spanId: z.string(),
              parentSpanId: z.string().optional(),
              status: z.object({ code: z.number().optional(), message: z.string().optional() }),
              attributes: z.array(z.object({ key: z.string(), value: Value })),
            }),
          ),
        }),
      ),
    }),
  ),
});

const Costs = z.object({
  input: z.number(),
  output: z.number(),
  cache_read_input_tokens: z.number(),
  cache_creation_input_tokens: z.number(),
  total: z.number(),
});

type Attribute = string | number | string[] | undefined;

/** Listens where OpenTelemetry sends traces when nothing says otherwise. */
function collector() {
  const bodies: string[] = [];

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 4318,
    async fetch(request) {
      bodies.push(await request.text());

      return Response.json({});
    },
  });

  return {
    url: 'http://127.0.0.1:4318',
    bodies,
    spans: () =>
      bodies
        .flatMap((body) => Export.parse(JSON.parse(body)).resourceSpans)
        .flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans))
        .map(({ attributes, ...span }) => ({
          ...span,
          attributes: Object.fromEntries(
            attributes.map(({ key, value }): [string, Attribute] => [
              key,
              value.stringValue ??
                value.intValue ??
                value.doubleValue ??
                value.arrayValue?.values.map(({ stringValue }) => stringValue),
            ]),
          ),
        })),
    [Symbol.asyncDispose]: () => server.stop(true),
  };
}

type Rig = Pick<Awaited<ReturnType<typeof lifecycleRig>>, 'services'>;

/** Sends traces to `url` as the server's process would, until disposed. */
function tracing(url: string, rig: Rig, more: Record<string, string> = {}) {
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: url, ...more };
  // The exporter reads its address from the process.
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = url;
  startTelemetry(readEnv({ ...settings, DATA_DIR: '/unused', ...env }), rig.services().db);

  return {
    async [Symbol.asyncDispose]() {
      await stopTelemetry();
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    },
  };
}

const MODEL_KEY = 'planted-model-key-value';
const VARIABLE = 'planted "odd"\nvariable-tail';
const NEW_VARIABLE = 'planted-new-variable';
const NETWORK = 'planted-network-value';
const PROVIDER_DETAIL = 'planted-provider-detail';

test('a run is one trace of its wake, model requests and tools, with no secret or image in it', async () => {
  await using collected = collector();
  const picture = realPng(24, 24);
  let cost: Session['usage']['cost'] | undefined;

  {
    await using rig = await lifecycleRig({ ANTHROPIC_API_KEY: MODEL_KEY });
    await using _ = tracing(collected.url, rig, { EVAL_TASK_ID: 'task-7', EVAL_VARIANT: 'idea-1' });
    const { db } = rig.services();
    putEnvironment(db, 'dev');
    setVariable(db, 'dev', 'DATABASE', VARIABLE, { kind: 'client' });
    setNetworkSecret(db, 'dev', 'KEY', { value: NETWORK, hosts: ['api.example.test'], header: 'x-key' });

    const { id } = await rig.create('dev');
    const image = crypto.randomUUID();
    assert.ok((await upload(rig.base(), id, image, picture)).ok);
    // As JSON, which a trace holds as JSON again.
    const print = `echo '${JSON.stringify([MODEL_KEY, VARIABLE, NETWORK])}'; printf '${picture.toString('base64')}'`;

    const answers = [
      () => modelAnswer(model.id, [rig.bash(print), call('read', { path: 'none' })]),
      () => modelAnswer(model.id, [call('set_environment_variable', { name: 'NEW', value: NEW_VARIABLE })]),
      () => brokenAnswer(model.id, PROVIDER_DETAIL),
    ];

    rig.setAnswer(() => answers.shift()?.() ?? modelAnswer(model.id));
    await rig.accepted(await rig.submit(id, { text: `Use ${VARIABLE}`, attachments: [image] }));
    const { run, usage } = await waitFor(() => rig.session(id), runEnded);
    assert.equal(run.kind, 'failed', 'the last answer broke off');
    ({ cost } = usage);
  }

  const spans = collected.spans();
  const [run] = spans.filter(({ name }) => name === 'agent.run');
  assert.ok(run);
  const inRun = spans.filter(({ traceId }) => traceId === run.traceId);
  const named = (name: string) => inRun.filter((span) => span.name === name);

  const chats = named('gen_ai.chat').filter(({ attributes }) => attributes['cloud_swe.purpose'] === 'answer');
  assert.equal(chats.length, 3);
  assert.ok(chats.every(({ parentSpanId }) => parentSpanId === run.spanId));
  const [first, , last] = chats;
  assert.equal(first?.attributes['gen_ai.request.model'], model.id);
  assert.equal(first?.attributes['gen_ai.usage.output_tokens'], 5);
  assert.equal(typeof first?.attributes['cloud_swe.ttft_ms'], 'number');
  assert.ok(last?.status.message, 'an answer that broke off is marked as failed');

  // The chat's own cost, which the app shows, also of the answer that broke off.
  const costs = chats.map(({ attributes }) =>
    Costs.parse(JSON.parse(String(attributes['langfuse.observation.cost_details']))),
  );
  const traced = (kind: keyof z.infer<typeof Costs>) => costs.reduce((sum, one) => sum + one[kind], 0).toFixed(9);
  assert.ok(cost && costs.every(({ total }) => total > 0));
  assert.deepEqual(
    [
      traced('input'),
      traced('output'),
      traced('cache_read_input_tokens'),
      traced('cache_creation_input_tokens'),
      traced('total'),
    ],
    [cost.input, cost.output, cost.cacheRead, cost.cacheWrite, cost.total].map((one) => one.toFixed(9)),
  );

  assert.equal(named('tool.bash')[0]?.parentSpanId, run.spanId);
  assert.equal(named('tool.read')[0]?.parentSpanId, run.spanId);
  assert.ok(spans.some(({ name, attributes }) => name === 'sandbox.wake' && attributes['cloud_swe.wake'] === 'create'));

  assert.equal(run.attributes['cloud_swe.turns'], 2);
  assert.equal(run.attributes['cloud_swe.variant'], 'idea-1');
  assert.deepEqual(run.attributes['langfuse.trace.tags'], ['anthropic', model.id, 'task-7']);

  // The planted values were in what the spans show, and only they are gone.
  assert.equal(run.attributes['langfuse.observation.input'], 'Use [redacted]');
  assert.match(String(named('tool.bash')[0]?.attributes['langfuse.observation.output']), /(?:\[redacted\][\\",]+){2}/);
  assert.ok(spans.every(({ attributes }) => attributes['langfuse.environment'] === 'eval'));
  const sent = collected.bodies.join('\n');
  assert.match(String(named('tool.set_environment_variable')[0]?.attributes['langfuse.observation.input']), /"NEW"/);
  for (const planted of [MODEL_KEY, 'variable-tail', NEW_VARIABLE, NETWORK, PROVIDER_DETAIL])
    assert.ok(!sent.includes(planted), planted);
  assert.ok(!sent.includes(picture.toString('base64').slice(100, 200)), 'image data');
});

test('a message that the server delivers is traced once it runs, not each time it is refused', async () => {
  await using collected = collector();

  {
    await using rig = await lifecycleRig({ DELIVERY_INTERVAL_MS: '100', SANDBOX_STATE_CACHE_MS: '50' });
    await using _ = tracing(collected.url, rig);
    const { id, workspace } = await rig.create();
    const { id: other } = await rig.create();
    await rig.sandbox(workspace.id, '', undefined, 'DELETE');
    let refused = 0;

    rig.setIntercept(({ method }) => {
      if (method !== 'PUT') return undefined;
      refused++;

      return new Response('no', { status: 400 });
    });

    const { db, sessions } = rig.services();
    const said = fromAgent(db, other, 'Hello');
    const operationId = OperationId.parse(crypto.randomUUID());
    send(db, { operationId, from: other, to: id, mode: 'followUp', said, call: null });
    sessions.arrived(id);
    await waitFor(() => refused > 2, Boolean);
    rig.setIntercept(() => undefined);
    await waitFor(
      () => rig.session(id),
      ({ run }) => run.kind === 'completed',
    );
  }

  const runs = collected.spans().filter(({ name }) => name === 'agent.run');
  assert.deepEqual(
    runs.map(({ attributes }) => attributes['cloud_swe.outcome']),
    ['answer'],
  );
});

test("a person's chats, and those a script starts with their subagents, are traced apart", async () => {
  await using collected = collector();
  const ids: Record<string, string> = {};

  {
    await using rig = await lifecycleRig();
    await using _ = tracing(collected.url, rig);

    const create = async (headers: Record<string, string>) => {
      const response = await fetch(new URL('/v1/sessions', rig.base()), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ operationId: crypto.randomUUID(), model }),
      });

      assert.equal(response.status, 201, await response.clone().text());
      const { session } = CreateSessionResponse.parse(await response.json());
      await waitFor(() => rig.session(session.id), sandboxSettled);

      return session.id;
    };

    const app = { Cookie: `__Host-cloud-swe-session=${token}`, Origin: settings.APP_URL };
    ids.app = await create(app);
    ids.testing = await create({ Authorization: `Bearer ${token}` });
    const task = { title: 'A part', task: 'Say done', isolation: 'shared' };
    for (const id of Object.values(ids)) await rig.run(id, 'Hello', call('delegate_task', task));
    await waitFor(
      () => rig.services().db.sql.query<{ n: number }, []>('SELECT count(*) AS n FROM sessions').get()?.n,
      (n) => n === 4,
    );
    await rig.settled(ids.app);
    await rig.settled(ids.testing);
  }

  const spans = collected.spans();
  const of = (id: string) => spans.filter(({ attributes }) => attributes['langfuse.session.id'] === id);
  const environments = (some: typeof spans) => [
    ...new Set(some.map(({ attributes }) => attributes['langfuse.environment'])),
  ];

  for (const [environment, id] of Object.entries(ids)) assert.deepEqual(environments(of(id)), [environment]);
  const others = spans.filter(
    ({ name, attributes }) =>
      name === 'agent.run' && !Object.values(ids).includes(String(attributes['langfuse.session.id'])),
  );
  assert.deepEqual(environments(others).toSorted(), ['app', 'testing'], 'each subagent is where its parent is');
});

test('images and long text are replaced by what they are', () => {
  const id = crypto.randomUUID();
  const image = (data: string) => ({ type: 'image', data, mimeType: 'image/png' });

  assert.deepEqual(JSON.parse(redactForTrace([image(imageRef(id)), image('A'.repeat(400))], [])), [
    { type: 'image', attachmentId: id, mediaType: 'image/png' },
    { type: 'image', mediaType: 'image/png', bytes: 300 },
  ]);

  const long = redactForTrace(`${'start '.repeat(20_000)}end`, []);
  assert.ok(long.length < 33_000 && long.startsWith('start') && long.endsWith('end'));
});

test('numbers alone are sent when content is off', async () => {
  await using collected = collector();

  {
    await using rig = await lifecycleRig();
    await using _ = tracing(collected.url, rig, { OTEL_CAPTURE_CONTENT: 'false' });
    await rig.run((await rig.create()).id, 'A private question');
  }

  assert.ok(collected.spans().some(({ name }) => name === 'agent.run'));
  assert.ok(!collected.bodies.join('\n').includes('A private question'));
});

test('without an address nothing is sent, not even to the default one', async () => {
  await using collected = collector();

  {
    await using rig = await lifecycleRig();
    startTelemetry(readEnv({ ...settings, DATA_DIR: '/unused' }), rig.services().db);
    await rig.run((await rig.create()).id, 'Hello');
    await stopTelemetry();
  }

  assert.deepEqual(collected.bodies, []);
});
