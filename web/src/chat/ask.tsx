// What the agent asks of the person. It takes the place of the field for a message, because the agent waits for it.

import type { SecretRequest } from '@cloud-swe/protocol/environments';
import type { Question } from '@cloud-swe/protocol/interaction';
import { Questionnaire } from '@shadcn/react/questionnaire';
import * as stylex from '@stylexjs/stylex';
import { useMutation } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react';

import { api } from '../data/api.ts';
import { color, font, radius, screen } from '../tokens.stylex.ts';
import { Button } from '../ui/button.tsx';
import { field } from '../ui/field.ts';

const styles = stylex.create({
  card: {
    display: 'flex',
    flexDirection: 'column',
    maxHeight: '64vh',
    overflow: 'hidden',
    backgroundColor: color.raised,
    borderColor: color.lineStrong,
    borderRadius: radius.huge,
    borderStyle: 'solid',
    borderWidth: 1,
    boxShadow: `0 1px 2px ${color.shadow}, 0 8px 24px -12px ${color.shadow}`,
  },
  scroll: { position: 'relative', minHeight: 0, overflowY: 'auto', overscrollBehaviorY: 'none', outline: 'none' },
  title: {
    width: '100%',
    paddingBlock: '16px 8px',
    paddingInline: '18px 76px',
    fontSize: 15,
    fontWeight: 550,
    lineHeight: '22px',
    overflowWrap: 'anywhere',
  },
  progress: {
    position: 'absolute',
    zIndex: 1,
    top: 18,
    right: 18,
    color: color.inkMuted,
    fontSize: 13,
    fontVariantNumeric: 'tabular-nums',
    lineHeight: '20px',
  },
  choices: { display: 'flex', flexDirection: 'column', gap: 2, paddingInline: 8 },
  choice: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 12,
    paddingBlock: 9,
    paddingInline: 10,
    backgroundColor: { default: 'transparent', [screen.pointer]: { default: 'transparent', ':hover': color.hover } },
    borderRadius: 10,
    cursor: 'default',
    outlineColor: color.sky,
    outlineOffset: -2,
    outlineStyle: { default: 'none', ':has(:focus-visible)': 'solid' },
    outlineWidth: 2,
  },
  picked: { backgroundColor: color.active },
  // Out of sight, and still there for the keyboard and for who can't see it.
  input: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)' },
  key: {
    display: 'grid',
    placeItems: 'center',
    flexShrink: 0,
    width: 22,
    height: 22,
    backgroundColor: color.active,
    borderRadius: 6,
    color: color.inkMuted,
    fontSize: 12,
    fontVariantNumeric: 'tabular-nums',
    fontWeight: 550,
  },
  pickedKey: { backgroundColor: color.solid, color: color.onSolid },
  words: { flexGrow: 1, minWidth: 0, overflowWrap: 'anywhere' },
  label: { display: 'block', fontSize: 14, fontWeight: 500, lineHeight: '22px' },
  about: { display: 'block', color: color.inkMuted, fontSize: 13, lineHeight: '19px' },
  preview: {
    marginBlock: '8px 2px',
    marginInline: 0,
    maxHeight: 220,
    overflow: 'auto',
    overscrollBehavior: 'none',
    padding: 10,
    backgroundColor: color.side,
    borderRadius: radius.medium,
    fontFamily: font.mono,
    fontSize: 12,
    lineHeight: '18px',
  },
  own: {
    flexGrow: 1,
    minWidth: 0,
    height: 22,
    fontSize: { default: 14, [screen.phone]: 16 },
    outline: 'none',
    '::placeholder': { color: color.inkFaint, opacity: 1 },
  },
  foot: { display: 'flex', alignItems: 'center', flexShrink: 0, gap: 8, padding: 12 },
  space: { flexGrow: 1 },
  error: { paddingBlock: '8px 0', paddingInline: 18 },
  about2: { paddingInline: 18, color: color.inkMuted, fontSize: 14, lineHeight: '21px', overflowWrap: 'anywhere' },
  key2: { fontFamily: font.mono, fontSize: 14 },
  facts: {
    display: 'grid',
    gridTemplateColumns: 'max-content 1fr',
    gap: '6px 16px',
    paddingBlock: '14px 4px',
    paddingInline: 18,
    fontSize: 13,
    lineHeight: '20px',
  },
  fact: { color: color.inkMuted },
  value: { overflowWrap: 'anywhere' },
  secret: { paddingBlock: '14px 0', paddingInline: 18 },
});

