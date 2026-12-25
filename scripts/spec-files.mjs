/** The files in a model's "Code it stands for:" list, from the model's text. */
export function codeOf(model) {
  const [, list = ''] = /Code it stands for:\n([^]*?)\n\s*(?:\n|\*\))/.exec(model) ?? [];

  return list
    .split('\n')
    .map((line) => line.trim().split(/\s+/)[0])
    .filter(Boolean);
}
