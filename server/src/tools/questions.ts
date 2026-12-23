import { FOLLOW_UP_LIMIT } from '@cloud-swe/protocol';
import { type AnswerQuestionRequest, Question, QUESTION_LIMITS, QuestionItems } from '@cloud-swe/protocol/interaction';
import { defineTool } from '@earendil-works/pi-durable';
import { arr, bool, obj, opt, str } from '@earendil-works/pi-schema';

import { type FollowUpHost, followUps, newestEntry, RECENT } from '../core/follow-ups.ts';
import type { SessionStore } from '../core/session-store.ts';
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

/** What the model receives, in the words of the Pi package this tool follows. */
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

const parameters = obj({
  questions: arr(
    obj({
      question: str({
        description: 'The complete question, ending with a question mark',
        maxLength: QUESTION_LIMITS.question,
      }),
      header: str({ description: 'A very short label for the question', maxLength: QUESTION_LIMITS.header }),
      options: arr(
        obj({
          label: str({ description: '1-5 words', maxLength: QUESTION_LIMITS.label }),
          description: str({
            description: 'What this choice means or costs',
            maxLength: QUESTION_LIMITS.description,
          }),
          preview: opt(str({ description: 'Markdown shown beside the option', maxLength: QUESTION_LIMITS.preview })),
        }),
        { minItems: QUESTION_LIMITS.minOptions, maxItems: QUESTION_LIMITS.options },
      ),
      multiSelect: opt(bool()),
    }),
    { minItems: 1, maxItems: QUESTION_LIMITS.questions },
  ),
});

/** Scripts can't call it: a codemode script could never receive the answer. */
export function questionTool(store: SessionStore) {
  return defineTool({
    name: 'ask_user_question',
    description: DESCRIPTION,
    parameters,
    callers: ['model'],
    // The ID derives from the call ID, so a replay finds the record instead of filing another.
    replay: 'safe',
    async execute(args, api, context) {
      const items = QuestionItems.safeParse(args.questions);

      if (!items.success) return text(items.error.issues[0]?.message ?? 'Invalid questions', true);
      const id = deterministicUuid('question:' + api.callId);

      if (!questions.has(store, id)) {
        // Read before the count, so nothing else runs between counting and writing.
        const afterEntry = await newestEntry(api, context);

        if (questions.openCount(store) >= MAX_OPEN) {
          return text(
            `${MAX_OPEN} questions are already waiting for the user. Wait for answers before asking more.`,
            true,
          );
        }

        const createdAt = new Date().toISOString();
        questions.file(store, { id, state: 'pending', questions: items.data, createdAt }, afterEntry);
      }

      return text(
        "Your questions were sent to the user, and the answer arrives later as a message. Keep working on anything that doesn't depend on it. Once you can't go further without it, end your turn.",
      );
    },
  });
}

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
