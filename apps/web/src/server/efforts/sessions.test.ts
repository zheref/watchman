import {
  chmod,
  mkdtemp,
  mkdir,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseSession, privateSessions } from './sessions';

// A seam just before each bounded open, so a test can swap a parent directory for a symlink
// after the reader's path checks have passed: the race the post-open identity check closes.
const hooks = vi.hoisted(() => ({
  beforeOpen: undefined as ((path: string) => Promise<void>) | undefined,
}));
vi.mock('./runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runtime')>();
  return {
    ...actual,
    boundedText: async (...args: Parameters<typeof actual.boundedText>) => {
      await hooks.beforeOpen?.(args[0]);
      return actual.boundedText(...args);
    },
  };
});
afterEach(() => {
  hooks.beforeOpen = undefined;
});

const id = '01234567-89ab-cdef-8901-23456789abcd';
const at = '2026-12-09T13:00:00.000Z';
const before = '2026-12-09T12:00:00.000Z';
const repo = { slug: 'example/watchman', family: 'almighty', path: '/code/watchman' };
const context = { repositories: [repo], roots: [repo] };
const lines = (...records: unknown[]) => records.map((record) => JSON.stringify(record)).join('\n');

describe('privileged session metadata', () => {
  it('returns structured metadata only: no transcript prose, titles or launch URIs', () => {
    const log = lines(
      {
        type: 'session_meta',
        timestamp: before,
        payload: { id, cwd: repo.path, git: { branch: 'codex/work' } },
      },
      { type: 'turn_context', payload: { model: 'codex', effort: 'medium' } },
      {
        type: 'response_item',
        timestamp: at,
        payload: {
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'output_text', text: 'Done with secret=hidden value' },
            { type: 'image', text: 'hidden image' },
          ],
        },
      },
      {
        type: 'response_item',
        timestamp: at,
        payload: { type: 'message', role: 'user', content: 'raw prompt' },
      },
      {
        type: 'response_item',
        timestamp: at,
        payload: { type: 'function_call_output', role: 'assistant', content: 'raw tool output' },
      },
      { type: 'event_msg', timestamp: at, payload: { type: 'task_complete' } },
    );
    const result = parseSession(
      { path: '/private/log', surface: 'codex', mtime: at },
      log,
      context,
    );
    expect(result).toMatchObject({
      title: 'Codex session',
      branch: 'codex/work',
      status: 'finished',
      closedAt: at,
      model: 'codex',
      effort: 'medium',
      links: [],
    });
    expect(result?.note).toBeUndefined();
    expect(result?.noteAt).toBeUndefined();
    expect(JSON.stringify(result)).not.toMatch(
      /\/private\/log|raw prompt|raw tool output|hidden image|Done with|secret|codex:\/\//,
    );
  });

  it('omits model and effort metadata that is not a recognised value', () => {
    // Synthetic secret assembled at runtime so no scanner sees a literal.
    const secret = ['gh', 'p_', 'SyntheticSessionSecret', '0123456789'].join('');
    const codex = parseSession(
      { path: '/private/log', surface: 'codex', mtime: at },
      lines(
        { type: 'session_meta', timestamp: before, payload: { id, cwd: repo.path } },
        { type: 'turn_context', payload: { model: secret, effort: `high ${secret}` } },
      ),
      context,
    );
    const claude = parseSession(
      { path: '/private/log', surface: 'claude', mtime: at },
      lines({
        type: 'assistant',
        timestamp: at,
        sessionId: id,
        cwd: repo.path,
        message: { model: `claude-opus-4 token=${secret}` },
      }),
      context,
    );
    for (const row of [codex, claude]) {
      expect(row).not.toBeNull();
      expect(row?.model).toBeUndefined();
      expect(row?.effort).toBeUndefined();
      expect(JSON.stringify(row)).not.toContain(secret);
    }
  });

  it('requires a tracked checkout or trusted origin and valid session UUID', () => {
    const file = { path: '/any', surface: 'codex' as const, mtime: at };
    expect(
      parseSession(
        file,
        lines({ type: 'session_meta', payload: { id, cwd: '/elsewhere/repo' } }),
        context,
      ),
    ).toBeNull();
    expect(
      parseSession(
        file,
        lines({ type: 'session_meta', payload: { id: 'bad', cwd: repo.path } }),
        context,
      ),
    ).toBeNull();
    expect(
      parseSession(
        file,
        lines(
          {
            type: 'session_meta',
            payload: {
              id,
              cwd: '/elsewhere/repo',
              git: { repository_url: 'git@github.com:example/watchman.git' },
            },
          },
          { type: 'event_msg', payload: { type: 'turn_aborted' } },
        ),
        context,
      ),
    ).toMatchObject({ status: 'cancelled', repository: repo.slug, updatedAt: at });
  });

  it('reads both harnesses without exposing sidechains or raw API contents', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'efforts-session-'));
    const home = await realpath(temp);
    try {
      const local = { ...repo, path: join(home, 'Code', 'watchman') };
      const codex = join(home, '.codex', 'sessions', '2026', '12', '09', 'rollout.jsonl');
      const claude = join(
        home,
        '.claude',
        'projects',
        local.path.replace(/[^a-zA-Z0-9]/g, '-'),
        `${id}.jsonl`,
      );
      await mkdir(dirname(codex), { recursive: true });
      await mkdir(dirname(claude), { recursive: true });
      await writeFile(
        codex,
        lines(
          { type: 'session_meta', payload: { id, cwd: local.path } },
          { type: 'event_msg', timestamp: before, payload: { type: 'task_started' } },
        ),
      );
      await writeFile(
        join(home, '.codex', 'session_index.jsonl'),
        lines({ id, thread_name: 'Codex status' }),
      );
      await writeFile(
        claude,
        lines(
          { type: 'custom-title', customTitle: 'Claude status' },
          {
            type: 'user',
            sessionId: id,
            cwd: local.path,
            timestamp: before,
            message: { content: 'prompt' },
          },
          {
            type: 'assistant',
            sessionId: id,
            cwd: local.path,
            timestamp: at,
            message: {
              model: 'opus',
              content: [{ type: 'text', text: 'Review ready' }],
              stop_reason: 'end_turn',
            },
          },
          {
            type: 'assistant',
            isSidechain: true,
            sessionId: id,
            cwd: local.path,
            timestamp: at,
            message: { content: 'private sidechain' },
          },
          { type: 'api-request-route', credential: 'private credential' },
        ),
      );
      const result = await privateSessions(home, new Date(at), [local], {
        roots: [local],
        efforts: [],
        failures: 0,
      });
      expect(result.failures).toBe(0);
      expect(result.efforts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ title: 'Codex session', status: 'ongoing', surface: 'Codex' }),
          expect.objectContaining({
            title: 'Claude Code session',
            status: 'finished',
            surface: 'Claude Code',
            model: 'opus',
          }),
        ]),
      );
      expect(JSON.stringify(result)).not.toMatch(
        /private sidechain|private credential|prompt|Review ready|Codex status|Claude status|codex:\/\//,
      );
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});

