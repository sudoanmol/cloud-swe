import { drawAgent, drawChange, drawDone, type Mood } from './agent.ts';
import { AGENTS, FRAGMENT, VERTEX } from './shader.ts';

/** Where each agent floats, as a part of the screen: around the words, never behind them. */
const WIDE = [
  [0.11, 0.35],
  [0.81, 0.29],
  [0.36, 0.17],
  [0.86, 0.58],
  [0.63, 0.13],
] as const;

const NARROW = [
  [0.25, 0.225],
  [0.77, 0.15],
  [0.24, 0.73],
  [0.76, 0.69],
  [0.53, 0.84],
] as const;

/** A phone on its side. */
const FLAT = [
  [0.09, 0.45],
  [0.9, 0.27],
  [0.2, 0.8],
  [0.84, 0.66],
  [0.5, 0.93],
] as const;

const FRAME_MS = 1000 / 30;
/** Where a picture takes longer than `SLOW_MS`, usually because there is no graphics chip, one is enough every so often. */
const SLOW_FRAME_MS = 500;
const SLOW_MS = 16;
/** So many of the first pictures are timed, and the quickest counts. */
const TIMED = 4;
/** How long the clouds take to part. */
export const CLEAR_MS = 1_100;
const NEVER = -1e6;

type Change = { x: number; y: number; since: number; isAdded: boolean };

export type Sky = {
  /** The agents hurry, for as long as something is on its way. */
  hurry: (isOn: boolean) => void;
  /** Parts the clouds, unless the person wants no motion. The sky is empty after `CLEAR_MS`. */
  clear: () => void;
  stop: () => void;
};

const easeInOut = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2);
const easeOut = (t: number) => 1 - (1 - t) ** 4;

function programOf(gl: WebGL2RenderingContext) {
  const program = gl.createProgram();

  for (const [type, source] of [
    [gl.VERTEX_SHADER, VERTEX],
    [gl.FRAGMENT_SHADER, FRAGMENT],
  ] as const) {
    const shader = gl.createShader(type);
    if (!shader) return undefined;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }

  gl.linkProgram(program);

  return gl.getProgramParameter(program, gl.LINK_STATUS) === true ? program : undefined;
}

