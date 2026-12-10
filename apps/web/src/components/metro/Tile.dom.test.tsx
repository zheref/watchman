// @vitest-environment happy-dom
import { ChakraProvider } from '@chakra-ui/react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { system } from '@/theme/system';
import { Tile } from './Tile';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('opens a stretched title from body clicks, but preserves inner links and selections', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ChakraProvider value={system}>
        <Tile title="Flow" titleHref="/flow" caption="done this week">
          <a href="/inner">inner</a>
        </Tile>
      </ChakraProvider>,
    );
  });
  const title = container.querySelector<HTMLAnchorElement>('[data-part=title-link]')!;
  const open = vi.spyOn(title, 'click').mockImplementation(() => {});
  const caption = container.querySelector<HTMLElement>('[data-part=caption]')!;
  await act(async () => caption.click());
  expect(open).toHaveBeenCalledTimes(1);
  const inner = container.querySelector<HTMLAnchorElement>('a[href="/inner"]')!;
  inner.addEventListener('click', (event) => event.preventDefault());
  await act(async () => inner.click());
  expect(open).toHaveBeenCalledTimes(1);
  const selection = window.getSelection()!;
  const range = document.createRange();
  range.selectNodeContents(caption);
  selection.removeAllRanges();
  selection.addRange(range);
  await act(async () => caption.click());
  expect(open).toHaveBeenCalledTimes(1);
  selection.removeAllRanges();
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});
