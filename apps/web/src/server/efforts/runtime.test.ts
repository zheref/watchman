import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertReadOnlyCommand,
  bindGitForChildren,
  boundedText,
  directDirectory,
  directFile,
  openDirectDirectory,
  resetDirectPathState,
  childEnvironment,
  command,
  effortGitBinding,
  effortLevel,
  effortWorkDirectory,
  GH_STORED_LOGIN_UNSUPPORTED,
  isFullObjectId,
  isXcrunShim,
  modelName,
  realExecutable,
  resetEffortTools,
  resolveEffortTools,
  resolveTool,
  storedGhAccessToken,
  storedGhConfigDir,
  storedGhLoginDir,
  surfaceName,
  verifyGitBinding,
} from './runtime';

// node:fs named exports are not configurable in ESM, so the failure modes are injected here.
const fsFail = vi.hoisted(() => ({
  mkdir: false,
  rm: false,
  probeEmfile: false,
  stagingWrite: false,
  hostsPath: '',
  hostsOpens: 0,
  failHostsOpenAfter: 0,
}));
const fsCalls = vi.hoisted(() => ({
  paths: [] as string[],
  opens: [] as { path: string; flags: unknown; ok: boolean; code?: string }[],
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    mkdirSync: ((...args: Parameters<typeof actual.mkdirSync>) => {
      if (fsFail.mkdir)
        throw Object.assign(new Error('gh directory could not be made'), { code: 'EACCES' });
      return actual.mkdirSync(...args);
    }) as typeof actual.mkdirSync,
    rmSync: ((...args: Parameters<typeof actual.rmSync>) => {
      if (fsFail.rm)
        throw Object.assign(new Error('work directory could not be removed'), { code: 'EPERM' });
      return actual.rmSync(...args);
    }) as typeof actual.rmSync,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      if (fsFail.probeEmfile && args[0] === '/var')
        throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
      const path = String(args[0]);
      if (fsFail.hostsPath && path === fsFail.hostsPath) {
        fsFail.hostsOpens += 1;
        if (fsFail.failHostsOpenAfter > 0 && fsFail.hostsOpens > fsFail.failHostsOpenAfter)
          throw Object.assign(new Error('hosts.yml disappeared'), { code: 'ENOENT' });
      }
      return actual.openSync(...args);
    }) as typeof actual.openSync,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      if (fsFail.stagingWrite && String(args[0]).includes('gh-login-'))
        throw Object.assign(new Error('staging write interrupted'), { code: 'EIO' });
      return actual.writeFileSync(...args);
    }) as typeof actual.writeFileSync,
  };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const record = (path: unknown) => {
    if (typeof path === 'string') fsCalls.paths.push(path);
  };
  return {
    ...actual,
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      record(args[0]);
      return actual.readdir(...args);
    }) as typeof actual.readdir,
    lstat: (async (...args: Parameters<typeof actual.lstat>) => {
      record(args[0]);
      return actual.lstat(...args);
    }) as typeof actual.lstat,
    open: (async (...args: Parameters<typeof actual.open>) => {
      const path = String(args[0]);
      record(path);
      try {
        const handle = await actual.open(...args);
        fsCalls.opens.push({ path, flags: args[1], ok: true });
        return handle;
      } catch (error) {
        fsCalls.opens.push({
          path,
          flags: args[1],
          ok: false,
          code: (error as NodeJS.ErrnoException).code,
        });
        throw error;
      }
    }) as typeof actual.open,
  };
});

const OID = 'a'.repeat(40);
// Redaction fixtures are assembled at runtime so the source never carries a secret-shaped
// literal for a scanner to flag (gitleaks generic-api-key matched `--auth-token <value>`).
const AUTH_FLAG = ['--auth', 'token'].join('-');
const PLACEHOLDER = ['placeholder', 'value'].join('-');

