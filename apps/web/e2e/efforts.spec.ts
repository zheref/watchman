import { expect, test } from '@playwright/test';

const snapshot = {
  authenticated: true,
  fetchedAt: '2026-12-10T12:00:00Z',
  includeOlder: false,
  access: { canWrite: false, canViewPrivate: false },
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
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'efforts' })).toBeVisible();
  await expect(page.getByText('GitHub: healthy')).toBeVisible();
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
  await expect(page.getByRole('heading', { name: 'dashboard', exact: true })).toBeVisible();
  await expect(page.getByText('Actions', { exact: true })).toHaveCount(0);
});

test('mobile panorama and history remain usable', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  let older = false;
  await page.route('**/api/efforts**', (route) => {
    older = route.request().url().includes('older=1');
    return route.fulfill({ json: { ...snapshot, includeOlder: older } });
  });
  await page.goto('/');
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
  await page.goto('/');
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
  await page.goto('/');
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
  await expect(review.locator('svg path').last()).toHaveAttribute('d', stalePath!);
  await expect(shell.locator('svg path').last()).not.toHaveAttribute('d', stalePath!);
  await staleFilter.click();
  await expect(staleFilter).toHaveAttribute('aria-pressed', 'true');
  await expect(shell).toHaveCount(0);
});
