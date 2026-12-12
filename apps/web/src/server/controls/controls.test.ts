import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { withAuthenticatedEffortAccess } from '../../../../../scripts/lan/effort-access';
import { GET } from '@/app/api/efforts/route';
import { GET as GET_ACCESS } from '@/app/api/efforts/access/route';
import { POST } from '@/app/api/efforts/actions/route';
import { POST as POST_LAUNCH } from '@/app/api/efforts/launch/route';
import type { Effort } from '@/lib/efforts';
import { executeAction, githubCommand, hatsuCommand } from './actions';
import { buildPatch } from './code-write';
import { parseAction, readAction } from './input';
import { managedRunRows, startManagedRun, stopManagedRun } from './runs';
import { parseWorktrees } from './worktrees';

const {
  getEffortSnapshot,
  getEffortCoreCheckouts,
  resolveEffort,
  resolveEffortRepository,
  refreshEffort,
  invalidateLocalEfforts,
} = vi.hoisted(() => ({
  getEffortSnapshot: vi.fn(),
  getEffortCoreCheckouts: vi.fn(),
  resolveEffort: vi.fn(),
  resolveEffortRepository: vi.fn(),
  refreshEffort: vi.fn(async () => null as Effort | null),
  invalidateLocalEfforts: vi.fn(),
}));
const { mockUpdateWorktree, mockWriteCode, mockLaunch, mockLaunchCapabilities } = vi.hoisted(
  () => ({
    mockUpdateWorktree: vi.fn(),
    mockWriteCode: vi.fn(),
    mockLaunch: vi.fn(),
    mockLaunchCapabilities: vi.fn(),
  }),
);
vi.mock('./launch', async (original) => ({
  ...(await original<typeof import('./launch')>()),
  launchEffort: mockLaunch,
  launchCapabilities: mockLaunchCapabilities,
}));
vi.mock('./worktrees', async (original) => ({
  ...(await original<typeof import('./worktrees')>()),
  updateWorktree: mockUpdateWorktree,
}));
vi.mock('./code-write', async (original) => ({
  ...(await original<typeof import('./code-write')>()),
  writeCode: mockWriteCode,
}));
vi.mock('@/server/efforts', () => ({
  getEffortSnapshot,
  getEffortCoreCheckouts,
  resolveEffort,
  resolveEffortRepository,
  refreshEffort,
  invalidateLocalEfforts,
}));

const origin = 'http://127.0.0.1:4777';
const effort: Effort = {
  id: 'fixture-issue-12',
  title: 'Sample issue',
  type: 'issue',
  repository: 'example/project',
  family: 'sample',
  status: 'ongoing',
  stale: false,
  updatedAt: '2026-12-10T10:00:00.000Z',
  links: [],
  number: 12,
};
const base = { effortId: effort.id, confirmed: true };
const pr: Effort = { ...effort, type: 'pull-request' };
const repo = { slug: 'example/project', path: '/fixture/project' };

function post(body: unknown = { ...base, kind: 'close' }, headers: Record<string, string> = {}) {
  return new Request(origin + '/api/efforts/actions', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Origin: origin, ...headers },
  });
}

