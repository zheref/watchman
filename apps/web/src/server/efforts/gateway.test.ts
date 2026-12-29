import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { Server as NetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkServerIdentity } from 'node:tls';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EffortResponse } from '@/lib/efforts';

/**
 * The production auth-to-data boundary, end to end: the real LAN gateway (serve → server) in
 * front of the real `/api/efforts` and `/api/efforts/access` route handlers, backed by the real
 * effort reader over fixture git/gh/nen output. Only the Next adapter is replaced by a thin
 * dispatcher, and the TLS material is generated here; the real lan.env and TLS files are never
 * read.
 */

const FIXTURE = vi.hoisted(() => ({
  at: '2026-12-09T14:00:00.000Z',
  subject: 'private local commit subject',
  checkout: '',
}));

vi.mock('@/server/efforts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/efforts')>();
  const { readConfig } = await import('@/server/efforts/registry');
  const { join: joinPath } = await import('node:path');
  const run = async (tool: string, args: string[]) => {
    if (tool === 'git') {
      if (args[0] === 'config') return 'git@github.com:example/watchman.git';
      if (args[0] === 'rev-parse') return joinPath(FIXTURE.checkout, '.git');
      if (args[0] === 'for-each-ref')
        return `feature\0${FIXTURE.at}\0\0${FIXTURE.subject}\0${'a'.repeat(40)}`;
      if (args[0] === 'worktree')
        return `worktree ${FIXTURE.checkout}\0HEAD ${'b'.repeat(40)}\0branch refs/heads/main\0\0`;
      throw new Error('not in fixture');
    }
    if (tool === 'nen') return '{"efforts":[]}';
    const query = args.at(-1) ?? '';
    if (query.includes('viewer'))
      return JSON.stringify([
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
    return JSON.stringify({ data: {} });
  };
  let reader: ReturnType<typeof actual.createEffortReader> | undefined;
  return {
    ...actual,
    getEffortSnapshot: (options: Parameters<typeof actual.getEffortSnapshot>[0]) => {
      reader ??= actual.createEffortReader(
        run,
        {
          ...readConfig({ WATCHMAN_EFFORT_GITHUB_OWNERS: 'example' }, '/no-home'),
          root: FIXTURE.checkout,
        },
        () => new Date(FIXTURE.at),
      );
      return reader.snapshot({ ...options, progressive: false });
    },
  };
});

interface ServeModule {
  startServeProcess: (
    argv: readonly string[],
    deps: {
      repoRoot: string;
      processEnv: Record<string, string | undefined>;
      prepareNext: () => Promise<{
        handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
        close: () => Promise<void>;
      }>;
      log: (line: string) => void;
      err: (line: string) => void;
    },
  ) => Promise<{
    running: { boundPort: number; tlsPort?: number };
    shutdown: () => Promise<void>;
  }>;
}

const lanHost = '192.168.51.31';
const password = randomUUID();
const authorization = `Basic ${Buffer.from(`watchman:${password}`).toString('base64')}`;
let fixture: string;
let certPath: string;
let keyPath: string;
let cert: Buffer;

beforeAll(async () => {
  fixture = await mkdtemp(join(tmpdir(), 'watchman-gateway-'));
  FIXTURE.checkout = join(fixture, 'Code', 'watchman');
  await mkdir(join(FIXTURE.checkout, '.git'), { recursive: true });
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
});

afterAll(async () => {
  vi.restoreAllMocks();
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

/** A thin stand-in for the Next adapter: it dispatches to the real App Router handlers. */
async function nextDispatcher(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const routes: Record<string, Record<string, unknown>> = {
    '/api/efforts': await import('@/app/api/efforts/route'),
    '/api/efforts/access': await import('@/app/api/efforts/access/route'),
  };
  const route = routes[url.pathname];
  if (!route) {
    res.writeHead(404).end();
    return;
  }
  const handler = route[req.method ?? 'GET'];
  if (typeof handler !== 'function') {
    // Next answers a method a route does not export with 405.
    res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }
  const response = (await handler(new Request(url, { method: req.method }))) as Response;
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(await response.text());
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
  it('redirects, challenges, serves shared and private payloads, and rejects writes', async () => {
    const calls = substituteTestBinds();
    const serveUrl = new URL('../../../../../scripts/lan/serve.ts', import.meta.url).href;
    const { startServeProcess } = (await import(/* @vite-ignore */ serveUrl)) as ServeModule;
    const started = await startServeProcess([], {
      repoRoot: fixture,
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
      prepareNext: async () => ({ handler: nextDispatcher, close: async () => {} }),
      log: () => {},
      err: () => {},
    });
    try {
      const localPort = (calls[0]!.server.address() as AddressInfo).port;
      const tlsPort = started.running.tlsPort!;
      const redirectPort = started.running.boundPort;
      const tlsHost = `${lanHost}:${tlsPort}`;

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

      // Authenticated LAN: the shared read-only payload, with no private local text.
      const shared = await request(
        tlsPort,
        { path: '/api/efforts', headers: { authorization, host: tlsHost } },
        true,
      );
      expect(shared.status).toBe(200);
      expect(shared.headers['cache-control']).toBe('private, no-store');
      const lan = JSON.parse(shared.body) as EffortResponse;
      expect(lan.access).toEqual({ canViewPrivate: false });
      const lanBranch = lan.efforts.find(({ type }) => type === 'branch');
      expect(lanBranch).toMatchObject({ repository: 'example/watchman', branch: 'feature' });
      expect(lanBranch?.note).toBeUndefined();
      expect(shared.body).not.toContain(FIXTURE.subject);
      expect(shared.body).not.toContain(fixture);
      expect(lan.health.find(({ source }) => source.includes('Claude Code'))?.status).toBe(
        'disabled',
      );
      const lanAccess = await request(
        tlsPort,
        { path: '/api/efforts/access', headers: { authorization, host: tlsHost } },
        true,
      );
      expect(JSON.parse(lanAccess.body)).toEqual({ authenticated: true });

      // Authenticated direct loopback: the privileged payload, still read-only.
      expect((await request(localPort, { path: '/api/efforts' })).status).toBe(401);
      const privileged = await request(localPort, {
        path: '/api/efforts',
        headers: { authorization },
      });
      expect(privileged.status).toBe(200);
      const loopback = JSON.parse(privileged.body) as EffortResponse;
      expect(loopback.access).toEqual({ canViewPrivate: true });
      expect(loopback.efforts.find(({ type }) => type === 'branch')?.note).toBe(FIXTURE.subject);
      expect(privileged.body).not.toMatch(/codex:\/\//);

      // A forwarded loopback request is never privileged.
      const forwarded = await request(localPort, {
        path: '/api/efforts',
        headers: { authorization, 'x-forwarded-for': '127.0.0.1' },
      });
      expect((JSON.parse(forwarded.body) as EffortResponse).access.canViewPrivate).toBe(false);

      // Method rejection: the gateway refuses writes over HTTPS and LAN HTTP, and the route
      // exports no write handler for loopback.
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
      const routeModule = await import('@/app/api/efforts/route');
      expect(Object.keys(routeModule).filter((name) => /^[A-Z]+$/.test(name))).toEqual(['GET']);
    } finally {
      await started.shutdown();
    }
    expect(calls.every(({ server }) => !server.listening)).toBe(true);
  });
});
