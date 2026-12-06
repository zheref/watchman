import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runLanCli, type CommandResult, type LanCliDeps } from './launchd.ts';

export function execCommand(
  exe: string,
  args: readonly string[],
  opts?: { cwd?: string; env?: Readonly<Record<string, string | undefined>> },
): Promise<CommandResult> {
  return new Promise((resolvePromise) => {
    execFile(
      exe,
      [...args],
      {
        cwd: opts?.cwd,
        env: opts?.env ? { ...process.env, ...opts.env } : process.env,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolvePromise({
          code,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        });
      },
    );
  });
}

export function nodeLanCliDeps(repoRoot: string): LanCliDeps {
  return {
    platform: process.platform,
    uid: typeof process.getuid === 'function' ? process.getuid() : 0,
    homeDir: process.env.HOME ?? homedir(),
    repoRoot,
    nodePath: process.execPath,
    env: process.env,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    runCommand: execCommand,
  };
}

const selfPath = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && resolve(process.argv[1]) === selfPath) {
  const repoRoot = resolve(dirname(selfPath), '../..');
  runLanCli(process.argv.slice(2), nodeLanCliDeps(repoRoot)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      const msg = error instanceof Error ? error.message : 'unexpected error';
      process.stderr.write(`lan: ${msg}\n`);
      process.exitCode = 1;
    },
  );
}
