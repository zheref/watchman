import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { command, effortGitBinding, effortWorkDirectory, resetEffortTools } from './runtime';

interface Call {
  file: string;
  args: string[];
  options: { cwd?: string; env?: Record<string, string | undefined> };
  hosts?: string;
  configMode?: number;
}

// Every child start is captured instead of run, so the exact cwd, argv and env can be checked.
const calls = vi.hoisted((): Call[] => []);
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: (
    file: string,
    args: string[],
    options: Call['options'],
    callback: (error: Error | null, result: { stdout: string; stderr: string }) => void,
  ) => {
    const configDir = options.env?.GH_CONFIG_DIR;
    let hosts: string | undefined;
    let configMode: number | undefined;
    if (configDir) {
      try {
        configMode = lstatSync(configDir).mode & 0o777;
        hosts = readFileSync(join(configDir, 'hosts.yml'), 'utf8');
      } catch {
        // Collector config may be empty, or the extraction staging copy is inspected separately.
      }
    }
    calls.push({ file, args, options, hosts, configMode });
    if (args[0] === 'auth' && args[1] === 'token') {
      if (args.includes('--help')) {
        callback(null, {
          stdout:
            '      --no-refresh[=true|false]   Do not automatically refresh an expired token\n',
          stderr: '',
        });
        return;
      }
      if (!args.includes('--no-refresh')) {
        callback(Object.assign(new Error('refused token refresh'), { code: 1 }), {
          stdout: '',
          stderr: '',
        });
        return;
      }
      const staged = options.env?.GH_CONFIG_DIR
        ? readFileSync(join(options.env.GH_CONFIG_DIR, 'hosts.yml'), 'utf8')
        : '';
      if (!staged.includes('user: fixture')) {
        callback(Object.assign(new Error('staged login was incomplete'), { code: 1 }), {
          stdout: '',
          stderr: '',
        });
        return;
      }
      callback(null, { stdout: 'fixture-stored-token\n', stderr: '' });
      return;
    }
    callback(null, { stdout: '{"efforts":[]}', stderr: '' });
  },
}));

const dirs: string[] = [];
const scratch = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'watchman-exec-')));
  dirs.push(dir);
  return dir;
};
// A real native binary under a name that is not the tool's, as a supported override may be.
const native = (name: string) => {
  const path = join(scratch(), name);
  symlinkSync('/bin/echo', path);
  return path;
};
const pinned = (env: Call['options']['env'] = {}) =>
  Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [
    env[`GIT_CONFIG_KEY_${i}`],
    env[`GIT_CONFIG_VALUE_${i}`],
  ]);
const TRANSPORTS = ['file', 'git', 'ssh', 'http', 'https', 'ext', 'ftp', 'ftps'];
const QUERY = ['api', 'graphql', '--hostname', 'github.com', '-f', 'query={ viewer { login } }'];

