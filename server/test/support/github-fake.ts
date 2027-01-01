import { execFile, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { jwtVerify } from 'jose';

import type { Json } from './rig.ts';

const run = promisify(execFile);

const identity = {
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.com',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.com',
};

const json = (body: Json, status = 200) => Response.json(body, { status });
const APP_PERMISSIONS = { contents: 'write', metadata: 'read', workflows: 'write' };
const notFound = () => json({ message: 'Not Found' }, 404);

/**
 * A fake api.github.com and github.com backed by real bare repositories, so refs, ancestry and the smart-HTTP
 * protocol (through `git http-backend`) are real git, and only GitHub's REST surface is imitated.
 */
export class FakeGitHub {
  // Accounts the fake GitHub App is not installed on. Every other account that has a repository is installed.
  /** The branches that the API lists for every repository. */
  branches: string[] = [];
  readonly notInstalled = new Set<string>();
  // Each minted token with the account it is for, in order. One in `expired` is refused, as after its hour.
  readonly minted: { owner: string; token: string; readOnly: boolean }[] = [];
  readonly expired = new Set<string>();
  tokenLifeMs = 3_600_000;
  private readonly owners: string[] = [];
  private readonly keys = generateKeyPairSync('rsa', { modulusLength: 2048 });

  /** The server's settings for this fake's GitHub App. */
  get appSettings() {
    return {
      GITHUB_APP_CLIENT_ID: 'fake-client-id',
      GITHUB_APP_PRIVATE_KEY: this.keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    };
  }
  readonly calls: string[] = [];
  readonly privateRepos = new Set<string>();
  // Each repository as `owner/repo`, in creation order, with its push time; null when it was never pushed.
  readonly pushedAt = new Map<string, string | null>();
  // The most repositories one page of /installation/repositories holds, whatever `per_page` asks for.
  repositoriesPerPage = 100;
  // Applies the matching "METHOD path" call, then answers 502 once, as if the response were lost.
  readonly lose: { pattern: RegExp; used: boolean }[] = [];
  readonly root: string;

  private constructor(root: string) {
    this.root = root;
  }

  static async create() {
    return new FakeGitHub(await mkdtemp(join(tmpdir(), 'fake-github-')));
  }

  private bare(owner: string, repo: string) {
    return join(this.root, owner, repo + '.git');
  }

  private git(owner: string, repo: string, ...args: string[]) {
    return run('git', ['-C', this.bare(owner, repo), ...args], { env: { ...process.env, ...identity } });
  }

  /** What the request's token was minted as, in any spelling GitHub accepts: `Bearer`, `token` or Git's `Basic`. */
  private token(request: Request) {
    const [, scheme, value = ''] = /^(Bearer|token|Basic) (.+)$/.exec(request.headers.get('Authorization') ?? '') ?? [];
    const sent = scheme === 'Basic' ? atob(value).replace('x-access-token:', '') : value;

    return this.expired.has(sent) ? undefined : this.minted.find(({ token }) => token === sent);
  }

  /** A bare repo whose `main` has one commit. */
  async repo(owner: string, repo: string, options: { private?: boolean; pushedAt?: string | null } = {}) {
    if (!this.owners.includes(owner)) this.owners.push(owner);
    await mkdir(join(this.root, owner), { recursive: true });
    await run('git', ['init', '--bare', '-b', 'main', this.bare(owner, repo)]);
    await this.advance(owner, repo, 'main', 'README', 'hello\n');

    if (options.private) this.privateRepos.add(`${owner}/${repo}`);
    this.pushedAt.set(`${owner}/${repo}`, options.pushedAt === undefined ? new Date().toISOString() : options.pushedAt);
  }

  /** One page of the repositories an installation reaches: all of its own account's. */
  private installationRepositories(actor: string, url: URL) {
    const perPage = Math.min(Number(url.searchParams.get('per_page') ?? 30), this.repositoriesPerPage);
    const page = Number(url.searchParams.get('page') ?? 1);
    const own = [...this.pushedAt].filter(([name]) => name.startsWith(`${actor}/`));

    return json({
      total_count: own.length,
      repositories: own.slice((page - 1) * perPage, page * perPage).map(([name, pushedAt]) => ({
        full_name: name,
        private: this.privateRepos.has(name),
        default_branch: 'main',
        pushed_at: pushedAt,
      })),
    });
  }

  /** Adds a commit on `branch` (created from main when new) and returns its SHA. */
  async advance(owner: string, repo: string, branch: string, file: string, content: string) {
    const work = await mkdtemp(join(tmpdir(), 'fake-work-'));
    const env = { ...process.env, ...identity };

    try {
      await run('git', ['init', '-b', branch, work], { env });
      const base = (await this.sha(owner, repo, branch)) ?? (await this.sha(owner, repo, 'main'));

      if (base) {
        await run('git', ['-C', work, 'fetch', this.bare(owner, repo), base], { env });
        await run('git', ['-C', work, 'reset', '--hard', 'FETCH_HEAD'], { env });
      }

      await run('bash', ['-c', 'printf %s "$1" > "$2"', 'write', content, join(work, file)]);
      await run('git', ['-C', work, 'add', file], { env });
      await run('git', ['-C', work, 'commit', '-m', `change ${file}`], { env });
      await run('git', ['-C', work, 'push', '--force', this.bare(owner, repo), `HEAD:refs/heads/${branch}`], { env });

      return (await run('git', ['-C', work, 'rev-parse', 'HEAD'])).stdout.trim();
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  async sha(owner: string, repo: string, ref: string): Promise<string | undefined> {
    try {
      return (await this.git(owner, repo, 'rev-parse', '--verify', '-q', `refs/heads/${ref}`)).stdout.trim();
    } catch {
      return undefined;
    }
  }

  count(pattern: RegExp) {
    return this.calls.filter((call) => pattern.test(call)).length;
  }

  handle(request: Request): Promise<Response> {
    const url = new URL(request.url);

    return url.hostname === 'github.com' ? this.smartHttp(request, url) : this.api(request, url);
  }

  /** The App's own endpoints accept only a JWT signed with its key. An installation's ID is its account's position. */
  private async app(request: Request, url: URL): Promise<Response | undefined> {
    const minting = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);

    if (!minting && url.pathname !== '/app/installations' && url.pathname !== '/app') return undefined;
    const jwt = request.headers.get('Authorization')?.replace('Bearer ', '') ?? '';

    try {
      await jwtVerify(jwt, this.keys.publicKey, { issuer: 'fake-client-id', algorithms: ['RS256'] });
    } catch {
      return json({ message: 'Bad JWT' }, 401);
    }

    if (url.pathname === '/app') return json({ html_url: 'https://github.com/apps/fake-app' });

    if (!minting) {
      return json(
        this.owners.flatMap((login, index) =>
          this.notInstalled.has(login) ? [] : [{ id: index + 1, account: { login }, permissions: APP_PERMISSIONS }],
        ),
      );
    }

    const owner = this.owners[Number(minting[1]) - 1];

    if (!owner || this.notInstalled.has(owner)) return notFound();

    // No body asks for all the App may do. One that only reads names each permission, and GitHub gives none to read that
    // can only be written.
    const body = await request.text();
    const readOnly = body !== '';

    if (readOnly && body !== JSON.stringify({ permissions: { contents: 'read', metadata: 'read' } }))
      return json({ message: 'Unexpected body' }, 422);
    const token = `ghs_fake_installation_token_${owner}_${this.minted.length}`;
    this.minted.push({ owner, token, readOnly });

    return json({ token, expires_at: new Date(Date.now() + this.tokenLifeMs).toISOString() }, 201);
  }

  private async api(request: Request, url: URL): Promise<Response> {
    const app = await this.app(request, url);

    if (app) return app;
    this.calls.push(`${request.method} ${url.pathname}${url.search}`);
    const actor = this.token(request)?.owner;

    if (!actor) return json({ message: 'Bad credentials' }, 401);

    // GraphQL names no account in its URL, so any good token does.
    if (url.pathname === '/graphql') return json({ data: { viewer: { login: 'cloud-swe[bot]' } } });

    let response: Response;

    if (request.method === 'GET' && url.pathname === '/installation/repositories') {
      response = this.installationRepositories(actor, url);
    } else if (url.pathname.startsWith(`/repos/${actor}/`)) {
      response = await this.route(request.method, url);
    } else {
      // An installation's token reaches only its own account's repositories.
      return notFound();
    }

    const lost = this.lose.find((entry) => !entry.used && entry.pattern.test(`${request.method} ${url.pathname}`));

    if (!lost) return response;
    lost.used = true;

    return new Response('lost', { status: 502 });
  }

  /** The server's own repository call, and the one a sandbox's `gh` makes in the Docker tests: list and read branches. */
  private async route(method: string, url: URL): Promise<Response> {
    if (url.pathname.endsWith('/branches')) {
      const at = (Number(url.searchParams.get('page')) - 1) * 100;

      return json(this.branches.slice(at, at + 100).map((branch) => ({ name: branch })));
    }

    const [, owner, name, ref] = /^\/repos\/([^/]+)\/([^/]+)\/git\/ref\/heads\/(.+)$/.exec(url.pathname) ?? [];
    const sha = method === 'GET' && owner && name && ref ? await this.sha(owner, name, ref) : undefined;

    return sha ? json({ object: { sha } }) : notFound();
  }

  private async smartHttp(request: Request, url: URL): Promise<Response> {
    const [, owner, repo] = /^\/([^/]+)\/([^/]+?)(?:\.git)?\//.exec(url.pathname) ?? [];
    const { owner: actor, readOnly } = this.token(request) ?? {};
    const pushing = `${url.pathname}${url.search}`.endsWith('git-receive-pack');

    // GitHub hides a private repository from another account's token, and asks a request without a good one to sign in.
    if (owner && owner !== actor && (pushing || this.privateRepos.has(`${owner}/${repo}`)))
      return actor
        ? new Response('Repository not found.', { status: 404 })
        : new Response('auth required', { status: 401 });

    if (pushing && readOnly) return new Response(`Permission to ${owner}/${repo}.git denied`, { status: 403 });

    const body = Buffer.from(await request.arrayBuffer());

    const child = spawn('git', ['http-backend'], {
      env: {
        PATH: process.env.PATH,
        HOME: this.root,
        GIT_PROJECT_ROOT: this.root,
        GIT_HTTP_EXPORT_ALL: '1',
        REQUEST_METHOD: request.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers.get('Content-Type') ?? '',
        CONTENT_LENGTH: String(body.length),
        REMOTE_USER: 'fixture',
        REMOTE_ADDR: '127.0.0.1',
        HTTP_GIT_PROTOCOL: request.headers.get('Git-Protocol') ?? '',
        ...identity,
      },
    });

    // git can answer and exit without reading all of its input; its output below is still the response.
    child.stdin.on('error', () => undefined);
    child.stdin.end(body);
    const chunks: Buffer[] = [];

    for await (const chunk of child.stdout) chunks.push(Buffer.from(chunk));
    const output = Buffer.concat(chunks);
    const split = output.indexOf('\r\n\r\n');
    const headers: Record<string, string> = {};
    let status = 200;

    for (const line of output.subarray(0, split).toString().split('\r\n')) {
      const [name, ...value] = line.split(': ');

      if (name === 'Status') status = Number.parseInt(value.join(': '), 10);
      else if (name) headers[name] = value.join(': ');
    }

    return new Response(output.subarray(split + 4), { status, headers });
  }
}
