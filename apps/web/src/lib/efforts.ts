export const EFFORT_STATUSES = [
  'pending',
  'ongoing',
  'blocked',
  'in-review',
  'finished',
  'delivered',
  'cancelled',
] as const;

export const EFFORT_TYPES = [
  'issue',
  'pull-request',
  'branch',
  'worktree',
  'session',
  'hatsu',
] as const;

export type EffortStatus = (typeof EFFORT_STATUSES)[number];
export type EffortType = (typeof EFFORT_TYPES)[number];

export interface EffortAssignment {
  issueId?: string;
  pullRequestId?: string;
  branch?: string;
  at: string;
}

export interface Effort {
  id: string;
  title: string;
  family: string;
  repository: string;
  type: EffortType;
  status: EffortStatus;
  stale: boolean;
  updatedAt: string;
  createdAt?: string;
  closedAt?: string;
  note?: string;
  noteAt?: string;
  links: { label: string; url: string }[];
  number?: number;
  branch?: string;
  /** GitHub reports the source repository independently of the PR base. */
  headRepository?: string;
  closingIssues?: string[];
  /** An observed branch or registered worktree tip matched these PR head commits. */
  branchPullRequestIds?: string[];
  defaultBranch?: boolean;
  /** Explicit issue, branch, and PR evidence from a Hatsu ledger. */
  assignments?: EffortAssignment[];
  /** Available only on a privileged session row with a verified checkout. */
  sessionWorktreeId?: string;
  /** The session log named this ref in a verified non-default checkout. */
  verifiedSessionBranch?: boolean;
  /** The underlying Git activity when the flat row also reflects PR activity. */
  sourceUpdatedAt?: string;
  sourceStale?: boolean;
  model?: string;
  effort?: string;
  surface?: string;
  /** Opaque identity of the observed checkout state, restricted to privileged worktree rows. */
  checkoutGeneration?: string;
  /** Server-observed checkout path. Serialized only on privileged worktree rows. */
  path?: string;
  locked?: boolean;
  /** Privileged PR metadata for validating a local worktree action against GitHub. */
  expectedHeadOid?: string;
  worktreeEligible?: boolean;
}

export interface EffortFamily {
  id: string;
  name: string;
  repositories: string[];
}

export interface EffortSourceHealth {
  source: string;
  status: 'healthy' | 'degraded' | 'disabled';
  message?: string;
  updatedAt?: string;
}

export interface EffortSnapshot {
  efforts: Effort[];
  families: EffortFamily[];
  health: EffortSourceHealth[];
  fetchedAt: string;
  includeOlder: boolean;
  refreshing?: boolean;
}