describe('read-only command guard', () => {
  it.each([
    ['git', ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads']],
    ['git', ['worktree', 'list', '--porcelain', '-z']],
    ['git', ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']],
    ['git', ['rev-parse', '--path-format=absolute', '--git-common-dir']],
    ['git', ['config', '--get', 'remote.origin.url']],
    ['git', ['show', '-s', '--no-show-signature', '--format=%cI', OID]],
    ['git', ['show', '-s', '--no-show-signature', '--format=%cI', 'b'.repeat(64)]],
    [
      'gh',
      ['api', 'graphql', '--hostname', 'github.com', '-f', 'query=query { viewer { login } }'],
    ],
    [
      'gh',
      ['api', 'graphql', '--hostname', 'github.com', '--paginate', '--slurp', '-f', 'query={ a }'],
    ],
    ['nen', ['phase', 'list', '--repo', '/code/watchman', '--json']],
  ] as const)('allows the collector read %s %j', (tool, args) => {
    expect(() => assertReadOnlyCommand(tool, args)).not.toThrow();
  });

  it.each([
    // Revisions must be full object IDs: no option injection, no ranges, no ref lookups.
    ['git', ['show', '-s', '--no-show-signature', '--format=%cI', 'abc123']],
    ['git', ['show', '-s', '--no-show-signature', '--format=%cI', '--output=/tmp/x']],
    ['git', ['show', '-s', '--no-show-signature', '--format=%cI', 'HEAD']],
    ['git', ['show', '-s', '--format=%cI', OID]],
    ['git', ['fetch', 'origin']],
    ['git', ['worktree', 'prune']],
    ['git', ['config', 'remote.origin.url', 'x']],
    ['git', ['for-each-ref', '--format=%(refname)', 'refs/heads', '--contains=HEAD']],
    ['gh', ['api', 'graphql', '-f', 'query=mutation { addStar(input:{}) { clientMutationId } }']],
    ['gh', ['api', 'graphql', '-f', 'query=query { a } mutation { b }']],
    ['gh', ['api', 'graphql', '-X', 'POST', '-f', 'query={ a }']],
    ['gh', ['api', 'repos/example/watchman/merges']],
    ['gh', ['pr', 'merge', '1']],
    ['nen', ['phase', 'start', '--repo', '/code/watchman', '--json']],
    ['nen', ['phase', 'list', '--repo', '/code/watchman', '--write']],
  ] as const)('refuses %s %j', (tool, args) => {
    expect(() => assertReadOnlyCommand(tool, args)).toThrow(/refused non-read-only/);
  });

  it('recognises only full SHA-1 and SHA-256 object IDs', () => {
    expect(isFullObjectId(OID)).toBe(true);
    expect(isFullObjectId('c'.repeat(64))).toBe(true);
    for (const value of ['abc123', 'A'.repeat(40), `${OID}\n`, '-p', 'HEAD~1', 'g'.repeat(40)]) {
      expect(isFullObjectId(value)).toBe(false);
    }
  });
});

describe('redaction', () => {
  it.each([
    ['deploy --password hunter2hunter2 now', 'hunter2hunter2'],
    ['login -p s3cr3tpass', 's3cr3tpass'],
    [`curl ${AUTH_FLAG} ${PLACEHOLDER}`, PLACEHOLDER],
    ['https://blob.example/x?sv=2024&sig=AbCdEf%2B123&se=2026', 'AbCdEf%2B123'],
    ['https://s3.example/o?X-Amz-Signature=deadbeefcafe&X-Amz-Credential=AKID', 'deadbeefcafe'],
    ['https://storage.example/o?X-Goog-Signature=0123abcd', '0123abcd'],
    ['opened /Volumes/Private Drive/notes.txt', '/Volumes/Private'],
    ['wrote /var/folders/ab/cd/T/tmp.123', '/var/folders'],
    ['see ~/secrets/key.pem', '~/secrets'],
  ])('removes the secret from %j', async (input, secret) => {
    const { redactedText } = await import('./runtime');
    const clean = redactedText(input)!;
    expect(clean).not.toContain(secret);
  });
});

describe('real collector binaries', () => {
  const dirs: string[] = [];
  const scratch = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'watchman-tools-')));
    dirs.push(dir);
    return dir;
  };
  // Fixtures carry an ELF header: only native executables are accepted as collector tools.
  const binary = (dir: string, name: string, body: string, mode = 0o755, native = true) => {
    const path = join(dir, name);
    writeFileSync(path, native ? `\x7fELF${body}` : body);
    chmodSync(path, mode);
    return path;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('detects an xcode-select shim by its libxcselect link, without running it', () => {
    const dir = scratch();
    const shim = binary(dir, 'git', 'MACHO\0/usr/lib/libxcselect.dylib\0');
    const real = binary(dir, 'git-real', 'MACHO\0/usr/lib/libz.1.dylib\0');
    expect(isXcrunShim(shim, 'linux')).toBe(true);
    expect(isXcrunShim(real, 'linux')).toBe(false);
    expect(realExecutable(shim, 'linux')).toBeUndefined();
    expect(realExecutable(real, 'linux')).toBe(real);
  });

  it.runIf(process.platform === 'darwin' && existsSync('/usr/bin/git'))(
    'treats the macOS /usr/bin/git stub as a shim',
    () => {
      expect(isXcrunShim('/usr/bin/git')).toBe(true);
      expect(realExecutable('/usr/bin/git')).toBeUndefined();
    },
  );

  it('rejects relative, missing, non-executable and directory candidates', () => {
    const dir = scratch();
    const plain = binary(dir, 'git', 'real', 0o644);
    expect(realExecutable('git', 'linux')).toBeUndefined();
    expect(realExecutable(join(dir, 'missing'), 'linux')).toBeUndefined();
    expect(realExecutable(plain, 'linux')).toBeUndefined();
    expect(realExecutable(dir, 'linux')).toBeUndefined();
  });

  it('skips a shim that comes first on PATH and resolves the real binary behind it', () => {
    const shims = scratch();
    const real = scratch();
    binary(shims, 'git', 'libxcselect');
    const git = binary(real, 'git', 'real git');
    const env = { PATH: `${shims}:relative/bin:${real}` };
    expect(resolveTool('git', { env, platform: 'linux', known: () => [] })).toBe(git);
  });

  it('prefers known real locations over PATH, and follows a symlink to its target', () => {
    const known = scratch();
    const onPath = scratch();
    const target = binary(known, 'gh-2.0', 'real gh');
    symlinkSync(target, join(known, 'gh'));
    binary(onPath, 'gh', 'other gh');
    const resolved = resolveTool('gh', {
      env: { PATH: onPath },
      platform: 'linux',
      known: () => [join(known, 'gh')],
    });
    expect(resolved).toBe(realExecutable(target, 'linux'));
  });

  it('honours an explicit override and refuses (never falls back) when it names a shim', () => {
    const dir = scratch();
    const real = binary(dir, 'nen', 'real nen');
    const shim = binary(dir, 'nen-shim', 'libxcselect');
    const fallback = scratch();
    binary(fallback, 'nen', 'fallback nen');
    const opts = (override: string) => ({
      env: { WATCHMAN_NEN_BIN: override, PATH: fallback },
      platform: 'linux' as const,
      known: () => [],
    });
    expect(resolveTool('nen', opts(real))).toBe(realExecutable(real, 'linux'));
    expect(resolveTool('nen', opts(shim))).toBeUndefined();
  });

  it('refuses an interpreted wrapper, which could itself run git by name', () => {
    const dir = scratch();
    const wrapper = binary(dir, 'git-wrapper', '#!/bin/sh\nexec git "$@"\n', 0o755, false);
    expect(realExecutable(wrapper, 'linux', true)).toBeUndefined();
    expect(realExecutable(wrapper, 'linux')).toBe(wrapper);
    expect(
      resolveTool('git', {
        env: { WATCHMAN_GIT_BIN: wrapper },
        platform: 'linux',
        known: () => [],
      }),
    ).toBeUndefined();
  });

  it('returns nothing when only shims exist', () => {
    const dir = scratch();
    binary(dir, 'git', 'libxcselect');
    expect(resolveTool('git', { env: { PATH: dir }, platform: 'linux', known: () => [] })).toBe(
      undefined,
    );
  });

  it('puts the git binding first on a child PATH and pins pagers, prompts and traces off', () => {
    const env = childEnvironment(
      'nen',
      { git: '/opt/real/bin/git', nen: '/opt/nen/bin/nen' },
      { PATH: '/usr/bin:/opt/real/bin:relative', HOME: '/home/u', GH_TOKEN: 'not-for-nen' },
      '/private/bound',
    );
    expect(env.PATH).toBe('/private/bound:/usr/bin:/opt/real/bin');
    expect(env).toMatchObject({ GIT_TRACE: '0', GIT_TRACE2: '0', GIT_TRACE2_EVENT: '0' });
    expect(env.GIT_TRACE2_PERF).toBe('0');
    expect(Number(env.GIT_CONFIG_COUNT)).toBeGreaterThan(0);
    const pinned = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [
      env[`GIT_CONFIG_KEY_${i}`],
      env[`GIT_CONFIG_VALUE_${i}`],
    ]);
    expect(pinned).toContainEqual(['trace2.eventTarget', '0']);
    expect(pinned).toContainEqual(['core.fsmonitor', 'false']);
    // A direct git read gets no binding: it is started by absolute path.
    expect(childEnvironment('git', { git: '/opt/real/bin/git' }, { PATH: '/usr/bin' }).PATH).toBe(
      '/usr/bin',
    );
    expect(env.WATCHMAN_GIT_BIN).toBe('/opt/real/bin/git');
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env).toMatchObject({
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_PAGER: 'cat',
      GH_PROMPT_DISABLED: '1',
    });
  });
});

