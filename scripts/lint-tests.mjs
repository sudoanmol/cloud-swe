// The lint rules `tests/*`: what makes a test pass or fail with the load of the machine, and what is turned off without
// a word. `.oxlintrc.json` says which files each rule reads. Adapted from T3 Code's oxlint plugin.

import { relative } from 'node:path';

// TEMPORARY_AUDIT_ALLOWLIST: files that broke a rule on the day it came. Delete the list, and `allowed` with it, once
// each of them waits for what it means or says why it can't. Never add to it.
const TEMPORARY_AUDIT_ALLOWLIST = {
  'no-frame-waits': ['web/e2e/chat.e2e.ts', 'web/e2e/speed.e2e.ts'],
  'no-polling-loop': ['server/test/live/boat-live.test.ts', 'server/test/sandboxes/boat.test.ts'],
  'no-real-time-wait': [
    'server/test/account/chatgpt.test.ts',
    'server/test/commands/background-recovery.test.ts',
    'server/test/commands/background.test.ts',
    'server/test/commands/command-outage.test.ts',
    'server/test/commands/command-recovery.test.ts',
    'server/test/commands/handover.test.ts',
    'server/test/commands/supervisor.test.ts',
    'server/test/environments/environment-delivery.test.ts',
    'server/test/git/handover.test.ts',
    'server/test/git/initial-repo.test.ts',
    'server/test/harness/threads.test.ts',
    'server/test/harness/warming.test.ts',
    'server/test/lib/scheduler.test.ts',
    'server/test/mcp/calls.test.ts',
    'server/test/sandboxes/boat.test.ts',
    'server/test/sandboxes/lifecycle.test.ts',
    'server/test/sandboxes/room-and-copies.test.ts',
    'server/test/sandboxes/sandbox-start.test.ts',
    'server/test/sandboxes/sandbox-wake.test.ts',
    'server/test/server-process.test.ts',
    'server/test/sessions/delegation.test.ts',
    'server/test/sessions/live-disconnect.test.ts',
    'server/test/sessions/session-delete.test.ts',
    'server/test/sessions/session-title.test.ts',
    'server/test/sessions/settle.test.ts',
    'server/test/sessions/shared-sandbox.test.ts',
    'server/test/sessions/two-clients.test.ts',
    'web/e2e/app.e2e.ts',
    'web/e2e/chat.e2e.ts',
    'web/e2e/lost.e2e.ts',
    'web/e2e/speed.e2e.ts',
    'web/e2e/updates.e2e.ts',
  ],
  'no-wall-clock': [
    'protocol/test/environments.test.ts',
    'protocol/test/protocol.test.ts',
    'server/test/account/auth.test.ts',
    'server/test/account/chatgpt.test.ts',
    'server/test/account/model-lists.test.ts',
    'server/test/attachments/uploads.test.ts',
    'server/test/commands/command-outage.test.ts',
    'server/test/commands/command-recovery.test.ts',
    'server/test/commands/still-running.test.ts',
    'server/test/commands/supervisor.test.ts',
    'server/test/commands/wakes.test.ts',
    'server/test/environments/sandbox-sync.test.ts',
    'server/test/environments/secret-answer-race.test.ts',
    'server/test/harness/fold.test.ts',
    'server/test/harness/history.test.ts',
    'server/test/harness/threads.test.ts',
    'server/test/harness/warming.test.ts',
    'server/test/mcp/calls.test.ts',
    'server/test/mcp/listing.test.ts',
    'server/test/sandboxes/boat.test.ts',
    'server/test/sandboxes/lifecycle.test.ts',
    'server/test/sandboxes/room-and-copies.test.ts',
    'server/test/sandboxes/workspace-store.test.ts',
    'server/test/sandboxes/workspace.test.ts',
    'server/test/server-process.test.ts',
    'server/test/sessions/cancellation-scope.test.ts',
    'server/test/sessions/delta-stream.test.ts',
    'server/test/sessions/model-errors.test.ts',
    'server/test/sessions/prompt-cache.test.ts',
    'server/test/sessions/two-clients.test.ts',
    'server/test/stored-records.test.ts',
    'server/test/tools/answers.test.ts',
    'web/e2e/chat.e2e.ts',
  ],
};