describe('metadata-only private sessions', () => {
  it('uses exact workspace identity and conversation activity without returning raw contents', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'efforts-harnesses-'));
    const home = await realpath(temp);
    try {
      const primary = {
        ...repo,
        path: join(home, 'watchman'),
        branch: 'main',
        defaultBranch: 'main',
      };
      const checkout = { ...primary, path: join(home, 'linked'), branch: 'grok/feature' };
      const worktreeId = 'worktree:example/watchman:abcd';
      await mkdir(join(primary.path, '.git'), { recursive: true });
      await mkdir(checkout.path);
      await writeFile(join(checkout.path, '.git'), 'gitdir: /fixture/git');
      const first = new Date(Date.now() + 1_000).toISOString();
      const last = new Date(Date.now() + 2_000).toISOString();
      const unrelatedId = 'f1234567-89ab-cdef-8901-23456789abcd';
      const grok = join(
        home,
        '.grok',
        'sessions',
        checkout.path.replaceAll('/', '%2F'),
        'prompt_history.jsonl',
      );
      const agy = join(home, '.gemini', 'antigravity-cli');
      const db = join(agy, 'conversations', id + '.db');
      await mkdir(dirname(grok), { recursive: true });
      await mkdir(dirname(db), { recursive: true });
      await mkdir(join(agy, 'cache'), { recursive: true });
      await writeFile(
        grok,
        lines(
          { session_id: id, timestamp: first, prompt: 'private text' },
          { session_id: id, timestamp: last, prompt: 'latest private text' },
          { session_id: unrelatedId, timestamp: '2000-01-01T10:00:00.000Z' },
          { session_id: '../../invalid', timestamp: last },
        ),
      );
      await writeFile(db, 'private database');
      await utimes(db, new Date(first), new Date(first));
      await symlink(db, join(agy, 'conversations', unrelatedId + '.db'));
      await writeFile(
        join(agy, 'cache', 'last_conversations.json'),
        JSON.stringify({
          [primary.path]: id,
          [checkout.path]: unrelatedId,
          '/different/checkout': id,
        }),
      );

      const result = await privateSessions(home, new Date(last), [primary], {
        roots: [primary, checkout],
        failures: 0,
        efforts: [
          {
            id: worktreeId,
            title: 'Linked checkout',
            family: repo.family,
            repository: repo.slug,
            type: 'worktree',
            status: 'ongoing',
            stale: false,
            path: checkout.path,
            branch: checkout.branch,
            updatedAt: first,
            links: [],
          },
        ],
      });
      expect(result.failures).toBe(0);
      expect(result.efforts).toHaveLength(3);
      expect(result.efforts).toContainEqual(
        expect.objectContaining({
          id: 'session:grok:' + id,
          path: checkout.path,
          sessionWorktreeId: worktreeId,
          updatedAt: last,
          createdAt: first,
        }),
      );
      expect(
        result.efforts.find((row) => row.id === 'session:grok:' + unrelatedId),
      ).not.toHaveProperty('path');
      expect(result.efforts).toContainEqual(
        expect.objectContaining({
          id: 'session:antigravity:' + id,
          path: primary.path,
          updatedAt: first,
        }),
      );
      expect(
        result.efforts.find((row) => row.id === 'session:antigravity:' + id)?.sessionWorktreeId,
      ).toBeUndefined();
      expect(JSON.stringify(result)).not.toMatch(/private text|private database/);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('keeps changed and default workspace branches from supplying fold evidence', () => {
    const parsed = (gitBranch: string, branch: string) =>
      parseSession(
        { path: '/fixture/log', surface: 'claude', mtime: at },
        lines({
          type: 'user',
          sessionId: id,
          cwd: repo.path,
          gitBranch,
          timestamp: at,
          message: { content: 'prompt' },
        }),
        {
          ...context,
          roots: [{ ...repo, defaultBranch: 'main' }],
          checkouts: new Map([[repo.path, { branch, createdAt: before }]]),
        },
      );
    expect(parsed('main', 'main')?.verifiedSessionBranch).toBeUndefined();
    expect(parsed('feature', 'main')?.path).toBeUndefined();
    expect(parsed('feature', 'feature')?.verifiedSessionBranch).toBe(true);
  });

  it('never reads a Grok history or Antigravity index through a directory swapped after its check', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'efforts-swap-'));
    const home = await realpath(temp);
    try {
      const primary = {
        ...repo,
        path: join(home, 'watchman'),
        branch: 'main',
        defaultBranch: 'main',
      };
      await mkdir(join(primary.path, '.git'), { recursive: true });
      const decoyId = 'd1234567-89ab-cdef-8901-23456789abcd';
      const now = new Date(Date.now() + 2_000).toISOString();
      const grokDir = join(home, '.grok', 'sessions', primary.path.replaceAll('/', '%2F'));
      const agy = join(home, '.gemini', 'antigravity-cli');
      const decoy = join(home, 'decoy');
      await mkdir(grokDir, { recursive: true });
      await mkdir(join(agy, 'cache'), { recursive: true });
      await mkdir(join(agy, 'conversations'), { recursive: true });
      await mkdir(join(decoy, 'grok'), { recursive: true });
      await mkdir(join(decoy, 'cache'), { recursive: true });
      await writeFile(
        join(grokDir, 'prompt_history.jsonl'),
        lines({ session_id: id, timestamp: now }),
      );
      await writeFile(join(agy, 'cache', 'last_conversations.json'), JSON.stringify({}));
      await writeFile(join(agy, 'conversations', decoyId + '.db'), 'db');
      // What a swapped directory would expose: a session and an index the owner never kept here.
      await writeFile(
        join(decoy, 'grok', 'prompt_history.jsonl'),
        lines({ session_id: decoyId, timestamp: now }),
      );
      await writeFile(
        join(decoy, 'cache', 'last_conversations.json'),
        JSON.stringify({ [primary.path]: decoyId }),
      );

      const swaps: string[] = [];
      hooks.beforeOpen = async (path) => {
        const parent = dirname(path);
        const target = parent === grokDir ? join(decoy, 'grok') : join(decoy, 'cache');
        if (parent !== grokDir && parent !== join(agy, 'cache')) return;
        await rename(parent, `${parent}.moved`);
        await symlink(target, parent);
        swaps.push(parent);
      };
      const result = await privateSessions(home, new Date(now), [primary], {
        roots: [primary],
        failures: 0,
        efforts: [],
      });
      expect(swaps.sort()).toEqual([grokDir, join(agy, 'cache')].sort());
      expect(JSON.stringify(result)).not.toContain(decoyId);
      expect(result.efforts).toEqual([]);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('never reads Codex or Claude logs through a symlinked ancestor directory', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'efforts-symlink-ancestor-'));
    const home = await realpath(temp);
    try {
      const local = { ...repo, path: join(home, 'Code', 'watchman') };
      const decoyId = 'd1234567-89ab-cdef-8901-23456789abcd';
      const decoy = join(home, 'decoy');
      const decoyCodex = join(decoy, 'codex', 'sessions', '2026', '12', '09', 'rollout.jsonl');
      const decoyClaude = join(
        decoy,
        'claude',
        'projects',
        local.path.replace(/[^a-zA-Z0-9]/g, '-'),
        `${decoyId}.jsonl`,
      );
      await mkdir(dirname(decoyCodex), { recursive: true });
      await mkdir(dirname(decoyClaude), { recursive: true });
      await writeFile(
        decoyCodex,
        lines({ type: 'session_meta', payload: { id: decoyId, cwd: local.path } }),
      );
      await writeFile(
        decoyClaude,
        lines({
          type: 'user',
          sessionId: decoyId,
          cwd: local.path,
          timestamp: at,
          message: { content: 'escaped' },
        }),
      );
      await mkdir(join(home, '.codex'), { recursive: true });
      await mkdir(join(home, '.claude'), { recursive: true });
      await symlink(join(decoy, 'codex', 'sessions'), join(home, '.codex', 'sessions'));
      await symlink(join(decoy, 'claude', 'projects'), join(home, '.claude', 'projects'));
      const result = await privateSessions(home, new Date(at), [local], {
        roots: [local],
        efforts: [],
        failures: 0,
      });
      expect(JSON.stringify(result)).not.toContain(decoyId);
      expect(result.efforts).toEqual([]);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('never reads a session log after an ancestor directory is swapped outside the home root', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'efforts-ancestor-swap-'));
    const home = await realpath(temp);
    try {
      const local = { ...repo, path: join(home, 'Code', 'watchman') };
      const decoyId = 'd1234567-89ab-cdef-8901-23456789abcd';
      const now = new Date(at);
      const day = now.toISOString().slice(0, 10).replaceAll('-', '/');
      const codexDir = join(home, '.codex', 'sessions', day);
      const log = join(codexDir, 'rollout.jsonl');
      await mkdir(codexDir, { recursive: true });
      await writeFile(log, lines({ type: 'session_meta', payload: { id, cwd: local.path } }));
      const outside = join(home, 'outside');
      await mkdir(join(outside, day), { recursive: true });
      await writeFile(
        join(outside, day, 'rollout.jsonl'),
        lines({ type: 'session_meta', payload: { id: decoyId, cwd: local.path } }),
      );

      const swaps: string[] = [];
      hooks.beforeOpen = async (path) => {
        if (path !== log || swaps.length) return;
        const ancestor = join(home, '.codex', 'sessions');
        await rename(ancestor, `${ancestor}.moved`);
        await symlink(outside, ancestor);
        swaps.push(ancestor);
      };
      const result = await privateSessions(home, now, [local], {
        roots: [local],
        efforts: [],
        failures: 0,
      });
      expect(swaps).toEqual([join(home, '.codex', 'sessions')]);
      expect(JSON.stringify(result)).not.toContain(decoyId);
      expect(result.efforts).toEqual([]);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('still discovers an Antigravity session when the conversation database is not readable', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'efforts-agy-metadata-'));
    const home = await realpath(temp);
    try {
      const primary = {
        ...repo,
        path: join(home, 'watchman'),
        branch: 'main',
        defaultBranch: 'main',
      };
      await mkdir(join(primary.path, '.git'), { recursive: true });
      const agy = join(home, '.gemini', 'antigravity-cli');
      const db = join(agy, 'conversations', id + '.db');
      await mkdir(dirname(db), { recursive: true });
      await mkdir(join(agy, 'cache'), { recursive: true });
      await writeFile(db, 'private database');
      await writeFile(
        join(agy, 'cache', 'last_conversations.json'),
        JSON.stringify({ [primary.path]: id }),
      );
      await chmod(db, 0);
      try {
        const result = await privateSessions(home, new Date(at), [primary], {
          roots: [primary],
          efforts: [],
          failures: 0,
        });
        expect(result.failures).toBe(0);
        expect(result.efforts).toEqual([
          expect.objectContaining({
            id: 'session:antigravity:' + id,
            title: 'Antigravity CLI session',
          }),
        ]);
        expect(JSON.stringify(result)).not.toContain('private database');
      } finally {
        await chmod(db, 0o644);
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('still reads a legitimate session log under a canonical home', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'efforts-legit-read-'));
    const home = await realpath(temp);
    try {
      const local = { ...repo, path: join(home, 'Code', 'watchman') };
      const now = new Date(at);
      const day = now.toISOString().slice(0, 10).replaceAll('-', '/');
      const log = join(home, '.codex', 'sessions', day, 'rollout.jsonl');
      await mkdir(dirname(log), { recursive: true });
      await writeFile(log, lines({ type: 'session_meta', payload: { id, cwd: local.path } }));
      const result = await privateSessions(home, now, [local], {
        roots: [local],
        efforts: [],
        failures: 0,
      });
      expect(result.failures).toBe(0);
      expect(result.efforts).toEqual([
        expect.objectContaining({ id: `session:codex:${id}`, title: 'Codex session' }),
      ]);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});
