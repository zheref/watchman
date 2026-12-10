// @vitest-environment happy-dom
import { ChakraProvider } from '@chakra-ui/react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { system } from '@/theme/system';
import { HorizontalLoop } from './HorizontalLoop';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let width: number;
const callbacks = new Set<() => void>();
const area = () => container.querySelector<HTMLElement>('[role="region"]')!;
const items = () => Array.from(container.querySelectorAll<HTMLElement>('[data-loop-item]'));
const arrows = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[aria-controls]'));

function render(order = ['first', 'second'], resetKey?: string) {
  return act(async () => {
    root.render(
      <ChakraProvider value={system}>
        <HorizontalLoop label="Projects" resetKey={resetKey}>
          {order.map((key) =>
            key === 'first' ? (
              <input aria-label="First" defaultValue="Draft" key={key} />
            ) : (
              <button key={key}>Second</button>
            ),
          )}
        </HorizontalLoop>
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
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.hasAttribute('data-loop-item') ? 220 : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.hasAttribute('data-loop-item') ? items().indexOf(this) * 228 : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    return new DOMRect(0, 0, this === items()[0]?.parentElement ? 448 : 0, 100);
  });
  const readStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
    if (element === items()[0]?.parentElement) {
      const start = parseFloat(
        (element as HTMLElement).style.getPropertyValue('--metro-loop-start'),
      );
      return { left: `${16 + (start || 0)}px`, columnGap: '8px' } as CSSStyleDeclaration;
    }
    return readStyle(element, pseudo);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('exposes arrow controls only while the items exceed the available width', async () => {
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
  await act(async () => arrows()[0]!.click());
  expect(items()[1]?.style.transform).toBe('translateX(-672px)');

  width = 500;
  await act(async () => callbacks.forEach((resize) => resize()));
  expect(area().scrollLeft).toBe(0);
  expect(items()[1]?.style.transform).toBe('');
  expect(arrows()).toHaveLength(0);
});

it('wraps barely overflowing items in either direction without remounting an input', async () => {
  await render();
  const input = container.querySelector('input')!;
  const start = area().scrollLeft;
  expect(start).toBe(2688);
  const lastStopOfPreviousTurn = start - 672 + 18;
  await act(async () => {
    input.value = 'An unpublished note';
    input.focus();
  });
  await press(input, 'ArrowLeft');
  expect(area().scrollLeft).toBe(start);
  await press(area(), 'ArrowLeft');
  expect(area().scrollLeft).toBe(lastStopOfPreviousTurn);
  expect(items()[0]?.style.transform).toBe('translateX(-672px)');
  expect(items()[1]?.style.transform).toBe('translateX(-672px)');
  await act(async () => arrows()[1]!.click());
  expect(area().scrollLeft).toBe(start);

  for (const physicalEdge of [0, start * 2]) {
    await act(async () => {
      area().scrollLeft = physicalEdge;
      area().dispatchEvent(new Event('scroll'));
    });
    expect(area().scrollLeft).toBe(start);
  }

  await press(area(), 'ArrowLeft');
  await render(['second', 'first']);
  expect(area().scrollLeft).toBe(lastStopOfPreviousTurn);
  await render(['first', 'second'], 'user-sort');
  expect(area().scrollLeft).toBe(start);
  expect(container.querySelectorAll('input')).toHaveLength(1);
  expect(container.querySelector('input')).toBe(input);
  expect(input.value).toBe('An unpublished note');
  expect(document.activeElement).toBe(input);
});

it('settles on either packed edge after native panning stops in the wrap space', async () => {
  await render();
  const start = area().scrollLeft;
  for (const [move, stop] of [
    [300, 18],
    [500, 672],
  ] as const) {
    await act(async () => {
      area().scrollLeft = start + move;
      area().dispatchEvent(new Event('scroll'));
      area().dispatchEvent(new Event('scrollend'));
    });
    expect(area().scrollLeft).toBe(start + stop);
  }
});
