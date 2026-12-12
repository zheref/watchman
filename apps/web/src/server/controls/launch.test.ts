import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LaunchSurface } from '@/lib/controls';
import type { Effort } from '@/lib/efforts';
import type { ExecuteCommand } from './commands';
import { checkoutGeneration } from '@/server/efforts/checkout-generation';
import {
  launchCapabilities,
  launchEffort,
  launchPlans,
  parseEffortLaunch,
  verifiedLaunchCheckout,
} from './launch';

const { mockExec, mockHome, mockGit, resolveEffort, resolveEffortRepository } = vi.hoisted(() => ({
  mockExec: vi.fn(),
  mockHome: vi.fn(),
  mockGit: vi.fn<ExecuteCommand>(),
  resolveEffort: vi.fn(),
  resolveEffortRepository: vi.fn(),
}));
vi.mock('node:child_process', async (original) => {
  const { promisify } = await import('node:util');
  return {
    ...(await original<typeof import('node:child_process')>()),
    execFile: Object.assign(vi.fn(), {
      [promisify.custom]: mockExec,
    }),
  };
});
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: mockHome,
}));
vi.mock('./commands', async (original) => ({
  ...(await original<typeof import('./commands')>()),
  runCommand: mockGit,
}));
vi.mock('@/server/efforts', () => ({ resolveEffort, resolveEffortRepository }));

const id = '01234567-89ab-cdef-8901-23456789abcd';
const worktreeId = 'worktree:example/watchman:' + 'a'.repeat(32);
const generation = 'b'.repeat(64);
const path = "/example/Feature 'quoted' worktree";
const launchers = {
  canOpenFolder: true,
  cli: { codex: '/cli/codex', claude: '/cli/claude', grok: '/cli/grok', antigravity: '/cli/agy' },
  codexApp: '/Applications/ChatGPT.app',
  claudeDesktop: true,
};

describe('shortcut launch plans', () => {
  it.each([
    ['codex', 'resume', '/cli/codex'],
    ['claude', '--resume', '/cli/claude'],
    ['grok', '--resume', '/cli/grok'],
    ['antigravity', '--conversation', '/cli/agy'],
  ] as const)('resumes the exact %s UUID in Terminal when needed', (surface, flag, executable) => {
    const [terminal] = launchPlans(
      { action: 'resume', surface, effortId: `session:${surface}:${id}` },
      { ...launchers, codexApp: undefined, claudeDesktop: false },
      path,
    );
    expect(terminal?.program).toBe('/usr/bin/osascript');
    expect(terminal?.args[1]).toContain('quoted form of (item i of launchArgs)');
    expect(terminal?.args[1]).not.toContain(path);
    expect(terminal?.args.slice(2)).toEqual([path, executable, flag, id]);
  });

  it('prefers an exact native session when supported and uses Finder for folders', () => {
    const resume = (surface: LaunchSurface, checkout?: string) =>
      launchPlans(
        { action: 'resume', surface, effortId: `session:${surface}:${id}` },
        launchers,
        checkout,
      );
    expect(resume('codex')).toEqual([
      {
        program: '/usr/bin/open',
        args: ['-a', '/Applications/ChatGPT.app', 'codex://threads/' + id],
      },
    ]);
    expect(resume('claude', path)[0]).toEqual({
      program: '/cli/claude',
      args: ['--desktop', '--resume', id],
      cwd: path,
    });
    expect(resume('claude', path)[1]?.program).toBe('/usr/bin/osascript');
    expect(resume('grok')).toEqual([]);
    expect(
      launchPlans(
        { action: 'folder', effortId: worktreeId, checkoutGeneration: generation },
        launchers,
        path,
      ),
    ).toEqual([{ program: '/usr/bin/open', args: ['-b', 'com.apple.finder', path] }]);
    const [created] = launchPlans(
      { action: 'new', surface: 'grok', effortId: worktreeId, checkoutGeneration: generation },
      launchers,
      path,
    );
    expect(created?.args.slice(2)).toEqual([path, '/cli/grok']);
  });

  it('rechecks a registered checkout, including primary sessions, and rejects reused or redirected paths', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'efforts-launch-'));
    const root = await realpath(temp);
    try {
      const checkout = join(root, 'watchman');
      await mkdir(join(checkout, '.git'), { recursive: true });
      const linked = join(root, 'redirected');
      await symlink(checkout, linked);
      const age = new Date(Date.now() + 1_000).toISOString();
      const session: Effort = {
        type: 'session',
        title: 'Grok session',
        repository: 'example/watchman',
        family: 'Almighty',
        id: 'session:grok:' + id,
        path: checkout,
        status: 'ongoing',
        stale: false,
        updatedAt: age,
        createdAt: age,
        links: [],
      };
      const execute = vi.fn<ExecuteCommand>(async ({ args }) => {
        if (args.includes('config')) return 'https://github.com/example/watchman.git\n';
        if (args.includes('worktree')) {
          return `worktree ${checkout}\0HEAD ${'a'.repeat(40)}\0branch refs/heads/main\0\0worktree ${linked}\0HEAD ${'b'.repeat(40)}\0\0`;
        }
        if (args.includes('--git-common-dir')) return join(checkout, '.git') + '\n';
        if (args.includes('--show-toplevel')) return checkout + '\n';
        throw new Error('Unexpected Git command');
      });
      const repo = { slug: session.repository, path: checkout };
      await expect(verifiedLaunchCheckout(session, repo, execute)).resolves.toBe(checkout);
      await expect(
        verifiedLaunchCheckout({ ...session, branch: 'other' }, repo, execute),
      ).rejects.toThrow('unavailable');
      await expect(
        verifiedLaunchCheckout({ ...session, path: linked }, repo, execute),
      ).rejects.toThrow('unavailable');
      await expect(
        verifiedLaunchCheckout({ ...session, createdAt: '2000-01-01' }, repo, execute),
      ).rejects.toThrow('unavailable');
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});

