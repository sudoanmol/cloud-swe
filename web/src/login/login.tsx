import type { SignInOutcome } from '@cloud-swe/protocol/credentials';
import * as stylex from '@stylexjs/stylex';
import { useEffect, useRef, useState } from 'react';

import { ease, font, pixelSize } from '../tokens.stylex.ts';
import { Centered } from '../ui/centered.tsx';
import { Name } from '../ui/name.tsx';
import { UpperEdge } from '../ui/upper-edge.tsx';
import { PROBLEMS } from './outcome.ts';
import { SignInButton } from './sign-in-button.tsx';
import type { Sky } from './sky.ts';

const DARK = '@media (prefers-color-scheme: dark)';
const STILL = '@media (prefers-reduced-motion: reduce)';
const PHONE = '@media (min-width: 380px)';
const TABLET = '@media (min-width: 700px)';
const DESK = '@media (min-width: 1100px)';
const WIDE = '@media (min-width: 1400px)';
/** A phone on its side. */
const FLAT = '@media (max-height: 500px)';

/** As long as the clouds take to part (`CLEAR_MS` in sky.ts, which isn't loaded yet when this is). */
const LEAVE_MS = 1_100;
/** Who comes back signed in sees the agents for a moment before they leave. */
const GREET_MS = 700;

const rise = stylex.keyframes({ from: { opacity: 0, transform: 'translateY(8px)' } });
const appear = stylex.keyframes({ from: { opacity: 0 } });

const styles = stylex.create({
  // The colours of the painted sky, for until it is painted, and for a browser that can't paint it.
  page: { position: 'fixed', zIndex: 1, inset: 0, isolation: 'isolate' },
  // The app is there already, and takes what is pressed.
  over: { pointerEvents: 'none' },
  sky: {
    position: 'absolute',
    zIndex: -1,
    inset: 0,
    backgroundImage: {
      default: 'linear-gradient(#5aa3ec, #9acdf8 45%, #d3ecfc 78%, #ffffff)',
      [DARK]: 'linear-gradient(#080b18, #101a36 45%, #22335c 78%, #6b80b4)',
    },
    transitionDuration: '300ms',
    transitionProperty: 'opacity',
  },
  // The clouds part on a canvas, and behind it is then the page.
  parting: { backgroundImage: 'none', opacity: { default: 1, [STILL]: 0 } },
  fading: { opacity: 0 },
  canvas: { display: 'block', width: '100%', height: '100%', imageRendering: 'pixelated' },
  name: { transitionDuration: '300ms', transitionProperty: 'opacity', transitionTimingFunction: ease.out },
  raised: {
    transform: {
      default: 'translateY(-6.5rem) scale(2)',
      [PHONE]: 'translateY(-6.75rem) scale(2.5)',
      [TABLET]: 'translateY(-7.5rem) scale(3)',
      [DESK]: 'translateY(-8rem) scale(4)',
      [WIDE]: 'translateY(-8.5rem) scale(5)',
      [FLAT]: 'translateY(-6rem) scale(3)',
    },
  },
  below: {
    position: 'absolute',
    top: 'calc(var(--screen) / 2 - 3.5rem)',
    insetInline: 0,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    paddingInline: '1.5rem',
    fontFamily: font.pixel,
    textAlign: 'center',
    transitionDuration: '200ms',
    transitionProperty: 'opacity',
    transitionTimingFunction: ease.out,
  },
  gone: { opacity: 0 },
  line: {
    margin: 0,
    marginBottom: '1.75rem',
    fontSize: { default: pixelSize.small, [WIDE]: pixelSize.whole },
    lineHeight: 1.3,
    textWrap: 'balance',
  },
  arriving: {
    animationDuration: '500ms',
    animationFillMode: 'backwards',
    animationName: { default: rise, [STILL]: appear },
    animationTimingFunction: ease.out,
  },
  second: { animationDelay: '70ms' },
});

/** A file of its own: nobody who is signed in needs it. Without it the gradient stays, and nothing else is missed. */
const loadSky = () => import('./sky.ts').catch(() => undefined);

/** The sky once it is painted, null where it can't be, and undefined until that is known. */
function useSky(canvas: React.RefObject<HTMLCanvasElement | null>) {
  const [sky, setSky] = useState<Sky | null>();

  useEffect(() => {
    let isOver = false;
    let started: Sky | undefined;

    const start = async () => {
      const file = await loadSky();
      if (!isOver && canvas.current) started = file?.startSky(canvas.current);
      await new Promise((resolve) => setTimeout(resolve, GREET_MS));
      if (!isOver) setSky(started ?? null);
    };

    void start();

    return () => {
      isOver = true;
      started?.stop();
    };
  }, [canvas]);

  return sky;
}

/** The colours at the sky's upper edge, as in shader.ts. */
const EDGES = ['#4a94e4', '#070a17'];

/** Lets the sky go on behind the phone's status bar, which takes its colour from the page's head. */
function useSkyInBars() {
  useEffect(() => {
    const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name=theme-color]')];
    const before = metas.map(({ content }) => content);
    const paint = (colors: string[]) => metas.forEach((meta, index) => (meta.content = colors[index] ?? meta.content));
    paint(EDGES);

    return () => paint(before);
  }, []);
}

type Props = {
  isSignedIn: boolean | undefined;
  /** How the sign-in ended that this browser just came back from. */
  outcome: SignInOutcome | undefined;
  /** The clouds begin to part, so the app has to be behind them. */
  onParting: () => void;
  /** They have parted, and nothing is left of the login. */
  onGone: () => void;
};

/** What the start page is to somebody who isn't signed in: a sky with the agents in it, and the way in. */
export function Login({ isSignedIn, outcome, onParting, onGone }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const sky = useSky(canvas);
  useSkyInBars();
  const [isLeaving, setLeaving] = useState(false);
  const isParting = isSignedIn === true && sky !== undefined;
  const isFinishing = isSignedIn === true || (outcome === 'done' && isSignedIn === undefined);
  const isHurried = isLeaving || isFinishing;

  useEffect(() => sky?.hurry(isHurried), [sky, isHurried]);

  useEffect(() => {
    if (!isParting) return undefined;
    sky?.clear();
    onParting();
    const timer = setTimeout(onGone, LEAVE_MS);

    return () => clearTimeout(timer);
  }, [isParting, sky, onParting, onGone]);

  return (
    <div {...stylex.props(styles.page, isParting && styles.over)}>
      <div aria-hidden {...stylex.props(styles.sky, isParting && (sky ? styles.parting : styles.fading))}>
        <canvas ref={canvas} {...stylex.props(styles.canvas)} />
      </div>
      {!isParting && <UpperEdge of="sky" />}
      <Centered>
        <Name style={[styles.name, styles.raised, isParting && styles.gone]} />
        <div inert={isParting} {...stylex.props(styles.below, isParting && styles.gone)}>
          <output {...stylex.props(styles.line, styles.arriving)}>
            {outcome && !isHurried ? PROBLEMS[outcome] : 'Run coding agents, each on a cloud sandbox of its own.'}
          </output>
          <div {...stylex.props(styles.arriving, styles.second)}>
            <SignInButton isFinishing={isFinishing} onLeave={setLeaving} />
          </div>
        </div>
      </Centered>
    </div>
  );
}
