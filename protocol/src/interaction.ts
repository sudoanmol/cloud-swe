import { z } from 'zod';

import { SessionId, Timestamp } from './primitives.ts';

export const QUESTION_LIMITS = {
  questions: 4,
  question: 1000,
  header: 16,
  minOptions: 2,
  options: 4,
  label: 60,
  description: 500,
  preview: 8000,
  answer: 8000,
  note: 2000,
} as const;

// Rows clients add themselves: a typed answer on every question, and Next to confirm a multi-select one.
const RESERVED_LABELS = ['Other', 'Type something.', 'Next'];

const QuestionItem = z.strictObject({
  question: z.string().min(1).max(QUESTION_LIMITS.question),
  header: z.string().min(1).max(QUESTION_LIMITS.header),
  options: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(QUESTION_LIMITS.label),
        description: z.string().min(1).max(QUESTION_LIMITS.description),
        preview: z.string().min(1).max(QUESTION_LIMITS.preview).optional(),
      }),
    )
    .min(QUESTION_LIMITS.minOptions, `Error: Each question requires at least ${QUESTION_LIMITS.minOptions} options`)
    .max(QUESTION_LIMITS.options),
  multiSelect: z.boolean().default(false),
});

/** What is wrong with a set of questions, in the agent's words: a reserved label is reported before a duplicate one. */
function questionnaireError(items: readonly z.output<typeof QuestionItem>[]): string | undefined {
  if (new Set(items.map((item) => item.question)).size !== items.length)
    return 'Error: Question text must be unique within an invocation';

  for (const { options } of items) {
    const labels = options.map((option) => option.label);

    if (labels.some((label) => RESERVED_LABELS.includes(label)))
      return `Error: Option label is reserved (${RESERVED_LABELS.join(', ')})`;

    if (new Set(labels).size !== labels.length) return 'Error: Option labels must be unique within a question';
  }

  return undefined;
}

export const QuestionItems = z
  .array(QuestionItem)
  .min(1, 'Error: At least one question is required')
  .max(QUESTION_LIMITS.questions, `Error: At most ${QUESTION_LIMITS.questions} questions are allowed per invocation`)
  .superRefine((items, ctx) => {
    const message = questionnaireError(items);

    if (message) ctx.addIssue({ code: 'custom', message });
  });

export type QuestionItems = z.infer<typeof QuestionItems>;

const ResolvedAnswer = z.strictObject({
  questionIndex: z.int().nonnegative(),
  selected: z.array(z.string()).max(QUESTION_LIMITS.options),
  text: z.string().min(1).max(QUESTION_LIMITS.answer).optional(),
  notes: z.string().min(1).max(QUESTION_LIMITS.note).optional(),
});

const questionFields = { id: z.uuid(), questions: QuestionItems, createdAt: Timestamp };

export const Question = z.discriminatedUnion('state', [
  z.strictObject({ ...questionFields, state: z.literal('pending') }),
  z.strictObject({
    ...questionFields,
    state: z.literal('answered'),
    answers: z.array(ResolvedAnswer).min(1).max(QUESTION_LIMITS.questions),
    globalNote: z.string().min(1).max(QUESTION_LIMITS.note).optional(),
    decidedAt: Timestamp,
  }),
  z.strictObject({ ...questionFields, state: z.literal('declined'), decidedAt: Timestamp }),
]);

export type Question = z.infer<typeof Question>;

const AnswerItem = z.strictObject({
  questionIndex: z.int().nonnegative(),
  optionIndexes: z.array(z.int().nonnegative()).max(QUESTION_LIMITS.options).default([]),
  text: z.string().max(QUESTION_LIMITS.answer).optional(),
  notes: z.string().max(QUESTION_LIMITS.note).optional(),
});

export const AnswerQuestionRequest = z.union([
  z.strictObject({
    answers: z.array(AnswerItem).min(1).max(QUESTION_LIMITS.questions),
    globalNote: z.string().max(QUESTION_LIMITS.note).optional(),
  }),
  z.strictObject({ decline: z.literal(true) }),
]);

export type AnswerQuestionRequest = z.infer<typeof AnswerQuestionRequest>;

export const QuestionParams = z.strictObject({ sessionId: SessionId, questionId: z.uuid() });
export const TODO_LIMITS = { tasks: 100, subject: 500, description: 2000, activeForm: 200 } as const;
export const TodoStatus = z.enum(['pending', 'in_progress', 'completed']);

export type TodoStatus = z.infer<typeof TodoStatus>;

export const Todo = z.strictObject({
  id: z.int().positive(),
  subject: z.string().min(1).max(TODO_LIMITS.subject),
  description: z.string().max(TODO_LIMITS.description).optional(),
  // The present-continuous label shown while the task is in progress.
  activeForm: z.string().max(TODO_LIMITS.activeForm).optional(),
  status: TodoStatus,
  blockedBy: z.array(z.int().positive()).max(TODO_LIMITS.tasks),
});

export type Todo = z.infer<typeof Todo>;
