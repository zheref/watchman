import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { validateCredential, type CredentialValidation } from './auth.ts';
import { isAllowedLanClient, isLoopbackHost } from './network.ts';

export const DEFAULT_LAN_HOST = '127.0.0.1';
export const DEFAULT_LAN_PORT = 4777;
export const DEFAULT_LAN_TLS_PORT = 4778;
export const DEFAULT_LAN_USER = 'watchman';
export const PLACEHOLDER_PASSWORD = 'CHANGE-ME-before-first-start';
export const DEFAULT_SNAPSHOT_DIR_SPEC = '$HOME/WatchmanData/snapshots';

export const ENV_FILE_OVERRIDE_VAR = 'WATCHMAN_LAN_ENV_FILE';

export function defaultEnvPath(homeDir: string = homedir()): string {
  return join(homeDir, '.config', 'watchman', 'lan.env');
}

export interface ParsedEnvResult {
  values: Record<string, string>;
  errors: string[];
}

const VALID_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Pure KEY=VALUE parser for lan.env. Never invokes a shell, never runs command substitution,
 * and never expands `$` inside values (so passwords containing `$` are preserved verbatim).
 */
export function parseEnvText(text: string): ParsedEnvResult {
  const values: Record<string, string> = {};
  const errors: string[] = [];
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;

    const eq = raw.indexOf('=');
    if (eq < 0) {
      errors.push(`line ${i + 1}: expected KEY=VALUE`);
      continue;
    }
    const key = raw.slice(0, eq).trim();
    if (!VALID_KEY_RE.test(key)) {
      errors.push(`line ${i + 1}: invalid variable name`);
      continue;
    }
    let val = raw.slice(eq + 1);
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    values[key] = val;
  }

  return { values, errors };
}

/** Validates and parses a TCP port string. Defaults to {@link DEFAULT_LAN_PORT} when empty. */
export function parsePort(raw: string | undefined): number {
  return parseConfiguredPort(raw?.trim() || undefined, 'WATCHMAN_LAN_PORT', DEFAULT_LAN_PORT);
}

function parseConfiguredPort(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new RangeError(`${name} must be an integer between 1 and 65535`);
  }
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new RangeError(`${name} must be between 1 and 65535`);
  }
  if ([3000, 3048, 8081, 8082].includes(num)) throw new RangeError('Reserved LAN port');
  return num;
}

/** Expands a leading `$HOME/` or `~/` for directory path configuration only (never for secrets). */
export function expandHomePrefix(
  pathSpec: string | undefined,
  homeDir: string,
): string | undefined {
  if (pathSpec === undefined) return undefined;
  const trimmed = pathSpec.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed === '$HOME' || trimmed === '~') return homeDir;
  if (trimmed.startsWith('$HOME/')) return join(homeDir, trimmed.slice('$HOME/'.length));
  if (trimmed.startsWith('~/')) return join(homeDir, trimmed.slice('~/'.length));
  return trimmed;
}

/** Renders the default owner-only lan.env file with a non-working placeholder password. */
export function renderDefaultEnvFile(): string {
  return [
    '# Watchman LAN service configuration (owner-only, mode 600).',
    '# Replace WATCHMAN_LAN_PASSWORD with a password of at least 12 characters,',
    '# then run: npm run lan:start',
    `WATCHMAN_LAN_USER=${DEFAULT_LAN_USER}`,
    `WATCHMAN_LAN_PASSWORD=${PLACEHOLDER_PASSWORD}`,
    `WATCHMAN_LAN_HOST=${DEFAULT_LAN_HOST}`,
    `WATCHMAN_LAN_PORT=${DEFAULT_LAN_PORT}`,
    '# For HTTPS, set both TLS file paths and a private IPv4 WATCHMAN_LAN_HOST.',
    '# Without TLS, Watchman serves http://127.0.0.1 only and never binds the LAN address.',
    '# WATCHMAN_LAN_TLS_CERT=/absolute/path/to/server.crt',
    '# WATCHMAN_LAN_TLS_KEY=/absolute/path/to/server.key',
    `# WATCHMAN_LAN_TLS_PORT=${DEFAULT_LAN_TLS_PORT}`,
    `WATCHMAN_SNAPSHOT_DIR=${DEFAULT_SNAPSHOT_DIR_SPEC}`,
    '',
  ].join('\n');
}

/**
 * Creates the parent directory (mode 700) and lan.env file (mode 600) with a placeholder password
 * if and only if the file does not already exist. Never overwrites an existing file.
 */