const WRAPPERS = new Set([
  'ChainExpression',
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
]);
const FUNCTIONS = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']);
// What `setTimeout` and `setImmediate` from here are called below, under whatever name a file imports them.
const TIMERS = 'timers/promises';
const REAL_WAITS = new Set(['Bun.sleep', 'Bun.sleepSync', `${TIMERS}.setTimeout`]);
const LOOP_WAITS = new Set([
  ...REAL_WAITS,
  `${TIMERS}.setImmediate`,
  'Effect.sleep',
  'Effect.yieldNow',
  'setImmediate',
  'sleep',
]);
const TICKS = new Set(['setImmediate', 'setTimeout']);
const CLOCKS = new Set(['Date.now', 'performance.now', 'process.hrtime', 'process.hrtime.bigint']);
const ENDS = new Set(['BreakStatement', 'ReturnStatement', 'ThrowStatement']);
const COMPARISONS = new Set(['<', '<=', '>', '>=']);
const FRAME_EVENTS = new Set(['animationend', 'transitionend']);
// `mock.timers.enable({ now: Date.now() })` starts a made-up clock: it measures nothing.
const STARTS_CLOCK = /(?:^|\.)(?:timers\.(?:enable|setTime)|setSystemTime|useFakeTimers)$/;
const SKIP = /^(?:test|it|describe|test\.describe)\.skip$/;
const DISABLE = /^[\s*]*(?:oxlint|eslint)-disable(?:-next-line|-line)?(?![\w-])/;
// Turns off every rule, or the one that asks for a reason, from where it stands: a report on it would be hidden too.
const HIDES_ITSELF = /-disable(?:-line)?(?:[\s*]*$|\s(?:.*[\s,])?tests\/require-suppression-reason(?![\w-]))/s;
const REASON = /\s-{2,}\s+[^\s*]/;

const MESSAGES = {
  realTime:
    'This waits on the real clock. Wait for what should happen with `waitFor`, order events with a `hold()` gate, or move a made-up clock with `TestClock.adjust`. To prove that nothing happens: `// oxlint-disable-next-line tests/no-real-time-wait -- <why>`.',
  undriven: '`Effect.sleep` here waits on the real clock: nothing in this file moves one with `TestClock.adjust`.',
  polling:
    'This loop asks again and again, so it depends on how busy the machine is. Wait for the event itself, a `hold()` gate, or `waitFor`.',
  clock:
    'This reads the real clock, so the test depends on how busy the machine is. Use a fixed time, `TestClock` or `mock.timers`.',
  frame:
    'Waiting for a frame or the end of a transition races the browser. Use `expect(locator)` or `expect.poll`, which try again by themselves.',
  suppression: 'Say why: end this comment with `-- <reason>`.',
  skip: 'Say why this is skipped, in a comment on the line above it.',
};

function unwrap(node) {
  let current = node;
  while (current && WRAPPERS.has(current.type)) current = current.expression;

  return current;
}

function keyOf({ computed, property }) {
  if (!computed) return property.name;

  return typeof property.value === 'string' ? property.value : '?';
}

/** `Bun.sleep` for that expression, and nothing before the dot when the object has no name. */
function nameOf(node) {
  const expression = unwrap(node);

  if (expression?.type === 'Identifier') return expression.name;
  if (expression?.type !== 'MemberExpression') return '';

  return `${nameOf(expression.object)}.${keyOf(expression)}`.replace(/^(?:globalThis|self|window)\./, '');
}

