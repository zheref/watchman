import { createPrivateKey, X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { createSecureContext } from 'node:tls';
import type { LanTlsConfig } from './env.ts';

export interface LanTlsOptions {
  cert: Buffer;
  key: Buffer;
  port: number;
}

function pemReadError(variable: string, error: unknown): Error {
  const code = (error as NodeJS.ErrnoException).code;
  return new Error(`LAN HTTPS could not read ${variable} (${code ?? 'read error'}).`);
}

async function readPrivateKey(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(
    (error: unknown) => {
      throw pemReadError('WATCHMAN_LAN_TLS_KEY', error);
    },
  );
  try {
    const info = await file.stat();
    const uid = process.geteuid?.();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || (uid !== undefined && info.uid !== uid)) {
      throw new Error(
        'LAN HTTPS requires WATCHMAN_LAN_TLS_KEY to be a regular file owned by the service user with mode 0600 or stricter.',
      );
    }
    return await file.readFile();
  } finally {
    await file.close();
  }
}

export async function loadLanTls(config: LanTlsConfig, host: string): Promise<LanTlsOptions> {
  const [cert, key] = await Promise.all([
    readFile(config.certPath).catch((error: unknown) => {
      throw pemReadError('WATCHMAN_LAN_TLS_CERT', error);
    }),
    readPrivateKey(config.keyPath),
  ]);
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(cert);
  } catch {
    throw new Error('LAN HTTPS requires a PEM certificate in WATCHMAN_LAN_TLS_CERT.');
  }
  if (!leaf.checkIP(host)) {
    throw new Error(
      `LAN HTTPS certificate must include the IP address ${host} as a subject alternative name.`,
    );
  }
  const now = Date.now();
  if (now < leaf.validFromDate.getTime() || now > leaf.validToDate.getTime()) {
    throw new Error('LAN HTTPS certificate is expired or is not yet valid.');
  }
  try {
    if (leaf.checkPrivateKey(createPrivateKey(key))) {
      createSecureContext({ cert, key });
      return { cert, key, port: config.port };
    }
  } catch {
    // OpenSSL diagnostics can be opaque. Name the setting the installer can fix.
  }
  throw new Error(
    'LAN HTTPS requires a matching, unencrypted PEM private key and valid certificate chain.',
  );
}
