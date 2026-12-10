import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Effort } from '@/lib/efforts';
import { codeWriteConfigured, writeCode } from './code-write';
import { runCommand, type ExecuteCommand } from './commands';
import { updateWorktree, verifiedLocalRepository, worktreeDestination } from './worktrees';

let home: string;
let checkout: string;
let repository: { slug: string; path: string; defaultBranch: string };
let issue: Effort;
const signal = () => new AbortController().signal;
const origin = 'https://github.com/fixture/repo.git';

async function git(args: string[], path = checkout): Promise<string> {
  return runCommand({ tool: 'git', args: ['-C', path, ...args] });
}

beforeEach(async () => {
  const temp = await mkdtemp(join(tmpdir(), 'watchman-writer-'));
  home = await import('node:fs/promises').then(({ realpath }) => realpath(temp));
  checkout = join(home, 'source');
  await mkdir(checkout);
  vi.stubEnv('HOME', home);
  vi.stubEnv('WATCHMAN_OPENAI_MODEL', '');
  await git(['init', '-b', 'main']);
  await git(['remote', 'add', 'origin', origin]);
  await writeFile(join(checkout, 'file.ts'), 'export const old = 1;\n');
  await writeFile(join(checkout, 'empty.ts'), '');
  await git(['add', '.']);
  await git([
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.test',
    'commit',
    '-m',
    'fixture',
  ]);
  await git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  await git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
  repository = { slug: 'fixture/repo', path: checkout, defaultBranch: 'main' };
  issue = {
    id: 'issue',
    type: 'issue',
    number: 7,
    title: 'Fixture issue',
    repository: repository.slug,
    family: 'fixture',
    status: 'pending',
    stale: false,
    updatedAt: '2026-12-10T00:00:00Z',
    links: [],
  };
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

describe('isolated working-copy controls', () => {
  it('checks out only a local branch and changes locks on a linked checkout', async () => {
    await git(['branch', 'feature/test']);
    const branch = { ...issue, type: 'branch' as const, branch: 'feature/test' };
    await updateWorktree(branch, repository, 'worktree-create');
    const path = await worktreeDestination(repository.slug, branch.branch);
    expect(await readFile(join(path, 'file.ts'), 'utf8')).toContain('old');
    const worktree = { ...branch, type: 'worktree' as const, path };
    await updateWorktree(worktree, repository, 'worktree-lock');
    expect(await git(['worktree', 'list', '--porcelain'])).toContain('locked');
    await updateWorktree(worktree, repository, 'worktree-lock');
    await updateWorktree(worktree, repository, 'worktree-unlock');
    expect(await git(['worktree', 'list', '--porcelain'])).not.toContain('locked');
  });

  it('refuses a changed origin, the primary checkout, unregistered paths and unknown branches', async () => {
    await expect(
      verifiedLocalRepository({ slug: repository.slug }, runCommand),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      verifiedLocalRepository({ ...repository, slug: 'other/repo' }, runCommand),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      updateWorktree({ ...issue, type: 'worktree', path: checkout }, repository, 'worktree-lock'),
    ).rejects.toMatchObject({ status: 409 });
    await expect(updateWorktree(issue, repository, 'worktree-lock')).rejects.toMatchObject({
      status: 409,
    });
    await expect(updateWorktree(issue, repository, 'worktree-create')).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      updateWorktree(
        { ...issue, type: 'branch', branch: 'missing' },
        repository,
        'worktree-create',
      ),
    ).rejects.toMatchObject({ status: 502 });
  });

  it('requires the exact PR commit and pins the linked checkout in detached HEAD', async () => {
    await git(['branch', 'pr-branch']);
    const head = (await git(['rev-parse', 'refs/heads/pr-branch'])).trim();
    const pr = {
      ...issue,
      type: 'pull-request' as const,
      branch: 'pr-branch',
      worktreeEligible: true,
      expectedHeadOid: head,
    };
    await expect(
      updateWorktree({ ...pr, expectedHeadOid: 'a'.repeat(40) }, repository, 'worktree-create'),
    ).rejects.toThrow('no longer matches');
    await expect(
      updateWorktree({ ...pr, worktreeEligible: false }, repository, 'worktree-create'),
    ).rejects.toThrow('no longer matches');
    const path = await worktreeDestination(repository.slug, 'pr-branch@' + head);
    await expect(updateWorktree(pr, repository, 'worktree-create')).resolves.toEqual({
      path,
      locked: false,
    });
    expect((await git(['rev-parse', 'HEAD'], path)).trim()).toBe(head);
    await expect(git(['symbolic-ref', '-q', 'HEAD'], path)).rejects.toMatchObject({ status: 502 });
  });

  it('refuses checkout before running a configured executable filter', async () => {
    await git(['config', '--local', 'filter.fixture.smudge', '/usr/bin/false']);
    await git(['branch', 'filtered']);
    const branch = { ...issue, type: 'branch' as const, branch: 'filtered' };
    await expect(updateWorktree(branch, repository, 'worktree-create')).rejects.toThrow(
      'executable Git filters',
    );
  });

  it('applies confirmed complete replacements in a separate working copy without a model', async () => {
    expect(codeWriteConfigured()).toBe(false);
    const result = await writeCode(
      {
        kind: 'hatsu-launch',
        workflow: 'apply-edits',
        effortId: issue.id,
        replacements: [
          { path: 'file.ts', content: 'export const replacement = 2;' },
          { path: 'empty.ts', content: 'export {};\n' },
        ],
      },
      issue,
      repository,
      runCommand,
      signal(),
    );
    expect(result.path).toBeTruthy();
    expect(await readFile(join(result.path!, 'file.ts'), 'utf8')).toBe(
      'export const replacement = 2;',
    );
    expect(await readFile(join(result.path!, 'empty.ts'), 'utf8')).toBe('export {};\n');
    expect(await readFile(join(checkout, 'file.ts'), 'utf8')).toBe('export const old = 1;\n');
    expect((await git(['status', '--porcelain=v1'], result.path)).trim().split('\n')).toHaveLength(
      2,
    );
    expect(await git(['rev-parse', 'HEAD'], result.path)).toEqual(await git(['rev-parse', 'HEAD']));
  });

  it('rejects unknown source and skips worktree creation when the replacement matches', async () => {
    const action = { kind: 'hatsu-launch', workflow: 'apply-edits', effortId: issue.id } as const;
    await expect(
      writeCode(
        { ...action, replacements: [{ path: 'missing.ts', content: 'x' }] },
        issue,
        repository,
        runCommand,
        signal(),
      ),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      writeCode(
        { ...action, replacements: [{ path: 'empty.ts', content: '' }] },
        issue,
        repository,
        runCommand,
        signal(),
      ),
    ).resolves.toEqual({ note: 'There are no changes to apply.' });
  });
});

describe('coding model broker', () => {
  const action = {
    kind: 'hatsu-launch',
    workflow: 'code-write',
    effortId: 'issue',
    instruction: 'Change the const',
    files: ['file.ts'],
  } as const;
  const accepted = { ...action, files: [...action.files] };
  const chat = (value: unknown) =>
    new Response(
      JSON.stringify({
        status: 'completed',
        output: [
          { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(value) }] },
        ],
      }),
    );
  const withKeychain = vi.fn<ExecuteCommand>((command) => {
    if (command.tool === 'security') return Promise.resolve('synthetic-api-key');
    return runCommand(command);
  });
  const configure = () => {
    vi.stubEnv('WATCHMAN_OPENAI_MODEL', 'synthetic-model');
  };

  it('uses one tool-free fixed-endpoint request and applies only selected content', async () => {
    configure();
    const fetchMock = vi.fn(async () =>
      chat({ edits: [{ path: 'file.ts', content: 'export const updated = 9;\n' }] }),
    );
    vi.stubGlobal('fetch', fetchMock);
    expect(codeWriteConfigured()).toBe(true);
    const result = await writeCode(accepted, issue, repository, withKeychain, signal());
    expect(await readFile(join(result.path!, 'file.ts'), 'utf8')).toContain('updated');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const request = JSON.parse(String(init.body));
    expect(url).toBe('https://api.openai.com/v1/responses');
    expect(request.tools).toEqual([]);
    expect(request.store).toBe(false);
    expect(request.input).toContain('file.ts');
    expect(request.input).not.toContain('empty.ts');
    expect(request.input).not.toContain('synthetic-api-key');
    expect(withKeychain).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: 'security',
        args: expect.arrayContaining(['find-generic-password', 'dev.zheref.watchman.openai']),
      }),
    );
    expect(request.input).not.toContain(checkout);
  });

  it.each([
    [{ edits: [{ path: '../escape.ts', content: 'x' }] }, 'outside'],
    [{ edits: [{ path: 'file.ts', content: 'a\0b' }] }, 'outside'],
    [{ edits: [{ path: 'file.ts', content: 7 }] }, 'invalid file'],
    [{ edits: [{ path: 'file.ts', content: 'x'.repeat(96_001) }] }, 'size limit'],
  ])('rejects provider edits before opening a worktree', async (answer, message) => {
    configure();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => chat(answer)),
    );
    await expect(writeCode(accepted, issue, repository, withKeychain, signal())).rejects.toThrow(
      message,
    );
    expect(await git(['worktree', 'list'])).not.toContain('almighty');
  });

  it('fails safely when optional model config or a provider response is unavailable', async () => {
    await expect(
      writeCode(accepted, issue, repository, withKeychain, signal()),
    ).rejects.toMatchObject({ status: 503 });
    configure();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 401 })),
    );
    await expect(
      writeCode(accepted, issue, repository, withKeychain, signal()),
    ).rejects.toMatchObject({ status: 502 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ status: 'incomplete' }))),
    );
    await expect(writeCode(accepted, issue, repository, withKeychain, signal())).rejects.toThrow(
      'complete result',
    );
  });
});

