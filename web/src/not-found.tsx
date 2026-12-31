import * as stylex from '@stylexjs/stylex';
import { Link } from '@tanstack/react-router';

import { Centered } from './ui/centered.tsx';

const styles = stylex.create({
  text: { margin: 0 },
  link: { color: 'inherit', padding: '0.75rem' },
});

export function NotFound() {
  return (
    <Centered>
      <p {...stylex.props(styles.text)}>There is no page here.</p>
      <Link to="/" {...stylex.props(styles.link)}>
        Go to the start
      </Link>
    </Centered>
  );
}