export async function ensureEnvFile(envPath: string): Promise<{ created: boolean; path: string }> {
  const dir = dirname(envPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  try {
    await writeFile(envPath, renderDefaultEnvFile(), {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    await chmod(envPath, 0o600);
    return { created: true, path: envPath };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'EEXIST') return { created: false, path: envPath };
    throw error;
  }
}

const EFFORT_ENV_KEYS = [
  'WATCHMAN_EFFORT_CODE_ROOT',
  'WATCHMAN_EFFORT_GITHUB_OWNERS',
  'WATCHMAN_EFFORT_OVERRIDES',
  'WATCHMAN_OPENAI_MODEL',
] as const;

export interface LanTlsConfig {
  certPath: string;
  keyPath: string;
  port: number;
}

function parseTlsConfig(
  host: string,
  httpPort: number,
  certPath: string | undefined,
  keyPath: string | undefined,
  tlsPort: string | undefined,
): LanTlsConfig | undefined {
  if (certPath === undefined && keyPath === undefined && tlsPort === undefined) return undefined;

  if (!certPath || !isAbsolute(certPath) || !keyPath || !isAbsolute(keyPath)) {
    throw new Error(
      'LAN HTTPS requires absolute WATCHMAN_LAN_TLS_CERT and WATCHMAN_LAN_TLS_KEY paths.',
    );
  }
  if (!isIPv4(host) || isLoopbackHost(host) || !isAllowedLanClient(host)) {
    throw new Error(
      'LAN HTTPS requires WATCHMAN_LAN_HOST to be a non-loopback private LAN IPv4 address.',
    );
  }
  const port = parseConfiguredPort(tlsPort, 'WATCHMAN_LAN_TLS_PORT', DEFAULT_LAN_TLS_PORT);
  if (port === httpPort)
    throw new Error('WATCHMAN_LAN_TLS_PORT must differ from WATCHMAN_LAN_PORT.');
  return { certPath, keyPath, port };
}

export interface LanConfig {
  envPath: string;
  envFileExists: boolean;
  envFileModeWarning?: string;
  parseErrors: string[];
  host: string;
  port: number;
  tls?: LanTlsConfig;
  user: string;
  password: string | undefined;
  snapshotDir: string | undefined;
  credentialStatus: CredentialValidation;
  effortEnvironment: Partial<Record<(typeof EFFORT_ENV_KEYS)[number], string>>;
}

export interface LoadLanConfigOptions {
  envPath?: string;
  homeDir?: string;
  processEnv?: Readonly<Record<string, string | undefined>>;
}

/**
 * Loads LAN configuration from lan.env (without sourcing it) overlaid by explicit process env
 * values, validates port and credentials, and checks owner-only file permissions.
 */
export async function loadLanConfig(options: LoadLanConfigOptions = {}): Promise<LanConfig> {
  const procEnv = options.processEnv ?? process.env;
  const home = options.homeDir ?? procEnv.HOME ?? homedir();
  const envPath = options.envPath ?? procEnv[ENV_FILE_OVERRIDE_VAR]?.trim() ?? defaultEnvPath(home);

  let fileValues: Record<string, string> = {};
  let parseErrors: string[] = [];
  let envFileExists = false;
  let envFileModeWarning: string | undefined;

  try {
    const info = await stat(envPath);
    envFileExists = true;
    const mode = info.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      envFileModeWarning = `env file permissions are 0${mode.toString(8)}; expected 0600 (run chmod 600 ${envPath})`;
    }
    const text = await readFile(envPath, 'utf8');
    const parsed = parseEnvText(text);
    fileValues = parsed.values;
    parseErrors = parsed.errors;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code !== 'ENOENT') {
      parseErrors.push(`could not read env file (${typeof code === 'string' ? code : 'error'})`);
    }
  }

  const pick = (key: string): string | undefined => {
    const fromEnv = procEnv[key];
    if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
    return fileValues[key];
  };

  const host = pick('WATCHMAN_LAN_HOST')?.trim() || DEFAULT_LAN_HOST;
  const port = parsePort(pick('WATCHMAN_LAN_PORT'));
  const tls = parseTlsConfig(
    host,
    port,
    procEnv.WATCHMAN_LAN_TLS_CERT ?? fileValues.WATCHMAN_LAN_TLS_CERT,
    procEnv.WATCHMAN_LAN_TLS_KEY ?? fileValues.WATCHMAN_LAN_TLS_KEY,
    procEnv.WATCHMAN_LAN_TLS_PORT ?? fileValues.WATCHMAN_LAN_TLS_PORT,
  );
  const user = pick('WATCHMAN_LAN_USER')?.trim() || DEFAULT_LAN_USER;
  const password = pick('WATCHMAN_LAN_PASSWORD');
  const snapshotDir = expandHomePrefix(pick('WATCHMAN_SNAPSHOT_DIR'), home);
  const credentialStatus = validateCredential(user, password);
  const effortEnvironment: LanConfig['effortEnvironment'] = {};
  for (const key of EFFORT_ENV_KEYS) {
    const value =
      key === 'WATCHMAN_EFFORT_CODE_ROOT' || key === 'WATCHMAN_EFFORT_OVERRIDES'
        ? expandHomePrefix(pick(key), home)
        : pick(key);
    if (value !== undefined) effortEnvironment[key] = value;
  }

  return {
    envPath,
    envFileExists,
    envFileModeWarning,
    parseErrors,
    host,
    port,
    tls,
    user,
    password,
    snapshotDir,
    credentialStatus,
    effortEnvironment,
  };
}
