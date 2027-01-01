import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Effort } from '@/lib/efforts';
import { foldEfforts } from '@/lib/foldEfforts';
import { githubEfforts, toGithubEffort } from './github';
import { managedWorktreeContainer } from './managedWorktree';
import { combineEfforts, createEffortReader, staleHours } from './index';
import { manifestEffort, phaseEffort } from './local';
import { readConfig } from './registry';
import {
  command,
  GH_STORED_LOGIN_UNSUPPORTED,
  resetEffortTools,
  type EffortCommand,
} from './runtime';

const at = '2026-12-09T14:00:00.000Z';
const old = '2026-10-10T12:00:00.000Z';
const repo = { slug: 'example/watchman', family: 'almighty', defaultBranch: 'main' };
const base: Effort = {
  id: 'issue:example/watchman:1',
  title: 'An effort',
  family: 'almighty',
  repository: repo.slug,
  type: 'issue',
  status: 'pending',
  stale: false,
  updatedAt: old,
  links: [],
};
const issue = { number: 1, title: 'An issue', state: 'OPEN', updatedAt: old, createdAt: old };
const cancelled = {
  ...issue,
  state: 'CLOSED',
  stateReason: 'NOT_PLANNED',
  updatedAt: at,
  closedAt: at,
};
const config = readConfig({ WATCHMAN_EFFORT_GITHUB_OWNERS: 'example' }, '/no-home');

function mockPage(nodes: unknown[]) {
  return { page: { nodes, pageInfo: { endCursor: null, hasNextPage: false } } };
}

