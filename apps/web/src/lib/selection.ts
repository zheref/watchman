type TextControl = HTMLInputElement | HTMLTextAreaElement;
type Edges = Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>;

export type SelectedText = {
  text: string;
  startNode: Node;
  endNode: Node;
  start: number;
  end: number;
  range?: Range;
};

export function readSelection(
  menu: HTMLElement | null,
  priorFocus: HTMLElement | null,
): SelectedText | null {
  const active = menu?.contains(document.activeElement) ? priorFocus : document.activeElement;
  if (active instanceof HTMLInputElement && active.type === 'password') return null;

  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    const { selectionStart: start, selectionEnd: end } = active;
    if (start != null && end != null) {
      return start < end && active.isConnected
        ? { text: active.value.slice(start, end), startNode: active, endNode: active, start, end }
        : null;
    }
  }

  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null;

  const range = selection.getRangeAt(0);
  if (menu?.contains(range.startContainer) && menu.contains(range.endContainer)) return null;

  const text = selection.toString();
  const { startContainer, endContainer, startOffset, endOffset } = range;
  return text
    ? {
        text,
        startNode: startContainer,
        endNode: endContainer,
        start: startOffset,
        end: endOffset,
        range: range.cloneRange(),
      }
    : null;
}

function webLink(value: string) {
  if (!/^https?:\/\/[^/?#\s]+/i.test(value) || /[\s\\<>"`\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }
  try {
    const url = new URL(value);
    return !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function containingElement(node: Node) {
  return node instanceof Element ? node : node.parentElement;
}

export function selectedLink(selected: SelectedText) {
  const { text, startNode, endNode, start, end, range } = selected;
  const value = text.trim();
  if (range) {
    const anchor = containingElement(range.commonAncestorContainer)?.closest('a[href]');
    if (
      anchor instanceof HTMLAnchorElement &&
      range.toString().trim() === anchor.textContent?.trim()
    ) {
      return webLink(anchor.href);
    }

    // A range can enclose a link from its parent instead of starting inside its label.
    if (startNode === endNode && startNode instanceof Element && end === start + 1) {
      const anchor = startNode.childNodes[start];
      if (
        anchor instanceof HTMLAnchorElement &&
        range.toString().trim() === anchor.textContent?.trim()
      ) {
        return webLink(anchor.href);
      }
    }
  }

  if (startNode !== endNode) return null;
  const source = range ? startNode.textContent : (startNode as TextControl).value;
  const before = source?.[start - 1];
  const after = source?.[end];
  // A valid URL can be a prefix of a longer word, host, or path. Copy only complete tokens.
  if (
    (before && !/\s/.test(before) && text === text.trimStart()) ||
    (after && !/\s/.test(after) && text === text.trimEnd())
  )
    return null;
  return webLink(value);
}

export function selectAllText(selected: SelectedText, surface: HTMLElement) {
  if (!selected.range) {
    const control = selected.startNode as TextControl;
    control.setSelectionRange(0, control.value.length);
    return;
  }

  const first = containingElement(selected.startNode);
  const last = containingElement(selected.endNode);
  const editable =
    first instanceof HTMLElement && first.isContentEditable
      ? first.closest('[contenteditable]:not([contenteditable="false"])')
      : null;
  const range = document.createRange();
  if (editable && editable.contains(last)) {
    range.selectNodeContents(editable);
  } else {
    range.selectNodeContents(document.body);
    // The surface is the last child of the app, outside the range we select.
    range.setEndBefore(surface);
  }
  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);
}

export function clearSelectedText(selected: SelectedText) {
  if (selected.range) {
    document.getSelection()?.removeAllRanges();
  } else {
    const control = selected.startNode as TextControl;
    const caret = control.selectionDirection === 'backward' ? selected.start : selected.end;
    control.setSelectionRange(caret, caret);
  }
}

export function sameSelection(a: SelectedText | null, b: SelectedText | null) {
  return (
    a === b ||
    (a != null &&
      b != null &&
      a.text === b.text &&
      a.startNode === b.startNode &&
      a.endNode === b.endNode &&
      a.start === b.start &&
      a.end === b.end)
  );
}

const textMetrics = [
  'font',
  'font-kerning',
  'letter-spacing',
  'line-height',
  'word-spacing',
  'tab-size',
  'text-align',
  'text-indent',
  'text-transform',
  'direction',
  'padding',
];

// Text fields expose offsets but no Range. A hidden mirror gives those offsets layout
// boxes, including wrapping and the field's internal scroll position.
function controlRects(control: TextControl, start: number, end: number, bounds: DOMRect) {
  const mirror = document.createElement('div');
  mirror.setAttribute('aria-hidden', 'true');
  const style = window.getComputedStyle(control);
  for (const property of textMetrics) {
    mirror.style.setProperty(property, style.getPropertyValue(property));
  }
  Object.assign(mirror.style, {
    boxSizing: 'border-box',
    position: 'fixed',
    visibility: 'hidden',
    overflow: 'hidden',
    whiteSpace: control instanceof HTMLInputElement || control.wrap === 'off' ? 'pre' : 'pre-wrap',
    overflowWrap: 'break-word',
    left: `${bounds.left + control.clientLeft}px`,
    top: `${bounds.top + control.clientTop}px`,
    width: `${control.clientWidth}px`,
    height: `${control.clientHeight}px`,
  });
  const content = document.createTextNode(control.value);
  mirror.append(content);
  document.body.append(mirror);
  try {
    mirror.scrollTop = control.scrollTop;
    mirror.scrollLeft = control.scrollLeft;
    const range = document.createRange();
    range.setStart(content, start);
    range.setEnd(content, end);
    return Array.from(range.getClientRects());
  } finally {
    mirror.remove();
  }
}

function visiblePart(rect: Edges, viewport: Edges): Edges | null {
  const left = Math.max(rect.left, viewport.left);
  const top = Math.max(rect.top, viewport.top);
  const right = Math.min(rect.right, viewport.right);
  const bottom = Math.min(rect.bottom, viewport.bottom);
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}

const MARGIN = 8;
const GAP = 6;
const WIDTH = 152;
export const MENU_FRAME = 8;
export const MENU_ROW = 34;
export const MENU_TOUCH_ROW = 48;

export type SelectionPosition = { left: number; top: number; width: number; height: number };

export function placeMenu(anchor: Edges, viewport: Edges, targetHeight: number): SelectionPosition {
  const width = Math.min(WIDTH, Math.max(1, viewport.right - viewport.left - MARGIN * 2));
  const height = Math.min(targetHeight, Math.max(1, viewport.bottom - viewport.top - MARGIN * 2));
  const top = anchor.top - GAP - height;
  return {
    left: Math.max(
      viewport.left + MARGIN,
      Math.min(anchor.right - width, viewport.right - width - MARGIN),
    ),
    top: Math.max(
      viewport.top + MARGIN,
      Math.min(
        top >= viewport.top + MARGIN ? top : anchor.bottom + GAP,
        viewport.bottom - height - MARGIN,
      ),
    ),
    width,
    height,
  };
}

export function selectionPosition(selection: SelectedText, rows: number) {
  const screen = window.visualViewport;
  const left = screen?.offsetLeft ?? 0;
  const top = screen?.offsetTop ?? 0;
  const viewport = {
    left,
    top,
    right: left + (screen?.width ?? window.innerWidth),
    bottom: top + (screen?.height ?? window.innerHeight),
  };
  const control = selection.range ? null : (selection.startNode as TextControl);
  const bounds = control?.getBoundingClientRect();
  const clip = bounds ? visiblePart(bounds, viewport) : viewport;
  if (!clip) return null;

  const rects = selection.range
    ? Array.from(selection.range.getClientRects())
    : controlRects(control!, selection.start, selection.end, bounds!);
  const anchor = rects.map((rect) => visiblePart(rect, clip)).findLast(Boolean) ?? (bounds && clip);
  const rowHeight = window.matchMedia('(any-pointer: coarse)').matches ? MENU_TOUCH_ROW : MENU_ROW;
  const targetHeight = rows * rowHeight + MENU_FRAME;
  return anchor ? placeMenu(anchor, viewport, targetHeight) : null;
}

export async function copySelection(text: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Some browsers expose the API while denying clipboard writes.
  }

  // Supply only the selected plain text without moving focus or changing the native selection.
  let written = false;
  const onCopy = (event: ClipboardEvent) => {
    event.preventDefault();
    event.clipboardData?.setData('text/plain', text);
    written = event.clipboardData != null;
  };
  document.addEventListener('copy', onCopy, { capture: true, once: true });
  try {
    return document.execCommand?.('copy') === true && written;
  } catch {
    return false;
  } finally {
    document.removeEventListener('copy', onCopy, true);
  }
}
