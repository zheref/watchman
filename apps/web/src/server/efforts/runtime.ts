import 'server-only';

import { execFile } from 'node:child_process';
import {
  accessSync,
  closeSync,
  constants,
  chmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { lstat, open, readdir, type FileHandle } from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export type EffortTool = 'gh' | 'git' | 'nen';
/** A plain environment map; Next's `ProcessEnv` typing would demand NODE_ENV on every map. */
export type ToolEnv = Readonly<Record<string, string | undefined>>;
export type EffortCommand = (tool: EffortTool, args: string[], cwd?: string) => Promise<string>;

/** Explicit per-tool overrides; when set, the named binary must be real or the tool is refused. */
export const TOOL_OVERRIDES: Readonly<Record<EffortTool, string>> = {
  git: 'WATCHMAN_GIT_BIN',
  gh: 'WATCHMAN_GH_BIN',
  nen: 'WATCHMAN_NEN_BIN',
};

/** Known real install locations, tried before PATH so a shim earlier on PATH never wins. */
export function knownToolLocations(tool: EffortTool, home: string | undefined): string[] {
  if (tool === 'git')
    return [
      '/Library/Developer/CommandLineTools/usr/bin/git',
      '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
      '/opt/homebrew/bin/git',
      '/usr/local/bin/git',
    ];
  if (tool === 'gh') return ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'];
  return home && isAbsolute(home) ? [join(home, '.local', 'bin', 'nen')] : [];
}

/**
 * True for Apple's xcode-select developer-tool shims. On macOS `/usr/bin/git` (and every other
 * developer tool in `/usr/bin`) is a stub linked against libxcselect that launches xcrun, which
 * can run xcodebuild and create an `xcrun_db` cache file — a write no Efforts read may cause.
 * The file is only read, never executed.
 */
export function isXcrunShim(path: string, platform: NodeJS.Platform = process.platform): boolean {
  const real = realpathSync(path);
  if (platform === 'darwin' && dirname(real) === '/usr/bin') return true;
  const fd = openSync(real, constants.O_RDONLY);
  try {
    // Mach-O load commands (dylib names) sit at the front of the first slice.
    const head = Buffer.alloc(1024 * 1024);
    const bytesRead = readSync(fd, head, 0, head.length, 0);
    return head.subarray(0, bytesRead).includes('libxcselect');
  } finally {
    closeSync(fd);
  }
}

/** Mach-O (thin, either byte order, 32/64-bit), universal (fat) and ELF magic numbers. */
const NATIVE_MAGIC = [
  0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0x7f454c46,
];

/**
 * True when the file is a native executable image rather than an interpreted wrapper. A `#!`
 * script (or any other text) could itself run `git` by name and reach the xcrun shim, so only a
 * compiled binary is ever accepted as a collector tool. The file is only read, never executed.
 */
export function isNativeExecutable(path: string): boolean {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    const head = Buffer.alloc(4);
    return readSync(fd, head, 0, 4, 0) === 4 && NATIVE_MAGIC.includes(head.readUInt32BE(0));
  } finally {
    closeSync(fd);
  }
}

/**
 * The candidate's real path when it is an absolute, executable regular file and not a shim.
 * With `native` (always, for git), scripts and other interpreted wrappers are refused too: a
 * wrapper could run `git` by name, or `/usr/bin/git`, and reach the shim itself.
 */
export function realExecutable(
  candidate: string,
  platform: NodeJS.Platform = process.platform,
  native = false,
): string | undefined {
  if (!candidate || !isAbsolute(candidate)) return undefined;
  try {
    const real = realpathSync(candidate);
    if (!statSync(real).isFile()) return undefined;
    accessSync(real, constants.X_OK);
    if (native && !isNativeExecutable(real)) return undefined;
    return isXcrunShim(real, platform) ? undefined : real;
  } catch {
    return undefined;
  }
}

export interface ToolResolutionOptions {
  env?: ToolEnv;
  platform?: NodeJS.Platform;
  known?: (tool: EffortTool, home: string | undefined) => string[];
}

/**
 * Resolve one collector tool to an absolute real binary, never by bare name. Order: explicit
 * override (which must be real — an invalid override refuses the tool rather than falling back),
 * known install locations, then PATH with shims skipped. git must be a native binary.
 */
export function resolveTool(
  tool: EffortTool,
  {
    env = process.env,
    platform = process.platform,
    known = knownToolLocations,
  }: ToolResolutionOptions = {},
): string | undefined {
  const native = tool === 'git';
  const override = env[TOOL_OVERRIDES[tool]];
  if (override) return realExecutable(override, platform, native);
  const fromPath = (env.PATH ?? '')
    .split(delimiter)
    .filter((entry) => isAbsolute(entry))
    .map((entry) => join(entry, tool));
  for (const candidate of [...known(tool, env.HOME), ...fromPath]) {
    const real = realExecutable(candidate, platform, native);
    if (real) return real;
  }
  return undefined;
}

export type EffortTools = Readonly<Partial<Record<EffortTool, string | null>>>;

/**
 * The collector's process-wide tool state. Next bundles instrumentation and each API route
 * separately, so module-level variables would exist once per bundle; the state lives instead
 * in one `globalThis` slot under a registered symbol, which every copy of this module shares.
 * Each value is computed once and never deleted or rebuilt: a binding that later fails its
 * check makes its tool unavailable (fail closed) rather than being recreated.
 */
interface EffortToolState {
  tools: Partial<Record<EffortTool, string | null>>;
  /** The git binding, keyed by the git it was made for; `dir` null when it could not be made. */
  git?: { git: string; dir: string | null };
  /** A private 0700 directory: nen's working directory, and the parent of gh's config dir. */
  work?: string | null;
  /** Cached `gh auth token --no-refresh` capability for one resolved binary. */
  ghNoRefresh?: { binary: string; supported: boolean };
}

const STATE = Symbol.for('watchman.effort-tools');
const EXIT_CLEANUP = Symbol.for('watchman.effort-tools.exit-cleanup');

function toolState(): EffortToolState {
  const scope = globalThis as typeof globalThis & { [STATE]?: EffortToolState };
  return (scope[STATE] ??= { tools: {} });
}

/**
 * Remove the process's private directories when it exits, never earlier: while it runs, the
 * binding is never removed or remade (fail closed). Registered once per process, shared across
 * bundles, and it reads whatever state is current at exit.
 */
function removeDirectoriesOnExit(): void {
  const scope = globalThis as typeof globalThis & { [EXIT_CLEANUP]?: true };
  if (scope[EXIT_CLEANUP]) return;
  scope[EXIT_CLEANUP] = true;
  process.once('exit', () => {
    const state = (globalThis as typeof globalThis & { [STATE]?: EffortToolState })[STATE];
    for (const dir of [state?.git?.dir, state?.work])
      if (dir)
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best effort at exit; nothing else to do.
        }
  });
}