describe('effort projection', () => {
  it('updates linked issues and worktrees, hides private paths and does not age closed efforts', () => {
    const pr = {
      ...base,
      id: 'pull-request:example/watchman:9',
      number: 9,
      type: 'pull-request' as const,
      status: 'in-review' as const,
      repository: repo.slug,
      updatedAt: at,
      branch: 'codex/feature',
      headRepository: repo.slug,
      closingIssues: [base.id],
      links: [{ label: 'GitHub', url: 'https://github.com/example/watchman/pull/9' }],
    };
    const worktree: Effort = {
      ...base,
      id: 'worktree:id',
      type: 'worktree',
      branch: pr.branch,
      path: '/private/worktree',
    };
    const oldClosed: Effort = {
      ...base,
      id: 'issue:closed',
      type: 'issue',
      status: 'delivered',
      closedAt: old,
    };
    const rows = combineEfforts(
      [base, pr, oldClosed],
      [worktree],
      config,
      new Date(at),
      '2026-11-09',
      false,
    );
    expect(rows).toHaveLength(3);
    expect(rows.find(({ id }) => id === base.id)).toMatchObject({
      status: 'in-review',
      stale: true,
      links: [{ label: 'PR #9' }],
    });
    expect(rows.find(({ id }) => id === worktree.id)).toMatchObject({
      status: 'in-review',
      stale: false,
    });
    expect(JSON.stringify(rows)).not.toContain('/private/worktree');
    expect(rows.find(({ id }) => id === pr.id)?.links).toContainEqual({
      label: 'Issue #1',
      url: 'https://github.com/example/watchman/issues/1',
    });
    expect(combineEfforts([oldClosed], [worktree], config, new Date(at), undefined, true)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: worktree.id, path: '/private/worktree' }),
        expect.objectContaining({ id: oldClosed.id, stale: false }),
      ]),
    );
  });

  it('keeps distinct Git head evidence while preserving a branch link across local and remote observations', () => {
    const oid = 'bc'.repeat(20);
    const branch = 'codex/feature';
    const local = {
      ...base,
      id: `branch:${repo.slug}:${branch}`,
      type: 'branch' as const,
      branch,
      gitHeadOid: oid,
      status: 'ongoing' as const,
      links: [],
      updatedAt: at,
    };
    const move = {
      ...local,
      gitHeadOid: 'de'.repeat(20),
      updatedAt: old,
      links: [{ label: 'GitHub branch', url: `https://github.com/${repo.slug}/tree/${branch}` }],
    };
    const merge = {
      ...base,
      id: `pull-request:${repo.slug}:9`,
      type: 'pull-request' as const,
      branch,
      status: 'delivered' as const,
      headRepository: repo.slug,
      githubHeadOid: move.gitHeadOid,
      updatedAt: old,
      closedAt: old,
    };
    const rows = combineEfforts([merge], [local, move], config, new Date(at), undefined, true);
    expect(rows.find(({ type }) => type === 'branch')).toMatchObject({
      branch,
      branchPullRequestIds: [],
      links: move.links,
      status: 'ongoing',
    });
    expect(JSON.stringify(rows)).not.toContain(oid);
    expect(JSON.stringify(rows)).not.toContain(move.gitHeadOid);

    // Shared: the same merge, with the ref replaced by one generated label on both rows and
    // the ref-bearing branch link dropped.
    const shared = combineEfforts([merge], [local, move], config, new Date(at), undefined, false);
    expect(shared.find(({ type }) => type === 'branch')).toMatchObject({
      branch: 'branch 1',
      title: 'branch 1',
      branchPullRequestIds: [],
      links: [],
      status: 'ongoing',
    });
    expect(shared.find(({ type }) => type === 'pull-request')?.branch).toBe('branch 1');
    expect(JSON.stringify(shared)).not.toContain('feature');
  });

  it('folds only managed detached trees with an unambiguous same-repo PR at the exact tip', () => {
    const oid = 'ab'.repeat(20);
    const branch = 'codex/Feature';
    const pr = {
      ...base,
      id: `pull-request:${repo.slug}:12`,
      type: 'pull-request' as const,
      number: 12,
      branch,
      status: 'in-review' as const,
      updatedAt: at,
      headRepository: repo.slug,
      githubHeadOid: oid,
    };
    const detached = {
      ...base,
      id: `worktree:${repo.slug}:detached`,
      type: 'worktree' as const,
      branch: undefined,
      path: '/private/tree',
      gitHeadOid: oid,
      managedContainer: managedWorktreeContainer(repo.slug, `${branch}@${oid}`),
    };
    const lan = combineEfforts([pr], [detached], config, new Date(at), undefined, false);
    const loopback = combineEfforts([pr], [detached], config, new Date(at), undefined, true);
    expect(foldEfforts(lan).map(({ members }) => members.map(({ id }) => id))).toEqual([
      [pr.id, detached.id],
    ]);
    expect(lan.find(({ id }) => id === detached.id)).toMatchObject({
      status: 'in-review',
      branchPullRequestIds: [pr.id],
    });
    expect(JSON.stringify(lan)).not.toMatch(/private\/tree|managedContainer|gitHeadOid/);
    expect(loopback.find(({ id }) => id === detached.id)).toMatchObject({
      path: detached.path,
    });

    const ambiguous = { ...pr, id: `pull-request:${repo.slug}:13`, number: 13 };
    const differentTip = { ...detached, gitHeadOid: 'cd'.repeat(20) };
    const unmanaged = { ...detached, managedContainer: undefined };
    for (const [pulls, tree] of [
      [[pr, ambiguous], detached],
      [[pr], differentTip],
      [[pr], unmanaged],
      [[{ ...pr, headRepository: 'fork/watchman' }], detached],
      [[{ ...pr, branch: branch.toLowerCase() }], detached],
    ] as const) {
      const rows = combineEfforts([...pulls], [tree], config, new Date(at), undefined, false);
      expect(foldEfforts(rows).find(({ id }) => id === tree.id)?.members).toHaveLength(1);
    }
  });

  it('applies per-family/type thresholds and never exposes secret-like raw refs', () => {
    const thresholds = readConfig({
      WATCHMAN_EFFORT_OVERRIDES: JSON.stringify({
        staleHours: { default: 80, issue: 120, almighty: { issue: 240 }, bankai: 480 },
      }),
    });
    expect(staleHours(base, thresholds)).toBe(240);
    expect(staleHours({ ...base, family: 'bankai' }, thresholds)).toBe(480);
    expect(staleHours({ ...base, family: 'elsewhere' }, thresholds)).toBe(120);
    expect(staleHours({ family: 'elsewhere', type: 'branch' }, thresholds)).toBe(80);
    const branch = 'work/ghp_0123456789abcdef';
    const rows = combineEfforts(
      [],
      [
        {
          ...base,
          type: 'branch',
          id: `branch:example/watchman:${branch}`,
          branch,
          links: [
            { label: 'GitHub branch', url: `https://github.com/example/watchman/tree/${branch}` },
          ],
        },
      ],
      config,
      new Date(at),
      undefined,
      false,
    );
    expect(rows[0]?.id).toMatch(/^branch:example\/watchman:[0-9a-f]{32}$/);
    expect(JSON.stringify(rows)).not.toContain('ghp_');
  });

  it('stops incremental paging below the latest known update', async () => {
    const run = vi.fn<EffortCommand>().mockResolvedValue(
      JSON.stringify({
        data: { r0: mockPage([cancelled, issue]), r1: mockPage([]) },
      }),
    );
    const result = await githubEfforts([repo], run, undefined, false, '2026-12-09T13:00:00.000Z');
    expect(result.efforts).toHaveLength(1);
    expect(result.efforts[0]?.closedAt).toBe(at);
    expect(run.mock.calls[0]?.[1].at(-1)).toContain('first:5,states:[OPEN,CLOSED]');
  });
});

