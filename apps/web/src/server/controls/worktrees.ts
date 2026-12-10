import 'server-only';

import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import type { Effort } from '@/lib/efforts';
import { ControlError } from './access';
import { runCommand, type ExecuteCommand } from './commands';

export interface LocalRepository {
  slug: string;
  path?: string;
  defaultBranch?: string;
}

interface GitWorktree {
  path: string;
  locked: boolean;
}

export function parseWorktrees(output: string): GitWorktree[] {
  return output.split('\0\0').flatMap((entry) => {
    const [path, ...fields] = entry.split('\0');
    if (!path?.startsWith('worktree ')) return [];
    return [
      {
        path: path.slice('worktree '.length),
        locked: fields.some((field) => field === 'locked' || field.startsWith('locked ')),
      },
    ];
  });
}

export function gitAt(
  repository: string,
  args: string[],
  execute: ExecuteCommand,
  signal?: AbortSignal,
) {
  return execute({
    tool: 'git',
    args: [
      '-C',
      repository,
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      ...args,
    ],
    signal,
  });
}

export async function verifiedLocalRepository(
  repository: LocalRepository,
  execute: ExecuteCommand,
  signal?: AbortSignal,
): Promise<string> {
  if (!repository.path || !isAbsolute(repository.path)) {
    throw new ControlError(409, 'This repository has no known local checkout.');
  }
  const path = await realpath(repository.path);
  const configured = (
    await gitAt(path, ['config', '--local', '--get', 'remote.origin.url'], execute, signal)
  ).trim();
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9_.-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/iu.exec(
      configured,
    );
  if (match?.[1]?.toLowerCase() !== repository.slug.toLowerCase()) {
    throw new ControlError(
      409,
      'The local checkout no longer matches the tracked GitHub repository.',
    );
  }
  return path;
}

export async function requirePlainCheckout(
  path: string,
  execute: ExecuteCommand,
  signal?: AbortSignal,
) {
  const names = await gitAt(
    path,
    ['config', '--local', '--includes', '--list', '--name-only', '-z'],
    execute,
    signal,
  );
  if (names.split('\0').some((name) => /^filter\..+\.(?:clean|smudge|process)$/iu.test(name))) {
    throw new ControlError(
      409,
      'Almighty cannot create a checkout that uses executable Git filters.',
    );
  }
}

export async function worktreeDestination(slug: string, name: string): Promise<string> {
  const home = await realpath(homedir());
  const root = join(home, '.codex', 'worktrees');
  await mkdir(root, { recursive: true });
  if ((await realpath(root)) !== root)
    throw new ControlError(409, 'The managed worktree root must be a direct directory.');
  const key = createHash('sha256')
    .update(slug.toLowerCase())
    .update('\0')
    .update(name)
    .digest('hex')
    .slice(0, 16);
  const container = join(root, 'almighty-' + key);
  await mkdir(container, { mode: 0o700, recursive: true });
  const details = await lstat(container);
  if (!details.isDirectory() || (await realpath(container)) !== container) {
    throw new ControlError(409, 'The managed worktree path is unavailable.');
  }
  return join(container, basename(slug));
}

export async function updateWorktree(
  effort: Effort,
  repository: LocalRepository,
  kind: 'worktree-create' | 'worktree-lock' | 'worktree-unlock',
  execute: ExecuteCommand = runCommand,
): Promise<{ path: string; locked: boolean }> {
  const path = await verifiedLocalRepository(repository, execute);
  if (kind === 'worktree-create') {
    const branch = effort.branch;
    if (
      (effort.type !== 'branch' && effort.type !== 'pull-request') ||
      !branch ||
      branch.startsWith('-')
    ) {
      throw new ControlError(409, 'Select an effort with an existing local branch.');
    }
    await gitAt(path, ['check-ref-format', 'refs/heads/' + branch], execute);
    const ref = 'refs/heads/' + branch;
    const head = (await gitAt(path, ['rev-parse', '--verify', ref + '^{commit}'], execute)).trim();
    const fromPr = effort.type === 'pull-request';
    if (
      fromPr &&
      (!effort.worktreeEligible ||
        !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(effort.expectedHeadOid ?? '') ||
        head !== effort.expectedHeadOid)
    ) {
      throw new ControlError(
        409,
        'The local branch no longer matches the verified pull request head.',
      );
    }
    await requirePlainCheckout(path, execute);
    const destination = await worktreeDestination(
      repository.slug,
      fromPr ? `${branch}@${head}` : branch,
    );
    const checkout = fromPr ? ['--detach', '--', destination, head] : ['--', destination, branch];
    await gitAt(path, ['worktree', 'add', '--no-guess-remote', ...checkout], execute);
    return { path: destination, locked: false };
  }

  if (effort.type !== 'worktree' || !effort.path) {
    throw new ControlError(409, 'Select a registered linked worktree.');
  }
  const registered = parseWorktrees(
    await gitAt(path, ['worktree', 'list', '--porcelain', '-z'], execute),
  );
  const linked = registered.slice(1).find((candidate) => candidate.path === effort.path);
  if (!linked) throw new ControlError(409, 'The linked worktree is no longer registered.');
  const operation = kind === 'worktree-lock' ? 'lock' : 'unlock';
  if (linked.locked !== (operation === 'lock')) {
    await gitAt(path, ['worktree', operation, '--', linked.path], execute);
  }
  return { path: linked.path, locked: operation === 'lock' };
}
