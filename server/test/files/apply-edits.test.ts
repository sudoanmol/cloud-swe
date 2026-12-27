import assert from 'node:assert/strict';
import test from 'node:test';

import { applyEdits } from '../../src/tools/files/apply-edits.ts';

const edited = (raw: string, ...edits: [oldText: string, newText: string][]) =>
  applyEdits(
    raw,
    edits.map(([oldText, newText]) => ({ oldText, newText })),
    'a.txt',
  ).content;

test('every edit is found in the file as it was, and the byte-order mark and line endings stay', () => {
  assert.equal(edited('one two three', ['three', '3'], ['one', 'two'], ['two', '2']), 'two 2 3');
  assert.equal(edited('\uFEFFa\r\nb\r\nc\r\n', ['a\nb', 'x\ny']), '\uFEFFx\r\ny\r\nc\r\n');
  assert.equal(edited('cost', ['cost', "$& $1 $'"]), "$& $1 $'", 'nothing in the new text is a pattern');
});

test('a file with several kinds of line ends keeps each, and new lines end as those around them', () => {
  const file = 'a\r\nb\nprint("50%\rdone")\nc\r\nd';

  assert.equal(edited(file, ['b\n', 'b\nb\n']), 'a\r\nb\nb\nprint("50%\rdone")\nc\r\nd');
  assert.equal(edited(file, ['c\nd', 'c\nd\ne']), 'a\r\nb\nprint("50%\rdone")\nc\r\nd\r\ne');
  assert.equal(edited(file, ['a\nb', 'x']), 'x\nprint("50%\rdone")\nc\r\nd');
});

test('text that differs only in quotes, dashes, spaces or line ends is found, and nothing beside it changes', () => {
  const file = 'say “hi” — now  \nkeep “this”  \nlast\u00A0line\n   ';

  assert.equal(edited(file, ['say "hi" - now\n', 'said\n']), 'said\nkeep “this”  \nlast\u00A0line\n   ');
  assert.equal(
    edited(file, ['last line', 'end'], ['"hi"', '"yo"'], ['“this”', 'that']),
    'say "yo" — now  \nkeep that  \nend\n   ',
  );
  assert.equal(
    edited('Don’t use ½ cups… see “Café №5” – 10 m²', ["Don't use", 'Do not use']),
    'Do not use ½ cups… see “Café №5” – 10 m²',
  );
  assert.equal(edited('a = “x”\na = "x"\n', ['a = "x"', 'b']), 'a = “x”\nb\n', 'the exact one is meant');
});

test('an edit with no one place, or that changes nothing, says what to do', () => {
  for (const [edits, message] of [
    [[['x', 'y']], /Could not find the text in a\.txt/],
    [[['a', 'b']], /Found the text more than once/],
    [[['', 'b']], /oldText must not be empty/],
    [[['b', 'b']], /No changes made/],
    [
      [
        ['a b', 'x'],
        ['b a', 'y'],
      ],
      /edits\[0\] and edits\[1\] overlap/,
    ],
    [
      [
        ['b', 'x'],
        ['z', 'y'],
      ],
      /Could not find edits\[1\]/,
    ],
  ] satisfies [[string, string][], RegExp][])
    assert.throws(() => edited('a b a', ...edits), message);

  assert.throws(() => edited('}\n}\n}\n', ['}\n}', 'x']), /more than once/, 'also where the two places overlap');
});

test('text whose indentation alone is wrong is found, and the new text is moved with it', () => {
  const file = 'class A:\n    def run(self):\n        return 1\n';
  const edit: [string, string] = ['def run(self):\n    return 1', 'def run(self):\n    x = 2\n\n    return x'];
  assert.equal(edited(file, edit), 'class A:\n    def run(self):\n        x = 2\n\n        return x\n');
  // Too deep, and with a line end.
  assert.equal(edited('a\n  b\n  c\n', ['    b\n    c\n', '    d\n']), 'a\n  d\n');
  // Tabs for spaces, which only works when every line is off by the same.
  assert.equal(edited('\tb\n', ['  b', '  c']), '\tc\n');
  assert.throws(() => edited('  b\n      c\n', ['b\n  c', 'd']), /Could not find/);
  assert.throws(() => edited(' b\n  b\n', ['   b', '   c']), /Could not find/, 'there twice');
  assert.throws(() => edited('  b\n', ['    b', ' c']), /Could not find/, 'the new text can not be moved');
});

test('a text that is not there comes back with what the file has in its place', () => {
  const file = ['one', 'two', 'const total = sum(items, tax);', 'return total;', 'five', 'six', 'seven'].join('\n');
  assert.throws(
    () => edited(file, ['const total = sum(items);\nreturn total;', 'x']),
    /closest place in the file:\n1: one\n2: two\n3: const total = sum\(items, tax\);\n4: return total;\n5: five\n6: six$/,
  );
  assert.throws(() => edited(file, ['nothing like it anywhere', 'x']), /whitespace and newlines\.$/);
});
