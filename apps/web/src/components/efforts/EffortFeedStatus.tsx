'use client';

import { localTime } from '@/lib/live-efforts';
import { chakra } from '@chakra-ui/react';
import { Badge, Notice, StatusBar } from '@/components/dashboard/parts';
import type { useLiveEfforts } from '@/lib/use-live-efforts';

type Feed = ReturnType<typeof useLiveEfforts>;

export function EffortFeedStatus({ feed }: { feed: Feed }) {
  const { snapshot, access, error, loading, refresh } = feed;
  const degraded = snapshot?.health.filter(({ status }) => status === 'degraded') ?? [];
  const disabled = snapshot?.health.filter(({ status }) => status === 'disabled') ?? [];
  const collected = snapshot && localTime(snapshot.fetchedAt);
  return (
    <>
      <StatusBar>
        <chakra.span data-testid="live-effort-status" role="status">
          {snapshot ? (
            <>
              Efforts collected{' '}
              <time dateTime={snapshot.fetchedAt}>
                {collected?.relative} · {collected?.absolute}
              </time>
              {snapshot.refreshing
                ? ' · collecting remaining sources…'
                : ' · refreshes every minute'}
              {loading && !snapshot.refreshing ? ' · refreshing…' : ''}
              {error ? ' · last available collection' : ''}
            </>
          ) : access === 'unavailable' ? (
            'Efforts are available through the authenticated Watchman gateway.'
          ) : error ? (
            'Live effort data is unavailable.'
          ) : (
            'Connecting to effort sources…'
          )}
        </chakra.span>
        {degraded.length > 0 && <Badge tone="warn">partial sources</Badge>}
        {snapshot && (
          <chakra.span>
            {snapshot.access?.canViewPrivate ? 'Read-only · private detail' : 'Read-only view'}
          </chakra.span>
        )}
        {access !== 'unavailable' && (
          <chakra.button
            cursor="default"
            type="button"
            minHeight="11"
            px="3"
            color="fg"
            borderWidth="1px"
            borderColor="border"
            _focusVisible={{ outline: '3px solid', outlineColor: 'focusRing' }}
            disabled={loading}
            onClick={() => void refresh(true)}
          >
            {loading ? 'Refreshing…' : 'Refresh now'}
          </chakra.button>
        )}
      </StatusBar>
      {error && <Notice role="alert">{error}</Notice>}
      {snapshot && snapshot.health.length > 0 && (
        <chakra.details
          mb="6"
          color="fg.muted"
          textStyle="metro.caption"
          open={degraded.length > 0 || undefined}
        >
          <chakra.summary cursor="default" minHeight="11" alignContent="center">
            Source health
            {degraded.length + disabled.length > 0
              ? ` · ${degraded.length + disabled.length} limited`
              : ''}
          </chakra.summary>
          <chakra.ul ps="5" m="0" aria-label="Source health">
            {snapshot.health.map(({ source, status, message }) => (
              <li key={source}>
                {source} · {status}
                {message ? ` — ${message}` : ''}
              </li>
            ))}
          </chakra.ul>
        </chakra.details>
      )}
    </>
  );
}