/** Paints the sky on a canvas until it is stopped. Undefined where the browser has no WebGL: the page's gradient stays. */
export function startSky(canvas: HTMLCanvasElement): Sky | undefined {
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: true, powerPreference: 'low-power' });
  const sprites = document.createElement('canvas');
  const pen = sprites.getContext('2d', { willReadFrequently: true });
  const program = gl && programOf(gl);
  if (!gl || !pen || !program) return undefined;
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const at = {
    size: uniform('size'),
    time: uniform('time'),
    cleared: uniform('cleared'),
    night: uniform('night'),
    sway: uniform('sway'),
    middle: uniform('middle'),
    wind: uniform('wind'),
    agents: uniform('agents'),
  };

  const isStill = matchMedia('(prefers-reduced-motion: reduce)');
  const isNight = matchMedia('(prefers-color-scheme: dark)');
  const listening = new AbortController();
  const { signal } = listening;
  const started = performance.now();
  const agents = Array.from({ length: AGENTS }, () => ({ x: 0, y: 0, hopSince: NEVER }));
  const positions = new Float32Array(AGENTS * 2);
  let changes: Change[] = [];
  /** In the picture's own pixels. */
  let width = 1;
  let height = 1;
  /** How many of the page's pixels one of the picture's is wide. */
  let pixel = 3;
  let pointer = { x: 0, y: 0, isKnown: false, movedAt: NEVER };
  /** The pointer as the clouds feel it: it comes after, and dies down once the pointer rests. */
  const wind = { x: 0, y: 0, force: 0 };
  const sway = { x: 0, y: 0 };
  let isHurried = false;
  let clearSince: number | undefined;
  let frame = 0;
  const took: number[] = [];
  let isSlow = false;
  /** When it was last painted. Nothing counts as painted until then. */
  let last = NEVER;

  function fit() {
    const ratio = window.devicePixelRatio || 1;
    const { clientWidth, clientHeight } = canvas;
    // Whole pixels of the screen, or some of the picture's would be wider than others.
    const real = Math.max(
      1,
      Math.round(
        (Math.min(clientWidth, clientHeight * 1.4) < 700 ? 2 : Math.max(3, Math.round(clientWidth / 560))) * ratio,
      ),
    );
    pixel = real / ratio;
    width = Math.ceil(clientWidth / pixel);
    height = Math.ceil(clientHeight / pixel);
    canvas.width = width;
    canvas.height = height;
    sprites.width = width;
    sprites.height = height;
    gl?.viewport(0, 0, width, height);
    last = NEVER;
  }

  const agentUnder = (x: number, y: number) =>
    agents.find((agent) => Math.abs(agent.x - x) < 16 && y > agent.y - 20 && y < agent.y + 10);

  function moveAgents(time: number, now: number, leaving: number) {
    const upright = width * pixel < 700 || width < height * 1.1 ? NARROW : WIDE;
    const places = height * pixel < 500 ? FLAT : upright;

    agents.forEach((agent, index) => {
      const [x, y] = places[index] ?? [0.5, 0.5];
      // They come in one after another, each from its own side.
      const arrived = isStill.matches ? 1 : easeOut(Math.min(1, Math.max(0, (time - index * 0.09) / 1.2)));
      const from = x < 0.5 ? -40 : width + 40;
      const drift = Math.sin(time * 0.17 + index * 2.1) * Math.min(16, width * 0.05);
      const hop = Math.min(1, (now - agent.hopSince) / 420);
      // Blown aside as well, but never out of the pointer's reach.
      const [dx, dy] = [agent.x - wind.x, agent.y - wind.y];
      const push = (wind.force * 0.25 * Math.exp(-(dx * dx + dy * dy) / 1_600)) / (Math.hypot(dx, dy) + 6);
      agent.x = Math.round(from + (x * width + drift - sway.x * 18 + dx * push - from) * arrived);
      agent.y = Math.round(
        y * height +
          Math.sin(time * 0.9 + index * 1.7) * 2 +
          dy * push -
          sway.y * 8 -
          Math.sin(hop * Math.PI) * 7 -
          leaving ** 2 * height * 1.1,
      );
      positions[index * 2] = agent.x;
      positions[index * 2 + 1] = agent.y;
    });
  }

  function blow(now: number) {
    const isMoving = now - pointer.movedAt < 700;
    const force = isMoving ? 24 : Number(pointer.isKnown) * 12;
    wind.x += (pointer.x - wind.x) * 0.16;
    wind.y += (pointer.y - wind.y) * 0.16;
    wind.force += (force - wind.force) * (force > wind.force ? 0.14 : 0.05);
    // The picture is a window: what is near moves more, and against the pointer.
    sway.x += ((pointer.isKnown ? pointer.x / width - 0.5 : 0) - sway.x) * 0.07;
    sway.y += ((pointer.isKnown ? pointer.y / height - 0.5 : 0) - sway.y) * 0.07;
  }

  function drawSprites(time: number, now: number) {
    if (!pen) return;
    pen.clearRect(0, 0, width, height);
    const isDue = Math.random() < (isHurried ? 0.5 : 0.16);
    const busy = agents[Math.floor(Math.random() * AGENTS)];
    if (isDue && busy && clearSince === undefined && !isStill.matches)
      changes.push({
        x: busy.x + Math.round((Math.random() - 0.5) * 28),
        y: busy.y + 9,
        since: now,
        isAdded: Math.random() < 0.7,
      });
    changes = changes.filter(({ since }) => now - since < 1_800);

    for (const { x, y, since, isAdded } of changes) {
      const age = (now - since) / 1_800;
      drawChange(pen, isAdded, isNight.matches, x, Math.round(y + age * 34), age);
    }

    agents.forEach((agent, index) => {
      const isHappy = now - agent.hopSince < 1_600 || clearSince !== undefined;
      const mood: Mood = isHappy ? 'happy' : 'works';
      const aside = pointer.isKnown ? Math.sign(Math.round((pointer.x - agent.x) / 40)) : 0;
      const look = aside > 0 ? 1 : 0;
      drawAgent(
        pen,
        index,
        agent.x,
        agent.y + 1,
        aside < 0 ? -1 : look,
        isHurried && !isHappy ? 'hurries' : mood,
        time,
      );
      // Now and then one of them is done with something.
      const isDone = (time * 0.9 + index * 4.3) % 21 < 2.2 && time > 3;
      if (isDone || (isHappy && clearSince === undefined))
        drawDone(pen, agent.x, agent.y - (index % 5 === 4 ? 17 : 23));
    });
  }

  function paint(now: number) {
    if (!gl) return;
    // Somebody who wants no motion gets a picture.
    const time = isStill.matches ? 40 : (now - started) / 1000;
    const leaving = clearSince === undefined ? 0 : Math.min(1, (now - clearSince) / CLEAR_MS);
    if (!isStill.matches) blow(now);
    moveAgents(time, now, leaving);
    drawSprites(time, now);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sprites);
    gl.uniform2f(at.size, width, height);
    gl.uniform1f(at.time, time);
    gl.uniform1f(at.cleared, easeInOut(leaving));
    gl.uniform1f(at.night, isNight.matches ? 1 : 0);
    gl.uniform2f(at.sway, sway.x, sway.y);
    gl.uniform3f(at.wind, wind.x, wind.y, wind.force);
    gl.uniform2f(at.middle, width / 2, height / 2);
    gl.uniform2fv(at.agents, positions);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Waits until a picture is really there, which the browser otherwise leaves to later. */
  function timePaint(now: number) {
    const began = performance.now();
    paint(now);
    gl?.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    took.push(performance.now() - began);
    isSlow = took.length === TIMED && Math.min(...took) > SLOW_MS;
  }

  function tick(now: number) {
    frame = requestAnimationFrame(tick);
    // At the screen's own pace while something answers the person. Otherwise half of it is plenty, and spares a phone.
    const isAnswering = clearSince !== undefined || (now - pointer.movedAt < 1_500 && !isSlow);
    if (!isAnswering && now - last < (isSlow ? SLOW_FRAME_MS : FRAME_MS - 2)) return;
    if (isStill.matches && last > 0) return;
    last = now;
    if (took.length < TIMED) timePaint(now);
    else paint(now);
  }

  fit();
  frame = requestAnimationFrame(tick);
  const resized = new ResizeObserver(fit);
  resized.observe(canvas);
  isNight.addEventListener('change', () => void (last = NEVER), { signal });

  window.addEventListener(
    'pointermove',
    ({ clientX, clientY, pointerType }) => {
      if (pointerType === 'touch') return;
      if (!pointer.isKnown) [wind.x, wind.y] = [clientX / pixel, clientY / pixel];
      pointer = { x: clientX / pixel, y: clientY / pixel, isKnown: true, movedAt: performance.now() };
      const agent = agentUnder(pointer.x, pointer.y);
      if (agent && performance.now() - agent.hopSince > 1_600) agent.hopSince = performance.now();
    },
    { signal, passive: true },
  );
  window.addEventListener(
    'pointerdown',
    ({ clientX, clientY }) => {
      const [x, y] = [clientX / pixel, clientY / pixel];
      const agent = agentUnder(x, y);
      if (agent) agent.hopSince = performance.now();
      // A press is a gust. A finger leaves nothing behind that the clouds would go on giving way to.
      Object.assign(wind, { x, y, force: 48 });
      if (!pointer.isKnown) Object.assign(pointer, { x, y });
    },
    { signal, passive: true },
  );
  document.documentElement.addEventListener('pointerleave', () => void (pointer.isKnown = false), { signal });

  return {
    hurry: (isOn) => void (isHurried = isOn),
    clear: () => {
      if (!isStill.matches) clearSince ??= performance.now();
    },
    stop: () => {
      cancelAnimationFrame(frame);
      resized.disconnect();
      listening.abort();
    },
  };
}
