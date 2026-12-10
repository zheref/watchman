import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSession, privateSessions } from './sessions';

const id = '01234567-89ab-cdef-8901-23456789abcd';
const at = '2026-12-09T13:00:00.000Z';
const before = '2026-12-09T12:00:00.000Z';
const repo = { slug: 'example/watchman', family: 'almighty', path: '/code/watchman' };
const context = { repositories: [repo], roots: [repo], titles: new Map([[id, 'Private chat']]) };
const lines = (...records: unknown[]) => records.map((record) => JSON.stringify(record)).join('\n');

describe('privileged session excerpts', () => {
  it('selects an assistant text excerpt and ignores raw messages and tool output', () => {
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
      title: 'Private chat',
      branch: 'codex/work',
      note: 'Done with secret=[redacted] value',
      noteAt: at,
      status: 'finished',
      closedAt: at,
      model: 'codex',
      effort: 'medium',
      links: [{ label: 'Open in Codex', url: `codex://threads/${id}` }],
    });
    expect(JSON.stringify(result)).not.toMatch(
      /\/private\/log|raw prompt|raw tool output|hidden image/,
    );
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
          expect.objectContaining({ title: 'Codex status', status: 'ongoing', surface: 'Codex' }),
          expect.objectContaining({
            title: 'Claude status',
            status: 'finished',
            surface: 'Claude Code',
            note: 'Review ready',
          }),
        ]),
      );
      expect(JSON.stringify(result)).not.toMatch(/private sidechain|private credential|prompt/);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});
