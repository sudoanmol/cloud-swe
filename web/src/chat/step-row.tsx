import type { SessionSummary, ToolActivity } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, Suspense } from 'react';

import { sessionsQuery } from '../live/sessions.ts';
import { isWorking } from '../sidebar/groups.ts';
import { color, font, radius, screen } from '../tokens.stylex.ts';
import { ChatLink } from './chat-link.tsx';
import { Output } from './output.tsx';
import { Patch, preloadPatch } from './patch-loader.ts';
import { Elapsed, Row } from './rows.tsx';
import { lasted, outputOf, patchOf, viewOf } from './steps.ts';
import type { Step } from './turns.ts';

const styles = stylex.create({
  text: { color: color.inkMuted, fontSize: 13, lineHeight: '21px', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' },
  command: {
    margin: 0,
    fontFamily: font.mono,
    fontSize: 12,
    lineHeight: '19px',
    overflowWrap: 'anywhere',
    whiteSpace: 'pre-wrap',
  },
  // On a phone as wide as the screen.
  patch: {
    marginInline: { default: 0, [screen.phone]: -16 },
    paddingBlock: 6,
    overflow: 'hidden',
    backgroundColor: color.side,
    borderRadius: { default: radius.large, [screen.phone]: 0 },
  },
  image: {
    display: 'block',
    maxWidth: '100%',
    maxHeight: 360,
    borderColor: color.line,
    borderRadius: radius.large,
    borderStyle: 'solid',
    borderWidth: 1,
  },
});

const textIn = (tool: ToolActivity, name: string) => {
  const value = tool.arguments?.[name];

  return typeof value === 'string' ? value : '';
};

/** The whole of a command that its row cuts off, or that has lines. */
const LONG_COMMAND = 90;

function bodyOf(chat: string, tool: ToolActivity): (() => ReactNode) | undefined {
  const patch = patchOf(tool);
  if (patch)
    return () => (
      <div {...stylex.props(styles.patch)}>
        <Suspense>
          <Patch patch={patch} on="side" />
        </Suspense>
      </div>
    );

  const output = outputOf(tool);
  const command = textIn(tool, 'command').trim();
  const isLong = command.length > LONG_COMMAND || command.includes('\n');
  const isWritten = tool.name === 'write';
  if (output === '' && !isLong && !isWritten && tool.images.length === 0) return undefined;

  return () => (
    <>
      {isLong && <pre {...stylex.props(styles.command)}>{command}</pre>}
      {tool.images.map(({ attachmentId }) => (
        <img
          key={attachmentId}
          src={`/v1/sessions/${chat}/attachments/${attachmentId}`}
          alt=""
          {...stylex.props(styles.image)}
        />
      ))}
      <Output
        text={isWritten && output.length < 200 ? textIn(tool, 'content') || output : output}
        isStart={tool.name !== 'bash'}
      />
    </>
  );
}

const ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/;

/** How a subagent's own chat stands. */
function endOf(chat: SessionSummary) {
  if (isWorking(chat)) return { isRunning: true, end: <Elapsed since={chat.createdAt} /> };
  if (chat.run.kind === 'failed' || chat.run.kind === 'uncertain') return { hasFailed: true, end: 'Failed' };
  if (chat.run.kind === 'cancelled') return { end: 'Stopped' };
  if (chat.run.kind !== 'completed') return {};

  return { end: `Done in ${lasted(Date.parse(chat.updatedAt) - Date.parse(chat.createdAt))}` };
}

function SubagentRow({ tool }: { tool: ToolActivity }) {
  const id = ID.exec(outputOf(tool))?.[0];
  const { data: chat } = useQuery({
    ...sessionsQuery,
    select: ({ sessions }) => sessions.find((one) => one.id === id),
  });
  const view = viewOf(tool);

  return (
    <Row view={{ ...view, ...(chat && endOf(chat)) }}>
      {() => (
        <>
          <p {...stylex.props(styles.text)}>{textIn(tool, 'task')}</p>
          {chat && <ChatLink id={chat.id} />}
          {view.hasFailed && <Output text={outputOf(tool)} />}
        </>
      )}
    </Row>
  );
}

/** One thing the agent did or thought on its way. */
export function StepRow({ chat, step }: { chat: string; step: Step }) {
  if (step.kind === 'thought') {
    const { text, isLive } = step;

    return (
      <Row view={{ icon: 'thought', verb: isLive ? 'Thinking' : 'Thought', detail: '', isRunning: isLive }}>
        {text === '' ? undefined : () => <p {...stylex.props(styles.text)}>{text}</p>}
      </Row>
    );
  }

  const { tool, since } = step;
  if (tool.name === 'delegate_task') return <SubagentRow tool={tool} />;
  const view = viewOf(tool);

  return (
    <Row
      view={{ ...view, end: view.isRunning ? <Elapsed since={since} /> : view.end }}
      onIntent={view.lines ? preloadPatch : undefined}
    >
      {bodyOf(chat, tool)}
    </Row>
  );
}
