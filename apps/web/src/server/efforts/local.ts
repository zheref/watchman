import 'server-only';

import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import type { Effort } from '@/lib/efforts';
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
import type { RegisteredRepository } from './registry';

export interface Worktree {
  path: string;
  head: string;
  branch?: string;
  locked: boolean;
}
type LocalRepository = RegisteredRepository & { path: string };
type LocalReader = { efforts: Effort[]; failures: number };
export interface LocalGit extends LocalReader {
  roots: LocalRepository[];
  branchHeads?: Map<string, string>;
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

export async function localGit(
  repos: RegisteredRepository[],
  run: EffortCommand,
): Promise<LocalGit> {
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
      const repoFields = {
        family: repo.family,
        repository: repo.slug,
        stale: false,
      };
      const efforts: Effort[] = branches
        .filter(({ ref }) => ref !== trunk)
        .map(({ ref, updatedAt, note, published }) => ({
          ...repoFields,
          id: `branch:${repo.slug.toLowerCase()}:${ref}`,
          title: redactedText(ref, 180) ?? 'Local branch',
          type: 'branch',
          branch: ref,
          status: 'ongoing',
          updatedAt,
          note,
          noteAt: note ? updatedAt : undefined,
          links: published ? [{ label: 'GitHub branch', url: branchUrl(repo, ref) }] : [],
        }));
      const roots = worktrees.map(({ path }) => ({ ...repo, path }));
      // Duplicate names are legal for detached checkouts and forced linked branches.
      for (const tree of worktrees) {
        if (tree.branch === trunk && tree === worktrees[0]) continue;
        const branch = branches.find(({ ref }) => ref === tree.branch);
        const updated =
          branch?.updatedAt ??
          timestamp(
            await run('git', ['show', '-s', '--format=%cI', tree.head], repo.path).then(
              (value) => value.trim(),
              () => '',
            ),
          );
        if (!updated) continue;
        const key = createHash('sha256').update(tree.path).digest('hex').slice(0, 32);
        efforts.push({
          ...repoFields,
          id: `worktree:${repo.slug.toLowerCase()}:${key}`,
          title: redactedText(tree.branch, 180) ?? `Detached checkout · ${tree.head.slice(0, 8)}`,
          type: 'worktree',
          branch: tree.branch,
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
      return { efforts, roots: roots.length ? roots : [repo], failures: 0, branchHeads };
    } catch {
      return { efforts: [], roots: [repo], failures: 1 };
    }
  });
  return {
    efforts: results.flatMap((result) => result.efforts),
    roots: results.flatMap((result) => result.roots),
    branchHeads: new Map(results.flatMap((result) => [...(result.branchHeads ?? [])])),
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

export function phaseEffort(
  repo: RegisteredRepository,
  row: PhaseRead,
  ledger: Record<string, unknown>,
): Effort | null {
  const latest = row.newest;
  const updatedAt = timestamp(latest?.endedAt ?? row.modifiedAt ?? latest?.startedAt);
  const createdAt = timestamp(latest?.startedAt);
  if (row.state !== 'ok' || !row.effort || !latest || !updatedAt) return null;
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
    branch: row.effort.includes('/') ? row.effort : undefined,
    links: [],
    model: redactedText(entry?.model, 60),
    effort: redactedText(entry?.dial, 60),
    surface: redactedText(entry?.surface, 60),
  };
}

export function manifestEffort(
  repo: RegisteredRepository,
  record: Record<string, unknown>,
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
    const at = timestamp(entry.at ?? entry.appendedAt);
    return at ? [at] : [];
  });
  const updatedAt = [startedAt, ...events].sort().at(-1) ?? startedAt;
  const unresolved = parked.filter(
    (entry) =>
      typeof entry.issue === 'string' &&
      !claims.some((claim) => claim.issue === entry.issue && String(claim.at) > String(entry.at)),
  );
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
      const phases = await inBatches(data.efforts, 12, async (row) => {
        const note =
          row.path && row.state === 'ok'
            ? await safeRecord(row.path, roots).catch(() => {
                failures = 1;
                return {};
              })
            : {};
        return phaseEffort(repo, row, note);
      });
      const runs = await directory(runRoot).catch(() => {
        failures = 1;
        return [];
      });
      const manifests = await inBatches(
        runs.filter((entry) => entry.isFile() && entry.name.endsWith('.json')),
        12,
        async (entry) => {
          const path = join(runRoot, entry.name);
          const record = await safeRecord(path, [runRoot]).catch(() => {
            failures = 1;
            return {};
          });
          return manifestEffort(repo, record);
        },
      );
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
