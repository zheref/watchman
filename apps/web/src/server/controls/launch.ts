import 'server-only';

import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { EffortLaunch, LaunchSurface } from '@/lib/controls';
import type { Effort } from '@/lib/efforts';
import { resolveEffort, resolveEffortRepository } from '@/server/efforts';
import { checkoutGeneration } from '@/server/efforts/checkout-generation';
import { inspectCoreCheckout, parseWorktrees } from '@/server/efforts/local';
import { below, object } from '@/server/efforts/runtime';
import { ControlError } from './access';
import { runCommand, type ExecuteCommand } from './commands';
import { managedRunRows } from './runs';
import { gitAt, verifiedLocalRepository, type LocalRepository } from './worktrees';

const exec = promisify(execFile);
const SURFACES = {
  codex: { program: 'codex', install: ['.codex/packages/standalone'], resume: 'resume' },
  claude: { program: 'claude', install: ['.local/share/claude/versions'], resume: '--resume' },
  grok: { program: 'grok', install: ['.grok/bin', '.grok/downloads'], resume: '--resume' },
  antigravity: {
    program: 'agy',
    install: ['.gemini/antigravity-cli/bin'],
    resume: '--conversation',
  },
} as const satisfies Record<
  LaunchSurface,
  { program: string; install: readonly string[]; resume: string }