/** `nameOf`, which also knows a timer under the name that this file imports it by. */
function namesIn(program) {
  const imported = new Map();

  for (const { type, source, specifiers } of program.body) {
    if (type !== 'ImportDeclaration') continue;
    const from = { bun: 'Bun', 'node:timers/promises': TIMERS, 'timers/promises': TIMERS }[source.value];

    if (!from) continue;
    for (const specifier of specifiers) {
      const name = specifier.imported?.name ?? specifier.imported?.value;
      imported.set(specifier.local.name, name ? `${from}.${name}` : from);
    }
  }

  return (node) => {
    const [first, ...rest] = nameOf(node).split('.');

    return [imported.get(first) ?? first, ...rest].join('.');
  };
}

/** Whether `matches` holds of a node in this one. A nested function runs at its own time, so it is left out. */
function contains(context, node, matches) {
  if (!node) return false;
  if (matches(node)) return true;
  if (FUNCTIONS.has(node.type)) return false;

  return (context.sourceCode.visitorKeys[node.type] ?? []).some((key) =>
    [node[key]].flat().some((child) => contains(context, child, matches)),
  );
}

const isPromise = (node) => node?.type === 'NewExpression' && nameOf(node.callee) === 'Promise';

function isInExecutor(node) {
  let current = node.parent;
  while (current && !FUNCTIONS.has(current.type)) current = current.parent;

  return isPromise(current?.parent) && current.parent.arguments[0] === current;
}

const noRealTimeWait = (context) => {
  let name = nameOf;
  let knowsTestClock = false;
  let movesClock = false;
  const sleeps = [];

  return {
    Program(node) {
      name = namesIn(node);
    },
    Identifier(node) {
      knowsTestClock ||= node.name === 'TestClock';
    },
    CallExpression(node) {
      const called = name(node.callee);

      if (/\.(?:adjust|setTime)$/.test(called)) movesClock = true;
      if (called === 'Effect.sleep') sleeps.push(node);

      if (
        REAL_WAITS.has(called) ||
        called.endsWith('.waitForTimeout') ||
        (called === 'setTimeout' && isInExecutor(node))
      )
        context.report({ node, message: MESSAGES.realTime });
    },
    'Program:exit'() {
      if (knowsTestClock && movesClock) return;
      for (const node of sleeps) context.report({ node, message: MESSAGES.undriven });
    },
  };
};

const noPollingLoop = (context) => {
  let name = nameOf;
  const has = (node, matches) => contains(context, node, matches);

  // A timer that is kept is a limit on waiting for something else, not the wait.
  const isTick = (node) =>
    node.type === 'CallExpression' && TICKS.has(name(node.callee)) && node.parent.type !== 'VariableDeclarator';

  const isWait = (node) => {
    if (node.type === 'MemberExpression') return name(node) === 'Effect.yieldNow';
    if (node.type === 'CallExpression') {
      const called = name(node.callee);

      return LOOP_WAITS.has(called) || called.endsWith('.waitForTimeout');
    }
    if (node.type === 'AwaitExpression') {
      const awaited = unwrap(node.argument);

      return awaited.type === 'CallExpression' && name(awaited.callee) === 'Promise.resolve';
    }
    if (!isPromise(node)) return false;
    const [executor] = node.arguments;

    return TICKS.has(name(executor)) || (FUNCTIONS.has(executor?.type) && has(executor.body, isTick));
  };

  const exits = (loop) =>
    has(
      loop.body,
      (node) =>
        node.type === 'IfStatement' &&
        [node.consequent, node.alternate].some((branch) => has(branch, ({ type }) => ENDS.has(type))),
    );

  /** `i < 3`, where the loop itself moves `i`: it runs a fixed number of times, whatever the server does. */
  const counts = ({ test, update, body }) =>
    test.type === 'BinaryExpression' &&
    COMPARISONS.has(test.operator) &&
    [test.left, test.right].some((side) => {
      const counter = unwrap(side);

      if (counter.type !== 'Identifier') return false;

      const moves = (node) =>
        (node.type === 'UpdateExpression' && nameOf(node.argument) === counter.name) ||
        (node.type === 'AssignmentExpression' && /^[+-]=$/.test(node.operator) && nameOf(node.left) === counter.name);

      return has(update, moves) || has(body, moves);
    });

  const asks = (loop) => {
    const test = unwrap(loop.test);

    return Boolean(test) && test.value !== true && !counts({ ...loop, test });
  };

  const check = (loop) => {
    const waits = [loop.test, loop.update, loop.body].some((part) => has(part, isWait));

    if (waits && (asks(loop) || exits(loop))) context.report({ node: loop, message: MESSAGES.polling });
  };

  return {
    Program(node) {
      name = namesIn(node);
    },
    DoWhileStatement: check,
    ForOfStatement: check,
    ForStatement: check,
    WhileStatement: check,
  };
};

