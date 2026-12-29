// @vitest-environment happy-dom
import { ChakraProvider } from '@chakra-ui/react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { system } from '@/theme/system';
import { SelectionMenu } from './SelectionMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let frame: FrameRequestCallback | undefined;
let writeText = vi.fn<(text: string) => Promise<void>>();
const sentence = 'Pick  the exact text.';
const popup = () => container.querySelector<HTMLDivElement>('[data-selection-menu]');
const item = (name: string) => popup()?.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`);
const copyItem = () => item('Copy');
const status = () => container.querySelector('[role="status"]')?.textContent;
const text = () => container.querySelector('p')!.firstChild as Text;
const control = <T extends HTMLElement>(tag: string) => container.querySelector<T>(tag)!;
const rects = (...rects: DOMRect[]) => rects as unknown as DOMRectList;

async function flush(action: () => unknown) {
  await act(async () => {
    action();
    document.dispatchEvent(new Event('selectionchange'));
    const pending = frame;
    frame = undefined;
    pending?.(0);
  });
}

function select(start = 4, end = 15) {
  const range = document.createRange();
  range.setStart(text(), start);
  range.setEnd(text(), end);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
}

function key(key: string, options?: KeyboardEventInit) {
  return (document.activeElement ?? document).dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }),
  );
}

function pointer(target: EventTarget, type: string) {
  return target.dispatchEvent(
    new PointerEvent(type, {
      pointerId: 1,
      isPrimary: true,
      button: 0,
      bubbles: true,
      cancelable: true,
    }),
  );
}

beforeEach(async () => {
  frame = undefined;
  writeText = vi.fn().mockResolvedValue(undefined);
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frame = callback;
    return 1;
  });
  vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue(
    rects(new DOMRect(130, 100, 100, 20)),
  );
  vi.spyOn(navigator, 'clipboard', 'get').mockReturnValue({ writeText } as unknown as Clipboard);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <ChakraProvider value={system}>
        <p>{sentence}</p>
        <input defaultValue="N  exact value" />
        <textarea defaultValue={'Row one\nRow two'} />
        <input type="password" defaultValue="private" />
        <a href="https://example.com/issue">
          <span>Public</span> issue
        </a>
        <button>Outside</button>
        <SelectionMenu />
      </ChakraProvider>,
    ),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
});

describe('SelectionMenu', () => {
  it('opens after a drag, copies the exact text, and retains the native selection', async () => {
    const paragraph = control('p');
    await flush(() => {
      pointer(paragraph, 'pointerdown');
      select();
    });
    expect(popup()).toBeNull();
    await flush(() => pointer(window, 'pointerup'));
    const copy = copyItem()!;
    expect(popup()?.getAttribute('role')).toBe('menu');
    expect(popup()?.style.left).toBe('78px');
    expect(popup()?.style.top).toBe('126px');

    await act(async () => {
      expect(pointer(copy, 'pointerdown')).toBe(false);
      copy.click();
    });
    expect(writeText).toHaveBeenCalledOnce();
    expect(writeText).toHaveBeenCalledWith('  the exact');
    expect(document.getSelection()?.toString()).toBe('  the exact');
    expect(status()).toBe('Copied');
  });

  it('moves focus on the context-menu shortcut and restores it on Escape', async () => {
    const input = control<HTMLInputElement>('input');
    vi.spyOn(input, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 80, 300, 45));
    await flush(() => {
      input.focus();
      input.setSelectionRange(1, 8, 'backward');
    });
    expect(document.activeElement).toBe(input);
    await act(async () => expect(key('F10', { shiftKey: true })).toBe(false));
    expect(document.activeElement).toBe(copyItem());
    await act(async () => copyItem()!.click());
    expect(writeText).toHaveBeenCalledWith('  exact');
    await flush(() => key('Escape'));
    expect(popup()).toBeNull();
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(1);
    expect(input.selectionDirection).toBe('backward');
    await flush(() => input.setSelectionRange(2, 7));
    expect(popup()).not.toBeNull();
  });

  it('handles textarea selection and excludes password inputs', async () => {
    const textarea = control<HTMLTextAreaElement>('textarea');
    vi.spyOn(textarea, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 80, 300, 45));
    await flush(() => {
      textarea.focus();
      textarea.setSelectionRange(4, 14);
    });
    await act(async () => copyItem()!.click());
    expect(writeText).toHaveBeenCalledWith('one\nRow tw');
    const password = control<HTMLInputElement>('input[type="password"]');
    await flush(() => {
      password.focus();
      password.select();
    });
    expect(popup()).toBeNull();
  });

  it('traverses the menu and selects or clears the focused field', async () => {
    const input = control<HTMLInputElement>('input');
    vi.spyOn(input, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 140, 300, 45));
    await flush(() => {
      input.focus();
      input.setSelectionRange(1, 8);
    });
    await act(async () => key('F10', { shiftKey: true }));
    await act(async () => key('ArrowDown'));
    expect(document.activeElement).toBe(item('Select all'));
    await act(async () => item('Select all')!.click());
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    await act(async () => key('Home'));
    expect(document.activeElement).toBe(copyItem());
    await act(async () => copyItem()!.click());
    expect(writeText).toHaveBeenCalledWith(input.value);
    await act(async () => key('ArrowUp'));
    expect(document.activeElement).toBe(item('Clear selection'));
    await flush(() => item('Clear selection')!.click());
    expect(input.selectionStart).toBe(input.selectionEnd);
    expect(popup()).toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it('returns focus to Copy when Select all removes the focused Copy link action', async () => {
    const input = control<HTMLInputElement>('input');
    const url = 'https://example.com';
    vi.spyOn(input, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 140, 300, 45));
    await flush(() => {
      input.value = `${url} other`;
      input.focus();
      input.setSelectionRange(0, url.length);
    });

    await act(async () => key('F10', { shiftKey: true }));
    await act(async () => key('ArrowDown'));
    expect(document.activeElement).toBe(item('Copy link'));
    await act(async () => expect(key('a', { ctrlKey: true })).toBe(false));
    expect(item('Copy link')).toBeNull();
    expect(document.activeElement).toBe(copyItem());
    expect(input.selectionEnd).toBe(input.value.length);

    await flush(() => key('Escape'));
    expect(popup()).toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it('copies a link destination and keeps it separate from the selected label', async () => {
    const link = control<HTMLAnchorElement>('a');
    await flush(() => document.getSelection()?.selectAllChildren(link));
    await act(async () => item('Copy link')!.click());
    expect(writeText).toHaveBeenLastCalledWith('https://example.com/issue');
    expect(status()).toBe('Link copied');
    expect(document.getSelection()?.toString()).toBe('Public issue');
    await act(async () => copyItem()!.click());
    expect(writeText).toHaveBeenLastCalledWith('Public issue');
  });

  it('selects page text without menu labels or clipboard feedback', async () => {
    await flush(() => select());
    await act(async () => copyItem()!.click());
    await flush(() => item('Select all')!.click());
    const selected = document.getSelection()?.toString();
    expect(selected).toContain(sentence);
    expect(selected).toContain('Outside');
    expect(selected).not.toMatch(/Cop(?:y|ied)|Select all|Clear selection/);
    await act(async () => copyItem()!.click());
    expect(writeText).toHaveBeenLastCalledWith(selected);
  });

  it('dismisses on collapse and outside pointer events without reopening the same selection', async () => {
    await flush(() => select());
    expect(popup()).not.toBeNull();
    const outside = control('button');
    await flush(() => {
      pointer(outside, 'pointerdown');
      pointer(window, 'pointerup');
    });
    expect(popup()).toBeNull();
    await flush(() => select(0, 4));
    expect(popup()).not.toBeNull();
    await flush(() => document.getSelection()?.collapse(text(), 0));
    expect(popup()).toBeNull();
  });

  it('keeps an escaped selection dismissed until the user selects it again', async () => {
    await flush(() => select());
    await flush(() => key('Escape'));
    await flush(() => window.dispatchEvent(new Event('scroll')));
    expect(popup()).toBeNull();
    await flush(() => key('F10', { shiftKey: true }));
    expect(document.activeElement).toBe(copyItem());
    await flush(() => key('Escape'));
    expect(popup()).toBeNull();

    await flush(() => {
      pointer(control('p'), 'pointerdown');
      document.getSelection()?.collapse(text(), 4);
    });
    await flush(() => select());
    expect(popup()).toBeNull();
    await flush(() => pointer(window, 'pointerup'));
    expect(popup()).not.toBeNull();
  });

  it('announces copy failures, supports retry, and ignores a superseded result', async () => {
    writeText.mockRejectedValueOnce(new Error('permission denied'));
    await flush(() => select());
    await act(async () => copyItem()!.click());
    expect(status()).toBe('Could not copy. Try again.');
    await act(async () => copyItem()!.click());
    expect(status()).toBe('Copied');

    let resolve!: () => void;
    writeText.mockImplementationOnce(
      () =>
        new Promise<void>((done) => {
          resolve = done;
        }),
    );
    await act(async () => {
      copyItem()!.click();
      copyItem()!.click();
    });
    expect(writeText).toHaveBeenCalledTimes(3);
    expect(copyItem()?.getAttribute('aria-disabled')).toBe('true');
    await flush(() => select(0, 4));
    await act(async () => resolve());
    expect(status()).toBe('');
    expect(copyItem()?.getAttribute('aria-disabled')).toBeNull();
  });

  it('dismisses on window blur and releases pointer tracking', async () => {
    await flush(() => select());
    expect(popup()).not.toBeNull();
    await flush(() => window.dispatchEvent(new Event('blur')));
    expect(popup()).toBeNull();
    await flush(() => {
      pointer(control('p'), 'pointerdown');
      select(0, 4);
      pointer(window, 'pointercancel');
    });
    expect(popup()).not.toBeNull();
  });

  it('leaves the context-menu shortcut alone for an offscreen selection', async () => {
    const previousFocus = control<HTMLButtonElement>('button');
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue(rects(new DOMRect(5, -30, 50, 16)));
    await flush(() => {
      previousFocus.focus();
      select();
    });
    expect(popup()).toBeNull();
    await act(async () => expect(key('F10', { shiftKey: true })).toBe(true));
    expect(document.activeElement).toBe(previousFocus);

    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue(rects(new DOMRect(5, 2, 50, 16)));
    await flush(() => window.dispatchEvent(new Event('scroll')));
    expect(popup()).not.toBeNull();
    expect(document.activeElement).toBe(previousFocus);
  });

  it('repositions while scrolling and hides when the selection leaves the viewport', async () => {
    await flush(() => select());
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue(rects(new DOMRect(5, 2, 50, 16)));
    await flush(() => window.dispatchEvent(new Event('scroll')));
    expect(popup()?.style.top).toBe('24px');
    expect(popup()?.style.left).toBe('8px');
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue(rects(new DOMRect(5, -20, 50, 16)));
    await flush(() => window.dispatchEvent(new Event('resize')));
    expect(popup()).toBeNull();
  });
});
