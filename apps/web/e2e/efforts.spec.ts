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
