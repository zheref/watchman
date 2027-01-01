import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { Server as HttpsServer, request as httpsRequest, type RequestOptions } from 'node:https';
import { Server as NetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkServerIdentity } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EffortResponse } from '@/lib/efforts';
import { resetEffortTools, resolveTool } from './runtime';

/**
 * The production auth-to-data boundary, end to end and with no substituted layer: the real LAN
 * gateway (serve → server) delegating through the real Next adapter (`defaultPrepareNext`, the
 * same `next()` request handler the LaunchAgent runs) to the compiled `/api/efforts` and
 * `/api/efforts/access` routes, whose real effort reader runs real child processes. The only
 * fixtures are the data sources: git is the real (verified) git over a real fixture repository,
 * gh and nen are small executables selected through the production WATCHMAN_*_BIN overrides,
 * the code root and HOME are a temporary directory holding a private Codex session, and the TLS
 * material is generated here. The real lan.env and TLS files are never read.
 *
 * It runs only against a fresh production build, never the development server: `npm run
 * test:gateway` (after `npm run build`; CI runs it as its own step after the build) sets
 * WATCHMAN_GATEWAY_PROOF=1, and then a missing build, or one older than any source it compiles,
 * fails the run. Plain `npm test` skips it, by name.
 */

const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
const webDir = join(repoRoot, 'apps', 'web');
const proof = process.env.WATCHMAN_GATEWAY_PROOF === '1';
const SKIPPED =
  'production gateway to Efforts data (skipped: run `npm run build && npm run test:gateway`)';

/** Every source the production build compiles, newest first; tests and e2e specs excluded. */
function newestSource(): { path: string; mtime: number } {
  let newest = { path: '', mtime: 0 };
  const visit = (path: string) => {
    const info = statSync(path);
    if (info.isDirectory()) {
      for (const entry of readdirSync(path)) {
        if (entry === 'node_modules' || entry.startsWith('.')) continue;
        visit(join(path, entry));
      }
    } else if (!/\.test\.tsx?$|\.spec\.ts$/.test(path) && info.mtimeMs > newest.mtime) {
      newest = { path, mtime: info.mtimeMs };
    }
  };
  const roots = [
    join(webDir, 'src'),
    join(webDir, 'next.config.ts'),
    join(webDir, 'package.json'),
    join(repoRoot, 'package-lock.json'),
    // The access policy the build compiles in from outside apps/web.
    join(repoRoot, 'scripts', 'lan', 'effort-access.ts'),
    ...readdirSync(join(repoRoot, 'packages')).map((name) =>
      join(repoRoot, 'packages', name, 'src'),
    ),
  ];
  for (const root of roots) if (existsSync(root)) visit(root);
  return newest;
}

/** The BUILD_ID of a production build at least as new as every source, or a thrown reason. */
function freshBuildId(): string {
  const file = join(webDir, '.next', 'BUILD_ID');
  if (!existsSync(file))
    throw new Error('WATCHMAN_GATEWAY_PROOF=1 needs a production build: run `npm run build`.');
  const built = statSync(file).mtimeMs;
  const source = newestSource();
  if (source.mtime > built)
    throw new Error(
      `The production build is stale (${source.path} changed after it): run \`npm run build\`.`,
    );
  return readFileSync(file, 'utf8').trim();
}

const lanHost = '192.168.51.31';
const password = randomUUID();
const authorization = `Basic ${Buffer.from(`watchman:${password}`).toString('base64')}`;
const sessionId = randomUUID();
const at = new Date(Date.now() - 60_000).toISOString();
const subject = 'private local commit subject';
// A private ref name: shown on loopback, replaced by a generated label for shared viewers.
const privateRef = 'feature/nightjar-private-ref';
const sessionProse = 'private session transcript prose';
const issueTitle = 'Populate the gateway GitHub fixture';
const pullTitle = 'Run Playwright checks in CI';
const issueNumber = 33;
const pullNumber = 34;
const githubHeadOid = 'ab'.repeat(20);
const ENV_KEYS = [
  'HOME',
  'WATCHMAN_EFFORT_CODE_ROOT',
  'WATCHMAN_EFFORT_GITHUB_OWNERS',
  'WATCHMAN_GIT_BIN',
  'WATCHMAN_GH_BIN',
  'WATCHMAN_NEN_BIN',
  'GH_TOKEN',
  'WATCHMAN_SNAPSHOT_DIR',
  'NEXT_TELEMETRY_DISABLED',
] as const;
const savedEnv = new Map<string, string | undefined>();

