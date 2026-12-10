import 'server-only';

import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { AlmightyAction } from '@/lib/controls';
import type { Effort } from '@/lib/efforts';
import {
  invalidateLocalEfforts,
  refreshEffort,
  resolveEffort,
  resolveEffortRepository,
} from '@/server/efforts';
import { ControlError } from './access';
import { codeWriteConfigured, writeCode } from './code-write';
import { runCommand, type Command, type ExecuteCommand } from './commands';
import { startManagedRun, stopManagedRun } from './runs';
import { updateWorktree, type LocalRepository } from './worktrees';

const slugPattern = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/iu;
const activeTargets = new Set<string>();

type GitHubAction = Exclude<
  AlmightyAction,
  { kind: 'worktree-create' | 'worktree-lock' | 'worktree-unlock' | 'run-stop' | 'hatsu-launch' }
>;
type HatsuAction = Extract<AlmightyAction, { kind: 'hatsu-launch' }>;

function targetNumber(effort: Effort): string {
  if (
    (effort.type !== 'issue' && effort.type !== 'pull-request') ||
    !Number.isSafeInteger(effort.number) ||
    !effort.number ||
    effort.number < 1
  ) {
    throw new ControlError(409, 'Select an issue or pull request.');
  }
  return String(effort.number);
}

export function githubCommand(action: GitHubAction, effort: Effort, slug: string): Command {
  const target = targetNumber(effort);
  const type = effort.type === 'issue' ? 'issue' : 'pr';
  const args = ['--repo', 'github.com/' + slug, type];
  switch (action.kind) {
    case 'assign':
    case 'unassign':
      return {
        tool: 'gh',
        args: [
          ...args,
          'edit',
          target,
          `--${action.kind === 'assign' ? 'add' : 'remove'}-assignee=${action.assignee}`,
        ],
      };
    case 'add-label':
    case 'remove-label':
      return { tool: 'gh', args: [...args, 'edit', target, `--${action.kind}=${action.label}`] };
    case 'comment':
      return {
        tool: 'gh',
        args: [...args, 'comment', target, '--body-file', '-'],
        input: action.body,
      };
    case 'close':
    case 'reopen':
      if (effort.type === 'pull-request' && effort.status === 'delivered') {
        throw new ControlError(409, 'A merged pull request is immutable.');
      }
      return { tool: 'gh', args: [...args, action.kind, target] };
    default:
      throw new ControlError(400, 'Unsupported GitHub action.');
  }
}

export function hatsuCommand(
  action: Exclude<HatsuAction, { workflow: 'code-write' | 'apply-edits' }>,
  effort: Effort,
  repository: LocalRepository,
): Command {
  const repoArgs = repository.path ? ['--repo', repository.path] : [];
  if (action.workflow === 'backlog-state') {
    return {
      tool: 'nen',
      args: ['backlog', 'fetch', '--repo-slug', repository.slug, '--limit', '100', ...repoArgs],
    };
  }
  if (effort.type !== 'pull-request')
    throw new ControlError(409, 'Select a pull request for this Hatsu workflow.');
  const number = targetNumber(effort);
  const target = ['--gh-repo', repository.slug, ...repoArgs];
  if (action.workflow === 'review-state') {
    return {
      tool: 'nen',
      args: ['pr', 'threads', 'list', '--target', repository.slug, '--pr', number, ...repoArgs],
    };
  }
  if (action.workflow === 'izanami') {
    return {
      tool: 'nen',
      args: [
        'watch',
        'until',
        '--pr',
        number,
        '--until',
        action.condition,
        '--interval-ms',
        '30000',
        '--max-iterations',
        String(action.maxIterations),
        '--json',
        ...target,
      ],
      timeoutMs: 12 * 60 * 1_000,
      normalExitCodes: [0, 1],
    };
  }
  return {
    tool: 'nen',
    args: ['pr', 'ready', number, '--explain', ...target],
    normalExitCodes: [0, 1, 10],
  };
}

function interpretWatch(output: string, condition: 'checks-settled' | 'ready') {
  const unreadable = {
    status: 'blocked' as const,
    note: 'Nen did not report a watch outcome. Check the repository’s Nen workflow declaration and GitHub authentication.',
  };
  let report: { outcome?: string; iterations?: unknown[] } | null;
  try {
    report = JSON.parse(output) as typeof report;
  } catch {
    return unreadable;
  }
  if (!report || !Array.isArray(report.iterations)) return unreadable;
  const observations = report.iterations.length;
  const count = observations + (observations === 1 ? ' observation' : ' observations');
  switch (report.outcome) {
    case 'condition-true':
      return {
        status: 'finished' as const,
        note:
          condition === 'ready'
            ? `Nen reported readiness after ${count}.`
            : `Checks settled after ${count}.`,
      };
    case 'max-iterations':
      return {
        status: 'blocked' as const,
        note: `The observation cap was reached after ${count} before the condition was met.`,
      };
    case 'error-streak':
      return {
        status: 'blocked' as const,
        note: `Nen stopped after repeated observation errors (${count}).`,
      };
    case 'terminal':
      return {
        status: 'cancelled' as const,
        note: `Nen stopped because the pull request reached a terminal state before the condition was met (${count}).`,
      };
    default:
      return unreadable;
  }
}

