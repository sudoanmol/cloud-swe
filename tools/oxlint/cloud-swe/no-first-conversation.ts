import { defineRule } from '@oxlint/plugins';

// Only this creates a session's first conversation; everything else follows the active one, which a rewind moves.
const CREATOR = '/server/src/sessions/setup.ts';

export const noFirstConversationRule = defineRule({
  meta: { type: 'problem', docs: { description: 'Read the active conversation instead of FIRST_CONVERSATION.' } },
  create(context) {
    if (context.filename.endsWith(CREATOR)) return {};

    return {
      ImportSpecifier(node) {
        if (node.imported.type !== 'Identifier' || node.imported.name !== 'FIRST_CONVERSATION') return;
        context.report({
          node,
          message:
            'A rewind moves the active conversation off "1": read runtime.conversationId or Session.activeConversationId, and in tests pass the conversation ID to the rig after rig.rewind.',
        });
      },
    };
  },
});
