import { describe, expect, it, vi } from 'vitest';
import {
  githubBranches,
  githubEfforts,
  githubStatus,
  toGithubEffort,
  toRemoteBranch,
} from './github';
import { GH_STORED_LOGIN_UNSUPPORTED, type EffortCommand } from './runtime';

const repo = { slug: 'example/watchman', family: 'almighty', defaultBranch: 'main' };
const before = '2026-11-10T13:00:00.000Z';
const after = '2026-12-09T14:00:00.000Z';
const base = { number: 1, title: 'A feature', createdAt: before, updatedAt: after, state: 'OPEN' };

const page = (nodes: unknown[], endCursor: string | null = null, hasNextPage = !!endCursor) => ({
  page: { nodes, pageInfo: { endCursor, hasNextPage } },
});
const payload = (data: Record<string, unknown>) => JSON.stringify({ data });

describe('GitHub effort states', () => {
  it.each([
    ['pending', {}],
    ['ongoing', { assignees: { totalCount: 1 } }],
    ['ongoing', { labels: { nodes: [{ name: 'stage/in-progress' }] } }],
    ['in-review', { labels: { nodes: [{ name: 'in review' }] } }],
    ['blocked', { labels: { nodes: [{ name: 'stage/blocked' }] } }],
    ['delivered', { state: 'CLOSED', stateReason: 'COMPLETED' }],
    ['cancelled', { state: 'CLOSED', stateReason: 'NOT_PLANNED' }],
    ['cancelled', { state: 'CLOSED', stateReason: 'DUPLICATE' }],
    ['cancelled', { labels: { nodes: [{ name: 'wontfix' }] } }],
  ])('classifies issue %s from tracker evidence', (status, fields) => {
    expect(githubStatus('issue', { ...base, ...fields })).toBe(status);
  });

  it.each([
    ['ongoing', { isDraft: true }],
    ['in-review', { reviewDecision: 'APPROVED' }],
    ['blocked', { labels: { nodes: [{ name: 'on hold' }] } }],
    ['delivered', { state: 'MERGED' }],
    ['cancelled', { state: 'CLOSED' }],
    ['finished', { mergeStateStatus: 'CLEAN' }],
    ['finished', { labels: { nodes: [{ name: 'stage/ready-to-merge' }] } }],
    ['ongoing', { mergeStateStatus: 'CLEAN', isDraft: true }],
    ['cancelled', { state: 'CLOSED', labels: { nodes: [{ name: 'cancelled' }] } }],
  ])('classifies pull request %s from tracker evidence', (status, fields) => {
    expect(githubStatus('pull-request', { ...base, ...fields })).toBe(status);
  });

  it('normalizes timestamps, stores relationships and redacts the newest note', () => {
    const result = toGithubEffort(
      { repo, kind: 'pull-request' },
      {
        ...base,
        state: 'MERGED',
        mergedAt: after,
        comments: { nodes: [{ bodyText: 'Older note', createdAt: before }] },
        reviews: { nodes: [{ bodyText: 'Reviewed token=LOCAL-SECRET', submittedAt: after }] },
        closingIssuesReferences: {
          nodes: [{ number: 4, repository: { nameWithOwner: 'Example/Watchman' } }],
        },
        headRefName: 'codex/effort',
        headRepository: { nameWithOwner: 'Example/Watchman' },
      },
    );
    expect(result).toMatchObject({
      id: 'pull-request:example/watchman:1',
      closedAt: after,
      note: 'Reviewed token=[redacted]',
      noteAt: after,
      closingIssues: ['issue:example/watchman:4'],
      headRepository: 'Example/Watchman',
    });
    expect(toGithubEffort({ repo, kind: 'issue' }, { ...base, updatedAt: 'bad' })).toBeNull();
    expect(toGithubEffort({ repo, kind: 'issue' }, { ...base, number: 0 })).toBeNull();
  });

  it('derives remote branch activity and delivery from its associated PR', () => {
    const oid = 'ab'.repeat(20);
    const matched = {
      ...base,
      state: 'MERGED',
      mergedAt: after,
      headRefOid: oid,
      headRefName: 'work/feature',
      headRepository: { nameWithOwner: repo.slug },
      repository: { nameWithOwner: repo.slug },
    };
    const row = {
      name: 'work/feature',
      target: { oid, committedDate: before, messageHeadline: 'Implemented' },
      associatedPullRequests: { nodes: [matched] },
    };
    expect(toRemoteBranch(repo, row, 'main')).toMatchObject({
      id: 'branch:example/watchman:work/feature',
      updatedAt: after,
      noteAt: before,
      status: 'delivered',
      closedAt: after,
    });
    expect(toRemoteBranch(repo, { ...row, name: 'main' }, 'main')).toBeNull();
    for (const unrelated of [
      { ...matched, headRefOid: 'cd'.repeat(20) },
      { ...matched, headRefName: 'work/Feature' },
      { ...matched, headRepository: { nameWithOwner: 'fork/watchman' } },
    ]) {
      expect(
        toRemoteBranch(repo, { ...row, associatedPullRequests: { nodes: [unrelated] } }),
      ).toMatchObject({
        status: 'ongoing',
        updatedAt: before,
        closedAt: undefined,
      });
    }
    expect(toRemoteBranch(repo, { name: 'no-commit' }, 'main')).toBeNull();
  });
});

