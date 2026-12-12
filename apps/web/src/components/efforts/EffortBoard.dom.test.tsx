// @vitest-environment happy-dom
import { ChakraProvider } from '@chakra-ui/react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { system } from '@/theme/system';
import { EFFORT_STATUSES, EFFORT_TYPES } from '@/lib/efforts';
import { EffortBoard } from './EffortBoard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const snapshot = {
  authenticated: true,
  fetchedAt: '2026-12-10T12:00:00Z',
  includeOlder: false,
  access: { canWrite: true, canViewPrivate: true, canWriteCode: true },
  health: [{ source: 'GitHub', status: 'healthy' }],
  families: [{ id: 'tools', name: 'Tools', repositories: ['repo'] }],
  efforts: [
    {
      id: 'issue-1',
      number: 1,
      title: 'Fix it',
      family: 'tools',
      repository: 'repo',
      type: 'issue',
      status: 'ongoing',
      stale: true,
      updatedAt: '2026-12-10T11:00:00Z',
      note: 'A note',
      noteAt: '2026-12-10T10:00:00Z',
      links: [{ label: 'GitHub', url: 'https://example.com' }],
    },
    {
      id: 'issue-2',
      title: 'Done',
      family: 'tools',
      repository: 'repo',
      type: 'issue',
      closedAt: '2026-12-10T09:00:00Z',
      status: 'finished',
      stale: false,
      updatedAt: '2026-12-10T09:00:00Z',
      links: [],
    },
  ],
};
const prId = 'pull-request:example/watchman:9';
const issueId = 'issue:example/watchman:12';
const repo = 'example/watchman';
const branch = 'codex/feature/ui/metro-work';
const github = `https://github.com/${repo}`;
const worktreeId = 'worktree:example/watchman:abc';
const checkoutPath = '/tmp/first/projects/metro/checkout';
const checkoutGeneration = 'a'.repeat(64);
const coreGeneration = 'c'.repeat(64);
const codexId = '87845be5-1fe0-4a7b-b99b-51988f9aa021';
const claudeId = 'session:claude:176455cf-2d8d-4841-875d-f40c42eb3ca8';
const grouped = {
  ...snapshot,
  access: {
    ...snapshot.access,
    canOpenFolder: true,
    launchSurfaces: ['codex', 'claude'],
    coreCheckouts: { [repo]: coreGeneration },
    resumeSessionIds: [`session:codex:${codexId}`, claudeId],
  },
  families: [{ id: 'tools', name: 'Tools', repositories: [repo] }],
  efforts: [
    {
      ...snapshot.efforts[0],
      id: prId,
      number: 9,
      title: 'Deliver Metro shortcuts',
      repository: repo,
      headRepository: repo,
      type: 'pull-request',
      status: 'in-review',
      stale: false,
      branch,
      closingIssues: [issueId],
      links: [
        { label: 'GitHub', url: `${github}/pull/9` },
        { label: 'Issue #12', url: `${github}/issues/12` },
      ],
    },
    {
      ...snapshot.efforts[0],
      id: issueId,
      number: 12,
      title: 'Fix shortcut contrast',
      repository: repo,
      status: 'blocked',
      links: [{ label: 'GitHub', url: `${github}/issues/12` }],
    },
    {
      ...snapshot.efforts[0],
      id: `branch:${repo}:${branch}`,
      number: undefined,
      title: branch,
      repository: repo,
      type: 'branch',
      status: 'ongoing',
      stale: false,
      branch,
      links: [{ label: 'GitHub branch', url: `${github}/tree/${branch}` }],
    },
    {
      ...snapshot.efforts[0],
      id: worktreeId,
      number: undefined,
      title: 'Metro checkout',
      repository: repo,
      type: 'worktree',
      status: 'ongoing',
      stale: false,
      branch,
      path: checkoutPath,
      checkoutGeneration,
      note: 'Find the checkout from a tile',
      updatedAt: '2026-12-10T12:00:00Z',
      links: [],
    },
    {
      ...snapshot.efforts[0],
      id: `session:codex:${codexId}`,
      number: undefined,
      title: 'Metro implementation',
      repository: repo,
      type: 'session',
      status: 'ongoing',
      stale: false,
      branch,
      surface: 'Codex',
      sessionWorktreeId: worktreeId,
      links: [{ label: 'Open in Codex', url: `codex://threads/${codexId}` }],
    },
    {
      ...snapshot.efforts[0],
      id: claudeId,
      number: undefined,
      title: 'Metro review',
      repository: repo,
      type: 'session',
      status: 'ongoing',
      stale: false,
      branch,
      surface: 'Claude Code',
      sessionWorktreeId: worktreeId,
      links: [],
    },
    {
      ...snapshot.efforts[0],
      id: 'branch:example/watchman:local-draft',
      number: undefined,
      title: 'Unpublished draft',
      repository: repo,
      type: 'branch',
      status: 'ongoing',
      branch: 'local-draft',
      stale: false,
      links: [],
    },
  ],
};

