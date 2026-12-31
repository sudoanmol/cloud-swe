import type { LIVE_CLOSED, LiveFrame, LiveRequest, LiveTopic } from '@cloud-swe/protocol/live';

/** A frame about something this client follows. */
export type TopicFrame = Exclude<LiveFrame, { kind: 'pong' }>;
type Follow = { topic: () => LiveTopic; onFrame: (frame: TopicFrame) => void };

type Told = {
  /** A new connection is open. */
  opened: () => void;
  /** Whether somebody is signed in, with the first word on each connection. */
  signedIn: (isSignedIn: boolean) => void;
  /** Whether the server can be reached: no after a few attempts in a row, yes when it answers again. */
  reachable: (isReachable: boolean) => void;
};

/** The server's code for a connection that nobody is signed in on. The type keeps it the protocol's own. */
const SIGNED_OUT: (typeof LIVE_CLOSED)['signedOut'] = 4401;
/** How long a connection may take to open, or to answer a ping. */
const ANSWER_MS = 5_000;
/** After this long without a frame the server is asked whether it is still there. */
const SILENCE_MS = 30_000;
const RETRY_FIRST_MS = 500;
const RETRY_MOST_MS = 30_000;
/** About four seconds of attempts, in which a restarted server is back. */
const UNREACHABLE_AFTER = 4;

/**
 * The page's one connection to the server. It opens with the first thing followed and then stays. When it breaks it opens
 * again by itself and follows everything anew, so nobody who follows has to know.
 */
export class LiveSocket {
  readonly #address: string;
  readonly #told: Told;
  readonly #follows = new Map<number, Follow>();
  #socket: WebSocket | undefined;
  /** The one thing it waits for: an answer, the end of a silence, or the next attempt. */
  #timer: ReturnType<typeof setTimeout> | undefined;
  #lastId = 0;
  #failures = 0;
  /** The server lets anyone connect, and only then turns away who isn't signed in. */
  #isAnswered = false;

  constructor(address: string, told: Told) {
    this.#address = address;
    this.#told = told;
  }

  /** Follows a topic until the returned function is called. `topic` is asked again for every new connection. */
  follow(topic: () => LiveTopic, onFrame: (frame: TopicFrame) => void): () => void {
    const id = ++this.#lastId;
    this.#follows.set(id, { topic, onFrame });
    if (!this.#socket) this.#connect();
    else if (this.#isOpen()) this.#send({ kind: 'follow', id, topic: topic() });

    return () => {
      if (this.#follows.delete(id) && this.#isOpen()) this.#send({ kind: 'unfollow', id });
    };
  }

  /**
   * For when the page is shown again or the network is back: a phone drops the connections of a page it puts to sleep
   * without a word, and the wait for the next attempt may be long.
   */
  wake() {
    if (this.#isOpen()) this.#ping();
    else if (!this.#socket && this.#follows.size > 0) this.#connect();
  }

  #isOpen() {
    return this.#socket?.readyState === WebSocket.OPEN;
  }

  #send(request: LiveRequest) {
    this.#socket?.send(JSON.stringify(request));
  }

  #wait(ms: number, then: () => void) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(then, ms);
  }

  #connect() {
    const socket = new WebSocket(this.#address);
    this.#socket = socket;
    this.#isAnswered = false;
    this.#wait(ANSWER_MS, () => this.#giveUp());

    socket.addEventListener('open', () => {
      if (this.#socket !== socket) return;
      for (const [id, { topic }] of this.#follows) this.#send({ kind: 'follow', id, topic: topic() });
      this.#wait(SILENCE_MS, () => this.#ping());
      this.#told.opened();
    });
    socket.addEventListener('message', ({ data }) => {
      if (this.#socket === socket) this.#receive(String(data));
    });
    socket.addEventListener('close', ({ code }) => {
      if (this.#socket === socket) this.#lost(code);
    });
  }

  #ping() {
    this.#send({ kind: 'ping' });
    this.#wait(ANSWER_MS, () => this.#giveUp());
  }

  #answered() {
    if (this.#failures >= UNREACHABLE_AFTER) this.#told.reachable(true);
    this.#failures = 0;
  }

  #receive(text: string) {
    this.#answered();
    this.#wait(SILENCE_MS, () => this.#ping());
    if (!this.#isAnswered) this.#told.signedIn(true);
    this.#isAnswered = true;
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- from our own server, which types what it sends; the schemas would triple the page's code.
    const frame: LiveFrame = JSON.parse(text);
    if (frame.kind !== 'pong') this.#follows.get(frame.id)?.onFrame(frame);
  }

  /** A dead connection can take minutes to say that it closed, so nobody waits for that. */
  #giveUp() {
    const socket = this.#socket;
    this.#lost();
    socket?.close();
  }

  #lost(code?: number) {
    this.#socket = undefined;
    clearTimeout(this.#timer);
    // Until somebody signs in, which opens the page anew, or in another tab, after which this one is shown again.
    if (code === SIGNED_OUT) {
      this.#answered();
      this.#told.signedIn(false);

      return;
    }

    const longest = Math.min(RETRY_MOST_MS, RETRY_FIRST_MS * 2 ** this.#failures++);
    if (this.#failures === UNREACHABLE_AFTER) this.#told.reachable(false);
    // Spread out, so the devices don't all come back to a restarted server at once.
    this.#wait(longest * (0.5 + Math.random() / 2), () => this.#connect());
  }
}