describe('git remote helper deny', () => {
  const git = resolveTool('git');
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it.each(['git', 'nen', 'gh'] as const)(
    'sets an empty GIT_ALLOW_PROTOCOL for %s even when the parent allowed a custom helper',
    (tool) => {
      const env = childEnvironment(
        tool,
        { git: '/opt/real/bin/git', nen: '/opt/nen/bin/nen', gh: '/opt/gh/bin/gh' },
        { PATH: '/usr/bin', GIT_ALLOW_PROTOCOL: 'watchmanprobe' },
      );
      expect(env.GIT_ALLOW_PROTOCOL).toBe('');
    },
  );

  it.runIf(!!git)('denies a custom remote helper that protocol.allow=never cannot override', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'watchman-helper-')));
    dirs.push(home);
    const repo = join(home, 'repo');
    const helpers = join(home, 'helpers');
    const log = join(home, 'helper.log');
    mkdirSync(repo);
    mkdirSync(helpers);
    writeFileSync(log, '');
    const helper = join(helpers, 'git-remote-watchmanprobe');
    writeFileSync(
      helper,
      `#!/bin/sh\necho "helper-ran $*" >> '${log.replaceAll("'", `'\\''`)}'\necho 'fatal: helper should not have been invoked' >&2\nexit 1\n`,
    );
    chmodSync(helper, 0o755);
    const plain = {
      NODE_ENV: 'test',
      HOME: home,
      PATH: `${helpers}:/usr/bin:/bin`,
    } as const;
    execFileSync(git!, ['init', '-q'], { cwd: repo, env: plain });
    execFileSync(git!, ['remote', 'add', 'probe', 'watchmanprobe::dummy'], {
      cwd: repo,
      env: plain,
    });
    execFileSync(git!, ['config', 'protocol.watchmanprobe.allow', 'always'], {
      cwd: repo,
      env: plain,
    });

    // Control: protocol.allow=never still lets an explicitly allowed custom helper run.
    expect(() =>
      execFileSync(git!, ['-c', 'protocol.allow=never', 'ls-remote', 'probe'], {
        cwd: repo,
        env: plain,
      }),
    ).toThrow();
    expect(readFileSync(log, 'utf8')).toContain('helper-ran');
    writeFileSync(log, '');

    const env = childEnvironment('git', { git }, { ...plain, GIT_ALLOW_PROTOCOL: 'watchmanprobe' });
    expect(env.GIT_ALLOW_PROTOCOL).toBe('');
    expect(() =>
      execFileSync(git!, ['ls-remote', 'probe'], {
        cwd: repo,
        env: env as NodeJS.ProcessEnv,
      }),
    ).toThrow(/transport 'watchmanprobe' not allowed/);
    expect(readFileSync(log, 'utf8')).toBe('');
    // Local collector reads still succeed with every transport denied.
    execFileSync(git!, ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: repo,
      env: env as NodeJS.ProcessEnv,
    });
  });
});

describe('gh stored login directory', () => {
  const tools = { gh: '/opt/homebrew/bin/gh' };
  const workDir = '/private/watchman-efforts';
  const cwd = '/repo/watchman';

  it('resolves a relative GH_CONFIG_DIR to an absolute path against the process cwd', () => {
    expect(storedGhConfigDir('relative/gh-config', cwd)).toBe(resolve(cwd, 'relative/gh-config'));
    expect(isAbsolute(storedGhConfigDir('relative/gh-config', cwd)!)).toBe(true);
    expect(storedGhLoginDir({ GH_CONFIG_DIR: 'relative/gh-config' }, cwd)).toBe(
      resolve(cwd, 'relative/gh-config'),
    );
  });

  it('preserves an absolute GH_CONFIG_DIR', () => {
    const stored = '/home/u/.config/gh';
    expect(storedGhConfigDir(stored, cwd)).toBe(stored);
    expect(storedGhLoginDir({ GH_CONFIG_DIR: stored }, cwd)).toBe(stored);
  });

  it.each([undefined, '', '   '])(
    'falls back to the default gh login directory when GH_CONFIG_DIR is unset or blank (%j)',
    (configDir) => {
      expect(storedGhConfigDir(configDir, cwd)).toBe(configDir);
      expect(
        storedGhLoginDir(
          { GH_CONFIG_DIR: configDir, XDG_CONFIG_HOME: '/home/u/.config', HOME: '/home/u' },
          cwd,
        ),
      ).toBe('/home/u/.config/gh');
      expect(storedGhLoginDir({ GH_CONFIG_DIR: configDir, HOME: '/home/u' }, cwd)).toBe(
        '/home/u/.config/gh',
      );
    },
  );

  it('isolates collector gh to the private workDir directory when no token is set', () => {
    const env = childEnvironment(
      'gh',
      tools,
      { PATH: '/usr/bin', GH_CONFIG_DIR: 'relative/gh-config' },
      null,
      workDir,
    );
    expect(env.GH_CONFIG_DIR).toBe(join(workDir, 'gh'));
    expect(env.GH_CONFIG_DIR).not.toBe(resolve(cwd, 'relative/gh-config'));
  });

  it('isolates collector gh from an absolute stored GH_CONFIG_DIR when no token is set', () => {
    const stored = '/home/u/.config/gh';
    const env = childEnvironment(
      'gh',
      tools,
      { PATH: '/usr/bin', GH_CONFIG_DIR: stored },
      null,
      workDir,
    );
    expect(env.GH_CONFIG_DIR).toBe(join(workDir, 'gh'));
    expect(env.GH_CONFIG_DIR).not.toBe(stored);
  });

  it.each(['GH_TOKEN', 'GITHUB_TOKEN'] as const)(
    'keeps the private workDir gh directory when %s is set',
    (tokenKey) => {
      const env = childEnvironment(
        'gh',
        tools,
        {
          PATH: '/usr/bin',
          GH_CONFIG_DIR: 'relative/gh-config',
          [tokenKey]: 'placeholder-token',
        },
        null,
        workDir,
      );
      expect(env.GH_CONFIG_DIR).toBe(join(workDir, 'gh'));
    },
  );

  it.each([undefined, '', '   '])(
    'isolates collector gh when GH_CONFIG_DIR is unset or blank (%j) and no token is set',
    (configDir) => {
      const env = childEnvironment(
        'gh',
        tools,
        { PATH: '/usr/bin', GH_CONFIG_DIR: configDir },
        null,
        workDir,
      );
      expect(env.GH_CONFIG_DIR).toBe(join(workDir, 'gh'));
    },
  );
});

describe('stored gh access token', () => {
  const dirs: string[] = [];
  const scratch = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'watchman-gh-login-')));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    fsFail.stagingWrite = false;
    fsFail.hostsPath = '';
    fsFail.hostsOpens = 0;
    fsFail.failHostsOpenAfter = 0;
    vi.unstubAllEnvs();
    resetEffortTools();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const TOKEN = ['fixture', 'stored', 'login'].join('-');
  const QUERY = [
    'api',
    'graphql',
    '--hostname',
    'github.com',
    '-f',
    'query={ viewer { login } }',
  ] as string[];
  const HOSTS = `github.com:\n    oauth_token: ${TOKEN}\n    user: fixture\n`;

  const fakeGh = (
    dir: string,
    stored: string,
    log: string,
    options: { help?: string; tokenStdout?: string; tokenStderr?: string; tokenExit?: number } = {},
    marks: string = dir,
  ) => {
    const path = join(dir, 'gh-fixture');
    const helpFile = join(dir, 'help.txt');
    const stdoutFile = join(dir, 'token-stdout.txt');
    const stderrFile = join(dir, 'token-stderr.txt');
    writeFileSync(
      helpFile,
      options.help ??
        'FLAGS\n      --no-refresh[=true|false]   Do not automatically refresh an expired token\n',
    );
    writeFileSync(stdoutFile, options.tokenStdout ?? `${TOKEN}\n`);
    writeFileSync(stderrFile, options.tokenStderr ?? '');
    const tokenExit = options.tokenExit ?? 0;
    writeFileSync(
      path,
      `#!/bin/sh
stored=${JSON.stringify(stored)}
log=${JSON.stringify(log)}
marks=${JSON.stringify(marks)}
if [ "$1" = auth ] && [ "$2" = token ]; then
  case " $* " in
    *" --help "*|*" -h "*)
      cat ${JSON.stringify(helpFile)}
      exit 0
      ;;
  esac
  case " $* " in
    *" --no-refresh "*) ;;
    *) printf refreshed > "$GH_CONFIG_DIR/refreshed"; printf 'refresh-capable token read\\n' >&2; exit 1 ;;
  esac
  if [ "$GH_CONFIG_DIR" = "$stored" ]; then
    printf exposed > "$stored/exposed"
  fi
  if [ ! -f "$GH_CONFIG_DIR/hosts.yml" ]; then
    printf 'missing staged hosts.yml\\n' >&2
    exit 1
  fi
  node -e 'const fs=require("fs");const dir=process.argv[1];const log=process.argv[2];const stored=process.argv[3];const d=fs.lstatSync(dir);const h=fs.lstatSync(dir+"/hosts.yml");const hosts=fs.readFileSync(dir+"/hosts.yml","utf8");const source=fs.readFileSync(stored+"/hosts.yml","utf8");fs.writeFileSync(log, JSON.stringify({dir:d.mode&511,hostsMode:h.mode&511,sameAsStored:dir===stored,hosts,matchesSource:hosts===source}));' "$GH_CONFIG_DIR" "$log" "$stored"
  cat ${JSON.stringify(stderrFile)} >&2
  cat ${JSON.stringify(stdoutFile)}
  exit ${tokenExit}
fi
if [ "$GH_CONFIG_DIR" = "$stored" ]; then
  printf mutated > "$stored/mutated"
fi
printf '%s' "$GH_CONFIG_DIR" > "$marks/config-dir"
printf mutated > "$marks/collector-wrote"
if [ -n "$GH_TOKEN" ] || [ -n "$GITHUB_TOKEN" ]; then
  printf present > "$marks/token-present"
elif [ -f "$GH_CONFIG_DIR/hosts.yml" ] && grep -q oauth_token "$GH_CONFIG_DIR/hosts.yml"; then
  printf present > "$marks/token-present"
  if [ -n "$GH_TOKEN" ]; then
    printf leaked > "$marks/env-token"
  fi
