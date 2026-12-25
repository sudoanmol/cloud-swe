import { FOLLOW_UP_LIMIT } from '@cloud-swe/protocol';
import { type AnswerQuestionRequest, Question, QUESTION_LIMITS, QuestionItems } from '@cloud-swe/protocol/interaction';
import { z } from 'zod';

import { callKey } from '../harness/entries.ts';
import { type FollowUpHost, followUps, RECENT } from '../harness/follow-ups.ts';
import type { SessionStore } from '../harness/session-store.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { defineTool } from '../harness/tools.ts';
import { failure, success } from '../lib/errors.ts';
import { deterministicUuid } from '../lib/ids.ts';
import { text } from '../lib/tool-result.ts';

type ResolvedAnswer = Extract<Question, { state: 'answered' }>['answers'][number];

/** All or nothing: every question answered once, or undefined. A partial answer would read to the model as complete. */
export function resolveAnswers(
  items: QuestionItems,
  answers: Extract<AnswerQuestionRequest, { answers: unknown }>['answers'],
): ResolvedAnswer[] | undefined {
  if (answers.length !== items.length) return undefined;
  const resolved: ResolvedAnswer[] = [];

  for (const [questionIndex, item] of items.entries()) {
    const answer = answers.find((each) => each.questionIndex === questionIndex);

    if (!answer) return undefined;
    const { optionIndexes, text } = answer;
    const selected = item.options.filter((_, index) => optionIndexes.includes(index)).map((option) => option.label);

    // An index named twice, or past the options.
    if (selected.length !== optionIndexes.length) return undefined;

    if (text?.trim() === '') return undefined;
    const choices = selected.length + (text === undefined ? 0 : 1);

    // One choice on a single-select question: an option or the user's own words.
    if (choices === 0 || (choices > 1 && !item.multiSelect)) return undefined;
    const notes = answer.notes?.trim();
    resolved.push({ questionIndex, selected, ...(text !== undefined && { text }), ...(notes && { notes }) });
  }

  return resolved;
}

/** What the model receives. */
export function answerMessage(question: Question): string {
  if (question.state !== 'answered') return 'User declined to answer questions';

  const segments = question.answers.map(({ questionIndex, selected, text, notes }) => {
    const answer = [...selected, ...(text === undefined ? [] : [text])].join(', ');
    const segment = `"${question.questions[questionIndex]?.question}"="${answer}"`;

    return notes === undefined ? `${segment}.` : `${segment}. user notes: ${notes}.`;
  });

  if (question.globalNote !== undefined) segments.push(`global note: ${question.globalNote}.`);

  return `User has answered your questions: ${segments.join(' ')} You can now continue with the user's answers in mind.`;
}

// Open questions plus the answered ones that stay visible must fit Session.questions.
const MAX_OPEN = FOLLOW_UP_LIMIT - RECENT;

export const questions = followUps({
  name: 'question',
  field: 'question',
  schema: Question,
  outcome: 'question-answer',
  message: answerMessage,
  from: (question) => ({ kind: 'question', question }),
  notFound: 'question_not_found',
});

const DESCRIPTION = `Ask the user one or more structured questions. Use when you need to:
1. Gather user preferences or requirements
2. Clarify ambiguous instructions
3. Get decisions on implementation choices as you work
4. Offer choices to the user about what direction to take

Usage notes:
- This returns at once, and the answer arrives later as a user message; it may take a long time. Keep working on anything that doesn't depend on the answer, and don't guess at what does. Once you can't go further without it, end your turn.
- Group your clarifying questions into one call, rather than asking several times in a row.
- The user can always type their own answer or decline, so do not author "Other", "Type something." or "Next" as an option.
- Use multiSelect: true when several answers are valid.
- Add a markdown preview to an option of a single-select question to compare real artifacts: a mockup, code or config.
- If you recommend an option, make it the first and add "(Recommended)" at the end of its label.`;

const Option = z.object({
  label: z.string().max(QUESTION_LIMITS.label).describe('1-5 words'),
  description: z.string().max(QUESTION_LIMITS.description).describe('What this choice means or costs'),
  preview: z.string().max(QUESTION_LIMITS.preview).optional().describe('Markdown shown beside the option'),
});

const Asked = z.object({
  question: z.string().max(QUESTION_LIMITS.question).describe('The complete question, ending with a question mark'),
  header: z.string().max(QUESTION_LIMITS.header).describe('A very short label for the question'),
  options: z.array(Option).min(QUESTION_LIMITS.minOptions).max(QUESTION_LIMITS.options),
  multiSelect: z.boolean().optional(),
});

const parameters = z.object({ questions: z.array(Asked).min(1).max(QUESTION_LIMITS.questions) });

export const questionTool = ({ store, transcript }: Pick<ToolHost, 'store' | 'transcript'>) =>
  defineTool({
    name: 'ask_user_question',
    description: DESCRIPTION,
    parameters,
    // The ID derives from the call ID, so a replay finds the record instead of filing another.
    replay: 'safe',
    execute(args, { ref, conversationId }) {
      const items = QuestionItems.safeParse(args.questions);

      if (!items.success) return text(items.error.issues[0]?.message ?? 'Invalid questions', true);
      const id = deterministicUuid(`question:${callKey(ref)}`);

      if (!questions.has(store, id)) {
        if (questions.openCount(store) >= MAX_OPEN) {
          return text(
            `${MAX_OPEN} questions are already waiting for the user. Wait for answers before asking more.`,
            true,
          );
        }

        const createdAt = new Date().toISOString();
        questions.file(
          store,
          { id, state: 'pending', questions: items.data, createdAt },
          transcript.newestId(conversationId),
        );
      }

      return text(
        "Your questions were sent to the user, and the answer arrives later as a message. Keep working on anything that doesn't depend on it. Once you can't go further without it, end your turn.",
      );
    },
  });

// Previews can be 8000 characters per option and every SSE frame carries the questions, so only open ones keep them.
const withoutPreviews = (question: Question): Question => ({
  ...question,
  questions: question.questions.map((item) => ({
    ...item,
    options: item.options.map(({ preview: _preview, ...option }) => option),
  })),
});

/** Open questions plus the newest answered ones, oldest first. */
export const questionProjection = (store: SessionStore): Question[] =>
  questions.visible(store).map((question) => (question.state === 'pending' ? question : withoutPreviews(question)));

export const answerQuestion = (host: FollowUpHost, id: string, request: AnswerQuestionRequest) =>
  questions.decide(host, id, (question) => {
    const decidedAt = new Date().toISOString();

    if ('decline' in request) return success({ ...question, state: 'declined', decidedAt });
    const answers = resolveAnswers(question.questions, request.answers);

    if (!answers) return failure('invalid_request');
    const globalNote = request.globalNote?.trim();

    return success({ ...question, state: 'answered', answers, decidedAt, ...(globalNote && { globalNote }) });
  });
