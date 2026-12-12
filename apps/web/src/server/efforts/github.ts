import 'server-only';

import type { Effort, EffortStatus } from '@/lib/efforts';
import { inBatches, redactedText, timestamp, type EffortCommand } from './runtime';
import type { RegisteredRepository } from './registry';

type Kind = 'issue' | 'pull-request';
interface Task {
  repo: RegisteredRepository;
  kind: Kind;
  closed: boolean;
  cursor?: string;
  incremental?: boolean;
}

interface Message {
  bodyText?: string;
  createdAt?: string;
  submittedAt?: string;
}

interface IssueReference {
  number: number;
  repository?: { nameWithOwner: string };
}

interface GithubNode {
  number: number;
  title: string;
  state: string;
  stateReason?: string;
  updatedAt: string;
  createdAt: string;
  closedAt?: string;
  mergedAt?: string;
  isDraft?: boolean;
  reviewDecision?: string;
  mergeStateStatus?: string;
  headRefName?: string;
  headRefOid?: string;
  headRepository?: { nameWithOwner: string };
  repository?: { nameWithOwner: string };
  labels?: { nodes: { name: string }[] };
  assignees?: { totalCount: number };
  comments?: { nodes: Message[] };
  reviews?: { nodes: Message[] };
  closingIssuesReferences?: {
    nodes: (IssueReference | null)[];
    pageInfo?: Page<IssueReference>['pageInfo'];
  } | null;
}

interface Page<T> {
  nodes: (T | null)[];
  pageInfo: { endCursor: string | null; hasNextPage: boolean };
}
interface QueryResult<T> {
  data?: Record<
    string,
    { page?: Page<T>; pull?: { page?: Page<T> }; defaultBranchRef?: { name: string } } | null
  >;
  errors?: { type?: string; message?: string; path?: (string | number)[] }[];
  terminal?: boolean;
}

export interface GithubEffort extends Effort {
  githubHeadOid?: string;
}

export interface GitBranchEffort extends Effort {
  /** Raw commit identity stays on the server. */
  gitHeadOid?: string;
  managedContainer?: string;
}

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;

function repositorySlug(value: string | undefined): string | undefined {
  return value && REPOSITORY.test(value) ? value : undefined;
}

function closingIssueIds(nodes: readonly (IssueReference | null)[]): string[] {
  return nodes.flatMap((issue) => {
    const repository = repositorySlug(issue?.repository?.nameWithOwner);
    return issue && repository && Number.isSafeInteger(issue.number) && issue.number > 0
      ? [`issue:${repository.toLowerCase()}:${issue.number}`]
      : [];
  });
}

export function githubStatus(kind: Kind, row: GithubNode): EffortStatus {
  const labels = (row.labels?.nodes ?? []).map(({ name }) => name.toLowerCase());
  const cancelled = labels.some((label) => /^(?:stage\/)?cancelled$|^wontfix$/.test(label));
  const blocked = labels.some((label) => /^(?:stage\/)?(?:blocked|on hold)$/.test(label));
  if (kind === 'pull-request') {
    if (row.state === 'MERGED') return 'delivered';
    if (row.state === 'CLOSED' || cancelled) return 'cancelled';
    if (blocked) return 'blocked';
    if (row.isDraft) return 'ongoing';
    const complete = labels.some((label) =>
      /^(?:stage\/)?(?:finished|completed|ready[ -]to[ -]merge)$/.test(label),
    );
    return complete || row.mergeStateStatus === 'CLEAN' ? 'finished' : 'in-review';
  }
  if (row.state === 'CLOSED') {
    return cancelled || row.stateReason === 'NOT_PLANNED' || row.stateReason === 'DUPLICATE'
      ? 'cancelled'
      : 'delivered';
  }
  if (cancelled) return 'cancelled';
  if (blocked) return 'blocked';
  if (labels.some((label) => /^(?:stage\/)?(?:review|in[- ]review)$/.test(label)))
    return 'in-review';
  const active = labels.some((label) =>
    /^(?:stage\/)?(?:in[- ]progress|ongoing|building|working|claimed)$/.test(label),
  );
  return active || (row.assignees?.totalCount ?? 0) > 0 ? 'ongoing' : 'pending';
}

