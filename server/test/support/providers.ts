import type { ModelProvider } from '@cloud-swe/protocol';
import { z } from 'zod';

import { cacheable, type Lab } from './prompt-cache.ts';
import type { Call } from './rig.ts';

/**
 * What a scripted model answers, whichever provider it is of, or the HTTP status its provider fails with instead.
 * `tokens` is how large it says that the request was, when that isn't to follow from its length, and `cached` how much of
 * it was in its cache, when that isn't to follow from the requests before. `by` is the model that Claude fell back to.
 */
export type Said = {
  thinking?: string;
  text?: string;
  calls?: Call[];
  status?: number;
  tokens?: number;
  cached?: number;
  by?: string;
};

/** One request as a provider got it: the results it holds, in order, and how large it is. */
export type Asked = {
  provider: ModelProvider;
  lab: Lab;
  model: string;
  body: string;
  results: string[];
  images: number;
  tokens: number;
  /** The conversation that OpenCode is told it belongs to. */
  session: string | null;
};

// Fewer than an estimate expects, as in a chat full of code.
const CHARS_PER_TOKEN = 2.5;

// The most a request may hold, as each lab documents it for its newest models.
const WINDOW: Record<Lab, number> = { anthropic: 1_000_000, google: 1_048_576, openai: 272_000, chat: 1_000_000 };

// The shortest prompt that each provider caches, as it documents it. Gemini also reads the last 2,050 tokens again.
const SHORTEST_CACHED: Record<Lab, number> = { anthropic: 512, google: 4096, openai: 1024, chat: 1024 };
const GEMINI_READS_AGAIN = 2050;

const TOO_LONG: Record<Lab, string> = {
  anthropic: 'prompt is too long',
  google: 'The input token count exceeds the maximum number of tokens allowed',
  openai: 'Your input exceeds the context window of this model',
  chat: "This model's maximum context length is exceeded",
};

// What Google documents for a call that none of its models made.
const NOT_SIGNED = 'skip_thought_signature_validator';
// What a call's ID and a tool's name may be.
const NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/** What a model signs its thinking with. No other one accepts it, nor the same one when somebody else pays for it. */
const signature = (signer: string) => Buffer.from(`signed by ${signer}`.padEnd(48)).toString('base64');

function need(isTrue: boolean, problem: string): asserts isTrue {
  if (!isTrue) throw new Error(problem);
}

/** Every call is answered right after the message that made it, once, and in the same order. */
function needResults(calls: readonly string[], results: readonly string[]) {
  need(calls.join() === results.join(), `calls ${calls.join()} have the results ${results.join()}`);
}

type Checked = Pick<Asked, 'results' | 'images'>;

const AnthropicBlock = z.discriminatedUnion('type', [
  z.looseObject({ type: z.literal('text'), text: z.string().min(1) }),
  z.looseObject({ type: z.literal('image') }),
  z.looseObject({ type: z.literal('thinking'), signature: z.string() }),
  z.looseObject({ type: z.literal('tool_use'), id: z.string().regex(NAME), name: z.string().regex(NAME) }),
  z.looseObject({
    type: z.literal('tool_result'),
    tool_use_id: z.string(),
    content: z.union([z.string(), z.array(z.looseObject({ type: z.string(), text: z.string().optional() }))]),
  }),
]);

const AnthropicRequest = z.looseObject({
  model: z.string(),
  messages: z.array(z.looseObject({ role: z.string(), content: z.union([z.string(), z.array(AnthropicBlock)]) })),
});