describe('macOS launch dispatch', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const head = 'd'.repeat(40);
  let home: string;
  let checkout: string;

  function session(surface: LaunchSurface): Effort {
    const at = new Date(Date.now() + 1_000).toISOString();
    return {
      type: 'session',
      title: 'Synthetic session',
      repository: 'example/watchman',
      family: 'Almighty',
      id: `session:${surface}:${id}`,
      path: checkout,
      status: 'ongoing',
      stale: false,
      updatedAt: at,
      createdAt: at,
      links: [],
    };
  }

  beforeEach(async () => {
    vi.resetAllMocks();
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    home = await realpath(await mkdtemp(join(tmpdir(), 'effort-launchers-')));
    checkout = join(home, 'watchman');
    mockHome.mockReturnValue(home);
    await mkdir(join(checkout, '.git'), { recursive: true });
    resolveEffortRepository.mockResolvedValue({ slug: 'example/watchman', path: checkout });
    mockGit.mockImplementation(async ({ args }) => {
      if (args.includes('config')) return 'https://github.com/example/watchman.git\n';
      if (args.includes('worktree'))
        return `worktree ${checkout}\0HEAD ${head}\0branch refs/heads/main\0\0`;
      if (args.includes('--git-common-dir')) return join(checkout, '.git') + '\n';
      if (args.includes('--absolute-git-dir'))
        return checkout + '\n' + join(checkout, '.git') + '\n';
      if (args.includes('--show-toplevel')) return checkout + '\n';
      throw new Error('Unexpected Git command');
    });
  });

  afterEach(async () => {
    Object.defineProperty(process, 'platform', platform);
    await rm(home, { recursive: true, force: true });
  });

  async function install(alias: string, target?: string) {
    const directory = join(home, '.local', 'bin');
    const binary = join(directory, alias);
    await mkdir(directory, { recursive: true });
    const executable = target ? join(home, target) : binary;
    if (target) await mkdir(join(executable, '..'), { recursive: true });
    await writeFile(executable, 'fixture');
    await chmod(executable, 0o700);
    if (target) await symlink(executable, binary);
    return binary;
  }

  it('discovers verified vendor binaries and resume capability without following an unrelated alias', async () => {
    await install('grok', '.grok/downloads/grok-fixture');
    await install('agy');
    await install('claude', 'different-checkout/claude');
    const codex = await install('codex');
    await chmod(codex, 0o702);
    mockExec.mockRejectedValue(new Error('No registered app'));
    const grok = session('grok');
    const agy = session('antigravity');
    const claude = session('claude');
    expect(await launchCapabilities([grok, agy, claude])).toEqual({
      canOpenFolder: true,
      launchSurfaces: ['grok', 'antigravity'],
      resumeSessionIds: [grok.id, agy.id],
    });
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    expect(await launchCapabilities([grok, agy])).toEqual({
      canOpenFolder: false,
      launchSurfaces: [],
      resumeSessionIds: [],
    });
  });

  it('opens a native Codex UUID and falls back to Terminal with the same ID if open fails', async () => {
    const executable = await install('codex');
    await mkdir(join(home, 'Applications', 'Codex.app'), { recursive: true });
    const effort = session('codex');
    resolveEffort.mockResolvedValue(effort);
    let failNative = false;
    mockExec.mockImplementation(async (program, args) => {
      if (program === '/usr/bin/plutil') {
        if (args[1] === 'CFBundleURLTypes') {
          return { stdout: JSON.stringify([{ CFBundleURLSchemes: ['codex'] }]) };
        }
        throw new Error('No desktop program');
      }
      if (program === '/usr/bin/open' && failNative) throw new Error('Could not open native');
      return { stdout: '' };
    });
    const action = { action: 'resume', surface: 'codex', effortId: effort.id } as const;
    await expect(launchEffort(action)).resolves.toEqual({ ok: true });
    expect(mockExec).toHaveBeenLastCalledWith(
      '/usr/bin/open',
      ['-a', expect.stringMatching(/(?:Codex|ChatGPT)\.app$/), 'codex://threads/' + id],
      expect.any(Object),
    );
    expect(mockGit).not.toHaveBeenCalled();
    failNative = true;
    await expect(launchEffort(action)).resolves.toEqual({ ok: true });
    expect(mockExec).toHaveBeenLastCalledWith(
      '/usr/bin/osascript',
      ['-e', expect.any(String), checkout, executable, 'resume', id],
      expect.any(Object),
    );
  });

  it('falls back from a compatible Claude Desktop handoff and reports sanitized launch failures', async () => {
    const executable = await install('claude', '.local/share/claude/versions/2.1.346');
    await mkdir(join(home, 'Applications', 'Claude.app'), { recursive: true });
    const effort = session('claude');
    resolveEffort.mockResolvedValue(effort);
    let failTerminal = false;
    mockExec.mockImplementation(async (program, args) => {
      if (program === '/usr/bin/plutil' && args[1] === 'CFBundleIdentifier')
        return { stdout: '"com.anthropic.claudefordesktop"' };
      if (program === '/usr/bin/osascript' && !failTerminal) return { stdout: '' };
      throw new Error('Private error details');
    });
    const action = { action: 'resume', surface: 'claude', effortId: effort.id } as const;
    await expect(launchEffort(action)).resolves.toEqual({ ok: true });
    expect(mockExec).toHaveBeenCalledWith(
      executable,
      ['--desktop', '--resume', id],
      expect.any(Object),
    );
    expect(mockExec).toHaveBeenLastCalledWith(
      '/usr/bin/osascript',
      ['-e', expect.any(String), checkout, executable, '--resume', id],
      expect.any(Object),
    );
    failTerminal = true;
    await expect(launchEffort(action)).rejects.toThrow('Could not open the shortcut');
    resolveEffort.mockResolvedValue(null);
    await expect(launchEffort(action)).rejects.toThrow(
      'selected session or checkout is unavailable',
    );
  });

  it.each([
    ['issue', 'issues'],
    ['pull-request', 'pull'],
  ] as const)(
    'opens an unsent Codex draft from the primary checkout for a %s',
    async (type, resource) => {
      const linked = join(home, 'Worktree for an unrelated checkout');
      await mkdir(linked);
      await writeFile(join(linked, '.git'), 'gitdir: registered');
      await mkdir(join(home, 'Applications', 'Codex.app'), { recursive: true });
      const effort: Effort = {
        ...session('codex'),
        id: type + ':example/watchman:42',
        type,
        path: undefined,
        number: 42,
        title: 'User content not included in the draft',
        note: 'Private session text',
      };
      resolveEffort.mockResolvedValue(effort);
      resolveEffortRepository.mockResolvedValue({ slug: 'Example/Watchman', path: linked });
      mockGit.mockImplementation(async ({ args }) => {
        if (args.includes('worktree')) {
          expect(args[1]).toBe(linked);
          return (
            'worktree ' +
            checkout +
            '\0HEAD ' +
            head +
            '\0branch refs/heads/main\0\0' +
            'worktree ' +
            linked +
            '\0HEAD ' +
            head +
            '\0branch refs/heads/a-linked-branch\0\0'
          );
        }
        expect(args[1]).toBe(checkout);
        if (args.includes('config')) return 'git@github.com:example/watchman.git\n';
        if (args.includes('--absolute-git-dir'))
          return checkout + '\n' + join(checkout, '.git') + '\n';
        throw new Error('Unexpected Git command');
      });
      mockExec.mockImplementation(async (program, args) => {
        if (program === '/usr/bin/plutil') {
          return args[1] === 'CFBundleURLTypes'
            ? { stdout: JSON.stringify([{ CFBundleURLSchemes: ['codex'] }]) }
            : { stdout: '"com.openai.codex"' };
        }
        return { stdout: '' };
      });
      expect(await launchCapabilities([effort])).toMatchObject({ launchSurfaces: ['codex'] });
      const action = parseEffortLaunch({
        action: 'new',
        effortId: effort.id,
        surface: 'codex',
        checkoutGeneration: await checkoutGeneration({ path: checkout, branch: 'main', head }),
        confirmed: true,
      });
      await expect(launchEffort(action)).resolves.toEqual({ ok: true });
      const [program, args] = mockExec.mock.lastCall!;
      expect(program).toBe('/usr/bin/open');
      expect(args.slice(0, 2)).toEqual(['-b', 'com.openai.codex']);
      const url = new URL(args[2]);
      expect(url.protocol + '//' + url.host + url.pathname).toBe('codex://threads/new');
      expect(Object.fromEntries(url.searchParams)).toEqual({
        path: checkout,
        prompt:
          'hatsu:ren Continue work on https://github.com/example/watchman/' + resource + '/42',
      });
    },
  );

  it('starts New from the primary directory even when the selected effort is a linked worktree', async () => {
    const executable = await install('grok');
    const linked = join(home, 'Linked effort');
    const effort: Effort = {
      ...session('grok'),
      type: 'worktree',
      id: worktreeId,
      path: linked,
      branch: 'codex/linked',
    };
    await mkdir(linked);
    await writeFile(join(linked, '.git'), 'gitdir: registered');
    const primaryGeneration = (await checkoutGeneration({ path: checkout, branch: 'main', head }))!;
    const linkedGeneration = (await checkoutGeneration({
      path: linked,
      branch: effort.branch,
      head,
    }))!;
    resolveEffort.mockResolvedValue(effort);
    mockExec.mockResolvedValue({ stdout: '' });
    const create = { action: 'new', effortId: effort.id, surface: 'grok' } as const;
    await expect(launchEffort({ ...create, checkoutGeneration: linkedGeneration })).rejects.toThrow(
      'core checkout is unavailable',
    );
    expect(mockExec.mock.calls.some(([program]) => program === '/usr/bin/osascript')).toBe(false);
    await expect(
      launchEffort({ ...create, checkoutGeneration: primaryGeneration }),
    ).resolves.toEqual({
      ok: true,
    });
    expect(mockExec).toHaveBeenLastCalledWith(
      '/usr/bin/osascript',
      ['-e', expect.any(String), checkout, executable],
      expect.any(Object),
    );
  });

  it('requires the exact generation for new sessions and folders, including recreated paths', async () => {
    const executable = await install('grok');
    const tree = { path: checkout, branch: 'main', head };
    const observed = (await checkoutGeneration(tree))!;
    const worktree = {
      ...session('grok'),
      type: 'worktree',
      id: worktreeId,
      branch: 'main',
      checkoutGeneration: observed,
    };
    resolveEffort.mockResolvedValue(worktree);
    mockExec.mockResolvedValue({ stdout: '' });

    const open = parseEffortLaunch({
      action: 'folder',
      effortId: worktreeId,
      checkoutGeneration: observed,
      confirmed: true,
    });
    const create = parseEffortLaunch({
      action: 'new',
      surface: 'grok',
      effortId: worktreeId,
      checkoutGeneration: observed,
      confirmed: true,
    });
    expect(() =>
      parseEffortLaunch({ action: 'folder', effortId: worktreeId, confirmed: true }),
    ).toThrow();
    await expect(launchEffort(open)).resolves.toEqual({ ok: true });
    expect(mockExec).toHaveBeenLastCalledWith(
      '/usr/bin/open',
      ['-b', 'com.apple.finder', checkout],
      expect.any(Object),
    );
    await expect(launchEffort(create)).resolves.toEqual({ ok: true });
    expect(mockExec).toHaveBeenLastCalledWith(
      '/usr/bin/osascript',
      ['-e', expect.any(String), checkout, executable],
      expect.any(Object),
    );

    const detached = { path: checkout, head };
    expect(await checkoutGeneration({ ...tree, head: id })).toBe(observed);
    expect(await checkoutGeneration({ ...detached, head: id })).not.toBe(
      await checkoutGeneration(detached),
    );
    await expect(
      launchEffort({ action: 'folder', effortId: worktreeId, checkoutGeneration: generation }),
    ).rejects.toThrow('checkout is unavailable');
    await rename(join(checkout, '.git'), join(checkout, 'old-git'));
    await mkdir(join(checkout, '.git'));
    mockExec.mockClear();
    await expect(launchEffort(create)).rejects.toThrow('checkout is unavailable');
    expect(mockExec.mock.calls.some(([program]) => program === '/usr/bin/osascript')).toBe(false);
  });
});
