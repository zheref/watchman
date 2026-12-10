'use client';

import { chakra, VisuallyHidden } from '@chakra-ui/react';
import { useEffect, useRef, useState } from 'react';
import {
  copySelection,
  readSelection,
  sameSelection,
  selectionPosition,
  type SelectedText,
  type SelectionPosition,
} from '@/lib/selection';

type CopyStatus = 'idle' | 'copying' | 'copied' | 'failed';
const LABEL = { idle: 'Copy', copying: 'Copying…', copied: 'Copied', failed: 'Try again' };

export function SelectionMenu() {
  const button = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const active = useRef<SelectedText | null>(null);
  const copying = useRef<SelectedText | null>(null);
  const [position, setPosition] = useState<SelectionPosition | null>(null);
  const [status, setStatus] = useState<CopyStatus>('idle');

  useEffect(() => {
    let frame = 0;
    let pointer: number | null = null;
    let dismissed: SelectedText | null = null;
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };

    function dismiss() {
      dismissed = active.current;
      active.current = null;
      copying.current = null;
      setPosition(null);
      setStatus('idle');
      if (button.current && document.activeElement === button.current) {
        returnFocus.current?.focus({ preventScroll: true });
      }
      returnFocus.current = null;
    }

    function sync() {
      frame = 0;
      if (pointer != null) return;
      const next = readSelection(button.current, returnFocus.current);
      if (dismissed && sameSelection(next, dismissed)) return;
      dismissed = null;

      if (!next) {
        if (active.current) dismiss();
        dismissed = null;
        return;
      }
      if (!sameSelection(next, active.current)) {
        active.current = next;
        copying.current = null;
        setStatus('idle');
      }

      const nextPosition = selectionPosition(next);
      setPosition((current) =>
        current?.left === nextPosition?.left &&
        current?.top === nextPosition?.top &&
        current?.width === nextPosition?.width &&
        current?.height === nextPosition?.height
          ? current
          : nextPosition,
      );
    }

    function schedule() {
      if (!frame) frame = window.requestAnimationFrame(sync);
    }

    function selectionChanged() {
      // A drag can select the same range again before the menu is allowed to reopen.
      if (pointer != null && dismissed) {
        const next = readSelection(button.current, returnFocus.current);
        if (!sameSelection(next, dismissed)) dismissed = null;
      }
      schedule();
    }

    function isButton(target: EventTarget | null) {
      return target instanceof Node && button.current?.contains(target);
    }

    function pointerDown(event: PointerEvent) {
      if (isButton(event.target)) return;
      if (event.isPrimary && event.button === 0) pointer = event.pointerId;
      if (active.current) dismiss();
    }

    function pointerEnd(event: PointerEvent) {
      if (event.pointerId === pointer) pointer = null;
      schedule();
    }

    function focusIn(event: FocusEvent) {
      if (isButton(event.target)) {
        returnFocus.current =
          event.relatedTarget instanceof HTMLElement ? event.relatedTarget : null;
      } else if (active.current) {
        dismiss();
        schedule();
      }
    }

    function keyDown(event: KeyboardEvent) {
      if (!button.current || event.defaultPrevented || event.isComposing) return;
      if (event.key === 'Escape') {
        dismiss();
      } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        button.current.focus({ preventScroll: true });
      }
    }

    function windowBlur() {
      pointer = null;
      if (active.current) dismiss();
    }

    document.addEventListener('selectionchange', selectionChanged, options);
    document.addEventListener('select', selectionChanged, options);
    document.addEventListener('keyup', schedule, options);
    document.addEventListener('input', schedule, options);
    document.addEventListener('pointerdown', pointerDown, options);
    window.addEventListener('pointerup', pointerEnd, options);
    window.addEventListener('pointercancel', pointerEnd, options);
    document.addEventListener('focusin', focusIn, options);
    document.addEventListener('keydown', keyDown, { signal: listeners.signal });
    window.addEventListener('scroll', schedule, { ...options, passive: true });
    window.addEventListener('resize', schedule, options);
    window.addEventListener('blur', windowBlur, { signal: listeners.signal });
    window.visualViewport?.addEventListener('scroll', schedule, options);
    window.visualViewport?.addEventListener('resize', schedule, options);
    return () => {
      listeners.abort();
      window.cancelAnimationFrame(frame);
      active.current = null;
      copying.current = null;
    };
  }, []);

  async function copy() {
    const selected = active.current;
    if (!selected || copying.current) return;
    const current = readSelection(button.current, returnFocus.current);
    if (!sameSelection(current, selected)) return;
    copying.current = selected;
    setStatus('copying');
    const success = await copySelection(selected.text);
    if (copying.current === selected) {
      copying.current = null;
      setStatus(success ? 'copied' : 'failed');
    }
  }

  return (
    <>
      {position && (
        <chakra.button
          ref={button}
          type="button"
          data-selection-menu=""
          aria-label="Copy selection"
          aria-keyshortcuts="Shift+F10"
          aria-disabled={status === 'copying'}
          title="Copy selection"
          onPointerDown={(event) => event.preventDefault()}
          onClick={copy}
          position="fixed"
          userSelect="none"
          zIndex="popover"
          style={position}
          bg="bg.panel"
          color="fg"
          border="1px solid"
          borderColor="border"
          borderTopColor="focusRing"
          borderRadius="none"
          shadow="md"
          fontSize="sm"
          fontWeight="semibold"
          lineHeight="short"
          _hover={{ bg: 'tile.cobalt', color: 'tile.fg' }}
          _focusVisible={{ outline: '2px solid', outlineColor: 'focusRing', outlineOffset: '2px' }}
        >
          {LABEL[status]}
        </chakra.button>
      )}
      <VisuallyHidden role="status" userSelect="none">
        {status === 'copied' ? 'Copied' : status === 'failed' ? 'Could not copy. Try again.' : ''}
      </VisuallyHidden>
    </>
  );
}
