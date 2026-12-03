import { defineRule } from '@oxlint/plugins';

/** Effect's logger prints one formatted string, which Workers Logs cannot split into fields. */
export const noEffectLoggerRule = defineRule({
  meta: { type: 'problem', docs: { description: "Log through errors.ts, not Effect's logger." } },
  create(context) {
    if (!context.filename.includes('/server/src/')) return {};

    return {
      MemberExpression(node) {
        if (node.object.type !== 'Identifier' || node.object.name !== 'Effect' || node.computed) return;

        if (node.property.name.startsWith('log')) {
          context.report({
            node,
            message:
              "Effect's logger prints a formatted string that Workers Logs can't split into fields. Use logFault or logEvent from errors.ts.",
          });
        }
      },
    };
  },
});