function lastNote(row: GithubNode) {
  const messages = [...(row.comments?.nodes ?? []), ...(row.reviews?.nodes ?? [])];
  return messages
    .map((message) => ({
      note: redactedText(message.bodyText),
      noteAt: timestamp(message.submittedAt ?? message.createdAt),
    }))
    .filter(({ note, noteAt }) => note && noteAt)
    .sort((a, b) => (b.noteAt ?? '').localeCompare(a.noteAt ?? ''))[0];
}

export function toGithubEffort(
  task: Pick<Task, 'repo' | 'kind'>,
  row: GithubNode,
): GithubEffort | null {
  const { repo, kind } = task;
  const updatedAt = timestamp(row.updatedAt);
  if (!updatedAt || !Number.isSafeInteger(row.number) || row.number < 1) return null;
  const route = kind === 'issue' ? 'issues' : 'pull';
  const headRepository = repositorySlug(row.headRepository?.nameWithOwner);
  return {
    id: `${kind}:${repo.slug.toLowerCase()}:${row.number}`,
    title: redactedText(row.title, 180) ?? `#${row.number}`,
    family: repo.family,
    repository: repo.slug,
    type: kind,
    status: githubStatus(kind, row),
    stale: false,
    updatedAt,
    createdAt: timestamp(row.createdAt),
    closedAt: timestamp(row.mergedAt ?? row.closedAt),
    ...lastNote(row),
    links: [
      {
        label: 'GitHub',
        url: `https://github.com/${repo.slug}/${route}/${row.number}`,
      },
    ],
    number: row.number,
    branch: row.headRefName,
    headRepository,
    githubHeadOid: row.headRefOid,
    defaultBranch:
      headRepository?.toLowerCase() === repo.slug.toLowerCase() &&
      !!repo.defaultBranch &&
      row.headRefName === repo.defaultBranch
        ? true
        : undefined,
    closingIssues: row.closingIssuesReferences
      ? closingIssueIds(row.closingIssuesReferences.nodes)
      : undefined,
  };
}

const FIELDS = `
  number title state updatedAt createdAt closedAt
  labels(first:25) { nodes { name } }
  comments(last:1) { nodes { bodyText createdAt } }
`;
const PR_FIELDS = `
  mergedAt isDraft headRefName headRefOid headRepository { nameWithOwner }
  reviews(last:1) { nodes { bodyText submittedAt } }
  closingIssuesReferences(first:20) {
    nodes { number repository { nameWithOwner } }
    pageInfo { endCursor hasNextPage }
  }
`;

function queryFor(tasks: Task[]): string {
  const fields = tasks.map((task, index) => {
    const [owner, name] = task.repo.slug.split('/');
    const issue = task.kind === 'issue';
    const collection = issue ? 'issues' : 'pullRequests';
    const states = task.incremental
      ? issue
        ? 'OPEN,CLOSED'
        : 'OPEN,CLOSED,MERGED'
      : task.closed
        ? issue
          ? 'CLOSED'
          : 'CLOSED,MERGED'
        : 'OPEN';
    const count = task.incremental && !task.cursor ? 5 : 35;
    const after = task.cursor ? `,after:${JSON.stringify(task.cursor)}` : '';
    const details = issue
      ? 'stateReason assignees(first:1) { totalCount }'
      : task.closed
        ? PR_FIELDS
        : `${PR_FIELDS} mergeStateStatus`;
    return `r${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}) {
      page:${collection}(first:${count},states:[${states}],orderBy:{field:UPDATED_AT,direction:DESC}${after}) {
        nodes { ${FIELDS} ${details} }
        pageInfo { endCursor hasNextPage }
      }
    }`;
  });
  return `query { ${fields.join('\n')} }`;
}