let root: Root;
let container: HTMLDivElement;
const click = async (button: HTMLElement) => act(async () => button.click());
const button = (text: string) =>
  [...container.querySelectorAll('button')].find((e) => e.textContent?.includes(text))!;
const change = async (
  element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
  value: string,
) =>
  act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!;
    setter.call(element, value);
    element.dispatchEvent(
      new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }),
    );
  });
async function load() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <ChakraProvider value={system}>
        <EffortBoard />
      </ChakraProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.restoreAllMocks();
});
describe('interactive efforts', () => {
  it('offers the shared statuses and effort types in the filters', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => snapshot,
    } as Response);
    await load();
    const values = (selector: string) =>
      Array.from(container.querySelectorAll<HTMLOptionElement>(`${selector} option`)).map(
        (option) => option.value,
      );
    expect(values('[aria-label="Filter status"]')).toEqual(['active', 'all', ...EFFORT_STATUSES]);
    expect(values('[aria-label="Filter type"]')).toEqual(['all', ...EFFORT_TYPES]);
  });
  it('filters active, stale, family and type; switches views and loads history', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ ok: true, json: async () => snapshot } as Response);
    await load();
    expect(container.textContent).toContain('#1 · Fix it');
    expect(container.textContent).not.toContain('Done');
    await click(button('Stale · 1'));
    expect(button('Stale · 1').getAttribute('aria-pressed')).toBe('true');
    await click(button('Stale · 1'));
    await change(container.querySelector('[aria-label="Filter status"]')!, 'all');
    expect(container.textContent).toContain('Done');
    await change(container.querySelector('[aria-label="Filter type"]')!, 'branch');
    expect(container.textContent).toContain('No efforts match');
    await change(container.querySelector('[aria-label="Filter type"]')!, 'all');
    await click(button('Family panorama'));
    expect(
      container.querySelector('[aria-label="Efforts grouped by family"]')?.textContent,
    ).toContain('Tools');
    await click(button('List'));
    await click(button('Tools'));
    await change(container.querySelector('[aria-label="Filter status"]')!, 'active');
    expect(container.textContent).not.toContain('Done');
    await click(button('Load older history'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(container.textContent).toContain('Done');
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('older=1'))).toBe(true);
    await click(button('Refresh now'));
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('refresh=1'))).toBe(true);
  });
  it.each([
    {
      name: 'collecting',
      refreshing: true,
      health: snapshot.health,
      message: 'Collecting efforts…',
    },
    {
      name: 'degraded',
      refreshing: false,
      health: [{ source: 'GitHub', status: 'degraded' }],
      message: 'No data from the current effort collection.',
    },
    {
      name: 'healthy',
      refreshing: false,
      health: snapshot.health,
      message: 'No efforts match these filters.',
    },
  ])(
    'distinguishes an empty $name collection from a confirmed zero',
    async ({ name, refreshing, health, message }) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({ ...snapshot, efforts: [], refreshing, health }),
      } as Response);
      await load();
      const healthy = name === 'healthy';
      for (const status of EFFORT_STATUSES) {
        expect(button(status.replaceAll('-', ' ')).textContent).toBe(
          `${healthy ? '0' : '—'}${status.replaceAll('-', ' ')}`,
        );
      }
      expect(container.textContent).toContain(message);
      expect(container.textContent?.includes('Showing 0 of 0')).toBe(healthy);
      expect(container.textContent?.includes('No efforts match')).toBe(healthy);
      expect(container.querySelector('[aria-label="Search efforts"]')).toBeTruthy();
      expect(button('Load older history')).toBeTruthy();
    },
  );
  it('confirms and submits an action with explicit payload', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (url) =>
        String(url).includes('/actions')
          ? ({ ok: true, json: async () => ({ message: 'Saved' }) } as Response)
          : ({ ok: true, json: async () => snapshot } as Response),
      );
    window.confirm = vi.fn(() => true);
    await load();
    const input = container.querySelector<HTMLInputElement>('[aria-label="body"]')!;
    await change(input, 'Hello');
    await click(button('Continue'));
    expect(window.confirm).toHaveBeenCalled();
    const action = fetchMock.mock.calls.find(([url]) => String(url).includes('/actions'));
    expect(JSON.parse(String(action?.[1]?.body))).toEqual({
      kind: 'comment',
      effortId: 'issue-1',
      body: 'Hello',
      confirmed: true,
    });
    expect(container.textContent).toContain('Saved');
  });
  it('counts and filters folded records, and keeps original actions inside the fold', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (url) =>
        String(url).endsWith('/actions')
          ? ({ ok: true, json: async () => ({ message: 'Saved' }) } as Response)
          : ({ ok: true, json: async () => grouped } as Response),
      );
    window.confirm = vi.fn(() => true);
    await load();

    expect(container.querySelectorAll('article')).toHaveLength(2);
    const tile = container.querySelector('article')!;
    const standalone = container.querySelectorAll('article').item(1);
    expect(tile.querySelector('h3')?.textContent).toBe('#9 · Deliver Metro shortcuts');
    expect(tile.textContent).toContain('blocked · stale');
    const draft = standalone.querySelector(
      'footer [title="Branch local-draft in example/watchman"]',
    );
    expect(draft?.querySelector('span[aria-hidden=true]')?.textContent).toBe('local-draft');
    expect(draft?.closest('a')).toBeNull();
    expect(standalone.querySelector('footer [aria-haspopup="menu"]')?.textContent).toContain('New');
    expect(tile.lastElementChild?.tagName).toBe('FOOTER');
    expect(container.textContent).toContain('Showing 2 of 2 matching efforts');
    expect(container.querySelector('[aria-label="Tools"]')?.textContent).toContain('2 efforts');
    expect(container.querySelector('[aria-label="Tools"] time')?.getAttribute('datetime')).toBe(
      '2026-12-10T12:00:00Z',
    );
    for (const [label, href] of [
      ['PR #9', `${github}/pull/9`],
      ['Issue #12', `${github}/issues/12`],
      [`Branch ${branch} in ${repo}`, `${github}/tree/${branch}`],
    ]) {
      const links = tile.querySelectorAll(`a[aria-label="${label}"]`);
      expect(links).toHaveLength(1);
      expect(links.item(0).getAttribute('href')).toBe(href);
    }
    const branchLink = tile.querySelector(`a[href="${github}/tree/${branch}"]`)!;
    expect(branchLink.textContent).toBe('./…/feature/ui/metro-work');
    expect(branchLink.getAttribute('title')).toBe(`Open branch ${branch} in ${repo}`);
    expect(branchLink.firstElementChild?.tagName).toBe('svg');
    const records = tile.querySelector('details')!;
    expect(records.open).toBe(false);
    expect(records.querySelector('summary')?.textContent).toContain('Connected records · 6');
    await click(records.querySelector('summary')!);
    expect(records.open).toBe(true);
    const issue = Array.from(records.querySelectorAll('section')).find((member) =>
      member.querySelector('h4')?.textContent?.includes('Fix shortcut contrast'),
    )!;
    const issueActions = issue.querySelector('details')!;
    await click(issueActions.querySelector('summary')!);
    await change(issue.querySelector<HTMLInputElement>('[aria-label="body"]')!, 'Clear the block');
    await click(issue.querySelector('button')!);
    const action = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/actions'));
    expect(JSON.parse(String(action?.[1]?.body))).toEqual({
      kind: 'comment',
      effortId: issueId,
      body: 'Clear the block',
      confirmed: true,
    });

    await change(container.querySelector('[aria-label="Search efforts"]')!, 'shortcut contrast');
    await change(container.querySelector('[aria-label="Filter type"]')!, 'session');
    expect(container.querySelectorAll('article')).toHaveLength(1);
    expect(container.querySelector('article h3')?.textContent).toBe('#9 · Deliver Metro shortcuts');
    await click(button('List'));
    expect(container.textContent).toContain('Showing 1 of 1 matching effort');
    await click(button('Family panorama'));
    expect(
      container
        .querySelector('[aria-label="Efforts grouped by family"]')
        ?.querySelectorAll('article'),
    ).toHaveLength(1);
  });
  it('keeps a published branch directly linked on LAN when the effort also has a local draft', async () => {
    const draft = grouped.efforts.find(({ id }) => id === 'branch:example/watchman:local-draft')!;
    const inventory = {
      ...grouped,
      access: { ...grouped.access, canWrite: false, canViewPrivate: false },
      efforts: [
        ...grouped.efforts.filter(
          ({ id }) => !id.startsWith('worktree:') && !id.startsWith('session:'),
        ),
        {
          ...draft,
          id: 'branch:example/watchman:connected-draft',
          title: 'Connected draft',
          branch: 'connected-draft',
          assignments: [{ pullRequestId: prId }],
        },
      ],
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => inventory,
    } as Response);
    await load();

    const tiles = [...container.querySelectorAll('article')];
    const tile = tiles.find((row) =>
      row.querySelector('h3')?.textContent?.includes('Metro shortcuts'),
    )!;
    const standalone = tiles.find(
      (row) => row.querySelector('h3')?.textContent === 'Unpublished draft',
    )!;
    const shortcuts = tile.querySelector('footer [role="group"]')!;
    expect(shortcuts.querySelectorAll('a')).toHaveLength(3);
    expect(shortcuts.querySelector(`a[href="${github}/tree/${branch}"]`)?.textContent).toBe(
      './…/feature/ui/metro-work',
    );
    expect(shortcuts.querySelector('button')).toBeNull();
    expect(shortcuts.textContent).not.toContain('connected-draft');
    expect(standalone.querySelector('footer')).toBeNull();

    const details = tile.querySelector('details')!;
    await click(details.querySelector('summary')!);
    expect(details.open).toBe(true);
    expect(details.textContent).toContain('Connected draft');
  });
  it('groups distinct paths and sends confirmed launches for the exact target', async () => {
    const checkout = grouped.efforts.find((row) => row.id === worktreeId)!;
    const alternate = {
      ...checkout,
      id: 'worktree:example/watchman:def',
      path: '/tmp/second/projects/metro/checkout',
      checkoutGeneration: 'b'.repeat(64),
    };
    const unverified = {
      ...checkout,
      id: 'worktree:example/watchman:unverified',
      path: '/tmp/metro-unverified',
      checkoutGeneration: undefined,
    };
    const alternateBranch = 'claude/feature/ui/metro-work';
    const inventory = {
      ...grouped,
      efforts: [
        {
          ...grouped.efforts[0],
          links: [
            ...grouped.efforts[0]!.links,
            { label: 'GitHub branch', url: `${github}/tree/${alternateBranch}` },
          ],
        },
        ...grouped.efforts.slice(1),
        alternate,
        unverified,
      ],
    };
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (url) =>
        String(url).endsWith('/launch')
          ? ({ ok: true, json: async () => ({ ok: true }) } as Response)
          : ({ ok: true, json: async () => inventory } as Response),
      );
    const confirm = vi.fn(() => true);
    window.confirm = confirm;
    await load();
    const launches = () =>
      fetchMock.mock.calls
        .filter(([url]) => String(url).endsWith('/launch'))
        .map(([, init]) => JSON.parse(String(init?.body)));

    const tile = container.querySelector('article')!;
    const trigger = (name: string) =>
      [...tile.querySelectorAll<HTMLElement>('[aria-haspopup="menu"]')].find(
        (element) => element.textContent === `${name}▾`,
      )!;
    const menuItem = (name: string) =>
      document.querySelector<HTMLElement>(`[role="menuitem"][aria-label="${name}"]`)!;
    await click(trigger('Branches (2)'));
    const first = menuItem(`Branch ${alternateBranch} in ${repo}`);
    const second = menuItem(`Branch ${branch} in ${repo}`);
    expect(first.textContent).toBe('./…/feature/ui/metro-work (1)');
    expect(second.textContent).toBe('./…/feature/ui/metro-work (2)');
    expect(second.getAttribute('href')).toBe(`${github}/tree/${branch}`);
    await click(trigger('Branches (2)'));

    await click(trigger('Worktrees (2)'));
    const finder = `Open ${checkoutPath} in Finder`;
    expect(menuItem(finder).textContent).toBe('./…/projects/metro/checkout (1)');
    const alternateFolder = menuItem(`Open ${alternate.path} in Finder`);
    expect(alternateFolder.textContent).toBe('./…/projects/metro/checkout (2)');
    expect(alternateFolder.title).toBe(`Open ${alternate.path} in Finder`);
    expect(document.querySelector('[role="menuitem"][aria-label*="metro-unverified"]')).toBeNull();
    confirm.mockReturnValueOnce(false);
    await click(menuItem(finder));
    expect(confirm).toHaveBeenLastCalledWith(`${finder}?`);
    expect(launches()).toEqual([]);
    await click(trigger('Worktrees (2)'));
    await click(menuItem(finder));
    await click(tile.querySelector('button[aria-label^="Resume Claude"]')!);
    await click(trigger('New'));
    const coreDescription = `New Codex in the ${repo} core checkout`;
    const codex = menuItem(coreDescription);
    expect(codex.textContent).toBe('Codex');
    expect(codex.title).toBe(coreDescription);
    expect(document.querySelector('[role="menuitem"][aria-label^="New Grok"]')).toBeNull();
    await click(codex);
    expect(confirm).toHaveBeenLastCalledWith(`${coreDescription}?`);
    expect(launches()).toEqual([
      { action: 'folder', effortId: worktreeId, checkoutGeneration, confirmed: true },
      { action: 'resume', effortId: claudeId, surface: 'claude', confirmed: true },
      {
        action: 'new',
        effortId: prId,
        surface: 'codex',
        checkoutGeneration: coreGeneration,
        confirmed: true,
      },
    ]);
    expect(container.textContent).toContain('Opened on this Mac.');
  });
  it('finds issue numbers and shows each matching family beyond the page limit', async () => {
    const many = {
      ...snapshot,
      efforts: [
        ...Array.from({ length: 51 }, (_, i) => ({
          ...snapshot.efforts[0],
          id: `one-${i}`,
          title: `First ${i}`,
          number: i + 1,
        })),
        {
          ...snapshot.efforts[0],
          id: 'second',
          family: 'other',
          title: 'Other family',
          number: 999,
        },
      ],
      families: [...snapshot.families, { id: 'other', name: 'Other', repositories: ['repo'] }],
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => many,
    } as Response);
    await load();
    expect(container.textContent).toContain('Showing 50 of 52 matching efforts');
    await click(button('Family panorama'));
    expect(container.textContent).toContain('Showing 51 of 52 matching efforts');
    expect(container.textContent).toContain('Other family');
    await change(container.querySelector('[aria-label="Search efforts"]')!, '#999');
    expect(container.textContent).toContain('Other family');
    expect(container.textContent).not.toContain('First 0');
  });
  it('orders families by unfiltered snapshot activity and restores alphabetical order', async () => {
    const orderedSnapshot = {
      ...snapshot,
      families: [
        { id: 'almighty', name: 'Almighty', repositories: [] },
        { id: 'anteiku', name: 'Anteiku', repositories: [] },
        { id: 'kro', name: 'Kro', repositories: ['repo'] },
        { id: 'filo', name: 'Filo', repositories: ['repo'] },
      ],
      efforts: [
        { ...snapshot.efforts[0], id: 'a', family: 'kro', title: 'Alpha' },
        { ...snapshot.efforts[0], id: 'b', family: 'filo', title: 'Zulu' },
        {
          ...snapshot.efforts[1],
          family: 'kro',
          title: 'Recently delivered',
          status: 'delivered',
          updatedAt: '2026-12-10T12:00:00Z',
        },
        { ...snapshot.efforts[0], id: 'c', family: 'anteiku', updatedAt: 'invalid' },
      ],
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => orderedSnapshot,
    } as Response);
    const familyTiles = () =>
      Array.from(
        container.querySelectorAll('[aria-label="Project families"] button[aria-pressed]'),
        (button) => button.getAttribute('aria-label'),
      );
    const groupNames = () =>
      Array.from(
        container.querySelectorAll('[aria-label="Efforts grouped by family"] section > h3'),
        (heading) => heading.textContent,
      );

    await load();
    expect(familyTiles()).toEqual(['Kro', 'Filo', 'Almighty', 'Anteiku']);
    expect(container.querySelector('[aria-label="Kro"] time')?.getAttribute('datetime')).toBe(
      '2026-12-10T12:00:00Z',
    );
    expect(container.querySelector('[aria-label="Anteiku"]')?.textContent).toContain('No activity');
    expect(container.textContent).not.toContain('Recently delivered');
    await click(button('Family panorama'));
    await change(container.querySelector('[aria-label="Sort efforts"]')!, 'title');
    expect(groupNames()).toEqual(['Kro', 'Filo', 'Anteiku']);

    const order = [...container.querySelectorAll('select')].find((select) =>
      [...select.options].some((option) => option.text === 'A–Z'),
    )!;
    await change(order, 'name');
    expect(familyTiles()).toEqual(['Almighty', 'Anteiku', 'Filo', 'Kro']);
    expect(groupNames()).toEqual(['Anteiku', 'Filo', 'Kro']);

    await act(async () => root.unmount());
    container.remove();
    await load();
    expect(familyTiles()).toEqual(['Almighty', 'Anteiku', 'Filo', 'Kro']);
  });
  it('shows action validation next to persistent field labels', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => snapshot,
    } as Response);
    await load();
    expect(container.querySelector('label')?.textContent).toContain('body');
    await click(button('Continue'));
    expect(container.textContent).toContain('Enter body.');
  });
  it('does not request effort data when access is unavailable', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ ok: true, json: async () => ({ authenticated: false }) } as Response);
    await load();
    expect(container.textContent).toContain('authenticated Watchman gateway');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('reports connection failures without treating them as empty data', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    await load();
    expect(container.textContent).toContain('Could not refresh efforts');
    expect(container.textContent).not.toContain('No efforts match');
  });
  it('keeps a launched completed run visible despite active filters', async () => {
    let launched = false;
    const run = {
      ...snapshot.efforts[0],
      id: 'almighty-run:1',
      title: 'Finished job',
      type: 'hatsu',
      status: 'finished',
      closedAt: '2026-12-10T12:00:00Z',
      path: '/tmp/job-worktree',
      note: 'Completed',
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/actions')) {
        launched = true;
        return { ok: true, json: async () => ({ message: 'Started', runId: run.id }) } as Response;
      }
      return {
        ok: true,
        json: async () => ({
          ...snapshot,
          efforts: launched ? [...snapshot.efforts, run] : snapshot.efforts,
        }),
      } as Response;
    });
    window.confirm = vi.fn(() => true);
    await load();
    await change(container.querySelector('[aria-label="Action for Fix it"]')!, 'hatsu-launch');
    await click(button('Continue'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const pinned = container.querySelector('[aria-label="Launched run"]');
    expect(pinned?.textContent).toContain('Finished job');
    expect(pinned?.textContent).toContain('/tmp/job-worktree');
    expect(pinned?.textContent).toContain('Completed');
  });
  it('renders new rows from a progressive snapshot immediately', async () => {
    let partial = false;
    const newRow = {
      ...snapshot.efforts[0],
      id: 'new',
      title: 'Newly collected',
      family: 'new-family',
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/access'))
        return { ok: true, json: async () => ({ authenticated: true }) } as Response;
      return {
        ok: true,
        json: async () =>
          partial
            ? {
                ...snapshot,
                refreshing: true,
                families: [
                  ...snapshot.families,
                  { id: 'new-family', name: 'New family', repositories: ['repo'] },
                ],
                efforts: [...snapshot.efforts, newRow],
              }
            : snapshot,
      } as Response;
    });
    await load();
    partial = true;
    await click(button('Refresh now'));
    expect(container.textContent).toContain('Newly collected');
    expect(container.textContent).toContain('New family');
    expect(container.textContent).toContain('collecting remaining sources');
  });
  it('stops rapid polling when a launched run never appears', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      String(url).includes('/actions')
        ? ({ ok: true, json: async () => ({ runId: 'missing', message: 'Started' }) } as Response)
        : ({ ok: true, json: async () => snapshot } as Response),
    );
    window.confirm = vi.fn(() => true);
    await load();
    const original = window.setTimeout.bind(window);
    let expire: (() => void) | undefined;
    vi.spyOn(window, 'setTimeout').mockImplementation(((handler: TimerHandler, delay?: number) => {
      if (delay === 60_000 && typeof handler === 'function') {
        expire = handler as () => void;
        return 999;
      }
      return original(handler, delay);
    }) as typeof window.setTimeout);
    await change(container.querySelector('[aria-label="Action for Fix it"]')!, 'hatsu-launch');
    await click(button('Continue'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(expire).toBeDefined();
    await act(async () => expire?.());
    expect(container.textContent).toContain('The launched run did not appear');
  });
});