const hasKeyboard = () => matchMedia('(pointer: fine)').matches;

/** The choice as the form sends it, which nobody types. */
const OPTION = '\u0000option ';

function useAnswer(path: string) {
  // The card goes once the answer is back over the live socket.
  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- the live socket brings the change.
  return useMutation({ meta: { isShown: true }, mutationFn: (body: object) => api('POST', path, body) });
}

function ErrorLine({ error }: { error: Error | null }) {
  return (
    error && (
      <p role="alert" {...stylex.props(field.error, styles.error)}>
        {error.message}
      </p>
    )
  );
}

type Asked = Question['questions'][number];

function Choices({ asked }: { asked: Asked }) {
  const { options, multiSelect } = asked;

  return (
    <Questionnaire.Choices {...stylex.props(styles.choices)}>
      {options.map(({ label, description, preview }, index) => (
        <Questionnaire.Choice
          key={label}
          value={`${OPTION}${index}`}
          render={(props, { checked }) => (
            <label {...props} {...stylex.props(styles.choice, checked && styles.picked)}>
              <Questionnaire.ChoiceInput {...stylex.props(styles.input)} />
              <span aria-hidden {...stylex.props(styles.key, checked && styles.pickedKey)}>
                {checked && multiSelect ? <Check size={14} strokeWidth={2.5} /> : index + 1}
              </span>
              <span {...stylex.props(styles.words)}>
                <span {...stylex.props(styles.label)}>{label}</span>
                <span {...stylex.props(styles.about)}>{description}</span>
                {checked && preview && <pre {...stylex.props(styles.preview)}>{preview}</pre>}
              </span>
            </label>
          )}
        />
      ))}
      <label {...stylex.props(styles.choice)}>
        <span aria-hidden {...stylex.props(styles.key)}>
          {options.length + 1}
        </span>
        <Questionnaire.Input
          aria-label="Another answer"
          placeholder="Another answer"
          maxLength={8000}
          data-own=""
          {...stylex.props(styles.own)}
        />
      </label>
    </Questionnaire.Choices>
  );
}

