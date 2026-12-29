import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertReadOnlyCommand,
  boundedText,
  childEnvironment,
  effortLevel,
  isFullObjectId,
  isXcrunShim,
  modelName,
  realExecutable,
  resolveTool,
  surfaceName,
} from './runtime';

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
  const binary = (dir: string, name: string, body: string, mode = 0o755) => {
    const path = join(dir, name);
    writeFileSync(path, body);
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

  it('returns nothing when only shims exist', () => {
    const dir = scratch();
    binary(dir, 'git', 'libxcselect');
    expect(resolveTool('git', { env: { PATH: dir }, platform: 'linux', known: () => [] })).toBe(
      undefined,
    );
  });

  it('puts the real git first on a child PATH and pins pagers and prompts off', () => {
    const env = childEnvironment(
      'nen',
      { git: '/opt/real/bin/git', nen: '/opt/nen/bin/nen' },
      { PATH: '/usr/bin:/opt/real/bin:relative', HOME: '/home/u', GH_TOKEN: 'not-for-nen' },
    );
    expect(env.PATH).toBe('/opt/real/bin:/usr/bin');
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

describe('structured metadata allowlists', () => {
  // A synthetic secret assembled at runtime; it must never survive any allowlist.
  const SECRET = ['gh', 'p_', 'Synthetic', 'Secret', '0123456789', 'abcdefghij'].join('');

  it.each([
    'claude-opus-4-5',
    'claude-sonnet-4-5-20250929',
    'gpt-5.1-codex-max',
    'o3',
    'opus',
    'codex',
  ])('keeps the model %s', (model) => expect(modelName(model)).toBe(model));

  it.each([
    SECRET,
    `claude-${SECRET}`,
    `claude-opus token=${SECRET}`,
    `gpt-${['AK', 'IA'].join('')}${'Q'.repeat(16)}`,
    '/Users/someone/model',
    'x'.repeat(61),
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
