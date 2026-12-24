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
