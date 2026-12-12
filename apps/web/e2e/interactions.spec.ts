import { expect, test, type Page } from '@playwright/test';

test.beforeEach(async ({ page }) => {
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

test('arrow cursor, hover feedback, focus, and editing work together', async ({
  browserName,
  page,
}) => {
  await page.goto('/');
  await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
  const button = page.getByRole('button', { name: 'Customise tiles' });
  const heading = page.getByRole('heading', { name: 'start', level: 1 });
  for (const item of [button, heading, page.getByRole('link', { name: 'Attention details' })]) {
    await expect(item).toHaveCSS('cursor', 'default');
  }
  const normal = await button.evaluate((el) => getComputedStyle(el).backgroundImage);
  await button.hover();
  await expect
    .poll(() => button.evaluate((el) => getComputedStyle(el).backgroundImage))
    .not.toBe(normal);
  await button.click();
  await expect(page.getByRole('button', { name: 'Move Attention up' })).toHaveCSS(
    'cursor',
    'default',
  );
  await page.getByRole('button', { name: 'Done customising' }).focus();
  await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
  await expect(page.getByRole('checkbox', { name: 'Show Attention' })).toBeFocused();
  await page.goto('/efforts');
  const search = page.getByLabel('Search efforts');
  await expect(search).toHaveCSS('cursor', 'default');
  await search.fill('shell');
  await expect(search).toHaveValue('shell');
  await search.clear();
});

test('stretched dashboard tile lights up without stealing its inner link', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
  const tile = page.locator('[data-tile-slot="attention"] [data-part="root"]');
  const inner = tile.locator('[data-part="body"] a').first();
  const normal = await tile.evaluate((el) => getComputedStyle(el).backgroundImage);
  await inner.hover();
  await expect
    .poll(() => tile.evaluate((el) => getComputedStyle(el).backgroundImage))
    .not.toBe(normal);
  const href = await inner.getAttribute('href');
  expect(href).toBeTruthy();
  expect(
    await inner.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    }),
  ).toBe(true);
});

test('pointer drag selects ordinary text and copies exactly that selection', async ({ page }) => {
  await stubClipboard(page);
  await page.goto('/');
  await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
  const heading = page.getByRole('heading', { name: 'start', level: 1 });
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
    await page.goto('/');
    await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
    const heading = page.getByRole('heading', { name: 'start', level: 1 });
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

test('dragging across dashboard tile text selects it without navigating', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
  const tile = page.locator('[data-tile-slot="flow"] [data-part="root"]');
  const text = tile.locator('[data-part="caption"]');
  await text.scrollIntoViewIfNeeded();
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((animation) => animation.finished)),
  );
  const box = await text.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const rect = range.getClientRects()[0]!;
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  });
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + Math.min(box.width - 2, 120), box.y + box.height / 2, {
    steps: 12,
  });
  await page.mouse.up();
  expect(
    (await page.evaluate(() => window.getSelection()?.toString() ?? '')).length,
  ).toBeGreaterThan(0);
  await expect(page).toHaveURL('/');
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await text.click();
  await expect(page).toHaveURL('/flow');
});

test('Select All copies page text while the Copy popup is already open', async ({ page }) => {
  await stubClipboard(page);
  await page.goto('/');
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
  await page.goto('/');
  await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
  const link = page.getByRole('link', { name: 'Attention details' });
  await link.scrollIntoViewIfNeeded();
  const href = await link.evaluate((element) => {
    window.getSelection()?.selectAllChildren(element);
    return (element as HTMLAnchorElement).href;
  });
  const menu = page.getByRole('menu', { name: 'Text selection' });
  await menu.getByRole('menuitem', { name: 'Copy link' }).click();
  await expect.poll(() => copiedText(page)).toBe(href);
  await expect(page.getByRole('status').filter({ hasText: 'Link copied' })).toBeVisible();
  await expect(page).toHaveURL('/');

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

test('dragging over the same text reopens Copy after Escape', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('live-effort-status')).toContainText('Efforts collected');
  const heading = page.getByRole('heading', { name: 'start', level: 1 });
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
