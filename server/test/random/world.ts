// One run of the random test: a server on a made-up time, its sandboxes, its models and the person who uses it. The steps
// (steps.ts) say what each of them does, and `check` what must be true whatever they do.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asked } from '../support/providers.ts';
import type { Call } from '../support/rig.ts';
import { call, headers } from '../support/rig.ts';
import { Boxes, HOST_URL, workText } from './boxes.ts';
import { ignoreCommits, onCommit } from './commits.ts';
import { dispatch } from './dispatch.ts';
import { MemoryFs } from './memory-fs.ts';
import type { Scripted, Step, Turn } from './steps.ts';
import { Time } from './time.ts';

// After the made-up time, which the server's code is to find.
const { newProcess } = await import('./process.ts');
const { settings, signIn } = await import('../support/server.ts');
const { answering } = await import('../support/providers.ts');
const { breaksAt, FAKE_KEYS, PAYERS } = await import('../support/prompt-cache.ts');

// A sign-in with ChatGPT takes OpenAI's own page, and has its own tests.
const WITH_KEY = Object.values(PAYERS).flatMap(({ setting, ...payer }) => (setting ? [{ setting, ...payer }] : []));
/** The runs with these numbers have each payer once. */
export const ONE_OF_EACH_PAYER = [...WITH_KEY.keys()];

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

type Script = { turns: Turn[]; from: string | undefined };
type Said = { number: number; chat: string; operationId: string; isSeen: boolean; isTakenBack: boolean };
type Given = { number: number; chat: string; server: Server; signal: AbortSignal };
type Ask = { method: string; path: string; body: Json; heard?: (status: number, answer: unknown) => void };

