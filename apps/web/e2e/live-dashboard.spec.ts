import { expect, test } from '@playwright/test';

const repo = 'example/repo';
const base = {
  family: 'tools',
  repository: repo,
  stale: false,
  updatedAt: '2026-12-10T11:00:00Z',
  links: [],
};
const snapshot = {
  authenticated: true,
  fetchedAt: '2026-12-10T12:00:00Z',
  includeOlder: false,
  access: {
    canWrite: false,
    canViewPrivate: false,
    canOpenFolder: false,
    launchSurfaces: [],
    resumeSessionIds: [],
  },
  health: [{ source: 'GitHub', status: 'healthy' }],
  families: [{ id: 'tools', name: 'Tools', repositories: [repo] }],
  efforts: [
    {
      ...base,
      id: `pull-request:${repo}:9`,
      type: 'pull-request',
      number: 9,
      title: 'Folded review',
      status: 'in-review',
      branch: 'codex/issue-12',
      headRepository: repo,
      closingIssues: [`issue:${repo}:12`],
      links: [{ label: 'GitHub', url: `https://github.com/${repo}/pull/9` }],
    },
    {
      ...base,
      id: `issue:${repo}:12`,
      type: 'issue',
      number: 12,
      title: 'Folded issue',
      status: 'blocked',
    },
    {
      ...base,
      id: `branch:${repo}:codex/issue-12`,
      type: 'branch',
      title: 'codex/issue-12',
      branch: 'codex/issue-12',
      status: 'ongoing',
    },
    {
      ...base,
      id: `pull-request:${repo}:16`,
      type: 'pull-request',
      title: 'Review separately',
      number: 16,
      status: 'in-review',
    },
    { ...base, id: `issue:${repo}:13`, type: 'issue', title: 'Blocked work', status: 'blocked' },
    {
      ...base,
      id: `issue:${repo}:14`,
      type: 'issue',
      title: 'Stale work',
      status: 'ongoing',
      stale: true,
    },
    {
      ...base,
      id: `pull-request:${repo}:15`,
      type: 'pull-request',
      title: 'Finished but unmerged',
      number: 15,
      status: 'finished',
    },
  ],
};

test.beforeEach(async ({ page }) => {
  await page.route('**/api/efforts**', (route) => route.fulfill({ json: snapshot }));
});

test('authenticated views use the folded live inventory, with private controls absent', async ({
  page,
}) => {
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Dashboard views' });
  await expect(nav.getByRole('link')).toHaveText([
    'start',
    'efforts',
    'attention',
    'flow',
    'spend',
    'metrics',
  ]);
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  await expect(page.getByRole('region', { name: 'Effort board' })).toHaveCount(0);
  await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
  for (const [tile, caption] of [
    ['attention', 'efforts need attention'],
    ['flow', 'active efforts'],
    ['metrics', 'tracked efforts'],
  ] as const) {
    await expect(page.locator(`[data-tile-slot="${tile}"]`)).toContainText('5');
    await expect(page.locator(`[data-tile-slot="${tile}"]`)).toContainText(caption);
  }
  await expect(page.locator('[data-tile-slot="spend"]')).toContainText('No data');
  await expect(page.getByText('synthetic data', { exact: true })).toHaveCount(0);
  await page.goto('/attention');
  const attention = page.getByRole('table', { name: 'Efforts that need attention' });
  for (const title of [
    'Folded review',
    'Blocked work',
    'Stale work',
    'Review separately',
    'Finished but unmerged',
  ])
    await expect(attention).toContainText(title);
  await expect(attention.getByText('Folded review')).toHaveCount(1);
  await expect(attention.getByRole('row').filter({ hasText: 'Folded review' })).toContainText(
    'Blocked',
  );
  await expect(attention.getByRole('row').nth(1)).toContainText('Blocked');
  await expect(attention.getByRole('row').nth(2)).toContainText('Blocked');
  await expect(attention.getByRole('row').filter({ hasText: 'Stale work' })).toContainText('Stale');
  await expect(attention.getByRole('row').filter({ hasText: 'Review separately' })).toContainText(
    'In review',
  );
  await expect(
    attention.getByRole('row').filter({ hasText: 'Finished but unmerged' }),
  ).toContainText('Finished, still open');
  await attention.getByRole('link', { name: 'Folded review' }).click();
  await expect(page).toHaveURL(/\/efforts\?effort=/);
  await expect(
    page
      .getByRole('region', { name: 'Effort board' })
      .getByRole('heading', { name: '#9 · Folded review' }),
  ).toHaveCount(1);
  await expect(
    page.getByRole('region', { name: 'Effort board' }).getByText('Blocked work'),
  ).toHaveCount(0);
  await page.goto('/attention');
  await expect(attention).not.toContainText('Folded issue');
  await page.goto('/flow');
  const flow = page.getByRole('table', { name: 'Active efforts', exact: true });
  await expect(flow.getByRole('link')).toHaveCount(5);
  await expect(flow.getByText('Folded review')).toHaveCount(1);
  await expect(flow).not.toContainText('Folded issue');
  await expect(page.getByText('synthetic data', { exact: true })).toHaveCount(0);
  await page.goto('/spend');
  await expect(
    page.getByText('Local session activity is available on privileged connections.'),
  ).toBeVisible();
  await expect(page.getByText('No data', { exact: false }).first()).toBeVisible();
  await page.goto('/metrics');
  const metrics = page.getByRole('table', { name: 'Operational metrics' });
  await expect(metrics.getByRole('row').filter({ hasText: 'Tracked efforts' })).toContainText('5');
  await expect(
    metrics.getByRole('row').filter({ hasText: 'Active efforts' }).first(),
  ).toContainText('5');
  await expect(page.getByText('No data', { exact: false }).first()).toBeVisible();
  for (const path of ['/', '/efforts', '/attention', '/flow', '/spend', '/metrics']) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page.getByText('synthetic data', { exact: true })).toHaveCount(0);
  }
  await page.goto('/efforts');
  await expect(page.getByRole('heading', { level: 1, name: 'efforts' })).toBeVisible();
  const board = page.getByRole('region', { name: 'Effort board' });
  await expect(board.getByRole('heading', { name: '#9 · Folded review' })).toHaveCount(1);
  await expect(board.getByRole('heading', { name: /Folded issue/ })).toHaveCount(0);
  await expect(board.getByRole('button', { name: /Finder|Resume|^New / })).toHaveCount(0);
});

test('privileged sessions are counted on the folded effort', async ({ page }) => {
  await page.route('**/api/efforts**', (route) =>
    route.fulfill({
      json: {
        ...snapshot,
        access: { canWrite: true, canViewPrivate: true },
        health: [
          ...snapshot.health,
          { source: 'Codex, Claude Code, Grok Build, and Antigravity CLI', status: 'healthy' },
        ],
        efforts: [
          ...snapshot.efforts,
          {
            ...base,
            id: 'session:claude:example',
            type: 'session',
            title: 'Private implementation',
            status: 'ongoing',
            branch: 'codex/issue-12',
            verifiedSessionBranch: true,
          },
        ],
      },
    }),
  );
  await page.goto('/spend');
  const sessions = page.getByRole('table', { name: 'Local session activity' });
  await expect(sessions.getByRole('row').filter({ hasText: 'Folded review' })).toContainText('1');
  await page.goto('/');
  await expect(page.locator('[data-tile-slot="spend"]')).toContainText('1');
  await expect(page.locator('[data-tile-slot="spend"]')).toContainText('observed local sessions');
});
