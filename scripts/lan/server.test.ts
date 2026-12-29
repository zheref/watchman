import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentEffortAccess } from './effort-access.ts';
import { computeSnapshotFingerprint } from './snapshot-fingerprint.ts';
import {
  LanBindRefusedError,
  createLanRequestHandler,
  createLanServer,
  type LanServerConfig,
} from './server.ts';

interface FakeReqOptions {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  remoteAddress?: string;
  localAddress?: string;
  localPort?: number;
}

function fakeReq(opts: FakeReqOptions = {}): IncomingMessage {
  const req = new EventEmitter() as IncomingMessage;
  req.method = opts.method ?? 'GET';
  req.url = opts.url ?? '/';
  req.headers = { ...(opts.headers ?? {}) };
  req.socket = {
    remoteAddress: opts.remoteAddress ?? '127.0.0.1',
    localAddress: opts.localAddress,
    localPort: opts.localPort,
  } as IncomingMessage['socket'];
  return req;
}

interface FakeRes {
  res: ServerResponse;
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

function fakeRes(): FakeRes {
  const state: FakeRes = {
    res: null as unknown as ServerResponse,
    statusCode: 200,
    headers: {},
    body: '',
  };
  const emitter = new EventEmitter();
  const res = Object.assign(emitter, {
    statusCode: 200,
    headersSent: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      state.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
      return res;
    },
    getHeader(name: string) {
      return state.headers[name.toLowerCase()];
    },
    removeHeader(name: string) {
      delete state.headers[name.toLowerCase()];
    },
    writeHead(code: number, headers?: Record<string, string | number | readonly string[]>) {
      res.statusCode = code;
      state.statusCode = code;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          res.setHeader(k, v);
        }
      }
      res.headersSent = true;
      return res;
    },
    write(chunk: string | Buffer) {
      state.body += String(chunk);
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) state.body += String(chunk);
      state.statusCode = res.statusCode;
      res.headersSent = true;
      emitter.emit('finish');
      return res;
    },
  });
  state.res = res as unknown as ServerResponse;
  return state;
}

function basicHeader(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
}

const testPassword = randomUUID();
let tempRoot: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'watchman-lan-srv-'));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe('computeSnapshotFingerprint', () => {
  it('changes when snapshot files are added, updated, or missing without revealing the path', async () => {
    const missingDir = join(tempRoot, 'does-not-exist');
    const fpMissing = await computeSnapshotFingerprint(missingDir);
    expect(fpMissing).toMatch(/^error:/);
    expect(fpMissing).not.toContain(missingDir);

    const dir = join(tempRoot, 'snaps');
    await mkdir(dir);
    const fpEmpty = await computeSnapshotFingerprint(dir);
    expect(fpEmpty).not.toBe(fpMissing);

    await writeFile(join(dir, 'snapshot-2026-02-01T10-00-00Z.json'), '{"a":1}');
    const fpOne = await computeSnapshotFingerprint(dir);
    expect(fpOne).not.toBe(fpEmpty);
    expect(fpOne).not.toContain(dir);

    await writeFile(join(dir, 'snapshot-2026-03-01T12-00-00Z.json'), '{"a":22}');
    const fpTwo = await computeSnapshotFingerprint(dir);
    expect(fpTwo).not.toBe(fpOne);
  });
});