fi
printf '%s' '{"data":{}}'
`,
    );
    chmodSync(path, 0o755);
    return path;
  };

  const workDir = () => {
    const dir = scratch();
    chmodSync(dir, 0o700);
    mkdirSync(join(dir, 'gh'), { mode: 0o700 });
    return dir;
  };

  it('reads the stored token with --no-refresh from a private staging copy', async () => {
    const stored = scratch();
    const log = join(scratch(), 'probe.json');
    writeFileSync(join(stored, 'hosts.yml'), HOSTS, { mode: 0o644 });
    const before = readFileSync(join(stored, 'hosts.yml'));
    const gh = fakeGh(scratch(), stored, log);
    const token = await storedGhAccessToken(
      gh,
      { gh },
      { PATH: process.env.PATH, GH_CONFIG_DIR: stored, HOME: scratch() },
      null,
      workDir(),
    );
    expect(token).toBe(TOKEN);
    expect(readFileSync(join(stored, 'hosts.yml'))).toEqual(before);
    expect(readdirSync(stored)).toEqual(['hosts.yml']);
    expect(existsSync(join(stored, 'exposed'))).toBe(false);
    const probe = JSON.parse(readFileSync(log, 'utf8')) as {
      dir: number;
      hostsMode: number;
      sameAsStored: boolean;
      hosts: string;
      matchesSource: boolean;
    };
    expect(probe.sameAsStored).toBe(false);
    expect(probe.dir).toBe(0o700);
    expect(probe.hostsMode).toBe(0o600);
    expect(probe.hosts).toBe(HOSTS);
    expect(probe.matchesSource).toBe(true);
  });

  it('resolves a relative GH_CONFIG_DIR before reading the stored login', async () => {
    const cwd = scratch();
    const stored = join(cwd, 'relative-gh');
    mkdirSync(stored);
    writeFileSync(join(stored, 'hosts.yml'), HOSTS);
    const log = join(scratch(), 'probe.json');
    const gh = fakeGh(scratch(), stored, log);
    await expect(
      storedGhAccessToken(
        gh,
        { gh },
        { PATH: process.env.PATH, GH_CONFIG_DIR: 'relative-gh', HOME: scratch() },
        null,
        workDir(),
        cwd,
      ),
    ).resolves.toBe(TOKEN);
    expect(readdirSync(stored)).toEqual(['hosts.yml']);
  });

  it('refuses a symlinked hosts.yml and never reads through it', async () => {
    const stored = scratch();
    const secret = join(scratch(), 'hosts.yml');
    writeFileSync(secret, HOSTS);
    symlinkSync(secret, join(stored, 'hosts.yml'));
    const log = join(scratch(), 'probe.json');
    const gh = fakeGh(scratch(), stored, log);
    await expect(
      storedGhAccessToken(
        gh,
        { gh },
        { PATH: process.env.PATH, GH_CONFIG_DIR: stored, HOME: scratch() },
        null,
        workDir(),
      ),
    ).resolves.toBeUndefined();
    expect(existsSync(log)).toBe(false);
    expect(readFileSync(secret, 'utf8')).toBe(HOSTS);
  });

  it('lets polling use the stored login without writing the real gh config directory', async () => {
    const home = scratch();
    const stored = scratch();
    writeFileSync(join(stored, 'hosts.yml'), HOSTS);
    const before = readFileSync(join(stored, 'hosts.yml'));
    const log = join(scratch(), 'probe.json');
    const marks = scratch();
    vi.stubEnv('HOME', home);
    vi.stubEnv('GH_CONFIG_DIR', stored);
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.stubEnv('WATCHMAN_GH_BIN', fakeGh(scratch(), stored, log, {}, marks));
    resetEffortTools();
    await command('gh', QUERY, scratch());
    const work = effortWorkDirectory()!;
    const configDir = readFileSync(join(marks, 'config-dir'), 'utf8');
    expect(readFileSync(join(stored, 'hosts.yml'))).toEqual(before);
    expect(readdirSync(stored)).toEqual(['hosts.yml']);
    expect(existsSync(join(stored, 'mutated'))).toBe(false);
    expect(existsSync(join(stored, 'exposed'))).toBe(false);
    expect(readdirSync(work).filter((name) => name.startsWith('gh-login-'))).toEqual([]);
    expect(configDir.startsWith(`${work}/gh-`)).toBe(true);
    expect(configDir).not.toBe(join(work, 'gh'));
    expect(existsSync(configDir)).toBe(false);
    expect(readFileSync(join(marks, 'collector-wrote'), 'utf8')).toBe('mutated');
    expect(readFileSync(join(marks, 'token-present'), 'utf8')).toBe('present');
    expect(existsSync(join(marks, 'env-token'))).toBe(false);
  });

  it.each(['GH_TOKEN', 'GITHUB_TOKEN'] as const)(
    'does not read the stored login when %s is set',
    async (tokenKey) => {
      const home = scratch();
      const stored = scratch();
      writeFileSync(join(stored, 'hosts.yml'), HOSTS);
      const log = join(scratch(), 'probe.json');
      const marks = scratch();
      vi.stubEnv('HOME', home);
      vi.stubEnv('GH_CONFIG_DIR', stored);
      vi.stubEnv('GH_TOKEN', '');
      vi.stubEnv('GITHUB_TOKEN', '');
      vi.stubEnv(tokenKey, ['placeholder', 'env', 'token'].join('-'));
      vi.stubEnv('WATCHMAN_GH_BIN', fakeGh(scratch(), stored, log, {}, marks));
      resetEffortTools();
      await command('gh', QUERY, scratch());
      const work = effortWorkDirectory()!;
      const configDir = readFileSync(join(marks, 'config-dir'), 'utf8');
      expect(existsSync(log)).toBe(false);
      expect(readdirSync(stored)).toEqual(['hosts.yml']);
      expect(configDir.startsWith(`${work}/gh-`)).toBe(true);
      expect(existsSync(configDir)).toBe(false);
      expect(readdirSync(join(work, 'gh'))).toEqual([]);
      expect(readFileSync(join(marks, 'collector-wrote'), 'utf8')).toBe('mutated');
      expect(readFileSync(join(marks, 'token-present'), 'utf8')).toBe('present');
    },
  );

  it('reads hosts.yml once and still stages those bytes if a later open would fail', async () => {
    const stored = scratch();
    writeFileSync(join(stored, 'hosts.yml'), HOSTS);
    const log = join(scratch(), 'probe.json');
    const gh = fakeGh(scratch(), stored, log);
    fsFail.hostsPath = join(realpathSync(stored), 'hosts.yml');
    fsFail.failHostsOpenAfter = 1;
    await expect(
      storedGhAccessToken(
        gh,
        { gh },
        { PATH: process.env.PATH, GH_CONFIG_DIR: stored, HOME: scratch() },
        null,
        workDir(),
      ),
    ).resolves.toBe(TOKEN);
    expect(fsFail.hostsOpens).toBe(1);
    const probe = JSON.parse(readFileSync(log, 'utf8')) as {
      matchesSource: boolean;
      hosts: string;
    };
    expect(probe.matchesSource).toBe(true);
    expect(probe.hosts).toBe(HOSTS);
  });

  it('returns no token when extraction fails and never surfaces gh stdout or stderr', async () => {
    const stored = scratch();
    writeFileSync(join(stored, 'hosts.yml'), HOSTS);
    const log = join(scratch(), 'probe.json');
    const gh = fakeGh(scratch(), stored, log, {
      tokenStdout: `${TOKEN}\n`,
      tokenStderr: `failed while holding ${TOKEN}\n`,
      tokenExit: 1,
    });
    const work = workDir();
    await expect(
      storedGhAccessToken(
        gh,
        { gh },
        { PATH: process.env.PATH, GH_CONFIG_DIR: stored, HOME: scratch() },
        null,
        work,
      ),
    ).resolves.toBeUndefined();
    expect(readdirSync(work).filter((name) => name.startsWith('gh-login-'))).toEqual([]);
    expect(readdirSync(stored)).toEqual(['hosts.yml']);
  });

  it.each([
    ['malformed JSON', `{"oauth_token":"${TOKEN}"}\n`],
    ['embedded whitespace', `${TOKEN} extra\n`],
    ['oversized', `${'a'.repeat(5000)}\n`],
  ])('rejects %s gh auth token output', async (_label, tokenStdout) => {
    const stored = scratch();
    writeFileSync(join(stored, 'hosts.yml'), HOSTS);
    const log = join(scratch(), 'probe.json');
    const gh = fakeGh(scratch(), stored, log, { tokenStdout });
    const work = workDir();
    await expect(
      storedGhAccessToken(
        gh,
        { gh },
        { PATH: process.env.PATH, GH_CONFIG_DIR: stored, HOME: scratch() },
        null,
        work,
      ),
    ).resolves.toBeUndefined();
    expect(readdirSync(work).filter((name) => name.startsWith('gh-login-'))).toEqual([]);
  });

  it('refuses an oversized hosts.yml and never starts extraction', async () => {
    const stored = scratch();
    writeFileSync(join(stored, 'hosts.yml'), `${HOSTS}${'x'.repeat(70 * 1024)}`);
    const log = join(scratch(), 'probe.json');
    const gh = fakeGh(scratch(), stored, log);
    await expect(
      storedGhAccessToken(
        gh,
        { gh },
        { PATH: process.env.PATH, GH_CONFIG_DIR: stored, HOME: scratch() },
        null,
        workDir(),
      ),
    ).resolves.toBeUndefined();
    expect(existsSync(log)).toBe(false);
  });

  it('cleans up a staging directory when the staged write is interrupted', async () => {
    const stored = scratch();
    writeFileSync(join(stored, 'hosts.yml'), HOSTS);
    const log = join(scratch(), 'probe.json');
    const gh = fakeGh(scratch(), stored, log);
    const work = workDir();
    fsFail.stagingWrite = true;
    await expect(
      storedGhAccessToken(
        gh,
        { gh },
        { PATH: process.env.PATH, GH_CONFIG_DIR: stored, HOME: scratch() },
        null,
        work,
      ),
    ).resolves.toBeUndefined();
    expect(existsSync(log)).toBe(false);
    expect(readdirSync(work).filter((name) => name.startsWith('gh-login-'))).toEqual([]);
    expect(readdirSync(stored)).toEqual(['hosts.yml']);
  });

  it('refuses an older gh that lacks --no-refresh and never falls back to a refresh-capable read', async () => {
    const stored = scratch();
    writeFileSync(join(stored, 'hosts.yml'), HOSTS);
    const log = join(scratch(), 'probe.json');
    const gh = fakeGh(scratch(), stored, log, {
      help: 'FLAGS\n  -h, --hostname string   The hostname of the GitHub instance authenticated with\n',
    });
    const work = workDir();
    await expect(
      storedGhAccessToken(
        gh,
        { gh },
        { PATH: process.env.PATH, GH_CONFIG_DIR: stored, HOME: scratch() },
        null,
        work,
      ),
    ).rejects.toThrow(GH_STORED_LOGIN_UNSUPPORTED);
    expect(existsSync(log)).toBe(false);
    expect(existsSync(join(stored, 'exposed'))).toBe(false);
    expect(existsSync(join(stored, 'refreshed'))).toBe(false);
    expect(readdirSync(work).filter((name) => name.startsWith('gh-login-'))).toEqual([]);
    expect(readdirSync(stored)).toEqual(['hosts.yml']);
  });

  it('surfaces the unsupported-cli diagnostic from collector gh without using the stored directory', async () => {
    const home = scratch();
    const stored = scratch();
    writeFileSync(join(stored, 'hosts.yml'), HOSTS);
    const log = join(scratch(), 'probe.json');
    vi.stubEnv('HOME', home);
    vi.stubEnv('GH_CONFIG_DIR', stored);
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.stubEnv(
      'WATCHMAN_GH_BIN',
      fakeGh(scratch(), stored, log, {
        help: 'FLAGS\n  -h, --hostname string   The hostname of the GitHub instance authenticated with\n',
      }),
    );
    resetEffortTools();
    await expect(command('gh', QUERY, scratch())).rejects.toThrow(GH_STORED_LOGIN_UNSUPPORTED);
    expect(existsSync(join(stored, 'exposed'))).toBe(false);
    expect(existsSync(join(stored, 'mutated'))).toBe(false);
    expect(readdirSync(stored)).toEqual(['hosts.yml']);
  });

  it('does not leak the stored token to stderr when NODE_DEBUG=child_process', async () => {
    const home = scratch();
    const stored = scratch();
    writeFileSync(join(stored, 'hosts.yml'), HOSTS);
    const log = join(scratch(), 'probe.json');
    const gh = fakeGh(scratch(), stored, log);
    const cwd = scratch();
    const loaderDir = scratch();
    const stub = fileURLToPath(new URL('../../test/server-only-stub.ts', import.meta.url));
    const runtime = fileURLToPath(new URL('./runtime.ts', import.meta.url));
    const loader = join(loaderDir, 'server-only-loader.mjs');
    writeFileSync(
      loader,
      `export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'server-only') return { shortCircuit: true, url: ${JSON.stringify(pathToFileURL(stub).href)} };
  return nextResolve(specifier, context);
}
`,
    );
    const script = join(loaderDir, 'run.mjs');
    writeFileSync(
      script,
      `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(${JSON.stringify(pathToFileURL(loader).href)}, pathToFileURL('./'));
