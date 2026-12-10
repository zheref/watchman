'use client';

import { chakra, type SystemStyleObject } from '@chakra-ui/react';
import { Children, type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react';

interface HorizontalLoopProps {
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

interface LoopItem {
  node: HTMLElement;
  end: number;
  shift: number;
}

interface LoopGeometry {
  items: LoopItem[];
  start: number;
  period: number;
  inset: number;
  packedEnd: number;
  restPhase: number;
  resetKey?: string;
}

function itemShift(item: LoopItem, position: number, { start, period, inset }: LoopGeometry) {
  return (Math.floor((position - start - inset - item.end) / period) + 1) * period;
}

function positionItems(viewport: HTMLElement, geometry: LoopGeometry) {
  const { start, period, items } = geometry;
  if (!period) return;

  // Keep native flings away from the physical ends. Moving by whole turns preserves the frame.
  if (viewport.scrollLeft < period || viewport.scrollLeft > start * 2 - period) {
    viewport.scrollLeft = start + ((viewport.scrollLeft - start) % period);
  }

  const position = viewport.scrollLeft;
  for (const item of items) {
    // A turn ends for this item when its trailing edge leaves the viewport.
    const shift = itemShift(item, position, geometry);
    if (shift !== item.shift) {
      item.node.style.transform = shift === 0 ? '' : `translateX(${shift}px)`;
      item.shift = shift;
    }
  }
}

function turnStart(position: number, { start, period }: LoopGeometry) {
  return start + Math.floor((position - start) / period) * period;
}

function settle(viewport: HTMLElement, geometry: LoopGeometry | null) {
  if (!geometry?.packedEnd) return;
  const position = viewport.scrollLeft;
  const first = turnStart(position, geometry);
  const last = first + geometry.packedEnd;
  const from = geometry.restPhase;
  geometry.restPhase = position - first;
  if (position <= last) return;
  const next = first + geometry.period;
  // Another gesture from a packed edge advances to the opposite edge. A gesture from between
  // those stops picks the nearest edge, so small wheel gestures can still traverse the seam.
  let target = position - last < next - position ? last : next;
  if (from === 0) target = last;
  if (from === geometry.packedEnd) target = next;

  // Tab can reveal a child via native scrolling. Keep the resulting focus box visible.
  const focused = viewport.ownerDocument.activeElement;
  const item = focused && geometry.items.find(({ node }) => node.contains(focused));
  if (item && focused) {
    const focus = focused.getBoundingClientRect();
    const frame = viewport.getBoundingClientRect();
    const shift = position - target + itemShift(item, target, geometry) - item.shift;
    const before = Math.min(focus.right, frame.right) - Math.max(focus.left, frame.left);
    const after =
      Math.min(focus.right + shift, frame.right) - Math.max(focus.left + shift, frame.left);
    if (before > 0 && after < before - 1) return;
  }

  viewport.scrollLeft = target;
  positionItems(viewport, geometry);
  geometry.restPhase = target - turnStart(target, geometry);
}

function revealFocus(viewport: HTMLElement, focused: HTMLElement, geometry: LoopGeometry | null) {
  if (!geometry?.period) return;
  const frame = viewport.getBoundingClientRect();
  const focus = focused.getBoundingClientRect();
  if (!focus.width) return;
  const left = Math.floor(focus.left - frame.left - 4);
  const right = Math.ceil(focus.right - frame.right + 4);
  if (left >= 0 && right <= 0) return;
  viewport.scrollLeft += left < 0 ? left : right;
  positionItems(viewport, geometry);
  geometry.restPhase = viewport.scrollLeft - turnStart(viewport.scrollLeft, geometry);
}

const arrowStyle = {
  bg: 'bg.panel',
  color: 'fg',
  borderWidth: '1px',
  borderColor: 'border',
  minHeight: '11',
  minWidth: '11',
  _focusVisible: { outline: '3px solid', outlineColor: 'focusRing', outlineOffset: '2px' },
} satisfies SystemStyleObject;

/** A native horizontal scrollport that wraps with one mounted instance of each item. */
export function HorizontalLoop({
  label,
  children,
  gap = '2',
  mb,
  navigation,
  resetKey,
  controlsBefore,
}: HorizontalLoopProps) {
  const id = useId();
  const viewportRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const geometry = useRef<LoopGeometry | null>(null);
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [overflowing, setOverflowing] = useState(false);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const stage = stageRef.current;
    const track = trackRef.current;
    if (!viewport || !stage || !track) return;

    const measure = () => {
      const previous = geometry.current;
      const width = viewport.clientWidth;
      const contentWidth = track.getBoundingClientRect().width;
      const inset = Math.round(parseFloat(getComputedStyle(track).left) - (previous?.start ?? 0));
      const nodes = Array.from(track.querySelectorAll<HTMLElement>(':scope > [data-loop-item]'));
      const widest = Math.max(0, ...nodes.map((node) => node.offsetWidth));
      const loops = nodes.length > 0 && width > 0 && inset + contentWidth > width + 1;
      const gutter = parseFloat(getComputedStyle(track).columnGap) || 0;
      // Leave enough room to move even the widest item completely past either edge.
      // The seam also leaves room for the original page inset on first paint.
      const naturalPeriod = Math.ceil(contentWidth + Math.max(gutter, inset));
      const period = loops ? Math.max(naturalPeriod, width + widest + 2) : 0;
      // A short track needs extra room to recycle one live node without a visible jump.
      // Stop inside the packed track so an arrow or completed gesture never parks in that room.
      const packedEnd = period > naturalPeriod ? Math.ceil(inset + contentWidth - width + 4) : 0;
      const start = period * 4;
      const offset =
        previous?.period && loops && previous.resetKey === resetKey
          ? viewport.scrollLeft - previous.start
          : 0;
      const itemsByNode = new Map(previous?.items.map((item) => [item.node, item]));
      const items = nodes.map((node) => ({
        node,
        end: node.offsetLeft + node.offsetWidth,
        shift: itemsByNode.get(node)?.shift ?? 0,
      }));

      const restPhase =
        previous?.period === period && previous.resetKey === resetKey ? previous.restPhase : 0;
      geometry.current = { items, start, period, inset, packedEnd, restPhase, resetKey };
      stage.style.setProperty('--metro-loop-width', loops ? `${start * 2 + width}px` : '100%');
      track.style.setProperty('--metro-loop-start', `${start}px`);
      if (loops) {
        const next = start + (previous?.period === period ? offset : offset % period);
        if (viewport.scrollLeft !== next) viewport.scrollLeft = next;
        positionItems(viewport, geometry.current);
      } else {
        for (const item of items) {
          item.node.style.transform = '';
          item.shift = 0;
        }
        viewport.scrollLeft = 0;
      }
      setOverflowing(loops);
    };

    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(track);
    return () => observer.disconnect();
  }, [children, resetKey]);

  useLayoutEffect(() => () => clearTimeout(scrollTimer.current), []);

  function step(direction: number) {
    const viewport = viewportRef.current;
    const layout = geometry.current;
    if (!viewport || !layout?.period) return;
    if (layout.packedEnd) {
      const position = viewport.scrollLeft;
      const first = turnStart(position, layout);
      const last = first + layout.packedEnd;
      if (direction > 0) {
        viewport.scrollLeft = position < last ? last : first + layout.period;
      } else if (position > last) {
        viewport.scrollLeft = last;
      } else {
        viewport.scrollLeft = position > first ? first : last - layout.period;
      }
    } else {
      viewport.scrollLeft += Math.round(viewport.clientWidth * 0.7) * direction;
    }
    positionItems(viewport, layout);
    layout.restPhase = viewport.scrollLeft - turnStart(viewport.scrollLeft, layout);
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
        css={arrowStyle}
        onClick={() => step(-1)}
      >
        <span aria-hidden="true">‹</span>
      </chakra.button>
      <chakra.button
        type="button"
        aria-label={`Scroll ${label} right`}
        aria-controls={id}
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
        dir="ltr"
        role={navigation ? (overflowing ? 'group' : undefined) : 'region'}
        aria-label={
          navigation && overflowing ? `${label} scroll area` : navigation ? undefined : label
        }
        tabIndex={overflowing ? 0 : undefined}
        overflowX="auto"
        overscrollBehaviorX="none"
        overflowAnchor="none"
        scrollbarWidth="none"
        css={{ '&::-webkit-scrollbar': { display: 'none' } }}
        _focusVisible={{ outline: '3px solid', outlineColor: 'focusRing', outlineOffset: '-3px' }}
        onScroll={(event) => {
          const viewport = event.currentTarget;
          if (event.target === viewport && geometry.current) {
            positionItems(viewport, geometry.current);
            if (geometry.current.packedEnd && !('onscrollend' in viewport)) {
              clearTimeout(scrollTimer.current);
              scrollTimer.current = setTimeout(() => settle(viewport, geometry.current), 150);
            }
          }
        }}
        onScrollEnd={(event) => {
          if (event.target === event.currentTarget) settle(event.currentTarget, geometry.current);
        }}
        onFocus={(event) => {
          if (event.target !== event.currentTarget && event.target.matches(':focus-visible')) {
            revealFocus(event.currentTarget, event.target, geometry.current);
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
        <chakra.div ref={stageRef} width="var(--metro-loop-width, 100%)" overflow="clip">
          <chakra.div
            ref={trackRef}
            as={navigation ? 'ul' : 'div'}
            role={navigation ? 'list' : undefined}
            position="relative"
            left="calc(var(--metro-page-inset, 0px) + var(--metro-loop-start, 0px))"
            display="flex"
            width="max-content"
            gap={gap}
            listStyle="none"
            m="0"
            px="0"
            py="1"
          >
            {Children.map(children, (child) => (
              <chakra.div
                as={navigation ? 'li' : 'div'}
                data-loop-item=""
                position="relative"
                display="flex"
                flex="none"
              >
                {child}
              </chakra.div>
            ))}
          </chakra.div>
        </chakra.div>
      </chakra.div>
      {!controlsBefore && controls}
    </chakra.div>
  );
}