>;
const SURFACE_IDS = Object.keys(SURFACES) as LaunchSurface[];
const SESSION_ID =
  /^session:(codex|claude|grok|antigravity):([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/u;
const WORKTREE_ID = /^worktree:[a-z\d_.-]+\/[a-z\d_.-]+:[\da-f]{32}$/u;
const GITHUB_EFFORT_ID = /^(issue|pull-request):([a-z\d_.-]+\/[a-z\d_.-]+):([1-9]\d{0,9})$/u;
const LOCAL_EFFORT_ID = /^(?:branch|worktree|hatsu):[a-z\d_.-]+\/[a-z\d_.-]+:[\da-f]{32}$/u;
const ALMIGHTY_RUN_ID = /^almighty-run:[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u;
const DRAFT_BRANCH = /^[a-z\d_][a-z\d_./-]{0,199}$/iu;
const CODEX_BUNDLE_ID = 'com.openai.codex';
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;
const TERMINAL_SCRIPT = [
  'on run launchArgs',
  '  set commandText to "cd -- " & quoted form of (item 1 of launchArgs)',
  '  set commandText to commandText & " && exec " & quoted form of (item 2 of launchArgs)',
  '  repeat with i from 3 to count of launchArgs',
  '    set commandText to commandText & " " & quoted form of (item i of launchArgs)',
  '  end repeat',
  '  tell application id "com.apple.Terminal"',
  '    do script commandText',
  '    activate',
  '  end tell',
  'end run',
].join('\n');

interface Launchers {
  canOpenFolder: boolean;
  cli: Partial<Record<LaunchSurface, string>>;
  codexApp?: string;
  codexNew?: boolean;
  claudeDesktop: boolean;
}

interface LaunchPlan {
  program: string;
  args: string[];
  cwd?: string;
}

function validNewEffortId(id: string): boolean {
  return (
    id.length <= 500 &&
    !CONTROL_CHARACTERS.test(id) &&
    (GITHUB_EFFORT_ID.test(id) ||
      LOCAL_EFFORT_ID.test(id) ||
      SESSION_ID.test(id) ||
      ALMIGHTY_RUN_ID.test(id))
  );
}

export function parseEffortLaunch(input: unknown): EffortLaunch {
  const body = object(input);
  const { action, effortId, surface, confirmed, checkoutGeneration } = body;
  if (confirmed !== true) throw new ControlError(400, 'Explicit confirmation is required.');
  const invalid = () => new ControlError(400, 'Invalid shortcut parameters.');
  if (typeof effortId !== 'string') throw invalid();
  const expected = ['action', 'effortId', 'confirmed'];
  if (action !== 'resume') expected.push('checkoutGeneration');
  if (action !== 'folder') expected.push('surface');
  const fields = Object.keys(body);
  if (fields.length !== expected.length || !fields.every((key) => expected.includes(key)))
    throw invalid();
  if (action === 'folder' || action === 'new') {
    if (
      !(action === 'folder' ? WORKTREE_ID.test(effortId) : validNewEffortId(effortId)) ||
      typeof checkoutGeneration !== 'string' ||
      !/^[\da-f]{64}$/u.test(checkoutGeneration)
    )
      throw invalid();
    if (action === 'folder') return { action, effortId, checkoutGeneration };
    if (typeof surface === 'string' && SURFACE_IDS.includes(surface as LaunchSurface))
      return { action, effortId, checkoutGeneration, surface: surface as LaunchSurface };
  }
  if (
    action === 'resume' &&
    typeof surface === 'string' &&
    SESSION_ID.exec(effortId)?.[1] === surface
  )
    return { action, effortId, surface: surface as LaunchSurface };
  throw invalid();
}

async function installedCli(home: string, surface: LaunchSurface) {
  const { install, program } = SURFACES[surface];
  const link = join(home, '.local', 'bin', program);
  try {
    if ((await realpath(dirname(link))) !== dirname(link)) return undefined;
    const path = await realpath(link);
    if (path !== link && !install.some((root) => below(join(home, root), path))) return undefined;
    if (CONTROL_CHARACTERS.test(path)) return undefined;
    const details = await lstat(path);
    if (
      details.isFile() &&
      (details.uid === process.getuid?.() || details.uid === 0) &&
      (details.mode & 0o022) === 0 &&
      (details.mode & 0o100) !== 0
    )
      return { link, path };
  } catch {
    // A missing CLI or stale link does not provide a launch capability.
  }
  return undefined;
}

async function appProperty(path: string, key: string): Promise<unknown> {
  try {
    if ((await realpath(path)) !== path || !(await lstat(path)).isDirectory()) return undefined;
    const { stdout } = await exec(
      '/usr/bin/plutil',
      ['-extract', key, 'json', '-o', '-', join(path, 'Contents', 'Info.plist')],
      { timeout: 1_000, maxBuffer: 8_192 },
    );
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

async function codexDesktop(home: string) {
  for (const folder of ['/Applications', join(home, 'Applications')]) {
    for (const app of ['Codex.app', 'ChatGPT.app']) {
      const path = join(folder, app);
      const handlers = await appProperty(path, 'CFBundleURLTypes');
      if (
        Array.isArray(handlers) &&
        handlers.some((entry) => {
          const schemes = object(entry).CFBundleURLSchemes;
          return Array.isArray(schemes) && schemes.includes('codex');
        })
      )
        return path;
    }
  }
  return undefined;
}

async function compatibleClaudeDesktop(home: string, executable: string | undefined) {
  if (!executable || dirname(executable) !== join(home, SURFACES.claude.install[0])) return false;
  const version = /^(\d+)\.(\d+)\.(\d+)$/u.exec(basename(executable));
  if (!version) return false;
  const major = Number(version[1]);
  const minor = Number(version[2]);
  const patch = Number(version[3]);
  if (!(major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 285))))) return false;
  for (const folder of ['/Applications', join(home, 'Applications')]) {
    if (
      (await appProperty(join(folder, 'Claude.app'), 'CFBundleIdentifier')) ===
      'com.anthropic.claudefordesktop'
    )
      return true;
  }
  return false;
}

async function discoverLaunchers(): Promise<Launchers> {
  const empty = { canOpenFolder: false, cli: {}, claudeDesktop: false };
  if (process.platform !== 'darwin') return empty;
  const home = await realpath(homedir()).catch(() => undefined);
  if (!home) return empty;
  const installations = await Promise.all(
    SURFACE_IDS.map(async (surface) => [surface, await installedCli(home, surface)] as const),
  );
  const [codexApp, claudeDesktop] = await Promise.all([
    codexDesktop(home),
    compatibleClaudeDesktop(
      home,
      installations.find(([surface]) => surface === 'claude')?.[1]?.path,
    ),
  ]);
  // Keep the supported command name as argv[0] after checking the install target.
  const cli = Object.fromEntries(
    installations.map(([surface, installed]) => [surface, installed?.link]),
  );
  const codexNew =
    !!codexApp && (await appProperty(codexApp, 'CFBundleIdentifier')) === CODEX_BUNDLE_ID;
  return { canOpenFolder: true, cli, codexApp, codexNew, claudeDesktop };
}

export async function launchCapabilities(efforts: Effort[]) {
  const launchers = await discoverLaunchers();
  const launchSurfaces = SURFACE_IDS.filter(
    (surface) => launchers.cli[surface] || (surface === 'codex' && launchers.codexNew),
  );
  const resumeSessionIds = efforts.flatMap((effort) => {
    if (effort.type !== 'session') return [];
    const surface = SESSION_ID.exec(effort.id)?.[1] as LaunchSurface | undefined;
    if (!surface) return [];
    const available =
      (surface === 'codex' && launchers.codexApp) || (effort.path && launchers.cli[surface]);
    return available ? [effort.id] : [];
  });
  return { canOpenFolder: launchers.canOpenFolder, launchSurfaces, resumeSessionIds };
}

export async function verifiedLaunchCheckout(
  effort: Effort,
  repository: LocalRepository,
  execute: ExecuteCommand = runCommand,
  expectedGeneration?: string,
): Promise<string> {
  const path = effort.path;
  const unavailable = () => new ControlError(409, 'The selected local checkout is unavailable.');
  if (!path || !isAbsolute(path) || CONTROL_CHARACTERS.test(path)) throw unavailable();
  const root = await verifiedLocalRepository(repository, execute);
  const trees = parseWorktrees(
    await gitAt(root, ['worktree', 'list', '--porcelain', '-z'], execute),
  );
  const selected = trees.find((tree) => tree.path === path);
  if (
    !selected ||
    ((effort.type === 'worktree' || effort.branch !== undefined) &&
      effort.branch !== selected.branch)
  )
    throw unavailable();
  try {
    if ((await realpath(path)) !== path || !(await lstat(path)).isDirectory()) throw unavailable();
    const marker = await lstat(join(path, '.git'));
    if (!marker.isDirectory() && !marker.isFile()) throw unavailable();
    if (
      effort.type === 'session' &&
      (!effort.createdAt ||
        marker.birthtimeMs <= 0 ||
        Date.parse(effort.createdAt) < marker.birthtime.getTime())
    ) {
      throw unavailable();
    }
    const common = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
    const [primary, linked, checkout] = await Promise.all([
      gitAt(root, common, execute),
      gitAt(path, common, execute),
      gitAt(path, ['rev-parse', '--show-toplevel'], execute),
    ]);
    if (!primary || primary !== linked || checkout.replace(/\r?\n$/u, '') !== path)
      throw unavailable();
    if (
      effort.type === 'worktree' &&
      (!expectedGeneration ||
        effort.checkoutGeneration !== expectedGeneration ||
        (await checkoutGeneration(selected)) !== expectedGeneration)
    )
      throw unavailable();
  } catch {
    throw unavailable();
  }
  return path;
}

async function verifiedCoreLaunchCheckout(
  repository: LocalRepository,
  expectedGeneration: string,
): Promise<string> {
  const unavailable = () => new ControlError(409, 'The repository’s core checkout is unavailable.');
  if (!repository.path || !isAbsolute(repository.path)) throw unavailable();
  try {
    const worktrees = await gitAt(
      repository.path,
      ['worktree', 'list', '--porcelain', '-z'],
      runCommand,
    );
    const core = await inspectCoreCheckout(worktrees, repository.slug, (args, path) =>
      gitAt(path, args, runCommand),
    );
    if (core?.generation === expectedGeneration) return core.path;
  } catch {
    throw unavailable();
  }
  throw unavailable();
}

function newEffortDraft(effort: Effort): string | undefined {
  const slug = effort.repository.toLowerCase();
  if (!/^[a-z\d_.-]+\/[a-z\d_.-]+$/u.test(slug) || !validNewEffortId(effort.id)) return undefined;
  const remote = GITHUB_EFFORT_ID.exec(effort.id);
  const branch = effort.branch;
  const prefix = 'hatsu:ren Continue work on ';
  if (remote?.[1] === effort.type && remote[2] === slug) {
    const resource = effort.type === 'issue' ? 'issues' : 'pull';
    return prefix + 'https://github.com/' + slug + '/' + resource + '/' + remote[3];
  }
  if (
    (effort.type === 'branch' || effort.type === 'worktree') &&
    branch &&
    DRAFT_BRANCH.test(branch)
  ) {
    return prefix + 'branch ' + branch + ' in ' + slug + ' (Watchman effort ' + effort.id + ')';
  }
  return prefix + slug + ' (Watchman effort ' + effort.id + ')';
}

export function launchPlans(
  action: EffortLaunch,
  launchers: Launchers,
  path?: string,
  effort?: Effort,
): LaunchPlan[] {
  if (action.action === 'folder') {
    return path ? [{ program: '/usr/bin/open', args: ['-b', 'com.apple.finder', path] }] : [];
  }
  const id = action.action === 'resume' ? SESSION_ID.exec(action.effortId)?.[2] : undefined;
  if (action.action === 'resume' && !id) return [];
  const cli = launchers.cli[action.surface];
  const args = id ? [SURFACES[action.surface].resume, id] : [];
  const plans: LaunchPlan[] = [];
  if (id && action.surface === 'codex' && launchers.codexApp) {
    plans.push({
      program: '/usr/bin/open',
      args: ['-a', launchers.codexApp, `codex://threads/${id}`],
    });
  }
  if (action.action === 'new' && action.surface === 'codex' && path && launchers.codexNew) {
    const url = new URL('codex://threads/new');
    url.searchParams.set('path', path);
    const draft = effort && newEffortDraft(effort);
    if (draft) url.searchParams.set('prompt', draft);
    plans.push({ program: '/usr/bin/open', args: ['-b', CODEX_BUNDLE_ID, url.href] });
  }
  if (!path || !cli) return plans;
  if (action.surface === 'claude' && launchers.claudeDesktop) {
    plans.push({ program: cli, args: ['--desktop', ...args], cwd: path });
  }
  plans.push({ program: '/usr/bin/osascript', args: ['-e', TERMINAL_SCRIPT, path, cli, ...args] });
  return plans;
}

async function runPlan(plan: LaunchPlan): Promise<void> {
  await exec(plan.program, plan.args, {
    cwd: plan.cwd,
    env: {
      HOME: homedir(),
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      LANG: 'en_US.UTF-8',
      NODE_ENV: 'production',
    },
    timeout: 8_000,
    maxBuffer: 32_768,
  });
}

export async function launchEffort(action: EffortLaunch): Promise<{ ok: true }> {
  const launchers = await discoverLaunchers();
  if (!launchers.canOpenFolder) throw new ControlError(501, 'Opening shortcuts requires macOS.');
  const effort =
    action.action === 'new' && ALMIGHTY_RUN_ID.test(action.effortId)
      ? managedRunRows(true, true).find(({ id }) => id === action.effortId)
      : await resolveEffort(action.effortId);
  if (
    !effort ||
    (action.action === 'resume' && effort.type !== 'session') ||
    (action.action === 'folder' && effort.type !== 'worktree')
  ) {
    throw new ControlError(404, 'The selected session or checkout is unavailable.');
  }

  // A verified Codex UUID can open directly even when its prior checkout is gone.
  // Every CLI fallback and all new sessions require a freshly verified checkout.
  if (action.action === 'resume' && action.surface === 'codex' && launchers.codexApp) {
    const [native] = launchPlans(action, launchers);
    if (
      native &&
      (await runPlan(native).then(
        () => true,
        () => false,
      ))
    )
      return { ok: true };
    launchers.codexApp = undefined;
  }
  const repository = await resolveEffortRepository(effort.repository);
  if (!repository) throw new ControlError(409, 'The tracked repository is unavailable.');
  const path =
    action.action === 'new'
      ? await verifiedCoreLaunchCheckout(repository, action.checkoutGeneration)
      : await verifiedLaunchCheckout(
          effort,
          repository,
          runCommand,
          action.action === 'folder' ? action.checkoutGeneration : undefined,
        );
  const plans = launchPlans(action, launchers, path, effort);
  if (!plans.length)
    throw new ControlError(503, 'The selected harness is unavailable on this Mac.');
  for (const plan of plans) {
    if (
      await runPlan(plan).then(
        () => true,
        () => false,
      )
    )
      return { ok: true };
  }
  throw new ControlError(503, 'Could not open the shortcut on this Mac.');
}