const { command, resetEffortTools } = await import(${JSON.stringify(pathToFileURL(runtime).href)});
await command('gh', ${JSON.stringify(QUERY)}, ${JSON.stringify(cwd)});
resetEffortTools();
`,
    );
    const child = spawnSync(process.execPath, ['--experimental-strip-types', script], {
      encoding: 'utf8',
      env: {
        NODE_ENV: 'test',
        NODE_DEBUG: 'child_process',
        PATH: process.env.PATH,
        HOME: home,
        GH_CONFIG_DIR: stored,
        GH_TOKEN: '',
        GITHUB_TOKEN: '',
        WATCHMAN_GH_BIN: gh,
      },
    });
    const diagnostic = `${child.stderr ?? ''}\n${child.stdout ?? ''}`;
    expect(child.status).toBe(0);
    expect(diagnostic.includes('CHILD_PROCESS')).toBe(true);
    expect(diagnostic.includes(TOKEN)).toBe(false);
    expect(readFileSync(join(stored, 'hosts.yml'), 'utf8')).toBe(HOSTS);
    expect(readdirSync(stored)).toEqual(['hosts.yml']);
  });

  it('isolates concurrent collector invocations in private config directories and cleans them up', async () => {
    const home = scratch();
    const stored = scratch();
    writeFileSync(join(stored, 'hosts.yml'), HOSTS);
    const log = join(scratch(), 'concurrent.jsonl');
    const barrier = scratch();
    const ghDir = scratch();
    const gh = join(ghDir, 'gh-fixture');
    writeFileSync(
      gh,
      `#!/bin/sh
stored=${JSON.stringify(stored)}
log=${JSON.stringify(log)}
barrier=${JSON.stringify(barrier)}
if [ "$1" = auth ] && [ "$2" = token ]; then
  case " $* " in
    *" --help "*|*" -h "*)
      printf '%s\\n' 'FLAGS' '      --no-refresh[=true|false]   Do not automatically refresh an expired token'
      exit 0
      ;;
  esac
  case " $* " in
    *" --no-refresh "*) ;;
    *) printf 'refresh-capable token read\\n' >&2; exit 1 ;;
  esac
  if [ ! -f "$GH_CONFIG_DIR/hosts.yml" ]; then
    printf 'missing staged hosts.yml\\n' >&2
    exit 1
  fi
  printf '%s\\n' ${JSON.stringify(TOKEN)}
  exit 0
