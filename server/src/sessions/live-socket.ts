import { LIVE_CLOSED, type LiveFrame, LiveRequest, type LiveTopic, type SessionsEvent } from '@cloud-swe/protocol/live';
import type { Server, ServerWebSocket, WebSocketHandler } from 'bun';
import { Cause, Effect, Fiber, Latch } from 'effect';

import { sessionOf, signedIn } from '../account/sign-in.ts';
import { apiError, logFault } from '../lib/errors.ts';
import type { Services } from '../services.ts';
import { conversationFrames, runFeed } from './events.ts';
import { cursorOf, listChanges, listSessions } from './list.ts';

/** What the server knows of one connection. */
export type Connection = {
  /** Undefined on one that nobody is signed in on, which is closed as soon as it is open. */
  token: string | undefined;
  /** Open while the socket takes more: what the client follows waits for it. */
  ready: Latch.Latch;
  /** What the client follows, by its own ID. */
  follows: Map<number, Fiber.Fiber<void>>;
  /** Looks at the sign-in. */
  watch: Fiber.Fiber<void> | undefined;
};

type Socket = ServerWebSocket<Connection>;
type ConversationTopic = Extract<LiveTopic, { kind: 'conversation' }>;

const LIST_PAGE = 50;
const FOLLOWS_LIMIT = 32;
// A frame below this is sent as it is.
const COMPRESS_FROM_BYTES = 1024;
/** RFC 6455: the server goes away. */
const GOING_AWAY = 1001;

/** The live connections of clients: each gets the state of what it follows, then every change to it. */
export class LiveSockets {
  readonly #services: Services;
  readonly #open = new Set<Socket>();

  constructor(services: Services) {
    this.#services = services;
  }

  /** Makes a request a connection. A client can't read why a handshake was refused, so an unsigned one is closed after. */
  upgrade(request: Request, server: Server<Connection>): Response | undefined {
    const token = sessionOf(this.#services, request);
    const data: Connection = { token, ready: Latch.makeUnsafe(true), follows: new Map(), watch: undefined };

    if (server.upgrade(request, { data })) return undefined;

    return apiError(token ? 'invalid_request' : 'unauthorized');
  }

  readonly handler: WebSocketHandler<Connection> = {
    maxPayloadLength: 16 * 1024,
    perMessageDeflate: true,
    // The client starts anew, instead of missing what was dropped.
    closeOnBackpressureLimit: true,
    // Bun pings, and closes a connection that doesn't answer for this many seconds.
    idleTimeout: 60,
    open: (socket) => {
      const { token } = socket.data;

      if (token === undefined) {
        socket.close(LIVE_CLOSED.signedOut);

        return;
      }

      this.#open.add(socket);
      socket.data.watch = Effect.runFork(this.#watchSignIn(socket, token));
    },
    message: (socket, message) => this.#receive(socket, message),
    drain: (socket) => void socket.data.ready.openUnsafe(),
    close: (socket) => this.#forget(socket),
  };

  /** Ends every connection. Their clients connect again, to the next server. */
  close() {
    for (const socket of this.#open) this.#drop(socket, GOING_AWAY);
  }

  #drop(socket: Socket, code: number) {
    this.#forget(socket);
    socket.close(code);
  }

  #forget(socket: Socket) {
    const { follows, watch } = socket.data;
    this.#open.delete(socket);
    for (const fiber of [...follows.values(), ...(watch ? [watch] : [])]) Effect.runFork(Fiber.interrupt(fiber));
    follows.clear();
  }

  #watchSignIn(socket: Socket, token: string): Effect.Effect<void> {
    return Effect.sleep(this.#services.env.LIVE_CHECK_MS).pipe(
      Effect.map(() => signedIn(this.#services, token)),
      Effect.repeat({ while: (isSignedIn) => isSignedIn }),
      Effect.andThen(Effect.sync(() => this.#drop(socket, LIVE_CLOSED.signedOut))),
    );
  }

  #receive(socket: Socket, message: string | Buffer) {
    // One that is being closed.
    if (!this.#open.has(socket)) return;
    const request = LiveRequest.safeParse(jsonOf(String(message))).data;
    const { follows } = socket.data;

    switch (request?.kind) {
      case 'ping':
        send(socket, { kind: 'pong' });
        break;
      case 'unfollow':
        this.#unfollow(socket, request.id);
        break;
      case 'follow':
        this.#unfollow(socket, request.id);
        if (follows.size >= FOLLOWS_LIMIT) this.#drop(socket, LIVE_CLOSED.badRequest);
        else this.#follow(socket, request.id, request.topic);
        break;
      case undefined:
        this.#drop(socket, LIVE_CLOSED.badRequest);
    }
  }

  #unfollow({ data: { follows } }: Socket, id: number) {
    const fiber = follows.get(id);
    follows.delete(id);
    if (fiber) Effect.runFork(Fiber.interrupt(fiber));
  }

  #follow(socket: Socket, id: number, topic: LiveTopic) {
    const { follows } = socket.data;

    const fiber: Fiber.Fiber<void> = Effect.runFork(
      // Not before the map has the fiber, which its end takes out.
      Effect.yieldNow.pipe(
        Effect.andThen(topic.kind === 'sessions' ? this.#sessions(socket, id) : this.#conversation(socket, id, topic)),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            if (Cause.hasInterruptsOnly(cause)) return;
            logFault('Live topic failed', Cause.squash(cause));
            send(socket, { kind: 'ended', id, code: 'internal_error' });
          }),
        ),
        Effect.ensuring(Effect.sync(() => void (follows.get(id) === fiber && follows.delete(id)))),
      ),
    );

    follows.set(id, fiber);
  }

