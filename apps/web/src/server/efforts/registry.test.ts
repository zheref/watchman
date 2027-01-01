import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { assembleRegistry, githubCatalog, localCatalog, readConfig, repoSlug } from './registry';
import { boundedText, below, redactedText, type EffortCommand } from './runtime';

describe('effort registry and sanitization', () => {
  it('matches product families, tool repositories and future product names and prioritizes explicit overrides', () => {
    const config = readConfig(
      {
        WATCHMAN_EFFORT_OVERRIDES: JSON.stringify({
          families: {
            lab: { name: 'Lab', repositories: ['acme/Aux', 'zheref/watchman', '../bad'] },
          },
        }),
      },
      '/home/owner',
    );
    const registry = assembleRegistry(
      config,
      [
        { slug: 'zheref/AnteikuViewer' },
        { slug: 'zheref/KroDesktop' },
        { slug: 'elsewhere/filo' },
        { slug: 'zheref/watchman', defaultBranch: 'trunk' },
      ],
      [
        { slug: 'zheref/watchman', path: '/home/owner/Code/Other/wt' },
        { slug: 'zheref/watchman', path: '/home/owner/Code/Next/watchman' },
      ],
    );
    expect(registry.families.find(({ id }) => id === 'bankai')?.repositories).toContain(
      'zheref/nen',
    );
    expect(registry.families.find(({ id }) => id === 'anteiku')?.repositories).toContain(
      'zheref/AnteikuViewer',
    );
    expect(registry.families.find(({ id }) => id === 'kro')?.repositories).toContain(
      'zheref/KroDesktop',
    );
    expect(registry.repositories.find(({ slug }) => slug === 'zheref/watchman')).toEqual({
      slug: 'zheref/watchman',
      family: 'lab',
      path: '/home/owner/Code/Next/watchman',
      defaultBranch: 'trunk',
    });
    expect(registry.repositories.some(({ slug }) => slug === 'elsewhere/filo')).toBe(false);
    expect(config.root).toBe('/home/owner/Code');
    expect(readConfig({ WATCHMAN_EFFORT_OVERRIDES: 'broken' }).invalidOverrides).toBe(true);
    expect(readConfig({ WATCHMAN_EFFORT_OVERRIDES: '[]' }).invalidOverrides).toBe(true);
  });

  it('recognizes only trusted GitHub remotes', () => {
    expect(repoSlug('git@github.com:org/repo.git\n')).toBe('org/repo');
    expect(repoSlug('https://github.com/org/repo/')).toBe('org/repo');
    expect(repoSlug('ssh://git@github.com/org/repo.git')).toBe('org/repo');
    expect(repoSlug('https://github.com.host.example/org/repo')).toBeUndefined();
    expect(repoSlug('/local/test')).toBeUndefined();
  });

  it('reads paginated repository discovery and fails an incomplete catalog', async () => {
    const run = vi.fn<EffortCommand>().mockResolvedValue(
      JSON.stringify([
        {
          data: {
            viewer: {
              repositories: {
                nodes: [{ nameWithOwner: 'org/repo', defaultBranchRef: { name: 'trunk' } }],
              },
            },
          },
        },
        { data: { viewer: { repositories: { nodes: [{ nameWithOwner: 'org/other' }] } } } },
      ]),
    );
    expect(await githubCatalog(run)).toEqual([
      { slug: 'org/repo', defaultBranch: 'trunk' },
      { slug: 'org/other', defaultBranch: undefined },
    ]);
    expect(run.mock.calls[0]?.[1]).toContain('--paginate');
    run.mockResolvedValue('[{"errors":[{}]}]');
    await expect(githubCatalog(run)).rejects.toThrow('incomplete');
  });

  it('scans only repository roots and returns only GitHub origins', async () => {
    const home = await mkdtemp(join(tmpdir(), 'efforts-home-'));
    try {
      const root = join(home, 'Code', 'Web', 'watchman');
      await mkdir(join(root, '.git'), { recursive: true });
      await mkdir(join(root, 'nested', '.git'), { recursive: true });
      await mkdir(join(home, 'Code', 'node_modules', 'ignored', '.git'), { recursive: true });
      const run = vi.fn<EffortCommand>().mockResolvedValue('git@github.com:example/watchman.git');
      expect(await localCatalog(join(home, 'Code'), run)).toEqual([
        { slug: 'example/watchman', path: root },
      ]);
      expect(run).toHaveBeenCalledTimes(1);
      run.mockRejectedValue(new Error('no origin'));
      expect(await localCatalog(join(home, 'Code'), run)).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('bounds reads and strips known secrets before trimming text', async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'efforts-runtime-')));
    try {
      const file = join(home, 'log');
      await writeFile(file, `first\n${'long'.repeat(100)}\nlast\n`);
      expect(await boundedText(file, 48)).toBe('');
      expect(await boundedText(file, 48, true)).toBe('first\nlast\n');
      expect(below(home, `${home}2/log`)).toBe(false);
      expect(below(home, file)).toBe(true);
      expect(redactedText('ghp_0123456789abcdef token="hidden value" /Users/user/private')).toBe(
        '[redacted] token=[redacted] [local path]',
      );
      expect(redactedText(' https://user:pass@host  Bearer xyz ')).toBe(
        '[redacted]@host [redacted]',
      );
      expect(redactedText(null)).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
