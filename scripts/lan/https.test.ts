import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { Server as HttpsServer, request as httpsRequest, type RequestOptions } from 'node:https';
import { Server as NetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkServerIdentity } from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { currentEffortAccess } from './effort-access.ts';
import { loadLanConfig } from './env.ts';
import { startServeProcess, type ServeDeps } from './serve.ts';
import { loadLanTls } from './tls.ts';

const lanHost = '192.168.51.30';
const password = randomUUID();
const authorization = `Basic ${Buffer.from(`watchman:${password}`).toString('base64')}`;
let fixture: string;
let certPath: string;
let keyPath: string;
let cert: Buffer;

beforeAll(async () => {
  fixture = await mkdtemp(join(tmpdir(), 'watchman-lan-tls-'));
  certPath = join(fixture, 'server.crt');
  keyPath = join(fixture, 'server.key');
  const opensslConfig = join(fixture, 'openssl.cnf');
  await writeFile(
    opensslConfig,
    `[req]\nprompt=no\ndistinguished_name=subject\nx509_extensions=extensions\n[subject]\nCN=Watchman fixture\n[extensions]\nsubjectAltName=IP:${lanHost}\n`,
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

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  if (fixture) await rm(fixture, { recursive: true, force: true });
});

function processEnv() {
  return {
    HOME: fixture,
    WATCHMAN_LAN_HOST: lanHost,
    WATCHMAN_LAN_PORT: '14777',
    WATCHMAN_LAN_TLS_PORT: '14778',
    WATCHMAN_LAN_TLS_CERT: certPath,
    WATCHMAN_LAN_TLS_KEY: keyPath,
    WATCHMAN_LAN_PASSWORD: password,
  };
}

function serveDeps(overrides: Partial<ServeDeps> = {}): ServeDeps {
  return {
    repoRoot: fixture,
    processEnv: processEnv(),
    prepareNext: async () => ({
      handler: (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ access: currentEffortAccess(), headers: req.headers }));
      },
      close: vi.fn(async () => {}),
    }),
    log: vi.fn(),
    err: vi.fn(),
    ...overrides,
  };
}

interface BindCall {
  server: NetServer;
  host: string;
  port: number;
}

function substituteTestBinds(failAt: number | undefined = undefined, busyPort = 0) {
  const calls: BindCall[] = [];
  const listen = NetServer.prototype.listen;
  // Keep real HTTP/TLS sockets, and map every requested address to an ephemeral test port.
  vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
    this: NetServer,
    port: number,
    host: string,
    ready: () => void,
  ) {
    calls.push({ server: this, port, host });
    return listen.call(
      this,
      { port: calls.length === failAt ? busyPort : 0, host: '127.0.0.1' },
      ready,
    );
  } as typeof listen);
  return calls;
}

function portOf(server: NetServer): number {
  return (server.address() as AddressInfo).port;
}

