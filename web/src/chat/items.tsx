import * as stylex from '@stylexjs/stylex';
import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';

import { color } from '../tokens.stylex.ts';
import { IconButton } from '../ui/button.tsx';
import { showError } from '../ui/toast.ts';
import { Markdown } from './markdown.tsx';
import { News } from './news.tsx';
import { Fold } from './rows.tsx';
import { Said } from './said.tsx';
import { ShownPage } from './shown-page.tsx';
import { spaceOver } from './space.ts';
import { StepRow } from './step-row.tsx';
import { lasted, summaryOf, viewOf } from './steps.ts';
import type { Item, Said as Message, Step } from './turns.ts';

const styles = stylex.create({
  list: { display: 'flex', flexDirection: 'column' },
  inside: { paddingBlock: '8px 4px' },
  compaction: { color: color.inkFaint, fontSize: 13, lineHeight: '20px', textAlign: 'center' },
  copy: { marginBlock: '4px -6px', marginInlineStart: -8 },
});

const COPIED_MS = 1500;

function CopyButton({ text }: { text: string }) {
  const [isCopied, setCopied] = useState(false);

  useEffect(() => {
    if (!isCopied) return undefined;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);

    return () => clearTimeout(timer);
  }, [isCopied]);

  return (
    <IconButton
      label={isCopied ? 'Copied' : 'Copy the answer'}
      onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true), showError)}
      style={styles.copy}
    >
      {isCopied ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}
    </IconButton>
  );
}

function Steps({ chat, steps }: { chat: string; steps: readonly Step[] }) {
  const views = steps.flatMap((step) => (step.kind === 'tool' ? [viewOf(step.tool)] : []));

  return (
    <Fold label={summaryOf(views)} failed={views.filter(({ hasFailed }) => hasFailed).length}>
      {() => (
        <div>
          {steps.map((step) => (
            <StepRow key={step.key} chat={chat} step={step} />
          ))}
        </div>
      )}
    </Fold>
  );
}

/** What a message that the agent hasn't read waits for. */
function waitOf({ isLate, steer }: Message) {
  if (isLate) return 'Waiting for the server';

  return steer === 'unread' ? 'Waiting to be read' : undefined;
}

export type ItemProps = { chat: string; item: Item; isLast?: boolean; isAnswer?: boolean };

/** One thing of the transcript. `isLast`: nothing is below it. `isAnswer`: the last words of a turn that is over. */
export function ItemView({ chat, item, isLast, isAnswer }: ItemProps) {
  switch (item.kind) {
    case 'said':
      // Once for all that wait.
      return <Said chat={chat} said={item} waits={isLast ? waitOf(item) : undefined} />;
    case 'news':
      return <News from={item.from} text={item.text} />;
    case 'compaction':
      return <p {...stylex.props(styles.compaction)}>Compaction</p>;
    case 'text':
      return (
        <div>
          <Markdown isLive={item.isLive}>{item.text}</Markdown>
          {isAnswer && <CopyButton text={item.text} />}
        </div>
      );
    case 'page':
      return <ShownPage chat={chat} id={item.id} title={item.title} />;
    case 'step':
      return <StepRow chat={chat} step={item.step} />;
    case 'steps':
      return <Steps chat={chat} steps={item.steps} />;
    case 'work':
      return (
        <Fold
          label={`${item.isStopped ? 'Stopped after' : 'Worked for'} ${lasted(item.ms)}`}
          isStrong
          isOpenFirst={item.isOpenFirst}
        >
          {item.items.length > 0
            ? () => (
                <div {...stylex.props(styles.list, styles.inside)}>
                  {item.items.map((one, index) => (
                    <div key={one.key} {...stylex.props(spaceOver(one, item.items[index - 1]))}>
                      <ItemView chat={chat} item={one} />
                    </div>
                  ))}
                </div>
              )
            : undefined}
        </Fold>
      );
  }
}
