import type { Effort, EffortSnapshot } from './efforts';

export type HatsuCondition = 'checks-settled' | 'ready';

type Action<Kind extends string, Parameters = object> = Kind extends string
  ? { kind: Kind; effortId: string } & Parameters
  : never;

export type AlmightyAction =
  | Action<'assign' | 'unassign', { assignee: string }>
  | Action<'add-label' | 'remove-label', { label: string }>
  | Action<'comment', { body: string }>
  | Action<'close' | 'reopen' | 'worktree-lock' | 'worktree-unlock' | 'run-stop'>
  | Action<'worktree-create', { expectedHeadOid?: string }>
  | Action<'hatsu-launch', { workflow: 'pr-state' | 'backlog-state' | 'review-state' }>
  | Action<
      'hatsu-launch',
      { workflow: 'izanami'; maxIterations: number; condition: HatsuCondition }
    >
  | Action<'hatsu-launch', { workflow: 'code-write'; instruction: string; files: string[] }>
  | Action<
      'hatsu-launch',
      { workflow: 'apply-edits'; replacements: { path: string; content: string }[] }
    >;

export type LaunchSurface = 'codex' | 'claude' | 'grok' | 'antigravity';

export type EffortLaunch =
  | { action: 'folder'; effortId: string; checkoutGeneration: string }
  | { action: 'new'; effortId: string; surface: LaunchSurface; checkoutGeneration: string }
  | { action: 'resume'; effortId: string; surface: LaunchSurface };

export type AlmightyActionResult =
  | { ok: true; message: string; runId?: string; path?: string; locked?: boolean }
  | { error: string };

export type AlmightyEffort = Effort & { canStop?: boolean };
export type EffortResponse = EffortSnapshot & {
  efforts: AlmightyEffort[];
  access: {
    canWrite: boolean;
    canViewPrivate: boolean;
    canWriteCode?: boolean;
    canOpenFolder?: boolean;
    launchSurfaces?: LaunchSurface[];
    resumeSessionIds?: string[];
    coreCheckouts?: Record<string, string>;
  };
};
