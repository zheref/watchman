import 'server-only';

import { createHash } from 'node:crypto';
import type { Effort, EffortSnapshot, EffortSourceHealth } from '@/lib/efforts';
import {
  githubBranches,
  githubCollection,
  githubEffortByNumber,
  githubEfforts,
  type GitBranchEffort,
  type GithubEffort,
} from './github';
import { localGit, localHatsu, validCheckout, type LocalGit } from './local';
import { managedWorktreeContainer } from './managedWorktree';
import {
  assembleRegistry,
  githubCatalog,
  localCatalog,
  readConfig,
  repoSlug,
  type Config,
  type RegisteredRepository,
} from './registry';
import { command, redactedText, type EffortCommand } from './runtime';
import { privateSessions } from './sessions';

const MINUTE = 60_000;
export const CLOSED_DAYS = 30;
const DAY = 24 * 60 * MINUTE;
const PRIVATE_SESSION_SOURCE = 'Codex, Claude Code, Grok Build, and Antigravity CLI';

interface Options {
  includeOlder?: boolean;
  privileged?: boolean;
  refresh?: boolean;
  progressive?: boolean;
}

interface Read<T> {
  value: T;
  health: EffortSourceHealth;
}

class SourceCache<T> {
  private generation = 0;
  private previous?: { result: Read<T>; fetched: number; generation: number };
  private pending?: { promise: Promise<Read<T>>; generation: number };

  constructor(
    private readonly source: string,
    private readonly ttl: number,
    private readonly fallback: T,
    private readonly refreshMinimum = 10_000,
  ) {}

  invalidate(): void {
    this.generation += 1;
  }

  peek(): Read<T> | undefined {
    return this.previous?.result;
  }

  read(
    now: Date,
    force: boolean,
    load: () => Promise<{ value: T; failure?: string; empty?: boolean }>,
  ): Promise<Read<T>> {
    const generation = this.generation;
    if (this.pending?.generation === generation) return this.pending.promise;
    const before = this.previous;
    if (before?.generation === generation) {
      const age = now.getTime() - before.fetched;
      const ttl = before.result.health.status === 'healthy' ? this.ttl : MINUTE;
      if (age < (force ? this.refreshMinimum : ttl)) return Promise.resolve(before.result);
    }
    const at = now.toISOString();
    const promise = load()
      .catch(() => ({
        value: this.fallback,
        failure: 'Source unavailable.',
        empty: true,
      }))
      .then(({ value, failure, empty }) => {
        const retained =
          failure && empty && before?.result.health.updatedAt ? before.result : undefined;
        const result: Read<T> = {
          value: retained ? retained.value : value,
          health: {
            source: this.source,
            status: failure ? 'degraded' : 'healthy',
            message: retained ? `${failure} Showing the last available data.` : failure,
            updatedAt: retained?.health.updatedAt ?? (failure && empty ? undefined : at),
          },
        };
        if (this.generation === generation) {
          this.previous = { result, fetched: now.getTime(), generation };
        }
        return result;
      })
      .finally(() => {
        if (this.pending?.generation === generation) this.pending = undefined;
      });
    this.pending = { promise, generation };
    return promise;
  }
}

function gitKey(repository: string, branch: string) {
  return `${repository.toLowerCase()}:${branch}`;
}

