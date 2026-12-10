'use client';

import { chakra, type SystemStyleObject } from '@chakra-ui/react';
import { Children, type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react';

interface HorizontalStripProps {
  label: string;
  children: ReactNode;
  gap?: SystemStyleObject['gap'];
  mb?: SystemStyleObject['mb'];
  navigation?: boolean;
  /** Return to the first item when the owner changes the order. */
  resetKey?: string;
  /** Keep controls within reach when the track contains tall panels. */
  controlsBefore?: boolean;
}

type ScrollPosition = 'fits' | 'start' | 'middle' | 'end';

// Leave room for the 3px focus outline and its 2px offset, including pixel rounding.
const focusInset = 6;

function readScrollPosition(viewport: HTMLElement): ScrollPosition {
  const max = viewport.scrollWidth - viewport.clientWidth;
  // Widths are rounded to whole pixels while scrollLeft can be fractional.
  if (max <= 1) return 'fits';
  if (viewport.scrollLeft <= 1) return 'start';
  if (viewport.scrollLeft >= max - 1) return 'end';
  return 'middle';
}

const arrowStyle = {
  bg: 'bg.panel',
  color: 'fg',
  borderWidth: '1px',
  borderColor: 'border',
  minHeight: '11',
  minWidth: '11',
  _disabled: { color: 'fg.subtle' },
  _focusVisible: { outline: '3px solid', outlineColor: 'focusRing', outlineOffset: '2px' },
} satisfies SystemStyleObject;

/** A native, finite horizontal scroll area through the full width of the page. */
export function HorizontalStrip({
  label,
  children,
  gap = '2',
  mb,
  navigation,
  resetKey,
  controlsBefore,
}: HorizontalStripProps) {
  const id = useId();
  const viewportRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<ScrollPosition>('fits');
  const overflowing = position !== 'fits';

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const track = trackRef.current;
    if (!viewport || !track) return;

    viewport.scrollLeft = 0;
    const measure = () => setPosition(readScrollPosition(viewport));
    measure();
    if (typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(track, { box: 'border-box' });
    return () => observer.disconnect();
  }, [resetKey]);

  function step(direction: -1 | 1) {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const current = readScrollPosition(viewport);
    if (current === 'fits' || current === (direction < 0 ? 'start' : 'end')) return;
    viewport.scrollLeft += Math.round(viewport.clientWidth * 0.7) * direction;
    setPosition(readScrollPosition(viewport));
  }

  const controls = overflowing && (
    <chakra.div
      display="flex"
      justifyContent="end"
      gap="2"
      mx="var(--metro-page-inset, 0px)"
      mb={controlsBefore ? '1' : undefined}
    >
      <chakra.button
        type="button"
        aria-label={`Scroll ${label} left`}
        aria-controls={id}
        aria-disabled={position === 'start' || undefined}
        css={arrowStyle}
        onClick={() => step(-1)}
      >
        <span aria-hidden="true">‹</span>
      </chakra.button>
      <chakra.button
        type="button"
        aria-label={`Scroll ${label} right`}
        aria-controls={id}
        aria-disabled={position === 'end' || undefined}
        css={arrowStyle}
        onClick={() => step(1)}
      >
        <span aria-hidden="true">›</span>
      </chakra.button>
    </chakra.div>
  );

  return (
    <chakra.div
      as={navigation ? 'nav' : 'div'}
      aria-label={navigation ? label : undefined}
      width="var(--metro-page-width, 100%)"
      marginInline="calc((100% - var(--metro-page-width, 100%)) / 2)"
      mb={mb}
    >
      {controlsBefore && controls}
      <chakra.div
        ref={viewportRef}
        id={id}
        data-scroll-viewport=""
        dir="ltr"
        role={navigation ? (overflowing ? 'group' : undefined) : 'region'}
        aria-label={
          navigation && overflowing ? `${label} scroll area` : navigation ? undefined : label
        }
        tabIndex={overflowing ? 0 : undefined}
        overflowX="auto"
        overscrollBehaviorX="none"
        overflowAnchor="none"
        scrollPaddingInline={`${focusInset}px`}
        scrollbarWidth="none"
        css={{ '&::-webkit-scrollbar': { display: 'none' } }}
        _focusVisible={{ outline: '3px solid', outlineColor: 'focusRing', outlineOffset: '-3px' }}
        onScroll={(event) => {
          if (event.target === event.currentTarget) {
            setPosition(readScrollPosition(event.currentTarget));
          }
        }}
        onFocus={(event) => {
          const viewport = event.currentTarget;
          const target = event.target;
          if (
            !overflowing ||
            target === viewport ||
            !viewport.contains(target) ||
            !target.matches(':focus-visible')
          ) {
            return;
          }
          const frame = viewport.getBoundingClientRect();
          const focused = target.getBoundingClientRect();
          const left = Math.floor(focused.left - frame.left - focusInset);
          const right = Math.ceil(focused.right - frame.right + focusInset);
          if (left < 0 || right > 0) {
            viewport.scrollLeft += left < 0 ? left : right;
          }
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget || !overflowing) return;
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault();
            step(event.key === 'ArrowRight' ? 1 : -1);
          }
        }}
      >
        <chakra.div
          ref={trackRef}
          as={navigation ? 'ul' : 'div'}
          role={navigation ? 'list' : undefined}
          display="flex"
          width="max-content"
          gap={gap}
          listStyle="none"
          m="0"
          paddingInline="var(--metro-page-inset, 0px)"
          py="1.5"
        >
          {Children.map(children, (child) => (
            <chakra.div
              as={navigation ? 'li' : 'div'}
              data-scroll-item=""
              display="flex"
              flex="none"
            >
              {child}
            </chakra.div>
          ))}
        </chakra.div>
      </chakra.div>
      {!controlsBefore && controls}
    </chakra.div>
  );
}