async function loadPages<T>(query: string, run: EffortCommand): Promise<QueryResult<T>> {
  try {
    return JSON.parse(
      await run('gh', ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`]),
    ) as QueryResult<T>;
  } catch (error) {
    // gh exits 1 for GraphQL field errors but keeps valid sibling aliases in stdout.
    try {
      return JSON.parse((error as { stdout?: string }).stdout ?? '') as QueryResult<T>;
    } catch {
      const { code, stderr } = error as { code?: string; stderr?: string };
      return {
        terminal:
          code === 'ENOENT' ||
          /HTTP (?:401|403|404|429)\b|gh auth login|rate limit/i.test(stderr ?? ''),
      };
    }
  }
}

interface ClosingPageTask {
  effort: GithubEffort;
  cursor: string;
  seen: Set<string>;
  failed: () => void;
}

function checkClosingPage(
  row: GithubNode,
  effort: GithubEffort,
  failed: () => void,
): ClosingPageTask[] {
  const page = row.closingIssuesReferences;
  if (page === null) failed();
  if (!page) return [];
  if (page.nodes.length !== effort.closingIssues?.length) failed();
  if (!page.pageInfo?.hasNextPage) return [];
  const cursor = page.pageInfo.endCursor;
  if (cursor) return [{ effort, cursor, seen: new Set([cursor]), failed }];
  failed();
  return [];
}

async function loadClosingPages(tasks: ClosingPageTask[], run: EffortCommand): Promise<void> {
  while (tasks.length) {
    const batches: ClosingPageTask[][] = [];
    for (let i = 0; i < tasks.length; i += 8) batches.push(tasks.slice(i, i + 8));
    const pages = await inBatches(batches, 3, (group) => {
      const fields = group.map(({ effort, cursor }, index) => {
        const [owner, name] = effort.repository.split('/');
        return `r${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}) {
          pull:pullRequest(number:${effort.number}) {
            page:closingIssuesReferences(first:100,after:${JSON.stringify(cursor)}) {
              nodes { number repository { nameWithOwner } }
              pageInfo { endCursor hasNextPage }
            }
          }
        }`;
      });
      return loadPages<IssueReference>(`query { ${fields.join('\n')} }`, run);
    });
    tasks = batches.flatMap((group, batchIndex) =>
      group.flatMap((task, index) => {
        const page = pages[batchIndex]?.data?.[`r${index}`]?.pull?.page;
        if (!page?.nodes || !page.pageInfo) {
          task.failed();
          return [];
        }
        const ids = closingIssueIds(page.nodes);
        task.effort.closingIssues = [...new Set([...(task.effort.closingIssues ?? []), ...ids])];
        if (ids.length !== page.nodes.length) task.failed();
        const { hasNextPage, endCursor } = page.pageInfo;
        if (!hasNextPage) return [];
        if (!endCursor || task.seen.has(endCursor)) {
          task.failed();
          return [];
        }
        task.seen.add(endCursor);
        return [{ ...task, cursor: endCursor }];
      }),
    );
  }
}

function mayRetry<T>(response: QueryResult<T> | undefined, alias: string): boolean {
  if (response?.terminal) return false;
  const errors = (response?.errors ?? []).filter((error) => !error.path || error.path[0] === alias);
  return !errors.some(
    ({ type, message }) =>
      /^(?:NOT_FOUND|FORBIDDEN|UNAUTHORIZED|RATE_LIMITED)$/.test(type ?? '') ||
      /rate limit|doesn't exist on type|resource not accessible/i.test(message ?? ''),
  );
}

export function githubCollection(repository: string, kind: string): string {
  return `${repository.toLowerCase()}:${kind}`;
}

export async function githubEfforts(
  repositories: RegisteredRepository[],
  run: EffortCommand,
  oldestClosed: string | undefined,
  closed: boolean,
  updatedSince?: string,
): Promise<{ efforts: GithubEffort[]; failures: number; failedCollections: Set<string> }> {
  let tasks = repositories.flatMap((repo): Task[] => [
    { repo, kind: 'issue', closed, incremental: !!updatedSince },
    { repo, kind: 'pull-request', closed, incremental: !!updatedSince },
  ]);
  const efforts: GithubEffort[] = [];
  const closingPages: ClosingPageTask[] = [];
  const failures = new Set<string>();
  const failedCollections = new Set<string>();
  const visited = new Map<string, Set<string>>();
  let retryBudget = 6;

  const failed = (task: Task) => {
    failures.add(task.repo.slug);
    failedCollections.add(githubCollection(task.repo.slug, task.kind));
  };

  while (tasks.length) {
    const pending: Task[][] = [];
    for (let i = 0; i < tasks.length; i += 8) pending.push(tasks.slice(i, i + 8));
    const batch = await inBatches(pending, 3, (group) =>
      loadPages<GithubNode>(queryFor(group), run),
    );
    const pages = new Map<Task, Page<GithubNode>>();
    const incomplete = new Set<Task>();
    const retry: Task[] = [];
    for (const [groupIndex, group] of pending.entries()) {
      const response = batch[groupIndex];
      for (const [index, task] of group.entries()) {
        const alias = `r${index}`;
        const page = response?.data?.[alias]?.page;
        if (page?.nodes && page.pageInfo) {
          pages.set(task, page);
          if (page.nodes.every((row) => row !== null)) continue;
          incomplete.add(task);
        }
        if (closed && mayRetry(response, alias)) retry.push(task);
      }
    }
    const retryGroups: Task[][] = [];
    // Smaller batches give temporarily expensive aliases a second chance. The request
    // budget spans the entire history scan, including all later pagination waves.
    for (let i = 0; i < retry.length && retryBudget > 0; i += 3, retryBudget -= 1) {
      retryGroups.push(retry.slice(i, i + 3));
    }
    const retried = await inBatches(retryGroups, 3, (group) =>
      loadPages<GithubNode>(queryFor(group), run),
    );
    for (const [groupIndex, group] of retryGroups.entries()) {
      for (const [index, task] of group.entries()) {
        const page = retried[groupIndex]?.data?.[`r${index}`]?.page;
        if (!page?.nodes || !page.pageInfo) continue;
        const complete = page.nodes.every((row) => row !== null);
        if (complete || !pages.has(task)) pages.set(task, page);
        if (complete) incomplete.delete(task);
        else incomplete.add(task);
      }
    }
    const next: Task[] = [];
    for (const task of tasks) {
      const page = pages.get(task);
      if (!page) {
        failed(task);
        continue;
      }
      if (incomplete.has(task)) failed(task);
      for (const row of page.nodes) {
        if (!row) continue;
        const effort = toGithubEffort(task, row);
        if (!effort || (updatedSince && effort.updatedAt < updatedSince)) continue;
        if (!oldestClosed || (effort.closedAt && effort.closedAt >= oldestClosed)) {
          efforts.push(effort);
          if (task.kind === 'pull-request')
            closingPages.push(...checkClosingPage(row, effort, () => failed(task)));
        }
      }
      const { hasNextPage, endCursor } = page.pageInfo;
      if (!hasNextPage) continue;
      // Connections sort by updatedAt. A close can only be as recent as the latest update.
      const last = timestamp(page.nodes.at(-1)?.updatedAt);
      const cutoff = updatedSince ?? oldestClosed;
      if (cutoff && last && last < cutoff) continue;
      const key = githubCollection(task.repo.slug, task.kind);
      const seen = visited.get(key) ?? new Set<string>();
      if (!endCursor || seen.has(endCursor)) {
        failed(task);
        continue;
      }
      seen.add(endCursor);
      visited.set(key, seen);
      next.push({ ...task, cursor: endCursor });
    }
    tasks = next;
  }
  await loadClosingPages(closingPages, run);
  return { efforts, failures: failures.size, failedCollections };
}

export async function githubEffortByNumber(
  repo: RegisteredRepository,
  kind: Kind,
  number: number,
  run: EffortCommand,
): Promise<GithubEffort | null> {
  const [owner, name] = repo.slug.split('/');
  const field = kind === 'issue' ? 'issue' : 'pullRequest';
  const details =
    kind === 'issue'
      ? 'stateReason assignees(first:1) { totalCount }'
      : `${PR_FIELDS} mergeStateStatus`;
  const query = `query { repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}) {
    item:${field}(number:${number}) { ${FIELDS} ${details} }
  } }`;
  try {
    const response = JSON.parse(
      await run('gh', ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`]),
    ) as { data?: { repository?: { item?: GithubNode } } };
    const row = response.data?.repository?.item;
    if (!row) return null;
    const effort = toGithubEffort({ repo, kind }, row);
    if (!effort) return null;
    let incomplete = false;
    if (kind === 'pull-request')
      await loadClosingPages(
        checkClosingPage(row, effort, () => {
          incomplete = true;
        }),
        run,
      );
    return incomplete ? null : effort;
  } catch {
    return null;
  }
}

