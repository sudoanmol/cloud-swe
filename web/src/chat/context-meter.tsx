import { Popover } from '@base-ui/react/popover';
import type { Session } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';

import { color, screen } from '../tokens.stylex.ts';
import { pickerLook } from '../ui/picker-look.ts';
import { popup } from '../ui/popup.ts';

const styles = stylex.create({
  ring: { display: 'block', flexShrink: 0 },
  // A phone has no room for the number too.
  share: { fontVariantNumeric: 'tabular-nums', display: { default: 'inline', [screen.phone]: 'none' } },
  track: { stroke: color.lineStrong },
  used: { stroke: 'currentcolor', transitionDuration: '300ms', transitionProperty: 'stroke-dashoffset' },
  nearlyFull: { color: color.danger },
  part: {
    display: 'flex',
    flexDirection: 'column',
    gap: 7,
    padding: 13,
    borderTopColor: color.line,
    borderTopStyle: 'solid',
    borderTopWidth: { default: 1, ':first-child': 0 },
    fontSize: 13,
    fontVariantNumeric: 'tabular-nums',
    lineHeight: '18px',
  },
  line: { display: 'flex', alignItems: 'baseline', gap: 12 },
  name: { flexGrow: 1, color: color.inkMuted },
  strong: { flexGrow: 1, fontWeight: 550 },
  price: { width: 60, color: color.inkMuted, textAlign: 'end' },
  total: { fontWeight: 550 },
  bar: { height: 4, overflow: 'hidden', backgroundColor: color.active, borderRadius: 2 },
  fill: { height: '100%', backgroundColor: color.ink, borderRadius: 2 },
  full: { backgroundColor: color.danger },
  width: (share: number) => ({ width: `${share * 100}%` }),
});

const SIZE = 16;
const RADIUS = 6.5;
const ROUND = 2 * Math.PI * RADIUS;
/** From here on a summary is near. */
const NEARLY_FULL = 0.85;

const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 0 });
const short = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const price = (amount: number) => (amount > 0 && amount < 0.01 ? '<$0.01' : dollars.format(amount));

function Ring({ share }: { share: number }) {
  const circle = { cx: SIZE / 2, cy: SIZE / 2, r: RADIUS, fill: 'none', strokeWidth: 2 };

  return (
    <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden {...stylex.props(styles.ring)}>
      <circle {...circle} {...stylex.props(styles.track)} />
      <circle
        {...circle}
        strokeDasharray={ROUND}
        strokeDashoffset={ROUND * (1 - share)}
        transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
        {...stylex.props(styles.used)}
      />
    </svg>
  );
}

const PARTS = [
  ['input', 'Input'],
  ['cacheRead', 'Cache read'],
  ['cacheWrite', 'Cache write'],
  ['output', 'Output'],
] as const;

/** How much of what went into the model came from its cache, which costs far less. */
function cacheHits({ input, cacheRead, cacheWrite }: Session['usage']) {
  const sent = input + cacheRead + cacheWrite;

  return sent > 0 ? percent.format(cacheRead / sent) : undefined;
}

/** How full the model's context is, and behind it what the chat has used and cost. The live socket keeps it current. */
export default function ContextMeter({ session: { context, usage } }: { session: Session }) {
  const { tokens, limit, compactions } = context;
  const share = limit ? Math.min(1, tokens / limit) : 0;
  const isNearlyFull = share >= NEARLY_FULL;
  const hits = cacheHits(usage);
  const size = limit ? `${short.format(tokens)} of ${short.format(limit)}` : short.format(tokens);

  return (
    <Popover.Root>
      <Popover.Trigger
        openOnHover
        delay={80}
        closeDelay={120}
        aria-label={`Context: ${limit ? percent.format(share) : size}`}
        {...stylex.props(pickerLook.button, isNearlyFull && styles.nearlyFull)}
      >
        <span {...stylex.props(styles.share)}>{limit ? percent.format(share) : size}</span>
        <Ring share={share} />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="top" align="end" sideOffset={8} collisionPadding={10} {...stylex.props(popup.place)}>
          <Popover.Popup aria-label="Context and cost" {...stylex.props(popup.box, popup.medium)}>
            <div {...stylex.props(styles.part)}>
              <div {...stylex.props(styles.line)}>
                <span {...stylex.props(styles.strong)}>Context</span>
                <span>{size}</span>
              </div>
              <div {...stylex.props(styles.bar)}>
                <div {...stylex.props(styles.fill, isNearlyFull && styles.full, styles.width(share))} />
              </div>
              <div {...stylex.props(styles.line)}>
                <span {...stylex.props(styles.name)}>Compactions</span>
                <span>{compactions}</span>
              </div>
            </div>
            <div {...stylex.props(styles.part)}>
              {PARTS.map(([part, name]) => (
                <div key={part} {...stylex.props(styles.line)}>
                  <span {...stylex.props(styles.name)}>{name}</span>
                  <span>{short.format(usage[part])}</span>
                  <span {...stylex.props(styles.price)}>{price(usage.cost[part])}</span>
                </div>
              ))}
              {hits && (
                <div {...stylex.props(styles.line)}>
                  <span {...stylex.props(styles.name)}>Cache hit rate</span>
                  <span>{hits}</span>
                  <span {...stylex.props(styles.price)} />
                </div>
              )}
            </div>
            <div {...stylex.props(styles.part)}>
              <div {...stylex.props(styles.line, styles.total)}>
                <span {...stylex.props(styles.strong)}>Total cost</span>
                <span>{price(usage.cost.total)}</span>
              </div>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
