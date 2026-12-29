import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { RequestListener } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as lanEnv from './env.ts';
import { runLanHttpsCheck, verifyHttpsChallenge } from './verify-https.ts';

const loopback = '127.0.0.1';
let fixture: string;
let caPath: string;
let cert: Buffer;
let key: Buffer;
let otherCert: Buffer;
let otherKey: Buffer;

beforeAll(async () => {
  fixture = await mkdtemp(join(tmpdir(), 'watchman-verify-tls-'));
  const config = join(fixture, 'openssl.cnf');
  const certPath = join(fixture, 'cert.pem');
  const keyPath = join(fixture, 'key.pem');
  async function generate(ip: string): Promise<[Buffer, Buffer]> {
    await writeFile(
      config,
      `[req]\nprompt=no\ndistinguished_name=subject\nx509_extensions=extensions\n[subject]\nO=Watchman test\n[extensions]\nsubjectAltName=IP:${ip}\n`,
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
        config,
        '-keyout',
        keyPath,
        '-out',
        certPath,
      ],
      { stdio: 'pipe' },
    );
    return Promise.all([readFile(certPath), readFile(keyPath)]);
  }
  [cert, key] = await generate(loopback);
  [otherCert, otherKey] = await generate('127.0.0.2');
  caPath = join(fixture, 'ca.pem');
  await writeFile(caPath, cert);
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  if (fixture) await rm(fixture, { recursive: true, force: true });
});

async function withServer(
  listener: RequestListener,
  run: (port: number) => Promise<void>,
  pem = { cert, key },
): Promise<void> {
  const server = createServer(pem, listener);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, resolve);
  });
  try {
    await run((server.address() as AddressInfo).port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function testLanConfig(port: number = 4778) {
  return lanEnv.loadLanConfig({
    homeDir: fixture,
    processEnv: {
      WATCHMAN_LAN_HOST: '10.0.0.1',
      WATCHMAN_LAN_TLS_PORT: String(port),
      WATCHMAN_LAN_TLS_CERT: join(fixture, 'cert.pem'),
      WATCHMAN_LAN_TLS_KEY: join(fixture, 'key.pem'),
    },
  });
}

describe('strict LAN HTTPS verification', () => {
  it('accepts a trusted IP certificate and unauthenticated Basic challenge at the root', async () => {
    const request = vi.fn();
    await withServer(
      (req, res) => {
        request(req.method, req.url, req.headers);
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Watchman"' }).end();
      },
      async (port) => {
        const config = await testLanConfig(port);
        vi.spyOn(lanEnv, 'loadLanConfig').mockResolvedValue({ ...config, host: loopback });
        await expect(runLanHttpsCheck(['--ca', caPath])).resolves.toBe(
          `Verified https://${loopback}:${port}/ (HTTP 401 Basic).`,
        );
      },
    );
    expect(request).toHaveBeenCalledExactlyOnceWith('GET', '/', {
      host: expect.stringContaining(loopback),
      connection: 'close',
    });
  });

  it('requires an explicit CA path', async () => {
    await expect(runLanHttpsCheck([])).rejects.toThrow('usage:');
    const config = await testLanConfig();
    vi.spyOn(lanEnv, 'loadLanConfig').mockResolvedValue(config);
    await expect(runLanHttpsCheck(['--ca', join(fixture, 'missing.pem')])).rejects.toThrow(
      'could not read the --ca PEM (ENOENT)',
    );
  });

  it('refuses malformed or disabled LAN HTTPS configuration', async () => {
    const config = await testLanConfig();
    const load = vi.spyOn(lanEnv, 'loadLanConfig');
    load.mockResolvedValueOnce({ ...config, parseErrors: ['invalid variable name'] });
    await expect(runLanHttpsCheck(['--ca', caPath])).rejects.toThrow(
      'configuration contains errors',
    );
    load.mockResolvedValueOnce({ ...config, tls: undefined });
    await expect(runLanHttpsCheck(['--ca', caPath])).rejects.toThrow('LAN HTTPS is disabled');
  });

  it('rejects an untrusted certificate before sending HTTP', async () => {
    const request = vi.fn();
    await withServer(request, (port) =>
      expect(verifyHttpsChallenge(loopback, port, otherCert)).rejects.toMatchObject({
        code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
      }),
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects a trusted certificate with the wrong IP subject alternative name', async () => {
    const request = vi.fn();
    await withServer(
      request,
      (port) =>
        expect(verifyHttpsChallenge(loopback, port, otherCert)).rejects.toMatchObject({
          code: 'ERR_TLS_CERT_ALTNAME_INVALID',
        }),
      { cert: otherCert, key: otherKey },
    );
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [200, { 'WWW-Authenticate': 'Basic realm="Watchman"' }],
    [302, { Location: '/other' }],
    [401, { 'WWW-Authenticate': 'Bearer' }],
    [429, { 'Retry-After': '60' }],
  ] as const)('rejects unexpected HTTP %i without retrying', async (status, headers) => {
    const request = vi.fn();
    await withServer(
      (req, res) => {
        request(req.url);
        res.writeHead(status, headers).end();
      },
      (port) =>
        expect(verifyHttpsChallenge(loopback, port, cert)).rejects.toThrow(`got HTTP ${status}`),
    );
    expect(request).toHaveBeenCalledExactlyOnceWith('/');
  });

  it('times out when the server stalls before sending headers', async () => {
    await withServer(
      () => {},
      (port) =>
        expect(verifyHttpsChallenge(loopback, port, cert, 100)).rejects.toMatchObject({
          code: 'ABORT_ERR',
        }),
    );
  });
});