async function request(port: number, options: RequestOptions = {}, secure = false) {
  let raw: IncomingMessage | undefined;
  await new Promise<void>((resolve, reject) => {
    const reqOptions: RequestOptions = { host: '127.0.0.1', port, agent: false, ...options };
    const onResponse = (response: IncomingMessage) => {
      raw = response;
      response.pause();
      resolve();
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
  });
  const response = raw!;
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  return {
    status: response.statusCode,
    headers: response.headers,
    body: Buffer.concat(chunks).toString(),
  };
}

describe('Watchman HTTPS intranet', () => {
  it('binds plaintext to loopback only and restricts authenticated TLS to read-only access', async () => {
    const calls = substituteTestBinds();
    const started = await startServeProcess([], serveDeps());
    try {
      const localPort = portOf(calls[0]!.server);
      const tlsPort = started.running.tlsPort!;
      // Exactly two listeners: plaintext on loopback, HTTPS on the LAN address. No plaintext
      // listener (redirect or otherwise) is ever bound to the LAN address.
      expect(calls.map(({ host, port }) => [host, port])).toEqual([
        ['127.0.0.1', 14777],
        [lanHost, 14778],
      ]);
      expect(calls[0]!.server).not.toBeInstanceOf(HttpsServer);
      expect(calls[1]!.server).toBeInstanceOf(HttpsServer);
      expect(
        calls.filter(
          ({ host, server }) => host !== '127.0.0.1' && !(server instanceof HttpsServer),
        ),
      ).toEqual([]);
      expect(started.running.boundHost).toBe('127.0.0.1');
      expect(started.running.boundPort).toBe(localPort);
      const tlsHost = `${lanHost}:${tlsPort}`;
      const spoofedHeaders = {
        authorization,
        forwarded: 'for=127.0.0.1',
        'x-forwarded-for': '127.0.0.1',
        'x-forwarded-host': '127.0.0.1',
      };
      const challenge = await request(localPort);
      expect(challenge.status).toBe(401);
      expect(challenge.headers['www-authenticate']).toContain('Basic');
      expect(challenge.headers.location).toBeUndefined();

      const denied = await request(tlsPort, { headers: { host: tlsHost } }, true);
      expect(denied.status).toBe(401);
      expect(denied.headers['www-authenticate']).toContain('Basic');
      await expect(request(tlsPort)).rejects.toThrow();
      expect(
        (
          await request(
            tlsPort,
            {
              headers: { ...spoofedHeaders, host: `127.0.0.1:${localPort}` },
            },
            true,
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await request(
            tlsPort,
            {
              path: '//elsewhere.invalid/',
              headers: { ...spoofedHeaders, host: tlsHost },
            },
            true,
          )
        ).status,
      ).toBe(400);
      const write = await request(
        tlsPort,
        {
          method: 'POST',
          headers: { ...spoofedHeaders, host: tlsHost },
        },
        true,
      );
      expect(write.status).toBe(405);

      const summary = await request(
        tlsPort,
        {
          headers: { ...spoofedHeaders, host: tlsHost },
        },
        true,
      );
      expect(summary.status).toBe(200);
      expect(JSON.parse(summary.body)).toEqual({
        access: { authenticated: true, canViewPrivate: false, origin: null },
        headers: { host: tlsHost, connection: 'close' },
      });
      expect(
        (
          await request(
            tlsPort,
            {
              method: 'HEAD',
              headers: { authorization, host: tlsHost },
            },
            true,
          )
        ).status,
      ).toBe(200);

      expect((await request(localPort)).status).toBe(401);
      const local = await request(localPort, { method: 'POST', headers: { authorization } });
      expect(JSON.parse(local.body).access).toEqual({
        authenticated: true,
        canViewPrivate: true,
        origin: `http://127.0.0.1:${localPort}`,
      });

      const badAuth = await Promise.all(
        Array.from({ length: 5 }, () =>
          request(
            tlsPort,
            {
              headers: { authorization: 'Basic aW52YWxpZDppbnZhbGlk', host: tlsHost },
            },
            true,
          ),
        ),
      );
      expect(badAuth.some((response) => response.status === 429)).toBe(true);
      const limited = await request(tlsPort, { headers: { authorization, host: tlsHost } }, true);
      expect(limited.status).toBe(429);
      expect(limited.headers['retry-after']).toBeDefined();
    } finally {
      await started.shutdown();
    }
    expect(calls.every(({ server }) => !server.listening)).toBe(true);
  });

  it.each([1, 2])('rolls back every listener if bind %i fails', async (failAt) => {
    const busy = new NetServer();
    await new Promise<void>((resolve, reject) => {
      busy.once('error', reject);
      busy.listen(0, '127.0.0.1', resolve);
    });
    try {
      const calls = substituteTestBinds(failAt, portOf(busy));
      const close = vi.fn(async () => {});
      const deps = serveDeps({
        prepareNext: async () => ({ handler: vi.fn(), close }),
      });
      await expect(startServeProcess([], deps)).rejects.toMatchObject({ code: 'EADDRINUSE' });
      expect(calls).toHaveLength(failAt);
      expect(calls.every(({ server }) => !server.listening)).toBe(true);
      expect(close).toHaveBeenCalledOnce();
      expect(deps.log).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => busy.close(() => resolve()));
    }
  });

  it('rejects TLS misconfiguration before starting and never falls back to HTTP', async () => {
    const prepareNext = vi.fn();
    await expect(
      startServeProcess(
        ['--locked-loopback'],
        serveDeps({
          processEnv: { ...processEnv(), WATCHMAN_LAN_TLS_CERT: join(fixture, 'missing.crt') },
          prepareNext,
        }),
      ),
    ).rejects.toThrow('could not read WATCHMAN_LAN_TLS_CERT');
    await expect(
      startServeProcess(
        ['--locked-loopback'],
        serveDeps({
          processEnv: { ...processEnv(), WATCHMAN_LAN_HOST: '192.168.51.31' },
          prepareNext,
        }),
      ),
    ).rejects.toThrow('subject alternative name');
    expect(prepareNext).not.toHaveBeenCalled();
  });

  it('rejects an invalid PEM, wrong key and expired certificate', async () => {
    const cfg = { certPath, keyPath, port: 14778 };
    const file = join(fixture, 'malformed.pem');
    await writeFile(file, 'invalid', { mode: 0o600 });
    await expect(loadLanTls({ ...cfg, certPath: file }, lanHost)).rejects.toThrow(
      'PEM certificate',
    );
    const otherKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
    await writeFile(file, otherKey.export({ format: 'pem', type: 'pkcs8' }));
    await expect(loadLanTls({ ...cfg, keyPath: file }, lanHost)).rejects.toThrow('matching');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 48 * 60 * 60 * 1000);
    await expect(loadLanTls(cfg, lanHost)).rejects.toThrow('expired');
  });

  it('refuses to read broad-mode or non-regular private keys, and refuses encrypted keys', async () => {
    const cfg = { certPath, keyPath, port: 14778 };
    const broadKey = join(fixture, 'shared.key');
    await writeFile(broadKey, await readFile(keyPath), { mode: 0o644 });
    await chmod(broadKey, 0o644);
    await expect(loadLanTls({ ...cfg, keyPath: broadKey }, lanHost)).rejects.toThrow('mode 0600');
    await expect(loadLanTls({ ...cfg, keyPath: fixture }, lanHost)).rejects.toThrow('regular file');

    const encryptedKey = join(fixture, 'encrypted.key');
    const otherKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
    await writeFile(
      encryptedKey,
      otherKey.export({
        format: 'pem',
        type: 'pkcs8',
        cipher: 'aes-256-cbc',
        passphrase: 'fixture-use-only',
      }),
      { mode: 0o600 },
    );
    await expect(loadLanTls({ ...cfg, keyPath: encryptedKey }, lanHost)).rejects.toThrow(
      'unencrypted',
    );
  });

  it.skipIf(process.geteuid === undefined)('requires the service user to own the key', async () => {
    vi.spyOn(process, 'geteuid').mockReturnValue(process.geteuid!() + 1);
    await expect(loadLanTls({ certPath, keyPath, port: 14778 }, lanHost)).rejects.toThrow(
      'owned by the service user',
    );
  });

  it('requires complete TLS settings and keeps the default TLS port when only the paths are set', async () => {
    const envPath = join(fixture, 'fixture.env');
    await writeFile(
      envPath,
      [
        `WATCHMAN_LAN_HOST=${lanHost}`,
        `WATCHMAN_LAN_TLS_CERT="${certPath}"`,
        `WATCHMAN_LAN_TLS_KEY="${keyPath}"`,
      ].join('\n'),
      { mode: 0o600 },
    );
    await expect(loadLanConfig({ envPath, processEnv: {} })).resolves.toMatchObject({
      tls: { certPath, keyPath, port: 4778 },
    });
    for (const [override, error] of [
      [{ WATCHMAN_LAN_TLS_KEY: '' }, 'absolute'],
      [{ WATCHMAN_LAN_TLS_CERT: './local.crt' }, 'absolute'],
      [{ WATCHMAN_LAN_HOST: '0.0.0.0' }, 'private LAN IPv4'],
      [{ WATCHMAN_LAN_TLS_PORT: '4777' }, 'must differ'],
      [{ WATCHMAN_LAN_TLS_PORT: '' }, 'must be an integer'],
    ] as const) {
      await expect(loadLanConfig({ envPath, processEnv: override })).rejects.toThrow(error);
    }
    await expect(
      loadLanConfig({
        envPath: join(fixture, 'missing.env'),
        processEnv: { WATCHMAN_LAN_HOST: lanHost, WATCHMAN_LAN_TLS_PORT: '4778' },
      }),
    ).rejects.toThrow('absolute');
  });
});