describe('createLanRequestHandler', () => {
  it('fails closed in locked mode (503, no data, never delegates) on every route and asset', async () => {
    const delegate = vi.fn();
    const handler = createLanRequestHandler({
      locked: true,
      delegate,
      log: () => {},
    });

    for (const url of ['/', '/attention', '/_next/static/chunk.js', '/favicon.ico']) {
      const r = fakeRes();
      await handler(fakeReq({ url, headers: { authorization: basicHeader('u', 'p') } }), r.res);
      expect(r.statusCode).toBe(503);
      expect(r.headers['cache-control']).toBe('private, no-store');
      expect(r.body).toContain('locked');
      expect(r.body).not.toContain('synthetic');
    }
    expect(delegate).not.toHaveBeenCalled();
  });

  it('refuses non-LAN clients with 403 even when X-Forwarded-For spoofs loopback', async () => {
    const delegate = vi.fn();
    const handler = createLanRequestHandler({
      locked: false,
      user: 'watchman',
      password: testPassword,
      delegate,
      log: () => {},
    });

    const r = fakeRes();
    await handler(
      fakeReq({
        url: '/',
        remoteAddress: '203.0.113.42',
        headers: {
          'x-forwarded-for': '127.0.0.1',
          authorization: basicHeader('watchman', testPassword),
        },
      }),
      r.res,
    );
    expect(r.statusCode).toBe(403);
    expect(r.headers['www-authenticate']).toBeUndefined();
    expect(delegate).not.toHaveBeenCalled();
  });

  it('requires Basic Auth on every route and asset, rate-limits bad credentials, and never logs secrets', async () => {
    const logs: string[] = [];
    const delegate = vi.fn((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { 'cache-control': 's-maxage=900, stale-while-revalidate=2700' });
      res.end('ok-body');
    });

    const handler = createLanRequestHandler({
      locked: false,
      user: 'watchman',
      password: testPassword,
      delegate,
      rateLimitOptions: { maxFailures: 3, sleep: async () => {} },
      log: (line) => logs.push(line),
    });

    // Unauthenticated requests on page and static asset -> 401 + challenge, does not trigger 429
    for (const url of ['/', '/_next/static/app.js', '/favicon.ico', '/_next/image?url=x']) {
      const r = fakeRes();
      await handler(fakeReq({ url, remoteAddress: '127.0.0.99' }), r.res);
      expect(r.statusCode, url).toBe(401);
      expect(r.headers['www-authenticate']).toContain('Basic realm="Watchman"');
      expect(r.headers['cache-control']).toBe('private, no-store');
      expect(r.body).not.toContain('ok-body');
    }
    expect(delegate).not.toHaveBeenCalled();

    // Repeated wrong passwords trigger 401 then 429
    const badSecret = 'wrong-synthetic-secret-value';
    const badHeader = basicHeader('watchman', badSecret);

    const f1 = fakeRes();
    await handler(
      fakeReq({ remoteAddress: '127.0.0.99', headers: { authorization: badHeader } }),
      f1.res,
    );
    expect(f1.statusCode).toBe(401);

    const f2 = fakeRes();
    await handler(
      fakeReq({ remoteAddress: '127.0.0.99', headers: { authorization: badHeader } }),
      f2.res,
    );
    expect(f2.statusCode).toBe(401);

    const f3 = fakeRes();
    await handler(
      fakeReq({ remoteAddress: '127.0.0.99', headers: { authorization: badHeader } }),
      f3.res,
    );
    expect(f3.statusCode).toBe(429);
    expect(f3.headers['retry-after']).toBeDefined();

    // Logs never contain password, badSecret, or base64 Authorization header
    const allLogs = logs.join('\n');
    expect(allLogs).not.toContain(testPassword);
    expect(allLogs).not.toContain(badSecret);
    expect(allLogs).not.toContain(badHeader);
    expect(allLogs).not.toContain('Basic ');

    // Different LAN IP succeeds with valid credentials, enforces private no-store & security headers
    const ok = fakeRes();
    await handler(
      fakeReq({
        url: '/attention',
        remoteAddress: '127.0.0.100',
        headers: {
          authorization: basicHeader('watchman', testPassword),
          'x-prerender-revalidate': 'spoofed-client-token',
          'x-middleware-subrequest': 'spoofed',
        },
      }),
      ok.res,
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('ok-body');
    expect(ok.headers['cache-control']).toBe('private, no-store');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    expect(ok.headers['x-frame-options']).toBe('DENY');
    expect(ok.headers['referrer-policy']).toBe('no-referrer');

    const passedReq = delegate.mock.calls[0]![0] as IncomingMessage;
    expect(passedReq.headers.authorization).toBeUndefined();
    expect(passedReq.headers['x-prerender-revalidate']).toBeUndefined();
    expect(passedReq.headers['x-middleware-subrequest']).toBeUndefined();
  });

  it('never delegates an authenticated request to the Next image optimizer', async () => {
    const delegate = vi.fn((_req: IncomingMessage, res: ServerResponse) => {
      res.end('image');
    });
    const handler = createLanRequestHandler({
      locked: false,
      user: 'watchman',
      password: testPassword,
      delegate,
    });
    for (const url of [
      '/_next/image?url=%2Ffavicon.ico&w=64&q=75',
      '/_next/image/',
      '/_next/image.rsc',
    ]) {
      const r = fakeRes();
      await handler(
        fakeReq({ url, headers: { authorization: basicHeader('watchman', testPassword) } }),
        r.res,
      );
      expect(r.statusCode, url).toBe(404);
    }
    expect(delegate).not.toHaveBeenCalled();
  });

  it('injects x-prerender-revalidate on first load and whenever the snapshot directory changes', async () => {
    const snapDir = join(tempRoot, 'snaps');
    await mkdir(snapDir);
    await writeFile(join(snapDir, 'snapshot-2026-02-01T10-00-00Z.json'), '{"v":1}');

    const seenRevalidateHeaders: Array<string | undefined> = [];
    const delegate = vi.fn((req: IncomingMessage, res: ServerResponse) => {
      seenRevalidateHeaders.push(req.headers['x-prerender-revalidate'] as string | undefined);
      res.writeHead(200);
      res.end('ok');
    });

    const handler = createLanRequestHandler({
      locked: false,
      user: 'watchman',
      password: testPassword,
      snapshotDir: snapDir,
      revalidateToken: 'internal-token-abc',
      revalidatableRoutes: new Set(['/', '/attention']),
      delegate,
      log: () => {},
    });

    const auth = basicHeader('watchman', testPassword);

    // First request to '/' triggers revalidation
    await handler(fakeReq({ url: '/', headers: { authorization: auth } }), fakeRes().res);
    // Second request to '/' with unchanged snapshot dir uses cache
    await handler(fakeReq({ url: '/', headers: { authorization: auth } }), fakeRes().res);
    // New snapshot file arrives -> next request to '/' revalidates immediately
    await writeFile(join(snapDir, 'snapshot-2026-03-01T12-00-00Z.json'), '{"v":222}');
    await handler(fakeReq({ url: '/', headers: { authorization: auth } }), fakeRes().res);
    // '/attention' also revalidates on its first request at this fingerprint
    await handler(fakeReq({ url: '/attention', headers: { authorization: auth } }), fakeRes().res);

    expect(seenRevalidateHeaders).toEqual([
      'internal-token-abc',
      undefined,
      'internal-token-abc',
      'internal-token-abc',
    ]);
  });
});