beforeEach(() => {
  calls.splice(0);
  vi.stubEnv('WATCHMAN_GIT_BIN', native('git-custom'));
  vi.stubEnv('WATCHMAN_NEN_BIN', native('nen-custom'));
  vi.stubEnv('WATCHMAN_GH_BIN', native('gh-custom'));
  resetEffortTools();
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetEffortTools();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('collector child processes', () => {
  it('runs nen from the private trusted directory, never from the checkout it reads', async () => {
    const checkout = scratch();
    await command('nen', ['phase', 'list', '--repo', checkout, '--json'], checkout);
    const [call] = calls;
    const work = effortWorkDirectory()!;
    expect(work).toBeTruthy();
    expect(call?.options.cwd).toBe(work);
    expect(call?.options.cwd).not.toBe(checkout);
    // The checkout reaches nen only through the absolute --repo argument.
    expect(call?.args).toEqual(['phase', 'list', '--repo', checkout, '--json']);
    const info = lstatSync(work);
    expect(info.mode & 0o777).toBe(0o700);
    expect(info.uid).toBe(process.getuid?.() ?? info.uid);
    expect(readdirSync(work)).toEqual(['gh']);
    // nen's own git lookups still land on the verified binding first.
    expect(call?.options.env?.PATH?.split(':')[0]).toBe(effortGitBinding());
  });

  it('pins every transport off for direct git reads and for git nested under nen', async () => {
    const checkout = scratch();
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'watchmanprobe');
    await command('git', ['config', '--get', 'remote.origin.url'], checkout);
    await command('nen', ['phase', 'list', '--repo', checkout, '--json']);
    await command('gh', QUERY, checkout);
    const [git, nen, gh] = calls;
    // A direct git read still runs in its checkout, with every protocol refused on the argv…
    expect(git?.options.cwd).toBe(checkout);
    for (const transport of TRANSPORTS) {
      const at = git!.args.indexOf(`protocol.${transport}.allow=never`);
      expect(at).toBeGreaterThan(0);
      expect(git!.args[at - 1]).toBe('-c');
    }
    expect(git?.args).toContain('protocol.allow=never');
    expect(git?.args.slice(-3)).toEqual(['config', '--get', 'remote.origin.url']);
    // …and in the GIT_CONFIG_* environment every nested git inherits.
    for (const call of [git, nen, gh]) {
      const config = pinned(call?.options.env);
      for (const transport of TRANSPORTS)
        expect(config).toContainEqual([`protocol.${transport}.allow`, 'never']);
      // Empty whitelist: custom helpers stay denied even if the parent allowed one.
      expect(call?.options.env?.GIT_ALLOW_PROTOCOL).toBe('');
    }
    expect(nen?.options.env?.GIT_NO_LAZY_FETCH).toBe('1');
  });

  it('gives gh only an environment token and an empty private config directory', async () => {
    const stored = scratch();
    const token = ['placeholder', 'read', 'only'].join('-');
    vi.stubEnv('GH_CONFIG_DIR', stored);
    vi.stubEnv('GH_TOKEN', token);
    await command('gh', QUERY, scratch());
    const [call] = calls;
    const work = effortWorkDirectory()!;
    expect(call?.options.cwd).toBe(work);
    // The stored login's directory is never handed to gh, so it cannot be refreshed or saved.
    expect(call?.options.env?.GH_CONFIG_DIR?.startsWith(`${work}/gh-`)).toBe(true);
    expect(call?.options.env?.GH_CONFIG_DIR).not.toBe(join(work, 'gh'));
    expect(call?.options.env?.GH_CONFIG_DIR).not.toBe(stored);
    expect(call?.options.env?.GH_TOKEN).toBe(token);
    expect(call?.configMode).toBe(0o700);
    expect(call?.hosts).toBeUndefined();
    expect(existsSync(call!.options.env!.GH_CONFIG_DIR!)).toBe(false);
    expect(readdirSync(join(work, 'gh'))).toEqual([]);
  });

  it('reads the stored gh login without handing its directory to collector gh', async () => {
    const stored = scratch();
    const hosts = 'github.com:\n    oauth_token: fixture-stored-token\n    user: fixture\n';
    writeFileSync(join(stored, 'hosts.yml'), hosts);
    vi.stubEnv('GH_CONFIG_DIR', stored);
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    await command('gh', QUERY, scratch());
    const work = effortWorkDirectory()!;
    const extract = calls.find(
      (call) =>
        call.args[0] === 'auth' && call.args[1] === 'token' && call.args.includes('--no-refresh'),
    );
    const collect = calls.find((call) => call.args[0] === 'api');
    expect(extract?.args).toEqual(['auth', 'token', '--hostname', 'github.com', '--no-refresh']);
    expect(extract?.options.env?.GH_CONFIG_DIR).not.toBe(stored);
    expect(extract?.options.env?.GH_TOKEN).toBeUndefined();
    expect(collect?.options.env?.GH_CONFIG_DIR?.startsWith(`${work}/gh-`)).toBe(true);
    expect(collect?.options.env?.GH_CONFIG_DIR).not.toBe(join(work, 'gh'));
    expect(collect?.options.env?.GH_CONFIG_DIR).not.toBe(stored);
    expect(collect?.options.env?.GH_TOKEN).toBeUndefined();
    expect(JSON.stringify(collect?.options.env ?? {})).not.toContain('fixture-stored-token');
    expect(collect?.hosts).toBe('github.com:\n    oauth_token: "fixture-stored-token"\n');
    expect(collect?.configMode).toBe(0o700);
    expect(collect?.options.cwd).toBe(work);
    expect(readFileSync(join(stored, 'hosts.yml'), 'utf8')).toBe(hosts);
    expect(readdirSync(stored)).toEqual(['hosts.yml']);
    expect(readdirSync(work).filter((name) => name.startsWith('gh-login-'))).toEqual([]);
    expect(existsSync(collect!.options.env!.GH_CONFIG_DIR!)).toBe(false);
    expect(readdirSync(join(work, 'gh'))).toEqual([]);
  });

  it('still isolates gh when no environment token or stored login is available', async () => {
    const stored = scratch();
    vi.stubEnv('GH_CONFIG_DIR', stored);
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    await command('gh', QUERY, scratch());
    const [call] = calls;
    expect(calls).toHaveLength(1);
    expect(call?.args[0]).toBe('api');
    const work = effortWorkDirectory()!;
    expect(call?.options.env?.GH_CONFIG_DIR?.startsWith(`${work}/gh-`)).toBe(true);
    expect(call?.options.env?.GH_CONFIG_DIR).not.toBe(join(work, 'gh'));
    expect(call?.options.env?.GH_CONFIG_DIR).not.toBe(stored);
    expect(call?.options.cwd).toBe(work);
    expect(existsSync(call!.options.env!.GH_CONFIG_DIR!)).toBe(false);
  });
});