type ServerCode = ReturnType<typeof newProcess>;
type Server = {
  services: InstanceType<ServerCode['Services']>;
  app: ReturnType<ServerCode['api']>;
  folder: string;
  kill: () => void;
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Much shorter than a sandbox that nobody uses is kept, so what is gone by then went with its chat. */

/** What the server logs as an error only when it is wrong itself. The others can come of a sandbox that doesn't answer. */
const ITS_OWN_FAULT = /^(A run failed|A broken run could not be ended|Unhandled request error|Session .*|Images .*)$/;

/** More than a summary leaves as it is, so all before it goes. */
const MUCH = ' much'.repeat(18_000);
/** As many tokens as no chat has room for. */
const FULL = 390_000;
const real = { fetch: globalThis.fetch, uuid: crypto.randomUUID.bind(crypto), random: Math.random };

/** The same numbers in the same order for the same seed (mulberry32). */
function numbers(seed: number) {
  let state = seed;

  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export class World {
  readonly time = new Time();
  readonly boxes: Boxes;
  readonly log: string[] = [];
  #server: Server | undefined;
  #crashing: { writes: number } | undefined;
  /** It crashed, and what its code still says before it waits is nobody's. */
  #isDead = false;
  /** It takes no request any more, and those that come are sent to the next one. */
  #isClosing = false;
  #hasKey = true;
  /** Whether every request to a model was answered so far. */
  #isModelHealthy = true;
  #number = 0;
  #modelFaults: number[] = [];
  readonly #wrong: string[] = [];
  readonly #scripts = new Map<number, Script>();
  readonly #todo = new Map<string, Turn[]>();
  readonly #read = new Map<string, Set<number>>();
  readonly #said: Said[] = [];
  /** The chats that the person settled and hasn't touched since. */
  readonly #settled = new Map<string, 'asked' | 'done'>();
  #given: Given[] = [];
  readonly #open = new Set<Ask>();
  readonly #last = new Map<string, { asked: Asked; at: number; beginning: string }>();
  readonly #folder = mkdtempSync(join(tmpdir(), 'cloud-swe-random-'));
  readonly #fs = new MemoryFs(this.#folder);
  #folders = 0;
  readonly #console = console.error;
  readonly #random: () => number;
  /** Who the chats are paid to. */
  readonly #payer: (typeof WITH_KEY)[number];
  readonly #models = answering((asked) => this.#answer(asked));

  constructor(seed: number) {
    this.#random = numbers(seed);
    this.#payer = WITH_KEY[seed % WITH_KEY.length] ?? { ...PAYERS.anthropic, setting: 'ANTHROPIC_API_KEY' };
    this.boxes = new Boxes(this.time, () => 1 + Math.floor(this.#random() * 40));
    Math.random = this.#random;
    crypto.randomUUID = () => this.#uuid();
    console.error = (line: unknown) => this.#logged(String(line));
    globalThis.fetch = Object.assign((...given: Parameters<typeof fetch>) => this.#fetch(...given), {
      preconnect: real.fetch.preconnect,
    });
  }

  #uuid() {
    const hex = Array.from({ length: 32 }, () => Math.floor(this.#random() * 16).toString(16));
    hex[12] = '4';
    hex[16] = '8';

    return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex.slice(12, 16).join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20).join('')}` as const;
  }

  note(text: string) {
    this.log.push(`${((this.time.now() - Date.UTC(2026, 0, 1)) / 1000).toFixed(3).padStart(10)}  ${text}`);
  }

  #logged(line: string) {
    this.note(`log ${line}`);
    // A request that is still at work as the server closes finds its database closed.
    if (this.#isDead || (this.#isClosing && line.includes('"error":"RangeError"'))) return;
    if (!line.startsWith('{')) return void this.#wrong.push(`printed: ${line}`);
    const { level, event, reason, expected } = JSON.parse(line) as {
      level: string;
      event: string;
      reason?: string;
      expected?: number;
    };
    // `#compare` finds every loss itself, so this one was to be expected. A full answer lies about its request.
    if (event === 'Prompt cache lost' && expected !== FULL) this.#wrong.push(`logged for nothing: ${line}`);
    const isOwnFault = this.boxes.isHealthy() || ITS_OWN_FAULT.test(event);
    const isWrong = level === 'error' && event !== 'Request failed' && isOwnFault;
    // What a provider's error says is mostly `internal` as well.
    if (isWrong || (reason === 'internal' && this.#isModelHealthy)) this.#wrong.push(`logged: ${line}`);
  }

  // The server

  get #db() {
    if (!this.#server) throw new Error('No server runs');

    return this.#server.services.db;
  }

  async #start(image?: Uint8Array) {
    const folder = join(this.#folder, String(this.#folders++));
    mkdirSync(folder);
    if (image) writeFileSync(join(folder, 'state.db'), image);
    this.#open_(folder, image === undefined);
    await this.time.settle();
  }

  #open_(folder: string, isNew: boolean) {
    let isAlive = true;
    const { api, readEnv, Services } = newProcess({
      fs: this.#fs,
      onError: (line) => {
        if (isAlive) this.#logged(line);
      },
    });
    const env = readEnv({
      ...settings,
      DATA_DIR: folder,
      WORKSPACE_BACKEND: 'docker',
      DOCKER_SANDBOX_URL: HOST_URL,
      DOCKER_SANDBOX_TOKEN: 'fake-token',
      ...(this.#hasKey && { [this.#payer.setting]: FAKE_KEYS[this.#payer.setting] }),
    });
    const services = new Services(env);
    services.db.sql.run('PRAGMA synchronous = OFF');
    if (isNew) signIn(services);
    this.#server = {
      services,
      app: api(services),
      folder,
      kill: () => {
        isAlive = false;
      },
    };
    this.#isClosing = false;
    if (this.#crashing) this.#armCrash();
    services.sessions.start();
    for (const ask of this.#open) this.#send(ask);
  }

  #armCrash() {
    onCommit(this.#db.sql, () => {
      if (this.#crashing && --this.#crashing.writes <= 0) this.#crash();
    });
  }

  /** The process dies here and now: what it wrote stays, and nobody hears of it again. */
  #crash() {
    const server = this.#server;
    if (!server) return;
    this.#crashing = undefined;
    ignoreCommits();
    server.kill();
    this.#isDead = true;
    this.note('the server crashes');
    const image = server.services.db.sql.serialize();
    this.#server = undefined;
    this.time.dropServers();
    this.boxes.forgetListeners();

    // The code that runs now goes on until it waits for something, which never comes.
    this.time.after(200, () => {
      this.time.dropServers();
      server.services.db.sql.close();
      this.#isDead = false;
      this.note('a new server starts');
      void this.#start(image);
    });
  }

  async #restart() {
    const server = this.#server;
    if (!server) return;
    let isClosed = false;
    this.#isClosing = true;
    void server.services.close().then(() => {
      isClosed = true;
      this.time.stir();
    });
    await this.time.pass(15_000, () => isClosed);
    if (this.#server !== server) return;
    if (!isClosed) throw new Error('The server does not close within 15 seconds');
    server.kill();
    this.#server = undefined;
    this.time.dropServers();
    this.boxes.forgetListeners();
    await this.time.settle();
    this.#open_(server.folder, false);
  }

  /** The outside of the server: its sandboxes and its models. */
  async #fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const server = this.#server;
    this.time.stir();
    // Nothing leaves a process that has died.
    if (!server) return new Promise(() => undefined);
    const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    const { signal } = request;
    signal.throwIfAborted();

    const gone = new Promise<never>((_answer, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });

    const { hostname, href, pathname, searchParams } = new URL(request.url);
    const outside = async () => {
      if (href.startsWith(HOST_URL)) {
        this.note(`→ ${request.method} ${pathname.replace('/workspaces/', '')} ${searchParams.get('path') ?? ''}`);

        return this.boxes.handle(request);
      }

      if (hostname === 'api.github.com') return Response.json([]);
      this.#asking = { server, signal };
      const answer = await this.#models.outbound(request);
      if (!answer) throw new Error(`Nobody answers ${request.url}`);

      return answer;
    };

    const answer = await Promise.race([outside(), gone]);
    if (this.#server !== server) return new Promise(() => undefined);
    this.time.stir();

    return answer;
  }

  // The models

  #asking: { server: Server; signal: AbortSignal } | undefined;

  #chatOf(body: string) {
    const short = /-([0-9a-f]{8})`/.exec(body)?.[1];

    return this.chats().find(({ id }) => id.startsWith(short ?? 'none'));
  }

  async #answer(asked: Asked) {
    const { body } = asked;
    const asking = this.#asking;
    if (!asking) throw new Error('Nobody asks');
    // Only a request for a title sets the message apart like this (sessions/title.ts).
    if (body.includes('\\n<message>\\n')) return { text: JSON.stringify({ title: 'A title' }) };
    const isSummary = body.includes('Create a structured context checkpoint summary');
    // One that is not made in the chat itself doesn't say whose it is.
    const chat = this.#chatOf(body);
    if (!chat && !isSummary) throw new Error('A request to the model of no chat');
    const id = chat?.id ?? '';
    if (chat?.settledAt) this.#wrong.push(`the settled chat ${id} asks the model`);
    // It only keeps the provider's cache alive (harness/warming.ts).
    const isWarming = body.includes('"max_tokens":1,') || body.includes('"max_tokens":1}');
    const what = isSummary ? 'summary' : isWarming ? 'warming' : 'request';
    this.note(`model asked by ${id.slice(0, 8)}: ${what}`);
    if (!isSummary) this.#compare(id, asked, isWarming);
    if (isWarming) return { text: 'A' };
    if (!isSummary) this.#readMessages(id, body);
    const fault = this.#modelFaults.shift();
    await this.time.wait(20);
    if (fault) return { status: fault };
    if (isSummary) return { text: '## Goal\nA summary\n## Next Steps\nMore' };
    const next = this.#todo.get(id)?.[0];
    await this.time.wait(next?.ms ?? 0);
    asking.signal.throwIfAborted();
    if (this.#server !== asking.server) return new Promise<never>(() => undefined);
    // Another message may have come meanwhile, but the answer is to what it was asked.
    if (next) this.#todo.get(id)?.shift();
    const number = ++this.#number;
    this.#given.push({ number, chat: id, ...asking });
    const calls = next?.calls.flatMap((one) => this.#callOf(id, one)) ?? [];
    this.note(`answer ${number} to ${id.slice(0, 8)}: ${calls.map(({ name }) => name).join(', ') || 'the end'}`);

    const text = `Answer ${number}.`;

    return next?.isFull ? { text: text + MUCH, calls, tokens: FULL } : { text, calls };
  }

  /** Every request begins with the one before it, or the provider's cache is lost. */
  #compare(chat: string, asked: Asked, isWarming: boolean) {
    const last = this.#last.get(chat);
    const now = this.time.now();
    const [summaries] = this.#rows(
      `SELECT count(*) AS n FROM entries WHERE session_id = ? AND kind = 'compaction'`,
      chat,
    );
    const beginning = JSON.stringify([summaries, this.chats().find(({ id }) => id === chat)?.conversation]);
    const isAnew = last?.beginning !== beginning;
    const broken = last && !isAnew && now - last.at < this.#payer.keepsMs && breaksAt(last.asked, asked);

    // It is what the last answer was given to. A request that failed since may have held more, and the next one does again.
    if (broken && isWarming && !breaksAt(asked, last.asked)) {
      last.at = now;

      return;
    }

    if (broken) this.#wrong.push(`a request of ${chat} doesn't begin with the one before: ${broken}`);
    this.#last.set(chat, { asked, at: now, beginning });
  }

  /** The model reads what is new, and does what it says. */
  #readMessages(chat: string, body: string) {
    const read = this.#read.get(chat) ?? new Set();
    this.#read.set(chat, read);

    for (const [, digits] of body.matchAll(/\[\[(\d+)\]\]/g)) {
      const number = Number(digits);
      const script = this.#scripts.get(number);
      if (!script || script.from === chat || read.has(number)) continue;
      read.add(number);
      const said = this.#said.find((one) => one.number === number);
      if (said) said.isSeen = true;
      this.#todo.set(chat, [...(this.#todo.get(chat) ?? []), ...script.turns]);
    }
  }

  /** Words that hold what their reader is to do. */
  #words(turns: Turn[], from?: string) {
    const number = ++this.#number;
    this.#scripts.set(number, { turns, from });

    return { number, text: `Do it. [[${number}]]` };
  }

  #callOf(chat: string, scripted: Scripted): Call[] {
    const child = this.chats().findLast(({ parent }) => parent === chat);

    switch (scripted.do) {
      case 'work':
        return [call('bash', { command: workText({ ...scripted, number: ++this.#number }) })];
      case 'background': {
        const command = workText({ ...scripted, number: ++this.#number, exitCode: 0 });

        return [call('bash', { command, background: true, wake: scripted.wake })];
      }

      case 'delegate': {
        const task = this.#words(scripted.turns, chat).text;

        return [call('delegate_task', { title: 'A task', task, isolation: 'shared', wait: scripted.wait })];
      }

      case 'message':
        return child
          ? [call('thread_send', { session: child.id, message: this.#words(scripted.turns, chat).text })]
          : [];
      case 'cancel task':
        return child ? [call('task_cancel', { session: child.id })] : [];
      case 'stop command': {
        const [last] = this.#rows<{ id: string }>(
          `SELECT id FROM background_commands WHERE session_id = ? ORDER BY record ->> 'startedAt' DESC, id LIMIT 1`,
          chat,
        );

        return last ? [call('bash_stop', { id: last.id })] : [];
      }

      case 'show':
        return [call('show_html', { title: 'A page', html: `<p>${++this.#number}</p>` })];
      case 'ask':
        return [
          call('ask_user_question', {
            questions: [
              {
                question: 'Which one?',
                header: 'One',
                options: [
                  { label: 'A', description: 'The first' },
                  { label: 'B', description: 'The second' },
                ],
              },
            ],
          }),
        ];
    }
  }

  // The person

  #rows<Row>(sql: string, ...values: (string | number)[]): Row[] {
    return this.#db.sql.query<Row, (string | number)[]>(sql).all(...values);
  }

  chats() {
    return this.#rows<{ id: string; parent: string | null; settledAt: string | null; conversation: string }>(
      `SELECT id, parent_session_id AS parent, settled_at AS settledAt, record ->> 'conversationId' AS conversation
       FROM sessions ORDER BY record ->> 'createdAt', id`,
    );
  }

  #ask(method: string, path: string, body: Json = {}, heard?: Ask['heard']) {
    if (method !== 'GET') this.#settled.delete(path.split('/')[2] ?? '');
    const ask = { method, path, body, heard };
    this.#open.add(ask);
    this.#send(ask);
  }

  #send(ask: Ask) {
    const server = this.#server;
    if (!server || this.#isClosing) return;
    const request = new Request(`${settings.APP_URL}/v1${ask.path}`, {
      method: ask.method,
      headers,
      ...(ask.method !== 'GET' && { body: JSON.stringify(ask.body) }),
    });

    void (async () => {
      const response = await dispatch(server.app, request);
      const answer: unknown = response.status === 204 ? {} : await response.json();
      // Its connection is cut as the server closes, whatever it was about to hear.
      if (this.#server !== server || (this.#isClosing && response.status === 500)) return;
      const { code } = (answer as { error?: { code: string } }).error ?? {};
      // A client sends these again as they are (protocol/README.md).
      const isUnconfirmed = code === 'cancel_unconfirmed' || code === 'sandbox_creation_unconfirmed';
      if (isUnconfirmed)
        this.time.after(2_000, () => this.#open.has(ask) && this.#server === server && this.#send(ask));
      else this.#open.delete(ask);
      if (isUnconfirmed && this.time.now() - this.boxes.failedAt > 60_000)
        this.#wrong.push(`${ask.path} is not confirmed, though every sandbox answers`);
      this.time.stir();
      this.note(
        `${ask.method} ${ask.path.replace(/([0-9a-f]{8})-[0-9a-f-]{27}/g, '$1')}: ${response.status} ${response.ok ? '' : JSON.stringify(answer)}`,
      );
      if (response.status === 500) this.#wrong.push(`${ask.method} ${ask.path} answers 500`);
      if (!isUnconfirmed) ask.heard?.(response.status, answer);
    })();
  }

  newChat() {
    this.#ask('POST', '/sessions', { operationId: crypto.randomUUID(), model: this.#payer.model });
  }

  say(chat: { id: string; conversation: string }, mode: string, turns: Turn[]) {
    const { number, text } = this.#words(turns);
    const operationId = crypto.randomUUID();
    const said = { number, chat: chat.id, operationId };

    this.#ask(
      'POST',
      `/sessions/${chat.id}/conversations/${chat.conversation}/messages`,
      { operationId, mode, text },
      (status) => {
        if (status === 202) this.#told(said);
      },
    );

    return said;
  }

  /** The server has taken it, so the model is to read it. */
  #told(said: Omit<Said, 'isSeen' | 'isTakenBack'>) {
    this.#said.push({ ...said, isSeen: this.#read.get(said.chat)?.has(said.number) ?? false, isTakenBack: false });
  }

  #stop(chat: { id: string; conversation: string }) {
    const [run] = this.#rows<{ id: string }>(
      `SELECT run_id AS id FROM inputs WHERE conversation_id = ? ORDER BY status = 'running' DESC, id DESC LIMIT 1`,
      chat.conversation,
    );

    if (!run) return;
    this.#ask(
      'POST',
      `/sessions/${chat.id}/conversations/${chat.conversation}/cancel`,
      { operationId: crypto.randomUUID(), runId: run.id },
      (status, answer) => {
        if (status !== 202) return;
        const { restoredMessages } = answer as { restoredMessages: { operationId: string }[] };
        for (const { operationId } of restoredMessages)
          for (const said of this.#said) if (said.operationId === operationId) said.isTakenBack = true;
        // An answer that was on its way is dropped: it is no text to give back.
        for (const said of this.#said)
          if (said.chat === chat.id && !said.operationId && !said.isSeen) said.isTakenBack = true;
      },
    );
  }

  #settle(chat: string) {
    // Something that the person asked before may still come after it.
    const isLast = [...this.#open].every(({ path }) => !path.startsWith(`/sessions/${chat}/`));
    this.#ask('POST', `/sessions/${chat}/settle`, {}, (status) => {
      if (status === 200 && isLast && this.#settled.has(chat)) this.#settled.set(chat, 'done');
      else this.#settled.delete(chat);
    });
    this.#settled.set(chat, 'asked');
  }

  #goBack(chat: { id: string; conversation: string }, to: number) {
    const messages = this.#rows<{ id: number }>(
      `SELECT id FROM entries WHERE conversation_id = ? AND kind = 'user' ORDER BY id`,
      chat.conversation,
    );

    const entry = messages[to % messages.length];
    if (!entry) return;
    this.#ask(
      'POST',
      `/sessions/${chat.id}/conversations/${chat.conversation}/rewind`,
      { operationId: crypto.randomUUID(), before: String(entry.id) },
      (status) => {
        if (status !== 200) return;
        for (const said of this.#said) if (said.chat === chat.id && !said.isSeen) said.isTakenBack = true;
        this.#todo.delete(chat.id);
      },
    );
  }

  /** The person waits for a subagent at work, but not for long. */
  async #sayToSubagent({ chat: nth, mode, turns }: Extract<Step, { kind: 'say to subagent' }>) {
    const atWork = () =>
      this.#server
        ? this.#rows<{ id: string; conversation: string }>(
            `SELECT sessions.id, record ->> 'conversationId' AS conversation FROM sessions
             WHERE parent_session_id IS NOT NULL AND id IN (SELECT session_id FROM inputs WHERE status = 'running')
             ORDER BY record ->> 'createdAt', id`,
          )
        : [];
    await this.time.pass(60_000, () => atWork().length > 0);
    const subagents = atWork();
    const subagent = subagents[nth % Math.max(1, subagents.length)];
    if (subagent) this.say(subagent, mode, turns);
  }

  /** The person waits for a question, but not for long. */
  async #answerQuestion({ chat: nth, isPutAway }: Extract<Step, { kind: 'answer' }>) {
    const asked = () =>
      this.#server
        ? this.#rows<{ id: string; chat: string }>(
            `SELECT id, session_id AS chat FROM follow_ups WHERE instr(record, '"state":"pending"') ORDER BY id`,
          )
        : [];
    await this.time.pass(10 * 60_000, () => asked().length > 0);
    const questions = asked();
    const question = questions[nth % Math.max(1, questions.length)];
    if (!question) return;
    const { chat } = question;
    const { number, text } = this.#words([]);
    const answers = [{ questionIndex: 0, optionIndexes: [0], notes: text }];
    this.#ask('POST', `/sessions/${chat}/questions/${question.id}`, { answers }, (status) => {
      if (status !== 200) return;
      this.#told({ number, chat, operationId: '' });
      if (isPutAway) this.#settle(chat);
    });
  }

  #setKey(isThere: boolean) {
    if (isThere === this.#hasKey) return;
    this.#hasKey = isThere;
    const path = `/credentials/models/${this.#payer.model.provider}`;
    if (isThere) this.#ask('PUT', path, { key: FAKE_KEYS[this.#payer.setting] });
    else this.#ask('DELETE', path);
  }

  /** The step is for one of the chats that it can do something to. Without one, it is mostly for none. */
  #pick(chats: ReturnType<World['chats']>, { kind, chat }: Extract<Step, { chat: number }>) {
    const having = (sql: string) => new Set(this.#rows<{ id: string }>(sql).map(({ id }) => id));
    const running = having(`SELECT session_id AS id FROM inputs WHERE status = 'running'`);

    const fits = chats.filter(({ id, settledAt }) => {
      if (kind === 'stop' || kind === 'lose sandbox') return running.has(id);
      if (kind === 'settle') return !settledAt && !running.has(id);

      return kind === 'unsettle' ? settledAt : !settledAt;
    });
    const from = fits.length > 0 || chat === 0 ? fits : chats;

    return from[chat % Math.max(1, from.length)];
  }

  async do(step: Step) {
    this.note(`== ${JSON.stringify(step)}`);
    if (step.kind === 'wait') return this.time.pass(step.ms);
    // Nobody can do anything while no server runs.
    if (!this.#server) await this.time.pass(1_000);
    const chats = this.chats();
    const chat = 'chat' in step ? this.#pick(chats, step) : undefined;

    switch (step.kind) {
      case 'say':
        if (chat) this.say(chat, step.mode, step.turns);
        break;
      case 'say to subagent':
        await this.#sayToSubagent(step);
        break;
      case 'stop':
        if (chat) this.#stop(chat);
        break;
      case 'settle':
        if (chat) this.#settle(chat.id);
        break;
      case 'unsettle':
        if (chat) this.#ask('POST', `/sessions/${chat.id}/unsettle`);
        break;
      case 'answer':
        await this.#answerQuestion(step);
        break;
      case 'go back':
        if (chat) this.#goBack(chat, step.to);
        break;
      case 'lose sandbox':
        this.boxes.failedAt = this.time.now();
        for (const box of this.boxes.living()) if (box.owner.chat === chat?.id) this.boxes.lose(box.id);
        if (chat && step.isStopped) this.#stop(chat);
        break;
      case 'new chat':
        if (chats.length < 6) this.newChat();
        break;
      case 'restart':
        await this.#restart();
        break;
      case 'crash':
        this.#crashing = { writes: step.writes };
        if (step.writes === 0) this.#crash();
        else this.#armCrash();
        break;
      case 'sandboxes fail':
        this.boxes.faults = Array.from({ length: step.calls }, () => step.how);
        break;
      case 'sandbox server restarts':
        this.boxes.restart(step.how, step.ms);
        if (step.isDeploy) await this.#restart();
        break;
      case 'model fails':
        this.#isModelHealthy = false;
        this.#modelFaults = Array.from({ length: step.requests }, () => step.status);
        break;
      case 'key':
        this.#setKey(step.isThere);
        break;
      case 'sweep':
        void this.#server?.services.sweep();
    }

    await this.time.settle();
    this.check();
  }

  // What must be true

  check() {
    const [wrong] = [...this.#models.refused, ...this.#wrong];
    if (wrong) throw new Error(wrong);

    const numbers = this.boxes.begun.map(({ number }) => number);
    const twice = numbers.find((number, at) => numbers.indexOf(number) !== at);
    if (twice !== undefined) throw new Error(`command ${twice} ran twice`);
    if (!this.#server) return;
    const out = this.chats().find(({ id, settledAt }) => !settledAt && this.#settled.get(id) === 'done');
    if (out) throw new Error(`chat ${out.id} was unsettled by nobody`);

    for (const { number, chat, signal, server } of this.#given.splice(0)) {
      const rows = this.#rows(
        `SELECT id FROM entries WHERE session_id = ? AND kind = 'assistant' AND instr(content_json, ?)`,
        chat,
        `Answer ${number}.`,
      );
      if (rows.length > 1) throw new Error(`answer ${number} is there ${rows.length} times`);
      if (rows.length === 0 && server === this.#server && !signal.aborted && this.chats().some(({ id }) => id === chat))
        throw new Error(`answer ${number} is lost`);
    }

    const doubled = this.#rows<{ text: string }>(
      `SELECT content_json ->> '$.text' AS text FROM entries
       WHERE kind = 'user' AND instr(text, '[[') GROUP BY conversation_id, text HAVING count(*) > 1`,
    );
    if (doubled[0]) throw new Error(`message ${doubled[0].text} is there twice`);
  }

  #checkCommands() {
    const rows = [
      ...this.#rows<{ record: string }>(`SELECT record -> 'record' AS record FROM commands`),
      ...this.#rows<{ record: string }>(`SELECT record -> 'record' AS record FROM background_commands`),
    ];

    for (const { record } of rows) {
      const { kind, identity, exitCode, termination } = JSON.parse(record) as {
        kind: string;
        identity: { operationId: string };
        exitCode?: number;
        termination?: string;
      };
      const begun = this.boxes.begun.find(
        ({ command }) => (command.identity as { operationId: string }).operationId === identity.operationId,
      );
      if (!begun || begun.box.state === 'deleted') continue;
      const { startedAt, cancelledAt = Infinity } = begun.command;
      // One that arrived late, just before it was given up, is stopped by the mark that was on its way.
      if (kind === 'lost' && cancelledAt - startedAt > 1_000)
        throw new Error(`command ${begun.number} began and its sandbox is there, but it counts as lost`);
      if (termination === 'exit' && exitCode !== begun.command.exitCode)
        throw new Error(`command ${begun.number} ended with ${begun.command.exitCode}, not ${exitCode}`);
    }
  }

  /** Every call has one result, whatever became of its run. */
  #checkCalls() {
    const [open] = this.#rows<{ name: string; chat: string; results: number }>(
      `SELECT call.value ->> '$.name' AS name, entries.session_id AS chat,
         (SELECT count(*) FROM entries AS result WHERE result.kind = 'tool_result'
            AND result.assistant_entry_id = entries.id AND result.tool_call_id = call.value ->> '$.id') AS results
       FROM entries, json_each(entries.content_json) AS call
       WHERE entries.kind = 'assistant' AND entries.model_meta_json ->> '$.stopReason' = 'toolUse'
         AND call.value ->> '$.type' = 'toolCall' AND results <> 1`,
    );
    if (open) throw new Error(`a call of ${open.name} in ${open.chat} has ${open.results} results`);
  }

  /** A call never ends with anything but what its command did, unless its run was stopped. */
  /** A page that the person is told of is there. */
  #checkPages() {
    const [lost] = this.#rows<{ chat: string }>(
      `SELECT entries.session_id AS chat FROM entries WHERE kind = 'tool_result' AND content_json ->> '$.details.pageId' IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM attachments WHERE attachments.session_id = entries.session_id
           AND attachments.id = entries.content_json ->> '$.details.pageId')`,
    );
    if (lost) throw new Error(`a page shown in ${lost.chat} is not there`);
  }

  #checkResults() {
    const rows = this.#rows<{ id: string; result: string }>(
      `SELECT commands.record ->> '$.record.identity.operationId' AS id, entries.content_json AS result
       FROM commands JOIN entries ON entries.kind = 'tool_result' AND entries.tool_call_id = commands.tool_call_id
         AND entries.assistant_entry_id = commands.assistant_entry_id
       WHERE NOT EXISTS (SELECT 1 FROM inputs WHERE run_id = commands.record ->> 'runId' AND status = 'cancelled')`,
    );

    for (const { id, result } of rows) {
      const begun = this.boxes.begun.find(
        ({ command }) => (command.identity as { operationId: string }).operationId === id,
      );
      if (!begun || begun.box.state === 'deleted') continue;
      if (!result.includes(`Output ${begun.number}\\n`) && !result.includes('still_running'))
        throw new Error(`the call of command ${begun.number} says nothing of it: ${result}`);
    }
  }

  /** Nobody has to write again for the agent to read what waits, unless its last run failed or it is settled. */
  async #checkWaiting() {
    const chats = this.chats();
    const runs = await this.#runs();

    // It stands in the chat already, in a run that the person saw end before the model was asked again.
    const ended = this.#rows<{ text: string }>(
      `SELECT text FROM inputs WHERE status IN ('cancelled', 'failed') AND placed_entry_id IS NOT NULL`,
    );

    for (const { number, chat, isSeen, isTakenBack } of this.#said) {
      const isShown =
        ended.some(({ text }) => text.includes(`[[${number}]]`)) ||
        runs.some(({ id, run }) => id === chat && run.kind === 'failed') ||
        chats.some(({ id, settledAt }) => id === chat && settledAt);
      if (!isSeen && !isTakenBack && !isShown && chats.some(({ id }) => id === chat))
        throw new Error(`message ${number} waits, and nothing says so`);
    }
  }

  /** What a chat still does, by its own account. */
  async #runs() {
    const runs: { id: string; run: { kind: string; for?: string } }[] = [];

    for (const { id } of this.chats()) {
      let run: { kind: string; for?: string } | undefined;
      this.#ask('GET', `/sessions/${id}`, {}, (_status, answer) => ({ run } = answer as { run: { kind: string } }));
      await this.time.pass(10_000, () => run !== undefined);
      if (!run) throw new Error(`The server says nothing of chat ${id}`);
      runs.push({ id, run });
    }

    return runs;
  }

  async #rests() {
    const isAtRest = ({ run }: { run: { kind: string; for?: string } }) =>
      ['idle', 'completed', 'cancelled', 'failed'].includes(run.kind) && run.for === undefined;

    for (let hours = 0; ; hours++) {
      const busy = (await this.#runs()).filter((one) => !isAtRest(one));
      this.check();
      if (busy.length === 0 && this.#open.size === 0) return;
      if (hours > 40) throw new Error(`Never at rest: ${JSON.stringify(busy)} ${JSON.stringify([...this.#open])}`);
      await this.time.pass(HOUR);
    }
  }

  /** Everything works again, and what is left to do is done. Then nothing may be missing, and nothing left over. */
  async end() {
    this.note('== the end');
    // Whoever waits for the sandboxes may give up before they are back.
    await this.time.pass(Math.max(0, this.boxes.outage.until - this.time.now()));
    this.#crashing = undefined;
    ignoreCommits();
    this.boxes.faults = [];
    this.boxes.outage.until = 0;
    this.#modelFaults = [];
    if (!this.#server) await this.time.pass(1_000);
    this.#setKey(true);
    await this.time.pass(60_000);
    await this.#rests();
    this.#checkCommands();
    this.#checkCalls();
    this.#checkPages();
    this.#checkResults();
    await this.#checkWaiting();

    // What the models have left to do could stop what comes now.
    this.#todo.clear();
    const last = this.chats().map((chat) => this.say(chat, 'followUp', []));
    await this.time.pass(60_000);
    await this.#rests();
    for (const { number, chat } of last)
      if (!this.#read.get(chat)?.has(number)) throw new Error(`chat ${chat} takes no message any more`);
    const lost = this.#said.find(({ isSeen, isTakenBack }) => !isSeen && !isTakenBack);
    if (lost) throw new Error(`message ${lost.number} never reached the model`);
    this.#checkCommands();
    this.#checkCalls();
    this.#checkPages();
    this.#checkBoxes();
    await this.#deleteAll();
  }

  #checkBoxes() {
    const chats = new Map<string, number>();
    for (const { owner } of this.boxes.living()) chats.set(owner.chat, (chats.get(owner.chat) ?? 0) + 1);
    const [two] = [...chats].filter(([, count]) => count > 1);
    if (two) throw new Error(`chat ${two[0]} has ${two[1]} sandboxes`);
  }

  async #deleteAll() {
    // A chat takes its subagents along, for which the server then answers that they aren't there.
    for (const { id } of this.chats()) this.#ask('DELETE', `/sessions/${id}`);
    await this.time.pass(60_000);
    await this.#sweep();

    if (this.chats().length > 0) throw new Error(`${this.chats().length} chats are not deleted`);
    const known = new Set(this.#rows<{ id: string }>('SELECT id FROM workspaces').map(({ id }) => id));
    const kept = this.boxes.living().find(({ id }) => known.has(id));
    if (kept) throw new Error(`the sandbox of the deleted chat ${kept.owner.chat} is still there`);
    // One that no chat got, as its answer was lost, looks like a new one until then.
    await this.time.pass(31 * DAY);
    await this.#sweep();
    const [box] = this.boxes.living();
    if (box) throw new Error(`the sandbox ${box.id} of nobody is still there`);
    this.check();
  }

  async #sweep() {
    let isDone = false;
    void this.#server?.services.sweep().then(
      () => {
        isDone = true;
        this.time.stir();
      },
      (error: unknown) => void this.#wrong.push(`the sweep fails: ${String(error)} ${(error as Error).stack}`),
    );
    await this.time.pass(10 * 60_000, () => isDone);
    this.check();
    if (!isDone) throw new Error('A sweep takes longer than 10 minutes');
  }

  async start() {
    await this.#start();
    this.newChat();
    await this.time.pass(100);
  }

  async [Symbol.asyncDispose]() {
    ignoreCommits();
    const server = this.#server;
    this.#server = undefined;
    this.#isDead = true;
    this.#isClosing = true;
    server?.kill();

    // Interrupt running fibers/jobs before tearing down SQLite so nothing from a failed run leaks into `explain()`.
    if (server) {
      let isClosed = false;
      void server.services
        .close()
        .catch(() => undefined)
        .finally(() => {
          isClosed = true;
          this.time.stir();
        });
      await this.time.pass(5_000, () => isClosed).catch(() => undefined);
    }

    this.time.dropServers();
    await this.time.settle().catch(() => undefined);
    await this.time.drainReal();
    try {
      server?.services.db.sql.close();
    } catch {
      // Already closed by `services.close()`.
    }
    this.time[Symbol.dispose]();
    Math.random = real.random;
    crypto.randomUUID = real.uuid;
    console.error = this.#console;
    globalThis.fetch = real.fetch;
    rmSync(this.#folder, { recursive: true, force: true });
  }
}
