import type { Snapshot } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';

import { color } from '../tokens.stylex.ts';
import { useSeconds } from '../ui/seconds.ts';
import { doingOf } from './doing.ts';
import { lasted } from './steps.ts';
import { busySince } from './turns.ts';

const STILL = '@media (prefers-reduced-motion: reduce)';
// Each of the four in its turn, clockwise.
const light = stylex.keyframes({ '0%, 24%': { opacity: 1 }, '25%, 100%': { opacity: 0.28 } });

const styles = stylex.create({
  line: {
    display: 'flex',
    alignItems: 'center',
    gap: 9,
    minHeight: 30,
    color: color.sky,
    fontSize: 13,
    fontWeight: 500,
    lineHeight: '20px',
  },
  waits: { color: color.inkMuted },
  time: { color: color.inkFaint, fontVariantNumeric: 'tabular-nums', fontWeight: 400 },
  pixels: {
    display: 'grid',
    gridTemplateColumns: 'repeat(2, 5px)',
    gap: 2,
    flexShrink: 0,
    marginInline: 1,
  },
  pixel: {
    height: 5,
    backgroundColor: 'currentcolor',
    opacity: 0.28,
    animationDuration: '1.1s',
    animationIterationCount: 'infinite',
    animationName: { default: light, [STILL]: 'none' },
    animationTimingFunction: 'step-end',
  },
  slow: { animationDuration: '2.2s' },
  delay: (share: number) => ({ animationDelay: `${share}s` }),
});

/** Where in its round each pixel is, from the top left on. */
const ROUND = [0, 0.25, 0.75, 0.5];

function Pixels({ isSlow }: { isSlow: boolean }) {
  return (
    <span aria-hidden {...stylex.props(styles.pixels)}>
      {ROUND.map((share) => (
        <span
          key={share}
          {...stylex.props(styles.pixel, isSlow && styles.slow, styles.delay((share - 1) * (isSlow ? 2.2 : 1.1)))}
        />
      ))}
    </span>
  );
}

/** The line under the transcript while the chat is at something: what, and for how long. */
export function Now({ snapshot }: { snapshot: Snapshot }) {
  const now = useSeconds();
  const doing = doingOf(snapshot.session, snapshot.live.message !== null);
  if (!doing) return null;
  const { words, isWaiting, until } = doing;
  const since = busySince(snapshot);
  const left = until ? Math.ceil((Date.parse(until) - now) / 1000) : undefined;
  const again = left !== undefined && left > 0 ? `, trying again in ${lasted(left * 1000)}` : ', trying again';

  return (
    <div {...stylex.props(styles.line, isWaiting && styles.waits)}>
      <Pixels isSlow={isWaiting} />
      <span>
        {words}
        {left !== undefined && again}
      </span>
      {left === undefined && since && (
        <span aria-hidden {...stylex.props(styles.time)}>
          {lasted(now - Date.parse(since))}
        </span>
      )}
    </div>
  );
}
