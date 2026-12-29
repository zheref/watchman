'use client';

import { chakra } from '@chakra-ui/react';
import { HorizontalStrip } from './HorizontalStrip';
import { useSlots } from './use-slots';

type PivotSlot = 'root' | 'eyebrow' | 'title' | 'list' | 'item' | 'link';

export interface PivotItem {
  label: string;
  href: string;
  /** The item for the view on screen; announced with `aria-current`. */
  current?: boolean;
}

export interface PivotHeaderProps {
  /** The page's heading, shown oversized and lower-case. */
  title: string;
  /** A small line above the title, e.g. the app name. */
  eyebrow?: string;
  items?: PivotItem[];
  /** Accessible name of the pivot navigation. */
  navLabel?: string;
  /**
   * `wrap` (default) lays the links out as a wrapping list, so every link — including the current
   * one — is visible on load at any width. `strip` is a single native horizontal scroller, used
   * only where a page opts in (the live Efforts tab).
   */
  layout?: 'wrap' | 'strip';
}

/** The panorama / pivot header: a huge light title over a row of pivot links. */
export function PivotHeader({
  title,
  eyebrow,
  items = [],
  navLabel = 'Sections',
  layout = 'wrap',
}: PivotHeaderProps) {
  const styles = useSlots<PivotSlot>('metroPivot');
  return (
    <chakra.header css={styles.root}>
      {eyebrow === undefined ? null : (
        <chakra.p css={styles.eyebrow} m="0">
          {eyebrow}
        </chakra.p>
      )}
      <chakra.h1 css={styles.title} m="0">
        {title}
      </chakra.h1>
      {items.length === 0 ? null : layout === 'strip' ? (
        <HorizontalStrip label={navLabel} navigation gap={{ base: '5', md: '8' }}>
          {items.map((item) => (
            <chakra.a
              key={item.href}
              css={styles.link}
              href={item.href}
              data-part="pivot-link"
              aria-current={item.current === true ? 'page' : undefined}
            >
              {item.label}
            </chakra.a>
          ))}
        </HorizontalStrip>
      ) : (
        <chakra.nav aria-label={navLabel}>
          <chakra.ul css={styles.list}>
            {items.map((item) => (
              <chakra.li key={item.href} css={styles.item}>
                <chakra.a
                  css={styles.link}
                  href={item.href}
                  aria-current={item.current === true ? 'page' : undefined}
                >
                  {item.label}
                </chakra.a>
              </chakra.li>
            ))}
          </chakra.ul>
        </chakra.nav>
      )}
    </chakra.header>
  );
}
