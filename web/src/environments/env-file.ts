/** One line of a `.env` file, or several for a value with line breaks. */
export type Pair = { key: string; value: string };

const KEY = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][\w.-]*)[ \t]*=([ \t]*)/;
const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\', $: '$' };
const unescape = (text: string) => text.replace(/\\([nrt"\\$])/g, (_all, letter: string) => ESCAPES[letter] ?? letter);

/** Where a quoted value ends, or -1. In double quotes a backslash keeps the next letter from ending it. */
function closing(text: string, quote: string) {
  for (let index = 1; index < text.length; index++) {
    if (text[index] === '\\' && quote === '"') index++;
    else if (text[index] === quote) return index;
  }

  return -1;
}

/**
 * The names and values of a pasted `.env` file, in its order. It takes what the usual loaders take: comments, `export`,
 * the three kinds of quotes, and values over several lines inside them. The last one of a name counts, as there. What
 * isn't a pair is left out.
 */
export function parseEnvFile(file: string): Pair[] {
  const pairs = new Map<string, string>();
  let rest = file.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

  while (rest !== '') {
    const start = KEY.exec(rest);
    const after = start ? rest.slice(start[0].length) : '';
    const quote = /^["'`]/.exec(after)?.[0];
    const end = quote ? closing(after, quote) : -1;
    const [line = ''] = (start ? after : rest).split('\n', 1);
    // What is behind a closing quote on its line is a comment.
    const used = end < 0 ? line.length : end + ((after.slice(end).split('\n', 1)[0] ?? '').length || 1);

    if (start?.[1]) {
      const quoted = after.slice(1, end);
      // As in a shell: `A= # note` is empty, and `A=#fff` is not.
      const plain = line.replace(start[2] ? /(^|\s)#.*$/ : /\s#.*$/, '').trim();
      const value = quote === '"' ? unescape(quoted) : quoted;
      pairs.set(start[1], end < 0 ? plain : value);
    }

    rest = (start ? after : rest).slice(used + 1);
  }

  return [...pairs].map(([key, value]) => ({ key, value }));
}