describe('effort reader cache', () => {
  it('deduplicates concurrent reads, applies incremental closures and retains data after an outage', async () => {
    const checkout = await mkdtemp(join(tmpdir(), 'effort-cached-'));
    await mkdir(join(checkout, '.git'));
    let now = new Date(at);
    let unavailable = false;
    const run = vi.fn<EffortCommand>(async (tool, args) => {
      if (tool === 'git') {
        if (args[0] === 'config') return 'git@github.com:example/watchman.git';
        if (args[0] === 'rev-parse') return join(checkout, '.git');
        return '';
      }
      if (tool === 'nen') return '{"efforts":[]}';
      if (unavailable) throw new Error('offline');
      const query = args.at(-1) ?? '';
      if (query.includes('viewer'))
        return JSON.stringify([
          {
            data: {
              viewer: {
                repositories: {
                  nodes: [{ nameWithOwner: repo.slug, defaultBranchRef: { name: 'main' } }],
                },
              },
            },
          },
        ]);
      const listed = query.includes('states:[OPEN]')
        ? [issue]
        : query.includes('OPEN,CLOSED')
          ? [cancelled]
          : [];
      return JSON.stringify({ data: { r0: mockPage(listed), r1: mockPage([]) } });
    });
    try {
      const reader = createEffortReader(run, { ...config, root: checkout }, () => now);
      const [first, second] = await Promise.all([reader.snapshot(), reader.snapshot()]);
      expect(first).toEqual(second);
      expect(first.efforts).toMatchObject([{ status: 'pending', stale: true }]);
      expect(
        first.health.find(
          ({ source }) => source === 'Codex, Claude Code, Grok Build, and Antigravity CLI',
        )?.status,
      ).toBe('disabled');
      expect(run.mock.calls.filter(([, args]) => args.at(-1)?.includes('viewer')).length).toBe(1);
      const worktreeLoads = run.mock.calls.filter(([, args]) => args[0] === 'worktree').length;
      reader.invalidateLocalEfforts();
      await reader.snapshot();
      expect(run.mock.calls.filter(([, args]) => args[0] === 'worktree')).toHaveLength(
        worktreeLoads + 1,
      );

      now = new Date(now.getTime() + 61_000);
      const incremental = await reader.snapshot();
      expect(incremental.efforts).toMatchObject([
        { status: 'cancelled', closedAt: at, stale: false },
      ]);
      expect(run.mock.calls.some(([, args]) => args.at(-1)?.includes('first:5'))).toBe(true);

      now = new Date(now.getTime() + 61_000);
      unavailable = true;
      const offline = await reader.snapshot();
      expect(offline.efforts).toEqual(incremental.efforts);
      expect(offline.health.find(({ source }) => source === 'GitHub open')).toMatchObject({
        status: 'degraded',
        message: expect.stringContaining('last available data'),
      });
    } finally {
      await rm(checkout, { recursive: true, force: true });
    }
  });

  it('retains history only for failed collections after the retry budget is used', async () => {
    let now = new Date(at);
    let partial = false;
    const run = vi.fn<EffortCommand>(async (_tool, args) => {
      const query = args.at(-1) ?? '';
      if (query.includes('viewer'))
        return JSON.stringify([
          {
            data: {
              viewer: {
                repositories: {
                  nodes: [{ nameWithOwner: repo.slug, defaultBranchRef: { name: 'main' } }],
                },
              },
            },
          },
        ]);
      if (query.includes('states:[CLOSED]')) {
        if (partial) return JSON.stringify({ data: { r0: null, r1: mockPage([]) } });
        const merged = { ...cancelled, state: 'MERGED', number: 2, mergedAt: at };
        return JSON.stringify({ data: { r0: mockPage([cancelled]), r1: mockPage([merged]) } });
      }
      return JSON.stringify({ data: { r0: mockPage([]), r1: mockPage([]) } });
    });
    const reader = createEffortReader(run, config, () => now);
    expect((await reader.snapshot()).efforts.map(({ type }) => type)).toEqual([
      'issue',
      'pull-request',
    ]);
    now = new Date(now.getTime() + 6 * 60_000);
    partial = true;
    const snapshot = await reader.snapshot();
    expect(snapshot.efforts.map(({ type }) => type)).toEqual(['issue']);
    expect(snapshot.health.find(({ source }) => source === 'GitHub recent history')).toMatchObject({
      status: 'degraded',
      message: expect.stringContaining('Showing previous history'),
    });
    expect(
      run.mock.calls.filter(([, args]) => args.at(-1)?.includes('states:[CLOSED]')),
    ).toHaveLength(3);
  });

  it('reads the new local state when invalidation overlaps an older pending snapshot', async () => {
    const checkout = await mkdtemp(join(tmpdir(), 'effort-mutation-race-'));
    await mkdir(join(checkout, '.git'));
    const oldReadStarted = Promise.withResolvers<void>();
    const completeOldRead = Promise.withResolvers<string>();
    const gitState = (locked: boolean) =>
      [
        `worktree ${checkout}`,
        'HEAD abc123',
        'branch refs/heads/feature',
        ...(locked ? ['locked'] : []),
      ].join('\0') + '\0\0';
    let worktreeReads = 0;
    const run = vi.fn<EffortCommand>(async (tool, args) => {
      if (tool === 'git') {
        if (args[0] === 'config') return 'git@github.com:example/watchman.git';
        if (args[0] === 'rev-parse') return join(checkout, '.git');
        if (args[0] === 'for-each-ref') return `feature\0${at}\0\0Initial note`;
        if (args[0] === 'worktree') {
          worktreeReads += 1;
          if (worktreeReads === 1) {
            oldReadStarted.resolve();
            return completeOldRead.promise;
          }
          return gitState(true);
        }
        return '';
      }
      if (tool === 'nen') return '{"efforts":[]}';
      if (args.at(-1)?.includes('viewer')) {
        return JSON.stringify([
          {
            data: {
              viewer: {
                repositories: {
                  nodes: [{ nameWithOwner: repo.slug, defaultBranchRef: { name: 'main' } }],
                },
              },
            },
          },
        ]);
      }
      return JSON.stringify({ data: { r0: mockPage([]), r1: mockPage([]) } });
    });
    try {
      const reader = createEffortReader(run, { ...config, root: checkout }, () => new Date(at));
      const beforeMutation = reader.snapshot({ privileged: true });
      await oldReadStarted.promise;
      reader.invalidateLocalEfforts();

      const afterMutation = reader.snapshot({ privileged: true });
      expect((await afterMutation).efforts.find(({ type }) => type === 'worktree')?.locked).toBe(
        true,
      );
      completeOldRead.resolve(gitState(false));
      await beforeMutation;
      expect(
        (await reader.snapshot({ privileged: true })).efforts.find(
          ({ type }) => type === 'worktree',
        )?.locked,
      ).toBe(true);
      expect(worktreeReads).toBe(2);
    } finally {
      completeOldRead.resolve(gitState(false));
      await rm(checkout, { recursive: true, force: true });
    }
  });

  it('returns a quickly renderable partial response during a slow first collection', async () => {
    vi.useFakeTimers();
    let release: (() => void) | undefined;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = vi.fn<EffortCommand>(async () => {
      await wait;
      return '[]';
    });
    try {
      const reader = createEffortReader(run, config, () => new Date(at));
      const first = reader.snapshot({ progressive: true });
      await vi.advanceTimersByTimeAsync(1_501);
      expect(await first).toMatchObject({ includeOlder: false, refreshing: true, efforts: [] });
      release?.();
      expect((await reader.snapshot()).refreshing).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('carries the sanitized unsupported-gh upgrade diagnostic in GitHub source health', async () => {
    const dirs: string[] = [];
    const scratch = () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'effort-old-gh-')));
      dirs.push(dir);
      return dir;
    };
    const home = scratch();
    const stored = scratch();
    const checkout = scratch();
    const marks = scratch();
    const token = ['fixture', 'stored', 'login'].join('-');
    writeFileSync(join(stored, 'hosts.yml'), `github.com:\n    oauth_token: ${token}\n`);
    execFileSync('git', ['init'], { cwd: checkout });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:example/watchman.git'], {
      cwd: checkout,
    });
    const gh = join(scratch(), 'gh-fixture');
    writeFileSync(
      gh,
      `#!/bin/sh
marks=${JSON.stringify(marks)}
if [ "$1" = auth ] && [ "$2" = token ]; then
  case " $* " in
    *" --help "*|*" -h "*)
      printf '%s\\n' 'FLAGS' '  -h, --hostname string   The hostname of the GitHub instance authenticated with'
      exit 0
      ;;
  esac
  printf extracted > "$marks/extracted"
  printf 'unknown flag: --no-refresh leaked=%s\\n' ${JSON.stringify(token)} >&2
  exit 1
fi
printf api > "$marks/api"
printf 'raw stderr token=%s\\n' ${JSON.stringify(token)} >&2
exit 1
`,
    );
    chmodSync(gh, 0o755);
    vi.stubEnv('HOME', home);
    vi.stubEnv('GH_CONFIG_DIR', stored);
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.stubEnv('WATCHMAN_GH_BIN', gh);
    resetEffortTools();
    try {
      const reader = createEffortReader(
        command,
        { ...config, root: checkout, home },
        () => new Date(at),
      );
      const snapshot = await reader.snapshot();
      const githubHealth = snapshot.health.filter(({ source }) => source.startsWith('GitHub'));
      expect(githubHealth.length).toBeGreaterThan(0);
      expect(githubHealth.some(({ message }) => message === GH_STORED_LOGIN_UNSUPPORTED)).toBe(
        true,
      );
      expect(githubHealth.every(({ message }) => !message || !message.includes(token))).toBe(true);
      expect(JSON.stringify(snapshot.health)).not.toContain(token);
      expect(JSON.stringify(snapshot.health)).not.toContain('unknown flag');
      expect(JSON.stringify(snapshot.health)).not.toContain('raw stderr');
      expect(existsSync(join(marks, 'extracted'))).toBe(false);
      expect(existsSync(join(marks, 'api'))).toBe(false);
      expect(readdirSync(stored)).toEqual(['hosts.yml']);
    } finally {
      vi.unstubAllEnvs();
      resetEffortTools();
      for (const dir of dirs) await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('shared-viewer minimisation', () => {
  it('drops local commit subjects and ledger prose for LAN viewers but keeps structured summaries', () => {
    const branch = {
      ...base,
      id: 'branch:example/watchman:feature',
      type: 'branch' as const,
      status: 'ongoing' as const,
      branch: 'feature',
      updatedAt: at,
      note: 'wip: rotate --password hunter2hunter2',
      noteAt: at,
    };
    const ledger = {
      ...base,
      id: 'hatsu:example/watchman:AL-4',
      type: 'hatsu' as const,
      status: 'ongoing' as const,
      updatedAt: at,
      note: 'owner prose from the ledger',
      noteAt: at,
      structuredNote: 'ren · started',
    };
    const shared = combineEfforts([], [branch, ledger], config, new Date(at), undefined, false);
    const sharedJson = JSON.stringify(shared);
    expect(sharedJson).not.toMatch(/hunter2|wip: rotate|owner prose|structuredNote/);
    expect(shared.find(({ type }) => type === 'branch')?.note).toBeUndefined();
    expect(shared.find(({ type }) => type === 'hatsu')).toMatchObject({ note: 'ren · started' });

    const local = combineEfforts([], [branch, ledger], config, new Date(at), undefined, true);
    expect(local.find(({ type }) => type === 'hatsu')).toMatchObject({
      note: 'owner prose from the ledger',
    });
    expect(JSON.stringify(local)).not.toContain('structuredNote');
  });

  it('replaces GitHub comment and review prose with a generated summary for LAN viewers', () => {
    const secret = ['gh', 'p_', 'SyntheticReviewSecret', '0123456789'].join('');
    const pull = toGithubEffort(
      { repo, kind: 'pull-request' },
      {
        ...issue,
        updatedAt: at,
        comments: { nodes: [{ bodyText: `older comment ${secret}`, createdAt: old }] },
        reviews: { nodes: [{ bodyText: `LGTM, deploy key is ${secret}`, submittedAt: at }] },
      },
    )!;
    const commented = toGithubEffort(
      { repo, kind: 'issue' },
      {
        ...issue,
        number: 2,
        updatedAt: at,
        comments: { nodes: [{ bodyText: `plain words ${secret}`, createdAt: at }] },
      },
    )!;
    const quiet = toGithubEffort({ repo, kind: 'issue' }, { ...issue, number: 3, updatedAt: at })!;
    const shared = combineEfforts(
      [pull, commented, quiet],
      [],
      config,
      new Date(at),
      undefined,
      false,
    );
    expect(JSON.stringify(shared)).not.toMatch(
      new RegExp(`${secret}|LGTM|plain words|older comment|structuredNote`),
    );
    expect(shared.find(({ id }) => id === pull.id)).toMatchObject({
      note: 'Latest review',
      noteAt: at,
    });
    expect(shared.find(({ id }) => id === commented.id)).toMatchObject({ note: 'Latest comment' });
    expect(shared.find(({ id }) => id === quiet.id)?.note).toBeUndefined();

    const loopback = combineEfforts([pull], [], config, new Date(at), undefined, true);
    expect(loopback[0]?.note).toMatch(/^LGTM, deploy key is/);
    expect(JSON.stringify(loopback)).not.toContain('structuredNote');
  });

  it('replaces every free-form title, ref name and metadata value with generated labels for LAN viewers', () => {
    // Synthetic private text, assembled at runtime: a plain codename (which redaction leaves
    // alone, so it must survive on loopback) and a credential-shaped token.
    const codename = ['night', 'jar', 'acquisition'].join('-');
    const token = ['gh', 'p_', 'SyntheticTitleSecret', '0123456789'].join('');
    const ref = `feature/${codename}`;
    const pull = toGithubEffort(
      { repo, kind: 'pull-request' },
      {
        ...issue,
        number: 7,
        title: `Ship ${codename} (${token})`,
        updatedAt: at,
        headRefName: ref,
        headRepository: { nameWithOwner: repo.slug },
      },
    )!;
    const titled = toGithubEffort(
      { repo, kind: 'issue' },
      { ...issue, number: 8, title: `Plan ${codename}`, updatedAt: at },
    )!;
    const branch = {
      ...base,
      id: `branch:${repo.slug}:${ref}`,
      title: ref,
      type: 'branch' as const,
      status: 'ongoing' as const,
      branch: ref,
      updatedAt: at,
      links: [{ label: 'GitHub branch', url: `https://github.com/${repo.slug}/tree/${ref}` }],
    };
    const worktree = {
      ...branch,
      id: `worktree:${repo.slug}:${'f'.repeat(32)}`,
      type: 'worktree' as const,
      path: `/code/${codename}`,
    };
    const ledger = phaseEffort(
      repo,
      {
        effort: `${codename}-effort`,
        state: 'ok',
        newest: { phase: `${codename}:ren`, startedAt: old },
      },
      { phases: [{ model: `claude-${codename}`, note: `notes on ${codename}` }] },
    )!;
    const run = manifestEffort(repo, {
      contract: 'nen.run/v1',
      id: `run-${codename}`,
      repo: repo.slug,
      startedAt: old,
      claims: [{ issue: `${repo.slug}#8`, branch: ref, at: old }],
    })!;
    const sources = [
      [pull, titled],
      [branch, worktree, ledger, run],
    ] as const;
    const shared = combineEfforts(
      [...sources[0]],
      [...sources[1]],
      config,
      new Date(at),
      undefined,
      false,
    );
    const sharedJson = JSON.stringify(shared);
    expect(sharedJson).not.toContain(codename);
    expect(sharedJson).not.toContain('SyntheticTitleSecret');
    expect(sharedJson).not.toContain('/tree/');
    const byType = (type: Effort['type']) => shared.filter((row) => row.type === type);
    expect(shared.find(({ id }) => id === pull.id)?.title).toBe('example/watchman #7');
    expect(shared.find(({ id }) => id === titled.id)?.title).toBe('example/watchman #8');
    expect(byType('branch')[0]).toMatchObject({ title: 'branch 1', branch: 'branch 1' });
    expect(byType('worktree')[0]).toMatchObject({ title: 'worktree 1', branch: 'branch 1' });
    expect(shared.find(({ id }) => id === pull.id)?.branch).toBe('branch 1');
    const titles = byType('hatsu')
      .map(({ title }) => title)
      .sort();
    expect(titles).toEqual(['Hatsu effort 1', 'Hatsu run 1']);
    const ledgerRow = byType('hatsu').find(({ title }) => title === 'Hatsu effort 1');
    expect(ledgerRow).toMatchObject({ note: 'Recorded phase · started' });
    expect(ledgerRow?.model).toBeUndefined();
    const runRow = byType('hatsu').find(({ title }) => title === 'Hatsu run 1');
    expect(runRow?.assignments?.[0]?.branch).toBe('branch 1');
    // Every string in the shared payload is structural or generated.
    const strings: string[] = [];
    JSON.parse(sharedJson, (_key, value: unknown) => {
      if (typeof value === 'string') strings.push(value);
      return value;
    });
    for (const value of strings) expect(value).not.toMatch(/night|jar|Ship|Plan /);
    // The ledger's own-repository numeric issue survives the labels.
    expect(runRow?.assignments?.[0]?.issueId).toBe(titled.id);

    // Privileged loopback keeps the full (redacted) text.
    const loopback = combineEfforts(
      [...sources[0]],
      [...sources[1]],
      config,
      new Date(at),
      undefined,
      true,
    );
    const loopbackJson = JSON.stringify(loopback);
    expect(loopback.find(({ id }) => id === pull.id)?.title).toBe(`Ship ${codename} ([redacted])`);
    expect(loopback.find(({ id }) => id === titled.id)?.title).toBe(`Plan ${codename}`);
    expect(loopback.find(({ type }) => type === 'branch')).toMatchObject({
      title: ref,
      branch: ref,
    });
    expect(loopbackJson).toContain(`${codename}-effort`);
    expect(loopbackJson).toContain(`run-${codename}`);
    expect(loopbackJson).toContain(`notes on ${codename}`);
    expect(loopbackJson).not.toContain('SyntheticTitleSecret');
  });

  it('drops a ledger issue reference that names another repository for LAN viewers', () => {
    const codename = ['night', 'jar'].join('');
    const elsewhere = `${codename}-org/${codename}-plans`;
    const run = manifestEffort(repo, {
      contract: 'nen.run/v1',
      id: 'run-1',
      repo: repo.slug,
      startedAt: old,
      claims: [
        { issue: `${elsewhere}#5`, at: old },
        { issue: `${repo.slug}#1`, at: old },
      ],
    })!;
    const ledger = phaseEffort(
      repo,
      {
        effort: `${elsewhere}#6`,
        state: 'ok',
        newest: { phase: 'ren', startedAt: old },
      },
      {},
    )!;
    const known = { ...base, id: `issue:${repo.slug}:1`, number: 1, updatedAt: at };
    const shared = combineEfforts([known], [run, ledger], config, new Date(at), undefined, false);
    expect(JSON.stringify(shared)).not.toContain(codename);
    const issues = shared.flatMap((row) => row.assignments?.map(({ issueId }) => issueId) ?? []);
    expect(issues.filter(Boolean)).toEqual(['issue:example/watchman:1']);
    // Loopback keeps the owner's cross-repository reference.
    const loopback = combineEfforts([known], [run, ledger], config, new Date(at), undefined, true);
    expect(JSON.stringify(loopback)).toContain(`issue:${elsewhere}:5`);
  });

  it('keeps a ledger issueId only when that issue is present in the shared feed', () => {
    const known = { ...base, id: `issue:${repo.slug}:1`, number: 1, updatedAt: at };
    const matched = manifestEffort(repo, {
      contract: 'nen.run/v1',
      id: 'run-matched',
      repo: repo.slug,
      startedAt: old,
      claims: [{ issue: `${repo.slug}#1`, at: old }],
    })!;
    const unmatched = manifestEffort(repo, {
      contract: 'nen.run/v1',
      id: 'run-unmatched',
      repo: repo.slug,
      startedAt: old,
      claims: [{ issue: `${repo.slug}#99`, at: old }],
    })!;
    const shared = combineEfforts(
      [known],
      [matched, unmatched],
      config,
      new Date(at),
      undefined,
      false,
    );
    const sharedIds = shared.flatMap((row) => row.assignments?.map(({ issueId }) => issueId) ?? []);
    expect(sharedIds.filter(Boolean)).toEqual([known.id]);
    expect(JSON.stringify(shared)).not.toContain('issue:example/watchman:99');

    // Loopback still carries the owner's ledger reference even without a matching issue row.
    const loopback = combineEfforts(
      [known],
      [matched, unmatched],
      config,
      new Date(at),
      undefined,
      true,
    );
    const loopbackIds = loopback.flatMap(
      (row) => row.assignments?.map(({ issueId }) => issueId) ?? [],
    );
    expect(loopbackIds.filter(Boolean).sort()).toEqual([known.id, 'issue:example/watchman:99']);
  });

  it('keeps branch-numbered issue grouping after branch names become labels', () => {
    const issue42 = { ...base, id: `issue:${repo.slug}:42`, number: 42, updatedAt: at };
    const pull = {
      ...base,
      id: `pull-request:${repo.slug}:7`,
      number: 7,
      type: 'pull-request' as const,
      status: 'in-review' as const,
      branch: 'codex/42-fix-crash',
      headRepository: repo.slug,
      updatedAt: at,
    };
    const branch = {
      ...base,
      id: `branch:${repo.slug}:42-local`,
      type: 'branch' as const,
      status: 'ongoing' as const,
      branch: '42-local',
      updatedAt: at,
    };
    const orphan = { ...branch, id: `branch:${repo.slug}:99-gone`, branch: '99-gone' };
    const shared = combineEfforts(
      [issue42, pull],
      [branch, orphan],
      config,
      new Date(at),
      undefined,
      false,
    );
    expect(JSON.stringify(shared)).not.toMatch(/fix-crash|42-local|99-gone/);
    expect(shared.find(({ type }) => type === 'pull-request')?.branchIssueId).toBe(issue42.id);
    // Only an issue present in the feed is carried; a number with no issue row is not.
    const carried = shared.filter(({ type }) => type === 'branch').map((row) => row.branchIssueId);
    expect(carried.sort()).toEqual([issue42.id, undefined]);
    const group = foldEfforts(shared).find(({ members }) =>
      members.some(({ id }) => id === issue42.id),
    );
    expect(group?.members.map(({ type }) => type).sort()).toEqual([
      'branch',
      'issue',
      'pull-request',
    ]);
    // Loopback keeps the real refs, from which the browser reads the number itself.
    const loopback = combineEfforts(
      [issue42, pull],
      [branch, orphan],
      config,
      new Date(at),
      undefined,
      true,
    );
    expect(loopback.some(({ branchIssueId }) => branchIssueId)).toBe(false);
  });
});
