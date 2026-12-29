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
        access: { canViewPrivate: true },
        health: [],
        families,
        efforts: families.flatMap((family, index) => [
          {
            id: `issue-${index}`,
            family: family.id,
            repository: family.repositories[0],
            title: `Work for ${family.name}`,
            type: 'issue',
            status: 'ongoing',
            updatedAt: new Date(Date.UTC(2026, 11, 10, 11, 59 - index)).toISOString(),
            stale: false,
            links: [],
          },
          ...(index === 0
            ? []
            : [
                {
                  id: `branch-${index}`,
                  family: family.id,
                  repository: family.repositories[0],
                  title: `Unpublished branch ${index}`,
                  type: 'branch',
                  branch: `private/local-${index}`,
                  status: 'ongoing',
                  updatedAt: new Date(Date.UTC(2026, 11, 10, 11, 59 - index)).toISOString(),
                  stale: false,
                  links: [],
                },
              ]),
        ]),
      },
    }),
  );
  await page.goto('/efforts');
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
/** Resolves once the native scroll offset has stopped changing for several frames. */
async function settledOffset(area: Locator) {
  return area.evaluate(
    (node) =>
      new Promise<number>((resolve) => {
        let last = node.scrollLeft;
        let still = 0;
        const tick = () => {
          const now = node.scrollLeft;
          still = now === last ? still + 1 : 0;
          last = now;
          if (still >= 6) resolve(now);
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
  );
}
/** Sets an offset directly (no smooth scrolling or wheel momentum) and returns where it settled. */
async function scrollToOffset(area: Locator, left: number) {
  await area.evaluate((node, left) => node.scrollTo({ left, behavior: 'instant' }), left);
  return settledOffset(area);
}
async function wheelTo(area: Locator, page: Page, direction: 1 | -1) {
  await area.hover();
  await page.mouse.wheel(direction * 100000, 0);
  await expect
    .poll(() =>
      area.evaluate((node, direction) => {
        const max = node.scrollWidth - node.clientWidth;
        return Math.abs(node.scrollLeft - (direction === 1 ? max : 0));
      }, direction),
    )
    .toBeLessThanOrEqual(1);
}
async function checkEdges(page: Page, area: Locator, items: Locator) {
  const width = page.viewportSize()!.width;
  const shell = page.getByRole('heading', { level: 1 });
  await shell.evaluate((node) => Promise.all(node.getAnimations().map((a) => a.finished)));
  const inset = (await bounds(shell)).left;
  expect((await bounds(area)).left).toBeCloseTo(0, 0);
  expect((await bounds(area)).right).toBeCloseTo(width, 0);
  await expect.poll(async () => (await bounds(items.first())).left).toBeCloseTo(inset, 0);
  const gaps = await items.evaluateAll((nodes) => {
    const gap = parseFloat(getComputedStyle(nodes[0]!.parentElement!).columnGap);
    return nodes
      .slice(1)
      .map((node, index) =>
        Math.abs(
          node.getBoundingClientRect().left - nodes[index]!.getBoundingClientRect().right - gap,
        ),
      );
  });
  expect(Math.max(...gaps)).toBeLessThan(1);
  await noOverflow(page);
  // Geometry is measured at offsets set directly; native wheel input has its own test below.
  const max = await area.evaluate((node) => node.scrollWidth - node.clientWidth);
  expect(await scrollToOffset(area, max)).toBeCloseTo(max, 0);
  await expect.poll(async () => (await bounds(items.last())).right).toBeCloseTo(width - inset, 0);
  await noOverflow(page);
  expect(await scrollToOffset(area, 0)).toBe(0);
  await noOverflow(page);
}

for (const width of [375, 1440, 2400]) {
  test(`family strip and panorama have finite aligned ends at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await showProjects(page);
    for (const label of ['Project families', 'Efforts grouped by family']) {
      await expect(page.getByRole('button', { name: `Scroll ${label} left` })).toHaveCount(0);
      await expect(page.getByRole('button', { name: `Scroll ${label} right` })).toHaveCount(0);
    }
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
    await expect(panorama.getByText('Branch private/local-19 in example/repo-19')).toHaveCount(1);
    await checkEdges(page, panorama, panels);
  });
}

const SNAPSHOT_VIEWS = [
  { path: '/', label: 'start' },
  { path: '/attention', label: 'attention' },
  { path: '/flow', label: 'flow' },
  { path: '/spend', label: 'spend' },
  { path: '/metrics', label: 'metrics' },
] as const;

for (const { path, label } of SNAPSHOT_VIEWS) {
  test(`the ${label} pivot wraps like main and shows its active link on load at 375px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(path);
    const nav = page.getByRole('navigation', { name: 'Dashboard views' });
    const links = nav.getByRole('link');
    await expect(links).toHaveCount(6);
    // The snapshot views keep origin/main's wrapping list, not the Efforts scroll strip.
    await expect(nav.locator('[data-scroll-viewport]')).toHaveCount(0);
    await expect(nav.getByRole('list')).toHaveCount(1);
    const active = nav.locator('a[aria-current="page"]');
    await expect(active).toHaveText(label);
    await expect(active).toBeInViewport({ ratio: 1 });
    // Nothing needs focus or scrolling to be reached: every link sits inside the viewport.
    for (const box of await links.evaluateAll((nodes) =>
      nodes.map((node) => node.getBoundingClientRect().toJSON() as DOMRect),
    )) {
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(375);
    }
    expect(await nav.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await noOverflow(page);
  });
}

test('the efforts pivot strip shows its active link on load at 375px', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await showProjects(page);
  const nav = page.getByRole('navigation', { name: 'Dashboard views' });
  const active = nav.locator('a[aria-current="page"]');
  await expect(active).toHaveText('efforts');
  await expect(active).toBeInViewport({ ratio: 1 });
});

test('the efforts pivot uses native scrolling without arrow buttons', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await showProjects(page);
  const nav = page.getByRole('navigation', { name: 'Dashboard views' });
  const area = nav.locator('[data-scroll-viewport]');
  await expect(nav.getByRole('link')).toHaveCount(6);
  await expect(nav.getByRole('button')).toHaveCount(0);
  await checkEdges(page, area, nav.locator('[data-scroll-item]'));
});

test('family ordering resets strips while effort sorting and mounted tiles survive scrolling', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 900 });
  await showProjects(page);
  await page.getByRole('button', { name: 'Family panorama' }).click();
  const strip = page.getByRole('region', { name: 'Project families' });
  const panorama = page.getByRole('region', {
    name: 'Efforts grouped by family',
  });
  // Set the offsets directly: a wheel's native momentum would race the sort assertions.
  const offsets: number[] = [];
  for (const area of [strip, panorama]) {
    offsets.push(await scrollToOffset(area, 155));
    expect(offsets.at(-1)).toBeGreaterThan(0);
  }
  await page.getByRole('combobox', { name: 'Sort efforts', exact: true }).selectOption('title');
  expect(await settledOffset(strip)).toBe(offsets[0]);
  expect(await settledOffset(panorama)).toBe(offsets[1]);
  await page.getByRole('combobox', { name: 'Sort project families' }).selectOption('name');
  await expect.poll(() => strip.evaluate((node) => node.scrollLeft)).toBe(0);
  await expect.poll(() => panorama.evaluate((node) => node.scrollLeft)).toBe(0);
  // Scrolling must not remount tiles: a marker on the first rendered tile survives.
  const first = panorama.getByRole('article').first();
  await first.evaluate((node) => node.setAttribute('data-scroll-probe', 'kept'));
  await wheelTo(panorama, page, 1);
  await expect(panorama.locator('[data-scroll-probe="kept"]')).toHaveCount(1);
  await expect(panorama.getByText('Actions', { exact: true })).toHaveCount(0);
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