function checkAnthropic(body: unknown, signer: string): Checked {
  const { messages } = AnthropicRequest.parse(body);
  const checked: Checked = { results: [], images: 0 };
  let open: string[] = [];

  // Its system messages in the conversation only set the effort here.
  for (const { role, content } of messages.filter((message) => message.role !== 'system')) {
    const blocks = typeof content === 'string' ? [] : content;
    const results = blocks.filter((block) => block.type === 'tool_result');
    needResults(
      open,
      results.map((block) => block.tool_use_id),
    );
    open = blocks.flatMap((block) => (block.type === 'tool_use' ? [block.id] : []));
    need(open.length === 0 || role === 'assistant', 'only the assistant calls tools');

    for (const block of blocks)
      if (block.type === 'thinking')
        need(block.signature === signature(signer), 'Invalid `signature` in `thinking` block');

    for (const { content: result } of results) {
      const parts = typeof result === 'string' ? [{ type: 'text', text: result }] : result;
      checked.results.push(parts.map(({ text = '' }) => text).join(''));
      checked.images += parts.filter(({ type }) => type === 'image').length;
    }
  }

  needResults(open, []);

  return checked;
}

const GooglePart = z.looseObject({
  text: z.string().optional(),
  thoughtSignature: z.string().optional(),
  // Older models have no IDs, only names.
  functionCall: z.looseObject({ id: z.string().regex(NAME).optional(), name: z.string().regex(NAME) }).optional(),
  functionResponse: z
    .looseObject({
      id: z.string().optional(),
      name: z.string().regex(NAME),
      response: z.looseObject({ output: z.string().optional(), error: z.string().optional() }),
      parts: z.array(z.unknown()).optional(),
    })
    .optional(),
});

const GoogleRequest = z.looseObject({
  contents: z.array(z.looseObject({ role: z.enum(['user', 'model']), parts: z.array(GooglePart).min(1) })),
});

function checkGoogle(body: unknown, signer: string): Checked {
  const { contents } = GoogleRequest.parse(body);
  const hasIds = !/gemini-2|gemma/.test(signer);
  const checked: Checked = { results: [], images: 0 };
  let open: string[] = [];
  // The current turn is what follows the newest thing the user said.
  const turn = contents.findLastIndex(
    ({ role, parts }) => role === 'user' && !parts.some((part) => part.functionResponse),
  );

  for (const [at, { parts }] of contents.entries()) {
    const responses = parts.flatMap(({ functionResponse }) => (functionResponse ? [functionResponse] : []));
    needResults(
      open,
      responses.map(({ id, name }) => id ?? name),
    );
    const calls = parts.filter((part) => part.functionCall);
    need(
      !hasIds || [...responses, ...calls.map((part) => part.functionCall)].every((one) => one?.id !== undefined),
      'Gemini 3 and later need the ID of each call',
    );
    open = calls.flatMap(({ functionCall }) => (functionCall ? [functionCall.id ?? functionCall.name] : []));

    for (const { thoughtSignature: signed } of parts)
      need(
        signed === undefined || signed === signature(signer) || signed === NOT_SIGNED,
        'Corrupted thought signature',
      );

    need(
      at < turn || calls.length === 0 || calls[0]?.thoughtSignature !== undefined,
      `Function call in the ${at}. content block is missing a thought_signature`,
    );

    for (const { response, parts: images = [] } of responses) {
      checked.results.push(response.output ?? response.error ?? '');
      checked.images += images.length;
    }
  }

  needResults(open, []);

  return checked;
}

const OpenAiItem = z.looseObject({
  type: z.string().optional(),
  id: z.string().optional(),
  call_id: z.string().regex(NAME).optional(),
  name: z.string().regex(NAME).optional(),
  encrypted_content: z.string().optional(),
  output: z.union([z.string(), z.array(z.looseObject({ type: z.string(), text: z.string().optional() }))]).optional(),
});

const OpenAiRequest = z.looseObject({ input: z.array(OpenAiItem) });

function checkOpenAi(body: unknown, signer: string): Checked {
  const { input } = OpenAiRequest.parse(body);
  const checked: Checked = { results: [], images: 0 };
  const callIds = (type: string) => input.flatMap((item) => (item.type === type ? [item.call_id ?? ''] : []));
  needResults(callIds('function_call'), callIds('function_call_output'));

  for (const [at, { type, id, encrypted_content: signed, output = '' }] of input.entries()) {
    if (type === 'function_call')
      need(id === undefined || id.startsWith('fc_'), `Expected an ID that begins with 'fc'`);

    if (type === 'reasoning') {
      need(signed === signature(signer), 'The encrypted content could not be verified');
      need(input[at + 1]?.type !== undefined, 'reasoning was provided without its required following item');
    }

    if (type !== 'function_call_output') continue;
    const parts = typeof output === 'string' ? [{ type: 'input_text', text: output }] : output;
    checked.results.push(parts.map(({ text = '' }) => text).join(''));
    checked.images += parts.filter((part) => part.type === 'input_image').length;
  }

  return checked;
}

