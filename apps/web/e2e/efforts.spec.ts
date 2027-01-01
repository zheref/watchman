import { expect, test, type Locator } from '@playwright/test';

async function expectShortcutTarget(target: Locator) {
  await expect(target).toHaveCSS('cursor', 'default');
  const layout = await target.evaluate((node: HTMLElement) => ({
    width: node.offsetWidth,
    height: node.offsetHeight,
  }));
  expect(layout.width).toBeGreaterThanOrEqual(44);
  expect(layout.height).toBeGreaterThanOrEqual(44);
  // Allow WebKit's subpixel projection while waiting for menu animations to settle.
  await expect
    .poll(async () => (await target.boundingBox())?.width ?? 0)
    .toBeGreaterThanOrEqual(43.99);
  await expect
    .poll(async () => (await target.boundingBox())?.height ?? 0)
    .toBeGreaterThanOrEqual(43.99);
}

const snapshot = {
  authenticated: true,
  fetchedAt: '2026-12-10T12:00:00Z',
  includeOlder: false,
  access: { canViewPrivate: false },
  health: [{ source: 'GitHub', status: 'healthy' }],
  families: [{ id: 'tools', name: 'Tools', repositories: ['example/repo'] }],
  efforts: [
    {
      id: '1',
      title: 'Review the engine',
      family: 'tools',
      repository: 'example/repo',
      type: 'pull-request',
      status: 'in-review',
      stale: true,
      updatedAt: '2026-12-10T11:00:00Z',
      note: 'Latest update',
      links: [{ label: 'GitHub', url: 'https://example.com/pr/1' }],
    },
    {
      id: '2',
      title: 'Build the shell',
      family: 'tools',
      repository: 'example/repo',
      type: 'issue',
      status: 'ongoing',
      stale: false,
      updatedAt: '2026-12-10T10:00:00Z',
      links: [],
    },
  ],
};

