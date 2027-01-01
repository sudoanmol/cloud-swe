import type { Question } from '@cloud-swe/protocol/interaction';
import * as stylex from '@stylexjs/stylex';

import { color } from '../tokens.stylex.ts';
import { ChatLink } from './chat-link.tsx';
import { Output } from './output.tsx';
import { Fold, Row } from './rows.tsx';
import type { Item } from './turns.ts';

type From = Extract<Item, { kind: 'news' }>['from'];

const styles = stylex.create({
  answers: { display: 'flex', flexDirection: 'column', gap: 10, paddingBlock: '4px 8px' },
  question: { color: color.inkMuted, fontSize: 13, lineHeight: '20px' },
  answer: { fontSize: 14, lineHeight: '21px', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' },
  text: { color: color.inkMuted, fontSize: 13, lineHeight: '21px', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' },
});

const LONGEST = 80;
const brief = (text: string) => (text.length > LONGEST ? `${text.slice(0, LONGEST).trimEnd()}…` : text);

function Answers({ question }: { question: Question }) {
  if (question.state !== 'answered')
    return <Row view={{ icon: 'tool', verb: 'You skipped the question', detail: '' }} />;

  const answers = question.answers.map(({ questionIndex, selected, text, notes }) => ({
    question: question.questions[questionIndex]?.question ?? '',
    answer: [...selected, ...(text ? [text] : []), ...(notes ? [notes] : [])].join(', '),
  }));
  const [only, more] = answers;

  return (
    <Fold label={only && !more ? `You chose: ${brief(only.answer)}` : `You answered ${answers.length} questions`}>
      {() => (
        <dl {...stylex.props(styles.answers)}>
          {answers.map(({ question: asked, answer }) => (
            <div key={asked}>
              <dt {...stylex.props(styles.question)}>{asked}</dt>
              <dd {...stylex.props(styles.answer)}>{answer}</dd>
            </div>
          ))}
        </dl>
      )}
    </Fold>
  );
}

const ENDS = { completed: 'Done', failed: 'Failed', cancelled: 'Stopped' } as const;

function endOf(command: Extract<From, { kind: 'command' }>['command']) {
  if (command.state === 'lost') return { end: 'Lost track of it', hasFailed: true };
  if (command.state !== 'exited') return { end: 'Still running', hasFailed: false };
  if (command.termination === 'timeout') return { end: 'Took too long', hasFailed: true };
  if (command.termination === 'stopped') return { end: 'Stopped', hasFailed: false };
  if (command.exitCode !== 0) return { end: `Exit code ${command.exitCode}`, hasFailed: true };

  return { end: 'Done', hasFailed: false };
}

/** Something that reached the agent without anybody writing it. */
export function News({ from, text }: { from: From; text: string }) {
  switch (from.kind) {
    case 'question':
      return <Answers question={from.question} />;
    case 'secret_request': {
      const { name, state } = from.request;

      return (
        <Row
          view={{
            icon: 'key',
            verb: state === 'declined' ? 'You declined' : 'You allowed',
            detail: name,
            isCode: true,
          }}
        />
      );
    }
    case 'report':
      return (
        <Row
          view={{
            icon: 'subagent',
            verb: 'Subagent',
            detail: from.title ?? '',
            end: ENDS[from.state],
            hasFailed: from.state === 'failed',
          }}
        >
          {() => (
            <>
              {(from.reason ?? text) !== '' && <p {...stylex.props(styles.text)}>{from.reason ?? text}</p>}
              <ChatLink id={from.sessionId} />
            </>
          )}
        </Row>
      );
    case 'command': {
      const { end, hasFailed } = endOf(from.command);
      const detail = from.command.command.trim().replace(/\s+/g, ' ');

      return (
        <Row view={{ icon: 'terminal', verb: 'Ran', detail, isCode: true, end, hasFailed }}>
          {text === '' ? undefined : () => <Output text={text} />}
        </Row>
      );
    }
  }
}
