import 'server-only';

import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { Effort, EffortAssignment } from '@/lib/efforts';
import type { GitBranchEffort } from './github';
import { checkoutGeneration } from './checkout-generation';
import {
  below,
  boundedText,
  directory,
  inBatches,
  object,
  redactedText,
  timestamp,
  type EffortCommand,
} from './runtime';
import { repoSlug, type RegisteredRepository } from './registry';

export interface Worktree {
  path: string;
  head: string;
  branch?: string;
  locked: boolean;
}
type LocalRepository = RegisteredRepository & { path: string };
type LocalReader = { efforts: Effort[]; failures: number };
export interface LocalGit extends LocalReader {
  efforts: GitBranchEffort[];
  roots: (LocalRepository & { branch?: string })[];
  branchHeads?: Map<string, string>;
  coreCheckouts?: Record<string, string>;
}

export function parseWorktrees(raw: string): Worktree[] {
  return raw.split('\0\0').flatMap((row) => {
    const entries = row.split('\0');
    const path = entries[0]?.startsWith('worktree ') ? entries[0].slice(9) : '';
    const head = entries.find((entry) => entry.startsWith('HEAD '))?.slice(5);
    if (
      !isAbsolute(path) ||
      !head ||
      entries.some((entry) => /^(?:bare|prunable)(?: |$)/.test(entry))
    )
      return [];
    return [
      {
        path,
        head,
        branch: entries.find((entry) => entry.startsWith('branch refs/heads/'))?.slice(18),
        locked: entries.some((entry) => /^locked(?: |$)/.test(entry)),
      },
    ];
  });
}

export async function inspectCoreCheckout(
  worktrees: string,
  slug: string,
  git: (args: string[], cwd: string) => Promise<string>,
): Promise<{ path: string; generation: string } | undefined> {
  // Git prints the primary first, even when invoked from a linked checkout.
  const [primary] = parseWorktrees(worktrees.split('\0\0', 1)[0] ?? '');
  if (!primary || /[\u0000-\u001f\u007f]/u.test(primary.path)) return undefined;
  const { path } = primary;
  try {
    const generation = await checkoutGeneration(primary, true);
    if (!generation) return undefined;
    const [origin, roots] = await Promise.all([
      git(['config', '--local', '--get', 'remote.origin.url'], path),
      git(['rev-parse', '--show-toplevel', '--absolute-git-dir'], path),
    ]);
    const [workingRoot, gitDir] = roots.trimEnd().split('\n');
    if (
      repoSlug(origin)?.toLowerCase() !== slug.toLowerCase() ||
      workingRoot !== path ||
      gitDir !== join(path, '.git') ||
      (await checkoutGeneration(primary, true)) !== generation
    ) {
      return undefined;
    }
    return { path, generation };
  } catch {
    return undefined;
  }
}

interface Branch {
  ref: string;
  updatedAt: string;
  note?: string;
  published: boolean;
  oid?: string;
}

export function parseBranches(raw: string): Branch[] {
  return raw
    .trimEnd()
    .split('\n')
    .flatMap((row) => {
      const [ref, date, upstream, subject, oid] = row.split('\0');
      const updatedAt = timestamp(date);
      if (!ref || !updatedAt) return [];
      return [
        {
          ref,
          updatedAt,
          note: redactedText(subject),
          published: upstream === `origin/${ref}`,
          oid,
        },
      ];
    });
}

function branchUrl(repo: RegisteredRepository, branch: string) {
  return `https://github.com/${repo.slug}/tree/${branch.split('/').map(encodeURIComponent).join('/')}`;
}

async function detachedManagedContainer(
  tree: Worktree,
  repo: RegisteredRepository,
  managedRoot: string | undefined,
): Promise<string | undefined> {
  if (
    !managedRoot ||
    tree.branch ||
    basename(tree.path).toLowerCase() !== basename(repo.slug).toLowerCase()
  )
    return undefined;
  const parent = dirname(tree.path);
  const name = basename(parent);
  if (dirname(parent) !== managedRoot || !/^almighty-[a-f0-9]{16}$/.test(name)) return undefined;
  try {
    return (await realpath(tree.path)) === tree.path &&
      (await lstat(join(tree.path, '.git'))).isFile()
      ? name
      : undefined;
  } catch {
    return undefined;
  }
}