interface BranchNode {
  name: string;
  target?: { oid?: string; committedDate?: string; messageHeadline?: string };
  associatedPullRequests?: { nodes: GithubNode[] };
}

export function toRemoteBranch(
  repo: RegisteredRepository,
  row: BranchNode,
  trunk?: string,
): GitBranchEffort | null {
  const committed = timestamp(row.target?.committedDate);
  if (!committed || !row.name || row.name === trunk) return null;
  const pr = row.associatedPullRequests?.nodes.find(
    (candidate) =>
      candidate.headRepository?.nameWithOwner.toLowerCase() === repo.slug.toLowerCase() &&
      candidate.headRefName === row.name &&
      !!row.target?.oid &&
      row.target.oid === candidate.headRefOid,
  );
  const prRepo = repositorySlug(pr?.repository?.nameWithOwner);
  const prUpdated = timestamp(pr?.updatedAt);
  const note = redactedText(row.target?.messageHeadline);
  const ref = row.name.split('/').map(encodeURIComponent).join('/');
  return {
    id: `branch:${repo.slug.toLowerCase()}:${row.name}`,
    title: redactedText(row.name, 180) ?? 'Remote branch',
    family: repo.family,
    repository: repo.slug,
    type: 'branch',
    branch: row.name,
    gitHeadOid: row.target?.oid,
    sourceUpdatedAt: prUpdated ? committed : undefined,
    status: pr ? githubStatus('pull-request', pr) : 'ongoing',
    stale: false,
    updatedAt: prUpdated && prUpdated > committed ? prUpdated : committed,
    closedAt: timestamp(pr?.mergedAt ?? pr?.closedAt),
    note,
    noteAt: note ? committed : undefined,
    links: [
      {
        label: 'GitHub branch',
        url: `https://github.com/${repo.slug}/tree/${ref}`,
      },
      ...(pr && prRepo && Number.isSafeInteger(pr.number) && pr.number > 0
        ? [
            {
              label: `PR #${pr.number}`,
              url: `https://github.com/${prRepo}/pull/${pr.number}`,
            },
          ]
        : []),
    ],
  };
}

