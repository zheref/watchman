import 'server-only';

import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { Effort, EffortStatus } from '@/lib/efforts';
import {
  below,
  boundedText,
  directory,
  inBatches,
  object,
  redactedText,
  timestamp,
} from './runtime';
import { repoSlug, type RegisteredRepository } from './registry';
import type { LocalGit } from './local';

type LogSurface = 'codex' | 'claude';
type Surface = LogSurface | 'grok' | 'antigravity';
const SURFACE_LABELS = {
  codex: 'Codex',
  claude: 'Claude Code',
  grok: 'Grok Build',
  antigravity: 'Antigravity CLI',
} satisfies Record<Surface, string>;
interface SessionFile {
  path: string;
  surface: LogSurface;
  archived?: boolean;
  mtime: string;
  birthtime?: string;
}
interface SessionContext {
  repositories: RegisteredRepository[];
  roots: LocalGit['roots'];
  titles: Map<string, string>;
  checkouts?: Map<string, { worktreeId?: string; branch?: string; createdAt: string }>;
}

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const MAX_FILES = 120;
const MAX_BYTES = 256 * 1024;
const DAY = 24 * 60 * 60 * 1000;

function records(text: string) {
  return text.split('\n').flatMap((line) => {
    try {
      return [object(JSON.parse(line))];
    } catch {
      return [];
    }
  });
}

function messageText(blocks: unknown): string | undefined {
  if (typeof blocks === 'string') return redactedText(blocks);
  if (!Array.isArray(blocks)) return undefined;
  const allowed = blocks
    .map(object)
    .filter((block) => block.type === 'text' || block.type === 'output_text');
  return redactedText(
    allowed.map((block) => (typeof block.text === 'string' ? block.text : '')).join(' '),
  );
}

function checkoutRoot(
  context: SessionContext,
  path: string | undefined,
  exact = false,
): SessionContext['roots'][number] | undefined {
  if (!path || !isAbsolute(path)) return undefined;
  const [root, next] = context.roots
    .filter((root) => (exact ? root.path === path : below(root.path, path)))
    .sort((a, b) => b.path.length - a.path.length);
  return next?.path === root?.path && next?.slug !== root?.slug ? undefined : root;
}

function sessionCheckout(
  context: SessionContext,
  cwd: string | undefined,
  createdAt: string | undefined,
  repository: string,
  branch?: string,
): Pick<Effort, 'path' | 'sessionWorktreeId' | 'verifiedSessionBranch'> {
  if (!cwd || !createdAt) return {};
  const root = checkoutRoot(context, cwd, true);
  const checkout = context.checkouts?.get(cwd);
  if (
    root?.slug !== repository ||
    !checkout ||
    (branch !== undefined && checkout.branch !== undefined && branch !== checkout.branch) ||
    createdAt < checkout.createdAt
  )
    return {};
  return {
    path: cwd,
    sessionWorktreeId: checkout.worktreeId,
    verifiedSessionBranch:
      (branch !== undefined && branch === checkout.branch && branch !== root.defaultBranch) ||
      undefined,
  };
}

