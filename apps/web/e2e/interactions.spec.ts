import { expect, test, type Page } from '@playwright/test';

test.beforeEach(async ({ page }) => {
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
});

async function stubClipboard(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as Window & { copiedText?: string }).copiedText = text;
        },
      },
    });
  });
}

async function copiedText(page: Page) {
  return page.evaluate(() => (window as Window & { copiedText?: string }).copiedText);
}

async function expectMenuInViewport(page: Page) {
  const box = await page.locator('[data-selection-menu]').boundingBox();
  const viewport = page.viewportSize()!;
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
}

test('the Efforts surface uses one arrow cursor and hover tint; snapshot tiles keep theirs', async ({
  page,
}) => {
  await page.goto('/');
  // The snapshot dashboard keeps its established pointer and hover behaviour.
  const customise = page.getByRole('button', { name: 'Customise tiles' });
  await expect(customise).toHaveCSS('cursor', 'pointer');
  await expect(page.getByRole('link', { name: 'Attention details' })).toHaveCSS(
    'cursor',
    'pointer',
  );

  await page.goto('/efforts');
  await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
  const search = page.getByLabel('Search efforts');
  await expect(search).toHaveCSS('cursor', 'default');
  const normal = await search.evaluate((el) => getComputedStyle(el).backgroundImage);
  await search.hover();
  await expect
    .poll(() => search.evaluate((el) => getComputedStyle(el).backgroundImage))
    .not.toBe(normal);
  await search.fill('shell');
  await expect(search).toHaveValue('shell');
  await search.clear();
});

test('a snapshot tile keeps its inner links reachable above its stretched title link', async ({
  page,
}) => {
  await page.goto('/');
  const tile = page.locator('[data-tile-slot="attention"] [data-part="root"]');
  const inner = tile.locator('[data-part="body"] a').first();
  await inner.scrollIntoViewIfNeeded();
  expect(await inner.getAttribute('href')).toBeTruthy();
  expect(
    await inner.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    }),
  ).toBe(true);
  // Opening each drill-down from its tile is covered by dashboard.spec.ts.
});

test('pointer drag selects ordinary text and copies exactly that selection', async ({ page }) => {
  await stubClipboard(page);
  await page.goto('/efforts');
  await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
  const heading = page.getByRole('heading', { name: 'efforts', level: 1 });
  await heading.scrollIntoViewIfNeeded();
  const box = (await heading.boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + Math.min(box.width - 2, 100), box.y + box.height / 2, {
    steps: 12,
  });
  await page.mouse.up();
  const selection = await page.evaluate(() => window.getSelection()?.toString() ?? '');
  expect(selection.length).toBeGreaterThan(0);
  await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible();
  await expectMenuInViewport(page);
  await page.getByRole('menuitem', { name: 'Copy', exact: true }).click();
  await expect.poll(() => copiedText(page)).toBe(selection);
  await expect(page.getByRole('status').filter({ hasText: 'Copied' })).toBeVisible();
});

test.describe('mobile selection', () => {
  test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
  test('keeps the selection menu in view and copies exact text', async ({ page }) => {
    await stubClipboard(page);
    await page.goto('/efforts');
    await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
    const heading = page.getByRole('heading', { name: 'efforts', level: 1 });
    await heading.scrollIntoViewIfNeeded();
    const selection = await heading.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selected = window.getSelection()!;
      selected.removeAllRanges();
      selected.addRange(range);
      el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch' }));
      return selected.toString();
    });
    await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible();
    await expectMenuInViewport(page);
    await page.getByRole('menuitem', { name: 'Copy', exact: true }).tap();
    await expect.poll(() => copiedText(page)).toBe(selection);
  });
});

test('Select All copies page text while the Copy popup is already open', async ({ page }) => {
  await stubClipboard(page);
  await page.goto('/efforts');
  await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
  const status = page.getByRole('region', { name: 'Data status' });
  await status.scrollIntoViewIfNeeded();
  await status.evaluate((element) => window.getSelection()?.selectAllChildren(element));

  const menu = page.getByRole('menuitem', { name: 'Copy', exact: true });
  await menu.click();
  await expect(page.getByRole('status').filter({ hasText: 'Copied' })).toBeVisible();

  await page.keyboard.press('ControlOrMeta+A');
  const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '');
  expect(selected).toContain('ALMIGHTY');
  expect(selected).toContain('Read-only view');
  expect(selected).not.toMatch(/Copy|Copied|Select all|Clear selection/);

  await expect(menu).toBeVisible();
  await menu.click();
  await expect.poll(() => copiedText(page)).toBe(selected);
});

test('copies a selected link, selects page text, and clears without navigating', async ({
  page,
}) => {
  await stubClipboard(page);
  await page.goto('/efforts');
  await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
  const link = page.getByRole('link', { name: 'attention', exact: true });
  await link.scrollIntoViewIfNeeded();
  const href = await link.evaluate((element) => {
    window.getSelection()?.selectAllChildren(element);
    return (element as HTMLAnchorElement).href;
  });
  const menu = page.getByRole('menu', { name: 'Text selection' });
  await menu.getByRole('menuitem', { name: 'Copy link' }).click();
  await expect.poll(() => copiedText(page)).toBe(href);
  await expect(page.getByRole('status').filter({ hasText: 'Link copied' })).toBeVisible();
  await expect(page).toHaveURL('/efforts');

  await menu.getByRole('menuitem', { name: 'Select all' }).click();
  const selection = await page.evaluate(() => window.getSelection()?.toString() ?? '');
  expect(selection).toContain('ALMIGHTY');
  expect(selection).not.toMatch(/Copy|Link copied|Select all|Clear selection/);
  await expect(menu.getByRole('menuitem', { name: 'Copy link' })).toBeHidden();
  await menu.getByRole('menuitem', { name: 'Clear selection' }).click();
  expect(await page.evaluate(() => window.getSelection()?.isCollapsed)).toBe(true);
  await expect(menu).toBeHidden();
});