describe('GitHub pagination', () => {
  it('paginates open objects, including old ones, and retains usable sibling aliases', async () => {
    const run: EffortCommand = vi
      .fn()
      .mockRejectedValueOnce({
        stdout: payload({ r0: page([{ ...base, updatedAt: before }], 'next'), r1: null }),
      })
      .mockResolvedValueOnce(payload({ r0: page([{ ...base, number: 2 }]) }));
    const result = await githubEfforts([repo], run, undefined, false);
    expect(result.efforts.map((row) => row.number)).toEqual([1, 2]);
    expect(result.failures).toBe(1);
    expect(vi.mocked(run).mock.calls[1]?.[1].at(-1)).toContain('after:"next"');
  });

  it('retries only failed history aliases and drops the open-only merge-state field', async () => {
    const closed = { ...base, state: 'CLOSED', closedAt: after };
    const run = vi
      .fn<EffortCommand>()
      .mockRejectedValueOnce({
        stdout: JSON.stringify({
          data: { r0: page([closed]), r1: null },
          errors: [{ path: ['r1', 'page'], message: 'Temporary execution failure' }],
        }),
      })
      .mockResolvedValueOnce(payload({ r0: page([{ ...closed, number: 2 }]) }));
    const result = await githubEfforts([repo], run, undefined, true);
    expect(result.efforts.map(({ number }) => number)).toEqual([1, 2]);
    expect(result.failures).toBe(0);
    const retried = run.mock.calls[1]?.[1].at(-1);
    expect(retried).toContain('page:pullRequests');
    expect(retried).not.toMatch(/page:issues|mergeStateStatus/);
  });

  it('keeps non-null history nodes when a transient row still fails on retry', async () => {
    const closed = { ...base, state: 'CLOSED', closedAt: after };
    const run = vi
      .fn<EffortCommand>()
      .mockResolvedValueOnce(payload({ r0: page([closed, null]), r1: page([]) }))
      .mockResolvedValueOnce(payload({ r0: page([null]) }));
    const result = await githubEfforts([repo], run, undefined, true);
    expect(result.efforts.map(({ number }) => number)).toEqual([1]);
    expect(result.failedCollections).toEqual(new Set(['example/watchman:issue']));
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('keeps successful history aliases when permanent failures cannot be retried', async () => {
    const run = vi.fn<EffortCommand>().mockRejectedValue({
      stdout: JSON.stringify({
        data: { r0: null, r1: page([]) },
        errors: [{ path: ['r0'], type: 'NOT_FOUND' }],
      }),
    });
    const result = await githubEfforts([repo], run, undefined, true);
    expect(result.failures).toBe(1);
    expect(result.failedCollections).toEqual(new Set(['example/watchman:issue']));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('stops old history once the sorted update leaves the close window', async () => {
    const run: EffortCommand = vi.fn().mockResolvedValue(
      payload({
        r0: page([{ ...base, state: 'CLOSED', closedAt: before, updatedAt: before }], 'old'),
        r1: page([{ ...base, state: 'MERGED', mergedAt: after }]),
      }),
    );
    const result = await githubEfforts([repo], run, '2026-12-01T00:00:00.000Z', true);
    expect(result.efforts.map(({ type }) => type)).toEqual(['pull-request']);
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.mocked(run).mock.calls[0]?.[1].at(-1)).toContain('CLOSED,MERGED');
  });

  it('treats missing and repeated cursors as degraded, avoiding a retry loop', async () => {
    const run = vi
      .fn<EffortCommand>()
      .mockResolvedValue(payload({ r0: page([base], 'same'), r1: page([], null, true) }));
    expect((await githubEfforts([repo], run, undefined, false)).failures).toBe(1);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('follows additional closing issue pages and retains cross-repository references', async () => {
    const issue1 = { number: 2, repository: { nameWithOwner: repo.slug } };
    const issue2 = { number: 8, repository: { nameWithOwner: 'example/other' } };
    const first = { ...base, closingIssuesReferences: page([issue1], 'nested').page };
    const run = vi
      .fn<EffortCommand>()
      .mockResolvedValueOnce(payload({ r0: page([]), r1: page([first]) }))
      .mockResolvedValueOnce(payload({ r0: { pull: page([issue1, issue2]) } }));
    const result = await githubEfforts([repo], run, undefined, false);
    expect(result.failures).toBe(0);
    expect(result.efforts[0]?.closingIssues).toEqual([
      'issue:example/watchman:2',
      'issue:example/other:8',
    ]);
    expect(run.mock.calls[1]?.[1].at(-1)).toContain(
      'closingIssuesReferences(first:100,after:"nested")',
    );
  });

  it('marks partial closing references degraded and preserves refs from readable pages', async () => {
    const issue = { number: 2, repository: { nameWithOwner: repo.slug } };
    const first = { ...base, closingIssuesReferences: page([issue], 'same').page };
    const run = vi
      .fn<EffortCommand>()
      .mockResolvedValueOnce(payload({ r0: page([]), r1: page([first]) }))
      .mockResolvedValueOnce(payload({ r0: { pull: page([], 'same') } }));
    const result = await githubEfforts([repo], run, undefined, false);
    expect(result.efforts[0]?.closingIssues).toEqual(['issue:example/watchman:2']);
    expect(result.failedCollections).toEqual(new Set(['example/watchman:pull-request']));
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('pages branch refs independently and excludes the GitHub default branch', async () => {
    const trunk = { name: 'main' };
    const node = { name: 'ops/release', target: { committedDate: after } };
    const run = vi
      .fn<EffortCommand>()
      .mockResolvedValueOnce(
        payload({ r0: { ...page([trunk], 'page2'), defaultBranchRef: trunk } }),
      )
      .mockResolvedValueOnce(payload({ r0: page([node]) }));
    const result = await githubBranches([repo], run);
    expect(result.efforts.map(({ branch }) => branch)).toEqual(['ops/release']);
    expect(result.failures).toBe(0);
    expect(vi.mocked(run).mock.calls[1]?.[1].at(-1)).toContain('after:"page2"');
  });

  it('preserves the sanitized unsupported-cli diagnostic instead of reducing it to a terminal flag', async () => {
    const run = vi.fn<EffortCommand>().mockRejectedValue(new Error(GH_STORED_LOGIN_UNSUPPORTED));
    await expect(githubEfforts([repo], run, undefined, false)).rejects.toThrow(
      GH_STORED_LOGIN_UNSUPPORTED,
    );
    await expect(githubBranches([repo], run)).rejects.toThrow(GH_STORED_LOGIN_UNSUPPORTED);
  });

  it('does not surface raw gh stderr when a collection command fails', async () => {
    const leaked = ['ghp', 'leaked', 'collector', 'secret'].join('_');
    const run = vi.fn<EffortCommand>().mockRejectedValue({
      stderr: `HTTP 401 token=${leaked}`,
      message: `failed with ${leaked}`,
    });
    const result = await githubEfforts([repo], run, undefined, false);
    expect(result.failures).toBe(1);
    expect(JSON.stringify(result)).not.toContain(leaked);
  });
});