describe('authenticated effort API', () => {
  it('exposes only a non-sensitive gateway presence flag for the dashboard', async () => {
    expect(await GET_ACCESS().json()).toEqual({ authenticated: false });
    const authenticated = withAuthenticatedEffortAccess(null, GET_ACCESS);
    expect(authenticated.headers.get('cache-control')).toBe('private, no-store');
    expect(await authenticated.json()).toEqual({ authenticated: true });
  });
  it('requires gateway access for inventory, even with forged private headers', async () => {
    const response = await GET(
      new Request(origin + '/api/efforts', {
        headers: { 'X-Watchman-Access': 'loopback', 'X-Forwarded-For': '127.0.0.1' },
      }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(getEffortSnapshot).not.toHaveBeenCalled();
  });

  it('passes privilege only from gateway context and disables cache across simultaneous clients', async () => {
    getEffortSnapshot.mockImplementation(async ({ privileged }) => ({
      efforts: [{ ...effort, ...(privileged ? { note: 'private excerpt' } : {}) }],
      families: [],
      health: [],
      fetchedAt: effort.updatedAt,
      includeOlder: true,
    }));
    getEffortCoreCheckouts.mockReturnValueOnce({ 'example/project': 'a'.repeat(64) });
    const request = new Request(origin + '/api/efforts?older=1&refresh=1');
    const [lan, loopback] = await Promise.all([
      withAuthenticatedEffortAccess(null, () => GET(request)),
      withAuthenticatedEffortAccess(origin, () => GET(request)),
    ]);
    expect(lan.headers.get('cache-control')).toContain('no-store');
    const lanBody = await lan.json();
    expect(lanBody).toMatchObject({
      access: { canWrite: false, canViewPrivate: false },
      efforts: [{ id: effort.id }],
    });
    expect(lanBody.access).not.toHaveProperty('coreCheckouts');
    expect(await loopback.json()).toMatchObject({
      access: {
        canWrite: true,
        canViewPrivate: true,
        coreCheckouts: { 'example/project': 'a'.repeat(64) },
      },
      efforts: [{ note: 'private excerpt' }],
    });
    expect(getEffortSnapshot).toHaveBeenCalledWith({
      includeOlder: true,
      privileged: false,
      refresh: true,
      progressive: true,
    });
    expect(getEffortSnapshot).toHaveBeenCalledWith({
      includeOlder: true,
      privileged: true,
      refresh: true,
      progressive: true,
    });
  });

  it('rejects unauthenticated, LAN, cross-origin and unconfirmed writes before calling an action', async () => {
    resolveEffort.mockClear();
    expect((await POST(post())).status).toBe(401);
    expect((await withAuthenticatedEffortAccess(null, () => POST(post()))).status).toBe(403);
    const local = (request: Request) => withAuthenticatedEffortAccess(origin, () => POST(request));
    expect((await local(post(undefined, { Origin: 'https://example.test' }))).status).toBe(403);
    expect((await local(post(undefined, { 'Sec-Fetch-Site': 'same-site' }))).status).toBe(403);
    expect((await local(post({ kind: 'close', effortId: effort.id }))).status).toBe(400);
    expect((await local(post({ ...base, kind: 'merge' }))).status).toBe(400);
    expect(resolveEffort).not.toHaveBeenCalled();
  });

  it('authorizes only confirmed direct-loopback shortcuts and bounds their bodies', async () => {
    const effortId = 'session:grok:01234567-89ab-cdef-8901-23456789abcd';
    const parameters = { action: 'resume', surface: 'grok', effortId, confirmed: true };
    const request = (body: unknown, headers: Record<string, string> = {}) =>
      new Request(origin + '/api/efforts/launch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, ...headers },
        body: JSON.stringify(body),
      });
    const local = (body: unknown, headers?: Record<string, string>) =>
      withAuthenticatedEffortAccess(origin, () => POST_LAUNCH(request(body, headers)));
    mockLaunch.mockClear();
    expect((await POST_LAUNCH(request(parameters))).status).toBe(401);
    expect(
      (await withAuthenticatedEffortAccess(null, () => POST_LAUNCH(request(parameters)))).status,
    ).toBe(403);
    expect((await local(parameters, { Origin: 'http://different.example' })).status).toBe(403);
    expect((await local(parameters, { 'Sec-Fetch-Site': 'same-site' })).status).toBe(403);
    expect((await local({ ...parameters, confirmed: false })).status).toBe(400);
    expect((await local({ ...parameters, path: '/untrusted' })).status).toBe(400);
    expect((await local({ ...parameters, surface: 'claude' })).status).toBe(400);
    expect((await local({ ...parameters, ignored: 'x'.repeat(1_024) })).status).toBe(413);
    expect(mockLaunch).not.toHaveBeenCalled();

    mockLaunch.mockResolvedValueOnce({ ok: true });
    const response = await local(parameters);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ ok: true });
    expect(mockLaunch).toHaveBeenCalledWith({ action: 'resume', surface: 'grok', effortId });

    const newSession = {
      action: 'new',
      surface: 'codex',
      effortId: 'issue:example/project:12',
      checkoutGeneration: 'a'.repeat(64),
      confirmed: true,
    };
    expect(
      (await withAuthenticatedEffortAccess(null, () => POST_LAUNCH(request(newSession)))).status,
    ).toBe(403);
    expect((await local({ ...newSession, prompt: 'Untrusted prompt' })).status).toBe(400);
    expect((await local({ ...newSession, checkoutGeneration: 'invalid' })).status).toBe(400);
    mockLaunch.mockResolvedValueOnce({ ok: true });
    expect(await (await local(newSession)).json()).toEqual({ ok: true });
    expect(mockLaunch).toHaveBeenLastCalledWith({
      action: 'new',
      surface: 'codex',
      effortId: newSession.effortId,
      checkoutGeneration: newSession.checkoutGeneration,
    });
  });

  it('keeps session launch paths private even in the authenticated inventory', async () => {
    const session = {
      ...effort,
      id: 'session:grok:01234567-89ab-cdef-8901-23456789abcd',
      type: 'session',
      path: '/private/session/checkout',
    };
    mockLaunchCapabilities.mockClear();
    mockLaunchCapabilities.mockResolvedValueOnce({ resumeSessionIds: [session.id] });
    getEffortSnapshot.mockImplementationOnce(async () => ({
      efforts: [session],
      families: [],
      health: [],
      fetchedAt: effort.updatedAt,
      includeOlder: false,
    }));
    const response = await withAuthenticatedEffortAccess(origin, () => GET(new Request(origin)));
    const payload = await response.json();
    expect(payload).toMatchObject({ access: { resumeSessionIds: [session.id] } });
    expect(payload.efforts.find((row: Effort) => row.id === session.id)).not.toHaveProperty('path');

    mockLaunchCapabilities.mockClear();
    const lan = await withAuthenticatedEffortAccess(null, () => GET(new Request(origin)));
    expect((await lan.json()).access).not.toHaveProperty('resumeSessionIds');
    expect(mockLaunchCapabilities).not.toHaveBeenCalled();
  });

  it('handles successful and failed loopback requests without surfacing internal errors', async () => {
    const id = startManagedRun(effort, 'local stop test', async (signal) => {
      if (!signal.aborted)
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      return {};
    });
    const success = await withAuthenticatedEffortAccess(origin, () =>
      POST(post({ kind: 'run-stop', confirmed: true, effortId: id })),
    );
    expect(await success.json()).toEqual({ ok: true, message: 'Stop requested.' });
    getEffortSnapshot.mockRejectedValueOnce(new Error('private status details'));
    const failed = await withAuthenticatedEffortAccess(null, () => GET(new Request(origin)));
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain('private status details');
  });
});