test('project and panorama strips have no arrow buttons and stop at both ends', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 900 });
  await showProjects(page);
  await page.getByRole('button', { name: 'Family panorama' }).click();
  for (const label of ['Project families', 'Efforts grouped by family']) {
    const area = page.getByRole('region', { name: label });
    await expect(page.getByRole('button', { name: `Scroll ${label} left` })).toHaveCount(0);
    await expect(page.getByRole('button', { name: `Scroll ${label} right` })).toHaveCount(0);
    await wheelTo(area, page, 1);
    await wheelTo(area, page, -1);
  }
});

test('all efforts pivot links fit and align on an ultrawide screen', async ({ page }) => {
  await page.setViewportSize({ width: 2400, height: 900 });
  await showProjects(page);
  const nav = page.getByRole('navigation', { name: 'Dashboard views' });
  const area = nav.locator('[data-scroll-viewport]');
  const heading = page.getByRole('heading', { name: 'efforts', level: 1 });
  await heading.evaluate((node) =>
    Promise.all(node.getAnimations().map((animation) => animation.finished)),
  );
  await expect(nav.getByRole('link')).toHaveCount(6);
  await expect(nav.getByRole('button')).toHaveCount(0);
  expect((await bounds(area)).width).toBe(2400);
  expect((await bounds(nav.getByRole('link', { name: 'start' }))).left).toBeCloseTo(
    (await bounds(heading)).left,
    0,
  );
  await noOverflow(page);
});