/** What the agent wants to know, a question at a time. It goes on once they are answered or skipped. */
function Questions({ chat, question }: { chat: string; question: Question }) {
  const { mutate, isPending, error } = useAnswer(`/sessions/${chat}/questions/${question.id}`);
  const form = useRef<HTMLFormElement>(null);
  const { questions } = question;

  // So the numbers work right away.
  useEffect(() => {
    if (hasKeyboard()) form.current?.querySelector<HTMLElement>('input')?.focus({ preventScroll: true });
  }, []);

  const send = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);

    mutate({
      answers: questions.map((_, questionIndex) => {
        const given = data.getAll(String(questionIndex)).map(String);
        const text = given.find((value) => !value.startsWith(OPTION))?.trim();

        return {
          questionIndex,
          optionIndexes: given
            .filter((value) => value.startsWith(OPTION))
            .map((value) => Number(value.slice(OPTION.length))),
          ...(text && { text }),
        };
      }),
    });
  };

  /** The number after the last choice's is the person's own words. */
  const onKeyDown = (event: KeyboardEvent<HTMLElement>, asked: Asked) => {
    const isTyping = event.target instanceof HTMLInputElement && event.target.type === 'text';
    if (isTyping || event.metaKey || event.ctrlKey || event.key !== String(asked.options.length + 1)) return;
    event.preventDefault();
    event.currentTarget.querySelector<HTMLElement>('[data-own]')?.focus();
  };

  return (
    // Named, the first question is there from the start, and not only once all of them have said that they are.
    <Questionnaire.Root ref={form} defaultItem="0" shortcuts="numbers" onSubmit={send} {...stylex.props(styles.card)}>
      <div {...stylex.props(styles.scroll)}>
        {questions.length > 1 && (
          <Questionnaire.Progress
            render={(props, { current, total }) => (
              <div {...props} {...stylex.props(styles.progress)}>
                {current} of {total}
              </div>
            )}
          />
        )}
        {questions.map((asked, index) => (
          <Questionnaire.Item
            key={asked.question}
            name={String(index)}
            multiple={asked.multiSelect}
            required
            onKeyDown={(event) => onKeyDown(event, asked)}
            {...stylex.props(styles.scroll)}
          >
            <Questionnaire.Title {...stylex.props(styles.title)}>{asked.question}</Questionnaire.Title>
            <Choices asked={asked} />
            <Questionnaire.Error {...stylex.props(field.error, styles.error)}>
              Pick or write an answer.
            </Questionnaire.Error>
          </Questionnaire.Item>
        ))}
        <ErrorLine error={error} />
      </div>
      <div {...stylex.props(styles.foot)}>
        <Button tone="ghost" disabled={isPending} onClick={() => mutate({ decline: true })}>
          Skip
        </Button>
        <span {...stylex.props(styles.space)} />
        <Questionnaire.Previous render={<Button tone="ghost" />}>Back</Questionnaire.Previous>
        <Questionnaire.Next render={<Button tone="solid" />}>Next question</Questionnaire.Next>
        <Questionnaire.Submit disabled={isPending} render={<Button tone="solid" />}>
          {questions.length > 1 ? 'Send answers' : 'Send answer'}
        </Questionnaire.Submit>
      </div>
    </Questionnaire.Root>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <>
      <dt {...stylex.props(styles.fact)}>{name}</dt>
      <dd {...stylex.props(styles.value)}>{children}</dd>
    </>
  );
}

/** A key that the agent wants sent to some hosts, without ever seeing it itself. */
function Secret({ chat, request }: { chat: string; request: SecretRequest }) {
  const [value, setValue] = useState('');
  const { mutate, isPending, error } = useAnswer(`/sessions/${chat}/secret-requests/${request.id}`);
  const { name, hosts, environment, saved, reason } = request;

  const allow = (event: FormEvent) => {
    event.preventDefault();
    mutate(saved ? { allow: true } : { value: value.trim() });
  };

  return (
    <form onSubmit={allow} {...stylex.props(styles.card)}>
      <div {...stylex.props(styles.scroll)}>
        <h3 {...stylex.props(styles.title)}>
          {saved ? 'The agent wants to use ' : 'The agent asks for '}
          <span {...stylex.props(styles.key2)}>{name}</span>
        </h3>
        <p {...stylex.props(styles.about2)}>{reason}</p>
        {!saved && (
          <div {...stylex.props(styles.secret)}>
            <input
              type="password"
              aria-label={name}
              placeholder="Paste the key"
              autoComplete="off"
              value={value}
              onChange={({ target }) => setValue(target.value)}
              {...stylex.props(field.box, field.mono)}
            />
          </div>
        )}
        <dl {...stylex.props(styles.facts)}>
          <Fact name="Sent to">{hosts.join(', ')}</Fact>
          <Fact name="Saved in">{environment}</Fact>
        </dl>
        <ErrorLine error={error} />
      </div>
      <div {...stylex.props(styles.foot)}>
        <span {...stylex.props(styles.space)} />
        <Button tone="ghost" disabled={isPending} onClick={() => mutate({ decline: true })}>
          Decline
        </Button>
        <Button tone="solid" type="submit" disabled={isPending || (!saved && value.trim() === '')}>
          {saved ? 'Allow' : 'Save and allow'}
        </Button>
      </div>
    </form>
  );
}

export type Request = { kind: 'question'; question: Question } | { kind: 'secret'; request: SecretRequest };

export default function Ask({ chat, request }: { chat: string; request: Request }) {
  return request.kind === 'question' ? (
    <Questions key={request.question.id} chat={chat} question={request.question} />
  ) : (
    <Secret key={request.request.id} chat={chat} request={request.request} />
  );
}