let fixture: string;
let checkout: string;
let buildId: string;
let certPath: string;
let keyPath: string;
let cert: Buffer;

interface ServeModule {
  defaultPrepareNext: (
    webDir: string,
    hostname: string,
    port: number,
  ) => Promise<{
    handler: (req: IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>;
    close: () => Promise<void>;
  }>;
  startServeProcess: (
    argv: readonly string[],
    deps: {
      repoRoot: string;
      processEnv: Record<string, string | undefined>;
      prepareNext: ServeModule['defaultPrepareNext'];
      log: (line: string) => void;
      err: (line: string) => void;
    },
  ) => Promise<{
    running: { boundHost: string; boundPort: number; tlsPort?: number };
    shutdown: () => Promise<void>;
  }>;
}

const sh = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

async function executable(name: string, body: string) {
  const path = join(fixture, 'bin', name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

beforeAll(async () => {
  if (!proof) return;
  buildId = freshBuildId();
  // Recorded so a run shows exactly which production build it proved.
  console.info(`gateway proof against production BUILD_ID ${buildId}`);
  fixture = await realpath(await mkdtemp(join(tmpdir(), 'watchman-gateway-')));
  checkout = join(fixture, 'Code', 'watchman');
  await mkdir(checkout, { recursive: true });
  await mkdir(join(fixture, 'bin'));

  // Data sources. git is the real binary the collector itself resolves, reading a real
  // repository; gh and nen are fixture executables that print canned read output. All receive
  // the same read-only argument vectors and minimal environment as in production.
  const git = resolveTool('git');
  if (!git) throw new Error('The gateway proof needs a real, native git.');
  const setup = (...args: string[]) =>
    execFileSync(git, args, {
      cwd: checkout,
      stdio: 'pipe',
      env: {
        NODE_ENV: 'test',
        HOME: fixture,
        PATH: '/usr/bin:/bin',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TRACE2: '0',
        GIT_AUTHOR_DATE: at,
        GIT_COMMITTER_DATE: at,
        GIT_AUTHOR_NAME: 'Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      },
    });
  setup('init', '-q', '-b', 'main');
  setup('commit', '-q', '--allow-empty', '-m', 'initial');
  setup('checkout', '-q', '-b', privateRef);
  setup('commit', '-q', '--allow-empty', '-m', subject);
  setup('checkout', '-q', 'main');
  setup('remote', 'add', 'origin', 'git@github.com:example/watchman.git');
  setup('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const viewer = JSON.stringify([
    {
      data: {
        viewer: {
          repositories: {
            nodes: [{ nameWithOwner: 'example/watchman', defaultBranchRef: { name: 'main' } }],
          },
        },
      },
    },
  ]);
  const pageInfo = { endCursor: null, hasNextPage: false };
  const page = (nodes: unknown[]) => ({ page: { nodes, pageInfo } });
  const openIssue = {
    number: issueNumber,
    title: issueTitle,
    state: 'OPEN',
    updatedAt: at,
    createdAt: at,
    labels: { nodes: [{ name: 'stage/in-progress' }] },
    comments: { nodes: [{ bodyText: 'Fixture issue is ready for review', createdAt: at }] },
    assignees: { totalCount: 1 },
  };
  const openPull = {
    number: pullNumber,
    title: pullTitle,
    state: 'OPEN',
    updatedAt: at,
    createdAt: at,
    labels: { nodes: [] },
    comments: { nodes: [] },
    isDraft: false,
    headRefName: privateRef,
    headRefOid: githubHeadOid,
    headRepository: { nameWithOwner: 'example/watchman' },
    reviews: { nodes: [] },
    closingIssuesReferences: {
      nodes: [{ number: issueNumber, repository: { nameWithOwner: 'example/watchman' } }],
      pageInfo,
    },
    mergeStateStatus: 'UNSTABLE',
  };
  const openEfforts = JSON.stringify({ data: { r0: page([openIssue]), r1: page([openPull]) } });
  const closedEfforts = JSON.stringify({ data: { r0: page([]), r1: page([]) } });
  const openPulls = JSON.stringify({ data: { r0: page([openPull]) } });
  const closedPulls = JSON.stringify({ data: { r0: page([]) } });
  // Older than the local checkout so the privileged branch note stays the private commit subject.
  const remoteCommitted = new Date(Date.parse(at) - 60_000).toISOString();
  const branches = JSON.stringify({
    data: {
      r0: {
        defaultBranchRef: { name: 'main' },
        page: {
          nodes: [
            {
              name: 'main',
              target: {
                oid: 'cd'.repeat(20),
                committedDate: remoteCommitted,
                messageHeadline: 'initial',
              },
              associatedPullRequests: { nodes: [] },
            },
            {
              name: privateRef,
              target: {
                oid: githubHeadOid,
                committedDate: remoteCommitted,
                messageHeadline: 'gateway fixture branch',
              },
              associatedPullRequests: {
                nodes: [
                  {
                    number: pullNumber,
                    state: 'OPEN',
                    isDraft: false,
                    mergeStateStatus: 'UNSTABLE',
                    updatedAt: at,
                    headRefOid: githubHeadOid,
                    headRefName: privateRef,
                    headRepository: { nameWithOwner: 'example/watchman' },
                    repository: { nameWithOwner: 'example/watchman' },
                    labels: { nodes: [] },
                  },
                ],
              },
            },
          ],
          pageInfo,
        },
      },
    },
  });
  const gh = await executable(
    'gh',
    [
      'case "$*" in',
      `  *viewer*) printf '%s' ${sh(viewer)} ;;`,
      `  *page:refs*) printf '%s' ${sh(branches)} ;;`,
      '  *page:issues*)',
      '    case "$*" in',
      `      *states:\\[CLOSED*) printf '%s' ${sh(closedEfforts)} ;;`,
      `      *) printf '%s' ${sh(openEfforts)} ;;`,
      '    esac ;;',
      '  *page:pullRequests*)',
      '    case "$*" in',
      `      *states:\\[CLOSED*) printf '%s' ${sh(closedPulls)} ;;`,
      `      *) printf '%s' ${sh(openPulls)} ;;`,
      '    esac ;;',
      `  *) printf '%s' '{"data":{}}' ;;`,
      'esac',
    ].join('\n'),
  );
  const nen = await executable('nen', `printf '%s' '{"efforts":[]}'`);

  // A private Codex session for the checkout: privileged loopback only.
  const day = new Date().toISOString().slice(0, 10).replaceAll('-', '/');
  const sessions = join(fixture, '.codex', 'sessions', day);
  await mkdir(sessions, { recursive: true });
  await writeFile(
    join(sessions, `rollout-${sessionId}.jsonl`),
    [
      {
        type: 'session_meta',
        timestamp: at,
        payload: { id: sessionId, cwd: checkout, timestamp: at, git: { branch: 'feature' } },
      },
      { type: 'turn_context', timestamp: at, payload: { model: 'gpt-5.1-codex', effort: 'high' } },
      {
        type: 'response_item',
        timestamp: at,
        payload: { type: 'message', role: 'assistant', content: sessionProse },
      },
      { type: 'event_msg', timestamp: at, payload: { type: 'task_started' } },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n'),
  );

  certPath = join(fixture, 'server.crt');
  keyPath = join(fixture, 'server.key');
  const opensslConfig = join(fixture, 'openssl.cnf');
  await writeFile(
    opensslConfig,
    `[req]\nprompt=no\ndistinguished_name=subject\nx509_extensions=extensions\n[subject]\nCN=Watchman gateway fixture\n[extensions]\nsubjectAltName=IP:${lanHost}\n`,
  );
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '1',
      '-config',
      opensslConfig,
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ],
    { stdio: 'pipe' },
  );
  await chmod(keyPath, 0o600);
  cert = await readFile(certPath);

  // The compiled routes read the process environment, as they do under the LaunchAgent.
  for (const name of ENV_KEYS) savedEnv.set(name, process.env[name]);
  Object.assign(process.env, {
    HOME: fixture,
    WATCHMAN_EFFORT_CODE_ROOT: join(fixture, 'Code'),
    WATCHMAN_EFFORT_GITHUB_OWNERS: 'example',
    WATCHMAN_GIT_BIN: git,
    WATCHMAN_GH_BIN: gh,
    WATCHMAN_NEN_BIN: nen,
    // gh reads only with an environment token; the fixture gh ignores its value.
    GH_TOKEN: ['fixture', 'token'].join('-'),
    WATCHMAN_SNAPSHOT_DIR: '',
    NEXT_TELEMETRY_DISABLED: '1',
  });
  // A reader or tool state created by an earlier file in this worker must not answer for this
  // fixture; the compiled routes share both process-wide slots with this module.
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('watchman.effort-reader')];
  resetEffortTools();
}, 60_000);

afterAll(async () => {
  if (!proof) return;
  vi.restoreAllMocks();
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('watchman.effort-reader')];
  resetEffortTools();
  if (fixture) await rm(fixture, { recursive: true, force: true });
});