const ChatPart = z.looseObject({ type: z.enum(['text', 'image_url']), text: z.string().optional() });

const ChatRequest = z.looseObject({
  messages: z.array(
    z.discriminatedUnion('role', [
      z.looseObject({ role: z.enum(['system', 'developer']) }),
      z.looseObject({ role: z.literal('user'), content: z.union([z.string(), z.array(ChatPart).min(1)]) }),
      z.looseObject({
        role: z.literal('assistant'),
        tool_calls: z.array(z.looseObject({ id: z.string().regex(NAME) })).default([]),
      }),
      z.looseObject({ role: z.literal('tool'), tool_call_id: z.string(), content: z.string() }),
    ]),
  ),
});

function checkChat(body: unknown): Checked {
  const checked: Checked = { results: [], images: 0 };
  let open: string[] = [];

  for (const message of ChatRequest.parse(body).messages) {
    if (message.role === 'tool') {
      need(message.tool_call_id === open.shift(), `${message.tool_call_id} answers no call, or not in its order`);
      checked.results.push(message.content);
      continue;
    }

    needResults(open, []);
    if (message.role === 'assistant') open = message.tool_calls.map(({ id }) => id);
    if (message.role === 'user' && typeof message.content !== 'string')
      checked.images += message.content.filter(({ type }) => type === 'image_url').length;
  }

  needResults(open, []);

  return checked;
}

const CHECKS = { anthropic: checkAnthropic, google: checkGoogle, openai: checkOpenAi, chat: checkChat };

// What OpenAI refuses of a sign-in with ChatGPT.
const NOT_ON_A_PLAN = ['max_output_tokens', 'prompt_cache_options', 'prompt_cache_retention', 'temperature'];

/** What a payer asks of a request beside what the model's lab does. */
function checkPayer(provider: ModelProvider, body: object, headers: Headers) {
  if (provider === 'chatgpt') {
    for (const name of NOT_ON_A_PLAN) need(!(name in body), `Unsupported parameter: ${name}`);
    need(!JSON.stringify(body).includes('"configuration_update"'), 'Unsupported item: configuration_update');
  }

  if (provider.startsWith('opencode')) {
    need(headers.has('x-opencode-session'), 'No x-opencode-session');
    need(headers.get('user-agent') === 'cloud-swe', 'Not our own user agent');
  }
}

const stream = (
  events: readonly ({ type: string; [key: string]: unknown } | { candidates: object[]; usageMetadata: object })[],
) =>
  new Response(
    events
      .map((event) => `${'type' in event ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`)
      .join(''),
    {
      headers: { 'Content-Type': 'text/event-stream' },
    },
  );

type Answer = (said: Said, signer: string, tokens: number, cached: number) => Response;

const anthropicAnswer: Answer = ({ thinking, text, calls = [], by }, signer, tokens, cached) => {
  const blocks = [
    ...(thinking === undefined ? [] : [{ type: 'thinking', thinking, signature: signature(signer) }]),
    ...(text === undefined ? [] : [{ type: 'text', text }]),
    ...calls.map(({ id, name, arguments: input }) => ({ type: 'tool_use', id, name, input })),
  ];

  const deltas = [
    ...(thinking === undefined ? [] : [{ type: 'thinking_delta', thinking }]),
    ...(text === undefined ? [] : [{ type: 'text_delta', text }]),
    ...calls.map(({ arguments: input }) => ({ type: 'input_json_delta', partial_json: JSON.stringify(input) })),
  ];

  const empty = { text: '', thinking: '', input: {} };
  const usage = { input_tokens: tokens - cached, cache_read_input_tokens: cached, output_tokens: 5 };

  return stream([
    {
      type: 'message_start',
      message: { id: 'msg', type: 'message', role: 'assistant', model: by, content: [], usage },
    },
    ...blocks.flatMap((block, index) => [
      {
        type: 'content_block_start',
        index,
        content_block: Object.fromEntries(
          Object.entries(block).map(([key, value]) => [
            key,
            Object.entries(empty).find(([name]) => name === key)?.[1] ?? value,
          ]),
        ),
      },
      { type: 'content_block_delta', index, delta: deltas[index] },
      { type: 'content_block_stop', index },
    ]),
    { type: 'message_delta', delta: { stop_reason: calls.length > 0 ? 'tool_use' : 'end_turn' }, usage },
    { type: 'message_stop' },
  ]);
};

