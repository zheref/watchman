import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LAN_HOST,
  DEFAULT_LAN_PORT,
  DEFAULT_LAN_USER,
  PLACEHOLDER_PASSWORD,
  ensureEnvFile,
  loadLanConfig,
  parseEnvText,
  parsePort,
  renderDefaultEnvFile,
} from './env.ts';

let tempRoot: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'watchman-lan-env-'));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe('parseEnvText', () => {
  it('parses KEY=VALUE lines safely without shell expansion of secrets', () => {
    const parsed = parseEnvText(
      [
        '# comment',
        '',
        'WATCHMAN_LAN_USER=watchman',
        'WATCHMAN_LAN_PASSWORD=literal-$HOME-$(whoami)-`id`-9999',
        'WATCHMAN_LAN_PORT="4777"',
        "WATCHMAN_SNAPSHOT_DIR='$HOME/WatchmanData/snapshots'",
      ].join('\n'),
    );
    expect(parsed.values).toEqual({
      WATCHMAN_LAN_USER: 'watchman',
      WATCHMAN_LAN_PASSWORD: 'literal-$HOME-$(whoami)-`id`-9999',
      WATCHMAN_LAN_PORT: '4777',
      WATCHMAN_SNAPSHOT_DIR: '$HOME/WatchmanData/snapshots',
    });
    expect(parsed.errors).toEqual([]);
  });

  it('reports malformed lines without throwing or executing anything', () => {
    const parsed = parseEnvText('not valid\n123BAD=foo\nexport WATCHMAN_LAN_PORT=4777\n');
    expect(parsed.errors.length).toBe(3);
  });
});

describe('parsePort', () => {
  it('defaults to 4777 and rejects out-of-range or non-integer values', () => {
    expect(parsePort(undefined)).toBe(DEFAULT_LAN_PORT);
    expect(parsePort('')).toBe(DEFAULT_LAN_PORT);
    for (const port of ['3000', '3048', '8081', '8082']) expect(() => parsePort(port)).toThrow();
    expect(DEFAULT_LAN_HOST).toBe('127.0.0.1');
    expect(parsePort('4777')).toBe(4777);
    expect(() => parsePort('0')).toThrow();
    expect(() => parsePort('70000')).toThrow();
    expect(() => parsePort('4777.5')).toThrow();
    expect(() => parsePort('abc')).toThrow();
  });
});

describe('ensureEnvFile & loadLanConfig', () => {
  it('creates dir mode 700 and env file mode 600 with placeholder, never overwriting existing', async () => {
    const envDir = join(tempRoot, '.config', 'watchman');
    const envPath = join(envDir, 'lan.env');

    const first = await ensureEnvFile(envPath);
    expect(first).toEqual({ created: true, path: envPath });

    const dirStat = await stat(envDir);
    const fileStat = await stat(envPath);
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);

    const content = await readFile(envPath, 'utf8');
    expect(content).toBe(renderDefaultEnvFile());
    expect(content).toContain(`WATCHMAN_LAN_PASSWORD=${PLACEHOLDER_PASSWORD}`);
    expect(content).toContain(`WATCHMAN_LAN_USER=${DEFAULT_LAN_USER}`);
    expect(content).toContain(`WATCHMAN_LAN_PORT=${DEFAULT_LAN_PORT}`);
    expect(content).toContain('WATCHMAN_SNAPSHOT_DIR=$HOME/WatchmanData/snapshots');

    // Modify file, re-run ensureEnvFile -> must NOT overwrite
    await writeFile(envPath, 'WATCHMAN_LAN_PASSWORD=custom-synthetic-value-1234\n', {
      mode: 0o600,
    });
    const second = await ensureEnvFile(envPath);
    expect(second).toEqual({ created: false, path: envPath });
    expect(await readFile(envPath, 'utf8')).toContain('custom-synthetic-value-1234');
  });

  it('loads env file, expands $HOME and ~ only for WATCHMAN_SNAPSHOT_DIR, and flags loose permissions', async () => {
    const envPath = join(tempRoot, 'lan.env');
    await writeFile(
      envPath,
      [
        'WATCHMAN_LAN_USER=sergio-test',
        'WATCHMAN_LAN_PASSWORD=$HOME-literal-pass-9876',
        'WATCHMAN_LAN_PORT=4799',
        'WATCHMAN_SNAPSHOT_DIR=$HOME/WatchmanData/snapshots',
      ].join('\n'),
    );
    await chmod(envPath, 0o644);

    const cfg = await loadLanConfig({ envPath, homeDir: '/Users/example', processEnv: {} });
    expect(cfg.envFileExists).toBe(true);
    expect(cfg.envFileModeWarning).toMatch(/0600/);
    expect(cfg.host).toBe(DEFAULT_LAN_HOST);
    expect(cfg.port).toBe(4799);
    expect(cfg.user).toBe('sergio-test');
    expect(cfg.password).toBe('$HOME-literal-pass-9876');
    expect(cfg.snapshotDir).toBe('/Users/example/WatchmanData/snapshots');
    expect(cfg.credentialStatus).toEqual({ ok: true, state: 'set' });
  });
});