fi
node -e 'const fs=require("fs");const dir=process.argv[1];const log=process.argv[2];const barrier=process.argv[3];const token=process.argv[4];const d=fs.lstatSync(dir);const hostsPath=dir+"/hosts.yml";const h=fs.lstatSync(hostsPath);const hosts=fs.readFileSync(hostsPath,"utf8");fs.writeFileSync(barrier+"/"+process.pid, "ready");const start=Date.now();while(fs.readdirSync(barrier).length<2 && Date.now()-start<5000){Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);}const again=fs.readFileSync(hostsPath,"utf8");fs.appendFileSync(log, JSON.stringify({dir,dirMode:d.mode&511,hostsMode:h.mode&511,hosts,stable:again===hosts,hasToken:hosts.includes(token)})+"\\n");' "$GH_CONFIG_DIR" "$log" "$barrier" ${JSON.stringify(TOKEN)}
printf '%s' '{"data":{}}'
`,
    );
    chmodSync(gh, 0o755);
    vi.stubEnv('HOME', home);
    vi.stubEnv('GH_CONFIG_DIR', stored);
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.stubEnv('WATCHMAN_GH_BIN', gh);
    resetEffortTools();
    await Promise.all([command('gh', QUERY, scratch()), command('gh', QUERY, scratch())]);
    const work = effortWorkDirectory()!;
    const records = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            dir: string;
            dirMode: number;
            hostsMode: number;
            hosts: string;
            stable: boolean;
            hasToken: boolean;
          },
      );
    expect(records).toHaveLength(2);
    expect(records[0]?.dir).not.toBe(records[1]?.dir);
    for (const record of records) {
      expect(record.dir.startsWith(`${work}/gh-`)).toBe(true);
      expect(record.dir).not.toBe(join(work, 'gh'));
      expect(record.dirMode).toBe(0o700);
      expect(record.hostsMode).toBe(0o600);
      expect(record.hasToken).toBe(true);
      expect(record.stable).toBe(true);
      expect(record.hosts).toContain(TOKEN);
      expect(existsSync(record.dir)).toBe(false);
    }
    expect(readdirSync(work).filter((name) => name.startsWith('gh-'))).toEqual([]);
    expect(readdirSync(join(work, 'gh'))).toEqual([]);
    expect(readFileSync(join(stored, 'hosts.yml'), 'utf8')).toBe(HOSTS);
    expect(readdirSync(stored)).toEqual(['hosts.yml']);
  });
});

describe('efforts work directory', () => {
  const dirs: string[] = [];
  afterEach(() => {
    fsFail.mkdir = false;
    fsFail.rm = false;
    resetEffortTools();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('returns null without throwing when creation fails partway and cleanup also fails', () => {
    resetEffortTools();
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'watchman-work-')));
    dirs.push(root);
    fsFail.mkdir = true;
    fsFail.rm = true;
    expect(() => effortWorkDirectory(root)).not.toThrow();
    expect(effortWorkDirectory(root)).toBeNull();
    // mkdtemp succeeded and the failed cleanup left the partial directory behind.
    expect(readdirSync(root).some((name) => name.startsWith('watchman-efforts-'))).toBe(true);
  });
});

describe('git binding for children that run git by name', () => {
  const dirs: string[] = [];
  const scratch = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'watchman-bind-')));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    vi.unstubAllEnvs();
    resetEffortTools();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // A real native binary whose name is not `git`, as a supported override may be: `echo`
  // stands in for the verified git, behind a link that is not called git either.
  const customGit = () => {
    const path = join(scratch(), 'git-2.99-custom');
    symlinkSync('/bin/echo', path);
    return path;
  };

  it('binds `git` to a WATCHMAN_GIT_BIN whose basename is not git, ahead of /usr/bin', () => {
    const override = customGit();
    const git = resolveTool('git', { env: { WATCHMAN_GIT_BIN: override }, known: () => [] });
    expect(git).toBe(realpathSync(override));
    expect(git!.endsWith('/git')).toBe(false);
    const root = scratch();
    const dir = bindGitForChildren(git!, root)!;
    expect(dir).toBeTruthy();
    expect(readdirSync(dir)).toEqual(['git']);
    expect(lstatSync(dir).mode & 0o077).toBe(0);
    expect(verifyGitBinding(dir, git!)).toBe(true);

    const env = childEnvironment('nen', { git }, { PATH: `/usr/bin${delimiter}/bin` }, dir);
    const path = env.PATH!.split(delimiter);
    expect(path[0]).toBe(dir);
    expect(path.indexOf('/usr/bin')).toBeGreaterThan(0);
    const out = execFileSync('/bin/sh', ['-c', 'command -v git; git bound-to-verified'], {
      env: env as NodeJS.ProcessEnv,
      encoding: 'utf8',
    });
    expect(out.trim().split('\n')).toEqual([join(dir, 'git'), 'bound-to-verified']);
  });

  it('notices a tampered binding and refuses an unbindable git', () => {
    const git = realpathSync(customGit());
    const dir = bindGitForChildren(git, scratch())!;
    chmodSync(join(dir, 'git'), 0o700);
    writeFileSync(join(dir, 'git'), '#!/bin/sh\nexec /usr/bin/git "$@"\n');
    expect(verifyGitBinding(dir, git)).toBe(false);
    expect(verifyGitBinding(dir, '/elsewhere/git')).toBe(false);
    expect(bindGitForChildren('relative/git', scratch())).toBeUndefined();
    expect(bindGitForChildren('/bad\nname/git', scratch())).toBeUndefined();
    expect(effortGitBinding({ git: null })).toBeNull();
  });

  it('accepts only a wrapper of mode 0500, so a child can always execute it', () => {
    const git = realpathSync(customGit());
    const dir = bindGitForChildren(git, scratch())!;
    const wrapper = join(dir, 'git');
    expect(lstatSync(wrapper).mode & 0o7777).toBe(0o500);
    expect(verifyGitBinding(dir, git)).toBe(true);
    // Without an execute bit a child's `git` lookup would fall through to /usr/bin/git.
    for (const mode of [0o400, 0o600, 0o700, 0o550, 0o505, 0o555]) {
      chmodSync(wrapper, mode);
      expect(verifyGitBinding(dir, git)).toBe(false);
    }
    chmodSync(wrapper, 0o500);
    expect(verifyGitBinding(dir, git)).toBe(true);
  });

  it('shares one binding across separately loaded copies of the module and never remakes it', async () => {
    vi.stubEnv('WATCHMAN_GIT_BIN', customGit());
    vi.stubEnv('WATCHMAN_NEN_BIN', customGit());
    resetEffortTools();
    // Two independent module instances, as Next's instrumentation and route bundles have.
    vi.resetModules();
    const instrumentation = await import('./runtime');
    vi.resetModules();
    const route = await import('./runtime');
    expect(route).not.toBe(instrumentation);
    expect(route.effortGitBinding).not.toBe(instrumentation.effortGitBinding);

    const dir = instrumentation.effortGitBinding(instrumentation.resolveEffortTools())!;
    expect(dir).toBeTruthy();
    expect(route.resolveEffortTools()).toBe(instrumentation.resolveEffortTools());
    expect(route.effortGitBinding()).toBe(dir);
    const work = instrumentation.effortWorkDirectory()!;
    expect(work).toBeTruthy();
    expect(route.effortWorkDirectory()).toBe(work);

    // Damaged: both copies fail closed, and neither removes or remakes the binding.
    chmodSync(join(dir, 'git'), 0o400);
    expect(instrumentation.effortGitBinding()).toBeNull();
    expect(route.effortGitBinding()).toBeNull();
    expect(existsSync(join(dir, 'git'))).toBe(true);
    const read = route.command('nen', ['phase', 'list', '--repo', '/x', '--json']);
    await expect(read).rejects.toThrow(/git could not be bound/);
    // Restoring the original file brings back the very same directory: nothing was rebuilt.
    chmodSync(join(dir, 'git'), 0o500);
    expect(route.effortGitBinding()).toBe(dir);
    expect(instrumentation.effortGitBinding()).toBe(dir);
  });

  it('keeps both private directories while running and removes them only at process exit', async () => {
    vi.stubEnv('WATCHMAN_GIT_BIN', customGit());
    resetEffortTools();
    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for('watchman.effort-tools.exit-cleanup')
    ];
    const realOnce = process.once.bind(process);
    const exitHooks: (() => void)[] = [];
    const once = vi.spyOn(process, 'once').mockImplementation(((
      event: string,
      listener: () => void,
    ) => {
      if (event !== 'exit') return realOnce(event, listener);
      exitHooks.push(listener);
      return process;
    }) as typeof process.once);
    try {
      vi.resetModules();
      const runtime = await import('./runtime');
      const dir = runtime.effortGitBinding(runtime.resolveEffortTools())!;
      const work = runtime.effortWorkDirectory()!;
      expect(dir).toBeTruthy();
      expect(work).toBeTruthy();
      // One hook per process, however many directories or module copies there are.
      expect(exitHooks).toHaveLength(1);
      expect(runtime.effortGitBinding()).toBe(dir);
      expect(existsSync(dir) && existsSync(work)).toBe(true);

      exitHooks[0]!();
      expect(existsSync(dir)).toBe(false);
      expect(existsSync(work)).toBe(false);
    } finally {
      once.mockRestore();
    }
  });

  it('declines nen collection when git cannot be bound', async () => {
    vi.stubEnv('WATCHMAN_GIT_BIN', join(scratch(), 'missing-git'));
    vi.stubEnv('WATCHMAN_NEN_BIN', customGit());
    resetEffortTools();
    expect(resolveEffortTools().git).toBeNull();
    await expect(command('nen', ['phase', 'list', '--repo', '/x', '--json'])).rejects.toThrow(
      /git could not be bound/,
    );
  });
});

describe('git trace targets', () => {
  const git = resolveTool('git');
  let home = '';
  afterEach(() => {
    vi.unstubAllEnvs();
    resetEffortTools();
    if (home) rmSync(home, { recursive: true, force: true });
  });

  it.runIf(!!git)(
    'writes no Trace2 or legacy trace file, directly or from a git nested under nen',
    async () => {
      home = realpathSync(mkdtempSync(join(tmpdir(), 'watchman-trace-')));
      const repo = join(home, 'repo');
      mkdirSync(repo);
      const plain = {
        NODE_ENV: 'test',
        HOME: home,
        PATH: '/usr/bin:/bin',
        GIT_TRACE2: '0',
      } as const;
      execFileSync(git!, ['init', '-q'], { cwd: repo, env: plain });
      const traces = join(home, 'traces');
      mkdirSync(traces);
      writeFileSync(
        join(home, '.gitconfig'),
        ['[trace2]', 'normal', 'event', 'perf']
          .map((kind, i) => (i ? `\t${kind}Target = ${join(traces, kind)}` : kind))
          .join('\n') + '\n',
      );
      // Control: the configured targets are honoured by an unprotected git.
      execFileSync(git!, ['rev-parse', '--git-dir'], {
        cwd: repo,
        env: { NODE_ENV: 'test', HOME: home, PATH: '/usr/bin:/bin' },
      });
      expect(readdirSync(traces).length).toBeGreaterThan(0);
      rmSync(traces, { recursive: true });
      mkdirSync(traces);

      vi.stubEnv('HOME', home);
      vi.stubEnv('WATCHMAN_GIT_BIN', git!);
      vi.stubEnv('GIT_TRACE', join(traces, 'legacy'));
      vi.stubEnv('GIT_TRACE2_EVENT', join(traces, 'env-event'));
      resetEffortTools();
      await command('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], repo);
      const tools = resolveEffortTools();
      const binding = effortGitBinding(tools);
      expect(binding).toBeTruthy();
      execFileSync('/bin/sh', ['-c', 'git rev-parse --git-dir'], {
        cwd: repo,
        env: childEnvironment('nen', tools, process.env, binding) as NodeJS.ProcessEnv,
      });
      expect(readdirSync(traces)).toEqual([]);
    },
  );
});

describe('structured metadata allowlists', () => {
  // A synthetic secret assembled at runtime; it must never survive any allowlist.
  const SECRET = ['gh', 'p_', 'Synthetic', 'Secret', '0123456789', 'abcdefghij'].join('');

  it.each([
    'claude-opus-4-5',
    'claude-sonnet-4-5-20250929',
    'gpt-5.1-codex-max',
    'o3',
    'o4-mini',
    'opus',
    'codex',
    'claude-opus-5-6',
    'claude-3-5-sonnet-20241022',
    'gpt-5.1-codex',
    'gemini-2.5-pro',
    'grok-4-fast',
    'opus[1m]',
    'claude-sonnet-4-5[1m]',
    'gpt-5.5',
    'gpt-5.4',
    'gpt-5.4-mini',
    'gpt-5.4-nano',
    'gpt-5.3-codex',
    'gpt-5.3-codex-spark',
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
    'gpt-6-sol',
    'gpt-6-luna',
    'gpt-6-astra',
    'gpt-6.1-sol',
    'gpt-6.1-terra',
    'gpt-6.2-sol',
    'gpt-6.2-astra',
    'gpt-6.3-astra',
    'astra',
    'sol',
    'terra',
    'luna',
    'claude-opus-5',
    'claude-opus-5-5',
    'claude-opus-5-5-low',
    'claude-opus-5-5-medium',
    'claude-opus-5-5-high',
    'claude-opus-4-8',
    'claude-opus-4-7',
    'claude-sonnet-5',
    'claude-sonnet-5-5',
    'claude-sonnet-5-5-low',
    'claude-sonnet-5-5-medium',
    'claude-sonnet-5-5-high',
    'claude-fable-5',
    'claude-fable-5-1',
    'claude-fable-5-2',
    'claude-sonnet-5-5[1m]',
    'gemini-3.1-pro',
    'gemini-3.5-flash',
    'gemini-3.8-flash',
    'gemini-4-neon',
    'gemini-4-neon-low',
    'gemini-4-neon-medium',
    'gemini-4-neon-high',
    'gemini-4-neon-xhigh',
    'gemini-4-carbon',
    'gemini-4-carbon-low',
    'gemini-4-carbon-medium',
    'gemini-4-carbon-high',
    'gemini-4-hydrogen',
    'gemini-4-hydrogen-low',
    'gemini-4-hydrogen-medium',
    'gemini-4-hydrogen-high',
    'gemini-4-hydrogen-xhigh',
    'gemini-4-argon',
    'gemini-helium',
    'gemini-helium-low',
    'gemini-helium-medium',
    'gemini-helium-high',
    'gemini-helium-xhigh',
    'gemini-pro-orchestrator',
    'gemini-pro-orchestrator-neon',
    'grok-4.5',
    'grok-4.6',
    'grok-4.7',
    'grok',
    'composer',
    'composer-2.5',
  ])('keeps the model %s', (model) => expect(modelName(model)).toBe(model));

  it.each([
    SECRET,
    `claude-${SECRET}`,
    `claude-opus token=${SECRET}`,
    `gpt-${['AK', 'IA'].join('')}${'Q'.repeat(16)}`,
    '/Users/someone/model',
    'x'.repeat(61),
    // Syntax-shaped but free text: only known variant words and numbers may follow a family.
    'claude-nightjar-acquisition',
    'gpt-5-project-falcon',
    'gemini-secretplan',
    'llama-3',
    'grok-4-codename',
    // Pattern-shaped but invented: versions and date stamps are no longer free components.
    'claude-opus-9-9',
    'claude-opus-4-5-20991231',
    'claude-sonnet-4-5-12345678',
    'gpt-5.1-codex-2099-01-01',
    'gpt-77',
    'o9-mini',
    'gemini-9.9-pro',
    'grok-9-fast',
    'gpt-5[1m]',
    'gpt-5.5-project-falcon',
    'gpt-6.3-astra-secret',
    'gpt-5.5[1m]',
    'claude-opus-5-project',
    'claude-fable-5-9',
    'gemini-4-neon-secret',
    'gemini-helium-codename',
    'grok-4.7-codename',
    'composer-2.5-secret',
    'sol-secret',
    42,
  ])('omits the model %j', (model) => expect(modelName(model)).toBeUndefined());

  it('accepts only known effort levels and surfaces', () => {
    expect(effortLevel('High')).toBe('high');
    expect(effortLevel('xhigh')).toBe('xhigh');
    expect(effortLevel(SECRET)).toBeUndefined();
    expect(effortLevel('high please')).toBeUndefined();
    expect(surfaceName('codex')).toBe('codex');
    expect(surfaceName('claude-code')).toBe('claude-code');
    expect(surfaceName(SECRET)).toBeUndefined();
    expect(surfaceName(`codex ${SECRET}`)).toBeUndefined();
  });
});

describe('bounded reads with a post-open identity check', () => {
  it('reads only when the opened descriptor is the file the caller re-vetted after opening', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'watchman-identity-')));
    try {
      const log = join(dir, 'session.jsonl');
      const other = join(dir, 'elsewhere.jsonl');
      writeFileSync(log, '{"ok":true}\n');
      writeFileSync(other, '{"other":true}\n');
      const same = async () => lstatSync(log);
      // A swapped directory makes the re-vetted path resolve to a different inode…
      const swapped = async () => lstatSync(other);
      // …or fail the caller's directory check outright.
      const refused = async () => undefined;
      expect(await boundedText(log, 1024, true, same)).toBe('{"ok":true}\n');
      expect(await boundedText(log, 1024, true, swapped)).toBe('');
      expect(await boundedText(log, 1024, true, refused)).toBe('');
      expect(await boundedText(log, 1024, true)).toBe('{"ok":true}\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('direct reads that refuse a swapped or escaping ancestor', () => {
  const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), 'watchman-ancestor-')));

  it('reads a legitimate canonical file and lists its direct directory', async () => {
    const dir = scratch();
    try {
      const nested = join(dir, 'sessions', 'day');
      mkdirSync(nested, { recursive: true });
      const log = join(nested, 'session.jsonl');
      writeFileSync(log, '{"ok":true}\n');
      expect(await directDirectory(nested)).toBe(true);
      expect(await directFile(log)).toMatchObject({ size: 12 });
      expect(await boundedText(log, 1024, true)).toBe('{"ok":true}\n');
      const listed = await openDirectDirectory(nested);
      expect(listed).toBeTruthy();
      try {
        expect((await listed!.readdir()).map((entry) => entry.name)).toEqual(['session.jsonl']);
        expect(await listed!.lstat('session.jsonl')).toMatchObject({ size: 12 });
      } finally {
        await listed!.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a file reached through a symlinked ancestor', async () => {
    const dir = scratch();
    try {
      const real = join(dir, 'real', 'day');
      mkdirSync(real, { recursive: true });
      writeFileSync(join(real, 'session.jsonl'), '{"ok":true}\n');
      mkdirSync(join(dir, 'decoy', 'day'), { recursive: true });
      writeFileSync(join(dir, 'decoy', 'day', 'session.jsonl'), '{"secret":true}\n');
      symlinkSync(join(dir, 'decoy'), join(dir, 'sessions'));
      const escaped = join(dir, 'sessions', 'day', 'session.jsonl');
      expect(await directDirectory(join(dir, 'sessions'))).toBe(false);
      expect(await directDirectory(join(dir, 'sessions', 'day'))).toBe(false);
      expect(await directFile(escaped)).toBeUndefined();
      expect(await boundedText(escaped, 1024, true)).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a file whose ancestor was swapped for a directory outside the root', async () => {
    const dir = scratch();
    try {
      const nested = join(dir, 'home', 'sessions', 'day');
      mkdirSync(nested, { recursive: true });
      const log = join(nested, 'session.jsonl');
      writeFileSync(log, '{"ok":true}\n');
      const outside = join(dir, 'outside', 'day');
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, 'session.jsonl'), '{"escaped":true}\n');
      renameSync(join(dir, 'home', 'sessions'), join(dir, 'home', 'sessions.moved'));
      symlinkSync(join(dir, 'outside'), join(dir, 'home', 'sessions'));
      expect(await directFile(log)).toBeUndefined();
      expect(await boundedText(log, 1024, true)).toBe('');
      expect(await boundedText(log, 1024, true)).not.toContain('escaped');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never returns bytes from an ancestor swapped between the identity check and the open', async () => {
    const dir = scratch();
    try {
      const nested = join(dir, 'root', 'sessions');
      mkdirSync(nested, { recursive: true });
      const log = join(nested, 'session.jsonl');
      writeFileSync(log, '{"ok":true}\n');
      const decoy = join(dir, 'decoy');
      mkdirSync(decoy);
      writeFileSync(join(decoy, 'session.jsonl'), '{"decoy":true}\n');
      expect(await directFile(log)).toBeTruthy();
      renameSync(nested, `${nested}.moved`);
      symlinkSync(decoy, nested);
      const text = await boundedText(log, 1024, true, () => directFile(log));
      expect(text).toBe('');
      expect(text).not.toContain('decoy');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps directory listing and child metadata from following an ancestor swap', async () => {
    const dir = scratch();
    try {
      const nested = join(dir, 'home', 'sessions');
      mkdirSync(nested, { recursive: true });
      writeFileSync(join(nested, 'session.jsonl'), '{"ok":true}\n');
      const outside = join(dir, 'outside');
      mkdirSync(outside);
      writeFileSync(join(outside, 'decoy.jsonl'), '{"escaped":true}\n');
      const opened = await openDirectDirectory(nested);
      expect(opened).toBeTruthy();
      try {
        expect((await opened!.readdir()).map((entry) => entry.name)).toEqual(['session.jsonl']);
        renameSync(nested, `${nested}.moved`);
        symlinkSync(outside, nested);
        const names = (await opened!.readdir()).map((entry) => entry.name).sort();
        expect(names).not.toContain('decoy.jsonl');
        expect(await opened!.lstat('decoy.jsonl')).toBeUndefined();
        if (process.platform === 'linux') {
          // `/proc/self/fd` stays bound to the verified inode after the pathname is swapped.
          expect(names).toEqual(['session.jsonl']);
          expect(await opened!.lstat('session.jsonl')).toMatchObject({ size: 12 });
        } else {
          // Darwin refuses the swapped pathname with `O_NOFOLLOW_ANY` instead of rebuilding it.
          expect(names).toEqual([]);
          expect(await opened!.lstat('session.jsonl')).toBeUndefined();
        }
        expect(await directDirectory(nested)).toBe(false);
        expect(await directFile(join(nested, 'session.jsonl'))).toBeUndefined();
      } finally {
        await opened!.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never returns decoy bytes while an ancestor is swapped concurrently with the read', async () => {
    const dir = scratch();
    const sessions = join(dir, 'home', 'sessions');
    const moved = `${sessions}.moved`;
    const outside = join(dir, 'outside');
    const log = join(sessions, 'session.jsonl');
    const restore = () => {
      try {
        unlinkSync(sessions);
      } catch {
        /* the pathname may already be the real directory */
      }
      try {
        renameSync(moved, sessions);
      } catch {
        /* the swap may not have landed */
      }
    };
    try {
      mkdirSync(sessions, { recursive: true });
      writeFileSync(log, '{"ok":true}\n');
      mkdirSync(outside);
      writeFileSync(join(outside, 'session.jsonl'), '{"escaped":true}\n');
      let racing = true;
      const racer = (async () => {
        while (racing) {
          try {
            renameSync(sessions, moved);
            symlinkSync(outside, sessions);
          } catch {
            restore();
          }
          await new Promise((resolve) => setImmediate(resolve));
          restore();
          await new Promise((resolve) => setImmediate(resolve));
        }
      })();
      try {
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const text = await boundedText(log, 1024, true);
          expect(text === '' || text === '{"ok":true}\n').toBe(true);
          expect(text).not.toContain('escaped');
        }
      } finally {
        racing = false;
        await racer;
        restore();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still stats a direct file that is not readable', async () => {
    const dir = scratch();
    try {
      const nested = join(dir, 'conversations');
      mkdirSync(nested);
      const db = join(nested, 'session.db');
      writeFileSync(db, 'private database');
      chmodSync(db, 0);
      try {
        expect(await directFile(db)).toMatchObject({ size: 16 });
      } finally {
        chmodSync(db, 0o644);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stats an unreadable direct file and still rejects a swapped ancestor symlink', async () => {
    const dir = scratch();
    try {
      const nested = join(dir, 'conversations');
      mkdirSync(nested);
      const db = join(nested, 'session.db');
      writeFileSync(db, 'private database');
      chmodSync(db, 0);
      const outside = join(dir, 'outside');
      mkdirSync(outside);
      const decoy = join(outside, 'session.db');
      writeFileSync(decoy, 'escaped database');
      chmodSync(decoy, 0);
      try {
        expect(await directFile(db)).toMatchObject({ size: 16 });
        expect(await directFile(decoy)).toMatchObject({ size: 16 });
        renameSync(nested, `${nested}.moved`);
        symlinkSync(outside, nested);
        expect(await directFile(db)).toBeUndefined();
        expect(await directDirectory(nested)).toBe(false);
      } finally {
        try {
          chmodSync(db, 0o644);
        } catch {
          /* the original pathname may now be the decoy symlink */
        }
        try {
          chmodSync(join(`${nested}.moved`, 'session.db'), 0o644);
        } catch {
          /* the swap may not have landed */
        }
        chmodSync(decoy, 0o644);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'darwin')(
    'never reconstructs a /.vol path and rejects an ancestor swap at open with ELOOP',
    async () => {
      const dir = scratch();
      try {
        const nested = join(dir, 'home', 'sessions');
        mkdirSync(nested, { recursive: true });
        const log = join(nested, 'session.jsonl');
        writeFileSync(log, '{"ok":true}\n');
        const outside = join(dir, 'outside');
        mkdirSync(outside);
        writeFileSync(join(outside, 'session.jsonl'), '{"escaped":true}\n');
        const source = readFileSync(new URL('./runtime.ts', import.meta.url), 'utf8');
        expect(source).not.toContain('/.vol/');
        fsCalls.paths.length = 0;
        fsCalls.opens.length = 0;
        const opened = await openDirectDirectory(nested);
        expect(opened).toBeTruthy();
        try {
          expect((await opened!.readdir()).map((entry) => entry.name)).toEqual(['session.jsonl']);
          expect(await opened!.lstat('session.jsonl')).toMatchObject({ size: 12 });
        } finally {
          await opened!.close();
        }
        expect(fsCalls.paths.some((path) => path.includes('/.vol/'))).toBe(false);
        expect(fsCalls.opens.some((entry) => entry.path.includes('/.vol/'))).toBe(false);
        expect(
          fsCalls.opens
            .filter((entry) => entry.ok)
            .every((entry) => typeof entry.flags === 'number' && (entry.flags & 0x20000000) !== 0),
        ).toBe(true);

        fsCalls.paths.length = 0;
        fsCalls.opens.length = 0;
        renameSync(nested, `${nested}.moved`);
        symlinkSync(outside, nested);
        expect(await openDirectDirectory(nested)).toBeUndefined();
        expect(await directFile(log)).toBeUndefined();
        expect(await boundedText(log, 1024, true)).toBe('');
        expect(fsCalls.paths.some((path) => path.includes('/.vol/'))).toBe(false);
        expect(fsCalls.opens.some((entry) => entry.path.includes('/.vol/'))).toBe(false);
        const swappedOpens = fsCalls.opens.filter(
          (entry) => entry.path === nested || entry.path === log,
        );
        expect(swappedOpens.length).toBeGreaterThan(0);
        expect(
          swappedOpens.every(
            (entry) =>
              entry.ok === false &&
              entry.code === 'ELOOP' &&
              typeof entry.flags === 'number' &&
              (entry.flags & 0x20000000) !== 0,
          ),
        ).toBe(true);
        expect(
          fsCalls.opens.filter(
            (entry) => entry.ok && (entry.path === nested || entry.path.startsWith(`${outside}/`)),
          ),
        ).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'darwin')(
    'retries the Darwin ancestor probe after a transient EMFILE instead of disabling verified reads',
    async () => {
      const dir = scratch();
      try {
        const log = join(dir, 'session.jsonl');
        writeFileSync(log, '{"ok":true}\n');
        resetDirectPathState();
        fsFail.probeEmfile = true;
        await expect(directFile(log)).rejects.toMatchObject({ code: 'EMFILE' });
        await expect(boundedText(log, 1024, true)).rejects.toMatchObject({ code: 'EMFILE' });
        fsFail.probeEmfile = false;
        expect(await directFile(log)).toMatchObject({ size: 12 });
        expect(await boundedText(log, 1024, true)).toBe('{"ok":true}\n');
      } finally {
        fsFail.probeEmfile = false;
        resetDirectPathState();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
