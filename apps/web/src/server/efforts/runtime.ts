import 'server-only';

import { execFile } from 'node:child_process';
import {
  accessSync,
  closeSync,
  constants,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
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

/** The candidate's real path when it is an absolute, executable regular file and not a shim. */
export function realExecutable(
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!candidate || !isAbsolute(candidate)) return undefined;
  try {
    const real = realpathSync(candidate);
    if (!statSync(real).isFile()) return undefined;
    accessSync(real, constants.X_OK);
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
 * known install locations, then PATH with shims skipped.
 */
export function resolveTool(
  tool: EffortTool,
  {
    env = process.env,
    platform = process.platform,
    known = knownToolLocations,
  }: ToolResolutionOptions = {},
): string | undefined {
  const override = env[TOOL_OVERRIDES[tool]];
  if (override) return realExecutable(override, platform);
  const fromPath = (env.PATH ?? '')
    .split(delimiter)
    .filter((entry) => isAbsolute(entry))
    .map((entry) => join(entry, tool));
  for (const candidate of [...known(tool, env.HOME), ...fromPath]) {
    const real = realExecutable(candidate, platform);
    if (real) return real;
  }
  return undefined;
}

let resolvedTools: Partial<Record<EffortTool, string | null>> = {};

/** Resolve (once) every collector tool; called at server start, before any request is handled. */
export function resolveEffortTools(): Readonly<Partial<Record<EffortTool, string | null>>> {
  for (const tool of ['git', 'gh', 'nen'] as const)
    if (!(tool in resolvedTools)) resolvedTools[tool] = resolveTool(tool) ?? null;
  return resolvedTools;
}

/** Test seam: forget the memoised resolution. */
export function resetEffortTools(): void {
  resolvedTools = {};
}

/**
 * The minimal environment a collector child runs with. PATH starts with the resolved real git's
 * directory so a child (nen, gh) that runs `git` by name reaches the real binary before any shim.
 */
export function childEnvironment(
  tool: EffortTool,
  tools: Readonly<Partial<Record<EffortTool, string | null>>>,
  env: ToolEnv = process.env,
): Record<string, string | undefined> {
  const git = tools.git;
  const path = [...(git ? [dirname(git)] : []), ...(env.PATH ?? '').split(delimiter)]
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
    ...(tool === 'gh'
      ? {
          GH_CONFIG_DIR: env.GH_CONFIG_DIR,
          GH_TOKEN: env.GH_TOKEN,
          GITHUB_TOKEN: env.GITHUB_TOKEN,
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
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    // Tell children that honour it which git is the real one.
    ...(git ? { WATCHMAN_GIT_BIN: git } : {}),
  };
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
    const env = childEnvironment(tool, tools);
    const argv = tool === 'git' ? [...GIT_READ_ONLY_CONFIG, ...args] : args;
    const { stdout } = await exec(binary, argv, {
      cwd,
      env: env as NodeJS.ProcessEnv,
      timeout: 18_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout;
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

/** The vetted identity of a path, or undefined when it no longer passes the caller's checks. */
export type FileIdentity = () => Promise<{ dev: number; ino: number } | undefined>;

/**
 * Read whole short files, or only both edges of append-only JSONL logs.
 *
 * `O_NOFOLLOW` guards only the last path component. When `identity` is given it is evaluated
 * after the open, and the opened descriptor must be that very file: a parent directory swapped
 * for a symlink between the caller's checks and the open yields a different (dev, ino) or fails
 * the re-check, and nothing is read.
 */
export async function boundedText(
  path: string,
  limit: number,
  edges = false,
  identity?: FileIdentity,
): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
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
 * fields, so anything that is not a recognisable value is omitted rather than redacted.
 */
const MODEL =
  /^(?:claude|gpt|o[1-9]|codex|gemini|opus|sonnet|haiku|fable|grok|llama|mistral|deepseek|qwen)(?:[-.][a-z0-9]{1,10}){0,8}(?:\[1m\])?$/;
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
  return model && MODEL.test(model) ? model : undefined;
}

export function effortLevel(value: unknown): string | undefined {
  const level = token(value, 12);
  return level && EFFORT_LEVELS.has(level) ? level : undefined;
}

export function surfaceName(value: unknown): string | undefined {
  const surface = token(value, 24);
  return surface && SURFACES.has(surface) ? surface : undefined;
}