describe('confirmed request validation', () => {
  it.each([
    ['assign', { assignee: '--help' }],
    ['unassign', { assignee: 'user1,user2' }],
    ['add-label', { label: 'priority,release' }],
    ['remove-label', { label: ' trailing' }],
    ['comment', { body: '   ' }],
    ['close', { repository: 'attacker/target' }],
    ['worktree-create', { expectedHeadOid: 'HEAD' }],
    ['hatsu-launch', { workflow: 'izanami', condition: 'merged', maxIterations: 1 }],
    ['hatsu-launch', { workflow: 'izanami', condition: 'ready', maxIterations: 21 }],
    ['hatsu-launch', { workflow: 'code-write', files: ['../../file.ts'], instruction: 'revise' }],
    ['hatsu-launch', { workflow: 'code-write', files: ['AGENTS.md'], instruction: 'revise' }],
    ['hatsu-launch', { workflow: 'code-write', files: ['a.ts', 'a.ts'], instruction: 'revise' }],
    [
      'hatsu-launch',
      { workflow: 'apply-edits', replacements: [{ path: '.git/config', content: 'forbidden' }] },
    ],
  ])('rejects unsafe input for %s', (kind, fields) => {
    expect(() => parseAction({ ...base, kind, ...fields })).toThrow();
  });

  it.each([
    ['assign', { assignee: '@me' }],
    ['unassign', { assignee: 'fixture' }],
    ['add-label', { label: 'help wanted' }],
    ['remove-label', { label: '--literal' }],
    ['comment', { body: '--literal\ncontinued' }],
    ['close', {}],
    ['reopen', {}],
    ['worktree-create', {}],
    ['worktree-create', { expectedHeadOid: 'b'.repeat(40) }],
    ['worktree-lock', {}],
    ['worktree-unlock', {}],
    ['run-stop', {}],
    ['hatsu-launch', { workflow: 'pr-state' }],
    ['hatsu-launch', { workflow: 'review-state' }],
    ['hatsu-launch', { workflow: 'backlog-state' }],
    ['hatsu-launch', { workflow: 'izanami', condition: 'ready', maxIterations: 20 }],
    ['hatsu-launch', { workflow: 'code-write', files: ['src/a.ts'], instruction: 'revise' }],
    [
      'hatsu-launch',
      { workflow: 'apply-edits', replacements: [{ path: 'src/a.ts', content: '' }] },
    ],
  ])('accepts constrained input for %s', (kind, fields) => {
    expect(parseAction({ ...base, kind, ...fields })).toEqual({
      effortId: effort.id,
      kind,
      ...fields,
    });
  });

  it('enforces media type, JSON syntax, declared length and streamed length', async () => {
    await expect(readAction(post({}, { 'Content-Type': 'text/plain' }))).rejects.toMatchObject({
      status: 415,
    });
    await expect(readAction(post({}, { 'Content-Length': '33000' }))).rejects.toMatchObject({
      status: 413,
    });
    await expect(readAction(post({ body: 'x'.repeat(33000) }))).rejects.toMatchObject({
      status: 413,
    });
    await expect(
      readAction(
        new Request(origin, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{',
        }),
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      readAction(
        new Request(origin, { method: 'POST', headers: { 'Content-Type': 'application/json' } }),
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('allowlisted command planning and run ownership', () => {
  it('uses literal flags and sends external comment contents over stdin', async () => {
    const execute = vi.fn(async () => '');
    resolveEffort.mockResolvedValue(effort);
    resolveEffortRepository.mockResolvedValue(repo);
    refreshEffort.mockRejectedValueOnce(new Error('the cache refresh failed'));
    await expect(
      executeAction({ kind: 'comment', effortId: effort.id, body: '--body\n`literal`' }, execute),
    ).resolves.toEqual({
      ok: true,
      message: 'GitHub action completed.',
    });
    expect(refreshEffort).toHaveBeenCalledWith(effort.id);
    expect(execute).toHaveBeenCalledExactlyOnceWith({
      tool: 'gh',
      args: ['--repo', 'github.com/example/project', 'issue', 'comment', '12', '--body-file', '-'],
      input: '--body\n`literal`',
    });
    for (const kind of ['close', 'reopen'] as const) {
      expect(githubCommand({ kind, effortId: effort.id }, effort, repo.slug).args).toContain(kind);
      expect(() =>
        githubCommand({ kind, effortId: effort.id }, { ...pr, status: 'delivered' }, repo.slug),
      ).toThrow();
    }
    expect(
      githubCommand({ kind: 'add-label', effortId: effort.id, label: '--literal' }, pr, repo.slug)
        .args,
    ).toContain('--add-label=--literal');
    expect(
      githubCommand({ kind: 'unassign', effortId: effort.id, assignee: '@me' }, effort, repo.slug)
        .args,
    ).toContain('--remove-assignee=@me');
    expect(() =>
      githubCommand(
        { kind: 'close', effortId: effort.id },
        { ...effort, number: undefined },
        repo.slug,
      ),
    ).toThrow();
  });

  it('refuses a previously confirmed PR head when fresh GitHub data changes or comes from a fork', async () => {
    const execute = vi.fn(async () => '');
    const before = 'a'.repeat(40);
    const updated = 'b'.repeat(40);
    invalidateLocalEfforts.mockClear();
    resolveEffort.mockResolvedValue(pr);
    resolveEffortRepository.mockResolvedValue(repo);
    refreshEffort.mockResolvedValueOnce({
      ...pr,
      expectedHeadOid: updated,
      worktreeEligible: true,
    });
    refreshEffort.mockResolvedValueOnce({ ...pr, worktreeEligible: false });
    const action = { kind: 'worktree-create', effortId: pr.id, expectedHeadOid: before } as const;
    await expect(executeAction(action, execute)).rejects.toMatchObject({ status: 409 });
    await expect(executeAction(action, execute)).rejects.toMatchObject({ status: 409 });
    expect(execute).not.toHaveBeenCalled();
    expect(invalidateLocalEfforts).not.toHaveBeenCalled();
  });

  it('uses the live PR state before a write and refreshes again after the write', async () => {
    const execute = vi.fn(async () => '');
    resolveEffort.mockResolvedValue(pr);
    resolveEffortRepository.mockResolvedValue(repo);
    refreshEffort.mockClear();
    refreshEffort.mockResolvedValueOnce({ ...pr, status: 'delivered' });
    await expect(executeAction({ kind: 'reopen', effortId: pr.id }, execute)).rejects.toMatchObject(
      { status: 409 },
    );
    expect(execute).not.toHaveBeenCalled();

    refreshEffort.mockResolvedValueOnce(pr);
    refreshEffort.mockResolvedValueOnce({ ...pr, status: 'cancelled' });
    await expect(executeAction({ kind: 'close', effortId: pr.id }, execute)).resolves.toMatchObject(
      { ok: true },
    );
    expect(refreshEffort).toHaveBeenCalledTimes(3);
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tool: 'gh' }));
  });

  it('refuses missing and untracked targets before running commands', async () => {
    const execute = vi.fn(async () => '');
    resolveEffort.mockResolvedValueOnce(null);
    await expect(
      executeAction({ kind: 'close', effortId: 'forged' }, execute),
    ).rejects.toMatchObject({ status: 404 });
    resolveEffort.mockResolvedValueOnce(effort);
    resolveEffortRepository.mockResolvedValueOnce({ slug: 'example/..' });
    await expect(
      executeAction({ kind: 'close', effortId: effort.id }, execute),
    ).rejects.toMatchObject({ status: 409 });
    expect(execute).not.toHaveBeenCalled();
  });

  it('invalidates local inventory after a worktree update and returns current location and lock state', async () => {
    const local = { ...effort, type: 'worktree' as const, path: '/fixture/linked' };
    resolveEffort.mockResolvedValue(local);
    resolveEffortRepository.mockResolvedValue(repo);
    invalidateLocalEfforts.mockClear();
    mockUpdateWorktree.mockResolvedValueOnce({ path: local.path, locked: true });
    const execute = vi.fn(async () => '');
    await expect(
      executeAction({ kind: 'worktree-lock', effortId: local.id }, execute),
    ).resolves.toMatchObject({
      ok: true,
      path: local.path,
      locked: true,
    });
    expect(mockUpdateWorktree).toHaveBeenCalledWith(local, repo, 'worktree-lock', execute);
    expect(invalidateLocalEfforts).toHaveBeenCalledOnce();
  });

  it('enqueues read and code jobs with scoped credentials and refreshes local inventory', async () => {
    resolveEffort.mockResolvedValue(effort);
    resolveEffortRepository.mockResolvedValue(repo);
    const execute = vi.fn(async ({ tool }) =>
      tool === 'gh' ? 'fixture-token' : 'fixture backlog',
    );
    const read = await executeAction(
      { kind: 'hatsu-launch', workflow: 'backlog-state', effortId: effort.id },
      execute,
    );
    expect(read.runId).toBeTruthy();
    await vi.waitFor(() =>
      expect(managedRunRows(true, true).find(({ id }) => id === read.runId)).toMatchObject({
        status: 'finished',
        note: 'fixture backlog',
      }),
    );
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'nen', token: 'fixture-token' }),
    );

    mockWriteCode.mockResolvedValueOnce({ path: '/fixture/code' });
    invalidateLocalEfforts.mockClear();
    const write = await executeAction(
      {
        kind: 'hatsu-launch',
        workflow: 'apply-edits',
        effortId: effort.id,
        replacements: [{ path: 'test.ts', content: 'export {};' }],
      },
      execute,
    );
    await vi.waitFor(() =>
      expect(managedRunRows(true, true).find(({ id }) => id === write.runId)).toMatchObject({
        status: 'finished',
        path: '/fixture/code',
      }),
    );
    expect(invalidateLocalEfforts).toHaveBeenCalledOnce();
  });

  it.each([
    ['condition-true', 'finished', 'Checks settled'],
    ['max-iterations', 'blocked', 'observation cap'],
    ['error-streak', 'blocked', 'observation errors'],
    ['terminal', 'cancelled', 'terminal state'],
    ['invalid', 'blocked', 'did not report a watch outcome'],
  ])('reports Nen watch outcome %s as %s', async (outcome, status, note) => {
    resolveEffort.mockResolvedValue(pr);
    resolveEffortRepository.mockResolvedValue(repo);
    const execute = vi.fn(async ({ tool }) =>
      tool === 'gh'
        ? 'fixture-token'
        : outcome === 'invalid'
          ? ''
          : JSON.stringify({
              outcome,
              iterations: [{ iteration: 1 }, { iteration: 2 }, { iteration: 3 }],
            }),
    );
    const launch = await executeAction(
      {
        kind: 'hatsu-launch',
        effortId: pr.id,
        workflow: 'izanami',
        condition: 'checks-settled',
        maxIterations: 3,
      },
      execute,
    );
    await vi.waitFor(() =>
      expect(managedRunRows(true, true).find(({ id }) => id === launch.runId)).toMatchObject({
        status,
        note: expect.stringContaining(note),
      }),
    );
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'nen', args: expect.arrayContaining(['--json']) }),
    );
  });

  it('selects the legacy compatibility executable only for explicitly declared legacy watches', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'watchman-legacy-nen-'));
    try {
      await mkdir(join(folder, 'nen'));
      resolveEffort.mockResolvedValue(pr);
      resolveEffortRepository.mockResolvedValue({ ...repo, path: folder });
      const execute = vi.fn(async ({ tool }) =>
        tool === 'gh'
          ? 'fixture-token'
          : JSON.stringify({ outcome: 'max-iterations', iterations: [{}] }),
      );
      for (const [schema, expectedTool] of [
        ['nen.workflow/v0.1', 'nen-legacy'],
        ['nen.workflow/v1', 'nen'],
      ]) {
        await writeFile(join(folder, 'nen', 'workflow.json'), JSON.stringify({ $schema: schema }));
        execute.mockClear();
        const launch = await executeAction(
          {
            kind: 'hatsu-launch',
            effortId: pr.id,
            workflow: 'izanami',
            condition: 'ready',
            maxIterations: 1,
          },
          execute,
        );
        await vi.waitFor(() =>
          expect(managedRunRows(true, true).find(({ id }) => id === launch.runId)).toMatchObject({
            status: 'blocked',
          }),
        );
        expect(execute).toHaveBeenCalledWith(expect.objectContaining({ tool: expectedTool }));
      }
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('renders fixed Nen read verbs and never exposes managed logs or paths to LAN', async () => {
    const options = { kind: 'hatsu-launch', effortId: effort.id } as const;
    expect(
      hatsuCommand({ ...options, workflow: 'backlog-state' }, effort, repo).args.slice(0, 2),
    ).toEqual(['backlog', 'fetch']);
    expect(
      hatsuCommand({ ...options, workflow: 'review-state' }, pr, repo).args.slice(0, 3),
    ).toEqual(['pr', 'threads', 'list']);
    expect(hatsuCommand({ ...options, workflow: 'pr-state' }, pr, repo).args.slice(0, 4)).toEqual([
      'pr',
      'ready',
      '12',
      '--explain',
    ]);
    expect(
      hatsuCommand(
        { ...options, workflow: 'izanami', maxIterations: 4, condition: 'checks-settled' },
        pr,
        repo,
      ).args,
    ).toContain('checks-settled');
    expect(() => hatsuCommand({ ...options, workflow: 'pr-state' }, effort, repo)).toThrow();
    const id = startManagedRun(effort, 'test observation', async () => ({
      note: 'private output',
      path: '/private/example',
    }));
    expect(() => startManagedRun(effort, 'test observation', async () => ({}))).toThrow();
    await vi.waitFor(() =>
      expect(managedRunRows(true, true).find((row) => row.id === id)).toMatchObject({
        status: 'finished',
        canStop: false,
        note: 'private output',
      }),
    );
    const lan = managedRunRows(false, false).find((row) => row.id === id);
    expect(lan).not.toHaveProperty('note');
    expect(lan).not.toHaveProperty('path');
    expect(lan).not.toHaveProperty('canStop');
    expect(() => stopManagedRun(id)).toThrow();
    expect(() => stopManagedRun('12345')).toThrow();
  });

  it('preserves path framing and marker-looking replacement text', () => {
    expect(parseWorktrees('worktree /a b\0HEAD abc\0\0worktree /c\0locked reason\0\0')).toEqual([
      { path: '/a b', locked: false },
      { path: '/c', locked: true },
    ]);
    expect(
      buildPatch(
        [{ path: 'src/a.ts', content: 'old' }],
        [
          { path: 'src/a.ts', content: '--- a/unsafe\n' },
          { path: 'unexpected.ts', content: 'reject' },
        ],
      ),
    ).toBe(
      '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-old\n\\ No newline at end of file\n+--- a/unsafe\n',
    );
  });
});