/** Resolve (once) every collector tool; called at server start, before any request is handled. */
export function resolveEffortTools(): EffortTools {
  const { tools } = toolState();
  for (const tool of ['git', 'gh', 'nen'] as const)
    if (!(tool in tools)) tools[tool] = resolveTool(tool) ?? null;
  return tools;
}

/** Test seam only: forget the process-wide state and remove the directories it created. */
export function resetEffortTools(): void {
  const scope = globalThis as typeof globalThis & { [STATE]?: EffortToolState };
  const state = scope[STATE];
  for (const dir of [state?.git?.dir, state?.work])
    if (dir) rmSync(dir, { recursive: true, force: true });
  delete scope[STATE];
}

/** True when `dir` is a real directory owned by this process and closed to everyone else. */
function privateDirectory(dir: string): boolean {
  try {
    const uid = process.getuid?.();
    const info = lstatSync(dir);
    const owned = uid === undefined || info.uid === uid;
    return info.isDirectory() && owned && (info.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

/**
 * The (once per process) trusted working directory for collector children: a private 0700
 * directory this process created, so no checkout's configuration (for nen's Bun runtime, a
 * `bunfig.toml` preload) can be picked up from it. Null when it is missing or no longer private.
 */
export function effortWorkDirectory(root: string = tmpdir()): string | null {
  const state = toolState();
  if (state.work === undefined) {
    let made: string | undefined;
    try {
      made = realpathSync(mkdtempSync(join(root, 'watchman-efforts-')));
      mkdirSync(join(made, 'gh'), { mode: 0o700 });
      state.work = made;
      removeDirectoriesOnExit();
    } catch {
      if (made)
        try {
          rmSync(made, { recursive: true, force: true });
        } catch {
          // Best effort: a leftover directory must not abort dashboard startup.
        }
      state.work = null;
    }
  }
  const dir = state.work;
  return dir && privateDirectory(dir) && privateDirectory(join(dir, 'gh')) ? dir : null;
}

function quoteForShell(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function gitWrapper(git: string): string {
  return `#!/bin/sh\nexec ${quoteForShell(git)} "$@"\n`;
}

/**
 * Bind the name `git`, for children that run it by name (nen, gh), to the one verified git.
 *
 * A private directory (mode 0700, owned by this process) receives a single file literally named
 * `git` that `exec`s the verified binary by absolute path, so whatever WATCHMAN_GIT_BIN's file is
 * called, a child's `git` lookup lands on that binary and never on `/usr/bin/git`. A wrapper,
 * not a symlink or hard link: Apple's git derives its exec-path from the path it was started by,
 * and through a link it looks inside the selected Xcode instead. The binding is re-verified
 * (owner, mode, type, bytes) before use; undefined means it could not be established, and the
 * caller must then not run a child that would look `git` up by name.
 */
export function bindGitForChildren(git: string, root: string = tmpdir()): string | undefined {
  if (!isAbsolute(git) || /[\0\n\r]/.test(git)) return undefined;
  let dir: string | undefined;
  try {
    // The wrapper's interpreter must itself be a real binary, never a shim.
    if (!realExecutable('/bin/sh', process.platform, true)) return undefined;
    dir = realpathSync(mkdtempSync(join(root, 'watchman-git-')));
    const path = join(dir, 'git');
    writeFileSync(path, gitWrapper(git), { flag: 'wx', mode: 0o500 });
    // The umask may have cleared bits from the creation mode; the verifier demands exactly 0500.
    chmodSync(path, 0o500);
    if (verifyGitBinding(dir, git)) return dir;
  } catch {
    // Fall through: the binding is refused and nothing is left behind.
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
  return undefined;
}

/**
 * True when `dir` is still exactly the private binding made for `git`. The wrapper must be
 * mode 0500 — owner read and execute, nothing else: a wrapper a child cannot execute would make
 * its `git` lookup fall through to the next PATH entry, which may be `/usr/bin/git`.
 */
export function verifyGitBinding(dir: string, git: string): boolean {
  try {
    const uid = process.getuid?.();
    const file = lstatSync(join(dir, 'git'));
    return (
      privateDirectory(dir) &&
      file.isFile() &&
      (uid === undefined || file.uid === uid) &&
      (file.mode & 0o7777) === 0o500 &&
      readFileSync(join(dir, 'git'), 'utf8') === gitWrapper(git)
    );
  } catch {
    return false;
  }
}

/**
 * The process-wide git binding directory for the resolved git, made at most once and never
 * removed or remade; null when it could not be made or no longer verifies (fail closed).
 */
export function effortGitBinding(tools: EffortTools = resolveEffortTools()): string | null {
  const git = tools.git;
  if (!git) return null;
  const state = toolState();
  if (!state.git) {
    state.git = { git, dir: bindGitForChildren(git) ?? null };
    if (state.git.dir) removeDirectoriesOnExit();
  }
  const { git: bound, dir } = state.git;
  return bound === git && dir && verifyGitBinding(dir, git) ? dir : null;
}

/**
 * Trace targets disabled for every git a collector read starts, directly or nested under nen or
 * gh. The environment wins over system and global `trace2.*Target` settings, and the legacy
 * GIT_TRACE* variables are pinned off too, so an ordinary read never creates or appends a file.
 */
export const GIT_TRACE_OFF: Readonly<Record<string, string>> = {
  GIT_TRACE: '0',
  GIT_TRACE2: '0',
  GIT_TRACE2_EVENT: '0',
  GIT_TRACE2_PERF: '0',
  GIT_TRACE_PACKET: '0',
  GIT_TRACE_PACKFILE: '0',
  GIT_TRACE_PACK_ACCESS: '0',
  GIT_TRACE_PERFORMANCE: '0',
  GIT_TRACE_SETUP: '0',
  GIT_TRACE_SHALLOW: '0',
  GIT_TRACE_CURL: '0',
  GIT_TRACE_REFS: '0',
  GIT_TRACE_FSMONITOR: '0',
};

/**
 * gh resolves a relative GH_CONFIG_DIR against its own cwd. Collector gh starts in a private
 * work directory, so a relative stored-login path must be made absolute against the process
 * cwd first. Undefined, empty and whitespace-only values keep the existing pass-through.
 */
export function storedGhConfigDir(
  configDir: string | undefined,
  cwd: string = process.cwd(),
): string | undefined {
  if (configDir === undefined || configDir.trim() === '') return configDir;
  return isAbsolute(configDir) ? configDir : resolve(cwd, configDir);
}

/**
 * Directory gh itself would read the stored login from: GH_CONFIG_DIR, then XDG_CONFIG_HOME/gh,
 * then HOME/.config/gh. Relative values are resolved against the process cwd, as in #31.
 */
export function storedGhLoginDir(
  env: ToolEnv = process.env,
  cwd: string = process.cwd(),
): string | undefined {
  const configured = env.GH_CONFIG_DIR;
  if (configured !== undefined && configured.trim() !== '')
    return storedGhConfigDir(configured, cwd);
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg !== undefined && xdg.trim() !== '') {
    const dir = join(xdg, 'gh');
    return isAbsolute(dir) ? dir : resolve(cwd, dir);
  }
  return env.HOME && isAbsolute(env.HOME) ? join(env.HOME, '.config', 'gh') : undefined;
}

/** True when the server environment already carries a GitHub token for collector gh. */
export function environmentGhToken(env: ToolEnv): boolean {
  return Boolean(env.GH_TOKEN || env.GITHUB_TOKEN);
}

const GH_CONFIG_FILE_LIMIT = 64 * 1024;
const GH_TOKEN_LIMIT = 4096;
const GH_HELP_LIMIT = 64 * 1024;

/**
 * Stored-login collection needs `gh auth token --no-refresh`, added in GitHub CLI 2.103.0.
 * Older CLIs must not fall back to a refresh-capable read of the stored config.
 */
export const GH_STORED_LOGIN_UNSUPPORTED =
  'GitHub CLI 2.103.0 or later is required to read the stored login without refreshing it';

interface RegularFile {
  data: Buffer;
  dev: number;
  ino: number;
}

interface StoredGhSnapshot {
  dir: string;
  dev: number;
  ino: number;
  hosts: Buffer;
  config?: Buffer;
}

function sameIdentity(
  info: { dev: number; ino: number },
  expected: { dev: number; ino: number },
): boolean {
  return info.dev === expected.dev && info.ino === expected.ino;
}

/**
 * Read a stored gh config file only when it is a regular file, never through a symlink.
 * The bytes stay in memory for a private staging copy; they are never logged.
 */
function readRegularFile(path: string, limit: number): RegularFile | undefined {
  let fd: number | undefined;
  try {
    const listed = lstatSync(path);
    if (!listed.isFile()) return undefined;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > limit || !sameIdentity(info, listed)) return undefined;
    const data = Buffer.alloc(info.size);
    const bytesRead = readSync(fd, data, 0, info.size, 0);
    if (bytesRead !== info.size) return undefined;
    const after = fstatSync(fd);
    if (!after.isFile() || after.size !== info.size || !sameIdentity(after, info)) return undefined;
    return { data: data.subarray(0, bytesRead), dev: info.dev, ino: info.ino };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function usableGhToken(stdout: string): string | undefined {
  const token = stdout.trim();
  if (!token || token.length > GH_TOKEN_LIMIT || /[\s\0]/.test(token)) return undefined;
  if (token.startsWith('{') || token.startsWith('[') || token.startsWith('<')) return undefined;
  return token;
}

function directoryStillPresent(snapshot: StoredGhSnapshot): boolean {
  try {
    const listed = lstatSync(snapshot.dir);
    return listed.isDirectory() && sameIdentity(listed, snapshot);
  } catch {
    return false;
  }
}

/**
 * Read hosts.yml (required) and config.yml (optional) once from a pinned source directory.
 * The returned bytes are the only copy later staged; a second read of the source is never used.
 */
function snapshotStoredGhLogin(sourceDir: string): StoredGhSnapshot | undefined {
  let dirFd: number | undefined;
  try {
    const real = realpathSync(sourceDir);
    dirFd = openSync(
      real,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const dirInfo = fstatSync(dirFd);
    if (!dirInfo.isDirectory()) return undefined;
    const hostsPath = join(real, 'hosts.yml');
    const hosts = readRegularFile(hostsPath, GH_CONFIG_FILE_LIMIT);
    if (!hosts) return undefined;
    let config: RegularFile | undefined;
    try {
      lstatSync(join(real, 'config.yml'));
      config = readRegularFile(join(real, 'config.yml'), GH_CONFIG_FILE_LIMIT);
    } catch {
      config = undefined;
    }
    const dirAfter = fstatSync(dirFd);
    const pathAfter = lstatSync(real);
    const hostsAfter = lstatSync(hostsPath);
    if (
      !dirAfter.isDirectory() ||
      !sameIdentity(dirAfter, dirInfo) ||
      !pathAfter.isDirectory() ||
      !sameIdentity(pathAfter, dirInfo) ||
      !hostsAfter.isFile() ||
      !sameIdentity(hostsAfter, hosts)
    )
      return undefined;
    return {
      dir: real,
      dev: dirInfo.dev,
      ino: dirInfo.ino,
      hosts: hosts.data,
      ...(config ? { config: config.data } : {}),
    };
  } catch {
    return undefined;
  } finally {
    if (dirFd !== undefined) closeSync(dirFd);
  }
}

function writePrivateFile(path: string, data: Buffer | string): void {
  writeFileSync(path, data, { flag: 'wx', mode: 0o600 });
  chmodSync(path, 0o600);
}

function stagedFileMatches(path: string, expected: Buffer): boolean {
  const written = readRegularFile(path, GH_CONFIG_FILE_LIMIT);
  return Boolean(written && written.data.equals(expected));
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // Best effort: the work directory is removed at process exit.
  }
}

/**
 * Copy the already-read hosts.yml and config.yml bytes into a private staging directory.
 * Collector gh never sees this copy: it is used only to read the current access token.
 * Staging aborts unless hosts.yml is written from those exact bytes.
 */
function stageStoredGhLogin(snapshot: StoredGhSnapshot, workDir: string): string | undefined {
  let staging: string | undefined;
  try {
    if (!directoryStillPresent(snapshot)) return undefined;
    staging = realpathSync(mkdtempSync(join(workDir, 'gh-login-')));
    chmodSync(staging, 0o700);
    const hostsDest = join(staging, 'hosts.yml');
    writePrivateFile(hostsDest, snapshot.hosts);
    if (!stagedFileMatches(hostsDest, snapshot.hosts)) throw new Error('hosts.yml was not staged');
    if (snapshot.config) {
      const configDest = join(staging, 'config.yml');
      writePrivateFile(configDest, snapshot.config);
      if (!stagedFileMatches(configDest, snapshot.config))
        throw new Error('config.yml was not staged');
    }
    if (!directoryStillPresent(snapshot)) throw new Error('stored login directory changed');
    return staging;
  } catch {
    if (staging) removeQuietly(staging);
    return undefined;
  }
}

function isolatedGhEnvironment(
  tools: EffortTools,
  env: ToolEnv,
  gitBinding: string | null,
  workDir: string,
): Record<string, string | undefined> {
  const isolated = childEnvironment(
    'gh',
    tools,
    { ...env, GH_TOKEN: undefined, GITHUB_TOKEN: undefined },
    gitBinding,
    workDir,
  );
  delete isolated.GH_TOKEN;
  delete isolated.GITHUB_TOKEN;
  return isolated;
}

function helpMentionsNoRefresh(stdout: string | undefined, stderr: string | undefined): boolean {
  return /--no-refresh\b/.test(`${stdout ?? ''}\n${stderr ?? ''}`);
}

/**
 * True when this gh binary documents `--no-refresh`. Help output is inspected in memory and
 * never copied into diagnostics.
 */
async function ghAuthTokenSupportsNoRefresh(
  gh: string,
  tools: EffortTools,
  env: ToolEnv,
  gitBinding: string | null,
  workDir: string,
): Promise<boolean> {
  const state = toolState();
  if (state.ghNoRefresh?.binary === gh) return state.ghNoRefresh.supported;
  const isolated = isolatedGhEnvironment(tools, env, gitBinding, workDir);
  isolated.GH_CONFIG_DIR = join(workDir, 'gh');
  let supported = false;
  try {
    const { stdout, stderr } = await exec(gh, ['auth', 'token', '--help'], {
      cwd: workDir,
      env: isolated as NodeJS.ProcessEnv,
      timeout: 10_000,
      maxBuffer: GH_HELP_LIMIT,
      windowsHide: true,
    });
    supported = helpMentionsNoRefresh(stdout, stderr);
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string };
    supported = helpMentionsNoRefresh(failed.stdout, failed.stderr);
  }
  state.ghNoRefresh = { binary: gh, supported };
  return supported;
}

function refreshFlagUnsupported(error: unknown): boolean {
  const failed = error as { stderr?: string; message?: string };
  return /unknown flag.*no-refresh|flag provided but not defined.*no-refresh/i.test(
    `${failed.stderr ?? ''}\n${failed.message ?? ''}`,
  );
}

/**
 * Read the current stored access token without refreshing it. `gh auth token --no-refresh` is
 * gh's own read-only path: it returns the last stored token, including a refreshable
 * credential's access token, and never contacts the token endpoint. The stored directory is
 * never handed to that process; only a private staging copy is. Failures yield no token and
 * never include gh's stdout or stderr, which would be the secret itself.
 */
export async function storedGhAccessToken(
  gh: string,
  tools: EffortTools,
  env: ToolEnv,
  gitBinding: string | null,
  workDir: string,
  cwd: string = process.cwd(),
): Promise<string | undefined> {
  const source = storedGhLoginDir(env, cwd);
  if (!source) return undefined;
  const snapshot = snapshotStoredGhLogin(source);
  if (!snapshot) return undefined;
  if (!(await ghAuthTokenSupportsNoRefresh(gh, tools, env, gitBinding, workDir)))
    throw new Error(GH_STORED_LOGIN_UNSUPPORTED);
  const staging = stageStoredGhLogin(snapshot, workDir);
  if (!staging) return undefined;
  try {
    const isolated = isolatedGhEnvironment(tools, env, gitBinding, workDir);
    isolated.GH_CONFIG_DIR = staging;
    const { stdout } = await exec(
      gh,
      ['auth', 'token', '--hostname', 'github.com', '--no-refresh'],
      {
        cwd: workDir,
        env: isolated as NodeJS.ProcessEnv,
        timeout: 10_000,
        maxBuffer: 8 * 1024,
        windowsHide: true,
      },
    );
    return usableGhToken(stdout);
  } catch (error) {
    if (refreshFlagUnsupported(error)) throw new Error(GH_STORED_LOGIN_UNSUPPORTED);
    return undefined;
  } finally {
    removeQuietly(staging);
  }
}

function collectorHostsBody(token: string): string {
  return `github.com:\n    oauth_token: ${JSON.stringify(token)}\n`;
}

/**
 * A private 0700 configuration directory for one collector gh invocation. Concurrent collectors
 * must not share hosts.yml: one invocation could otherwise consume or replace another's token.
 */
function makeCollectorGhConfigDir(workDir: string): string {
  const dir = realpathSync(mkdtempSync(join(workDir, 'gh-')));
  chmodSync(dir, 0o700);
  if (!privateDirectory(dir)) {
    removeQuietly(dir);
    throw new Error('gh is unavailable: no private configuration directory could be made');
  }
  return dir;
}

/**
 * Hand the extracted access token to collector gh through a private hosts.yml, never through
 * GH_TOKEN. Node's `NODE_DEBUG=child_process` diagnostics print child environments, so an
 * extracted credential must not be placed there.
 */
function writeCollectorGhToken(dir: string, token: string): boolean {
  try {
    writePrivateFile(join(dir, 'hosts.yml'), collectorHostsBody(token));
    return true;
  } catch {
    removeQuietly(join(dir, 'hosts.yml'));
    return false;
  }
}

/**
 * The minimal environment a collector child runs with. For nen and gh, PATH starts with the
 * private git binding so a `git` they run by name reaches the verified binary before any shim;
 * nen is never started without that binding (see `command`).
 */
export function childEnvironment(
  tool: EffortTool,
  tools: EffortTools,
  env: ToolEnv = process.env,
  gitBinding: string | null = null,
  workDir: string | null = null,
  ghConfigDir: string | null = null,
): Record<string, string | undefined> {
  const git = tools.git;
  const bound = tool !== 'git' && gitBinding ? [gitBinding] : [];
  const path = [...bound, ...(env.PATH ?? '').split(delimiter)]
    .filter((entry, i, all) => entry && isAbsolute(entry) && all.indexOf(entry) === i)
    .join(delimiter);
  return {
    NODE_ENV: env.NODE_ENV,
    PATH: path,
    HOME: env.HOME,
    LANG: env.LANG,
    LC_ALL: env.LC_ALL,
    XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: env.XDG_STATE_HOME,
    // gh authenticates with an environment token or a private hosts.yml, against an isolated
    // config directory: it never sees the stored login, so a read can neither refresh nor persist it.
    ...(tool === 'gh'
      ? {
          // Always isolate: the stored login directory is never handed to collector gh, whether
          // or not an environment token is set. A stored access token is written into this
          // invocation's private gh directory by `command` after a --no-refresh read, never
          // copied into GH_TOKEN.
          GH_CONFIG_DIR: ghConfigDir ?? (workDir ? join(workDir, 'gh') : undefined),
          ...(env.GH_TOKEN ? { GH_TOKEN: env.GH_TOKEN } : {}),
          ...(env.GITHUB_TOKEN ? { GITHUB_TOKEN: env.GITHUB_TOKEN } : {}),
        }
      : {}),
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
    GH_SPINNER_DISABLED: '1',
    GH_PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    // A partial clone must never lazily fetch (and write) missing objects during a read.
    GIT_NO_LAZY_FETCH: '1',
    // Empty whitelist: Git refuses every transport, including a custom remote helper whose
    // protocol.<name>.allow=always outranks protocol.allow=never on Git older than
    // GIT_NO_LAZY_FETCH. Set for git, nen and gh so nested git inherits the same deny, and
    // never copied from the parent, which may have allowed a helper.
    GIT_ALLOW_PROTOCOL: '',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    ...GIT_TRACE_OFF,
    // The same pinned configuration reaches every nested git a child starts.
    ...gitConfigEnvironment(),
    // Tell children that honour it which git is the real one.
    ...(git ? { WATCHMAN_GIT_BIN: git } : {}),
  };
}

function gitConfigEnvironment(): Record<string, string> {
  const pairs: string[] = [];
  for (let i = 1; i < GIT_READ_ONLY_CONFIG.length; i += 2) pairs.push(GIT_READ_ONLY_CONFIG[i]!);
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) };
  pairs.forEach((pair, i) => {
    const at = pair.indexOf('=');
    env[`GIT_CONFIG_KEY_${i}`] = pair.slice(0, at);
    env[`GIT_CONFIG_VALUE_${i}`] = pair.slice(at + 1);
  });
  return env;
}

export async function inBatches<T, R>(
  input: readonly T[],
  width: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const result: R[] = [];
  for (let i = 0; i < input.length; i += width) {
    result.push(...(await Promise.all(input.slice(i, i + width).map(fn))));
  }
  return result;
}

/** Git config pinned on every invocation so a read can never run a hook, fetch, or verifier. */
const GIT_READ_ONLY_CONFIG = [
  '-c',
  'log.showSignature=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.untrackedCache=false',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
  '-c',
  'fetch.recurseSubmodules=false',
  '-c',
  'protocol.allow=never',
  // Before GIT_NO_LAZY_FETCH (Git 2.45) a transport's own setting outranks protocol.allow, so a
  // partial clone could still lazily fetch a missing object; every known transport is pinned off
  // too. A custom helper with protocol.<name>.allow=always still outranks these pins; the empty
  // GIT_ALLOW_PROTOCOL in childEnvironment is what refuses those helpers.
  ...['file', 'git', 'ssh', 'http', 'https', 'ext', 'ftp', 'ftps'].flatMap((transport) => [
    '-c',
    `protocol.${transport}.allow=never`,
  ]),
  // Trace2 targets from system or global config are switched off here as well as in the env.
  '-c',
  'trace2.normalTarget=0',
  '-c',
  'trace2.eventTarget=0',
  '-c',
  'trace2.perfTarget=0',
];

const FULL_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** True for a full SHA-1 or SHA-256 object name, the only revision `git show` accepts here. */
export function isFullObjectId(value: string): boolean {
  return FULL_OBJECT_ID.test(value);
}

function sameArgs(args: readonly string[], expected: readonly string[]): boolean {
  return args.length === expected.length && args.every((arg, i) => arg === expected[i]);
}

/**
 * The complete set of external reads the Efforts collector may run. Anything else is refused
 * before a process starts, so no git, gh or nen invocation can write, fetch or launch a helper.
 */
export function assertReadOnlyCommand(tool: EffortTool, args: readonly string[]): void {
  const refuse = (): never => {
    throw new Error(`refused non-read-only ${tool} invocation`);
  };
  if (tool === 'git') {
    const [verb] = args;
    if (verb === 'for-each-ref') {
      if (args.length !== 3 || !args[1]!.startsWith('--format=') || args[2] !== 'refs/heads')
        refuse();
      return;
    }
    if (sameArgs(args, ['worktree', 'list', '--porcelain', '-z'])) return;
    if (sameArgs(args, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])) return;
    if (sameArgs(args, ['rev-parse', '--path-format=absolute', '--git-common-dir'])) return;
    if (sameArgs(args, ['config', '--get', 'remote.origin.url'])) return;
    if (
      args.length === 5 &&
      sameArgs(args.slice(0, 4), ['show', '-s', '--no-show-signature', '--format=%cI']) &&
      isFullObjectId(args[4]!)
    )
      return;
    refuse();
  }
  if (tool === 'gh') {
    if (args[0] !== 'api' || args[1] !== 'graphql') refuse();
    const rest = args.slice(2);
    const queries = rest.filter((arg) => arg.startsWith('query='));
    if (queries.length !== 1) refuse();
    const query = queries[0]!.slice('query='.length).trimStart();
    // Only GraphQL reads: an anonymous selection set or a `query` operation, never a mutation.
    if (
      !(query.startsWith('{') || /^query\b/.test(query)) ||
      /(?:^|\})\s*(?:mutation|subscription)\b/.test(query)
    )
      refuse();
    const allowed = new Set(['--hostname', 'github.com', '--paginate', '--slurp', '-f']);
    if (rest.some((arg) => !arg.startsWith('query=') && !allowed.has(arg))) refuse();
    return;
  }
  if (
    args.length === 5 &&
    sameArgs([args[0]!, args[1]!, args[2]!, args[4]!], ['phase', 'list', '--repo', '--json'])
  )
    return;
  refuse();
}

