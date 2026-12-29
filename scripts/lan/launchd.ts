import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { ensureEnvFile, loadLanConfig, type LanConfig } from './env.ts';
import { loadLanTls } from './tls.ts';

export const DEFAULT_LABEL = 'dev.zheref.watchman.lan';

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface CommandCall {
  exe: string;
  args: string[];
  cwd?: string;
  envKeys: string[];
}

export interface LanCliDeps {
  platform: NodeJS.Platform;
  uid: number;
  homeDir: string;
  repoRoot: string;
  nodePath: string;
  env: Readonly<Record<string, string | undefined>>;
  out: (line: string) => void;
  err: (line: string) => void;
  runCommand: (
    exe: string,
    args: readonly string[],
    opts?: { cwd?: string; env?: Readonly<Record<string, string | undefined>> },
  ) => Promise<CommandResult>;
}

export interface PlistTemplateValues {
  label: string;
  repoRoot: string;
  nodePath: string;
  homeDir: string;
  logDir: string;
  envFile: string;
}

export function xmlEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function renderPlistTemplate(template: string, values: PlistTemplateValues): string {
  const binPath = [
    dirname(values.nodePath),
    join(values.homeDir, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]
    .filter((path) => isAbsolute(path) && !path.includes(delimiter))
    .join(delimiter);
  return template
    .replaceAll('__LABEL__', xmlEscape(values.label))
    .replaceAll('__REPO_ROOT__', xmlEscape(values.repoRoot))
    .replaceAll('__NODE__', xmlEscape(values.nodePath))
    .replaceAll('__BIN_PATH__', xmlEscape(binPath))
    .replaceAll('__HOME__', xmlEscape(values.homeDir))
    .replaceAll('__LOG_DIR__', xmlEscape(values.logDir))
    .replaceAll('__ENV_FILE__', xmlEscape(values.envFile));
}

export interface LaunchdServiceState {
  loaded: boolean;
  state: string;
  pid: number | null;
  runAtLoad: boolean;
  keepAlive: boolean;
  lastExitCode: number | null;
}

export function parseLaunchctlPrint(stdout: string): LaunchdServiceState {
  const stateMatch = /^\s*state\s*=\s*(.+)$/m.exec(stdout);
  const pidMatch = /^\s*pid\s*=\s*(\d+)$/m.exec(stdout);
  const exitMatch = /^\s*last exit code\s*=\s*(-?\d+)/m.exec(stdout);
  const propsMatch = /^\s*properties\s*=\s*(.+)$/m.exec(stdout);
  const props = (propsMatch?.[1] ?? '').toLowerCase();

  return {
    loaded: true,
    state: stateMatch?.[1]?.trim() ?? 'unknown',
    pid: pidMatch ? Number(pidMatch[1]) : null,
    runAtLoad: /\brun\s*at\s*load\b/.test(props) || /RunAtLoad\s*=\s*1/i.test(stdout),
    keepAlive: props.includes('keepalive') || /KeepAlive\s*=\s*1/i.test(stdout),
    lastExitCode: exitMatch ? Number(exitMatch[1]) : null,
  };
}

function domainTarget(uid: number): string {
  return `gui/${uid}`;
}

function serviceTarget(uid: number, label: string): string {
  return `gui/${uid}/${label}`;
}

function pathsFor(deps: LanCliDeps, label = DEFAULT_LABEL) {
  const envFile =
    deps.env.WATCHMAN_LAN_ENV_FILE?.trim() || join(deps.homeDir, '.config', 'watchman', 'lan.env');
  const launchAgentsDir = join(deps.homeDir, 'Library', 'LaunchAgents');
  const plistPath = join(launchAgentsDir, `${label}.plist`);
  const logDir = join(deps.homeDir, 'Library', 'Logs', 'watchman');
  const templatePath = join(deps.repoRoot, 'apps', 'web', 'launchd', `${label}.plist.template`);
  const buildManifestPath = join(deps.repoRoot, 'apps', 'web', '.next', 'prerender-manifest.json');
  return { envFile, launchAgentsDir, plistPath, logDir, templatePath, buildManifestPath };
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function resolveLocalHostName(deps: LanCliDeps): Promise<string | null> {
  if (deps.platform !== 'darwin') return null;
  const res = await deps.runCommand('scutil', ['--get', 'LocalHostName']);
  if (res.code !== 0) return null;
  const host = res.stdout.trim();
  return host.length > 0 ? `${host}.local` : null;
}

function lanUrlFor(cfg: LanConfig, localHost: string | null): string {
  if (cfg.tls) return `https://${cfg.host}:${cfg.tls.port}/`;
  const host = cfg.host === '127.0.0.1' ? cfg.host : (localHost ?? '<LocalHostName>.local');
  return `http://${host}:${cfg.port}`;
}

function describePasswordStatus(cfg: LanConfig): string {
  if (cfg.credentialStatus.ok) return 'set (valid)';
  return `${cfg.credentialStatus.state} (${cfg.credentialStatus.reason})`;
}

async function hashFileIfExists(path: string): Promise<string | null> {
  try {
    const content = await readFile(path);
    return createHash('sha256').update(content).digest('hex');
  } catch {
    return null;
  }
}

function requireDarwin(deps: LanCliDeps, command: string): boolean {
  if (deps.platform !== 'darwin') {
    deps.err(`lan:${command}: macOS launchd is required (detected platform: ${deps.platform}).`);
    return false;
  }
  return true;
}

async function readServiceState(deps: LanCliDeps, label: string): Promise<LaunchdServiceState> {
  const res = await deps.runCommand('launchctl', ['print', serviceTarget(deps.uid, label)]);
  if (res.code !== 0) {
    return {
      loaded: false,
      state: 'not loaded',
      pid: null,
      runAtLoad: false,
      keepAlive: false,
      lastExitCode: null,
    };
  }
  return parseLaunchctlPrint(res.stdout);
}

async function cmdInstall(deps: LanCliDeps): Promise<number> {
  if (!requireDarwin(deps, 'install')) return 1;
  const p = pathsFor(deps);

  const envRes = await ensureEnvFile(p.envFile);
  await mkdir(p.logDir, { recursive: true, mode: 0o700 });
  await chmod(p.logDir, 0o700);
  await mkdir(p.launchAgentsDir, { recursive: true });

  const cfg = await loadLanConfig({
    envPath: p.envFile,
    homeDir: deps.homeDir,
    processEnv: deps.env,
  });
  if (!(await fileExists(p.buildManifestPath))) {
    deps.out('lan:install: no @watchman/web production build found; building now...');
    const buildRes = await deps.runCommand(
      'npm',
      ['run', 'build', '--workspace', '@watchman/web'],
      {
        cwd: deps.repoRoot,
        env: { ...deps.env, WATCHMAN_SNAPSHOT_DIR: undefined, NEXT_TELEMETRY_DISABLED: '1' },
      },
    );
    if (buildRes.code !== 0) {
      deps.err(`lan:install: @watchman/web build failed (exit ${buildRes.code}).`);
      return 1;
    }
  }

  const template = await readFile(p.templatePath, 'utf8');
  const rendered = renderPlistTemplate(template, {
    label: DEFAULT_LABEL,
    repoRoot: deps.repoRoot,
    nodePath: deps.nodePath,
    homeDir: deps.homeDir,
    logDir: p.logDir,
    envFile: p.envFile,
  });
  await writeFile(p.plistPath, rendered, { encoding: 'utf8', mode: 0o644 });

  // Unload any prior instance cleanly before bootstrapping the rendered plist.
  await deps.runCommand('launchctl', ['bootout', serviceTarget(deps.uid, DEFAULT_LABEL)]);
  const boot = await deps.runCommand('launchctl', [
    'bootstrap',
    domainTarget(deps.uid),
    p.plistPath,
  ]);
  if (boot.code !== 0) {
    deps.err(`lan:install: launchctl bootstrap failed (exit ${boot.code}): ${boot.stderr.trim()}`);
    return 1;
  }

  const localHost = await resolveLocalHostName(deps);
  const locked = !cfg.credentialStatus.ok || !!cfg.envFileModeWarning || cfg.parseErrors.length > 0;

  deps.out(`Watchman LAN agent installed (${DEFAULT_LABEL}).`);
  deps.out(`  checkout : ${deps.repoRoot}`);
  deps.out(`  plist    : ${p.plistPath}`);
  deps.out(
    `  env file : ${p.envFile} (${envRes.created ? 'created with placeholder' : 'existing kept'})`,
  );
  deps.out(`  password : ${describePasswordStatus(cfg)}`);
  deps.out(`  port     : ${cfg.port} (${locked ? 'locked on 127.0.0.1 only' : `LAN ${cfg.host}`})`);
  deps.out(`  logs     : ${p.logDir}`);
  if (locked) {
    deps.out(
      `  next step: edit ${p.envFile}, replace WATCHMAN_LAN_PASSWORD (12+ chars), then run: npm run lan:start`,
    );
  } else {
    deps.out(`  url      : ${lanUrlFor(cfg, localHost)}`);
  }
  return 0;
}

async function cmdStart(deps: LanCliDeps): Promise<number> {
  if (!requireDarwin(deps, 'start')) return 1;
  const p = pathsFor(deps);
  const cfg = await loadLanConfig({
    envPath: p.envFile,
    homeDir: deps.homeDir,
    processEnv: deps.env,
  });

  if (cfg.envFileModeWarning || cfg.parseErrors.length) {
    deps.err('lan:start: fix configuration errors and restrict the env file to mode 0600.');
    return 1;
  }
  if (!cfg.credentialStatus.ok) {
    deps.err(
      `lan:start: refusing to start on LAN — ${cfg.credentialStatus.reason}. ` +
        `Edit ${p.envFile} and set WATCHMAN_LAN_PASSWORD (at least 12 characters), then retry.`,
    );
    return 1;
  }

  if (!(await fileExists(p.plistPath))) {
    deps.err(
      `lan:start: LaunchAgent plist not found at ${p.plistPath}. Run npm run lan:install first.`,
    );
    return 1;
  }
  if (!(await fileExists(p.buildManifestPath))) {
    deps.err(
      'lan:start: @watchman/web production build is missing. Run npm run build --workspace @watchman/web first.',
    );
    return 1;
  }

  if (cfg.tls) await loadLanTls(cfg.tls, cfg.host);

  const state = await readServiceState(deps, DEFAULT_LABEL);
  if (!state.loaded) {
    const boot = await deps.runCommand('launchctl', [
      'bootstrap',
      domainTarget(deps.uid),
      p.plistPath,
    ]);
    if (boot.code !== 0) {
      deps.err(`lan:start: launchctl bootstrap failed (exit ${boot.code}): ${boot.stderr.trim()}`);
      return 1;
    }
  } else {
    const kick = await deps.runCommand('launchctl', [
      'kickstart',
      '-k',
      serviceTarget(deps.uid, DEFAULT_LABEL),
    ]);
    if (kick.code !== 0) {
      deps.err(`lan:start: launchctl kickstart failed (exit ${kick.code}): ${kick.stderr.trim()}`);
      return 1;
    }
  }

  const localHost = await resolveLocalHostName(deps);
  deps.out(`Launchd accepted the start request for ${DEFAULT_LABEL}.`);
  deps.out(`  configured URL : ${lanUrlFor(cfg, localHost)}`);
  if (cfg.tls) deps.out(`  local private view : http://127.0.0.1:${cfg.port}/`);
  deps.out('  To confirm the listeners started, run npm run lan:logs.');
  deps.out(`  password : set (valid)`);
  if (cfg.envFileModeWarning) deps.out(`  warning  : ${cfg.envFileModeWarning}`);
  return 0;
}

async function cmdStop(deps: LanCliDeps): Promise<number> {
  if (!requireDarwin(deps, 'stop')) return 1;
  const res = await deps.runCommand('launchctl', [
    'bootout',
    serviceTarget(deps.uid, DEFAULT_LABEL),
  ]);
  if (res.code === 0) {
    deps.out(`Watchman LAN service stopped (${DEFAULT_LABEL}).`);
    return 0;
  }
  if (
    /could not find service|no such process/i.test(res.stderr) ||
    res.code === 3 ||
    res.code === 113
  ) {
    deps.out(`Watchman LAN service is already stopped (${DEFAULT_LABEL}).`);
    return 0;
  }
  deps.err(`lan:stop: launchctl bootout failed (exit ${res.code}): ${res.stderr.trim()}`);
  return 1;
}

async function cmdStatus(deps: LanCliDeps): Promise<number> {
  const p = pathsFor(deps);
  const plistInstalled = await fileExists(p.plistPath);
  let plistCheckout = 'not installed';
  if (plistInstalled) {
    const xml = await readFile(p.plistPath, 'utf8');
    const wdMatch = /<key>WorkingDirectory<\/key>\s*<string>([^<]+)<\/string>/.exec(xml);
    plistCheckout = wdMatch?.[1] ?? 'unknown';
  }

  const svc =
    deps.platform === 'darwin'
      ? await readServiceState(deps, DEFAULT_LABEL)
      : {
          loaded: false,
          state: `unsupported platform (${deps.platform})`,
          pid: null,
          runAtLoad: false,
          keepAlive: false,
          lastExitCode: null,
        };

  const cfg = await loadLanConfig({
    envPath: p.envFile,
    homeDir: deps.homeDir,
    processEnv: deps.env,
  });
  const localHost = await resolveLocalHostName(deps);
  const snapExists = cfg.snapshotDir ? await fileExists(cfg.snapshotDir) : false;
  const locked = !cfg.credentialStatus.ok || !!cfg.envFileModeWarning || cfg.parseErrors.length > 0;

  const serviceLine = svc.loaded
    ? svc.pid !== null
      ? `${svc.state} (PID ${svc.pid})`
      : svc.state
    : 'not loaded';

  deps.out(`Watchman LAN status (${DEFAULT_LABEL})`);
  deps.out(`  service      : ${serviceLine}`);
  if (svc.lastExitCode !== null) deps.out(`  last exit    : ${svc.lastExitCode}`);
  if (svc.loaded) {
    deps.out(
      `  launchd      : RunAtLoad=${svc.runAtLoad ? 'true' : 'false'}, KeepAlive=${svc.keepAlive ? 'true' : 'false'}`,
    );
  }
  deps.out(`  plist        : ${plistInstalled ? p.plistPath : 'not installed'}`);
  deps.out(`  checkout     : ${plistCheckout}`);
  deps.out(`  env file     : ${p.envFile} (${cfg.envFileExists ? 'present' : 'missing'})`);
  if (cfg.envFileModeWarning) deps.out(`  permissions  : WARNING — ${cfg.envFileModeWarning}`);
  deps.out(`  password     : ${describePasswordStatus(cfg)}`);
  deps.out(
    `  port / bind  : ${cfg.port} (${locked ? 'locked — 127.0.0.1 only' : `${cfg.host} — LAN`})`,
  );
  deps.out(
    `  snapshots    : ${cfg.snapshotDir ? (snapExists ? 'configured (directory exists)' : 'configured (directory missing — tiles show "no data")') : 'unset (synthetic fixture)'}`,
  );
  deps.out(`  configured URL : ${lanUrlFor(cfg, localHost)}`);
  if (locked) {
    deps.out(
      `  action       : service is LOCKED until WATCHMAN_LAN_PASSWORD is set (12+ chars) in ${p.envFile} and npm run lan:start is run.`,
    );
  }
  return 0;
}

async function cmdLogs(deps: LanCliDeps, args: readonly string[]): Promise<number> {
  let maxLines = 50;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--lines' && args[i + 1]) {
      const parsed = Number(args[++i]);
      if (!Number.isInteger(parsed) || parsed < 1) {
        deps.err('lan:logs: --lines must be a positive integer.');
        return 2;
      }
      maxLines = parsed;
    }
  }
  const p = pathsFor(deps);
  const files = [
    { label: 'stdout', path: join(p.logDir, 'lan.stdout.log') },
    { label: 'stderr', path: join(p.logDir, 'lan.stderr.log') },
  ];
  for (const file of files) {
    deps.out(`--- ${file.label}: ${file.path} ---`);
    if (!(await fileExists(file.path))) {
      deps.out('(no log file yet)');
      continue;
    }
    const text = await readFile(file.path, 'utf8');
    const lines = text.split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    const tail = lines.slice(-maxLines);
    if (tail.length === 0) deps.out('(empty)');
    else for (const line of tail) deps.out(line);
  }
  return 0;
}