/** Keep real HTTP/TLS sockets, and map every requested address to an ephemeral loopback port. */
function substituteTestBinds() {
  const calls: { server: NetServer; host: string; port: number }[] = [];
  const listen = NetServer.prototype.listen;
  vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
    this: NetServer,
    port: number,
    host: string,
    ready: () => void,
  ) {
    calls.push({ server: this, port, host });
    return listen.call(this, { port: 0, host: '127.0.0.1' }, ready);
  } as typeof listen);
  return calls;
}

async function request(port: number, options: RequestOptions = {}, secure = false) {
  return new Promise<{ status?: number; headers: IncomingMessage['headers']; body: string }>(
    (resolve, reject) => {
      const reqOptions: RequestOptions = { host: '127.0.0.1', port, agent: false, ...options };
      const onResponse = (response: IncomingMessage) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString(),
          }),
        );
        response.on('error', reject);
      };
      const client = secure
        ? httpsRequest(
            {
              ...reqOptions,
              ca: cert,
              checkServerIdentity: (_host, peer) => checkServerIdentity(lanHost, peer),
            },
            onResponse,
          )
        : httpRequest(reqOptions, onResponse);
      client.once('error', reject);
      client.end();
    },
  );
}

/**
 * Read until the collector reports a complete scan. The route answers within its 1.5-second
 * progressive deadline with `refreshing: true` while a cold scan continues; rows are asserted
 * only on a finished collection.
 */
