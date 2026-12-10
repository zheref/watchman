import 'server-only';

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { ControlError } from './access';

export interface Command {
  tool: 'git' | 'gh' | 'nen' | 'nen-legacy' | 'security';
  args: string[];
  cwd?: string;
  input?: string;
  token?: string;
  timeoutMs?: number;
  normalExitCodes?: number[];
  signal?: AbortSignal;
}

export type ExecuteCommand = (command: Command) => Promise<string>;

function commandEnv(command: Command): NodeJS.ProcessEnv {
  return {
    HOME: homedir(),
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
    NODE_ENV: 'production',
    GH_CONFIG_DIR: process.env.GH_CONFIG_DIR,
    GH_HOST: 'github.com',
    GH_PROMPT_DISABLED: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    ...(command.tool === 'git' ? { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } : {}),
    NO_COLOR: '1',
    ...(command.token ? { GH_TOKEN: command.token } : {}),
  };
}

// Release SHA256SUMS for Nen v0.30.0. Never run a repo-supplied compatibility binary.
const LEGACY_NEN_DIGESTS: Readonly<Record<string, string>> = {
  'darwin-arm64': '2eaa60a24b9cb69a688afd33a4b37254d1a715e4986e7f7968636166859e1c6b',
  'linux-x64': '91e8bc2b32fa589ba1bb01966a8b2f6c19e9e0a4f0ddbfd3446fc8e04c73da86',
};

async function legacyNenExecutable(): Promise<string> {
  const host = process.platform + '-' + process.arch;
  const digest = LEGACY_NEN_DIGESTS[host];
  try {
    const home = await realpath(homedir());
    const executable = join(home, '.cache', 'nen', 'zheref_nen', 'v0.30.0', 'nen-' + host);
    const details = await lstat(executable);
    if (
      digest &&
      details.isFile() &&
      details.uid === process.getuid?.() &&
      (details.mode & 0o022) === 0 &&
      (details.mode & 0o100) !== 0 &&
      (await realpath(executable)) === executable
    ) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(executable)) hash.update(chunk);
      if (hash.digest('hex') === digest) return executable;
    }
  } catch {
    // An absent or unreadable cache is not an installed executable.
  }
  throw new ControlError(
    503,
    'Nen 0.30.0 is required by this legacy workflow and its verified cached binary is unavailable.',
  );
}

export const runCommand: ExecuteCommand = async (command) => {
  const tool =
    command.tool === 'nen-legacy'
      ? await legacyNenExecutable()
      : command.tool === 'security'
        ? '/usr/bin/security'
        : command.tool;
  return new Promise((resolve, reject) => {
    const signal = AbortSignal.any([
      AbortSignal.timeout(command.timeoutMs ?? 30_000),
      ...(command.signal ? [command.signal] : []),
    ]);
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const child = spawn(tool, command.args, {
      cwd: command.cwd ?? homedir(),
      env: commandEnv(command),
      shell: false,
      stdio: [command.input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let overflow = false;

    const abort = () => child.kill('SIGKILL');
    signal.addEventListener('abort', abort, { once: true });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(command.input);
    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > 1_048_576) {
        overflow = true;
        child.kill('SIGKILL');
      } else {
        chunks.push(chunk);
      }
    });
    child.once('error', () => {
      signal.removeEventListener('abort', abort);
      reject(new ControlError(503, `The ${command.tool} CLI could not start.`));
    });
    child.once('close', (code) => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) reject(signal.reason);
      else if (overflow || code === null || !(command.normalExitCodes ?? [0]).includes(code)) {
        reject(new ControlError(502, `The ${command.tool} CLI could not complete this operation.`));
      } else {
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });
  });
};
