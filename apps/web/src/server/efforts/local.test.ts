import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  localGit,
  localHatsu,
  manifestEffort,
  parseBranches,
  parseWorktrees,
  phaseEffort,
  validCheckout,
} from './local';
import type { EffortCommand } from './runtime';
import { managedWorktreeContainer } from './managedWorktree';

const at = '2026-12-09T13:00:00.000Z';
const old = '2026-12-08T13:00:00.000Z';
const repo = {
  slug: 'example/watchman',
  family: 'almighty',
  path: '/code/watchman',
  defaultBranch: 'main',
};
const wt = (path: string, branch?: string, added = '') =>
  [
    `worktree ${path}`,
    'HEAD abc123',
    branch ? `branch refs/heads/${branch}` : 'detached',
    ...(added ? [added] : []),
  ].join('\0') + '\0\0';

describe('local Git evidence', () => {
  it('preserves spaces in porcelain paths and excludes broken checkouts', () => {
    const result = parseWorktrees(
      wt('/code/primary tree', 'main') +
        wt('/code/linked', 'codex/feature', 'locked editing') +
        wt('/code/missing', 'missing', 'prunable deleted') +
        'worktree /bare\0bare\0\0',
    );
    expect(result).toEqual([
      { path: '/code/primary tree', head: 'abc123', branch: 'main', locked: false },
      { path: '/code/linked', head: 'abc123', branch: 'codex/feature', locked: true },
    ]);
  });

  it('reads branch dates and distinguishes an origin-tracked branch', () => {
    expect(parseBranches(`feature\0${at}\0origin/feature\0status note\nbad\0no-date`)).toEqual([
      { ref: 'feature', updatedAt: at, published: true, note: 'status note' },
    ]);
  });

  it('returns branch and worktree rows, with opaque IDs and readable detached heads', async () => {
    const path = '/code/private tree';
    const run = vi.fn<EffortCommand>((_tool, args) => {
      if (args[0] === 'for-each-ref')
        return Promise.resolve(`main\0${at}\0origin/main\0trunk\nfeature\0${old}\0\0note`);
      if (args[0] === 'worktree')
        return Promise.resolve(
          wt(repo.path, 'main') + wt(path, 'feature', 'locked') + wt('/code/detached'),
        );
      if (args[0] === 'show') return Promise.resolve(at);
      return Promise.reject(new Error('no origin HEAD'));
    });
    const result = await localGit([repo], run);
    expect(result.failures).toBe(0);
    expect(result.efforts.map((row) => row.type)).toEqual(['branch', 'worktree', 'worktree']);
    expect(result.efforts[1]).toMatchObject({ path, locked: true, branch: 'feature' });
    expect(result.efforts[1]?.id).toMatch(/^worktree:example\/watchman:[0-9a-f]{32}$/);
    expect(result.efforts[2]?.title).toContain('Detached checkout');
    expect(result.roots).toHaveLength(3);
    run.mockRejectedValue(new Error('bad config'));
    expect((await localGit([repo], run)).failures).toBe(1);
    expect(await validCheckout('/missing-checkout')).toBe(false);
  });
  it('publishes one opaque core generation from the shared worktree scan', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'efforts-core-')));
    try {
      const primary = join(root, 'Primary checkout');
      const linked = join(root, 'Linked checkout');
      await mkdir(join(primary, '.git'), { recursive: true });
      await mkdir(linked);
      await writeFile(join(linked, '.git'), 'gitdir: registered');
      let listed = wt(primary, 'main') + wt(linked, 'feature');
      let origin = 'git@github.com:example/watchman.git\n';
      let gitDir = join(primary, '.git');
      const run = vi.fn<EffortCommand>(async (_tool, args, path) => {
        if (args[0] === 'worktree') {
          expect(path).toBe(linked);
          return listed;
        }
        if (args[0] === 'config') {
          expect(path).toBe(primary);
          return origin;
        }
        if (args.includes('--absolute-git-dir')) {
          expect(path).toBe(primary);
          return primary + '\n' + gitDir + '\n';
        }
        return at;
      });
      const repositories = [{ ...repo, slug: 'Example/Watchman', path: linked }];
      const result = await localGit(repositories, run);
      expect(result.coreCheckouts).toEqual({
        'example/watchman': expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(result.efforts.find((row) => row.path === linked)?.checkoutGeneration).not.toBe(
        result.coreCheckouts?.['example/watchman'],
      );
      expect(run.mock.calls.filter(([, args]) => args[0] === 'worktree')).toHaveLength(1);
      origin = 'https://github.com/example/unrelated.git\n';
      expect((await localGit(repositories, run)).coreCheckouts).toEqual({});
      origin = 'git@github.com:example/watchman.git\n';
      gitDir = join(primary, '.git', 'worktrees', 'linked');
      expect((await localGit(repositories, run)).coreCheckouts).toEqual({});
      gitDir = join(primary, '.git');
      listed = 'worktree ' + primary + '\0bare\0\0' + wt(linked, 'feature');
      expect((await localGit(repositories, run)).coreCheckouts).toEqual({});
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('recognizes only direct registered linked checkouts under the managed root', async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'efforts-managed-tree-')));
    try {
      const key = managedWorktreeContainer(repo.slug, 'codex/feature@abc123');
      const root = join(home, '.codex', 'worktrees');
      const managed = join(root, key, 'watchman');
      const outside = join(home, 'ordinary', key, 'watchman');
      const symlinked = join(root, 'almighty-0000000000000000', 'watchman');
      for (const path of [managed, outside]) {
        await mkdir(path, { recursive: true });
        await writeFile(join(path, '.git'), 'gitdir: registered');
      }
      await mkdir(join(root, 'almighty-0000000000000000'), { recursive: true });
      await symlink(outside, symlinked);
      const run = vi.fn<EffortCommand>((_tool, args) =>
        Promise.resolve(
          args[0] === 'worktree'
            ? wt(repo.path, 'main') + wt(managed) + wt(outside) + wt(symlinked)
            : args[0] === 'show'
              ? at
              : '',
        ),
      );
      const { efforts } = await localGit([repo], run, home);
      expect(efforts.map(({ managedContainer }) => managedContainer)).toEqual([
        key,
        undefined,
        undefined,
      ]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('local Hatsu evidence', () => {
  const phase = {
    effort: 'codex/feature',
    state: 'ok',
    modifiedAt: at,
    newest: { phase: 'rasengan', startedAt: old },
  };
  it('maps phase state and displays allowlisted note metadata', () => {
    expect(
      phaseEffort(repo, phase, {
        phases: [{ model: 'sonnet', dial: 'high', surface: 'codex', note: 'build' }],
      }),
    ).toMatchObject({
      status: 'ongoing',
      model: 'sonnet',
      effort: 'high',
      surface: 'codex',
      note: 'build',
      noteAt: at,
    });
    expect(
      phaseEffort(repo, { ...phase, newest: { ...phase.newest, phase: 'mukai' } }, {}),
    ).toMatchObject({ status: 'in-review' });
    expect(
      phaseEffort(repo, { ...phase, newest: { ...phase.newest, endedAt: at, exitCode: 1 } }, {}),
    ).toMatchObject({ status: 'blocked' });
    expect(
      phaseEffort(repo, { ...phase, newest: { ...phase.newest, endedAt: at, exitCode: 0 } }, {}),
    ).toMatchObject({ status: 'finished', closedAt: at });
    expect(phaseEffort(repo, { ...phase, state: 'conflict' }, {})).toBeNull();
  });

  it('uses latest claim and park timestamps for the manifest state', () => {
    const base = { id: 'sample-run', repo: repo.slug, startedAt: old, contract: 'nen.run/v1' };
    expect(manifestEffort(repo, base)).toMatchObject({ status: 'pending' });
    const parked = [{ issue: `${repo.slug}#1`, at }];
    expect(manifestEffort(repo, { ...base, parked })).toMatchObject({
      status: 'blocked',
      updatedAt: at,
    });
    expect(
      manifestEffort(repo, {
        ...base,
        parked,
        claims: [{ ...parked[0], at: '2026-12-09T13:01:00Z' }],
      }),
    ).toMatchObject({ status: 'ongoing' });
    expect(manifestEffort(repo, { ...base, repo: 'example/other' })).toBeNull();
  });

  it('uses declared product codes and explicit PR assignments from current Nen run records', () => {
    const codes = { WM: repo.slug, OT: 'example/other' };
    const run = {
      id: 'sample-run',
      repo: repo.slug,
      startedAt: old,
      contract: 'nen.run/v1',
      claims: [
        { issue: 'WM#1', branch: 'codex/feature', at },
        { issue: 'UNKNOWN#3', branch: 'codex/unrelated', at },
      ],
      prs: [{ issue: 'OT#2', pr: 8, branch: 'codex/other', recordedAt: at }],
    };
    expect(manifestEffort(repo, run, codes)).toMatchObject({
      updatedAt: at,
      assignments: [
        { issueId: 'issue:example/watchman:1', branch: 'codex/feature', at },
        {
          issueId: 'issue:example/other:2',
          pullRequestId: 'pull-request:example/watchman:8',
          branch: 'codex/other',
          at,
        },
      ],
    });
    expect(phaseEffort(repo, { ...phase, effort: 'WM#1' }, {}, codes)).toMatchObject({
      branch: undefined,
      assignments: [{ issueId: 'issue:example/watchman:1', at }],
    });
  });

  it('loads safe Nen notes and manifests and reports unreadable ledgers', async () => {
    const home = await mkdtemp(join(tmpdir(), 'efforts-nen-'));
    try {
      const git = join(home, '.git');
      const note = join(git, '.nen', 'phases', 'phase.json');
      const manifests = join(git, '.nen', 'runs');
      await mkdir(join(git, '.nen', 'phases'), { recursive: true });
      await mkdir(manifests, { recursive: true });
      await writeFile(note, JSON.stringify({ phases: [{ note: 'last note' }] }));
      await writeFile(
        join(manifests, 'run.json'),
        JSON.stringify({
          contract: 'nen.run/v1',
          id: 'sample-run',
          repo: repo.slug,
          startedAt: old,
        }),
      );
      const local = { ...repo, path: home };
      const run = vi.fn<EffortCommand>((tool) =>
        Promise.resolve(
          tool === 'git'
            ? git
            : JSON.stringify({ efforts: [{ ...phase, path: note }, { state: 'conflict' }] }),
        ),
      );
      const result = await localHatsu([local], { efforts: [], roots: [local], failures: 0 }, run);
      expect(result.failures).toBe(1);
      expect(result.efforts).toHaveLength(2);
      expect(result.efforts[0]?.note).toBe('last note');
      expect(await validCheckout(home)).toBe(true);
      run.mockRejectedValue(new Error('offline'));
      expect(
        (await localHatsu([local], { efforts: [], roots: [], failures: 0 }, run)).failures,
      ).toBe(1);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
