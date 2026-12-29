'use client';

import { chakra, VisuallyHidden } from '@chakra-ui/react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  clearSelectedText,
  copySelection,
  MENU_ROW,
  MENU_TOUCH_ROW,
  readSelection,
  sameSelection,
  selectAllText,
  selectedLink,
  selectionPosition,
  type SelectedText,
  type SelectionPosition,
} from '@/lib/selection';

const actions = {
  copy: {
    label: 'Copy',
    icon: 'M7 7h9v11H7z M4 14H3V3h9v1',
    success: 'Copied',
  },
  'copy-link': {
    label: 'Copy link',
    icon: 'm8 12 4-4 M8 14l-1 1a3 3 0 0 1-4-4l3-3a3 3 0 0 1 4 0 M12 6l1-1a3 3 0 0 1 4 4l-3 3a3 3 0 0 1-4 0',
    success: 'Link copied',
  },
  'select-all': {
    label: 'Select all',
    icon: 'M6 3H3v3 M8 3h4 M14 3h3v3 M3 8v4 M17 8v4 M3 14v3h3 M8 17h4 M17 14v3h-3 M7 7h6v6H7z',
  },
  clear: {
    label: 'Clear selection',
    icon: 'M6 3H3v3 M14 3h3v3 M3 14v3h3 M17 14v3h-3 M7 7l6 6 M13 7l-6 6',
  },
} as const;

type Action = keyof typeof actions;
type CopyAction = 'copy' | 'copy-link';
type Feedback = { action: CopyAction; status: 'copying' | 'copied' | 'failed' };
type Popup = { position: SelectionPosition; link: string | null };

const textActions: Action[] = ['copy', 'select-all', 'clear'];
const linkActions: Action[] = ['copy', 'copy-link', 'select-all', 'clear'];