async function cmdUpdate(deps: LanCliDeps): Promise<number> {
  if (!requireDarwin(deps, 'update')) return 1;

  const statusRes = await deps.runCommand('git', ['status', '--porcelain'], { cwd: deps.repoRoot });
  if (statusRes.code !== 0) {
    deps.err(`lan:update: could not check git status (exit ${statusRes.code}).`);
    return 1;
  }
  if (statusRes.stdout.trim().length > 0) {
    deps.err('lan:update: refusing to update a dirty working tree (uncommitted changes present).');
    return 1;
  }

  const lockPath = join(deps.repoRoot, 'package-lock.json');
  const lockBefore = await hashFileIfExists(lockPath);

  const pullRes = await deps.runCommand('git', ['pull', '--ff-only'], { cwd: deps.repoRoot });
  if (pullRes.code !== 0) {
    deps.err(
      `lan:update: git pull --ff-only failed (exit ${pullRes.code}): ${pullRes.stderr.trim()}`,
    );
    return 1;
  }

  const lockAfter = await hashFileIfExists(lockPath);
  if (lockBefore !== lockAfter) {
    deps.out('lan:update: package-lock.json changed; running npm ci...');
    const ciRes = await deps.runCommand('npm', ['ci'], { cwd: deps.repoRoot });
    if (ciRes.code !== 0) {
      deps.err(`lan:update: npm ci failed (exit ${ciRes.code}).`);
      return 1;
    }
  }

  // Explicitly clear inherited snapshot paths in the child process too.
  const buildEnv = { ...deps.env, NEXT_TELEMETRY_DISABLED: '1', WATCHMAN_SNAPSHOT_DIR: undefined };

  deps.out('lan:update: rebuilding @watchman/web...');
  const buildRes = await deps.runCommand('npm', ['run', 'build', '--workspace', '@watchman/web'], {
    cwd: deps.repoRoot,
    env: buildEnv,
  });
  if (buildRes.code !== 0) {
    deps.err(`lan:update: build failed (exit ${buildRes.code}).`);
    return 1;
  }

  const svc = await readServiceState(deps, DEFAULT_LABEL);
  if (svc.loaded) {
    const kick = await deps.runCommand('launchctl', [
      'kickstart',
      '-k',
      serviceTarget(deps.uid, DEFAULT_LABEL),
    ]);
    if (kick.code !== 0) {
      deps.err(`lan:update: launchctl kickstart failed (exit ${kick.code}): ${kick.stderr.trim()}`);
      return 1;
    }
    deps.out(`Watchman LAN updated. Launchd accepted the restart request for ${DEFAULT_LABEL}.`);
  } else {
    deps.out(
      'Watchman LAN updated and rebuilt (agent is not currently loaded; run npm run lan:install or lan:start).',
    );
  }
  return 0;
}