async function collected<R extends { status?: number; body: string }>(read: () => Promise<R>) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const response = await read();
    const body = JSON.parse(response.body) as EffortResponse;
    if (response.status !== 200 || !body.refreshing) return { ...response, json: body };
    if (Date.now() > deadline) throw new Error('Effort collection did not finish in time.');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

describe.runIf(proof)('production gateway to Efforts data', () => {
  it('serves private rows only to loopback, never over HTTPS, and rejects writes in production code', async () => {
    const calls = substituteTestBinds();
    const serveUrl = new URL('../../../../../scripts/lan/serve.ts', import.meta.url).href;
    const serve = (await import(/* @vite-ignore */ serveUrl)) as ServeModule;
    // The production adapter, exactly as the LaunchAgent runs it; there is no development path.
    const prepareNext = serve.defaultPrepareNext;
    const started = await serve.startServeProcess([], {
      repoRoot,
      processEnv: {
        HOME: fixture,
        WATCHMAN_LAN_ENV_FILE: join(fixture, 'absent-lan.env'),
        WATCHMAN_LAN_HOST: lanHost,
        WATCHMAN_LAN_PORT: '14787',
        WATCHMAN_LAN_TLS_PORT: '14788',
        WATCHMAN_LAN_TLS_CERT: certPath,
        WATCHMAN_LAN_TLS_KEY: keyPath,
        WATCHMAN_LAN_PASSWORD: password,
      },
      prepareNext,
      log: () => {},
      err: () => {},
    });
    try {
      const localPort = (calls[0]!.server.address() as AddressInfo).port;
      const tlsPort = started.running.tlsPort!;
      const tlsHost = `${lanHost}:${tlsPort}`;
      const lanGet = (path: string) =>
        request(tlsPort, { path, headers: { authorization, host: tlsHost } }, true);

      // No plaintext listener on the LAN address: plaintext is loopback-only, HTTPS is the LAN.
      expect(calls.map(({ host, port }) => [host, port])).toEqual([
        ['127.0.0.1', 14787],
        [lanHost, 14788],
      ]);
      expect(calls[1]!.server).toBeInstanceOf(HttpsServer);
      expect(started.running.boundHost).toBe('127.0.0.1');
      expect(started.running.boundPort).toBe(localPort);

      // HTTPS without credentials: a Basic challenge and no data.
      const challenge = await request(
        tlsPort,
        { path: '/api/efforts', headers: { host: tlsHost } },
        true,
      );
      expect(challenge.status).toBe(401);
      expect(challenge.headers['www-authenticate']).toContain('Basic realm="Watchman"');
      expect(challenge.body).not.toContain('example/watchman');

      // Authenticated direct loopback first: the privileged payload, including the private
      // session row, so any cross-audience caching would show up in the HTTPS reads below.
      expect((await request(localPort, { path: '/api/efforts' })).status).toBe(401);
      // The served page is the production build this run checked and recorded.
      const page = await request(localPort, { path: '/efforts', headers: { authorization } });
      expect(page.status).toBe(200);
      expect(page.body).toContain(buildId);
      const privileged = await collected(() =>
        request(localPort, { path: '/api/efforts', headers: { authorization } }),
      );
      expect(privileged.status).toBe(200);
      const loopback = privileged.json;
      expect(loopback.refreshing).toBeUndefined();
      expect(loopback.access).toEqual({ canViewPrivate: true });
      expect(loopback.efforts.find(({ type }) => type === 'branch')).toMatchObject({
        note: subject,
        title: privateRef,
        branch: privateRef,
      });
      expect(loopback.efforts.find(({ type }) => type === 'issue')).toMatchObject({
        id: `issue:example/watchman:${issueNumber}`,
        title: issueTitle,
        number: issueNumber,
        repository: 'example/watchman',
        type: 'issue',
      });
      expect(loopback.efforts.find(({ type }) => type === 'pull-request')).toMatchObject({
        id: `pull-request:example/watchman:${pullNumber}`,
        title: pullTitle,
        number: pullNumber,
        repository: 'example/watchman',
        type: 'pull-request',
        branch: privateRef,
        closingIssues: [`issue:example/watchman:${issueNumber}`],
      });
      expect(loopback.efforts.find(({ type }) => type === 'branch')?.links).toEqual(
        expect.arrayContaining([
          {
            label: 'GitHub branch',
            url: `https://github.com/example/watchman/tree/${privateRef.split('/').map(encodeURIComponent).join('/')}`,
          },
        ]),
      );
      expect(privileged.body).toContain(issueTitle);
      expect(privileged.body).toContain(pullTitle);
      expect(loopback.health.find(({ source }) => source === 'GitHub open')?.status).toBe(
        'healthy',
      );
      expect(loopback.health.find(({ source }) => source === 'GitHub recent history')?.status).toBe(
        'healthy',
      );
      expect(loopback.health.find(({ source }) => source === 'GitHub branches')?.status).toBe(
        'healthy',
      );
      const session = loopback.efforts.find(({ type }) => type === 'session');
      expect(session).toMatchObject({
        id: `session:codex:${sessionId}`,
        repository: 'example/watchman',
        model: 'gpt-5.1-codex',
        effort: 'high',
        surface: 'Codex',
      });
      expect(session?.path).toBeUndefined();
      expect(privileged.body).not.toContain(sessionProse);
      expect(privileged.body).not.toMatch(/codex:\/\//);

      // Authenticated HTTPS (LAN): the shared payload. No session rows, no session identity or
      // metadata, no local paths and no private local text — after the privileged read above.
      const first = await collected(() => lanGet('/api/efforts'));
      for (const shared of [first, await lanGet('/api/efforts')]) {
        expect(shared.status).toBe(200);
        expect(shared.headers['cache-control']).toBe('private, no-store');
        const lan = JSON.parse(shared.body) as EffortResponse;
        expect(lan.refreshing).toBeUndefined();
        expect(lan.access).toEqual({ canViewPrivate: false });
        expect(lan.efforts.some(({ type }) => type === 'session')).toBe(false);
        const lanBranch = lan.efforts.find(({ type }) => type === 'branch');
        expect(lanBranch).toMatchObject({
          repository: 'example/watchman',
          title: 'branch 1',
          branch: 'branch 1',
        });
        expect(lanBranch?.note).toBeUndefined();
        expect(lan.efforts.find(({ type }) => type === 'issue')).toMatchObject({
          id: `issue:example/watchman:${issueNumber}`,
          title: `example/watchman #${issueNumber}`,
          number: issueNumber,
          repository: 'example/watchman',
          type: 'issue',
        });
        expect(lan.efforts.find(({ type }) => type === 'pull-request')).toMatchObject({
          id: `pull-request:example/watchman:${pullNumber}`,
          title: `example/watchman #${pullNumber}`,
          number: pullNumber,
          repository: 'example/watchman',
          type: 'pull-request',
          branch: 'branch 1',
        });
        expect(shared.body).not.toContain(issueTitle);
        expect(shared.body).not.toContain(pullTitle);
        for (const secret of [
          subject,
          sessionId,
          sessionProse,
          'gpt-5.1-codex',
          fixture,
          'nightjar',
        ])
          expect(shared.body).not.toContain(secret);
        expect(shared.body).not.toMatch(/"path"|sessionWorktreeId|verifiedSessionBranch/);
        expect(lan.health.find(({ source }) => source.includes('Claude Code'))?.status).toBe(
          'disabled',
        );
      }
      expect(JSON.parse((await lanGet('/api/efforts/access')).body)).toEqual({
        authenticated: true,
      });

      // A forwarded loopback request is never privileged.
      const forwarded = await request(localPort, {
        path: '/api/efforts',
        headers: { authorization, 'x-forwarded-for': '127.0.0.1' },
      });
      const forwardedBody = JSON.parse(forwarded.body) as EffortResponse;
      expect(forwardedBody.access.canViewPrivate).toBe(false);
      expect(forwardedBody.efforts.some(({ type }) => type === 'session')).toBe(false);

      // Method rejection, all from production code: the gateway refuses writes over HTTPS, and
      // on loopback the compiled App Router answers 405 for methods the route
      // does not export.
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const lanWrite = await request(
          tlsPort,
          { method, path: '/api/efforts', headers: { authorization, host: tlsHost } },
          true,
        );
        expect(lanWrite.status, method).toBe(405);
        expect(lanWrite.headers.allow).toBe('GET, HEAD');
        const localWrite = await request(localPort, {
          method,
          path: '/api/efforts',
          headers: { authorization },
        });
        expect(localWrite.status, method).toBe(405);
        expect(localWrite.body).not.toContain('example/watchman');
      }
      for (const path of ['/api/efforts/actions', '/api/efforts/launch']) {
        const missing = await request(
          tlsPort,
          { method: 'POST', path, headers: { authorization, host: tlsHost } },
          true,
        );
        expect(missing.status).toBe(405);
        expect((await request(localPort, { path, headers: { authorization } })).status).toBe(404);
      }
    } finally {
      await started.shutdown();
    }
    expect(calls.every(({ server }) => !server.listening)).toBe(true);
  }, 120_000);
});

describe.skipIf(proof)(SKIPPED, () => {
  it.skip('needs WATCHMAN_GATEWAY_PROOF=1 and a fresh production build', () => {});
});