test('effort panorama filters, sorts, and preserves dashboard access', async ({ page }) => {
  await page.route('**/api/efforts**', (route) => route.fulfill({ json: snapshot }));
  await page.goto('/efforts');
  await expect(page.getByRole('heading', { name: 'efforts' })).toBeVisible();
  await page.getByText('Source health', { exact: true }).click();
  await expect(page.getByText('GitHub · healthy')).toBeVisible();
  await expect(page.getByText('in review · stale')).toBeVisible();
  await page.getByRole('button', { name: /in review/ }).click();
  await expect(page.getByText('Review the engine')).toBeVisible();
  await expect(page.getByText('Build the shell')).toHaveCount(0);
  await page.getByRole('button', { name: /in review/ }).click();
  await page.getByLabel('Search efforts').fill('shell');
  await expect(page.getByText('Build the shell')).toBeVisible();
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await expect(page.getByRole('button', { name: 'List', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.getByRole('button', { name: 'Family panorama' }).click();
  await expect(page.getByLabel('Efforts grouped by family')).toContainText('Tools');
  await expect(page.getByText('Actions', { exact: true })).toHaveCount(0);
  const views = page.getByRole('navigation', { name: 'Dashboard views' });
  await views.getByRole('link', { name: 'start' }).click();
  await expect(page).toHaveURL('/');
  await views.getByRole('link', { name: 'efforts' }).click();
  await expect(page).toHaveURL('/efforts');
});

test('reset filters restores defaults and recovers from a zero-match search', async ({ page }) => {
  await page.route('**/api/efforts**', (route) => route.fulfill({ json: snapshot }));
  await page.goto('/efforts');
  await expect(page.getByText('Review the engine')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reset filters' })).toHaveCount(0);

  await page.getByLabel('Search efforts').fill('no-such-effort');
  await expect(page.getByText('No efforts match the current filters.')).toBeVisible();
  const resets = page.getByRole('button', { name: 'Reset filters' });
  await expect(resets).toHaveCount(2);
  await expect(resets.first()).toHaveAttribute('type', 'button');
  await resets.first().focus();
  await expect(resets.first()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Search efforts')).toHaveValue('');
  await expect(page.getByLabel('Filter status')).toHaveValue('active');
  await expect(page.getByLabel('Filter type')).toHaveValue('all');
  await expect(page.getByRole('button', { name: 'Stale · 1' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await expect(page.getByRole('button', { name: 'Tools' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await expect(page.getByText('Review the engine')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reset filters' })).toHaveCount(0);

  await page.getByLabel('Search efforts').fill('Review');
  await page.getByLabel('Filter status').selectOption('all');
  await page.getByLabel('Filter type').selectOption('pull-request');
  await page.getByRole('button', { name: 'Stale · 1' }).click();
  await page.getByRole('button', { name: 'Tools' }).click();
  await expect(page.getByRole('button', { name: 'Reset filters' })).toHaveCount(1);
  await page.getByRole('button', { name: 'Reset filters' }).click();
  await expect(page.getByLabel('Filter status')).toHaveValue('active');
  await expect(page.getByLabel('Filter type')).toHaveValue('all');
  await expect(page.getByRole('button', { name: 'Stale · 1' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await expect(page.getByRole('button', { name: 'Tools' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await expect(page.getByText('Review the engine')).toBeVisible();
  await expect(page.getByText('Build the shell')).toBeVisible();
});

test('mobile panorama and history remain usable', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  let older = false;
  await page.route('**/api/efforts**', (route) => {
    older = route.request().url().includes('older=1');
    return route.fulfill({ json: { ...snapshot, includeOlder: older } });
  });
  await page.goto('/efforts');
  await expect(page.getByText('Review the engine')).toBeVisible();
  await page.getByRole('button', { name: 'Load older history' }).click();
  await expect(page.getByRole('button', { name: 'Hide older history' })).toBeVisible();
  await expect.poll(() => older).toBe(true);
});

test('project families share the latest activity order and remember A–Z', async ({ page }) => {
  const board = {
    ...snapshot,
    families: [
      { id: 'anteiku', name: 'Anteiku', repositories: [] },
      { id: 'kro', name: 'Kro', repositories: ['example/repo'] },
      { id: 'filo', name: 'Filo', repositories: ['example/repo'] },
      { id: 'gymkai', name: 'GymKai', repositories: ['example/repo'] },
    ],
    efforts: [
      { ...snapshot.efforts[0], family: 'kro', title: 'Beta task' },
      { ...snapshot.efforts[1], family: 'filo', title: 'Zeta task' },
      { ...snapshot.efforts[1], id: '3', family: 'gymkai', title: 'Alpha task' },
      {
        ...snapshot.efforts[1],
        id: '4',
        family: 'gymkai',
        title: 'Recently delivered',
        status: 'delivered',
        updatedAt: '2026-12-10T12:00:00Z',
      },
      {
        ...snapshot.efforts[1],
        id: '5',
        family: 'filo',
        title: 'Another Filo task',
        updatedAt: '2026-12-10T11:00:00Z',
      },
    ],
  };
  await page.route('**/api/efforts**', (route) => route.fulfill({ json: board }));
  await page.goto('/efforts');
  const familyStrip = page.getByRole('region', { name: 'Project families' });
  const orderedTiles = async () =>
    familyStrip
      .locator('button[aria-pressed]')
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label')));
  const sort = page.getByRole('combobox', { name: 'Sort project families' });

  await expect(sort).toHaveValue('activity');
  // A closed effort sets GymKai's position, Filo wins the timestamp tie, Anteiku has no activity.
  await expect.poll(orderedTiles).toEqual(['GymKai', 'Filo', 'Kro', 'Anteiku']);
  await expect(familyStrip.getByRole('button', { name: 'GymKai' }).locator('time')).toHaveAttribute(
    'datetime',
    '2026-12-10T12:00:00Z',
  );
  await expect(familyStrip.getByRole('button', { name: 'Anteiku' })).toContainText('No activity');

  await page.getByRole('button', { name: 'Family panorama' }).click();
  const panorama = page.getByRole('region', { name: 'Efforts grouped by family' });
  const headings = panorama.getByRole('heading', { level: 3 }).filter({ has: page.locator('svg') });
  await expect(headings).toHaveText(['GymKai', 'Filo', 'Kro']);
  await expect(panorama.getByText('Recently delivered')).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Sort efforts' }).selectOption('title');
  await expect(headings).toHaveText(['GymKai', 'Filo', 'Kro']);
  await expect(
    panorama.getByRole('article').filter({ hasText: 'Filo' }).getByRole('heading'),
  ).toHaveText(['Another Filo task', 'Zeta task']);

  await sort.selectOption('name');
  await expect.poll(orderedTiles).toEqual(['Anteiku', 'Filo', 'GymKai', 'Kro']);
  await expect(headings).toHaveText(['Filo', 'GymKai', 'Kro']);
  await page.reload();
  await expect(sort).toHaveValue('name');
  await expect.poll(orderedTiles).toEqual(['Anteiku', 'Filo', 'GymKai', 'Kro']);
});

test('Metro glyphs preserve the effort labels and mark stale work independently', async ({
  page,
}) => {
  await page.route('**/api/efforts**', (route) => route.fulfill({ json: snapshot }));
  await page.goto('/efforts');
  const statusTiles = page.getByRole('button', {
    name: /^\d+ (pending|ongoing|blocked|in review|finished|delivered|cancelled)$/,
  });
  await expect(statusTiles).toHaveCount(7);
  const statusPaths = await statusTiles
    .locator('svg path')
    .evaluateAll((paths) => paths.map((path) => path.getAttribute('d')));
  expect(new Set(statusPaths).size).toBe(7);
  await expect(statusTiles.locator('svg[aria-hidden=true]')).toHaveCount(7);

  const staleFilter = page.getByRole('button', { name: 'Stale · 1' });
  const stalePath = await staleFilter.locator('svg path').getAttribute('d');
  const review = page.getByRole('article').filter({ hasText: 'Review the engine' });
  const shell = page.getByRole('article').filter({ hasText: 'Build the shell' });
  await expect(review.getByText('in review · stale')).toBeVisible();
  await expect(review.getByText('in review · stale').locator('svg path').last()).toHaveAttribute(
    'd',
    stalePath!,
  );
  await expect(shell.getByText('ongoing', { exact: true }).locator('svg path')).not.toHaveAttribute(
    'd',
    stalePath!,
  );
  await staleFilter.click();
  await expect(staleFilter).toHaveAttribute('aria-pressed', 'true');
  await expect(shell).toHaveCount(0);
});

const repo = 'example/repo';
const github = `https://github.com/${repo}`;
const issueId = `issue:${repo}:12`;
const branch = 'codex/feature/ui/metro';
const worktreeId = `worktree:${repo}:metro`;
const sessionId = 'session:claude:176455cf-2d8d-4841-875d-f40c42eb3ca8';

const linkedRows = [
  {
    ...snapshot.efforts[0],
    id: `pull-request:${repo}:9`,
    number: 9,
    branch,
    headRepository: repo,
    closingIssues: [issueId],
    links: [
      { label: 'GitHub', url: `${github}/pull/9` },
      { label: 'Issue #12', url: `${github}/issues/12` },
    ],
  },
  {
    ...snapshot.efforts[1],
    id: issueId,
    number: 12,
    status: 'blocked',
    links: [{ label: 'GitHub', url: `${github}/issues/12` }],
  },
  {
    ...snapshot.efforts[1],
    id: `branch:${repo}:${branch}`,
    type: 'branch',
    title: branch,
    branch,
    links: [{ label: 'GitHub branch', url: `${github}/tree/${branch}` }],
  },
];
const localRows = [
  {
    ...snapshot.efforts[1],
    id: worktreeId,
    title: 'Metro worktree',
    branch,
    path: '/tmp/metro',
    type: 'worktree',
  },
  {
    ...snapshot.efforts[1],
    id: `worktree:${repo}:metro-alternate`,
    title: 'Alternate Metro worktree',
    branch,
    path: '/tmp/metro-alternate',
    type: 'worktree',
  },
  {
    ...snapshot.efforts[1],
    id: sessionId,
    title: 'Metro implementation',
    branch,
    type: 'session',
    surface: 'Claude Code',
    sessionWorktreeId: worktreeId,
  },
];

test('LAN uses a single PR tile with direct GitHub shortcuts in every view', async ({ page }) => {
  await page.route('**/api/efforts**', (route) =>
    route.fulfill({ json: { ...snapshot, efforts: [...linkedRows, ...localRows] } }),
  );
  await page.goto('/efforts');
  const tiles = page.getByRole('article').filter({
    has: page.getByRole('heading', { name: '#9 · Review the engine' }),
  });
  await expect(tiles).toHaveCount(1);
  await expect(page.getByText('Showing 1 of 1 matching effort')).toBeVisible();
  await expect(tiles.getByText('blocked · stale')).toBeVisible();
  await expect(tiles.getByRole('link', { name: 'PR #9' })).toHaveAttribute(
    'href',
    `${github}/pull/9`,
  );
  await expect(tiles.getByRole('link', { name: 'Issue #12' })).toHaveAttribute(
    'href',
    `${github}/issues/12`,
  );
  const branchLink = tiles.getByRole('link', { name: `Branch ${branch} in ${repo}` });
  await expect(branchLink).toHaveAttribute('href', `${github}/tree/${branch}`);
  await expect(branchLink).toHaveText('./…/feature/ui/metro');
  await expectShortcutTarget(branchLink);
  await expect(branchLink).toHaveAttribute('title', `Open branch ${branch} in ${repo}`);
  const glyph = await branchLink.locator('svg').boundingBox();
  const name = await branchLink.locator('span').boundingBox();
  expect(glyph!.x + glyph!.width).toBeLessThan(name!.x);
  const shortcuts = tiles.getByRole('group', { name: 'Effort shortcuts' });
  await expect(shortcuts.getByRole('button')).toHaveCount(0);
  await expect(shortcuts.getByRole('link')).toHaveCount(3);
  await page.getByLabel('Search efforts').fill('Build the shell');
  await page.getByLabel('Filter type').selectOption('issue');
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await expect(tiles).toHaveCount(1);
  await page.getByRole('button', { name: 'Family panorama' }).click();
  await expect(page.getByLabel('Efforts grouped by family')).toContainText('1 of 1 effort');
  await expect(tiles).toHaveCount(1);
});

test('private panorama shows local detail with no write or launch controls', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const writes: string[] = [];
  page.on('request', (request) => {
    if (!['GET', 'HEAD'].includes(request.method())) writes.push(request.url());
  });
  await page.route('**/api/efforts**', (route) =>
    route.fulfill({
      json: {
        ...snapshot,
        access: { canViewPrivate: true },
        efforts: [...linkedRows, ...localRows],
      },
    }),
  );
  await page.goto('/efforts');
  await page.getByRole('button', { name: 'Family panorama' }).click();
  const tile = page.getByRole('article').filter({
    has: page.getByRole('heading', { name: '#9 · Review the engine' }),
  });
  const footer = tile.getByRole('group', { name: 'Effort shortcuts' });
  const connected = tile.locator('details').first();
  await expect(tile.locator('footer')).toHaveCount(1);
  await expect(footer.getByRole('button', { name: /Resume|New|Worktrees/ })).toHaveCount(0);
  await expect(footer.getByRole('link', { name: 'PR #9' })).toHaveAttribute(
    'href',
    `${github}/pull/9`,
  );

  await connected.locator('summary').first().click();
  await expect(connected.getByText('/tmp/metro', { exact: true })).toBeVisible();
  await expect(connected.getByRole('heading', { name: '#12 · Build the shell' })).toBeVisible();
  await expect(tile.getByText('Actions', { exact: true })).toHaveCount(0);
  await expect(tile.locator('select, textarea, input')).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('shortcut footers align at the bottoms of unequal tiles', async ({ page }) => {
  const rows = [
    { ...snapshot.efforts[0], note: 'A longer update on this effort. '.repeat(20) },
    snapshot.efforts[1],
  ].map((row, index) => ({
    ...row,
    links: [{ label: 'GitHub', url: `${github}/issues/${index + 1}` }],
  }));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.route('**/api/efforts**', (route) =>
    route.fulfill({ json: { ...snapshot, efforts: rows } }),
  );
  await page.goto('/efforts');
  const footers = page.getByRole('group', { name: 'Effort shortcuts' });
  await expect(footers).toHaveCount(2);
  const first = await footers.nth(0).boundingBox();
  const last = await footers.nth(1).boundingBox();
  expect(Math.abs(first!.y + first!.height - last!.y - last!.height)).toBeLessThan(1);
});
