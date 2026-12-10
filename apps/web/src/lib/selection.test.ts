// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copySelection, placeMenu, readSelection, selectionPosition } from './selection';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, 'execCommand');
  document.body.replaceChildren();
  document.getSelection()?.removeAllRanges();
});

describe('selection positioning', () => {
  it('clamps the popup to the visible viewport after flipping below a top-edge selection', () => {
    expect(
      placeMenu(
        { left: 190, right: 220, top: 24, bottom: 38 },
        { left: 20, right: 220, top: 20, bottom: 85 },
      ),
    ).toEqual({ left: 104, top: 39, width: 108, height: 38 });
  });

  it('uses visual viewport coordinates and falls back to the text control bounds', () => {
    const input = document.createElement('input');
    document.body.append(input);
    input.value = 'text';
    input.focus();
    input.select();
    vi.spyOn(input, 'getBoundingClientRect').mockReturnValue(new DOMRect(50, 30, 30, 20));
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([] as unknown as DOMRectList);
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: { offsetLeft: 48, offsetTop: 20, width: 50, height: 45 },
    });
    try {
      expect(selectionPosition(readSelection(null, null)!)).toEqual({
        left: 56,
        top: 28,
        width: 34,
        height: 29,
      });
    } finally {
      Reflect.deleteProperty(window, 'visualViewport');
    }
  });
});

describe('clipboard fallback', () => {
  it('writes the exact plain text when the Clipboard API is unavailable', async () => {
    vi.spyOn(navigator, 'clipboard', 'get').mockReturnValue(undefined as unknown as Clipboard);
    const payload = new DataTransfer();
    const event = new ClipboardEvent('copy', { clipboardData: payload, cancelable: true });
    document.execCommand = vi.fn(() => {
      document.dispatchEvent(event);
      return true;
    });
    expect(await copySelection('  selected\n')).toBe(true);
    expect(document.execCommand).toHaveBeenCalledWith('copy');
    expect(payload.getData('text/plain')).toBe('  selected\n');
    expect(event.defaultPrevented).toBe(true);

    const unrelated = new ClipboardEvent('copy', { clipboardData: payload, cancelable: true });
    document.dispatchEvent(unrelated);
    expect(unrelated.defaultPrevented).toBe(false);
  });

  it('reports copy failure when the fallback throws or supplies no clipboard data', async () => {
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('no access'));
    document.execCommand = vi.fn(() => {
      document.dispatchEvent(new ClipboardEvent('copy', { cancelable: true }));
      return true;
    });
    expect(await copySelection('text')).toBe(false);
    document.execCommand = vi.fn(() => {
      throw new Error('copy denied');
    });
    expect(await copySelection('text')).toBe(false);
  });
});
