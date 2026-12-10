// @vitest-environment happy-dom
import { ChakraProvider } from '@chakra-ui/react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { system } from '@/theme/system';
import { HorizontalStrip } from './HorizontalStrip';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let width: number;
let contentWidth: number;
const callbacks = new Set<() => void>();
const area = () => container.querySelector<HTMLElement>('[data-scroll-viewport]')!;
const arrows = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[aria-controls]'));
const disabledArrows = () =>
  arrows().map((button) => button.getAttribute('aria-disabled') === 'true');

function render(order = ['first', 'second'], resetKey?: string) {
  return act(async () => {
    root.render(
      <ChakraProvider value={system}>
        <HorizontalStrip label="Projects" resetKey={resetKey}>
          {order.map((key) =>
            key === 'first' ? (
              <input aria-label="First" defaultValue="Draft" key={key} />
            ) : (
              <button key={key}>Second</button>
            ),
          )}
        </HorizontalStrip>
      </ChakraProvider>,
    );
  });
}

function press(element: HTMLElement, key: string) {
  return act(async () => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  width = 450;
  contentWidth = 500;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly callback: () => void) {
        callbacks.add(callback);
      }
      observe() {}
      disconnect() {
        callbacks.delete(this.callback);
      }
    },
  );
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this === area() ? width : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this === area() ? Math.max(width, contentWidth) : 0;
  });
  const setScrollLeft = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollLeft')!.set!;
  vi.spyOn(Element.prototype, 'scrollLeft', 'set').mockImplementation(function (
    this: Element,
    left: number,
  ) {
    // Happy DOM stores scrollLeft as-is. A browser clamps it to the native scroll limits.
    const position = this === area() ? Math.min(Math.max(0, contentWidth - width), left) : left;
    setScrollLeft.call(this, Math.max(0, position));
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('shows arrows and makes the viewport tabbable only when the row overflows', async () => {
  width = 500;
  await render();
  expect(area().scrollLeft).toBe(0);
  expect(area().hasAttribute('tabindex')).toBe(false);
  expect(arrows()).toHaveLength(0);

  width = 450;
  await act(async () => callbacks.forEach((resize) => resize()));
  expect(area().tabIndex).toBe(0);
  expect(arrows().map((button) => button.getAttribute('aria-label'))).toEqual([
    'Scroll Projects left',
    'Scroll Projects right',
  ]);
  expect(disabledArrows()).toEqual([true, false]);

  contentWidth = 440;
  await act(async () => callbacks.forEach((resize) => resize()));
  expect(area().hasAttribute('tabindex')).toBe(false);
  expect(arrows()).toHaveLength(0);
});

it('stops button and keyboard navigation at the native edges and preserves focus', async () => {
  await render();
  const right = arrows()[1]!;
  await act(async () => {
    right.focus();
    right.click();
  });
  expect(area().scrollLeft).toBe(50);
  expect(disabledArrows()).toEqual([false, true]);
  expect(document.activeElement).toBe(right);
  await act(async () => right.click());
  expect(area().scrollLeft).toBe(50);
  expect(document.activeElement).toBe(right);

  await act(async () => area().focus());
  await press(area(), 'ArrowRight');
  expect(area().scrollLeft).toBe(50);
  await press(area(), 'ArrowLeft');
  expect(area().scrollLeft).toBe(0);
  await press(area(), 'ArrowLeft');
  expect(area().scrollLeft).toBe(0);
  expect(disabledArrows()).toEqual([true, false]);
  expect(document.activeElement).toBe(area());

  await press(area(), 'ArrowRight');
  await act(async () => arrows()[0]!.click());
  expect(area().scrollLeft).toBe(0);
});

it('leaves native scrolling where it stops and uses scroll events to update controls', async () => {
  await render();
  for (const [left, disabled] of [
    [50, [false, true]],
    [19.5, [false, false]],
    [0, [true, false]],
  ] as const) {
    await act(async () => {
      area().scrollLeft = left;
      area().dispatchEvent(new Event('scroll'));
      area().dispatchEvent(new Event('scrollend'));
    });
    expect(area().scrollLeft).toBe(left);
    expect(disabledArrows()).toEqual(disabled);
  }
});

it('keeps normal input keys and preserves a draft when a sort resets the scroll position', async () => {
  await render();
  const input = container.querySelector('input')!;
  await act(async () => {
    input.value = 'An unpublished note';
    input.focus();
  });
  await press(area(), 'ArrowRight');
  await press(input, 'ArrowLeft');
  expect(area().scrollLeft).toBe(50);

  await render();
  expect(area().scrollLeft).toBe(50);
  expect(document.activeElement).toBe(input);

  await render(['second', 'first'], 'user-sort');
  expect(area().scrollLeft).toBe(0);
  expect(disabledArrows()).toEqual([true, false]);
  expect(container.querySelectorAll('input')).toHaveLength(1);
  expect(container.querySelector('input')).toBe(input);
  expect(input.value).toBe('An unpublished note');
});

it('reveals partly clipped navigation links and their focus outlines in both directions', async () => {
  width = 375;
  contentWidth = 500;
  await act(async () =>
    root.render(
      <ChakraProvider value={system}>
        <HorizontalStrip label="Sections" navigation>
          <a href="/start">Start</a>
          <a href="/metrics">Metrics</a>
        </HorizontalStrip>
      </ChakraProvider>,
    ),
  );
  const viewport = area();
  const [start, metrics] = Array.from(container.querySelectorAll('a'));
  vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(0, 0, width, 48),
  );
  vi.spyOn(start!, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(16 - viewport.scrollLeft, 6, 60, 36),
  );
  vi.spyOn(metrics!, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(350 - viewport.scrollLeft, 6, 60, 36),
  );
  vi.spyOn(start!, 'matches').mockReturnValue(true);
  const metricsFocus = vi.spyOn(metrics!, 'matches').mockReturnValue(false);

  await act(async () => metrics!.focus());
  expect(viewport.scrollLeft).toBe(0);

  metricsFocus.mockReturnValue(true);
  await act(async () => {
    viewport.focus();
    metrics!.focus();
  });
  expect(document.activeElement).toBe(metrics);
  expect(metrics!.getBoundingClientRect().right).toBe(369);

  await act(async () => start!.focus());
  expect(document.activeElement).toBe(start);
  expect(start!.getBoundingClientRect().left).toBe(6);
});