async function usesLegacyWorkflow(repository: LocalRepository): Promise<boolean> {
  if (!repository.path) return false;
  const declaration = join(repository.path, 'nen', 'workflow.json');
  try {
    const details = await lstat(declaration);
    if (!details.isFile() || details.size > 128_000) return false;
    const raw = JSON.parse(await readFile(declaration, 'utf8')) as { $schema?: string } | null;
    return raw?.$schema === 'nen.workflow/v0.1';
  } catch {
    return false;
  }
}

function launchHatsu(
  action: HatsuAction,
  effort: Effort,
  repository: LocalRepository,
  execute: ExecuteCommand,
) {
  if (action.workflow === 'code-write' || action.workflow === 'apply-edits') {
    if (effort.type !== 'issue' && effort.type !== 'branch') {
      throw new ControlError(409, 'Start a coding job from an issue or a local branch.');
    }
    if (!repository.path || (action.workflow === 'code-write' && !codeWriteConfigured())) {
      throw new ControlError(
        503,
        'This coding job requires a known checkout and configured coding model.',
      );
    }
    return startManagedRun(
      effort,
      action.workflow === 'code-write' ? 'Code-writing job' : 'Apply source edits',
      async (signal) => {
        try {
          return await writeCode(action, effort, repository, execute, signal);
        } finally {
          invalidateLocalEfforts();
        }
      },
    );
  }
  const command = hatsuCommand(action, effort, repository);
  return startManagedRun(effort, action.workflow, async (signal) => {
    const token = (
      await execute({ tool: 'gh', args: ['auth', 'token', '--hostname', 'github.com'], signal })
    ).trim();
    if (!token)
      throw new ControlError(503, 'GitHub CLI authentication is required for this Hatsu workflow.');
    const tool =
      action.workflow === 'izanami' && (await usesLegacyWorkflow(repository))
        ? 'nen-legacy'
        : command.tool;
    const output = await execute({ ...command, tool, signal, token });
    if (action.workflow === 'izanami') return interpretWatch(output, action.condition);
    return { note: output.trim().slice(0, 3_000) || 'The workflow finished.' };
  });
}

async function livePullRequest(effort: Effort): Promise<Effort> {
  const current = await refreshEffort(effort.id).catch(() => null);
  if (
    current?.type !== 'pull-request' ||
    current.id !== effort.id ||
    current.repository.toLowerCase() !== effort.repository.toLowerCase() ||
    current.number !== effort.number
  ) {
    throw new ControlError(
      409,
      'The pull request could not be verified on GitHub. Refresh and confirm again.',
    );
  }
  return current;
}

export async function executeAction(action: AlmightyAction, execute: ExecuteCommand = runCommand) {
  if (action.kind === 'run-stop') {
    stopManagedRun(action.effortId);
    return { ok: true as const, message: 'Stop requested.' };
  }
  const effort = await resolveEffort(action.effortId);
  if (!effort) throw new ControlError(404, 'No tracked effort matches this action.');
  const repository = await resolveEffortRepository(effort.repository);
  if (
    !repository ||
    !slugPattern.test(repository.slug) ||
    /\/(?:\.{1,2})$/u.test(repository.slug)
  ) {
    throw new ControlError(409, 'This action requires a tracked GitHub repository.');
  }

  if (activeTargets.has(effort.id))
    throw new ControlError(409, 'An action is already running for this effort.');
  activeTargets.add(effort.id);
  try {
    if (action.kind === 'hatsu-launch') {
      const runId = launchHatsu(action, effort, repository, execute);
      return { ok: true as const, message: 'Hatsu job started.', runId };
    }
    if (
      action.kind === 'worktree-create' ||
      action.kind === 'worktree-lock' ||
      action.kind === 'worktree-unlock'
    ) {
      let target = effort;
      if (action.kind === 'worktree-create' && effort.type === 'pull-request') {
        target = await livePullRequest(effort);
        if (
          !action.expectedHeadOid ||
          target.expectedHeadOid !== action.expectedHeadOid ||
          !target.worktreeEligible
        ) {
          throw new ControlError(
            409,
            'The confirmed pull request head is no longer eligible for checkout. Refresh and confirm again.',
          );
        }
      }
      if (
        action.kind === 'worktree-create' &&
        effort.type !== 'pull-request' &&
        action.expectedHeadOid
      ) {
        throw new ControlError(
          409,
          'A confirmed GitHub head applies only to pull request checkouts.',
        );
      }
      const location = await updateWorktree(target, repository, action.kind, execute);
      invalidateLocalEfforts();
      return { ok: true as const, message: 'Worktree updated.', ...location };
    }
    const target = effort.type === 'pull-request' ? await livePullRequest(effort) : effort;
    await execute(githubCommand(action, target, repository.slug));
    // A successful write remains successful even if the follow-up observation fails.
    await refreshEffort(target.id).catch(() => null);
    return { ok: true as const, message: 'GitHub action completed.' };
  } finally {
    activeTargets.delete(effort.id);
  }
}