let running = 0;
const waiting: (() => void)[] = [];
export const command: EffortCommand = async (tool, args, cwd) => {
  assertReadOnlyCommand(tool, args);
  if (running < 8) running += 1;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    const tools = resolveEffortTools();
    const binary = tools[tool];
    if (!binary) throw new Error(`${tool} is unavailable: no real executable was found`);
    const binding = tool === 'git' ? null : effortGitBinding(tools);
    // nen runs git by name; without a verified binding that lookup could reach the xcrun shim.
    if (tool === 'nen' && !binding)
      throw new Error('nen is unavailable: git could not be bound to a verified binary');
    const work = tool === 'git' ? null : effortWorkDirectory();
    if (tool !== 'git' && !work)
      throw new Error(`${tool} is unavailable: no private working directory could be made`);
    let collectorConfig: string | undefined;
    let heldStoredToken = false;
    try {
      if (tool === 'gh' && work) collectorConfig = makeCollectorGhConfigDir(work);
      // No environment token: read the stored access token without refreshing, then run gh with
      // that token in a private hosts.yml. The LAN service has no token, and dropping GitHub data
      // would be a regression, but a poll must never rewrite the login or place the extracted
      // token in the child environment.
      if (tool === 'gh' && work && collectorConfig && !environmentGhToken(process.env)) {
        const stored = await storedGhAccessToken(binary, tools, process.env, binding, work);
        if (stored) heldStoredToken = writeCollectorGhToken(collectorConfig, stored);
      }
      const env = childEnvironment(
        tool,
        tools,
        process.env,
        binding,
        work,
        collectorConfig ?? null,
      );
      if (heldStoredToken) {
        delete env.GH_TOKEN;
        delete env.GITHUB_TOKEN;
      }
      const argv = tool === 'git' ? [...GIT_READ_ONLY_CONFIG, ...args] : args;
      const { stdout } = await exec(binary, argv, {
        // nen and gh never start in a checkout: a Bun build loads its working directory's config
        // (a preload could run code). nen receives the checkout only as its absolute `--repo`.
        cwd: tool === 'git' ? cwd : work!,
        env: env as NodeJS.ProcessEnv,
        timeout: 18_000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      });
      return stdout;
    } finally {
      if (collectorConfig) removeQuietly(collectorConfig);
    }
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
};

