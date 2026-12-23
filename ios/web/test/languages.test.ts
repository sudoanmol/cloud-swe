import { expect, test } from 'bun:test';

import { languageOf } from '../src/languages.ts';

test.each([
  ['server/src/git/proxy.ts', 'typescript'],
  ['App.TSX', 'tsx'],
  ['deploy/Dockerfile.worker', 'dockerfile'],
  ['Makefile', 'make'],
  ['.env', 'ini'],
])('picks the language from the name %s', (path, id) => {
  expect(languageOf(path)).toBe(id);
});

test.each(['LICENSE', 'notes.unknown', 'archive.tar.zst', 'dir.with.dots/LICENSE', '.hidden', ''])(
  'leaves %p as plain text',
  (path) => {
    expect(languageOf(path)).toBe('text');
  },
);
