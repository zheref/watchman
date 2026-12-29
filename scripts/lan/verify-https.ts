import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLanConfig } from './env.ts';

export function verifyHttpsChallenge(
  host: string,
  port: number,
  ca: Buffer,
  timeoutMs = 5000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: host,
        port,
        path: '/',
        method: 'GET',
        agent: false,
        ca,
        rejectUnauthorized: true,
        signal: AbortSignal.timeout(timeoutMs),
      },
      (response) => {
        const basic = response.headersDistinct['www-authenticate']?.some((challenge) =>
          /^Basic(?:\s|$)/i.test(challenge),
        );
        response.destroy();

        if (response.statusCode === 401 && basic) {
          resolve();
          return;
        }
        reject(
          new Error(`expected HTTP 401 with a Basic challenge, got HTTP ${response.statusCode}`),
        );
      },
    );
    req.once('error', reject);
    req.end();
  });
}

export async function runLanHttpsCheck(args: string[]): Promise<string> {
  const [flag, caPath] = args;
  if (args.length !== 2 || flag !== '--ca' || !caPath?.trim()) {
    throw new Error('usage: npm run lan:verify-https -- --ca <issuing-ca.pem>');
  }

  const config = await loadLanConfig();
  if (config.parseErrors.length > 0) {
    throw new Error('LAN configuration contains errors. Check lan.env.');
  }
  if (!config.tls) {
    throw new Error('LAN HTTPS is disabled. Set the LAN host, certificate and key in lan.env.');
  }
  const ca = await readFile(caPath).catch((error: NodeJS.ErrnoException) => {
    throw new Error(`could not read the --ca PEM (${error.code ?? 'read error'})`, {
      cause: error,
    });
  });
  await verifyHttpsChallenge(config.host, config.tls.port, ca);
  return `Verified https://${config.host}:${config.tls.port}/ (HTTP 401 Basic).`;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runLanHttpsCheck(process.argv.slice(2)).then(
    (message) => process.stdout.write(`${message}\n`),
    (error: NodeJS.ErrnoException) => {
      const message =
        error.code === 'ABORT_ERR' ? 'timed out waiting for the HTTPS response' : error.message;
      process.stderr.write(`lan:verify-https: ${message}\n`);
      process.exitCode = 1;
    },
  );
}