export async function localGit(
  repos: RegisteredRepository[],
  run: EffortCommand,
  home?: string,
): Promise<LocalGit> {
  const managedRoot = await (home
    ? realpath(home).then(
        (path) => join(path, '.codex', 'worktrees'),
        () => undefined,
      )
    : undefined);
  const available = repos.filter((repo): repo is LocalRepository => !!repo.path);
  const results = await inBatches(available, 6, async (repo): Promise<LocalGit> => {
    try {
      const [branchLines, worktreeLines, originHead] = await Promise.all([
        run(
          'git',
          [
            'for-each-ref',
            '--format=%(refname:lstrip=2)%00%(committerdate:iso-strict)%00%(upstream:short)%00%(subject)%00%(objectname)',
            'refs/heads',
          ],
          repo.path,
        ),
        run('git', ['worktree', 'list', '--porcelain', '-z'], repo.path),
        run(
          'git',
          ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
          repo.path,
        ).catch(() => ''),
      ]);
      const trunk = repo.defaultBranch ?? (originHead.trim().slice(7) || 'main');
      const branches = parseBranches(branchLines);
      const worktrees = parseWorktrees(worktreeLines);
      const coreCheckout = inspectCoreCheckout(worktreeLines, repo.slug, (args, path) =>
        run('git', args, path),
      );
      const repoFields = {
        family: repo.family,
        repository: repo.slug,
        stale: false,
      };
      const efforts: GitBranchEffort[] = branches
        .filter(({ ref }) => ref !== trunk)
        .map(({ ref, updatedAt, note, published, oid }) => ({
          ...repoFields,
          id: `branch:${repo.slug.toLowerCase()}:${ref}`,
          title: redactedText(ref, 180) ?? 'Local branch',
          type: 'branch',
          branch: ref,
          gitHeadOid: oid,
          status: 'ongoing',
          updatedAt,
          note,
          noteAt: note ? updatedAt : undefined,
          links: published ? [{ label: 'GitHub branch', url: branchUrl(repo, ref) }] : [],
        }));
      const roots = worktrees.map(({ path, branch }) => ({
        ...repo,
        path,
        branch,
        defaultBranch: trunk,
      }));
      // Duplicate names are legal for detached checkouts and forced linked branches.
      for (const tree of worktrees) {
        if (tree.branch === trunk && tree === worktrees[0]) continue;
        const branch = branches.find(({ ref }) => ref === tree.branch);
        const [updated, generation, managedContainer] = await Promise.all([
          branch?.updatedAt ??
            run('git', ['show', '-s', '--format=%cI', tree.head], repo.path).then(
              (value) => timestamp(value.trim()),
              () => undefined,
            ),
          checkoutGeneration(tree),
          tree === worktrees[0] ? undefined : detachedManagedContainer(tree, repo, managedRoot),
        ]);
        if (!updated) continue;
        const key = createHash('sha256').update(tree.path).digest('hex').slice(0, 32);
        efforts.push({
          ...repoFields,
          id: `worktree:${repo.slug.toLowerCase()}:${key}`,
          title: redactedText(tree.branch, 180) ?? `Detached checkout · ${tree.head.slice(0, 8)}`,
          type: 'worktree',
          branch: tree.branch,
          defaultBranch: tree.branch === trunk || undefined,
          gitHeadOid: tree.head,
          managedContainer,
          checkoutGeneration: generation,
          status: 'ongoing',
          updatedAt: updated,
          note: branch?.note,
          noteAt: branch?.note ? updated : undefined,
          links: branch?.published
            ? [{ label: 'GitHub branch', url: branchUrl(repo, branch.ref) }]
            : [],
          path: tree.path,
          locked: tree.locked,
        });
      }
      const branchHeads = new Map(
        branches.flatMap(({ ref, oid }) =>
          oid ? [[`${repo.slug.toLowerCase()}:${ref}`, oid] as const] : [],
        ),
      );
      const core = await coreCheckout;
      return {
        efforts,
        roots: roots.length ? roots : [repo],
        failures: 0,
        branchHeads,
        coreCheckouts: core ? { [repo.slug.toLowerCase()]: core.generation } : undefined,
      };
    } catch {
      return { efforts: [], roots: [repo], failures: 1 };
    }
  });
  return {
    efforts: results.flatMap((result) => result.efforts),
    roots: results.flatMap((result) => result.roots),
    branchHeads: new Map(results.flatMap((result) => [...(result.branchHeads ?? [])])),
    coreCheckouts: Object.assign({}, ...results.map((result) => result.coreCheckouts)),
    failures: results.reduce((sum, result) => sum + result.failures, 0),
  };
}

interface PhaseRead {
  effort?: string;
  path?: string;
  state?: string;
  modifiedAt?: string;
  newest?: {
    phase: string;
    startedAt: string;
    endedAt?: string;
    exitCode?: number;
  };
}

