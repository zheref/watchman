import { expect, test, type Locator } from '@playwright/test';

test.use({ reducedMotion: 'reduce' });

async function backgroundBrightness(surface: Locator) {
  const png = await surface.screenshot({ scale: 'css' });
  return surface.page().evaluate(async (base64) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    return context
      .getImageData(5, 5, 1, 1)
      .data.slice(0, 3)
      .reduce((sum, channel) => sum + channel, 0);
  }, png.toString('base64'));
}

test('linked dashboard tiles and effort controls visibly brighten in reduced motion', async ({
  page,
}) => {
  await page.route('**/api/efforts**', (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        fetchedAt: '2026-12-10T12:00:00Z',
        includeOlder: false,
        access: { canWrite: false, canViewPrivate: false },
        health: [],
        families: [],
        efforts: [
          {
            id: 'issue:example/repo:1',
            title: 'Blocked example',
            family: 'tools',
            repository: 'example/repo',
            type: 'issue',
            status: 'blocked',
            stale: false,
            updatedAt: '2026-12-10T11:00:00Z',
            links: [],
          },
        ],
      },
    }),
  );
  await page.goto('/');
  await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
  const tile = page.locator('[data-tile-slot="attention"] [data-part="root"]');
  const innerLink = tile.locator('[data-part="body"] a').first();
  const button = page.getByRole('button', { name: 'Customise tiles' });

  const targets = [
    [tile, innerLink],
    [button, button],
  ] as const;
  for (const [surface, hoverTarget] of targets) {
    await surface.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await expect(surface).toHaveCSS('background-image', 'none');
    const normal = await backgroundBrightness(surface);
    await hoverTarget.hover();
    await expect(surface).toHaveCSS('background-image', /linear-gradient/);
    expect(await backgroundBrightness(surface)).toBeGreaterThan(normal);
  }
  await page.goto('/efforts');
  for (const surface of [
    page.getByRole('textbox', { name: 'Search efforts' }),
    page.getByRole('combobox', { name: 'Filter status' }),
  ]) {
    await surface.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await expect(surface).toHaveCSS('background-image', 'none');
    const normal = await backgroundBrightness(surface);
    await surface.hover();
    await expect(surface).toHaveCSS('background-image', /linear-gradient/);
    expect(await backgroundBrightness(surface)).toBeGreaterThan(normal);
  }
});

test('direct link tiles brighten while static tiles retain their resting style', async ({
  page,
}) => {
  await page.goto('/theme');
  const linked = page.getByRole('link', { name: /Linked/ });
  await linked.scrollIntoViewIfNeeded();
  const normal = await backgroundBrightness(linked);
  await linked.hover();
  await expect(linked).toHaveCSS('background-image', /linear-gradient/);
  expect(await backgroundBrightness(linked)).toBeGreaterThan(normal);

  const staticTile = page.getByRole('article', { name: 'Small' });
  await staticTile.hover();
  await expect(staticTile).toHaveCSS('background-image', 'none');
  await expect(staticTile.getByRole('heading')).toHaveCSS('text-decoration-line', 'none');
});

test('pivot hover changes only the foreground and retains the current view indicator', async ({
  page,
}) => {
  await page.goto('/theme');
  const start = page.getByRole('link', { name: 'start', exact: true });
  const current = page.getByRole('link', { name: 'theme', exact: true });
  const normalColor = await start.evaluate((link) => getComputedStyle(link).color);

  await start.hover();
  await expect(start).not.toHaveCSS('color', normalColor);
  await expect(start).toHaveCSS('background-image', 'none');
  await expect(start).toHaveCSS('text-decoration-line', 'none');

  await current.hover();
  await expect(current).toHaveAttribute('aria-current', 'page');
  await expect(current).toHaveCSS('background-image', 'none');
  await expect(current).toHaveCSS('text-decoration-line', 'underline');
});

test('regular links show an underline and a highlight on hover', async ({ page }) => {
  await page.goto('/attention');
  const back = page.getByRole('link', { name: 'Back to start' });
  await expect(back).toHaveCSS('text-decoration-line', 'none');
  await expect(back).toHaveCSS('background-image', 'none');
  await back.hover();
  await expect(back).toHaveCSS('text-decoration-line', 'underline');
  await expect(back).toHaveCSS('background-image', /linear-gradient/);

  await page.goto('/theme');
  const staticTile = page.getByRole('article', { name: 'Attention' });
  const link = staticTile.getByRole('link').first();
  await expect(link).toHaveCSS('text-decoration-line', 'none');
  await expect(link).toHaveCSS('background-image', 'none');
  await link.hover();
  await expect(link).toHaveCSS('text-decoration-line', 'underline');
  await expect(link).toHaveCSS('background-image', /linear-gradient/);
  await expect(staticTile).toHaveCSS('background-image', 'none');
});
