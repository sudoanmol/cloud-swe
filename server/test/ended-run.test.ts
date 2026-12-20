/**
 * Path: server/test/ended-run.test.ts
 * Used by: bun run test.
 * Purpose: Once nothing runs, the session and its list row report the run of the message Pi placed last, as it ended: not a message taken back while it waited, not one left waiting behind a run that failed, and not a steer that ran before an earlier follow-up.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ListSessionsResponse, type OperationReceipt, type Session } from '@cloud-swe/protocol';

import { heldRig } from './held-rig.ts';
import { providerError } from './model-answer.ts';
import { waitFor } from './rig.ts';

type HeldSession = Awaited<ReturnType<Awaited<ReturnType<typeof heldRig>>['open']>>;

async function withdraw(t: HeldSession, waiting: OperationReceipt) {
  const response = await t.cancel(waiting);
  assert.equal(response.status, 202, await response.clone().text());
  assert.equal(
    (await t.getSession()).pending.some((item) => item.operationId === waiting.operationId),
    false,
  );
}

async function settled(t: HeldSession, check: (run: Session['run']) => void, checkList = false): Promise<Session> {
  const session = await waitFor(
    () => t.getSession(),
    (s) => s.pending.length === 0 && !['running', 'retrying', 'cancelling'].includes(s.run.kind),
  );

  check(session.run);

  if (checkList) {
    const row = await waitFor(async () => {
      const listed = ListSessionsResponse.parse(await (await t.rig.api('/v1/sessions')).json()).sessions;
      const summary = listed.find(({ id }) => id === t.sessionId);

      return summary?.run.kind === session.run.kind ? summary : undefined;
    });

    assert.deepEqual(row.run, session.run, 'the list row reports the same run as the session');
  }

  return session;
}

test(
  'ended run reports the last placed message across withdrawals, failures, cancels and steer/follow-up reordering',
  { timeout: 120_000 },
  async (ctx) => {
    const pool = await heldRig();

    try {
      await ctx.test(
        'withdrawing a waiting follow-up leaves a completed turn completed and agrees with the list',
        async () => {
          const t = await pool.open();
          const first = await t.send('first input');
          await t.call(0);
          await withdraw(t, await t.send('take me back', 'followUp'));

          (await t.call(0)).finish();
          await settled(t, (run) => assert.deepEqual(run, { kind: 'completed', runId: first.runId }), true);
          assert.equal(t.calls.length, 1, 'nothing ran after the turn');
        },
      );

      await ctx.test('withdrawing a waiting follow-up leaves a failed turn failed with its failure', async () => {
        const t = await pool.open();
        const first = await t.send('first input');
        await t.call(0);
        await withdraw(t, await t.send('take me back', 'followUp'));

        (await t.call(0)).finish(providerError(401, 'authentication_error', 'invalid x-api-key'));
        await settled(t, (run) => {
          assert.equal(run.kind, 'failed');
          assert.equal(run.runId, first.runId);
          assert.equal(run.kind === 'failed' && run.code, 'auth');
        });
      });

      await ctx.test(
        'a follow-up left waiting behind a run that failed reads the failure, and the next message runs it',
        async () => {
          const t = await pool.open();
          const first = await t.send('first input');
          await t.call(0);
          const waiting = await t.send('waits behind the failure', 'followUp');

          // A 401 is not retried, so the turn fails at once, and Pi keeps the follow-up queued until the next input.
          (await t.call(0)).finish(providerError(401, 'authentication_error', 'invalid x-api-key'));

          const stranded = await waitFor(
            () => t.getSession(),
            (s) => s.run.kind === 'failed',
          );

          assert.equal(stranded.run.kind === 'failed' && stranded.run.runId, first.runId);
          assert.equal(stranded.run.kind === 'failed' && stranded.run.code, 'auth');
          assert.deepEqual(
            stranded.pending.map(({ operationId, status }) => ({ operationId, status })),
            [{ operationId: waiting.operationId, status: 'queued' }],
          );
          assert.equal(t.calls.length, 1, 'nothing runs the waiting follow-up on its own');

          await waitFor(async () => {
            const listed = ListSessionsResponse.parse(await (await t.rig.api('/v1/sessions')).json()).sessions;

            return listed.find(({ id }) => id === t.sessionId)?.run.kind === 'failed' || undefined;
          });

          // Nothing runs, so a message that refuses a busy session is taken, and Pi runs the waiting one first.
          const next = await t.send('the next message');
          const resumed = await t.call(1);
          assert.ok(resumed.body.includes('waits behind the failure'));
          resumed.finish();

          const last = await t.call(2);
          assert.ok(last.body.includes('the next message'));
          last.finish();
          await settled(t, (run) => assert.deepEqual(run, { kind: 'completed', runId: next.runId }));
        },
      );

      await ctx.test('withdrawing the newer of two follow-ups still runs the older after the turn', async () => {
        const t = await pool.open();
        const first = await t.send('first input');
        await t.call(0);
        const older = await t.send('keep me', 'followUp');
        await withdraw(t, await t.send('take me back', 'followUp'));
        assert.deepEqual((await t.getSession()).run, { kind: 'running', runId: first.runId });

        (await t.call(0)).finish();
        const next = await t.call(1);
        assert.ok(next.body.includes('keep me'));
        assert.equal(next.body.includes('take me back'), false);
        assert.deepEqual((await t.getSession()).run, { kind: 'running', runId: older.runId });

        next.finish();
        await settled(t, (run) => assert.deepEqual(run, { kind: 'completed', runId: older.runId }));
      });

      await ctx.test('stopping the running turn with a follow-up waiting behind it reads cancelled', async () => {
        const t = await pool.open();
        const first = await t.send('first input');
        await t.call(0);
        await t.send('waiting behind', 'followUp');

        const response = await t.cancel(first);
        assert.equal(response.status, 202, await response.clone().text());
        await settled(t, (run) => assert.deepEqual(run, { kind: 'cancelled', runId: first.runId }), true);
      });

      for (const ending of ['finishes', 'is stopped'] as const) {
        await ctx.test(`a follow-up that ran after a later steer reports its own run when it ${ending}`, async () => {
          const t = await pool.open();
          await t.send('first input');
          await t.call(0);
          const withSteer = await t.send('runs with the steer', 'followUp');
          const later = await t.send('runs last', 'followUp');
          const steer = await t.send('admitted last, runs before the follow-up', 'steer');

          (await t.call(0)).finish();
          const second = await t.call(1);
          assert.ok(second.body.includes('admitted last, runs before the follow-up'));
          assert.ok(second.body.includes('runs with the steer'));
          assert.equal(
            second.body.includes('runs last'),
            false,
            'the steer ran before the follow-up admitted ahead of it',
          );
          assert.notEqual(steer.runId, later.runId);
          assert.notEqual(withSteer.runId, later.runId);

          second.finish();
          const last = await t.call(2);
          assert.ok(last.body.includes('runs last'));

          if (ending === 'finishes') {
            last.finish();
            await settled(t, (run) => assert.deepEqual(run, { kind: 'completed', runId: later.runId }));
          } else {
            const response = await t.cancel(later);
            assert.equal(response.status, 202, await response.clone().text());
            await settled(t, (run) => assert.deepEqual(run, { kind: 'cancelled', runId: later.runId }), true);
          }
        });
      }
    } finally {
      await pool.close();
    }
  },
);
