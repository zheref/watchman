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

test('effort controls visibly brighten in reduced motion, and snapshot tiles keep their hover', async ({
  page,
}) => {
  await page.route('**/api/efforts**', (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        fetchedAt: '2026-12-10T12:00:00Z',
        includeOlder: false,
        access: { canViewPrivate: false },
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
  // Snapshot tiles keep their established hover: no tint layer is painted over them.
  const tile = page.locator('[data-tile-slot="attention"] [data-part="root"]');
  await tile.scrollIntoViewIfNeeded();
  await tile.locator('[data-part="body"] a').first().hover();
  await expect(tile).toHaveCSS('background-image', 'none');

  await page.goto('/efforts');
  await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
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

test('drill-down links keep their resting underline and gain no tint on hover', async ({
  page,
}) => {
  await page.goto('/attention');
  const back = page.getByRole('link', { name: 'Back to start' });
  await expect(back).toHaveCSS('text-decoration-line', 'underline');
  await back.hover();
  await expect(back).toHaveCSS('text-decoration-line', 'underline');
  await expect(back).toHaveCSS('background-image', 'none');
});