  /** The main list: its first page, then the rows that changed. */
  #sessions(socket: Socket, id: number): Effect.Effect<never> {
    const { db, env } = this.#services;
    const pending = new Set<string>();
    let isFirst = true;

    const next = (): SessionsEvent | undefined => {
      const ids = [...pending];
      pending.clear();

      if (!isFirst) return ids.length > 0 ? { kind: 'changes', ...listChanges(db, ids) } : undefined;
      isFirst = false;
      const { sessions, next: end } = listSessions(db, 'activity', undefined, LIST_PAGE);

      return { kind: 'snapshot', sessions, nextCursor: cursorOf('activity', end) };
    };

    return runFeed({
      ready: socket.data.ready,
      checkMs: env.LIVE_CHECK_MS,
      subscribe: (listener) =>
        db.onListChange((sessionId) => {
          pending.add(sessionId);
          listener();
        }),
      send: async () => {
        const event = next();
        if (event) send(socket, { kind: 'sessions', id, event });
      },
    });
  }

  #conversation(socket: Socket, id: number, topic: ConversationTopic): Effect.Effect<void> {
    const { sessions, env } = this.#services;
    const { sessionId, conversationId, after } = topic;
    const end = (code: Extract<LiveFrame, { kind: 'ended' }>['code']) => send(socket, { kind: 'ended', id, code });

    return Effect.gen(function* () {
      const session = sessions.get(sessionId);
      if (!session) return end('session_not_found');
      const source = yield* Effect.promise(() => session.follow(conversationId));
      if (!source.ok) return end(source.code);
      const frames = conversationFrames(source.value, after, env.LIVE_CHECK_MS);

      const feed = runFeed({
        ready: socket.data.ready,
        checkMs: env.LIVE_CHECK_MS,
        subscribe: source.value.subscribe,
        send: async () => {
          const events = await frames();
          if (events.length > 0) send(socket, { kind: 'conversation', id, events });
        },
      });

      yield* Effect.raceFirst(feed, aborted(source.value.closed));
      // A session closes when it is deleted, or with the server, whose connections have ended by then.
      end('session_not_found');
    });
  }
}

const aborted = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback((resume) => {
    const abort = () => resume(Effect.void);
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort);

    return Effect.sync(() => signal.removeEventListener('abort', abort));
  });

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function send(socket: Socket, frame: LiveFrame) {
  const text = JSON.stringify(frame);
  // -1: the socket holds it until the client has taken what came before.
  if (socket.send(text, text.length >= COMPRESS_FROM_BYTES) === -1) socket.data.ready.closeUnsafe();
}