function issueId(value: unknown, codes: Readonly<Record<string, unknown>>): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^([\w.-]+(?:\/[\w.-]+)?)#([1-9]\d*)$/.exec(value);
  if (!match?.[1] || !Number.isSafeInteger(Number(match[2]))) return undefined;
  const repo = match[1].includes('/') ? match[1] : codes[match[1].toUpperCase()];
  return typeof repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repo)
    ? `issue:${repo.toLowerCase()}:${match[2]}`
    : undefined;
}

export function phaseEffort(
  repo: RegisteredRepository,
  row: PhaseRead,
  ledger: Record<string, unknown>,
  codes: Readonly<Record<string, unknown>> = {},
  assignments?: EffortAssignment[],
): Effort | null {
  const latest = row.newest;
  const updatedAt = timestamp(latest?.endedAt ?? row.modifiedAt ?? latest?.startedAt);
  const createdAt = timestamp(latest?.startedAt);
  if (row.state !== 'ok' || !row.effort || !latest || !updatedAt) return null;
  const assignedIssue = issueId(row.effort, codes);
  const branch = !assignedIssue && row.effort.includes('/') ? row.effort : undefined;
  const phase = redactedText(latest.phase, 60) ?? 'Recorded phase';
  const entry = Array.isArray(ledger.phases) ? object(ledger.phases.at(-1)) : {};
  const status = latest.exitCode
    ? 'blocked'
    : /^(?:en|hanten|mukai|review|sharingan)$/.test(phase)
      ? 'in-review'
      : latest.endedAt
        ? 'finished'
        : 'ongoing';
  return {
    id: `hatsu:${repo.slug.toLowerCase()}:${row.effort}`,
    title: redactedText(row.effort, 180) ?? 'Hatsu effort',
    family: repo.family,
    repository: repo.slug,
    type: 'hatsu',
    status,
    stale: false,
    createdAt,
    updatedAt,
    closedAt: status === 'finished' ? updatedAt : undefined,
    note: redactedText(entry?.note) ?? `${phase} · ${latest.endedAt ? 'ended' : 'started'}`,
    noteAt: updatedAt,
    branch,
    defaultBranch: !!branch && branch === repo.defaultBranch ? true : undefined,
    assignments:
      assignedIssue || assignments?.length
        ? [
            ...(assignedIssue ? [{ issueId: assignedIssue, at: updatedAt }] : []),
            ...(assignments ?? []),
          ]
        : undefined,
    links: [],
    model: redactedText(entry?.model, 60),
    effort: redactedText(entry?.dial, 60),
    surface: redactedText(entry?.surface, 60),
  };
}

function manifestAssignment(
  repo: RegisteredRepository,
  entry: Record<string, unknown>,
  codes: Readonly<Record<string, unknown>>,
): EffortAssignment | null {
  const at = timestamp(entry.recordedAt ?? entry.at ?? entry.appendedAt);
  if (!at) return null;
  const issue = issueId(entry.issue, codes);
  const number = typeof entry.pr === 'number' ? entry.pr : 0;
  const pullRequestId =
    Number.isSafeInteger(number) && number > 0
      ? `pull-request:${repo.slug.toLowerCase()}:${number}`
      : undefined;
  const branch =
    typeof entry.branch === 'string' &&
    !!entry.branch &&
    entry.branch !== repo.defaultBranch &&
    redactedText(entry.branch, 1_024) === entry.branch
      ? entry.branch
      : undefined;
  return issue || pullRequestId ? { at, issueId: issue, pullRequestId, branch } : null;
}

