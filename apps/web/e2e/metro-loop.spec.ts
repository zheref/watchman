import { expect, test, type Locator, type Page } from '@playwright/test';

async function horizontalBounds(locator: Locator) {
  return locator.evaluate((node) => {
    const { left, right, width } = node.getBoundingClientRect();
    return { left, right, width };
  });
}

async function expectNoPageOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    await page.evaluate(() => document.documentElement.clientWidth),
  );
}

async function showProjects(page: Page, names: string[]) {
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
          updatedAt: `2026-12-10T11:0${names.length - index}:00Z`,
          stale: false,
          links: [],
        })),
      },
    }),
  );
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Project families' })).toBeVisible();
}

test('dashboard tabs loop from the original inset on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/');
  const navigation = page.getByRole('navigation', { name: 'Dashboard views' });
  const scrollArea = navigation.getByRole('group', { name: 'Dashboard views scroll area' });
  const start = navigation.getByRole('link', { name: 'start' });
  const last = navigation.getByRole('link', { name: 'metrics' });

  await expect(scrollArea).toHaveAttribute('tabindex', '0');
  await expect(navigation.getByRole('link')).toHaveCount(5);
  await expect(start).toHaveAttribute('aria-current', 'page');
  expect(await horizontalBounds(scrollArea)).toEqual({ left: 0, right: 375, width: 375 });
  expect((await horizontalBounds(start)).left).toBeCloseTo(16);
  await expectNoPageOverflow(page);

  await scrollArea.focus();
  await scrollArea.press('ArrowLeft');
  const lastRight = (await horizontalBounds(last)).right;
  expect(lastRight).toBeGreaterThan(369);
  expect(lastRight).toBeLessThanOrEqual(375);
  expect((await horizontalBounds(start)).left).toBeLessThan(16);
  await expect(scrollArea).toBeFocused();
  await scrollArea.press('ArrowRight');
  expect((await horizontalBounds(start)).left).toBeCloseTo(16);
  await scrollArea.press('ArrowLeft');
  await navigation.getByRole('button', { name: 'Scroll Dashboard views right' }).click();
  expect((await horizontalBounds(start)).left).toBeCloseTo(16);

  // Native horizontal wheel input can reveal more of either end without using the controls.
  await scrollArea.hover();
  await page.mouse.wheel(4, 0);
  await expect.poll(async () => (await horizontalBounds(start)).left).toBeLessThan(16);
  await page.mouse.wheel(-4, 0);
  await expect.poll(async () => (await horizontalBounds(start)).left).toBeCloseTo(16);
  await scrollArea.press('Escape');
  await last.focus();
  await expect(last).toBeFocused();
  await expect.poll(async () => (await horizontalBounds(last)).right).toBeLessThan(375);
});

test('dashboard tabs keep their page alignment and all fit on ultrawide screens', async ({
  page,
}) => {
  await page.setViewportSize({ width: 2400, height: 1000 });
  await page.goto('/');
  const navigation = page.getByRole('navigation', { name: 'Dashboard views' });
  await expect(navigation.getByRole('button')).toHaveCount(0);
  await expect(navigation.getByRole('link')).toHaveCount(5);
  const heading = page.getByRole('heading', { level: 1, name: 'start' });
  await heading.evaluate((node) => Promise.all(node.getAnimations().map((a) => a.finished)));
  expect((await horizontalBounds(navigation)).width).toBe(2400);
  expect(
    (await horizontalBounds(navigation.getByRole('link', { name: 'start' }))).left,
  ).toBeCloseTo((await horizontalBounds(heading)).left);
  expect((await horizontalBounds(heading)).left).toBeCloseTo(496);
  await expectNoPageOverflow(page);
});

test('a nearly fitting project strip wraps without resting on an empty seam', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 900 });
  await showProjects(page, ['Alpha', 'Bravo']);
  const strip = page.getByRole('region', { name: 'Project families' });
  const first = strip.getByRole('button', { name: 'Alpha' });
  const last = strip.getByRole('button', { name: 'Bravo' });
  await expect(strip).toHaveAttribute('tabindex', '0');
  const firstInitial = await horizontalBounds(first);
  const lastInitial = await horizontalBounds(last);
  const width = Math.round(lastInitial.right) - 14;
  const period = width + firstInitial.width + 2;
  await page.setViewportSize({ width, height: 900 });
  expect(firstInitial.left).toBe(16);
  expect((await horizontalBounds(first)).left).toBe(firstInitial.left);
  expect((await horizontalBounds(last)).right).toBe(lastInitial.right);

  const right = page.getByRole('button', { name: 'Scroll Project families right' });
  const left = page.getByRole('button', { name: 'Scroll Project families left' });
  await right.click();
  await expect.poll(async () => (await horizontalBounds(last)).right).toBe(width - 4);
  expect((await horizontalBounds(first)).left).toBeGreaterThan(-10);
  await right.click();
  await expect.poll(async () => (await horizontalBounds(first)).left).toBe(firstInitial.left);
  await left.click();
  await expect.poll(async () => (await horizontalBounds(last)).right).toBe(width - 4);
  await strip.hover();
  await page.mouse.wheel(20, 0);
  await expect.poll(async () => (await horizontalBounds(first)).left).toBe(firstInitial.left);

  // Put native scrolling where the widest empty interval used to be and wait for it to settle.
  await strip.evaluate((node, shift) => (node.scrollLeft += shift), Math.floor(period / 2) - 20);
  await expect.poll(async () => (await horizontalBounds(last)).right).toBe(width - 4);
  expect((await horizontalBounds(first)).left).toBeGreaterThan(-10);
  await expect(strip.getByRole('button')).toHaveCount(2);
  await expectNoPageOverflow(page);
});

