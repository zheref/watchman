import 'server-only';

import { lstat, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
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

type Surface = 'codex' | 'claude';
interface SessionFile {
  path: string;
  surface: Surface;
  archived?: boolean;
  mtime: string;
}
interface SessionContext {
  repositories: RegisteredRepository[];
  roots: LocalGit['roots'];
  titles: Map<string, string>;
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
  const path = cwd;
  const rooted =
    path && isAbsolute(path)
      ? context.roots
          .filter((root) => below(root.path, path))
          .sort((a, b) => b.path.length - a.path.length)[0]
      : undefined;
  const repository =
    rooted ??
    context.repositories.find((repo) => repo.slug.toLowerCase() === origin?.toLowerCase());
  if (!repository) return null;
  const updated = updatedAt ?? file.mtime;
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
    surface: file.surface === 'codex' ? 'Codex' : 'Claude Code',
    links:
      file.surface === 'codex' ? [{ label: 'Open in Codex', url: `codex://threads/${id}` }] : [],
  };
}

async function filesAt(path: string, surface: Surface, root: string, archived = false) {
  const entries = await directory(path);
  if (!entries.length) return [];
  if (!below(root, await realpath(path))) return [];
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
    filesAt(join(codex, 'sessions', day), 'codex', home),
  );
  const archived = await filesAt(join(codex, 'archived_sessions'), 'codex', home, true);
  return [...sessions.flat(), ...archived];
}

async function claudeSessions(home: string, roots: SessionContext['roots']) {
  const projects = join(home, '.claude', 'projects');
  const names = [...new Set(roots.map((root) => root.path.replace(/[^a-zA-Z0-9]/g, '-')))];
  return (
    await inBatches(names, 6, (name) => filesAt(join(projects, name), 'claude', home))
  ).flat();
}

export async function privateSessions(
  home: string,
  now: Date,
  repositories: RegisteredRepository[],
  git: LocalGit,
): Promise<{ efforts: Effort[]; failures: number }> {
  const roots = git.roots;
  const results = await Promise.allSettled([codexSessions(home, now), claudeSessions(home, roots)]);
  const titles = new Map<string, string>();
  const index = join(home, '.codex', 'session_index.jsonl');
  try {
    if (below(home, await realpath(index))) {
      for (const row of records(await boundedText(index, MAX_BYTES, true))) {
        const title = redactedText(row.thread_name, 180);
        if (typeof row.id === 'string' && title) titles.set(row.id, title);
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
      return parseSession(file, await boundedText(file.path, MAX_BYTES, true), {
        repositories,
        roots,
        titles,
      });
    } catch {
      failures += 1;
      return null;
    }
  });
  return {
    efforts: sessions.filter((effort): effort is Effort => !!effort),
    failures,
  };
}
