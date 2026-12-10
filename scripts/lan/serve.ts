import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLanConfig } from './env.ts';
import {
  LanBindRefusedError,
  createLanServer,
  type RequestHandler,
  type RunningLanServer,
} from './server.ts';
import { loadLanTls } from './tls.ts';

export interface PrerenderRevalidationInfo {
  revalidateToken: string | undefined;
  revalidatableRoutes: Set<string>;
}

/**
 * Reads `.next/prerender-manifest.json` for the server-side revalidation token and every route
 * that declares a positive `initialRevalidateSeconds` (today `/`, `/attention`, `/flow`,
 * `/spend`, `/metrics`). Kept strictly in server memory; never logged or exposed to clients.
 */
export async function readPrerenderRevalidationInfo(
  webDir: string,
): Promise<PrerenderRevalidationInfo> {
  const manifestPath = join(webDir, '.next', 'prerender-manifest.json');
  const revalidatableRoutes = new Set<string>();
  try {
    const raw = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      preview?: { previewModeId?: unknown };
      routes?: Record<string, { initialRevalidateSeconds?: unknown }>;
    };
    const token =
      typeof raw.preview?.previewModeId === 'string' && raw.preview.previewModeId.length > 0
        ? raw.preview.previewModeId
        : undefined;
    if (raw.routes && typeof raw.routes === 'object') {
      for (const [route, meta] of Object.entries(raw.routes)) {
        if (
          typeof meta?.initialRevalidateSeconds === 'number' &&
          meta.initialRevalidateSeconds > 0
        ) {
          revalidatableRoutes.add(route);
        }
      }
    }
    return { revalidateToken: token, revalidatableRoutes };
  } catch {
    return { revalidateToken: undefined, revalidatableRoutes };
  }
}

export interface ServeDeps {
  repoRoot: string;
  processEnv: Record<string, string | undefined>;
  prepareNext: (
    webDir: string,
    hostname: string,
    port: number,
  ) => Promise<{
    handler: RequestHandler;
    close: () => Promise<void>;
  }>;
  log: (line: string) => void;
  err: (line: string) => void;
}

export async function defaultPrepareNext(
  webDir: string,
  hostname: string,
  port: number,
): Promise<{ handler: RequestHandler; close: () => Promise<void> }> {
  const require = createRequire(join(webDir, 'package.json'));
  const nextFactory = require('next') as (opts: {
    dev: boolean;
    dir: string;
    hostname: string;
    port: number;
  }) => {
    prepare: () => Promise<void>;
    getRequestHandler: () => RequestHandler;
    close: () => Promise<void>;
  };
  const app = nextFactory({ dev: false, dir: webDir, hostname, port });
  await app.prepare();
  return {
    handler: app.getRequestHandler(),
    close: () => app.close(),
  };
}

export interface StartedServeProcess {
  running: RunningLanServer;
  shutdown: () => Promise<void>;
}

/**
 * Starts the Watchman LAN server using `lan.env` (never sourced) and fails closed if credentials
 * are missing, empty, placeholder, or too short.
 */
export async function startServeProcess(
  argv: readonly string[],
  deps: ServeDeps,
): Promise<StartedServeProcess> {
  const lockedOnLoopback = argv.includes('--locked-loopback');
  const cfg = await loadLanConfig({ processEnv: deps.processEnv });

  if (cfg.parseErrors.length > 0) {
    deps.err(`lan: warning: ${cfg.parseErrors.length} malformed line(s) in ${cfg.envPath}`);
  }
  if (cfg.envFileModeWarning) {
    deps.err(`lan: warning: ${cfg.envFileModeWarning}`);
  }

  const tls = cfg.tls ? await loadLanTls(cfg.tls, cfg.host) : undefined;
  const webDir = join(deps.repoRoot, 'apps', 'web');
  const reval = await readPrerenderRevalidationInfo(webDir);

  let closeNext: (() => Promise<void>) | undefined;

  try {
    const running = await createLanServer({
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.envFileModeWarning || cfg.parseErrors.length ? undefined : cfg.password,
      tls,
      snapshotDir: cfg.snapshotDir,
      lockedOnLoopback,
      revalidateToken: reval.revalidateToken,
      revalidatableRoutes: reval.revalidatableRoutes,
      prepareHandler: async () => {
        Object.assign(deps.processEnv, cfg.effortEnvironment);
        if (cfg.snapshotDir !== undefined) {
          deps.processEnv.WATCHMAN_SNAPSHOT_DIR = cfg.snapshotDir;
        }
        const nextApp = await deps.prepareNext(webDir, cfg.host, cfg.port);
        closeNext = nextApp.close;
        return nextApp.handler;
      },
      log: deps.log,
    });

    return {
      running,
      shutdown: async () => {
        try {
          await running.close();
        } finally {
          await closeNext?.();
        }
      },
    };
  } catch (error) {
    try {
      await closeNext?.();
    } catch {
      deps.err('lan: error closing Next after listener startup failed');
    }
    throw error;
  }
}

interface ServeProcessHooks {
  once: (signal: 'SIGTERM' | 'SIGINT', callback: () => void) => void;
  exit: (code: number) => void;
  setExitCode: (code: number) => void;
}

/** Connects the service lifecycle to the launcher without changing the authentication gate. */
export async function runLanEntrypoint(
  argv: readonly string[],
  deps: ServeDeps,
  hooks: ServeProcessHooks,
): Promise<void> {
  let started: StartedServeProcess;
  try {
    started = await startServeProcess(argv, deps);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'unexpected error starting Watchman LAN server';
    deps.err(`lan: ${message}`);
    hooks.setExitCode(error instanceof LanBindRefusedError ? 2 : 1);
    return;
  }

  let stopping = false;
  const handleSignal = (signal: 'SIGTERM' | 'SIGINT') => {
    if (stopping) return;
    stopping = true;
    deps.log(`lan: received ${signal}; shutting down...`);
    void started.shutdown().then(
      () => hooks.exit(0),
      () => hooks.exit(1),
    );
  };
  hooks.once('SIGTERM', () => handleSignal('SIGTERM'));
  hooks.once('SIGINT', () => handleSignal('SIGINT'));
}

const selfPath = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && resolve(process.argv[1]) === selfPath) {
  void runLanEntrypoint(
    process.argv.slice(2),
    {
      repoRoot: resolve(dirname(selfPath), '../..'),
      processEnv: process.env,
      prepareNext: defaultPrepareNext,
      log: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    },
    {
      once: (signal, callback) => {
        process.once(signal, callback);
      },
      exit: (code) => process.exit(code),
      setExitCode: (code) => {
        process.exitCode = code;
      },
    },
  );
}