export function SelectionMenu() {
  const surface = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  const copyLinkButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const active = useRef<SelectedText | null>(null);
  const dismissed = useRef<SelectedText | null>(null);
  const copying = useRef<SelectedText | null>(null);
  const focusOnOpen = useRef(false);
  const [popup, setPopup] = useState<Popup | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const dismiss = useCallback((restoreFocus = false) => {
    if (active.current) dismissed.current = active.current;
    active.current = null;
    copying.current = null;
    focusOnOpen.current = false;
    setPopup(null);
    setFeedback(null);
    const previous = returnFocus.current;
    returnFocus.current = null;
    if (restoreFocus && menu.current?.contains(document.activeElement)) {
      previous?.focus({ preventScroll: true });
    }
  }, []);

  const showSelection = useCallback((next: SelectedText) => {
    if (!sameSelection(next, active.current)) {
      active.current = next;
      copying.current = null;
      setFeedback(null);
    }

    const link = selectedLink(next);
    const position = selectionPosition(next, link ? linkActions.length : textActions.length);
    if (!position) {
      focusOnOpen.current = false;
      if (menu.current?.contains(document.activeElement)) {
        returnFocus.current?.focus({ preventScroll: true });
      }
    } else if (!link && copyLinkButton.current === document.activeElement) {
      copyButton.current?.focus();
    }
    setPopup((current) =>
      position == null
        ? null
        : current?.link === link &&
            current.position.left === position.left &&
            current.position.top === position.top &&
            current.position.width === position.width &&
            current.position.height === position.height
          ? current
          : { position, link },
    );
    return position != null;
  }, []);

  const selectEverything = useCallback(
    (current: SelectedText) => {
      if (!surface.current) return;
      selectAllText(current, surface.current);
      const next = readSelection(menu.current, returnFocus.current);
      if (next) showSelection(next);
    },
    [showSelection],
  );

  useLayoutEffect(() => {
    if (popup && focusOnOpen.current) {
      focusOnOpen.current = false;
      copyButton.current?.focus();
    }
  }, [popup]);

  useEffect(() => {
    let frame = 0;
    let pointer: number | null = null;
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };

    function sync() {
      frame = 0;
      if (pointer != null) return;
      const next = readSelection(menu.current, returnFocus.current);
      if (dismissed.current && sameSelection(next, dismissed.current)) return;
      dismissed.current = null;

      if (!next) {
        if (active.current) dismiss(true);
        dismissed.current = null;
        return;
      }
      showSelection(next);
    }

    function schedule() {
      if (!frame) frame = window.requestAnimationFrame(sync);
    }

    function selectionChanged() {
      // A drag can select the same range again before the menu is allowed to reopen.
      if (pointer != null && dismissed.current) {
        const next = readSelection(menu.current, returnFocus.current);
        if (!sameSelection(next, dismissed.current)) dismissed.current = null;
      }
      schedule();
    }

    function isMenu(target: EventTarget | null) {
      return target instanceof Node && menu.current?.contains(target);
    }

    function pointerDown(event: PointerEvent) {
      if (isMenu(event.target)) return;
      if (event.isPrimary && event.button === 0) pointer = event.pointerId;
      if (active.current) dismiss();
    }

    function pointerEnd(event: PointerEvent) {
      if (event.pointerId === pointer) pointer = null;
      schedule();
    }

    function focusIn(event: FocusEvent) {
      if (isMenu(event.target)) {
        if (!isMenu(event.relatedTarget)) {
          returnFocus.current =
            event.relatedTarget instanceof HTMLElement ? event.relatedTarget : null;
        }
      } else if (active.current) {
        dismiss();
        schedule();
      }
    }

    function keyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      const focused = isMenu(document.activeElement);
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        const current = readSelection(menu.current, returnFocus.current);
        if (!current || pointer != null || !showSelection(current)) {
          focusOnOpen.current = false;
          return;
        }
        event.preventDefault();
        dismissed.current = null;
        if (copyButton.current) {
          copyButton.current.focus();
        } else {
          focusOnOpen.current = true;
        }
      } else if (event.key === 'Escape' && menu.current) {
        if (focused) event.preventDefault();
        dismiss(true);
      } else if (event.key === 'Tab' && focused) {
        dismiss(true);
      } else if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'a' &&
        menu.current &&
        surface.current
      ) {
        const current = readSelection(menu.current, returnFocus.current);
        if (!current) return;
        event.preventDefault();
        selectEverything(current);
      } else if (focused && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        const items = Array.from(
          menu.current!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
        );
        const index = items.findIndex((item) => item === document.activeElement);
        const next = {
          ArrowDown: (index + 1) % items.length,
          ArrowUp: (index + items.length - 1) % items.length,
          Home: 0,
          End: items.length - 1,
        }[event.key];
        event.preventDefault();
        if (next != null) items[next]?.focus();
      }
    }

    function windowBlur() {
      pointer = null;
      if (active.current) dismiss(true);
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
  }, [dismiss, selectEverything, showSelection]);

  async function perform(action: Action) {
    const selected = active.current;
    const current = readSelection(menu.current, returnFocus.current);
    if (!selected || !current || !sameSelection(current, selected)) return;

    if (action === 'select-all') {
      selectEverything(current);
      return;
    }
    if (action === 'clear') {
      dismiss(true);
      clearSelectedText(current);
      return;
    }

    if (copying.current) return;
    const value = action === 'copy-link' ? selectedLink(current) : current.text;
    if (!value) return;
    copying.current = selected;
    setFeedback({ action, status: 'copying' });
    const success = await copySelection(value);
    if (copying.current === selected) {
      copying.current = null;
      setFeedback({ action, status: success ? 'copied' : 'failed' });
    }
  }

  const announcement =
    feedback?.status === 'copied'
      ? actions[feedback.action].success
      : feedback?.status === 'failed'
        ? 'Could not copy. Try again.'
        : '';

  return (
    <div
      ref={surface}
      data-selection-surface=""
      style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
    >
      {popup && (
        <chakra.div
          ref={menu}
          role="menu"
          aria-label="Text selection"
          aria-keyshortcuts="Shift+F10"
          data-selection-menu=""
          onPointerDown={(event) => event.preventDefault()}
          onMouseDown={(event) => event.preventDefault()}
          position="fixed"
          zIndex="popover"
          style={popup.position}
          display="flex"
          flexDirection="column"
          overflowY="auto"
          overscrollBehavior="contain"
          bg="bg.panel"
          color="fg"
          border="1px solid"
          borderColor="fg"
          borderRadius="none"
          padding="3px"
          boxShadow="0 4px 14px rgb(0 0 0 / 0.35)"
          transformOrigin="right center"
          css={{
            '@keyframes metro-selection-in': {
              from: { opacity: 0, transform: 'scale(0.985)' },
              to: { opacity: 1, transform: 'none' },
            },
            animation: 'metro-selection-in 120ms cubic-bezier(0.1, 0.9, 0.2, 1) both',
            _motionReduce: { animation: 'none' },
          }}
        >
          {(popup.link ? linkActions : textActions).map((action) => {
            const item = actions[action];
            const status = feedback?.action === action ? feedback.status : null;
            const disabled =
              (action === 'copy' || action === 'copy-link') && feedback?.status === 'copying';
            const label =
              status === 'copied' && 'success' in item
                ? item.success
                : status === 'copying'
                  ? 'Copying…'
                  : status === 'failed'
                    ? 'Try again'
                    : item.label;
            return (
              <chakra.button
                key={action}
                ref={
                  action === 'copy'
                    ? copyButton
                    : action === 'copy-link'
                      ? copyLinkButton
                      : undefined
                }
                type="button"
                role="menuitem"
                aria-label={item.label}
                aria-disabled={disabled || undefined}
                tabIndex={-1}
                onClick={() => void perform(action)}
                height={`${MENU_ROW}px`}
                flexShrink="0"
                display="flex"
                alignItems="center"
                gap="9px"
                paddingInline="8px"
                textAlign="start"
                whiteSpace="nowrap"
                overflow="hidden"
                fontSize="sm"
                fontWeight="medium"
                lineHeight="short"
                css={{
                  '@media (any-pointer: coarse)': { height: `${MENU_TOUCH_ROW}px` },
                  '@media (hover: hover)': { '&:hover': { bg: 'tile.cobalt', color: 'tile.fg' } },
                }}
                _active={{
                  bg: 'tile.cobalt',
                  color: 'tile.fg',
                  boxShadow: 'inset 0 0 0 999px rgb(0 0 0 / 0.2)',
                }}
                _focusVisible={{
                  bg: 'tile.cobalt',
                  color: 'tile.fg',
                  outline: '1px solid currentColor',
                  outlineOffset: '-2px',
                }}
              >
                <chakra.svg
                  viewBox="0 0 20 20"
                  boxSize="17px"
                  flexShrink="0"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinecap="square"
                  aria-hidden="true"
                >
                  <path d={item.icon} />
                </chakra.svg>
                {label}
              </chakra.button>
            );
          })}
        </chakra.div>
      )}
      <VisuallyHidden role="status" userSelect="none">
        {announcement}
      </VisuallyHidden>
    </div>
  );
}