const noWallClock = (context) => {
  const check = (node) => {
    for (let child = node, { parent } = node; parent; child = parent, { parent } = parent)
      if (parent.type === 'CallExpression' && parent.callee !== child && STARTS_CLOCK.test(nameOf(parent.callee)))
        return;

    context.report({ node, message: MESSAGES.clock });
  };

  return {
    CallExpression(node) {
      if (CLOCKS.has(nameOf(node.callee))) check(node);
    },
    NewExpression(node) {
      if (nameOf(node.callee) === 'Date' && node.arguments.length === 0) check(node);
    },
  };
};

const noFrameWaits = (context) => {
  const report = (node) => context.report({ node, message: MESSAGES.frame });

  return {
    CallExpression(node) {
      const called = nameOf(node.callee);
      const isEvent = /(?:^|\.)addEventListener$/.test(called) && FRAME_EVENTS.has(unwrap(node.arguments[0])?.value);

      if (called === 'requestAnimationFrame' || isEvent) report(node);
    },
    NewExpression(node) {
      if (isPromise(node) && nameOf(node.arguments[0]) === 'requestAnimationFrame') report(node);
    },
  };
};

const requireSuppressionReason = (context) => ({
  Program() {
    for (const { loc, value } of context.sourceCode.getAllComments()) {
      if (!DISABLE.test(value) || REASON.test(value)) continue;
      // Nothing turns off the error of a rule that fails.
      if (HIDES_ITSELF.test(value)) throw new Error(`Line ${loc.start.line}: ${MESSAGES.suppression}`);
      context.report({ loc, message: MESSAGES.suppression });
    }
  },
});

const noUnreasonedSkip = (context) => {
  /** Playwright's `test.skip(isMobile, 'A phone has no room for it')` says why itself. */
  const saysWhy = (node) => {
    const [, why] = node.parent.type === 'CallExpression' ? node.parent.arguments : [];

    return typeof why?.value === 'string' && why.value.trim() !== '';
  };

  const isExplained = (node) => {
    let statement = node;
    while (!/(?:Statement|Declaration)$/.test(statement.type)) statement = statement.parent;
    const above = context.sourceCode.getCommentsBefore(statement).at(-1);

    return above?.loc.end.line === statement.loc.start.line - 1 && /\w/.test(above.value) && !DISABLE.test(above.value);
  };

  return {
    MemberExpression(node) {
      if (SKIP.test(nameOf(node)) && !saysWhy(node) && !isExplained(node))
        context.report({ node, message: MESSAGES.skip });
    },
  };
};

const rules = {
  'no-frame-waits': noFrameWaits,
  'no-polling-loop': noPollingLoop,
  'no-real-time-wait': noRealTimeWait,
  'no-unreasoned-skip': noUnreasonedSkip,
  'no-wall-clock': noWallClock,
  'require-suppression-reason': requireSuppressionReason,
};

const allowed = (rule, { cwd, filename }) => TEMPORARY_AUDIT_ALLOWLIST[rule]?.includes(relative(cwd, filename));

export default {
  meta: { name: 'tests' },
  rules: Object.fromEntries(
    Object.entries(rules).map(([rule, create]) => [
      rule,
      {
        meta: { type: 'problem', schema: [] },
        create: (context) => (allowed(rule, context) ? {} : create(context)),
      },
    ]),
  ),
};