async function cmdUninstall(deps: LanCliDeps): Promise<number> {
  if (!requireDarwin(deps, 'uninstall')) return 1;
  const p = pathsFor(deps);

  await deps.runCommand('launchctl', ['bootout', serviceTarget(deps.uid, DEFAULT_LABEL)]);

  const existed = await fileExists(p.plistPath);
  if (existed) {
    await rm(p.plistPath, { force: true });
    deps.out(`Watchman LAN agent uninstalled (removed ${p.plistPath}).`);
  } else {
    deps.out(`Watchman LAN agent is already uninstalled (${p.plistPath} not present).`);
  }
  deps.out(`  kept env file : ${p.envFile}`);
  deps.out(`  kept logs     : ${p.logDir}`);
  return 0;
}

const USAGE = 'usage: node scripts/lan/cli.ts <install|start|stop|status|logs|update|uninstall>';

/** Dispatches the lan:* management subcommands using injected OS/command dependencies. */
export async function runLanCli(argv: readonly string[], deps: LanCliDeps): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case 'install':
      return cmdInstall(deps);
    case 'start':
      return cmdStart(deps);
    case 'stop':
      return cmdStop(deps);
    case 'status':
      return cmdStatus(deps);
    case 'logs':
      return cmdLogs(deps, rest);
    case 'update':
      return cmdUpdate(deps);
    case 'uninstall':
      return cmdUninstall(deps);
    case '--help':
    case '-h':
      deps.out(USAGE);
      return 0;
    default:
      deps.err(`lan: unknown command "${sub ?? ''}"\n${USAGE}`);
      return 2;
  }
}