describe('createLanServer fail-closed bind guard', () => {
  it.each(['192.168.1.23', '0.0.0.0'])(
    'without TLS, a non-loopback host %s is never bound: the dashboard stays on loopback',
    async (host) => {
      const listen = vi.spyOn(Server.prototype, 'listen');
      const logs: string[] = [];
      const prepare = vi.fn(async () => (_req: IncomingMessage, res: ServerResponse) => {
        res.end('ok');
      });
      try {
        const running = await createLanServer({
          host,
          port: 0,
          user: 'watchman',
          password: testPassword,
          lockedOnLoopback: true,
          prepareHandler: prepare,
          log: (line) => logs.push(line),
        });
        try {
          expect(listen).toHaveBeenCalledTimes(1);
          expect(listen.mock.calls[0]?.[1]).toBe('127.0.0.1');
          expect(running.boundHost).toBe('127.0.0.1');
          expect(running.tlsPort).toBeUndefined();
          expect(logs.join('\n')).toContain('TLS is not configured; serving loopback only');
          const url = `http://127.0.0.1:${running.boundPort}/`;
          expect((await fetch(url)).status).toBe(401);
          const response = await fetch(url, {
            headers: { authorization: basicHeader('watchman', testPassword) },
          });
          expect(await response.text()).toBe('ok');
        } finally {
          await running.close();
        }
        expect(running.server.listening).toBe(false);
      } finally {
        listen.mockRestore();
      }
    },
  );

  it('refuses plaintext requests from LAN clients before any challenge or delegate', async () => {
    const delegate = vi.fn();
    const handler = createLanRequestHandler({
      locked: false,
      user: 'watchman',
      password: testPassword,
      delegate,
      log: () => {},
    });
    for (const remoteAddress of ['192.168.1.50', '10.0.0.4', 'fe80::1', '::ffff:192.168.1.9']) {
      const r = fakeRes();
      await handler(
        fakeReq({
          remoteAddress,
          headers: { authorization: basicHeader('watchman', testPassword) },
        }),
        r.res,
      );
      expect(r.statusCode, remoteAddress).toBe(403);
      expect(r.headers['www-authenticate']).toBeUndefined();
      expect(r.body).toContain('HTTPS only');
    }
    expect(delegate).not.toHaveBeenCalled();
  });

  it('refuses to start on a non-loopback host when password is invalid and lockedOnLoopback is false', async () => {
    const prepare = vi.fn();
    const cfg: LanServerConfig = {
      host: '0.0.0.0',
      port: 0,
      user: 'watchman',
      password: 'CHANGE-ME-before-first-start',
      lockedOnLoopback: false,
      prepareHandler: prepare,
      log: () => {},
    };
    await expect(createLanServer(cfg)).rejects.toBeInstanceOf(LanBindRefusedError);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('binds ONLY 127.0.0.1 in locked-loopback mode without preparing Next.js and returns 503', async () => {
    const prepare = vi.fn();
    const started = await createLanServer({
      host: '0.0.0.0',
      port: 0,
      user: 'watchman',
      password: 'CHANGE-ME-before-first-start',
      lockedOnLoopback: true,
      prepareHandler: prepare,
      log: () => {},
    });
    try {
      expect(started.locked).toBe(true);
      expect(started.boundHost).toBe('127.0.0.1');
      expect(prepare).not.toHaveBeenCalled();

      const res = await fetch(`http://127.0.0.1:${started.boundPort}/`);
      expect(res.status).toBe(503);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    } finally {
      await started.close();
    }
  });
});

describe('Almighty gateway privilege', () => {
  it('trusts authenticated requests only and requires loopback on both ends and a direct origin', async () => {
    const observed: ReturnType<typeof currentEffortAccess>[] = [];
    const delegate = vi.fn(async (_req: IncomingMessage, res: ServerResponse) => {
      await Promise.resolve();
      observed.push(currentEffortAccess());
      res.end();
    });
    const handler = createLanRequestHandler({
      locked: false,
      user: 'watchman',
      password: testPassword,
      delegate,
    });
    const localhost = {
      remoteAddress: '::ffff:127.0.0.1',
      localAddress: '127.0.0.1',
      localPort: 4777,
    };
    const headers = {
      authorization: basicHeader('watchman', testPassword),
      host: 'localhost:4777',
      'x-watchman-access': 'loopback',
    };
    await handler(fakeReq({ ...localhost, headers: { host: headers.host } }), fakeRes().res);
    expect(delegate).not.toHaveBeenCalled();

    await Promise.all([
      handler(fakeReq({ ...localhost, headers }), fakeRes().res),
      handler(fakeReq({ ...localhost, localAddress: '192.168.1.10', headers }), fakeRes().res),
      handler(
        fakeReq({ ...localhost, headers: { ...headers, 'x-forwarded-for': '127.0.0.1' } }),
        fakeRes().res,
      ),
      handler(
        fakeReq({ ...localhost, headers: { ...headers, forwarded: 'for=127.0.0.1' } }),
        fakeRes().res,
      ),
      handler(
        fakeReq({ ...localhost, headers: { ...headers, host: 'localhost:4778' } }),
        fakeRes().res,
      ),
      handler(
        fakeReq({ ...localhost, headers: { ...headers, host: 'rebinding.example:4777' } }),
        fakeRes().res,
      ),
    ]);

    expect(observed.filter((access) => access.canViewPrivate)).toEqual([
      {
        authenticated: true,
        canViewPrivate: true,
        origin: 'http://localhost:4777',
      },
    ]);
    expect(observed.filter((access) => access.canViewPrivate === false)).toHaveLength(5);
    expect(observed.every((access) => access.authenticated)).toBe(true);
    expect(currentEffortAccess().authenticated).toBe(false);
  });
});
