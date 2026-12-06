import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execCommand, nodeLanCliDeps } from './cli.ts';
import { PLACEHOLDER_PASSWORD } from './env.ts';
import { readPrerenderRevalidationInfo, startServeProcess } from './serve.ts';
import { LanBindRefusedError } from './server.ts';

const testPassword = randomUUID();
let tempRoot: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'watchman-lan-serve-'));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe('readPrerenderRevalidationInfo', () => {
  it('extracts previewModeId and only routes with positive initialRevalidateSeconds', async () => {
    const webDir = join(tempRoot, 'apps', 'web');
    await mkdir(join(webDir, '.next'), { recursive: true });
    await writeFile(
      join(webDir, '.next', 'prerender-manifest.json'),
      JSON.stringify({
        preview: { previewModeId: 'tok-123' },
        routes: {
          '/': { initialRevalidateSeconds: 900 },
          '/attention': { initialRevalidateSeconds: 900 },
          '/theme': { initialRevalidateSeconds: false },
          '/_not-found': { initialRevalidateSeconds: false },
        },
      }),
    );

    const info = await readPrerenderRevalidationInfo(webDir);
    expect(info.revalidateToken).toBe('tok-123');
    expect([...info.revalidatableRoutes].sort()).toEqual(['/', '/attention']);
  });

  it('returns empty info cleanly when prerender-manifest.json is absent', async () => {
    const info = await readPrerenderRevalidationInfo(join(tempRoot, 'missing'));
    expect(info.revalidateToken).toBeUndefined();
    expect(info.revalidatableRoutes.size).toBe(0);
  });
});

describe('startServeProcess', () => {
  it('refuses non-loopback startup with placeholder password unless --locked-loopback is passed', async () => {
    const envPath = join(tempRoot, 'lan.env');
    await writeFile(
      envPath,
      `WATCHMAN_LAN_USER=watchman\nWATCHMAN_LAN_PASSWORD=${PLACEHOLDER_PASSWORD}\nWATCHMAN_LAN_PORT=4777\n`,
      { mode: 0o600 },
    );

    const prepareNext = vi.fn();
    await expect(
      startServeProcess([], {
        repoRoot: tempRoot,
        processEnv: {
          WATCHMAN_LAN_ENV_FILE: envPath,
          HOME: tempRoot,
          WATCHMAN_LAN_HOST: '192.168.1.10',
        },
        prepareNext,
        log: () => {},
        err: () => {},
      }),
    ).rejects.toBeInstanceOf(LanBindRefusedError);
    expect(prepareNext).not.toHaveBeenCalled();
  });

  it('refuses a readable-by-others credential file before preparing Next', async () => {
    const envPath = join(tempRoot, 'lan.env');
    await writeFile(envPath, `WATCHMAN_LAN_PASSWORD=${testPassword}`);
    await chmod(envPath, 0o644);
    const prepareNext = vi.fn();
    await expect(
      startServeProcess([], {
        repoRoot: tempRoot,
        processEnv: { WATCHMAN_LAN_ENV_FILE: envPath, WATCHMAN_LAN_HOST: '192.168.1.10' },
        prepareNext,
        log: () => {},
        err: () => {},
      }),
    ).rejects.toBeInstanceOf(LanBindRefusedError);
    expect(prepareNext).not.toHaveBeenCalled();
  });

  it('starts in locked loopback mode with --locked-loopback and serves 503 without loading Next', async () => {
    const envPath = join(tempRoot, 'lan.env');
    await writeFile(
      envPath,
      `WATCHMAN_LAN_USER=watchman\nWATCHMAN_LAN_PASSWORD=${PLACEHOLDER_PASSWORD}\nWATCHMAN_LAN_PORT=4777\n`,
      { mode: 0o600 },
    );
    const prepareNext = vi.fn();
    const errors: string[] = [];

    // Use a real ephemeral port via a valid env override on loopback only
    const started = await startServeProcess(['--locked-loopback'], {
      repoRoot: tempRoot,
      processEnv: {
        WATCHMAN_LAN_ENV_FILE: envPath,
        WATCHMAN_LAN_PORT: '14779',
        HOME: tempRoot,
      },
      prepareNext,
      log: () => {},
      err: (line) => errors.push(line),
    });
    try {
      expect(started.running.locked).toBe(true);
      expect(started.running.boundHost).toBe('127.0.0.1');
      expect(prepareNext).not.toHaveBeenCalled();
      const res = await fetch(`http://127.0.0.1:${started.running.boundPort}/`);
      expect(res.status).toBe(503);
    } finally {
      await started.shutdown();
    }
  });

  it('sets WATCHMAN_SNAPSHOT_DIR from lan.env and prepares Next when credentials are valid', async () => {
    const envPath = join(tempRoot, 'lan.env');
    const snapDir = join(tempRoot, 'snaps');
    await mkdir(snapDir);
    await writeFile(
      envPath,
      [
        'WATCHMAN_LAN_USER=watchman',
        `WATCHMAN_LAN_PASSWORD=${testPassword}`,
        'WATCHMAN_LAN_PORT=14780',
        `WATCHMAN_SNAPSHOT_DIR=${snapDir}`,
      ].join('\n'),
      { mode: 0o600 },
    );

    const closeNext = vi.fn(async () => {});
    const procEnv: Record<string, string | undefined> = {
      WATCHMAN_LAN_ENV_FILE: envPath,
      WATCHMAN_LAN_HOST: '127.0.0.1',
      HOME: tempRoot,
    };

    const started = await startServeProcess([], {
      repoRoot: tempRoot,
      processEnv: procEnv,
      prepareNext: async () => ({
        handler: (_req, res) => {
          res.writeHead(200);
          res.end('ok-next');
        },
        close: closeNext,
      }),
      log: () => {},
      err: () => {},
    });
    try {
      expect(started.running.locked).toBe(false);
      expect(procEnv.WATCHMAN_SNAPSHOT_DIR).toBe(snapDir);

      const unauth = await fetch(`http://127.0.0.1:${started.running.boundPort}/`);
      expect(unauth.status).toBe(401);

      const authHeader = `Basic ${Buffer.from(`watchman:${testPassword}`).toString('base64')}`;
      const ok = await fetch(`http://127.0.0.1:${started.running.boundPort}/`, {
        headers: { authorization: authHeader },
      });
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe('ok-next');
    } finally {
      await started.shutdown();
    }
    expect(closeNext).toHaveBeenCalledTimes(1);
  });
});

describe('cli helpers', () => {
  it('execCommand captures exit code, stdout, and stderr cleanly', async () => {
    const ok = await execCommand(process.execPath, ['-e', 'process.stdout.write("hi")']);
    expect(ok).toEqual({ code: 0, stdout: 'hi', stderr: '' });

    const fail = await execCommand(process.execPath, ['-e', 'process.exit(3)']);
    expect(fail.code).toBe(3);

    const deps = nodeLanCliDeps(tempRoot);
    expect(deps.repoRoot).toBe(tempRoot);
    expect(deps.nodePath).toBe(process.execPath);
  });
});