const googleAnswer: Answer = ({ thinking, text, calls = [] }, signer, tokens, cached) =>
  stream([
    {
      candidates: [
        {
          content: {
            role: 'model',
            parts: [
              ...(thinking === undefined ? [] : [{ text: thinking, thought: true }]),
              ...(text === undefined ? [] : [{ text }]),
              // Only the first of the calls made together is signed.
              ...calls.map(({ id, name, arguments: args }, at) => ({
                functionCall: { id, name, args },
                ...(at === 0 && { thoughtSignature: signature(signer) }),
              })),
            ],
          },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: {
        promptTokenCount: tokens,
        cachedContentTokenCount: cached,
        candidatesTokenCount: 5,
        totalTokenCount: tokens + 5,
      },
    },
  ]);

const openAiAnswer: Answer = ({ thinking, text, calls = [] }, signer, tokens, cached) => {
  const id = crypto.randomUUID();

  const items = [
    ...(thinking === undefined
      ? []
      : [
          {
            type: 'reasoning',
            id: `rs_${id}`,
            summary: [{ type: 'summary_text', text: thinking }],
            encrypted_content: signature(signer),
          },
        ]),
    ...(text === undefined
      ? []
      : [{ type: 'message', id: `msg_${id}`, role: 'assistant', content: [{ type: 'output_text', text }] }]),
    // Its item IDs are far longer than another provider takes.
    ...calls.map(({ id: callId, name, arguments: args }) => ({
      type: 'function_call',
      id: `fc_${callId.repeat(12)}`,
      call_id: `call_${callId}`,
      name,
      arguments: JSON.stringify(args),
    })),
  ];

  const usage = {
    input_tokens: tokens,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: 5,
    total_tokens: tokens + 5,
  };

  return stream([
    { type: 'response.created', response: { id: 'resp' } },
    ...items.flatMap((item, at) => [
      { type: 'response.output_item.added', output_index: at, item },
      { type: 'response.output_item.done', output_index: at, item },
    ]),
    { type: 'response.completed', response: { id: 'resp', status: 'completed', output: items, usage } },
  ]);
};

const chatAnswer: Answer = ({ thinking, text, calls = [] }, _signer, tokens, cached) => {
  const deltas = [
    ...(thinking === undefined ? [] : [{ reasoning_content: thinking }]),
    ...(text === undefined ? [] : [{ content: text }]),
    ...calls.map(({ id, name, arguments: args }, index) => ({
      tool_calls: [{ index, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    })),
  ];

  const usage = {
    prompt_tokens: tokens,
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens: 5,
    total_tokens: tokens + 5,
  };

  const chunks = [
    ...deltas.map((delta) => ({ choices: [{ index: 0, delta }] })),
    { choices: [{ index: 0, delta: {}, finish_reason: calls.length > 0 ? 'tool_calls' : 'stop' }], usage },
  ];

  const said = [...chunks.map((chunk) => JSON.stringify({ id: 'chat', ...chunk })), '[DONE]'];

  return new Response(said.map((data) => `data: ${data}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
};

const ANSWERS = { anthropic: anthropicAnswer, google: googleAnswer, openai: openAiAnswer, chat: chatAnswer };

/** Whose API a request is made to. */
function labOf(pathname: string): Lab {
  if (pathname.endsWith('/messages')) return 'anthropic';
  if (pathname.includes(':streamGenerateContent')) return 'google';

  return pathname.endsWith('/chat/completions') ? 'chat' : 'openai';
}

/** The provider whose model a request asks, or undefined for any other request, such as one for a list of models. */
export function providerOf({ url, method, headers }: Request): ModelProvider | undefined {
  if (method === 'GET') return undefined;
  const { hostname, pathname } = new URL(url);

  switch (hostname) {
    case 'api.anthropic.com':
      return 'anthropic';
    case 'generativelanguage.googleapis.com':
      return 'google';
    case 'api.openai.com':
      return headers.get('authorization')?.startsWith('Bearer sk-') ? 'openai' : 'chatgpt';
    case 'opencode.ai':
      return pathname.startsWith('/inference/go/') ? 'opencode-go' : 'opencode';
    default:
      return undefined;
  }
}

/**
 * The providers, answering a script in its order. Each checks a request as the real one does and refuses it with
 * status 400. `asked` holds the requests they took, `refused` why they took none.
 */
export const providers = (...script: Said[]) => answering(() => script.shift());

/** The same, with an answer chosen by what is asked. */
export function answering(choose: (asked: Asked) => Said | undefined | Promise<Said | undefined>) {
  const asked: Asked[] = [];
  const refused: string[] = [];
  // How every request so far begins, up to the end of each of its pieces.
  const beginnings = new Set<string>();

  /** Keeps the request, and says how many tokens of it were there already. Nothing is ever forgotten. */
  const cachedTokens = (request: Asked) => {
    // Claude keeps only what is marked.
    if (request.lab === 'anthropic' && !request.body.includes('"cache_control"')) return 0;
    let beginning = '';
    let chars = 0;
    let found = 0;

    for (const piece of cacheable(request)) {
      beginning = String(Bun.hash(beginning + piece));
      chars += piece.length;
      if (beginnings.has(beginning)) found = chars;
      beginnings.add(beginning);
    }

    const most = request.tokens - (request.lab === 'google' ? GEMINI_READS_AGAIN : 0);
    const cached = Math.min(Math.floor(found / CHARS_PER_TOKEN), most);

    return cached < SHORTEST_CACHED[request.lab] ? 0 : cached;
  };

  const outbound = async (request: Request) => {
    const { pathname } = new URL(request.url);
    const provider = providerOf(request);

    if (!provider) return undefined;
    const body = await request.text();
    const parsed = z.looseObject({}).parse(JSON.parse(body));
    const model = /\/models\/([^:]+):/.exec(pathname)?.[1] ?? z.looseObject({ model: z.string() }).parse(parsed).model;
    const lab = labOf(pathname);
    const signer = `${provider} ${model}`;
    const tokens = Math.ceil(body.length / CHARS_PER_TOKEN);

    let taken: Asked;

    try {
      taken = {
        provider,
        lab,
        model,
        body,
        tokens,
        session: request.headers.get('x-opencode-session'),
        ...CHECKS[lab](parsed, signer),
      };
      checkPayer(provider, parsed, request.headers);
      need(tokens <= WINDOW[lab], TOO_LONG[lab]);
      asked.push(taken);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      refused.push(`${provider}: ${message}`);

      return Response.json({ error: { type: 'invalid_request_error', message } }, { status: 400 });
    }

    const cached = cachedTokens(taken);
    const said = await choose(taken);

    if (!said) throw new Error('The script has no answer left');
    const { status } = said;
    if (status) return Response.json({ error: { message: status === 529 ? 'Overloaded' : 'Refused' } }, { status });

    return ANSWERS[lab]({ ...said, by: said.by ?? model }, signer, said.tokens ?? tokens, said.cached ?? cached);
  };

  /** The same for a rig, which has read the request already. */
  const answer = async (body: string, { url, headers }: Request) => {
    const response = await outbound(new Request(url, { method: 'POST', body, headers }));

    if (!response) throw new Error(`No model answers ${url}`);

    return response;
  };

  return { asked, refused, outbound, answer };
}