async function directDirectory(path: string): Promise<boolean> {
  try {
    return (await realpath(path)) === path && (await lstat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function directFile(path: string) {
  if (!(await directDirectory(dirname(path)))) return undefined;
  try {
    const info = await lstat(path);
    return info.isFile() ? info : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function sessionCheckouts(git: LocalGit): Promise<NonNullable<SessionContext['checkouts']>> {
  const worktrees = new Map(
    git.efforts.flatMap((effort) =>
      effort.type === 'worktree' && effort.path ? [[effort.path, effort]] : [],
    ),
  );
  const entries = await inBatches(git.roots, 8, async ({ path, branch }) => {
    try {
      if (!(await directDirectory(path))) return [];
      const marker = await lstat(join(path, '.git'));
      if (marker.birthtimeMs <= 0 || (!marker.isFile() && !marker.isDirectory())) return [];
      const tree = worktrees.get(path);
      return [
        [
          path,
          {
            worktreeId: tree?.defaultBranch ? undefined : tree?.id,
            branch: branch ?? tree?.branch,
            createdAt: marker.birthtime.toISOString(),
          },
        ] as const,
      ];
    } catch {
      return [];
    }
  });
  return new Map(entries.flat());
}

export function parseSession(
  file: SessionFile,
  log: string,
  context: SessionContext,
): Effort | null {
  let id: string | undefined;
  let cwd: string | undefined;
  let origin: string | undefined;
  let branch: string | undefined;
  let title: string | undefined;
  let createdAt: string | undefined;
  let updatedAt: string | undefined;
  let note: string | undefined;
  let noteAt: string | undefined;
  let model: string | undefined;
  let effort: string | undefined;
  let status: EffortStatus = file.archived ? 'finished' : 'ongoing';
  for (const row of records(log)) {
    const payload = object(row.payload);
    const at = timestamp(row.timestamp);
    const type = row.type;
    if (file.surface === 'codex') {
      if (type === 'session_meta') {
        const git = object(payload.git);
        const rawId = payload.id ?? payload.session_id;
        if (typeof rawId === 'string') id = rawId;
        if (typeof payload.cwd === 'string') cwd = payload.cwd;
        if (typeof git.repository_url === 'string') origin = repoSlug(git.repository_url);
        if (typeof git.branch === 'string') branch = git.branch;
        createdAt = timestamp(payload.timestamp) ?? at;
      }
      if (type === 'turn_context') {
        model = redactedText(payload.model, 60) ?? model;
        effort = redactedText(payload.effort, 60) ?? effort;
      }
      if (type === 'event_msg') {
        if (payload.type === 'task_started') status = 'ongoing';
        if (payload.type === 'task_complete' || payload.type === 'task_completed')
          status = 'finished';
        if (payload.type === 'turn_aborted' || payload.type === 'task_aborted')
          status = 'cancelled';
      }
      if (type === 'response_item' && payload.type === 'message' && payload.role === 'assistant') {
        const text = messageText(payload.content);
        if (text) {
          note = text;
          noteAt = at;
        }
      }
      updatedAt = at ?? updatedAt;
    } else {
      // Claude's JSONL includes tool arguments, raw requests and credentials. Read only
      // primary chat messages and explicit titles, and ignore sidechains and attachments.
      if (type === 'custom-title') title = redactedText(row.customTitle, 180) ?? title;
      if ((type !== 'user' && type !== 'assistant') || row.isSidechain || row.isMeta) continue;
      const message = object(row.message);
      if (typeof row.sessionId === 'string') id ??= row.sessionId;
      if (typeof row.cwd === 'string') cwd ??= row.cwd;
      if (typeof row.gitBranch === 'string') branch = row.gitBranch;
      createdAt ??= at;
      updatedAt = at ?? updatedAt;
      if (type === 'user' && typeof message.content === 'string') status = 'ongoing';
      if (type === 'assistant') {
        model = redactedText(message.model, 60) ?? model;
        const text = messageText(message.content);
        if (text) {
          note = text;
          noteAt = at;
        }
        if (message.stop_reason === 'end_turn') status = 'finished';
      }
    }
  }
  if (!id || !UUID.test(id)) return null;
  id = id.toLowerCase();
  const rooted = checkoutRoot(context, cwd);
  const repository =
    rooted ??
    context.repositories.find((repo) => repo.slug.toLowerCase() === origin?.toLowerCase());
  if (!repository) return null;
  const updated = updatedAt ?? file.mtime;
  const checkoutEvidenceAt =
    file.birthtime && createdAt && file.birthtime < createdAt ? file.birthtime : createdAt;
  title =
    title ??
    context.titles.get(id) ??
    (file.surface === 'codex' ? 'Codex chat' : 'Claude Code session');
  return {
    id: `session:${file.surface}:${id}`,
    title,
    family: repository.family,
    repository: repository.slug,
    type: 'session',
    status,
    stale: false,
    updatedAt: updated,
    createdAt,
    closedAt: status === 'finished' || status === 'cancelled' ? updated : undefined,
    note,
    noteAt,
    branch,
    model,
    effort,
    surface: SURFACE_LABELS[file.surface],
    ...(!origin || origin.toLowerCase() === repository.slug.toLowerCase()
      ? sessionCheckout(context, cwd, checkoutEvidenceAt, repository.slug, branch)
      : {}),
    links:
      file.surface === 'codex' ? [{ label: 'Open in Codex', url: `codex://threads/${id}` }] : [],
  };
}

async function filesAt(path: string, surface: LogSurface, archived = false) {
  if (!(await directDirectory(path))) return [];
  const entries = await directory(path);
  const candidates = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'));
  const limited =
    surface === 'codex'
      ? candidates.sort((a, b) => b.name.localeCompare(a.name)).slice(0, MAX_FILES)
      : candidates;
  const files = await inBatches(limited, 16, async (entry): Promise<SessionFile | null> => {
    const candidate = join(path, entry.name);
    try {
      const info = await lstat(candidate);
      return info.isFile()
        ? {
            path: candidate,
            surface,
            archived,
            mtime: info.mtime.toISOString(),
            birthtime:
              info.size > MAX_BYTES && info.birthtimeMs > 0
                ? info.birthtime.toISOString()
                : undefined,
          }
        : null;
    } catch {
      // A session may be rotated between listing and statting.
      return null;
    }
  });
  return files.filter((file): file is SessionFile => !!file);
}

async function codexSessions(home: string, now: Date) {
  const codex = join(home, '.codex');
  const days = Array.from({ length: 30 }, (_, day) =>
    new Date(now.getTime() - day * DAY).toISOString().slice(0, 10).replaceAll('-', '/'),
  );
  const sessions = await inBatches(days, 4, (day) =>
    filesAt(join(codex, 'sessions', day), 'codex'),
  );
  const archived = await filesAt(join(codex, 'archived_sessions'), 'codex', true);
  return [...sessions.flat(), ...archived];
}

async function claudeSessions(home: string, roots: SessionContext['roots']) {
  const projects = join(home, '.claude', 'projects');
  const names = [...new Set(roots.map((root) => root.path.replace(/[^a-zA-Z0-9]/g, '-')))];
  return (await inBatches(names, 6, (name) => filesAt(join(projects, name), 'claude'))).flat();
}

function metadataSession(
  surface: 'grok' | 'antigravity',
  id: string,
  root: SessionContext['roots'][number],
  context: SessionContext,
  updatedAt: string,
  createdAt?: string,
  checkoutEvidenceAt = createdAt,
): Effort {
  return {
    id: `session:${surface}:${id.toLowerCase()}`,
    title: `${SURFACE_LABELS[surface]} session`,
    family: root.family,
    repository: root.slug,
    type: 'session',
    status: 'ongoing',
    stale: false,
    updatedAt,
    createdAt,
    surface: SURFACE_LABELS[surface],
    ...sessionCheckout(context, root.path, checkoutEvidenceAt, root.slug),
    links: [],
  };
}

function recentSessions(efforts: Effort[]): Effort[] {
  const byId = new Map<string, Effort>();
  for (const effort of efforts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    const current = byId.get(effort.id);
    if (!current) byId.set(effort.id, effort);
    else if (
      current.path !== effort.path ||
      current.sessionWorktreeId !== effort.sessionWorktreeId
    ) {
      // An ID reported by more than one checkout does not prove a worktree association.
      byId.set(effort.id, {
        ...current,
        path: undefined,
        sessionWorktreeId: undefined,
        verifiedSessionBranch: undefined,
      });
    }
  }
  return [...byId.values()].slice(0, MAX_FILES);
}

async function grokSessions(home: string, context: SessionContext): Promise<Effort[]> {
  const paths = [...new Set(context.roots.map(({ path }) => path))];
  const files = await inBatches(paths, 8, async (path) => {
    const root = checkoutRoot(context, path, true);
    if (!root) return [];
    const history = join(
      home,
      '.grok',
      'sessions',
      path.replaceAll('/', '%2F'),
      'prompt_history.jsonl',
    );
    const info = await directFile(history);
    return info ? [{ root, history, mtime: info.mtimeMs }] : [];
  });
  const recent = files
    .flat()
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, MAX_FILES);
  const sessions = await inBatches(recent, 8, async ({ root, history }) => {
    const activity = new Map<string, { first: string; last: string }>();
    const info = await directFile(history);
    if (!info) return [];
    for (const row of records(await boundedText(history, MAX_BYTES, true))) {
      const at = timestamp(row.timestamp);
      if (!at || typeof row.session_id !== 'string' || !UUID.test(row.session_id)) continue;
      const id = row.session_id.toLowerCase();
      const previous = activity.get(id);
      activity.set(id, {
        first: !previous || at < previous.first ? at : previous.first,
        last: !previous || at > previous.last ? at : previous.last,
      });
    }
    // A bounded edge read can omit the start of a conversation. In that case
    // the history file itself must be newer than the checkout to establish identity.
    const earliest =
      info.size > MAX_BYTES && info.birthtimeMs > 0 ? info.birthtime.toISOString() : undefined;
    return [...activity]
      .sort(([, a], [, b]) => b.last.localeCompare(a.last))
      .slice(0, MAX_FILES)
      .map(([id, { first, last }]) =>
        metadataSession(
          'grok',
          id,
          root,
          context,
          last,
          first,
          earliest && earliest < first ? earliest : first,
        ),
      );
  });
  return recentSessions(sessions.flat());
}

async function antigravitySessions(home: string, context: SessionContext): Promise<Effort[]> {
  const base = join(home, '.gemini', 'antigravity-cli');
  const index = join(base, 'cache', 'last_conversations.json');
  const info = await directFile(index);
  if (!info) return [];
  if (info.size > MAX_BYTES) throw new Error('Antigravity session index is too large.');
  const conversations = object(JSON.parse(await boundedText(index, MAX_BYTES)));
  const candidates = Object.entries(conversations).flatMap(([path, id]) => {
    const root = checkoutRoot(context, path, true);
    return root && typeof id === 'string' && UUID.test(id) ? [{ root, id }] : [];
  });
  const sessions = await inBatches(candidates, 8, async ({ root, id }) => {
    const info = await directFile(join(base, 'conversations', id + '.db'));
    if (!info) return [];
    return [
      metadataSession(
        'antigravity',
        id,
        root,
        context,
        info.mtime.toISOString(),
        info.birthtimeMs > 0 ? info.birthtime.toISOString() : undefined,
      ),
    ];
  });
  return recentSessions(sessions.flat());
}

export async function privateSessions(
  home: string,
  now: Date,
  repositories: RegisteredRepository[],
  git: LocalGit,
): Promise<{ efforts: Effort[]; failures: number }> {
  home = await realpath(home);
  const roots = git.roots;
  const checkouts = await sessionCheckouts(git);
  const context: SessionContext = { repositories, roots, titles: new Map(), checkouts };
  const extra = Promise.allSettled([
    grokSessions(home, context),
    antigravitySessions(home, context),
  ]);
  const results = await Promise.allSettled([codexSessions(home, now), claudeSessions(home, roots)]);
  const index = join(home, '.codex', 'session_index.jsonl');
  try {
    if (await directFile(index)) {
      for (const row of records(await boundedText(index, MAX_BYTES, true))) {
        const title = redactedText(row.thread_name, 180);
        if (typeof row.id === 'string' && title) context.titles.set(row.id.toLowerCase(), title);
      }
    }
  } catch {
    // The optional index is a title hint. UUID and log identity remain authoritative.
  }
  const files = results
    .flatMap((result) => (result.status === 'fulfilled' ? result.value : []))
    .sort(
      (a, b) => b.mtime.localeCompare(a.mtime) || basename(a.path).localeCompare(basename(b.path)),
    )
    .slice(0, MAX_FILES);
  let failures = results.filter((result) => result.status === 'rejected').length;
  const sessions = await inBatches(files, 8, async (file) => {
    try {
      if (!(await directFile(file.path))) return null;
      return parseSession(file, await boundedText(file.path, MAX_BYTES, true), context);
    } catch {
      failures += 1;
      return null;
    }
  });
  const additional = await extra;
  return {
    efforts: recentSessions([
      ...sessions.filter((effort): effort is Effort => !!effort),
      ...additional.flatMap((result) => (result.status === 'fulfilled' ? result.value : [])),
    ]),
    failures: failures + additional.filter((result) => result.status === 'rejected').length,
  };
}
