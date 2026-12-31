// The agents: small terminals on clouds of their own, drawn pixel by pixel.

export type Mood = 'works' | 'happy' | 'hurries';

type Look = { screen: string; hat: 'antenna' | 'headphones' | 'helmet' | 'cap' | 'none' };

/** What the agent at each place wears, and what colour it types in. */
const LOOKS: readonly Look[] = [
  { screen: '#7ee2a8', hat: 'headphones' },
  { screen: '#ffc46b', hat: 'helmet' },
  { screen: '#8fd3ff', hat: 'antenna' },
  { screen: '#ff9d8a', hat: 'cap' },
  { screen: '#d8f27a', hat: 'none' },
];

const SHELL = '#f4f1ea';
const EDGE = '#26314d';
const SHADE = '#cdd3e0';
const GLASS = '#141b2e';
const ADDED = '#2fa866';
/** The same against the night. */
const ADDED_LIT = '#5fd796';
const REMOVED = '#e2574c';

/** Shapes by rows, one letter a pixel; a dot is nothing. */
const PROMPT = ['#..', '.#.', '..#', '.#.', '#..'];
const SMILE = ['.#.', '#.#'];
const TICK = ['....#', '...#.', '#.#..', '.#...'];

type Pen = CanvasRenderingContext2D;

function box(pen: Pen, color: string, x: number, y: number, width: number, height: number) {
  pen.fillStyle = color;
  pen.fillRect(x, y, width, height);
}

function shape(pen: Pen, color: string, rows: readonly string[], x: number, y: number) {
  rows.forEach((row, dy) => {
    for (let dx = 0; dx < row.length; dx++) if (row[dx] === '#') box(pen, color, x + dx, y + dy, 1, 1);
  });
}

function hat(pen: Pen, { hat, screen }: Look, x: number, y: number) {
  switch (hat) {
    case 'headphones':
      box(pen, REMOVED, x + 3, y - 3, 13, 1);
      box(pen, REMOVED, x + 1, y - 2, 2, 2);
      box(pen, REMOVED, x + 16, y - 2, 2, 2);
      box(pen, REMOVED, x - 2, y + 3, 3, 6);
      box(pen, REMOVED, x + 18, y + 3, 3, 6);
      box(pen, REMOVED, x - 1, y, 2, 3);
      box(pen, REMOVED, x + 18, y, 2, 3);
      break;
    case 'helmet':
      box(pen, EDGE, x + 4, y - 5, 11, 5);
      box(pen, '#f7b32b', x + 5, y - 4, 9, 3);
      box(pen, '#ffd97a', x + 6, y - 4, 3, 2);
      box(pen, EDGE, x + 1, y - 1, 17, 1);
      break;
    case 'antenna':
      box(pen, SHADE, x + 9, y - 4, 1, 4);
      box(pen, screen, x + 8, y - 7, 3, 3);
      break;
    case 'cap':
      box(pen, EDGE, x + 3, y - 4, 11, 4);
      box(pen, '#3f7de0', x + 4, y - 3, 9, 3);
      box(pen, '#3f7de0', x + 13, y - 1, 7, 1);
      box(pen, EDGE, x + 13, y, 7, 1);
      break;
    case 'none':
  }
}

/** An agent whose feet stand at `x`, `y`. `look` is where its eyes go, a pixel at most to each side. */
export function drawAgent(pen: Pen, index: number, x: number, y: number, look: -1 | 0 | 1, mood: Mood, time: number) {
  const style = LOOKS[index % LOOKS.length];
  if (!style) return;
  const left = x - 9;
  const top = y - 15;
  box(pen, EDGE, left + 1, top, 17, 14);
  box(pen, EDGE, left, top + 1, 19, 12);
  box(pen, SHELL, left + 1, top + 1, 17, 12);
  box(pen, SHADE, left + 1, top + 11, 17, 2);
  box(pen, GLASS, left + 3, top + 2, 13, 9);
  // Two hands, at the keys in turn.
  const beat = Math.floor(time * (mood === 'hurries' ? 14 : 7) + index * 3) % 2;
  box(pen, EDGE, left + 2, top + 13 - beat, 3, 3);
  box(pen, EDGE, left + 14, top + 12 + beat, 3, 3);
  hat(pen, style, left, top);

  if (mood === 'happy') {
    shape(pen, style.screen, SMILE, left + 5 + look, top + 5);
    shape(pen, style.screen, SMILE, left + 11 + look, top + 5);
    return;
  }

  shape(pen, style.screen, PROMPT, left + 5 + look, top + 4);
  if ((time * 1.6 + index * 0.37) % 1 < 0.6) box(pen, style.screen, left + 10 + look, top + 8, 4, 1);
}

/** The bubble over an agent that is done with something. */
export function drawDone(pen: Pen, x: number, y: number) {
  box(pen, EDGE, x - 5, y - 9, 11, 8);
  box(pen, EDGE, x - 6, y - 8, 13, 6);
  box(pen, '#ffffff', x - 5, y - 8, 11, 6);
  box(pen, EDGE, x - 1, y - 1, 3, 1);
  box(pen, EDGE, x, y, 1, 1);
  shape(pen, ADDED, TICK, x - 2, y - 7);
}

/** What falls from a cloud where somebody works: lines added and removed. `age` goes from 0 to 1. */
export function drawChange(pen: Pen, isAdded: boolean, isNight: boolean, x: number, y: number, age: number) {
  // It thins out instead of fading, as a picture of so few colours must.
  if (age > 0.75 && Math.floor(age * 40) % 2 === 0) return;
  if (!isAdded) return box(pen, REMOVED, x - 1, y, 3, 1);
  const color = isNight ? ADDED_LIT : ADDED;
  box(pen, color, x - 1, y, 3, 1);
  box(pen, color, x, y - 1, 1, 3);
}