function numericHours(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function staleHours(effort: Pick<Effort, 'family' | 'type'>, config: Config): number {
  const { staleHours: thresholds } = config;
  const family = thresholds[effort.family];
  const byType =
    typeof family === 'object' && family !== null
      ? (family as Record<string, unknown>)[effort.type]
      : undefined;
  return (
    numericHours(byType) ??
    numericHours(family) ??
    numericHours(thresholds[effort.type]) ??
    numericHours(thresholds.default) ??
    72
  );
}

function protectRefs(row: Effort): Effort {
  const effort = { ...row };
  if (effort.type === 'branch' || effort.type === 'hatsu') {
    const hash = createHash('sha256').update(effort.id).digest('hex').slice(0, 32);
    effort.id = `${effort.type}:${effort.repository.toLowerCase()}:${hash}`;
  }
  if (effort.branch && redactedText(effort.branch, 1_024) !== effort.branch) {
    delete effort.branch;
    delete effort.branchPullRequestIds;
    delete effort.expectedHeadOid;
    delete effort.worktreeEligible;
    effort.links = effort.links.filter((link) => !link.url.includes('/tree/'));
  }
  if (effort.assignments)
    effort.assignments = effort.assignments.map((assignment) =>
      assignment.branch && redactedText(assignment.branch, 1_024) !== assignment.branch
        ? { ...assignment, branch: undefined }
        : assignment,
    );
  effort.links = [...new Map(effort.links.map((link) => [link.url, link])).values()];
  return effort;
}

function deduplicate<T extends Effort>(rows: T[]) {
  const unique = new Map<string, T>();
  for (const row of rows) {
    if ((unique.get(row.id)?.updatedAt ?? '') <= row.updatedAt) unique.set(row.id, row);
  }
  return [...unique.values()];
}

function mergeBranchRows(rows: GitBranchEffort[]): GitBranchEffort[] {
  const branches = new Map<string, GitBranchEffort>();
  const other: GitBranchEffort[] = [];
  for (const row of rows) {
    if (row.type !== 'branch') {
      other.push(row);
      continue;
    }
    const previous = branches.get(row.id);
    const latest =
      previous &&
      (previous.sourceUpdatedAt ?? previous.updatedAt) >= (row.sourceUpdatedAt ?? row.updatedAt)
        ? previous
        : row;
    const duplicate = latest === row ? previous : row;
    const remoteLink = duplicate?.links.filter(({ label }) => label === 'GitHub branch') ?? [];
    branches.set(row.id, { ...latest, links: [...latest.links, ...remoteLink] });
  }
  return [...branches.values(), ...other];
}

export function combineEfforts(
  remote: GithubEffort[],
  local: GitBranchEffort[],
  config: Config,
  now: Date,
  cutoff: string | undefined,
  privileged: boolean,
  branchHeads?: ReadonlyMap<string, string>,
): Effort[] {
  const branches = new Map<string, GithubEffort[]>();
  const managedPulls = new Map<string, GithubEffort[]>();
  const openIssues = new Map<string, GithubEffort>();
  const prefer = (prev: GithubEffort | undefined, pr: GithubEffort) =>
    !prev ||
    (prev.closedAt && !pr.closedAt) ||
    (Boolean(prev.closedAt) === Boolean(pr.closedAt) && prev.updatedAt < pr.updatedAt);
  const remoteRows = deduplicate(remote);
  for (const item of remoteRows) {
    if (item.type !== 'pull-request') continue;
    if (item.branch && item.headRepository && !item.defaultBranch) {
      const key = gitKey(item.headRepository, item.branch);
      const candidates = branches.get(key) ?? [];
      candidates.push(item);
      branches.set(key, candidates);
    }
    if (
      item.branch &&
      item.headRepository?.toLowerCase() === item.repository.toLowerCase() &&
      /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(item.githubHeadOid ?? '')
    ) {
      const key = managedWorktreeContainer(
        item.repository,
        `${item.branch}@${item.githubHeadOid?.toLowerCase()}`,
      );
      const pulls = managedPulls.get(key) ?? [];
      pulls.push(item);
      managedPulls.set(key, pulls);
    }
    if (!item.closedAt)
      for (const issue of item.closingIssues ?? []) {
        if (prefer(openIssues.get(issue), item)) openIssues.set(issue, item);
      }
  }
  const github = remoteRows.map((row): Effort => {
    const { closingIssues: related } = row;
    const effort = { ...row };
    const sameRepo = row.repository.toLowerCase() === row.headRepository?.toLowerCase();
    if (
      privileged &&
      sameRepo &&
      row.branch &&
      /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(row.githubHeadOid ?? '')
    ) {
      effort.expectedHeadOid = row.githubHeadOid;
      const branchHead = branchHeads?.get(gitKey(row.repository, row.branch));
      effort.worktreeEligible = branchHead?.toLowerCase() === row.githubHeadOid?.toLowerCase();
    }
    delete effort.githubHeadOid;
    const pr = !effort.closedAt && effort.type === 'issue' ? openIssues.get(effort.id) : undefined;
    if (pr && ['pending', 'ongoing', 'in-review'].includes(effort.status)) {
      effort.status = pr.status;
      effort.links = [
        ...effort.links,
        ...pr.links.map((link) => ({ ...link, label: `PR #${pr.number}` })),
      ];
    }
    if (related)
      for (const issue of related) {
        const match = /^issue:([\w.-]+\/[\w.-]+):(\d+)$/.exec(issue);
        if (match)
          effort.links = [
            ...effort.links,
            {
              label: `Issue #${match[2]}`,
              url: `https://github.com/${match[1]}/issues/${match[2]}`,
            },
          ];
      }
    return effort;
  });
  const byBranch = mergeBranchRows(local).flatMap((row): Effort[] => {
    if (row.type === 'session' && !privileged) return [];
    const { gitHeadOid, managedContainer, ...effort } = row;
    if (!privileged) {
      delete effort.path;
      delete effort.sessionWorktreeId;
      delete effort.verifiedSessionBranch;
      delete effort.checkoutGeneration;
    }
    if (effort.defaultBranch || (effort.type !== 'branch' && effort.type !== 'worktree'))
      return [effort];

    const candidates = effort.branch
      ? (branches.get(gitKey(effort.repository, effort.branch)) ?? [])
      : effort.type === 'worktree' && managedContainer
        ? (managedPulls.get(managedContainer) ?? []).filter(
            (pr) => pr.repository.toLowerCase() === effort.repository.toLowerCase(),
          )
        : [];
    if (!effort.branch && candidates.length !== 1) return [effort];
    const exact = gitHeadOid
      ? candidates.filter((pr) => pr.githubHeadOid?.toLowerCase() === gitHeadOid.toLowerCase())
      : [];
    if (gitHeadOid) effort.branchPullRequestIds = exact.map(({ id }) => id);
    const open = candidates.filter((pr) => !pr.closedAt && pr.status !== 'cancelled');
    const exactOpen = exact.filter((pr) => !pr.closedAt && pr.status !== 'cancelled');
    const previousClose = candidates.some(
      (pr) => pr.closedAt && (effort.sourceUpdatedAt ?? effort.updatedAt) <= pr.closedAt,
    );
    const plausible = !effort.branch
      ? exact
      : exactOpen.length
        ? exactOpen
        : open.length && !previousClose
          ? open
          : exact;
    const pr = plausible.length === 1 ? plausible[0] : undefined;
    if (!pr || effort.status === 'blocked') return [effort];
    return [
      {
        ...effort,
        status: pr.status,
        sourceUpdatedAt: effort.sourceUpdatedAt ?? effort.updatedAt,
        updatedAt: pr.updatedAt > effort.updatedAt ? pr.updatedAt : effort.updatedAt,
        closedAt: pr.closedAt,
        links: [
          ...effort.links,
          ...pr.links.map((link) => ({ ...link, label: `PR #${pr.number}` })),
        ],
      },
    ];
  });
  return deduplicate([...github, ...byBranch])
    .filter((row) => !cutoff || !row.closedAt || row.closedAt >= cutoff)
    .map((row) => {
      const threshold = now.getTime() - staleHours(row, config) * 60 * MINUTE;
      return {
        ...row,
        stale: !row.closedAt && Date.parse(row.updatedAt) <= threshold,
        sourceStale:
          !row.closedAt && row.sourceUpdatedAt
            ? Date.parse(row.sourceUpdatedAt) <= threshold
            : undefined,
      };
    })
    .map(protectRefs)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}

function healthForFailures<T>(value: T, failures: number, noun: string, empty: boolean) {
  return {
    value,
    empty,
    failure: failures
      ? `${failures} ${failures === 1 ? noun : `${noun}s`} could not be read.`
      : undefined,
  };
}

const EMPTY_GIT: LocalGit = { efforts: [], roots: [], failures: 0 };

export function createEffortReader(
  run: EffortCommand = command,
  config = readConfig(),
  now = () => new Date(),
) {
  const remoteCatalog = new SourceCache<Awaited<ReturnType<typeof githubCatalog>>>(
    'GitHub discovery',
    15 * MINUTE,
    [],
    MINUTE,
  );
  const rootsCatalog = new SourceCache<Awaited<ReturnType<typeof localCatalog>>>(
    'Local discovery',
    10 * MINUTE,
    [],
  );
  const open = new SourceCache<GithubEffort[]>('GitHub open', MINUTE, [], MINUTE);
  const active = new Map<string, GithubEffort>();
  const recentChanges = new Map<string, GithubEffort>();
  let fullOpenAt = 0;
  let openWatermark = 0;
  const mutations = new Map<string, { item: GithubEffort; observedAt: number }>();
  const recent = new SourceCache<GithubEffort[]>('GitHub recent history', 5 * MINUTE, [], MINUTE);
  const older = new SourceCache<GithubEffort[]>('GitHub full history', 10 * MINUTE, [], MINUTE);
  const refs = new SourceCache<GitBranchEffort[]>('GitHub branches', 5 * MINUTE, [], MINUTE);
  const git = new SourceCache<LocalGit>('Git worktrees and branches', MINUTE, EMPTY_GIT);
  const hatsu = new SourceCache<Effort[]>('Hatsu and Nen', 2 * MINUTE, []);
  const sessions = new SourceCache<Effort[]>(PRIVATE_SESSION_SOURCE, MINUTE, []);

  async function loadRegistry(at: Date, refresh: boolean) {
    const [remote, local] = await Promise.all([
      remoteCatalog.read(at, refresh, async () => ({
        value: await githubCatalog(run),
      })),
      rootsCatalog.read(at, refresh, async () => {
        const value = await localCatalog(config.root, run);
        return {
          value,
          failure: value.length ? undefined : 'No local GitHub checkout discovered.',
        };
      }),
    ]);
    return {
      ...assembleRegistry(config, remote.value, local.value),
      health: [remote.health, local.health],
    };
  }

  async function loadOpen(repositories: RegisteredRepository[], at: Date) {
    const full = at.getTime() - fullOpenAt >= 15 * MINUTE;
    const since = full ? undefined : new Date(openWatermark - 2 * MINUTE).toISOString();
    const { efforts, failures } = await githubEfforts(repositories, run, undefined, false, since);
    if (full && !failures) {
      active.clear();
      fullOpenAt = at.getTime();
    }
    if (!failures) openWatermark = at.getTime();
    const old = new Date(at.getTime() - CLOSED_DAYS * DAY).toISOString();
    for (const effort of efforts) {
      if (effort.closedAt) {
        active.delete(effort.id);
        recentChanges.set(effort.id, effort);
      } else {
        recentChanges.delete(effort.id);
        active.set(effort.id, effort);
      }
    }
    for (const [id, row] of recentChanges) {
      if (row.closedAt && row.closedAt < old) recentChanges.delete(id);
    }
    return healthForFailures(
      [...active.values(), ...recentChanges.values()],
      failures,
      'repository',
      !efforts.length && !!failures,
    );
  }

  function view(
    at: Date,
    { includeOlder = false, privileged = false }: Options,
    refreshing = false,
  ): EffortSnapshot {
    const oldest = new Date(at.getTime() - CLOSED_DAYS * DAY).toISOString();
    const remote = remoteCatalog.peek();
    const local = rootsCatalog.peek();
    const registry = assembleRegistry(config, remote?.value ?? [], local?.value ?? []);
    const opened = open.peek();
    const closed = (includeOlder ? older.peek() : undefined) ?? recent.peek();
    const branches = refs.peek();
    const checkout = git.peek();
    const ledgers = hatsu.peek();
    const privateRows = privileged
      ? sessions.peek()
      : {
          value: [],
          health: {
            source: PRIVATE_SESSION_SOURCE,
            status: 'disabled',
            message: 'Available on privileged connections.',
          } as const,
        };
    for (const [id, change] of mutations) {
      if (at.getTime() - change.observedAt > 15 * MINUTE) mutations.delete(id);
    }
    const health = [
      remote,
      local,
      opened,
      closed,
      branches,
      checkout,
      ledgers,
      privateRows,
    ].flatMap((read) => (read ? [read.health] : []));
    if (config.invalidOverrides)
      health.push({
        source: 'Family and stale overrides',
        status: 'degraded',
        message: 'Invalid override settings.',
      });
    return {
      efforts: combineEfforts(
        [
          ...(closed?.value ?? []),
          ...(opened?.value ?? []),
          ...[...mutations.values()].map(({ item }) => item),
        ],
        [
          ...(checkout?.value.efforts ?? []),
          ...(branches?.value ?? []),
          ...(ledgers?.value ?? []),
          ...(privateRows?.value ?? []),
        ],
        config,
        at,
        includeOlder ? undefined : oldest,
        privileged,
        checkout?.value.branchHeads,
      ),
      families: registry.families,
      health,
      fetchedAt: at.toISOString(),
      includeOlder,
      refreshing: refreshing || undefined,
    };
  }

  async function scan(
    at: Date,
    { includeOlder = false, privileged = false, refresh = false }: Options,
  ) {
    const oldest = new Date(at.getTime() - CLOSED_DAYS * DAY).toISOString();
    const { repositories } = await loadRegistry(at, refresh);
    const local = git.read(at, refresh, async () => {
      const value = await localGit(repositories, run, config.home);
      return healthForFailures(value, value.failures, 'checkout', !value.roots.length);
    });
    const history = includeOlder ? older : recent;
    await Promise.all([
      open.read(at, refresh, () => loadOpen(repositories, at)),
      history.read(at, refresh, async () => {
        const { efforts, failures, failedCollections } = await githubEfforts(
          repositories,
          run,
          includeOlder ? undefined : oldest,
          true,
        );
        const previous =
          history.peek()?.value ?? (includeOlder ? recent.peek()?.value : undefined) ?? [];
        const observed = new Set(efforts.map(({ id }) => id));
        const retained = previous.filter(
          ({ id, repository, type }) =>
            failedCollections.has(githubCollection(repository, type)) && !observed.has(id),
        );
        const result = healthForFailures(
          [...efforts, ...retained],
          failures,
          'repository',
          !efforts.length && !retained.length && !previous.length,
        );
        return retained.length
          ? {
              ...result,
              failure: `${result.failure} Showing previous history for affected records.`,
            }
          : result;
      }),
      refs.read(at, refresh, async () => {
        const { efforts, failures } = await githubBranches(repositories, run);
        return healthForFailures(efforts, failures, 'repository', !efforts.length);
      }),
      local,
      hatsu.read(at, refresh, async () => {
        const { efforts, failures } = await localHatsu(repositories, (await local).value, run);
        return healthForFailures(efforts, failures, 'repository ledger', !efforts.length);
      }),
      privileged
        ? sessions.read(at, refresh, async () => {
            const { efforts, failures } = await privateSessions(
              config.home,
              at,
              repositories,
              (await local).value,
            );
            return healthForFailures(efforts, failures, 'session source or log', !efforts.length);
          })
        : undefined,
    ]);
  }

  const pending = new Map<string, Promise<void>>();
  let localGeneration = 0;

  async function snapshot(options: Options = {}): Promise<EffortSnapshot> {
    const at = now();
    const key = `${localGeneration}:${!!options.includeOlder}:${!!options.privileged}`;
    let running = pending.get(key);
    if (!running) {
      running = scan(at, options).finally(() => pending.delete(key));
      pending.set(key, running);
    }
    if (!options.progressive) {
      await running;
      return view(at, options);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const done = await Promise.race([
        running.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), 1_500);
        }),
      ]);
      return view(at, options, !done);
    } finally {
      clearTimeout(timer);
    }
  }

  async function resolveRepository(slug: string): Promise<RegisteredRepository | null> {
    const registry = await loadRegistry(now(), false);
    const repo = registry.repositories.find(
      (item) => item.slug.toLowerCase() === slug.toLowerCase(),
    );
    if (!repo?.path) return repo ?? null;
    const { path, ...remote } = repo;
    if (!(await validCheckout(path))) return remote;
    const origin = await run('git', ['config', '--get', 'remote.origin.url'], path).then(
      repoSlug,
      () => undefined,
    );
    return origin?.toLowerCase() === repo.slug.toLowerCase() ? repo : remote;
  }

  async function resolveEffort(id: string): Promise<Effort | null> {
    if (!/^(?:issue|pull-request|branch|worktree|session|hatsu):[^\s]{1,500}$/.test(id))
      return null;
    const latest = await snapshot({ privileged: true });
    const matching = latest.efforts.find((row) => row.id === id);
    if (matching) return matching;
    if (id.startsWith('issue:') || id.startsWith('pull-request:')) return refreshEffort(id);
    if (
      id.startsWith('hatsu:') ||
      id.startsWith('session:') ||
      id.startsWith('worktree:') ||
      id.startsWith('branch:')
    ) {
      return (
        view(now(), { privileged: true, includeOlder: true }).efforts.find(
          (row) => row.id === id,
        ) ?? null
      );
    }
    return null;
  }

  async function refreshEffort(id: string): Promise<Effort | null> {
    const match = /^(issue|pull-request):([\w.-]+\/[\w.-]+):([1-9]\d*)$/.exec(id);
    if (!match?.[2]) return null;
    const number = Number(match[3]);
    if (!Number.isSafeInteger(number) || number > 2_147_483_647) return null;
    const repo = await resolveRepository(match[2]);
    if (!repo) return null;
    const item = await githubEffortByNumber(
      repo,
      match[1] === 'issue' ? 'issue' : 'pull-request',
      number,
      run,
    );
    if (!item) return null;
    const at = now();
    mutations.set(item.id, { item, observedAt: at.getTime() });
    return (
      combineEfforts([item], [], config, at, undefined, true, git.peek()?.value.branchHeads)[0] ??
      null
    );
  }

  function invalidateLocalEfforts(): void {
    localGeneration += 1;
    git.invalidate();
    hatsu.invalidate();
    sessions.invalidate();
  }

  const coreCheckouts = () => git.peek()?.value.coreCheckouts;
  return {
    snapshot,
    coreCheckouts,
    resolveRepository,
    resolveEffort,
    refreshEffort,
    invalidateLocalEfforts,
  };
}

const key = Symbol.for('watchman.effort-reader');
const scope = globalThis as typeof globalThis & { [key]?: ReturnType<typeof createEffortReader> };
const reader = (scope[key] ??= createEffortReader());
export const getEffortSnapshot = reader.snapshot;
export const getEffortCoreCheckouts = reader.coreCheckouts;
export const resolveEffortRepository = reader.resolveRepository;
export const resolveEffort = reader.resolveEffort;
export const refreshEffort = reader.refreshEffort;
export const invalidateLocalEfforts = reader.invalidateLocalEfforts;
