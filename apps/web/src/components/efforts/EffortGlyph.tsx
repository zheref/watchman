import { chakra } from '@chakra-ui/react';
import type { EffortStatus } from '@/lib/efforts';

const familyPaths = new Map(
  Object.entries({
    filo: 'M9 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm0 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM8.3 9l12.7 12M8.3 15 21 3',
    gymkai: 'M8 5v14H5V5h3Zm11 0v14h-3V5h3ZM8 12h8M5 9H2v6h3m14-6h3v6h-3',
    bankai: 'M4 3h16v5h-3V6H7v2H4V3Zm3 5v12H3m14-12v12h4M3 12h18m-9 0v8m-3 0h6',
    kro: 'M20 12v8H4V4h12M8 11l3 3 9-9M8 17h7',
    almighty: 'M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
    anteiku: 'M3 5h18v13H3zM8 21h8m-6-13 5 3.5-5 3.5Z',
    symbiot: 'M7 7h10v10H7zM10 10h4v4h-4zM9 3v4m6-4v4m-6 10v4m6-4v4M3 9h4m-4 6h4m10-6h4m-4 6h4',
    instartius: 'M4 5h16v14H4zM4 9h16m-8 2.5.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8Z',
    valleia: 'M2 17c8 0 7-10 14-10 2 0 4 1 6 3M2 21c9 0 12-8 17-8 1 0 2 .4 3 1M17 3h.01',
  }),
);

const fallbackFamilyPath = 'M12 3 3 7.5l9 4.5 9-4.5L12 3ZM3 12l9 4.5 9-4.5M3 16.5l9 4.5 9-4.5';

export const effortStatusStyles: Record<
  EffortStatus,
  { tile: string; rail: string; tint: string; path: string }
> = {
  pending: {
    tile: '#455568',
    rail: '#899bb0',
    tint: '#d5e4f4',
    path: 'M6 3h12M6 21h12M7 3v4l5 5 5-5V3M7 21v-4l5-5 5 5v4',
  },
  ongoing: {
    tile: '#005799',
    rail: '#58a6ff',
    tint: '#b6e1ff',
    path: 'M3 12h4l3-7 4 14 3-7h4',
  },
  blocked: {
    tile: 'tile.crimson',
    rail: '#e46379',
    tint: '#ffc1ca',
    path: 'm8 3-5 5v8l5 5h8l5-5V8l-5-5H8ZM8 12h8',
  },
  'in-review': {
    tile: '#604c76',
    rail: '#b592d4',
    tint: '#e9d6ff',
    path: 'M15 10a5 5 0 1 1-10 0 5 5 0 0 1 10 0Zm-1.5 3.5L20 20',
  },
  finished: {
    tile: '#006d1b',
    rail: '#60c470',
    tint: '#c7f6cc',
    path: 'm5 12 4 4L19 6',
  },
  delivered: {
    tile: '#006862',
    rail: '#4ebeac',
    tint: '#bcf5ef',
    path: 'm3 10 18-7-5 18-4.5-8L3 10Zm8.5 3L21 3',
  },
  cancelled: {
    tile: '#734721',
    rail: '#d49d62',
    tint: '#ffdfbe',
    path: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM9 9l6 6m0-6-6 6',
  },
};

const shortcutPaths = {
  'pull-request':
    'M7 3a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm0 14a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm10 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM7 7v10m10 0V9a4 4 0 0 0-4-4m0 0 2-2m-2 2 2 2',
  issue: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5m0 4h.01',
  branch:
    'M7 3a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm0 14a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm10-14a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM7 7v10m10-10a5 5 0 0 1-5 5H7',
  folder: 'M3 18h18V7h-9l-2-2H3v13ZM3 9h18',
  resume: 'M4 12a8 8 0 1 1 2 5.3M4 7v5h5m2-4 5 4-5 4V8Z',
  new: 'M3 4h18v16H3zM12 8v8m-4-4h8',
  link: 'M13 4h7v7M20 4l-8 8m-1-6H5v14h14v-6',
};

const staleFlagPath = 'M5 21V4m0 1c2-2 5-2 8 0s5 2 7 0v10c-2 2-4 2-7 0s-6-2-8 0';
const staleTint = '#ffa7a7';

function Glyph({ path, size, color }: { path: string; size: number; color?: string }) {
  return (
    <chakra.svg
      display="block"
      flexShrink="0"
      width={`${size}px`}
      height={`${size}px`}
      viewBox="0 0 24 24"
      color={color}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={path} />
    </chakra.svg>
  );
}

export function FamilyGlyph({ family, size }: { family: string; size: number }) {
  return <Glyph path={familyPaths.get(family) ?? fallbackFamilyPath} size={size} />;
}

export function StatusGlyph({ status, size }: { status: EffortStatus; size: number }) {
  const { path, tint } = effortStatusStyles[status];
  return <Glyph path={path} color={tint} size={size} />;
}

export function StaleFlag({ size = 16 }: { size?: number }) {
  return <Glyph path={staleFlagPath} color={staleTint} size={size} />;
}

export function ShortcutGlyph({ kind }: { kind: keyof typeof shortcutPaths }) {
  return <Glyph path={shortcutPaths[kind]} size={19} />;
}
