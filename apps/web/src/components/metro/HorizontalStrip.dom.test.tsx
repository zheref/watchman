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
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('adds a named keyboard scroll area only when the row overflows', async () => {
  width = 500;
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
  expect(container.querySelector('nav')?.getAttribute('aria-label')).toBe('Sections');
  expect(area().hasAttribute('tabindex')).toBe(false);
  expect(area().hasAttribute('role')).toBe(false);

  width = 450;
  await act(async () => callbacks.forEach((resize) => resize()));
  expect(area().tabIndex).toBe(0);
  expect(area().getAttribute('role')).toBe('group');
  expect(area().getAttribute('aria-label')).toBe('Sections scroll area');
  expect(area().querySelectorAll('li a')).toHaveLength(2);
  expect(container.querySelectorAll('button')).toHaveLength(0);

  contentWidth = 440;
  await act(async () => callbacks.forEach((resize) => resize()));
  expect(area().hasAttribute('tabindex')).toBe(false);
  expect(area().hasAttribute('aria-label')).toBe(false);
});

it('leaves keyboard input and the scroll offset to the browser', async () => {
  await render();
  const viewport = area();
  const input = container.querySelector('input')!;
  expect(viewport.tabIndex).toBe(0);
  expect(viewport.getAttribute('role')).toBe('region');
  expect(viewport.getAttribute('aria-label')).toBe('Projects');
  expect(Array.from(container.querySelectorAll('button'), (button) => button.textContent)).toEqual([
    'Second',
  ]);

  await act(async () => {
    viewport.scrollLeft = 25;
    viewport.dispatchEvent(new Event('scroll'));
    viewport.focus();
    for (const [element, key] of [
      [viewport, 'ArrowRight'],
      [viewport, 'ArrowLeft'],
      [input, 'ArrowLeft'],
    ] as const) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      expect(element.dispatchEvent(event)).toBe(true);
    }
    input.focus();
  });

  expect(document.activeElement).toBe(input);
  expect(viewport.scrollLeft).toBe(25);
});

it('resets the offset for a new sort and keeps draft input mounted', async () => {
  await render(['first', 'second'], 'default-sort');
  const input = container.querySelector('input')!;
  await act(async () => {
    input.value = 'An unpublished note';
    input.focus();
    area().scrollLeft = 50;
  });

  await render(['first', 'second'], 'default-sort');
  expect(area().scrollLeft).toBe(50);
  expect(document.activeElement).toBe(input);

  await render(['second', 'first'], 'user-sort');
  expect(area().scrollLeft).toBe(0);
  expect(container.querySelector('input')).toBe(input);
  expect(input.value).toBe('An unpublished note');
});
