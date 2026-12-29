'use client';

import { chakra, type SystemStyleObject } from '@chakra-ui/react';
import { Children, type ReactNode, useLayoutEffect, useRef, useState } from 'react';

interface HorizontalStripProps {
  label: string;
  children: ReactNode;
  gap?: SystemStyleObject['gap'];
  mb?: SystemStyleObject['mb'];
  navigation?: boolean;
  /** Return to the first item when the owner changes the order. */
  resetKey?: string;
}

/** A native, finite horizontal scroll area through the full width of the page. */
export function HorizontalStrip({
  label,
  children,
  gap = '2',
  mb,
  navigation,
  resetKey,
}: HorizontalStripProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const track = trackRef.current;
    if (!viewport || !track) return;

    const measure = () => setOverflowing(viewport.scrollWidth > viewport.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(track, { box: 'border-box' });
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    // A different sort starts at its first item while keeping the children mounted.
    if (resetKey !== undefined && viewportRef.current) viewportRef.current.scrollLeft = 0;
  }, [resetKey]);

  return (
    <chakra.div
      as={navigation ? 'nav' : 'div'}
      aria-label={navigation ? label : undefined}
      width="var(--metro-page-width, 100%)"
      marginInline="calc((100% - var(--metro-page-width, 100%)) / 2)"
      mb={mb}
    >
      <chakra.div
        ref={viewportRef}
        data-scroll-viewport=""
        dir="ltr"
        role={navigation ? (overflowing ? 'group' : undefined) : 'region'}
        aria-label={
          navigation && overflowing ? `${label} scroll area` : navigation ? undefined : label
        }
        tabIndex={overflowing ? 0 : undefined}
        // Keep absolutely positioned, visually hidden labels inside the scroll area.
        position="relative"
        overflowX="auto"
        overscrollBehaviorX="none"
        overflowAnchor="none"
        scrollPaddingInline="1.5"
        _focusVisible={{ outline: '3px solid', outlineColor: 'focusRing', outlineOffset: '-3px' }}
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
    </chakra.div>
  );
}