export function manifestEffort(
  repo: RegisteredRepository,
  record: Record<string, unknown>,
  codes: Readonly<Record<string, unknown>> = {},
): Effort | null {
  if (
    record.contract !== 'nen.run/v1' ||
    typeof record.id !== 'string' ||
    typeof record.repo !== 'string' ||
    record.repo.toLowerCase() !== repo.slug.toLowerCase()
  )
    return null;
  const startedAt = timestamp(record.startedAt);
  if (!startedAt) return null;
  const parked = Array.isArray(record.parked) ? record.parked.map(object) : [];
  const claims = Array.isArray(record.claims) ? record.claims.map(object) : [];
  const prs = Array.isArray(record.prs) ? record.prs.map(object) : [];
  const events = [...parked, ...claims, ...prs].flatMap((entry) => {
    const at = timestamp(entry.recordedAt ?? entry.at ?? entry.appendedAt);
    return at ? [at] : [];
  });
  const updatedAt = [startedAt, ...events].sort().at(-1) ?? startedAt;
  const unresolved = parked.filter(
    (entry) =>
      typeof entry.issue === 'string' &&
      !claims.some((claim) => claim.issue === entry.issue && String(claim.at) > String(entry.at)),
  );
  const assignments = [...claims, ...prs, ...unresolved]
    .map((entry) => manifestAssignment(repo, entry, codes))
    .filter((assignment) => assignment !== null);
  return {
    id: `hatsu:${repo.slug.toLowerCase()}:run:${record.id}`,
    title: redactedText(record.id, 180) ?? 'Hatsu run',
    family: repo.family,
    repository: repo.slug,
    type: 'hatsu',
    status: unresolved.length ? 'blocked' : claims.length || prs.length ? 'ongoing' : 'pending',
    stale: false,
    createdAt: startedAt,
    updatedAt,
    assignments: assignments.length ? assignments : undefined,
    note: unresolved.length
      ? `${unresolved.length} parked ${unresolved.length === 1 ? 'issue' : 'issues'}`
      : `${claims.length} claimed · ${prs.length} pull requests recorded`,
    noteAt: updatedAt,
    links: [],
  };
}

async function safeRecord(path: string, allowed: string[]) {
  const canonical = await realpath(path);
  if (!allowed.some((root) => below(root, canonical))) return {};
  return object(JSON.parse(await boundedText(canonical, 512 * 1024)));
}

export async function localHatsu(
  repos: RegisteredRepository[],
  worktrees: LocalGit,
  run: EffortCommand,
): Promise<LocalReader> {
  const available = repos.filter((repo): repo is LocalRepository => !!repo.path);
  const results = await inBatches(available, 5, async (repo): Promise<LocalReader> => {
    try {
      const [body, common] = await Promise.all([
        run('nen', ['phase', 'list', '--repo', repo.path, '--json'], repo.path),
        run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], repo.path),
      ]);
      const gitDir = await realpath(common.trim());
      const runRoot = join(gitDir, '.nen', 'runs');
      const roots = [
        gitDir,
        ...worktrees.roots.filter((tree) => tree.slug === repo.slug).map((tree) => tree.path),
      ];
      const data = JSON.parse(body) as { efforts?: PhaseRead[] };
      if (!Array.isArray(data.efforts)) return { efforts: [], failures: 1 };
      let failures = Number(data.efforts.some((row) => row.state !== 'ok'));
      const localRepo = worktrees.roots.find((tree) => tree.slug === repo.slug) ?? repo;
      const registry = await safeRecord(join(repo.path, 'nen', 'repos.json'), [repo.path]).catch(
        () => ({}),
      );
      const codes = object(object(registry).product_codes);
      const runs = await directory(runRoot).catch(() => {
        failures = 1;
        return [];
      });
      const assignmentsByEffort = new Map<string, EffortAssignment[]>();
      const manifests = await inBatches(
        runs.filter((entry) => entry.isFile() && entry.name.endsWith('.json')),
        12,
        async (entry) => {
          const path = join(runRoot, entry.name);
          const record = await safeRecord(path, [runRoot]).catch((): Record<string, unknown> => {
            failures = 1;
            return {};
          });
          const manifest = manifestEffort(localRepo, record, codes);
          if (manifest && Array.isArray(record.prs)) {
            for (const pr of record.prs.map(object)) {
              if (typeof pr.effort !== 'string') continue;
              const assignment = manifestAssignment(localRepo, pr, codes);
              if (!assignment?.pullRequestId) continue;
              const list = assignmentsByEffort.get(pr.effort) ?? [];
              list.push(assignment);
              assignmentsByEffort.set(pr.effort, list);
            }
          }
          return manifest;
        },
      );
      const phases = await inBatches(data.efforts, 12, async (row) => {
        const note =
          row.path && row.state === 'ok'
            ? await safeRecord(row.path, roots).catch(() => {
                failures = 1;
                return {};
              })
            : {};
        return phaseEffort(localRepo, row, note, codes, assignmentsByEffort.get(row.effort ?? ''));
      });
      return {
        efforts: [...phases, ...manifests].filter((effort): effort is Effort => !!effort),
        failures,
      };
    } catch {
      return { efforts: [], failures: 1 };
    }
  });
  return {
    efforts: results.flatMap((result) => result.efforts),
    failures: results.reduce((sum, result) => sum + result.failures, 0),
  };
}

export async function validCheckout(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory() && basename(path) !== '.git';
  } catch {
    return false;
  }
}