test('opens and traverses the menu over a text field using the keyboard', async ({ page }) => {
  await stubClipboard(page);
  await page.goto('/efforts');
  const search = page.getByLabel('Search efforts');
  await search.fill('exact search');
  await search.evaluate((element) => (element as HTMLInputElement).setSelectionRange(0, 5));
  const menu = page.getByRole('menu', { name: 'Text selection' });
  await expect(menu).toBeVisible();
  const copy = menu.getByRole('menuitem', { name: 'Copy', exact: true });

  await page.keyboard.press('Shift+F10');
  await expect(copy).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: 'Select all' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect
    .poll(() => search.evaluate((element) => (element as HTMLInputElement).selectionEnd))
    .toBe(12);
  await page.keyboard.press('ArrowUp');
  await expect(copy).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => copiedText(page)).toBe('exact search');

  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(search).toBeFocused();
  await page.keyboard.press('Shift+F10');
  await expect(copy).toBeFocused();
  await page.keyboard.press('End');
  await expect(menu.getByRole('menuitem', { name: 'Clear selection' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(search).toBeFocused();
  await expect(menu).toBeHidden();
});

test('dragging over the same text reopens Copy after Escape', async ({ page, browserName }) => {
  // Known Linux Chromium bug: https://github.com/zheref/watchman/issues/40
  test.fixme(
    process.platform === 'linux' && browserName === 'chromium',
    'Copy does not reopen after Escape when re-dragging the same text on Linux Chromium',
  );
  await page.goto('/efforts');
  await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
  const heading = page.getByRole('heading', { name: 'efforts', level: 1 });
  await heading.scrollIntoViewIfNeeded();
  const box = (await heading.boundingBox())!;
  const y = box.y + box.height / 2;

  async function dragHeading() {
    await page.mouse.move(box.x + 2, y);
    await page.mouse.down();
    await page.mouse.move(box.x + Math.min(box.width - 2, 100), y, { steps: 12 });
    await page.mouse.up();
  }

  await dragHeading();
  const menu = page.getByRole('menuitem', { name: 'Copy', exact: true });
  await expect(menu).toBeVisible();
  const selected = await page.evaluate(() => window.getSelection()?.toString());
  expect(selected).toBeTruthy();

  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await dragHeading();
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(selected);
  await expect(menu).toBeVisible();
});

/**
 * Records, at the window in the bubbling phase, whether anything on the page cancelled the next
 * Shift+F10 or Cmd/Ctrl+A keydown. A native page leaves both to the browser.
 */
async function watchShortcuts(page: Page) {
  await page.evaluate(() => {
    const seen: Record<string, boolean> = {};
    (window as Window & { shortcuts?: Record<string, boolean> }).shortcuts = seen;
    window.addEventListener('keydown', (event) => {
      if (event.key === 'F10' && event.shiftKey) seen.contextMenu = event.defaultPrevented;
      if (event.key.toLowerCase() === 'a' && (event.metaKey || event.ctrlKey)) {
        seen.selectAll = event.defaultPrevented;
      }
    });
  });
}

async function shortcuts(page: Page) {
  return page.evaluate(
    () => (window as Window & { shortcuts?: Record<string, boolean> }).shortcuts ?? {},
  );
}

for (const path of ['/', '/attention', '/flow', '/spend', '/metrics']) {
  test(`${path} keeps native selection: no custom menu, Shift+F10 or Select All handler`, async ({
    page,
  }) => {
    await page.goto(path);
    await expect(page.locator('[data-selection-surface]')).toHaveCount(0);
    const heading = page.getByRole('heading', { level: 1 });
    await heading.evaluate((element) => window.getSelection()?.selectAllChildren(element));
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    await expect(page.locator('[data-selection-menu]')).toHaveCount(0);

    await watchShortcuts(page);
    await page.keyboard.press('Shift+F10');
    await page.keyboard.press('Escape');
    await heading.evaluate((element) => window.getSelection()?.selectAllChildren(element));
    await page.keyboard.press('ControlOrMeta+A');
    expect(await shortcuts(page)).toEqual({ contextMenu: false, selectAll: false });
    await expect(page.locator('[data-selection-menu]')).toHaveCount(0);
    await expect(page.getByRole('menu', { name: 'Text selection' })).toHaveCount(0);
  });
}

test('/efforts still owns the selection menu and its Shift+F10 and Select All keys', async ({
  page,
}) => {
  await page.goto('/efforts');
  await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
  await expect(page.locator('[data-selection-surface]')).toHaveCount(1);
  const heading = page.getByRole('heading', { name: 'efforts', level: 1 });
  await heading.evaluate((element) => window.getSelection()?.selectAllChildren(element));
  const menu = page.getByRole('menu', { name: 'Text selection' });
  await expect(menu).toBeVisible();

  await watchShortcuts(page);
  await page.keyboard.press('Shift+F10');
  await expect(menu.getByRole('menuitem', { name: 'Copy', exact: true })).toBeFocused();
  await page.keyboard.press('ControlOrMeta+A');
  expect(await shortcuts(page)).toEqual({ contextMenu: true, selectAll: true });
});
