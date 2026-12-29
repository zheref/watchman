import type { Effort } from './efforts';

export interface FoldedEffort extends Effort {
  /** The original lead is first so actions can use its source row. */
  members: Effort[];
}

function refKey(repository: string, ref: string): string {
  return `${repository.toLowerCase()}:${ref}`;
}

function branchKey(row: Effort): string | undefined {
  const repository = row.type === 'pull-request' ? row.headRepository : row.repository;
  return repository && row.branch && !row.defaultBranch
    ? refKey(repository, row.branch)
    : undefined;
}

/** The issue a branch name numbers (`42-fix`, `feat/issue-42`), by the naming convention. */
export function numberedIssue(repository: string, branch: string | undefined): string | undefined {
  if (!branch) return undefined;
  const numbers = new Set<string>();
  for (const refPart of branch.split('/')) {
    const leading = refPart.match(/^(?:[1-9]\d*[-_])*[1-9]\d*(?=$|[-_])/);
    for (const number of leading?.[0].split(/[-_]/) ?? []) numbers.add(number);
    for (const match of refPart.matchAll(/(?:^|[-_])(?:issues?[-_#]|#)([1-9]\d*)(?=$|[-_])/gi)) {
      if (match[1]) numbers.add(match[1]);
    }
  }
  const number = only(numbers);
  if (number) return `issue:${repository.toLowerCase()}:${number}`;
}

function isOpen(row: Effort): boolean {
  return !row.closedAt && row.status !== 'cancelled' && row.status !== 'delivered';
}

function only<T>(items: Iterable<T>): T | undefined {
  const unique = new Set(items);
  return unique.size === 1 ? unique.values().next().value : undefined;
}

function displaysAlongside(row: Effort, lead: Effort): boolean {
  if (isOpen(lead)) return true;
  if (!lead.closedAt) return !isOpen(row);
  return (row.sourceUpdatedAt ?? row.updatedAt) <= lead.closedAt;
}

function issueLinks(references: Iterable<string>): Effort['links'] {
  return [...references].flatMap((id) => {
    const match = /^issue:([\w.-]+\/[\w.-]+):([1-9]\d*)$/.exec(id);
    return match
      ? [{ label: `Issue #${match[2]}`, url: `https://github.com/${match[1]}/issues/${match[2]}` }]
      : [];
  });
}

function summarize(members: Effort[], relatedIssues: Iterable<string>): FoldedEffort {
  const lead = members[0]!;
  const latest = members.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a));
  const note = members.reduce<Effort | undefined>((current, row) => {
    if (!row.note) return current;
    return !current || (row.noteAt ?? row.updatedAt) > (current.noteAt ?? current.updatedAt)
      ? row
      : current;
  }, undefined);
  const links = new Map(lead.links.map((link) => [link.url, link]));
  for (const link of issueLinks(relatedIssues)) if (!links.has(link.url)) links.set(link.url, link);
  return {
    ...lead,
    members,
    links: [...links.values()],
    updatedAt: latest.updatedAt,
    note: note?.note,
    noteAt: note ? (note.noteAt ?? note.updatedAt) : undefined,
    status: members.some((row) => isOpen(row) && row.status === 'blocked')
      ? 'blocked'
      : lead.status,
    stale: members.some((row) => isOpen(row) && (row.stale || row.sourceStale)),
  };
}

export function foldEfforts(rows: Effort[]): FoldedEffort[] {
  const pulls = rows.filter(({ type }) => type === 'pull-request');
  const issues = rows.filter(({ type }) => type === 'issue');
  const pullsById = new Map(pulls.map((row) => [row.id, row]));
  const issuesById = new Map(issues.map((row) => [row.id, row]));
  const pullsByBranch = new Map<string, Effort[]>();
  const issuesByPull = new Map(pulls.map((row) => [row.id, new Set(row.closingIssues)]));
  const issuesByBranch = new Map<string, Set<string>>();
  const pullLeadsByIssue = new Map<string, Effort[]>();
  const groups = new Map<string, Effort[]>();
  const attached = new Map<string, Effort>();

  function attach(lead: Effort, row: Effort = lead) {
    const group = groups.get(lead.id) ?? [lead];
    if (lead.id !== row.id) group.push(row);
    groups.set(lead.id, group);
    attached.set(row.id, lead);
  }

  for (const row of rows) {
    if (row.type !== 'hatsu') continue;
    for (const assignment of row.assignments ?? []) {
      const { issueId, pullRequestId, branch } = assignment;
      if (!issueId) continue;
      if (branch) {
        const key = refKey(row.repository, branch);
        const related = issuesByBranch.get(key) ?? new Set();
        related.add(issueId);
        issuesByBranch.set(key, related);
      }
      if (pullRequestId) issuesByPull.get(pullRequestId)?.add(issueId);
    }
  }

  for (const pull of pulls) {
    const key = branchKey(pull);
    if (!key) continue;
    const list = pullsByBranch.get(key) ?? [];
    list.push(pull);
    pullsByBranch.set(key, list);
  }

  for (const pull of pulls) {
    attach(pull);
    const key = branchKey(pull);
    const references = issuesByPull.get(pull.id)!;
    const sameRepository = pull.headRepository?.toLowerCase() === pull.repository.toLowerCase();
    if (key && pullsByBranch.get(key)?.length === 1) {
      for (const issue of issuesByBranch.get(key) ?? []) references.add(issue);
    }
    if (key && references.size === 0 && sameRepository && !issuesByBranch.has(key)) {
      const issue = pull.branchIssueId ?? numberedIssue(pull.repository, pull.branch);
      if (issue && issuesById.has(issue)) references.add(issue);
    }
    for (const id of references) {
      const issue = issuesById.get(id);
      if (!issue || (!isOpen(pull) && isOpen(issue))) continue;
      if (!pull.closingIssues?.includes(id) && !displaysAlongside(issue, pull)) continue;
      attach(pull, issue);
      const leads = pullLeadsByIssue.get(issue.id) ?? [];
      leads.push(pull);
      pullLeadsByIssue.set(issue.id, leads);
    }
  }
  for (const issue of issues) if (!attached.has(issue.id)) attach(issue);

  function pullFor(row: Effort, key: string | undefined): Effort | undefined {
    const assignedIds = new Set(
      row.assignments?.flatMap(({ pullRequestId }) => pullRequestId ?? []),
    );
    const assignedIssues = new Set(row.assignments?.flatMap(({ issueId }) => issueId ?? []));
    if (assignedIds.size > 1 || (assignedIds.size && assignedIssues.size > 1)) return undefined;
    const assignments = [...assignedIds]
      .map((id) => pullsById.get(id))
      .filter(
        (pull): pull is Effort =>
          !!pull && (isOpen(pull) || (!isOpen(row) && displaysAlongside(row, pull))),
      );
    if (assignedIds.size) return only(assignments);
    if (!key) {
      const id =
        row.type === 'worktree' && !row.branch ? only(row.branchPullRequestIds ?? []) : undefined;
      const pull = id ? pullsById.get(id) : undefined;
      const repository = row.repository.toLowerCase();
      return pull &&
        pull.repository.toLowerCase() === repository &&
        pull.headRepository?.toLowerCase() === repository &&
        displaysAlongside(row, pull)
        ? pull
        : undefined;
    }
    const candidates = pullsByBranch.get(key) ?? [];
    const exact = candidates.filter((pull) => row.branchPullRequestIds?.includes(pull.id));
    const open = candidates.filter(isOpen);
    if (open.length) {
      const exactOpen = exact.filter(isOpen);
      if (exactOpen.length) return only(exactOpen);
      const priorClose = candidates.some(
        (pull) => pull.closedAt && (row.sourceUpdatedAt ?? row.updatedAt) <= pull.closedAt,
      );
      if (!priorClose) return only(open);
    }
    return only(exact.filter((pull) => displaysAlongside(row, pull)));
  }

  function issueFor(row: Effort, key: string | undefined): Effort | undefined {
    if (row.assignments?.length) {
      const pulls = new Set(row.assignments.flatMap(({ pullRequestId }) => pullRequestId ?? []));
      if (pulls.size > 1) return undefined;
    }
    const explicit = row.assignments?.flatMap(({ issueId }) => issueId ?? []) ?? [];
    const byRef = key ? issuesByBranch.get(key) : undefined;
    const id = explicit.length
      ? only(explicit)
      : byRef
        ? only(byRef)
        : key
          ? (row.branchIssueId ?? numberedIssue(row.repository, row.branch))
          : undefined;
    const issue = id ? issuesById.get(id) : undefined;
    // A closed issue with a newly active branch represents unresolved follow-up work.
    return issue && displaysAlongside(row, issue) ? issue : undefined;
  }

  const remainingBranches = new Map<string, Effort>();
  const observedBranches = new Map<string, Set<Effort>>();
  const sources = rows.filter(
    (row): row is Effort & { type: 'branch' | 'worktree' | 'hatsu' } =>
      row.type === 'branch' || row.type === 'worktree' || row.type === 'hatsu',
  );
  // Establish Git groups before phases that refer to their branch by name.
  const priority = { branch: 0, worktree: 1, hatsu: 2 };
  sources.sort((a, b) => priority[a.type] - priority[b.type]);
  for (const row of sources) {
    const key = branchKey(row);
    const pull = pullFor(row, key);
    const issue = pull ? undefined : issueFor(row, key);
    const issuePulls = issue ? (pullLeadsByIssue.get(issue.id) ?? []) : [];
    const compatible = issuePulls.filter(
      (candidate) =>
        isOpen(candidate) &&
        (!key ||
          (!pullsByBranch.has(key) &&
            candidate.headRepository?.toLowerCase() === row.repository.toLowerCase())),
    );
    const knownBranchLead = key ? only(observedBranches.get(key) ?? []) : undefined;
    const historyLead =
      row.type === 'hatsu' &&
      !row.assignments?.some(({ pullRequestId }) => pullRequestId) &&
      !isOpen(row) &&
      knownBranchLead &&
      !isOpen(knownBranchLead) &&
      displaysAlongside(row, knownBranchLead)
        ? knownBranchLead
        : undefined;
    const linked =
      pull ??
      historyLead ??
      (issuePulls.length ? only(compatible) : issue) ??
      (key ? remainingBranches.get(key) : undefined);
    const lead = linked ?? row;
    attach(lead, row);
    if (key) {
      if (!linked) remainingBranches.set(key, row);
      if (row.type !== 'hatsu') {
        const leads = observedBranches.get(key) ?? new Set();
        leads.add(lead);
        observedBranches.set(key, leads);
      }
    }
  }

  const worktrees = new Map(
    rows.filter(({ type }) => type === 'worktree').map((row) => [row.id, row]),
  );
  for (const session of rows.filter(({ type }) => type === 'session')) {
    const tree = session.sessionWorktreeId ? worktrees.get(session.sessionWorktreeId) : undefined;
    const sameRepo = tree?.repository.toLowerCase() === session.repository.toLowerCase();
    const sameBranch = !session.branch || (tree?.branch ?? 'HEAD') === session.branch;
    const key = session.verifiedSessionBranch ? branchKey(session) : undefined;
    const lead =
      tree && sameRepo && sameBranch && !tree.defaultBranch
        ? attached.get(tree.id)
        : !session.sessionWorktreeId && key
          ? only(observedBranches.get(key) ?? pullsByBranch.get(key) ?? [])
          : undefined;
    if (lead && (isOpen(lead) || (!isOpen(session) && displaysAlongside(session, lead))))
      attach(lead, session);
    else attach(session);
  }

  return [...groups.entries()]
    .map(([id, members]) => summarize(members, issuesByPull.get(id) ?? []))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}
