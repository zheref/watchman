import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PLACEHOLDER_PASSWORD } from './env.ts';
import {
  DEFAULT_LABEL,
  parseLaunchctlPrint,
  renderPlistTemplate,
  runLanCli,
  type CommandCall,
  type CommandResult,
  type LanCliDeps,
} from './launchd.ts';

let tempRoot: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'watchman-lan-cli-'));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

function createFakeDeps(options: {
  homeDir: string;
  repoRoot: string;
  platform?: NodeJS.Platform;
  launchctlResponses?: (args: readonly string[]) => CommandResult;
  gitResponses?: (args: readonly string[]) => CommandResult;
  npmResponses?: (
    args: readonly string[],
    env?: Readonly<Record<string, string | undefined>>,
  ) => CommandResult;
  scutilHost?: string;
}): {
  deps: LanCliDeps;
  calls: CommandCall[];
  stdout: string[];
  stderr: string[];
} {
  const calls: CommandCall[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];

  const deps: LanCliDeps = {
    platform: options.platform ?? 'darwin',
    uid: 501,
    homeDir: options.homeDir,
    repoRoot: options.repoRoot,
    nodePath: '/opt/homebrew/bin/node',
    env: {},
    out: (line) => stdout.push(line),
    err: (line) => stderr.push(line),
    runCommand: async (exe, args, opts) => {
      calls.push({ exe, args: [...args], cwd: opts?.cwd, envKeys: Object.keys(opts?.env ?? {}) });
      if (exe === 'launchctl') {
        return (
          options.launchctlResponses?.(args) ?? {
            code: 0,
            stdout: '',
            stderr: '',
          }
        );
      }
      if (exe === 'git') {
        return options.gitResponses?.(args) ?? { code: 0, stdout: '', stderr: '' };
      }
      if (exe === 'npm') {
        return options.npmResponses?.(args, opts?.env) ?? { code: 0, stdout: '', stderr: '' };
      }
      if (exe === 'scutil') {
        return { code: 0, stdout: `${options.scutilHost ?? 'TestStudio'}\n`, stderr: '' };
      }
      return { code: 1, stdout: '', stderr: `unexpected command ${exe}` };
    },
  };
  return { deps, calls, stdout, stderr };
}

async function seedRepoFixtures(repoRoot: string, built = true): Promise<void> {
  await mkdir(join(repoRoot, 'apps', 'web', 'launchd'), { recursive: true });
  await mkdir(join(repoRoot, 'apps', 'web', '.next'), { recursive: true });
  await writeFile(join(repoRoot, 'package-lock.json'), '{"lockfileVersion":3}\n');
  if (built)
    await writeFile(
      join(repoRoot, 'apps', 'web', '.next', 'prerender-manifest.json'),
      JSON.stringify({ routes: {}, preview: { previewModeId: 'tok' } }),
    );
  await writeFile(
    join(repoRoot, 'apps', 'web', 'launchd', 'dev.zheref.watchman.lan.plist.template'),
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<plist version="1.0"><dict>',
      '  <key>Label</key><string>__LABEL__</string>',
      '  <key>ProgramArguments</key><array><string>__NODE__</string><string>__REPO_ROOT__/scripts/lan/serve.ts</string><string>--locked-loopback</string></array>',
      '  <key>WorkingDirectory</key><string>__REPO_ROOT__</string>',
      '  <key>EnvironmentVariables</key><dict><key>HOME</key><string>__HOME__</string><key>WATCHMAN_LAN_ENV_FILE</key><string>__ENV_FILE__</string></dict>',
      '  <key>RunAtLoad</key><true/>',
      '  <key>KeepAlive</key><true/>',
      '  <key>ThrottleInterval</key><integer>10</integer>',
      '  <key>StandardOutPath</key><string>__LOG_DIR__/lan.stdout.log</string>',
      '  <key>StandardErrorPath</key><string>__LOG_DIR__/lan.stderr.log</string>',
      '</dict></plist>',
      '',
    ].join('\n'),
  );
}

describe('renderPlistTemplate & parseLaunchctlPrint', () => {
  it('replaces every placeholder with XML-escaped values and embeds no secrets', () => {
    const rendered = renderPlistTemplate(
      '<dict><string>__LABEL__</string><string>__REPO_ROOT__</string><string>__NODE__</string><string>__HOME__</string><string>__LOG_DIR__</string><string>__ENV_FILE__</string></dict>',
      {
        label: DEFAULT_LABEL,
        repoRoot: '/Users/test/a&b',
        nodePath: '/opt/node',
        homeDir: '/Users/test',
        logDir: '/Users/test/Library/Logs/watchman',
        envFile: '/Users/test/.config/watchman/lan.env',
      },
    );
    expect(rendered).toContain('/Users/test/a&amp;b');
    expect(rendered).not.toContain('__LABEL__');
    expect(rendered).not.toContain('__REPO_ROOT__');
    expect(rendered).not.toContain('WATCHMAN_LAN_PASSWORD');
  });

  it('parses running PID, state, RunAtLoad and KeepAlive from launchctl print output', () => {
    const sample = `
gui/501/dev.zheref.watchman.lan = {
  state = running
  pid = 4219
  run interval = 0
  properties = keepalive | runatload | inferred program
  last exit code = 0
}
`;
    expect(parseLaunchctlPrint(sample)).toEqual({
      loaded: true,
      state: 'running',
      pid: 4219,
      runAtLoad: true,
      keepAlive: true,
      lastExitCode: 0,
    });
  });
});

