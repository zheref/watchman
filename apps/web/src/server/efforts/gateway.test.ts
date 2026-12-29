import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { Server as NetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkServerIdentity } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EffortResponse } from '@/lib/efforts';

/**
 * The production auth-to-data boundary, end to end and with no substituted layer: the real LAN
 * gateway (serve → server) delegating through the real Next adapter (`defaultPrepareNext`, the
 * same `next()` request handler the LaunchAgent runs) to the compiled `/api/efforts` and
 * `/api/efforts/access` routes, whose real effort reader runs real child processes. The only
 * fixtures are the data sources: git, gh and nen are small executables selected through the
 * production WATCHMAN_*_BIN overrides, the code root and HOME are a temporary directory holding
 * a private Codex session, and the TLS material is generated here. The real lan.env and TLS
 * files are never read.
 *
 * The compiled app comes from `next build` when one exists (the production adapter, as served);
 * otherwise the same factory runs in development mode so `npm test` before `npm run build` (CI
 * order) still exercises the real App Router and its method handling.
 */

const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
const webDir = join(repoRoot, 'apps', 'web');
const built = existsSync(join(webDir, '.next', 'BUILD_ID'));

const lanHost = '192.168.51.31';
const password = randomUUID();
const authorization = `Basic ${Buffer.from(`watchman:${password}`).toString('base64')}`;
const sessionId = randomUUID();
const at = new Date(Date.now() - 60_000).toISOString();
const subject = 'private local commit subject';
const sessionProse = 'private session transcript prose';
const ENV_KEYS = [
  'HOME',
  'WATCHMAN_EFFORT_CODE_ROOT',
  'WATCHMAN_EFFORT_GITHUB_OWNERS',
  'WATCHMAN_GIT_BIN',
  'WATCHMAN_GH_BIN',
  'WATCHMAN_NEN_BIN',
  'WATCHMAN_SNAPSHOT_DIR',
  'NEXT_TELEMETRY_DISABLED',
] as const;
const savedEnv = new Map<string, string | undefined>();

let fixture: string;
let checkout: string;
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
    running: { boundPort: number; tlsPort?: number };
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
  fixture = await realpath(await mkdtemp(join(tmpdir(), 'watchman-gateway-')));
  checkout = join(fixture, 'Code', 'watchman');
  await mkdir(join(checkout, '.git'), { recursive: true });
  await mkdir(join(fixture, 'bin'));

  // Data sources: fixture executables that print canned read output. They receive the same
  // read-only argument vectors and minimal environment as the real tools would.
  const oid = 'a'.repeat(40);
  const git = await executable(
    'git',
    [
      'while [ "$1" = "-c" ]; do shift 2; done',
      'case "$1" in',
      "  config) echo 'git@github.com:example/watchman.git' ;;",
      `  rev-parse) printf '%s\\n' ${sh(join(checkout, '.git'))} ;;`,
      `  for-each-ref) printf 'feature\\000%s\\000\\000%s\\000%s' ${sh(at)} ${sh(subject)} ${oid} ;;`,
      `  worktree) printf 'worktree %s\\000HEAD %s\\000branch refs/heads/main\\000\\000' ${sh(checkout)} ${'b'.repeat(40)} ;;`,
      "  symbolic-ref) echo 'origin/main' ;;",
      '  *) exit 1 ;;',
      'esac',
    ].join('\n'),
  );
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
  const gh = await executable(
    'gh',
    `case "$*" in\n  *viewer*) printf '%s' ${sh(viewer)} ;;\n  *) printf '%s' '{"data":{}}' ;;\nesac`,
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
    WATCHMAN_SNAPSHOT_DIR: '',
    NEXT_TELEMETRY_DISABLED: '1',
  });
  // A reader created by an earlier file in this worker must not answer for this fixture.
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('watchman.effort-reader')];
});

afterAll(async () => {
  vi.restoreAllMocks();
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('watchman.effort-reader')];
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

describe('production gateway to Efforts data', () => {
  it('serves private rows only to loopback, never over HTTPS, and rejects writes in production code', async () => {
    const calls = substituteTestBinds();
    const serveUrl = new URL('../../../../../scripts/lan/serve.ts', import.meta.url).href;
    const serve = (await import(/* @vite-ignore */ serveUrl)) as ServeModule;
    const prepareNext: ServeModule['defaultPrepareNext'] = built
      ? serve.defaultPrepareNext
      : async (dir, hostname, port) => {
          // Same factory, development mode: used only when no production build exists yet.
          const { createRequire } = await import('node:module');
          const next = createRequire(join(dir, 'package.json'))('next') as (opts: {
            dev: boolean;
            dir: string;
            hostname: string;
            port: number;
          }) => {
            prepare: () => Promise<void>;
            getRequestHandler: () => Awaited<
              ReturnType<ServeModule['defaultPrepareNext']>
            >['handler'];
            close: () => Promise<void>;
          };
          const app = next({ dev: true, dir, hostname, port });
          await app.prepare();
          return { handler: app.getRequestHandler(), close: () => app.close() };
        };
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
      const redirectPort = started.running.boundPort;
      const tlsHost = `${lanHost}:${tlsPort}`;
      const lanGet = (path: string) =>
        request(tlsPort, { path, headers: { authorization, host: tlsHost } }, true);

      // LAN HTTP: a fixed, credential-free redirect to HTTPS; nothing else is served in clear.
      const redirect = await request(redirectPort);
      expect(redirect.status).toBe(308);
      expect(redirect.headers.location).toBe(`https://${tlsHost}/`);
      expect(redirect.headers['www-authenticate']).toBeUndefined();
      const clearApi = await request(redirectPort, {
        path: '/api/efforts',
        headers: { authorization },
      });
      expect(clearApi.status).toBe(404);
      expect(clearApi.body).toBe('');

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
      const privileged = await request(localPort, {
        path: '/api/efforts',
        headers: { authorization },
      });
      expect(privileged.status).toBe(200);
      const loopback = JSON.parse(privileged.body) as EffortResponse;
      expect(loopback.access).toEqual({ canViewPrivate: true });
      expect(loopback.efforts.find(({ type }) => type === 'branch')?.note).toBe(subject);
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
      for (const shared of [await lanGet('/api/efforts'), await lanGet('/api/efforts')]) {
        expect(shared.status).toBe(200);
        expect(shared.headers['cache-control']).toBe('private, no-store');
        const lan = JSON.parse(shared.body) as EffortResponse;
        expect(lan.access).toEqual({ canViewPrivate: false });
        expect(lan.efforts.some(({ type }) => type === 'session')).toBe(false);
        const lanBranch = lan.efforts.find(({ type }) => type === 'branch');
        expect(lanBranch).toMatchObject({ repository: 'example/watchman', branch: 'feature' });
        expect(lanBranch?.note).toBeUndefined();
        for (const secret of [subject, sessionId, sessionProse, 'gpt-5.1-codex', fixture])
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

      // Method rejection, all from production code: the gateway refuses writes over HTTPS and
      // LAN HTTP, and on loopback the compiled App Router answers 405 for methods the route
      // does not export.
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const lanWrite = await request(
          tlsPort,
          { method, path: '/api/efforts', headers: { authorization, host: tlsHost } },
          true,
        );
        expect(lanWrite.status, method).toBe(405);
        expect(lanWrite.headers.allow).toBe('GET, HEAD');
        expect((await request(redirectPort, { method, path: '/' })).status).toBe(405);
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
