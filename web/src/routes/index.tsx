import * as stylex from '@stylexjs/stylex';
import { createFileRoute } from '@tanstack/react-router';

import { Centered } from '../ui/centered.tsx';

export const Route = createFileRoute('/')({ component: Home });

const styles = stylex.create({
  name: { fontSize: '1.5rem', fontWeight: 600, letterSpacing: '-0.02em' },
});

function Home() {
  return (
    <Centered>
      <h1 {...stylex.props(styles.name)}>cloud-swe</h1>
    </Centered>
  );
}
