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
  model?: string;
  effort?: string;
  surface?: string;
  /** Server-observed local metadata. Present only on privileged worktree rows. */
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