test('scroll areas do not intercept native navigation keys', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 900 });
  await showProjects(page);
  await page.getByRole('button', { name: 'Family panorama' }).click();
  const areas = [
    page.getByRole('navigation', { name: 'Dashboard views' }).locator('[data-scroll-viewport]'),
    page.getByRole('region', { name: 'Project families' }),
    page.getByRole('region', { name: 'Efforts grouped by family' }),
  ];
  for (const area of areas) {
    await area.focus();
    await expect(area).toBeFocused();
    for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'End']) {
      await area.evaluate((node) => {
        node.addEventListener(
          'keydown',
          (event) => {
            setTimeout(
              () => node.setAttribute('data-key-prevented', String(event.defaultPrevented)),
              0,
            );
          },
          { once: true },
        );
      });
      await page.keyboard.press(key);
      await expect(area).toHaveAttribute('data-key-prevented', 'false');
      await area.evaluate((node) => node.removeAttribute('data-key-prevented'));
    }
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
    const max = await area.evaluate((node) => node.scrollWidth - node.clientWidth);
    await area.hover();
    // Each wheel must finish its native scroll before the next one is measured or reversed.
    await page.mouse.wheel(300, 0);
    await expect.poll(() => area.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
    const start = await settledOffset(area);
    expect(start).toBeLessThan(max);
    await page.mouse.wheel(80, 0);
    await expect.poll(() => area.evaluate((node) => node.scrollLeft)).toBeGreaterThan(start);
    const moved = await settledOffset(area);
    expect(moved).toBeGreaterThan(start);
    await page.mouse.wheel(-80, 0);
    await expect.poll(() => area.evaluate((node) => node.scrollLeft)).toBeLessThan(moved);
    expect(await settledOffset(area)).toBeLessThan(moved);
  }
});

test('focusing an offscreen efforts pivot link reveals it', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await showProjects(page);
  const nav = page.getByRole('navigation', { name: 'Dashboard views' });
  const area = nav.locator('[data-scroll-viewport]');
  const links = nav.getByRole('link');
  await expect(links).toHaveCount(6);
  expect((await bounds(links.last())).right).toBeGreaterThan(375);
  await links.first().focus();
  if (browserName === 'webkit') {
    // WebKit's default macOS keyboard setting skips links on Tab.
    await links.last().focus();
    await expect(links.last()).toBeFocused();
  } else {
    for (let index = 1; index < 6; index++) {
      await page.keyboard.press('Tab');
      await expect(links.nth(index)).toBeFocused();
    }
  }
  await expect.poll(async () => (await bounds(links.last())).left).toBeGreaterThanOrEqual(0);
  await expect.poll(async () => (await bounds(links.last())).right).toBeLessThanOrEqual(375);
  await expect.poll(() => area.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
});
