import { expect, test, type Locator, type Page } from '@playwright/test';

const names = Array.from(
  { length: 20 },
  (_, index) => `Family ${String(index + 1).padStart(2, '0')}`,
);

async function showProjects(page: Page) {
  const families = names.map((name, index) => ({
    id: `family-${index}`,
    name,
    repositories: [`example/repo-${index}`],
  }));
  await page.route('**/api/efforts**', (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        fetchedAt: '2026-12-10T12:00:00Z',
        includeOlder: false,
        access: { canWrite: true, canViewPrivate: true },
        health: [],
        families,
        efforts: families.map((family, index) => ({
          id: `issue-${index}`,
          family: family.id,
          repository: family.repositories[0],
          title: `Work for ${family.name}`,
          type: 'issue',
          status: 'ongoing',
          updatedAt: new Date(Date.UTC(2026, 11, 10, 11, 59 - index)).toISOString(),
          stale: false,
          links: [],
        })),
      },
    }),
  );
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Project families' })).toBeVisible();
}

async function bounds(locator: Locator) {
  return locator.evaluate((node) => {
    const { left, right, width } = node.getBoundingClientRect();
    return { left, right, width };
  });
}
async function noOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    await page.evaluate(() => document.documentElement.clientWidth),
  );
}
async function end(area: Locator) {
  await area.evaluate((node) => {
    node.scrollLeft = node.scrollWidth;
  });
  await expect.poll(() => area.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
}
async function checkEdges(page: Page, area: Locator, items: Locator) {
  const width = page.viewportSize()!.width;
  const shell = page.getByRole('heading', { name: 'start', level: 1 });
  await shell.evaluate((node) => Promise.all(node.getAnimations().map((a) => a.finished)));
  const inset = (await bounds(shell)).left;
  expect((await bounds(area)).left).toBeCloseTo(0, 0);
  expect((await bounds(area)).right).toBeCloseTo(width, 0);
  await expect.poll(async () => (await bounds(items.first())).left).toBeCloseTo(inset, 0);
  await end(area);
  await expect.poll(async () => (await bounds(items.last())).right).toBeCloseTo(width - inset, 0);
  const maximum = await area.evaluate((node) => node.scrollLeft);
  await area.evaluate((node) => {
    node.scrollLeft += 10000;
  });
  expect(await area.evaluate((node) => node.scrollLeft)).toBe(maximum);
  // The exact midpoint may put either inset in a gap; probe nearby offsets.
  const crosses = await area.evaluate(
    (node, { inset, width }) => {
      const max = node.scrollWidth - node.clientWidth;
      for (let offset = 0; offset <= 100; offset += 2)
        for (const sign of [1, -1]) {
          node.scrollLeft = Math.max(1, Math.min(max - 1, max / 2 + sign * offset));
          const rects = Array.from(node.querySelectorAll('[data-scroll-item]'), (item) =>
            item.getBoundingClientRect(),
          );
          if (
            rects.some((r) => r.left < inset && r.right > inset) &&
            rects.some((r) => r.left < width - inset && r.right > width - inset)
          )
            return true;
        }
      return false;
    },
    { inset, width },
  );
  expect(crosses).toBe(true);
  await area.evaluate((node) => {
    node.scrollLeft = -10000;
  });
  expect(await area.evaluate((node) => node.scrollLeft)).toBe(0);
  await noOverflow(page);
}

for (const width of [375, 1440, 2400]) {
  test(`family strip and panorama have finite aligned ends at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await showProjects(page);
    const strip = page.getByRole('region', { name: 'Project families' });
    const tiles = strip.locator('[data-scroll-item]');
    await expect(tiles).toHaveCount(names.length);
    await checkEdges(page, strip, tiles);
    await page.getByRole('button', { name: 'Family panorama' }).click();
    const panorama = page.getByRole('region', {
      name: 'Efforts grouped by family',
    });
    const panels = panorama.locator('[data-scroll-item]');
    await expect(panels).toHaveCount(names.length);
    await checkEdges(page, panorama, panels);
  });
}

test('pivot navigation remains bounded for wheel, keyboard and controls', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Dashboard views' });
  const area = nav.getByRole('group', { name: 'Dashboard views scroll area' });
  const links = nav.getByRole('link');
  await expect(links).toHaveCount(5);
  await checkEdges(page, area, nav.locator('[data-scroll-item]'));
  await area.focus();
  await area.press('ArrowLeft');
  expect(await area.evaluate((node) => node.scrollLeft)).toBe(0);
  await area.press('ArrowRight');
  await expect.poll(() => area.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
  await end(area);
  const max = await area.evaluate((node) => node.scrollLeft);
  await area.press('ArrowRight');
  expect(await area.evaluate((node) => node.scrollLeft)).toBe(max);
  await area.hover();
  await page.mouse.wheel(1000, 0);
  await expect.poll(() => area.evaluate((node) => node.scrollLeft)).toBe(max);
  await nav.getByRole('button', { name: 'Scroll Dashboard views left' }).click();
  await expect.poll(() => area.evaluate((node) => node.scrollLeft)).toBeLessThan(max);
  await expect(links).toHaveCount(5);
});

test('family ordering resets strips while effort sorting and a focused draft survive scrolling', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 900 });
  await showProjects(page);
  await page.getByRole('button', { name: 'Family panorama' }).click();
  const strip = page.getByRole('region', { name: 'Project families' });
  const panorama = page.getByRole('region', {
    name: 'Efforts grouped by family',
  });
  await Promise.all(
    [strip, panorama].map((area) =>
      area.evaluate((node) => {
        node.scrollLeft = 155;
      }),
    ),
  );
  const offsets = await Promise.all(
    [strip, panorama].map((area) => area.evaluate((node) => node.scrollLeft)),
  );
  await page.getByRole('combobox', { name: 'Sort efforts', exact: true }).selectOption('title');
  expect(await strip.evaluate((node) => node.scrollLeft)).toBe(offsets[0]);
  expect(await panorama.evaluate((node) => node.scrollLeft)).toBe(offsets[1]);
  await page.getByRole('combobox', { name: 'Sort project families' }).selectOption('name');
  await expect.poll(() => strip.evaluate((node) => node.scrollLeft)).toBe(0);
  await expect.poll(() => panorama.evaluate((node) => node.scrollLeft)).toBe(0);
  await panorama.getByText('Actions', { exact: true }).first().click();
  const draft = panorama.getByRole('textbox', { name: 'body' });
  await draft.fill('Keep this draft while I scroll');
  await end(panorama);
  await expect(draft).toHaveValue('Keep this draft while I scroll');
  await expect(draft).toBeFocused();
  await expect(draft).toHaveCount(1);
  await noOverflow(page);
});

test('a touch swipe moves the panorama without repeating items', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Uses Chrome DevTools touch input');
  await page.setViewportSize({ width: 375, height: 900 });
  await showProjects(page);
  await page.getByRole('button', { name: 'Family panorama' }).click();
  const panorama = page.getByRole('region', {
    name: 'Efforts grouped by family',
  });
  await panorama.scrollIntoViewIfNeeded();
  const top = (await panorama.boundingBox())!.y;
  const session = await context.newCDPSession(page);
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: 310, y: top + 30 }],
  });
  for (const x of [270, 230, 190, 150, 110])
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y: top + 30 }],
    });
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
  await expect.poll(() => panorama.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
  await expect(panorama.locator('[data-scroll-item]')).toHaveCount(names.length);
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await session.detach();
});

test('project and panorama controls and native input stop at both ends', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 900 });
  await showProjects(page);
  await page.getByRole('button', { name: 'Family panorama' }).click();
  for (const label of ['Project families', 'Efforts grouped by family']) {
    const area = page.getByRole('region', { name: label });
    const left = page.getByRole('button', { name: `Scroll ${label} left` });
    const right = page.getByRole('button', { name: `Scroll ${label} right` });
    await area.evaluate((node) => {
      node.scrollLeft = 0;
    });
    await expect(left).toBeDisabled();
    await right.click();
    await expect.poll(() => area.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
    await end(area);
    await expect(right).toBeDisabled();
    const max = await area.evaluate((node) => node.scrollLeft);
    await area.focus();
    await area.press('ArrowRight');
    expect(await area.evaluate((node) => node.scrollLeft)).toBe(max);
    await area.hover();
    await page.mouse.wheel(1000, 0);
    await expect.poll(() => area.evaluate((node) => node.scrollLeft)).toBe(max);
    await left.click();
    await expect.poll(() => area.evaluate((node) => node.scrollLeft)).toBeLessThan(max);
    await area.evaluate((node) => {
      node.scrollLeft = 0;
    });
    await area.focus();
    await area.press('ArrowLeft');
    expect(await area.evaluate((node) => node.scrollLeft)).toBe(0);
    await area.hover();
    await page.mouse.wheel(-1000, 0);
    await expect.poll(() => area.evaluate((node) => node.scrollLeft)).toBe(0);
  }
});

test('all pivot links fit and align on an ultrawide screen', async ({ page }) => {
  await page.setViewportSize({ width: 2400, height: 900 });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Dashboard views' });
  const area = nav.locator('[data-scroll-viewport]');
  const heading = page.getByRole('heading', { name: 'start', level: 1 });
  await heading.evaluate((node) =>
    Promise.all(node.getAnimations().map((animation) => animation.finished)),
  );
  await expect(nav.getByRole('link')).toHaveCount(5);
  await expect(nav.getByRole('button')).toHaveCount(0);
  expect((await bounds(area)).width).toBe(2400);
  expect((await bounds(nav.getByRole('link', { name: 'start' }))).left).toBeCloseTo(
    (await bounds(heading)).left,
    0,
  );
  await noOverflow(page);
});

test('keyboard arrow controls retain focus at each finite end', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 900 });
  await showProjects(page);
  await page.getByRole('button', { name: 'Family panorama' }).click();
  for (const label of ['Dashboard views', 'Project families', 'Efforts grouped by family']) {
    const right = page.getByRole('button', { name: `Scroll ${label} right` });
    const left = page.getByRole('button', { name: `Scroll ${label} left` });
    await right.focus();
    for (let n = 0; n < 100 && (await right.getAttribute('aria-disabled')) !== 'true'; n++)
      await right.press('Enter');
    await expect(right).toHaveAttribute('aria-disabled', 'true');
    await expect(right).toBeFocused();
    await left.focus();
    for (let n = 0; n < 100 && (await left.getAttribute('aria-disabled')) !== 'true'; n++)
      await left.press('Enter');
    await expect(left).toHaveAttribute('aria-disabled', 'true');
    await expect(left).toBeFocused();
  }
});

test('native wheel moves project and panorama strips in both directions away from the ends', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 900 });
  await showProjects(page);
  await page.getByRole('button', { name: 'Family panorama' }).click();
  for (const label of ['Project families', 'Efforts grouped by family']) {
    const area = page.getByRole('region', { name: label });
    await area.evaluate((node) => {
      node.scrollLeft = (node.scrollWidth - node.clientWidth) / 2;
    });
    await area.hover();
    const start = await area.evaluate((node) => node.scrollLeft);
    await page.mouse.wheel(80, 0);
    await expect.poll(() => area.evaluate((node) => node.scrollLeft)).toBeGreaterThan(start);
    const moved = await area.evaluate((node) => node.scrollLeft);
    await page.mouse.wheel(-80, 0);
    await expect.poll(() => area.evaluate((node) => node.scrollLeft)).toBeLessThan(moved);
  }
});

test('focusing an offscreen pivot link reveals it', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Dashboard views' });
  const area = nav.getByRole('group', { name: 'Dashboard views scroll area' });
  const links = nav.getByRole('link');
  await expect(links).toHaveCount(5);
  await area.evaluate((node) => {
    node.scrollLeft = 0;
  });
  expect((await bounds(links.last())).right).toBeGreaterThan(375);
  await links.first().focus();
  if (browserName === 'webkit') {
    // WebKit's default macOS keyboard setting skips links on Tab.
    await links.last().focus();
    await expect(links.last()).toBeFocused();
  } else {
    for (let index = 1; index < 5; index++) {
      await page.keyboard.press('Tab');
      await expect(links.nth(index)).toBeFocused();
    }
  }
  await expect.poll(async () => (await bounds(links.last())).left).toBeGreaterThanOrEqual(0);
  await expect.poll(async () => (await bounds(links.last())).right).toBeLessThanOrEqual(375);
  await expect.poll(() => area.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
});
