import { describe, expect, it } from 'vitest';
import type { Effort } from './efforts';
import { foldEfforts } from './foldEfforts';

const repository = 'example/watchman';
const old = '2026-11-20T12:00:00.000Z';
const closed = '2026-11-30T12:00:00.000Z';
const recent = '2026-12-08T12:00:00.000Z';
const latest = '2026-12-12T12:00:00.000Z';

function effort(type: Effort['type'], key: string | number, fields: Partial<Effort> = {}): Effort {
  const slug = fields.repository ?? repository;
  return {
    id: `${type}:${slug.toLowerCase()}:${key}`,
    type,
    repository: slug,
    family: 'almighty',
    title: String(key),
    stale: false,
    updatedAt: recent,
    links: [],
    status: 'ongoing',
    ...fields,
  };
}

function pull(number: number, branch: string, fields: Partial<Effort> = {}) {
  return effort('pull-request', number, {
    number,
    branch,
    headRepository: repository,
    status: 'in-review',
    ...fields,
  });
}

function groupedIds(rows: Effort[], lead: Effort) {
  return foldEfforts(rows)
    .find(({ id }) => id === lead.id)
    ?.members.map(({ id }) => id);
}

describe('folded efforts', () => {
  it('uses a PR lead and rolls up all explicit issues, exact Git rows, blocked state and notes', () => {
    const issue = effort('issue', 12);
    const other = effort('issue', 19, { repository: 'example/another', stale: true });
    const pr = pull(24, 'codex/Feature', { closingIssues: [issue.id, other.id] });
    const branch = effort('branch', 'branch-id', {
      repository: 'Example/Watchman',
      branch: pr.branch,
    });
    const tree = effort('worktree', 'tree-id', { branch: pr.branch });
    const phase = effort('hatsu', 'phase-id', {
      branch: pr.branch,
      status: 'blocked',
      note: 'Waiting for checks',
      noteAt: recent,
    });
    const chat = effort('session', 'chat-id', {
      branch: pr.branch,
      sessionWorktreeId: tree.id,
      status: 'finished',
      closedAt: latest,
      updatedAt: latest,
      note: 'Verified the fix',
      noteAt: latest,
    });
    const groups = foldEfforts([issue, tree, phase, chat, pr, other, branch]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      id: pr.id,
      status: 'blocked',
      stale: true,
      note: 'Verified the fix',
      updatedAt: latest,
    });
    expect(groups[0]?.members[0]).toBe(pr);
    expect(groups[0]?.members).toHaveLength(7);
    expect(groups[0]?.links).toEqual([
      { label: 'Issue #12', url: 'https://github.com/example/watchman/issues/12' },
      { label: 'Issue #19', url: 'https://github.com/example/another/issues/19' },
    ]);
  });

  it('adds verified Hatsu branch issues alongside GitHub closing references', () => {
    const ghIssue = effort('issue', 42);
    const hatsuIssue = effort('issue', 43);
    const inferred = effort('issue', 44);
    const pr = pull(8, 'work/44-feature', { closingIssues: [ghIssue.id] });
    const claim = effort('hatsu', 'claim', {
      assignments: [{ at: recent, issueId: hatsuIssue.id, branch: pr.branch }],
    });
    const rows = [ghIssue, hatsuIssue, inferred, pr, claim];
    expect(groupedIds(rows, pr)).toEqual([pr.id, ghIssue.id, hatsuIssue.id, claim.id]);
    expect(groupedIds(rows, inferred)).toEqual([inferred.id]);
    const another = pull(9, pr.branch!);
    expect(groupedIds([...rows, another], pr)).toEqual([pr.id, ghIssue.id]);
    expect(groupedIds([...rows, another], another)).toEqual([another.id]);
  });

  it('keeps one group per PR and shares only the issues with explicit evidence', () => {
    const issue = effort('issue', 12);
    const one = pull(8, 'work/one', { closingIssues: [issue.id] });
    const two = pull(9, 'work/two', { closingIssues: [issue.id, 'issue:example/fork:400'] });
    const rows = [issue, one, two];
    expect(foldEfforts(rows).map(({ id }) => id)).toEqual([one.id, two.id]);
    expect(groupedIds(rows, one)).toEqual([one.id, issue.id]);
    expect(groupedIds(rows, two)).toEqual([two.id, issue.id]);
    expect(foldEfforts(rows).find(({ id }) => id === two.id)?.links).toContainEqual({
      label: 'Issue #400',
      url: 'https://github.com/example/fork/issues/400',
    });
  });

  it('uses the issue for explicit and unambiguous same-repository branches and avoids loose numbers', () => {
    const issue = effort('issue', 42);
    const claimed = effort('hatsu', 'claim', {
      assignments: [{ issueId: issue.id, branch: 'feature/explicit', at: recent }],
    });
    const explicit = effort('branch', 'explicit', { branch: 'feature/explicit' });
    const inferred = effort('branch', 'inferred', { branch: 'fix/42-work' });
    const labeled = effort('branch', 'marker', { branch: 'fix/followup-issue-42' });
    const sameNumber = effort('branch', 'different-repository', {
      repository: 'example/other',
      branch: inferred.branch,
    });
    const loose = [
      'release-42',
      'migration-v2-42',
      'dependency-42',
      '42-5-work',
      'issue-42-issue-5',
    ];
    const unrelated = loose.map((branch) => effort('branch', branch, { branch }));
    const rows = [issue, claimed, explicit, inferred, labeled, sameNumber, ...unrelated];
    expect(groupedIds(rows, issue)).toEqual([
      issue.id,
      explicit.id,
      inferred.id,
      labeled.id,
      claimed.id,
    ]);
    expect(foldEfforts(rows)).toHaveLength(2 + loose.length);
  });

  it('uses the exact head owner and case-sensitive ref, and requires stronger evidence for multiple matches', () => {
    const branch = 'topic/Feature';
    const issue = effort('issue', 42);
    const fork = pull(10, branch, {
      headRepository: 'someone/watchman',
      closingIssues: [issue.id],
    });
    const baseBranch = effort('branch', 'base', { branch: 'fix/42-fork' });
    const ref = effort('branch', 'ref', { branch });
    const lowercase = effort('branch', 'lowercase', { branch: branch.toLowerCase() });
    const tree = effort('worktree', 'tree', { branch, repository: 'Someone/Watchman' });
    const first = pull(11, branch);
    const second = pull(12, branch);
    const exact = effort('worktree', 'exact', { branch, branchPullRequestIds: [first.id] });
    const rows = [issue, fork, baseBranch, ref, lowercase, tree, first, second, exact];
    expect(groupedIds(rows, fork)).toEqual([fork.id, issue.id, tree.id]);
    expect(groupedIds(rows, first)).toEqual([first.id, exact.id]);
    expect(groupedIds(rows, second)).toEqual([second.id]);
    expect(groupedIds(rows, ref)).toEqual([ref.id]);
    expect(groupedIds(rows, lowercase)).toEqual([lowercase.id]);
    expect(groupedIds(rows, baseBranch)).toEqual([baseBranch.id]);
  });

  it('keeps reused branches and unresolved issues separate from delivered work', () => {
    const activeIssue = effort('issue', 12, { status: 'blocked' });
    const doneIssue = effort('issue', 24, {
      status: 'delivered',
      closedAt: closed,
      updatedAt: closed,
    });
    const merged = pull(42, 'work/24-fix', {
      status: 'delivered',
      closedAt: closed,
      updatedAt: closed,
      closingIssues: [activeIssue.id, doneIssue.id],
    });
    const reused = effort('branch', 'reused', { branch: merged.branch, updatedAt: latest });
    const older = effort('worktree', 'old-tree', {
      branch: merged.branch,
      status: 'delivered',
      updatedAt: closed,
      closedAt: closed,
      sourceUpdatedAt: old,
      branchPullRequestIds: [merged.id],
    });
    const activeChat = effort('session', 'new', {
      branch: merged.branch,
      sessionWorktreeId: older.id,
      updatedAt: latest,
    });
    const rows = [activeIssue, doneIssue, merged, reused, older, activeChat];
    expect(groupedIds(rows, merged)).toEqual([merged.id, doneIssue.id, older.id]);
    expect(groupedIds(rows, reused)).toEqual([reused.id]);
    expect(groupedIds(rows, activeIssue)).toEqual([activeIssue.id]);
    expect(groupedIds(rows, activeChat)).toEqual([activeChat.id]);
    expect(foldEfforts(rows).find(({ id }) => id === merged.id)?.links).toHaveLength(2);
  });

  it('folds sessions only with exact worktree or independently verified unique branch context', () => {
    const worktree = effort('worktree', 'tree', { branch: 'feature' });
    const ref = effort('branch', 'ref', { branch: worktree.branch });
    const trunk = effort('worktree', 'trunk', { branch: 'main', defaultBranch: true });
    const matched = effort('session', 'matched', { sessionWorktreeId: worktree.id });
    const verified = effort('session', 'verified', {
      branch: ref.branch,
      verifiedSessionBranch: true,
    });
    const defaultChat = effort('session', 'default', {
      branch: 'main',
      sessionWorktreeId: trunk.id,
    });
    const stray = effort('session', 'stray', { branch: ref.branch });
    const stalePath = effort('session', 'stale', {
      branch: 'previous',
      sessionWorktreeId: worktree.id,
    });
    const rows = [worktree, ref, trunk, matched, verified, defaultChat, stray, stalePath];
    expect(groupedIds(rows, ref)).toEqual([ref.id, worktree.id, matched.id, verified.id]);
    for (const row of [trunk, defaultChat, stray, stalePath])
      expect(groupedIds(rows, row)).toEqual([row.id]);
  });

  it('does not treat a multi-effort Hatsu run as a blocked member of either effort', () => {
    const issue1 = effort('issue', 3);
    const issue2 = effort('issue', 4);
    const first = pull(10, 'first');
    const second = pull(11, 'second');
    const batch = effort('hatsu', 'batch', {
      status: 'blocked',
      assignments: [
        { at: recent, pullRequestId: first.id, issueId: issue1.id, branch: first.branch },
        { at: recent, pullRequestId: second.id, issueId: issue2.id, branch: second.branch },
      ],
    });
    const rows = [issue1, issue2, first, second, batch];
    expect(groupedIds(rows, first)).toEqual([first.id, issue1.id]);
    expect(groupedIds(rows, second)).toEqual([second.id, issue2.id]);
    expect(groupedIds(rows, batch)).toEqual([batch.id]);
  });
});
