import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { z } from 'zod';

import { affected, changedSince, JOBS, modelWords } from '../.github/scripts/ci-changes.mjs';

const modelled = modelWords();
const jobs = (...files: string[]) => [...affected(files, modelled)].sort();
const EVERY = [...JOBS].sort();

const Workflow = z.object({
  jobs: z.record(
    z.string(),
    z.object({
      if: z.string().optional(),
      needs: z.union([z.string(), z.array(z.string())]).optional(),
      outputs: z.record(z.string(), z.string()).optional(),
    }),
  ),
});

test('every job runs when what changed is not known', () => {
  assert.deepEqual([...affected(null, modelled)].sort(), EVERY);
  assert.deepEqual([...affected([], modelled)].sort(), EVERY);
  assert.equal(changedSince('no-such-commit'), null);
});

test('every job runs for a file that no rule knows, whatever else changed', () => {
  for (const file of [
    'package.json',
    'server/package.json',
    'web/package.json',
    'bun.lock',
    'bunfig.toml',
    '.bun-version',
    '.oxlintrc.json',
    'tsconfig.json',
    'server/tsconfig.json',
    'Dockerfile',
    'compose.yaml',
    'scripts/test.mjs',
    '.github/workflows/ci.yml',
    '.github/scripts/ci-changes.mjs',
    'new-folder/file.ts',
  ])
    assert.deepEqual(jobs('docs/architecture.md', file), EVERY, file);
});

test('no job runs for what only people and agents read', () => {
  assert.deepEqual(
    jobs('README.md', 'docs/architecture.md', 'server/AGENTS.md', 'deploy/README.md', '.agents/skills/review/SKILL.md'),
    [],
  );
  // A prompt is part of the server.
  assert.deepEqual(jobs('server/src/prompts/environment.md'), ['random', 'test', 'web']);
});

test('a change runs the jobs of what it is part of and of what uses that', () => {
  assert.deepEqual(jobs('web/src/main.tsx', 'web/e2e/app.e2e.ts'), ['web']);
  assert.deepEqual(jobs('protocol/src/index.ts'), ['random', 'test', 'web']);
  // The browser tests run the real server.
  assert.deepEqual(jobs('server/src/web-app.ts'), ['random', 'test', 'web']);
  assert.deepEqual(jobs('server/test/support/rig.ts'), ['random', 'test', 'web']);
  assert.deepEqual(jobs('server/test/random/steps.ts'), ['random', 'test']);
  assert.deepEqual(jobs('server/test/tools/web.test.ts'), ['test']);
  assert.deepEqual(jobs('tunnels/host/proxy.go'), ['tunnels', 'tunnels_up']);
  assert.deepEqual(jobs('deploy/cloud-swe-tunnels.service'), ['tunnels', 'tunnels_up']);
  assert.deepEqual(jobs('specs/Room.NoLook.cfg'), ['models']);
  assert.deepEqual(jobs('web/src/main.tsx', 'tunnels/host/proxy.go'), ['tunnels', 'tunnels_up', 'web']);
});

test('a file that a model stands for runs the models too', () => {
  assert.deepEqual(jobs('server/src/sandboxes/room.ts'), ['models', 'random', 'test', 'web']);
  assert.deepEqual(jobs('tunnels/guest/src/up.rs'), ['models', 'tunnels', 'tunnels_up']);
  // It is in the image of the tests too.
  assert.deepEqual(jobs('deploy/sandbox-exec.sh'), ['models', 'test', 'tunnels', 'tunnels_up']);
});

test('the workflow asks for each job by its name, and `check` waits for them all', () => {
  const { check, changes, ...rest } = Workflow.parse(
    Bun.YAML.parse(readFileSync('.github/workflows/ci.yml', 'utf8')),
  ).jobs;

  assert.deepEqual([check?.needs ?? []].flat().sort(), ['changes', ...Object.keys(rest)].sort());
  assert.deepEqual(changes?.outputs, Object.fromEntries(JOBS.map((job) => [job, `\${{ steps.jobs.outputs.${job} }}`])));

  for (const job of JOBS) {
    const gated = rest[job.replaceAll('_', '-')];
    assert.equal(gated?.needs, 'changes', job);
    assert.equal(gated.if, `\${{ !cancelled() && needs.changes.outputs.${job} != 'false' }}`);
  }

  for (const job of ['checks', 'leaks']) assert.equal(rest[job]?.if, undefined, job);
});
