import * as stylex from '@stylexjs/stylex';

import agentDay from '../art/agent-day.png';
import agentNight from '../art/agent-night.png';
import phoneDay from '../art/clouds-phone-day.png';
import phoneNight from '../art/clouds-phone-night.png';
import setupDay from '../art/clouds-setup-day.png';
import setupNight from '../art/clouds-setup-night.png';
import wideDay from '../art/clouds-wide-day.png';
import wideNight from '../art/clouds-wide-night.png';

const DARK = '(prefers-color-scheme: dark)';
// The phone's drawing is as tall as a phone and no wider.
const PHONE = '(max-width: 520px)';

// From here on the wider drawing fills the page beside the sidebar, and its sky ends below the words.
const LARGE = '@media (min-width: 1443px)';

// Each pixel of the drawing is a whole number of the screen's, so it takes a larger one before it no longer reaches.
const styles = stylex.create({
  box: { position: 'absolute', inset: 0, overflow: 'hidden', containerType: 'inline-size', pointerEvents: 'none' },
  picture: {
    position: 'absolute',
    bottom: 0,
    left: '50%',
    display: 'block',
    maxWidth: 'none',
    imageRendering: 'pixelated',
    transform: 'translateX(-50%)',
  },
  home: {
    width: {
      default: 390 * 3,
      '@container (max-width: 390px)': 130 * 3,
      '@container (min-width: 391px) and (max-width: 520px)': 130 * 4,
      '@container (min-width: 521px) and (max-width: 799px)': 390 * 3,
      '@container (min-width: 1171px)': 390 * 4,
      [LARGE]: {
        default: 480 * 3,
        '@container (min-width: 1441px) and (max-width: 1920px)': 480 * 4,
        '@container (min-width: 1921px)': 480 * 6,
      },
    },
  },
  setup: {
    width: {
      default: 480 * 3,
      '@container (max-width: 960px)': 480 * 2,
      '@container (min-width: 1441px) and (max-width: 1920px)': 480 * 4,
      '@container (min-width: 1921px)': 480 * 6,
    },
  },
  agent: { display: 'block', width: 96, height: 68, imageRendering: 'pixelated' },
});

/** The clouds along a page's lower edge. */
export function Clouds({ of }: { of: 'home' | 'setup' }) {
  const isHome = of === 'home';

  return (
    <div aria-hidden {...stylex.props(styles.box)}>
      <picture>
        {isHome && <source media={`${PHONE} and ${DARK}`} srcSet={phoneNight} />}
        {isHome && <source media={PHONE} srcSet={phoneDay} />}
        {isHome && <source media={`(min-width: 1443px) and ${DARK}`} srcSet={setupNight} />}
        {isHome && <source media="(min-width: 1443px)" srcSet={setupDay} />}
        <source media={DARK} srcSet={isHome ? wideNight : setupNight} />
        <img src={isHome ? wideDay : setupDay} alt="" {...stylex.props(styles.picture, styles[of])} />
      </picture>
    </div>
  );
}

/** One of the agents that live in them. */
export function Agent() {
  return (
    <picture>
      <source media={DARK} srcSet={agentNight} />
      <img src={agentDay} alt="" width={96} height={68} {...stylex.props(styles.agent)} />
    </picture>
  );
}