export function below(root: string, path: string): boolean {
  const remainder = relative(root, path);
  return (
    remainder === '' ||
    (remainder !== '..' && !remainder.startsWith(`..${sep}`) && !isAbsolute(remainder))
  );
}

export async function directory(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/**
 * Darwin `O_NOFOLLOW_ANY` (`<sys/fcntl.h>`: `0x20000000`): refuse the open if any path
 * component is a symlink. It cannot be combined with `O_NOFOLLOW` (EINVAL). Node does not
 * export the constant.
 *
 * `O_EVTONLY` is `0x8000` on this Darwin. It opens a vnode for event monitoring, but a
 * metadata `open` of a mode `0000` file still fails with `EACCES`, so unreadable-file stats
 * use `lstat` rather than `open` + `fstat`.
 */
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

/** Missing, escaped, or raced paths: the caller treats these as "not a direct file/directory". */
const REFUSED_OPEN = new Set(['ENOENT', 'ELOOP', 'ENOTDIR', 'EINVAL', 'ENXIO']);

/** Probe failures that must not be cached as "this kernel ignores `O_NOFOLLOW_ANY`". */
const TRANSIENT_PROBE = new Set(['EMFILE', 'ENFILE', 'EINTR', 'EAGAIN', 'ENOMEM']);

function refusedOpen(error: unknown): boolean {
  return REFUSED_OPEN.has((error as NodeJS.ErrnoException).code ?? '');
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? '';
}

let darwinNoFollowAny: boolean | undefined;

/** Test seam only: forget a cached Darwin `O_NOFOLLOW_ANY` probe. */
export function resetDirectPathState(): void {
  darwinNoFollowAny = undefined;
}

/**
 * True when this process's `open` honours `O_NOFOLLOW_ANY`. `/var` is a symlink to
 * `private/var` on macOS, so a successful open would mean the flag was ignored.
 *
 * Only a definitive answer is cached. A transient error such as `EMFILE` is rethrown so the
 * next call retries the probe instead of permanently disabling verified reads.
 */
function darwinRefusesSymlinkAncestors(): boolean {
  if (darwinNoFollowAny !== undefined) return darwinNoFollowAny;
  let fd: number | undefined;
  try {
    fd = openSync('/var', constants.O_RDONLY | DARWIN_O_NOFOLLOW_ANY);
    darwinNoFollowAny = false;
    return false;
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ELOOP') {
      darwinNoFollowAny = true;
      return true;
    }
    if (TRANSIENT_PROBE.has(code)) throw error;
    if (code === 'EINVAL' || code === 'ENOTSUP' || code === 'EOPNOTSUPP') {
      darwinNoFollowAny = false;
      return false;
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function verifiedOpenFlags(directory = false): number | undefined {
  let flags = constants.O_RDONLY | constants.O_NONBLOCK;
  if (directory) flags |= constants.O_DIRECTORY;
  if (process.platform === 'darwin') {
    if (!darwinRefusesSymlinkAncestors()) return undefined;
    return flags | DARWIN_O_NOFOLLOW_ANY;
  }
  return undefined;
}

/**
 * Absolute path components, or undefined when the path is relative or contains `.` / `..`.
 * Callers still enforce containment; refusing dot-dot keeps a verified walk inside the
 * named prefixes.
 */
function absoluteComponents(path: string): string[] | undefined {
  if (!isAbsolute(path) || path.includes('\0')) return undefined;
  const parts = path.split(sep).filter((part) => part.length > 0);
  if (parts.some((part) => part === '.' || part === '..')) return undefined;
  return parts;
}

function safeChildName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('\0') &&
    !name.includes('/') &&
    !name.includes(sep)
  );
}

/**
 * Linux path that stays bound to an opened directory inode after the original pathname is
 * swapped. `/proc/self/fd` is descriptor-relative. Darwin must not reconstruct a pathname
 * from the inode through volfs: XNU `vfs_lookup.c` rebuilds an absolute path and then
 * walks it, so a concurrent ancestor swap can redirect listing or child metadata.
 */
function linuxPinnedDirectoryPath(fd: number): string {
  return `/proc/self/fd/${fd}`;
}

/**
 * Darwin path lookup that refuses a symlink in any component. `/.nofollow` is the path form
 * of `RESOLVE_NOFOLLOW_ANY`, the same kernel check as `O_NOFOLLOW_ANY`.
 */
function darwinLookupPath(path: string): string {
  return `/.nofollow${path}`;
}

function refusedLookup(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR';
}

/** True when `path` still opens as the same directory inode already held by `handle`. */
async function sameVerifiedDirectory(handle: FileHandle, path: string): Promise<boolean> {
  const pinned = await handle.stat();
  if (!pinned.isDirectory()) return false;
  const current = await openVerified(path, true);
  if (!current) return false;
  try {
    const info = await current.stat();
    return info.isDirectory() && info.dev === pinned.dev && info.ino === pinned.ino;
  } finally {
    await current.close();
  }
}

/**
 * Metadata for one child of a verified Darwin directory. The parent is re-opened with
 * `O_NOFOLLOW_ANY` and must still be the verified inode; the child is `lstat`ed through
 * `/.nofollow` so a swapped ancestor cannot redirect the lookup and a mode `0000` file
 * can still be stated. A readable regular file is then opened with `O_NOFOLLOW_ANY` and
 * must be that same inode.
 */
async function darwinChildStat(
  handle: FileHandle,
  directory: string,
  name: string,
): Promise<Stats | undefined> {
  if (!safeChildName(name)) return undefined;
  if (!(await sameVerifiedDirectory(handle, directory))) return undefined;
  const child = join(directory, name);
  let info: Stats;
  try {
    info = await lstat(darwinLookupPath(child));
  } catch (error) {
    if (refusedLookup(error)) return undefined;
    throw error;
  }
  if (info.isFile() && (info.mode & 0o444) !== 0) {
    const flags = verifiedOpenFlags(false);
    if (flags === undefined) return undefined;
    try {
      const opened = await open(child, flags);
      try {
        const openedInfo = await opened.stat();
        if (openedInfo.dev !== info.dev || openedInfo.ino !== info.ino) return undefined;
      } finally {
        await opened.close();
      }
    } catch (error) {
      if (errorCode(error) !== 'EACCES') {
        if (refusedOpen(error)) return undefined;
        throw error;
      }
    }
  }
  if (!(await sameVerifiedDirectory(handle, directory))) return undefined;
  return info;
}

/**
 * Linux: walk each component from `/` with `O_NOFOLLOW` relative to the descriptor already
 * opened. `O_NOFOLLOW` on a single `open(path)` only guards the last component, and a later
 * `/proc/self/fd` readlink cannot prove the original lookup was symlink-free.
 */
async function openLinuxVerified(
  parts: string[],
  directory: boolean,
): Promise<FileHandle | undefined> {
  const directoryFlags =
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const fileFlags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
  let current: FileHandle | undefined;
  try {
    current = await open('/', directoryFlags);
    if (parts.length === 0) {
      if (!directory) {
        await current.close();
        return undefined;
      }
      const root = current;
      current = undefined;
      return root;
    }
    for (const [index, name] of parts.entries()) {
      const last = index === parts.length - 1;
      const next = await open(
        join(`/proc/self/fd/${current.fd}`, name),
        last && !directory ? fileFlags : directoryFlags,
      );
      await current.close();
      current = next;
    }
    const opened = current;
    current = undefined;
    return opened;
  } catch (error) {
    if (current) await current.close().catch(() => undefined);
    if (refusedOpen(error)) return undefined;
    throw error;
  }
}

/**
 * Open `path` without following a symlink ancestor. Darwin does this in the kernel with
 * `O_NOFOLLOW_ANY`. Linux walks each component against a pinned parent descriptor. The
 * returned handle stays bound to the inode that walk reached.
 */
async function openVerified(path: string, directory = false): Promise<FileHandle | undefined> {
  const parts = absoluteComponents(path);
  if (!parts) return undefined;
  if (process.platform === 'linux') return openLinuxVerified(parts, directory);
  const flags = verifiedOpenFlags(directory);
  if (flags === undefined) return undefined;
  try {
    return await open(path, flags);
  } catch (error) {
    if (refusedOpen(error)) return undefined;
    throw error;
  }
}

/** Directory listing and child metadata bound to a verified descriptor. */
export type DirectDirectory = {
  readdir: () => Promise<Dirent[]>;
  lstat: (name: string) => Promise<Stats | undefined>;
  close: () => Promise<void>;
};

/**
 * Open `path` as a direct directory and keep the descriptor so later listing and `lstat`
 * cannot be redirected by swapping an ancestor after this call returns.
 */
export async function openDirectDirectory(path: string): Promise<DirectDirectory | undefined> {
  const handle = await openVerified(path, true);
  if (!handle) return undefined;
  try {
    const info = await handle.stat();
    if (!info.isDirectory()) {
      await handle.close();
      return undefined;
    }
    if (process.platform === 'linux') {
      const pinned = linuxPinnedDirectoryPath(handle.fd);
      return {
        readdir: async () => {
          try {
            return await readdir(pinned, { withFileTypes: true });
          } catch (error) {
            if (errorCode(error) === 'ENOENT') return [];
            throw error;
          }
        },
        lstat: async (name: string) => {
          if (!safeChildName(name)) return undefined;
          try {
            return await lstat(join(pinned, name));
          } catch (error) {
            if (errorCode(error) === 'ENOENT') return undefined;
            throw error;
          }
        },
        close: () => handle.close(),
      };
    }
    if (process.platform === 'darwin') {
      return {
        readdir: async () => {
          try {
            if (!(await sameVerifiedDirectory(handle, path))) return [];
            const entries = await readdir(darwinLookupPath(path), { withFileTypes: true });
            if (!(await sameVerifiedDirectory(handle, path))) return [];
            const kept: Dirent[] = [];
            for (const entry of entries) {
              if (await darwinChildStat(handle, path, entry.name)) kept.push(entry);
            }
            return kept;
          } catch (error) {
            if (refusedLookup(error)) return [];
            throw error;
          }
        },
        lstat: (name: string) => darwinChildStat(handle, path, name),
        close: () => handle.close(),
      };
    }
    await handle.close();
    return undefined;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/** True when `path` is an absolute directory reached without following any symlink. */
export async function directDirectory(path: string): Promise<boolean> {
  const directory = await openDirectDirectory(path);
  if (!directory) return false;
  await directory.close();
  return true;
}

/**
 * Stats for a direct regular file, without opening the file itself. Metadata-only callers
 * (Antigravity conversation databases) must not need read permission on the target.
 */
export async function directFile(path: string): Promise<Stats | undefined> {
  const parts = absoluteComponents(path);
  if (!parts || parts.length === 0) return undefined;
  const name = basename(path);
  if (!safeChildName(name)) return undefined;
  const directory = await openDirectDirectory(dirname(path));
  if (!directory) return undefined;
  try {
    const info = await directory.lstat(name);
    return info?.isFile() ? info : undefined;
  } finally {
    await directory.close();
  }
}

/** The vetted identity of a path, or undefined when it no longer passes the caller's checks. */
export type FileIdentity = () => Promise<{ dev: number; ino: number } | undefined>;

/**
 * Read whole short files, or only both edges of append-only JSONL logs.
 *
 * The open itself refuses a symlink ancestor on Darwin (`O_NOFOLLOW_ANY`) and, on Linux, by
 * walking each component with `O_NOFOLLOW` against a pinned parent descriptor. When `identity`
 * is given it is evaluated after the open, and the opened descriptor must be that very file.
 */
export async function boundedText(
  path: string,
  limit: number,
  edges = false,
  identity?: FileIdentity,
): Promise<string> {
  const file = await openVerified(path);
  if (!file) return '';
  try {
    const { size, mode, dev, ino } = await file.stat();
    if ((mode & constants.S_IFMT) !== constants.S_IFREG) return '';
    if (identity) {
      const expected = await identity();
      if (!expected || expected.dev !== dev || expected.ino !== ino) return '';
    }
    if (size > limit && !edges) return '';
    if (size <= limit) {
      const text = Buffer.alloc(size);
      const { bytesRead } = await file.read(text, 0, size, 0);
      return text.toString('utf8', 0, bytesRead);
    }
    const half = Math.floor(limit / 2);
    const head = Buffer.alloc(half);
    const tail = Buffer.alloc(half);
    await file.read(head, 0, half, 0);
    const { bytesRead } = await file.read(tail, 0, half, size - half);
    const first = head.toString('utf8');
    const last = tail.toString('utf8', 0, bytesRead);
    return `${first.slice(0, first.lastIndexOf('\n') + 1)}${last.slice(last.indexOf('\n') + 1)}`;
  } finally {
    await file.close();
  }
}

export function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

export function timestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

export function redactedText(value: unknown, limit = 400): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
      '[redacted]',
    )
    .replace(/ssh-(?:rsa|ed25519)\s+[A-Za-z0-9+/=]{20,}/g, '[redacted]')
    .replace(
      /\b(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-|sk_(?:live|test)_|sk-(?:proj-|ant-)?)[A-Za-z0-9_-]{12,}\b/g,
      '[redacted]',
    )
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
    .replace(/\b(?:Bearer|Basic)\s+[\w+/=.-]+/gi, '[redacted]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@/gi, '[redacted]@')
    .replace(
      /\b([\w-]*(?:token|secret|password|passwd|pwd|key|credential|authorization|auth|session|cookie)[\w-]*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&;,`]+)/gi,
      '$1[redacted]',
    )
    // Space-separated command-line secrets: `--password hunter2`, `-p hunter2`, `--token=…`.
    .replace(
      /((?:^|\s)(?:--?[\w-]*(?:token|secret|password|passwd|pwd|key|credential|auth|cookie)[\w-]*|-p)\s+)(?:"[^"]*"|'[^']*'|[^\s;,`]+)/gi,
      '$1[redacted]',
    )
    // Signed-URL query parameters (`sig`, `signature`, `X-Amz-Signature`, `X-Goog-Signature`, …).
    .replace(
      /([?&](?:[\w-]*sig(?:nature)?|[\w-]*credential|[\w-]*token|se|sp|sv|code|key)=)[^\s&#`"'<>]*/gi,
      '$1[redacted]',
    )
    .replace(
      /(?:\/Users\/|\/home\/|\/private\/|\/tmp\/|\/Volumes\/|\/var\/folders\/|\/root\/|~\/)[^\s`"'<>)]*/g,
      '[local path]',
    )
    .replace(/[\s\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  return clean ? clean.slice(0, limit) : undefined;
}

/**
 * Structured metadata allowlists. Model, effort and surface come from free-form log and ledger
 * fields, so anything that is not a known value is omitted rather than redacted. A model name
 * must be one of these exact names (Claude names may carry the `[1m]` context suffix): no
 * pattern accepts invented version or date components, so no text can ride along in one.
 */
const MODEL_NAMES = new Set([
  // Claude aliases and model IDs.
  'opus',
  'sonnet',
  'haiku',
  'fable',
  'default',
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5-5-low',
  'claude-opus-5-5-medium',
  'claude-opus-5-5-high',
  'claude-opus-5',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-sonnet-5-5-low',
  'claude-sonnet-5-5-medium',
  'claude-sonnet-5-5-high',
  'claude-sonnet-5',
  'claude-haiku-5-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-opus-4-5',
  'claude-opus-4-5-20251101',
  'claude-opus-4-1',
  'claude-opus-4-1-20250805',
  'claude-opus-4-0',
  'claude-opus-4-20250514',
  'claude-sonnet-4-6',
  'claude-sonnet-4-5',
  'claude-sonnet-4-5-20250929',
  'claude-sonnet-4-0',
  'claude-sonnet-4-20250514',
  'claude-haiku-4-5',
  'claude-haiku-4-5-20251001',
  'claude-3-7-sonnet-20250219',
  'claude-3-7-sonnet-latest',
  'claude-3-5-sonnet-20241022',
  'claude-3-5-sonnet-latest',
  'claude-3-5-haiku-20241022',
  'claude-3-5-haiku-latest',
  'claude-3-opus-20240229',
  // OpenAI / Codex.
  'codex',
  'codex-mini',
  'codex-mini-latest',
  'astra',
  'sol',
  'terra',
  'luna',
  'gpt-5',
  'gpt-5-mini',
  'gpt-5-nano',
  'gpt-5-pro',
  'gpt-5-codex',
  'gpt-5-codex-mini',
  'gpt-5.1',
  'gpt-5.1-codex',
  'gpt-5.1-codex-mini',
  'gpt-5.1-codex-max',
  'gpt-5.2',
  'gpt-5.2-codex',
  'gpt-5.2-pro',
  'gpt-5.3-codex',
  'gpt-5.3-codex-spark',
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.4-nano',
  'gpt-5.5',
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
  'gpt-4.1',
  'gpt-4.1-mini',
  'gpt-4.1-nano',
  'gpt-4o',
  'gpt-4o-mini',
  'o1',
  'o1-pro',
  'o3',
  'o3-mini',
  'o3-pro',
  'o4-mini',
  // Google.
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-3-pro',
  'gemini-3-pro-preview',
  'gemini-3-flash',
  'gemini-3-flash-preview',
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
  // xAI / Cursor.
  'grok',
  'grok-3',
  'grok-3-mini',
  'grok-4',
  'grok-4-fast',
  'grok-4-fast-reasoning',
  'grok-4-fast-non-reasoning',
  'grok-4.1-fast',
  'grok-4.5',
  'grok-4.6',
  'grok-4.7',
  'grok-code-fast-1',
  'composer',
  'composer-2.5',
]);
const CONTEXT_SUFFIX = '[1m]';
const EFFORT_LEVELS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto']);
const SURFACES = new Set([
  'claude',
  'claude-code',
  'claude code',
  'codex',
  'antigravity',
  'cursor',
  'copilot',
  'gemini',
  'windsurf',
  'zed',
  'vscode',
]);

function token(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed && trimmed.length <= limit ? trimmed : undefined;
}

export function modelName(value: unknown): string | undefined {
  const model = token(value, 60);
  if (!model) return undefined;
  if (MODEL_NAMES.has(model)) return model;
  const base = model.endsWith(CONTEXT_SUFFIX) ? model.slice(0, -CONTEXT_SUFFIX.length) : '';
  const claude = /^(?:opus|sonnet|haiku|fable|default|claude-.*)$/.test(base);
  return claude && MODEL_NAMES.has(base) ? model : undefined;
}

export function effortLevel(value: unknown): string | undefined {
  const level = token(value, 12);
  return level && EFFORT_LEVELS.has(level) ? level : undefined;
}

export function surfaceName(value: unknown): string | undefined {
  const surface = token(value, 24);
  return surface && SURFACES.has(surface) ? surface : undefined;
}