export async function githubBranches(
  repositories: RegisteredRepository[],
  run: EffortCommand,
): Promise<{ efforts: GitBranchEffort[]; failures: number }> {
  let tasks: { repo: RegisteredRepository; cursor?: string }[] = repositories.map((repo) => ({
    repo,
  }));
  const efforts: GitBranchEffort[] = [];
  const failures = new Set<string>();
  const visited = new Map<string, Set<string>>();
  while (tasks.length) {
    const pending: (typeof tasks)[] = [];
    for (let i = 0; i < tasks.length; i += 8) pending.push(tasks.slice(i, i + 8));
    const responses = await inBatches(pending, 3, (group) => {
      const fields = group.map(({ repo, cursor }, index) => {
        const [owner, name] = repo.slug.split('/');
        const after = cursor ? `,after:${JSON.stringify(cursor)}` : '';
        return `r${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}) {
          defaultBranchRef { name }
          page:refs(refPrefix:"refs/heads/",first:100${after}) {
            nodes { name target {... on Commit { oid committedDate messageHeadline }}
              associatedPullRequests(first:1,orderBy:{field:UPDATED_AT,direction:DESC}) {
                nodes { number state closedAt mergedAt isDraft mergeStateStatus updatedAt headRefOid headRefName headRepository { nameWithOwner } repository { nameWithOwner } labels(first:10) { nodes { name } } }
              }
            }
            pageInfo { endCursor hasNextPage }
          }
        }`;
      });
      return loadPages<BranchNode>(`query { ${fields.join('\n')} }`, run);
    });
    const next: typeof tasks = [];
    for (const [groupIndex, group] of pending.entries()) {
      const response = responses[groupIndex];
      for (const [index, { repo }] of group.entries()) {
        const result = response?.data?.[`r${index}`];
        const page = result?.page;
        if (!page?.nodes || !page.pageInfo) {
          failures.add(repo.slug);
          continue;
        }
        for (const row of page.nodes) {
          if (!row) {
            failures.add(repo.slug);
            continue;
          }
          const effort = toRemoteBranch(
            repo,
            row,
            result?.defaultBranchRef?.name ?? repo.defaultBranch,
          );
          if (effort) efforts.push(effort);
        }
        if (!page.pageInfo.hasNextPage) continue;
        const cursor = page.pageInfo.endCursor;
        const seen = visited.get(repo.slug) ?? new Set<string>();
        if (!cursor || seen.has(cursor)) {
          failures.add(repo.slug);
          continue;
        }
        seen.add(cursor);
        visited.set(repo.slug, seen);
        next.push({ repo, cursor });
      }
    }
    tasks = next;
  }
  return { efforts, failures: failures.size };
}