describe('CLI process limits', () => {
  it('fails closed for missing or unverified legacy executables', async () => {
    await expect(runCommand({ tool: 'nen-legacy', args: [] })).rejects.toThrow(
      'verified cached binary is unavailable',
    );
    const cache = join(home, '.cache', 'nen', 'zheref_nen', 'v0.30.0');
    await mkdir(cache, { recursive: true });
    const binary = join(cache, 'nen-' + process.platform + '-' + process.arch);
    await writeFile(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    await expect(runCommand({ tool: 'nen-legacy', args: ['--version'] })).rejects.toThrow(
      'verified cached binary is unavailable',
    );
  });

  it('bounds execution, handles spawn failure and uses literal stdin', async () => {
    const bin = join(home, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'gh'), '#!/bin/sh\n/bin/cat\nexit 1\n');
    await writeFile(join(bin, 'nen'), '#!/bin/sh\nexec /bin/sleep 3\n');
    await chmod(join(bin, 'gh'), 0o700);
    await chmod(join(bin, 'nen'), 0o700);
    vi.stubEnv('PATH', bin);
    await expect(
      runCommand({ tool: 'gh', args: [], input: '--literal', normalExitCodes: [1] }),
    ).resolves.toBe('--literal');
    await expect(runCommand({ tool: 'gh', args: [], input: '--literal' })).rejects.toMatchObject({
      status: 502,
    });
    await expect(runCommand({ tool: 'nen', args: [], timeoutMs: 20 })).rejects.toHaveProperty(
      'name',
      'TimeoutError',
    );
    await expect(runCommand({ tool: 'git', args: [] })).rejects.toMatchObject({ status: 503 });
    await expect(
      runCommand({ tool: 'gh', args: [], signal: AbortSignal.abort() }),
    ).rejects.toHaveProperty('name', 'AbortError');
  });
});
