// The lint rule `lists/no-gaps`: a list of one-line statements of one kind (calls, types, `if`s, a file's constants) has
// no blank lines in it. Three or more with a gap after each are a list. A single gap between two groups stays, and so
// does one above a comment. `bun run lint:fix` closes the gaps, and so does the commit hook.

function kindOf(statement) {
  if (statement.loc.start.line !== statement.loc.end.line) return undefined;
  const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;

  if (node?.type === 'TSTypeAliasDeclaration') return 'types';
  if (node?.type === 'IfStatement') return 'checks';
  // Inside a function, a gap between two constants usually separates two steps.
  if (node?.type === 'VariableDeclaration') return statement.parent.type === 'Program' ? 'constants' : undefined;
  if (node?.type !== 'ExpressionStatement') return undefined;
  const call = node.expression.type === 'AwaitExpression' ? node.expression.argument : node.expression;

  return call.type === 'CallExpression' ? 'calls' : undefined;
}

const noGaps = {
  meta: { type: 'layout', fixable: 'whitespace', schema: [] },
  create(context) {
    const between = (a, b) => context.sourceCode.text.slice(a.range[1], b.range[0]);

    const report = (list, kind) => {
      for (const [index, node] of list.entries()) {
        const previous = list[index - 1];

        if (list.length < 3 || !previous || between(previous, node).trim() !== '') continue;

        context.report({
          node,
          message: `A list of one-line ${kind} has no blank lines in it: run \`bun run lint:fix\`.`,
          fix: (fixer) =>
            fixer.replaceTextRange(
              [previous.range[1], node.range[0]],
              between(previous, node).replace(/\n\s*\n/, '\n'),
            ),
        });
      }
    };

    const check = (statements) => {
      let list = [];
      let kind;

      for (const statement of statements) {
        const next = kindOf(statement);
        const previous = list.at(-1);

        if (previous && next === kind && /\n\s*\n/.test(between(previous, statement))) {
          list.push(statement);
          continue;
        }

        report(list, kind);
        list = next ? [statement] : [];
        kind = next;
      }

      report(list, kind);
    };

    return {
      Program: (node) => check(node.body),
      BlockStatement: (node) => check(node.body),
      SwitchCase: (node) => check(node.consequent),
    };
  },
};

export default { meta: { name: 'lists' }, rules: { 'no-gaps': noGaps } };