describe('lan:* CLI commands (injected launchctl, zero network)', () => {
  it('lan:install creates placeholder env file once, renders plist, bootstraps agent, and never prints secrets', async () => {
    const homeDir = join(tempRoot, 'home');
    const repoRoot = join(tempRoot, 'repo');
    await mkdir(homeDir, { recursive: true });
    await seedRepoFixtures(repoRoot);

    const { deps, calls, stdout } = createFakeDeps({
      homeDir,
      repoRoot,
      launchctlResponses: (args) => {
        if (args[0] === 'bootout') return { code: 3, stdout: '', stderr: 'No such process' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });

    const code = await runLanCli(['install'], deps);
    expect(code).toBe(0);

    const envFile = join(homeDir, '.config', 'watchman', 'lan.env');
    const plistFile = join(homeDir, 'Library', 'LaunchAgents', `${DEFAULT_LABEL}.plist`);
    expect(await readFile(envFile, 'utf8')).toContain(PLACEHOLDER_PASSWORD);
    const plistText = await readFile(plistFile, 'utf8');
    expect(plistText).toContain(repoRoot);
    expect(plistText).not.toContain(PLACEHOLDER_PASSWORD);
    expect(plistText).not.toContain('WATCHMAN_LAN_PASSWORD');

    expect(calls.some((c) => c.exe === 'launchctl' && c.args[0] === 'bootstrap')).toBe(true);
    expect(stdout.join('\n')).toContain('placeholder');
    expect(stdout.join('\n')).not.toContain(PLACEHOLDER_PASSWORD);
  });

  it('lan:start refuses on placeholder password and succeeds once a valid password is configured', async () => {
    const homeDir = join(tempRoot, 'home');
    const repoRoot = join(tempRoot, 'repo');
    await mkdir(homeDir, { recursive: true });
    await seedRepoFixtures(repoRoot);

    const { deps, calls, stdout, stderr } = createFakeDeps({
      homeDir,
      repoRoot,
      launchctlResponses: (args) => {
        if (args[0] === 'print')
          return { code: 0, stdout: 'state = running\npid = 1234\n', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });

    await runLanCli(['install'], deps);
    calls.length = 0;

    // Placeholder password -> refuses to start on LAN
    const refusedCode = await runLanCli(['start'], deps);
    expect(refusedCode).toBe(1);
    expect(stderr.join('\n')).toContain('WATCHMAN_LAN_PASSWORD');
    expect(stderr.join('\n')).not.toContain(PLACEHOLDER_PASSWORD);
    expect(calls.some((c) => c.exe === 'launchctl' && c.args[0] === 'kickstart')).toBe(false);

    // Replace with valid synthetic password -> start succeeds via kickstart
    const validPass = 'synthetic-valid-pass-987654';
    await writeFile(
      join(homeDir, '.config', 'watchman', 'lan.env'),
      `WATCHMAN_LAN_USER=watchman\nWATCHMAN_LAN_PASSWORD=${validPass}\nWATCHMAN_LAN_PORT=4777\nWATCHMAN_SNAPSHOT_DIR=$HOME/WatchmanData/snapshots\n`,
      { mode: 0o600 },
    );

    const okCode = await runLanCli(['start'], deps);
    expect(okCode).toBe(0);
    expect(calls.some((c) => c.exe === 'launchctl' && c.args[0] === 'kickstart')).toBe(true);
    expect(stdout.join('\n')).not.toContain(validPass);
  });

  it('lan:status reports running/locked state accurately without printing secrets', async () => {
    const homeDir = join(tempRoot, 'home');
    const repoRoot = join(tempRoot, 'repo');
    await mkdir(homeDir, { recursive: true });
    await seedRepoFixtures(repoRoot);

    const { deps, stdout } = createFakeDeps({
      homeDir,
      repoRoot,
      launchctlResponses: (args) => {
        if (args[0] === 'print') {
          return {
            code: 0,
            stdout: 'state = running\npid = 8821\nproperties = keepalive | run at load\n',
            stderr: '',
          };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });

    await runLanCli(['install'], deps);
    stdout.length = 0;
    const code = await runLanCli(['status'], deps);
    expect(code).toBe(0);
    const out = stdout.join('\n');
    expect(out).toContain('running (PID 8821)');
    expect(out).toContain('placeholder');
    expect(out).toContain('4777');
    expect(out).not.toContain(PLACEHOLDER_PASSWORD);
  });

  it('lan:stop and lan:uninstall are idempotent and preserve env file and snapshots', async () => {
    const homeDir = join(tempRoot, 'home');
    const repoRoot = join(tempRoot, 'repo');
    await mkdir(homeDir, { recursive: true });
    await seedRepoFixtures(repoRoot);

    let loaded = true;
    const { deps } = createFakeDeps({
      homeDir,
      repoRoot,
      launchctlResponses: (args) => {
        if (args[0] === 'bootout') {
          if (!loaded) return { code: 3, stdout: '', stderr: 'Could not find service' };
          loaded = false;
          return { code: 0, stdout: '', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });

    await runLanCli(['install'], deps);
    expect(await runLanCli(['stop'], deps)).toBe(0);
    expect(await runLanCli(['stop'], deps)).toBe(0);
    expect(await runLanCli(['uninstall'], deps)).toBe(0);
    expect(await runLanCli(['uninstall'], deps)).toBe(0);

    // Env file preserved
    expect(await readFile(join(homeDir, '.config', 'watchman', 'lan.env'), 'utf8')).toContain(
      'WATCHMAN_LAN_PORT=4777',
    );
  });

  it.each([0, 1])(
    'isolates a fresh install build from inherited snapshot data (exit %i)',
    async (code) => {
      const homeDir = join(tempRoot, 'home');
      const repoRoot = join(tempRoot, 'repo');
      await seedRepoFixtures(repoRoot, false);
      const builds: unknown[] = [];
      const { deps, calls } = createFakeDeps({
        homeDir,
        repoRoot,
        npmResponses: (_, env) => {
          builds.push(env);
          return { code, stdout: '', stderr: '' };
        },
      });
      deps.env = { WATCHMAN_SNAPSHOT_DIR: join(homeDir, 'private-source') };
      expect(await runLanCli(['install'], deps)).toBe(code);
      expect(builds).toStrictEqual([
        { WATCHMAN_SNAPSHOT_DIR: undefined, NEXT_TELEMETRY_DISABLED: '1' },
      ]);
      expect(calls.some((c) => c.exe === 'launchctl' && c.args[0] === 'bootstrap')).toBe(
        code === 0,
      );
    },
  );

  it('lan:update refuses dirty tree; when clean, pulls ff-only, runs npm ci only if lockfile changed, rebuilds without the snapshot path, and restarts', async () => {
    const homeDir = join(tempRoot, 'home');
    const repoRoot = join(tempRoot, 'repo');
    await mkdir(homeDir, { recursive: true });
    await seedRepoFixtures(repoRoot);

    let dirty = true;
    let buildEnvSnapDir: string | undefined;
    const { deps, calls, stderr } = createFakeDeps({
      homeDir,
      repoRoot,
      gitResponses: (args) => {
        if (args[0] === 'status') {
          return { code: 0, stdout: dirty ? ' M README.md\n' : '', stderr: '' };
        }
        if (args[0] === 'pull') {
          return { code: 0, stdout: 'Already up to date.\n', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
      npmResponses: (args, env) => {
        if (args[0] === 'run' && args[1] === 'build') {
          buildEnvSnapDir = env?.WATCHMAN_SNAPSHOT_DIR;
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });

    await runLanCli(['install'], deps);
    calls.length = 0;

    // Dirty tree refused
    expect(await runLanCli(['update'], deps)).toBe(1);
    expect(stderr.join('\n')).toMatch(/dirty|uncommitted/i);
    expect(calls.some((c) => c.exe === 'git' && c.args[0] === 'pull')).toBe(false);

    // Clean tree -> pull --ff-only, no npm ci (lockfile unchanged), build without snapshot access, restart
    dirty = false;
    expect(await runLanCli(['update'], deps)).toBe(0);
    expect(
      calls.some((c) => c.exe === 'git' && c.args[0] === 'pull' && c.args.includes('--ff-only')),
    ).toBe(true);
    expect(calls.some((c) => c.exe === 'npm' && c.args[0] === 'ci')).toBe(false);
    expect(calls.some((c) => c.exe === 'npm' && c.args[0] === 'run' && c.args[1] === 'build')).toBe(
      true,
    );
    expect(buildEnvSnapDir).toBeUndefined();
    expect(calls.some((c) => c.exe === 'launchctl' && c.args[0] === 'kickstart')).toBe(true);
  });

  it('lan:logs prints tails of stdout and stderr logs without leaking secrets', async () => {
    const homeDir = join(tempRoot, 'home');
    const repoRoot = join(tempRoot, 'repo');
    const logDir = join(homeDir, 'Library', 'Logs', 'watchman');
    await mkdir(logDir, { recursive: true });
    await seedRepoFixtures(repoRoot);
    await writeFile(join(logDir, 'lan.stdout.log'), 'line-1\nline-2\n');
    await writeFile(join(logDir, 'lan.stderr.log'), 'err-1\n');

    const { deps, stdout } = createFakeDeps({ homeDir, repoRoot });
    expect(await runLanCli(['logs', '--lines', '1'], deps)).toBe(0);
    const output = stdout.join('\n');
    expect(output).toContain('line-2');
    expect(output).not.toContain('line-1');
    expect(output).toContain('err-1');
  });
});