test('native horizontal wheel input wraps a project strip repeatedly in both directions', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 900 });
  await showProjects(page, ['Alpha', 'Bravo', 'Charlie', 'Delta']);
  const strip = page.getByRole('region', { name: 'Project families' });
  await expect(strip).toHaveAttribute('tabindex', '0');
  await strip.hover();
  const center = await strip.evaluate((node) => node.scrollLeft);
  for (const direction of [-1, 1]) {
    await strip.evaluate((node, start) => (node.scrollLeft = start), center);
    let rebased = false;
    for (let step = 0; step < 9 && !rebased; step += 1) {
      const before = await strip.evaluate((node) => node.scrollLeft);
      await page.mouse.wheel(450 * direction, 0);
      await expect.poll(() => strip.evaluate((node) => node.scrollLeft)).not.toBe(before);
      const after = await strip.evaluate((node) => node.scrollLeft);
      rebased = (after - before) * direction < 0;
    }
    expect(rebased).toBe(true);
    await expect(strip.getByRole('button')).toHaveCount(4);
  }
});

async function showPanorama(page: Page, names = ['Alpha', 'Bravo', 'Charlie']) {
  await page.setViewportSize({ width: 375, height: 900 });
  await showProjects(page, names);
  await page.getByRole('button', { name: 'Family panorama' }).click();
  const panorama = page.getByRole('region', { name: 'Efforts grouped by family' });
  await expect(panorama).toHaveAttribute('tabindex', '0');
  await panorama.scrollIntoViewIfNeeded();
  return panorama;
}

test('two panorama panels stay packed when looping at the edge of a viewport', async ({ page }) => {
  const panorama = await showPanorama(page, ['Alpha', 'Bravo']);
  await page.setViewportSize({ width: 760, height: 900 });
  const panels = panorama.locator('[data-loop-item]');
  await expect(panels).toHaveCount(2);
  const right = page.getByRole('button', { name: 'Scroll Efforts grouped by family right' });
  await right.click();
  await expect.poll(async () => (await horizontalBounds(panels.last())).right).toBe(756);
  expect((await horizontalBounds(panels.first())).left).toBeGreaterThan(-30);
  await right.click();
  await expect.poll(async () => (await horizontalBounds(panels.first())).left).toBe(16);
});

test('family sorting returns both loops to the inset and other updates keep their positions', async ({
  page,
}) => {
  const panorama = await showPanorama(page, ['Charlie', 'Bravo', 'Alpha']);
  const strip = page.getByRole('region', { name: 'Project families' });
  const arrow = page.getByRole('button', { name: 'Scroll Efforts grouped by family right' });
  await expect(arrow).toBeVisible();
  const controlBounds = (await arrow.boundingBox())!;
  expect(controlBounds.y + controlBounds.height).toBeLessThanOrEqual(
    (await panorama.boundingBox())!.y,
  );

  const stripStart = await horizontalBounds(strip.getByRole('button', { name: 'Charlie' }));
  const panoramaStart = await horizontalBounds(
    panorama.getByRole('heading', { name: 'Charlie', exact: true }),
  );
  const offset = await Promise.all(
    [strip, panorama].map((area) => area.evaluate((node) => (node.scrollLeft += 155))),
  );
  await page.getByRole('combobox', { name: 'Sort efforts', exact: true }).selectOption('title');
  expect(await strip.evaluate((node) => node.scrollLeft)).toBe(offset[0]);
  expect(await panorama.evaluate((node) => node.scrollLeft)).toBe(offset[1]);

  await page.getByRole('combobox', { name: 'Sort project families' }).selectOption('name');
  const family = strip.getByRole('button', { name: 'Alpha' });
  const group = panorama.getByRole('heading', { name: 'Alpha', exact: true });
  await expect.poll(async () => (await horizontalBounds(family)).left).toBe(stripStart.left);
  await expect.poll(async () => (await horizontalBounds(group)).left).toBe(panoramaStart.left);
});

test('native touch swipes move the panorama', async ({ page, context, browserName }) => {
  test.skip(
    browserName !== 'chromium',
    'Uses the Chrome DevTools protocol to dispatch touch input',
  );
  const panorama = await showPanorama(page);
  const top = (await panorama.boundingBox())!.y;
  const initialScroll = await panorama.evaluate((node) => node.scrollLeft);
  const session = await context.newCDPSession(page);
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: 310, y: top + 30 }],
  });
  for (const x of [270, 230, 190, 150, 110]) {
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y: top + 30 }],
    });
  }
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect
    .poll(() => panorama.evaluate((node) => node.scrollLeft))
    .toBeGreaterThan(initialScroll);
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await session.detach();
});

test('wrapping the panorama preserves a focused action draft', async ({ page }) => {
  const panorama = await showPanorama(page);
  const initialScroll = await panorama.evaluate((node) => node.scrollLeft);
  const actions = panorama.getByText('Actions', { exact: true });
  await expect(actions).toHaveCount(3);
  await actions.first().click();
  const draft = panorama.getByRole('textbox', { name: 'body' });
  await draft.fill('Keep this draft while I scroll');
  // Move to the physical end to exercise rebasing while focus remains inside the scrollport.
  await panorama.evaluate((node) => (node.scrollLeft = node.scrollWidth));
  await expect
    .poll(() => panorama.evaluate((node) => node.scrollLeft))
    .toBeLessThan(initialScroll * 2);
  await expect(draft).toHaveValue('Keep this draft while I scroll');
  await expect(draft).toBeFocused();
  await expect(draft).toHaveCount(1);
  await expectNoPageOverflow(page);
});
