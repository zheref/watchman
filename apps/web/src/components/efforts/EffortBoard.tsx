'use client';

import { chakra } from '@chakra-ui/react';
import { useId, useMemo, useState } from 'react';
import { EFFORT_STATUSES, EFFORT_TYPES, type Effort, type EffortResponse } from '@/lib/efforts';
import { HorizontalStrip } from '@/components/metro/HorizontalStrip';
import { foldEfforts, type FoldedEffort } from '@/lib/foldEfforts';
import { effortCollectionComplete, isActiveEffort, localTime } from '@/lib/live-efforts';
import { useLiveEfforts } from '@/lib/use-live-efforts';
import { TextLink } from '@/components/dashboard/parts';
import { EffortFeedStatus } from './EffortFeedStatus';
import { effortStatusStyles, FamilyGlyph, StaleFlag, StatusGlyph } from './EffortGlyph';
import { EffortQuickLinks } from './EffortQuickLinks';
import { orderFamilies, readFamilyOrder, saveFamilyOrder, type FamilyOrder } from './familyOrder';

const tileFocus = {
  outline: '3px solid',
  outlineColor: 'focusRing',
  outlineOffset: '-4px',
} as const;
function Dot({ color }: { color: string }) {
  return (
    <chakra.span
      display="inline-block"
      width="7px"
      height="7px"
      flexShrink="0"
      border="1.5px solid"
      borderColor={color}
      bg={color}
      borderRadius="50%"
      aria-hidden="true"
    />
  );
}

const glyphs: Record<string, string> = {
  issue: '◉',
  'pull-request': '⑂',
  branch: '⑃',
  worktree: '▦',
  session: '◷',
  hatsu: '✦',
};
const label = (s: string) => s.replaceAll('-', ' ');

export { localTime } from '@/lib/live-efforts';

const control = {
  bg: '#292929',
  color: 'white',
  border: '1px solid',
  borderColor: '#777',
  px: '3',
  py: '2',
  minHeight: '44px',
  _focusVisible: { outline: '3px solid white', outlineOffset: '2px' },
} as const;

function ResetFiltersButton({ onReset }: { onReset: () => void }) {
  return (
    <chakra.button
      css={control}
      type="button"
      cursor="pointer"
      _focusVisible={tileFocus}
      onClick={onReset}
    >
      Reset filters
    </chakra.button>
  );
}

function ShowAllStatusesButton({ onShowAll }: { onShowAll: () => void }) {
  return (
    <chakra.button
      css={control}
      type="button"
      cursor="pointer"
      _focusVisible={tileFocus}
      onClick={onShowAll}
    >
      Show all statuses
    </chakra.button>
  );
}

function EffortStatus({ effort }: { effort: Effort }) {
  return (
    <chakra.span
      display="inline-flex"
      alignItems="center"
      gap="1.5"
      fontSize="sm"
      color={effortStatusStyles[effort.status].tint}
      whiteSpace="nowrap"
    >
      <Dot color={effortStatusStyles[effort.status].tint} />
      <StatusGlyph status={effort.status} size={17} />
      {label(effort.status)}
      {effort.stale && (
        <>
          {' · '}
          <StaleFlag size={15} />
          stale
        </>
      )}
    </chakra.span>
  );
}

function EffortDetails({ effort, source = false }: { effort: Effort; source?: boolean }) {
  const updatedAt = (source ? effort.sourceUpdatedAt : undefined) ?? effort.updatedAt;
  const time = localTime(updatedAt);
  const noteTime = effort.noteAt && localTime(effort.noteAt);
  return (
    <>
      {effort.note && (
        <chakra.p mt="2" color="#d0d0d0" overflowWrap="anywhere">
          {effort.note}
          {noteTime && (
            <>
              {' · '}
              <time dateTime={effort.noteAt}>
                {noteTime.relative} · {noteTime.absolute}
              </time>
            </>
          )}
        </chakra.p>
      )}
      {effort.path && (
        <chakra.p mt="2" color="#d0d0d0" overflowWrap="anywhere">
          {effort.type === 'worktree' ? 'Worktree' : 'Path'} <code>{effort.path}</code>
          {effort.locked === undefined ? '' : effort.locked ? ' · locked' : ' · unlocked'}
        </chakra.p>
      )}
      <chakra.p mt="3" color="#b8b8b8" fontSize="sm">
        Updated{' '}
        <time dateTime={updatedAt} title={time.absolute}>
          {time.relative} · {time.absolute}
        </time>
      </chakra.p>
    </>
  );
}

type EffortCardAccess = EffortResponse['access'];
function EffortCard({
  effort,
  members,
  familyName,
  access,
}: {
  effort: Effort;
  members: Effort[];
  familyName: string;
  access: EffortCardAccess;
}) {
  return (
    <chakra.article
      bg="bg.panel"
      borderLeft="3px solid"
      borderColor={effortStatusStyles[effort.status].rail}
      p="4"
      minWidth="0"
      display="flex"
      flexDirection="column"
    >
      <chakra.div display="flex" alignItems="start" gap="2" flexWrap="wrap">
        <chakra.div flex="1 1 12rem" minWidth="0">
          <chakra.p
            display="flex"
            flexWrap="wrap"
            alignItems="center"
            columnGap="2"
            rowGap="1"
            color="fg.muted"
            fontSize="sm"
            lineHeight="short"
            overflowWrap="anywhere"
          >
            <chakra.span display="inline-flex" alignItems="center" gap="1.5" color="fg">
              <FamilyGlyph family={effort.family} size={16} />
              {familyName}
            </chakra.span>
            <span>
              <span aria-hidden="true">{glyphs[effort.type] ?? '◇'} </span>
              {label(effort.type)} · {effort.repository}
            </span>
          </chakra.p>
          <chakra.h3 mt="1" fontSize="lg" fontWeight="semibold" overflowWrap="anywhere">
            {effort.number != null && `#${effort.number} · `}
            {effort.title}
          </chakra.h3>
        </chakra.div>
        <EffortStatus effort={effort} />
      </chakra.div>
      <EffortDetails effort={effort} />
      {members.length > 1 ? (
        <chakra.details mt="3">
          <chakra.summary cursor="pointer" py="2" minHeight="44px" _focusVisible={tileFocus}>
            Connected records · {members.length}
          </chakra.summary>
          <chakra.div display="grid" gap="3" mt="2">
            {members.map((member) => (
              <chakra.section
                key={member.id}
                borderTop="1px solid"
                borderColor="#555"
                pt="3"
                overflowWrap="anywhere"
              >
                <chakra.h4 fontWeight="semibold">
                  {member.number != null && `#${member.number} · `}
                  {member.title}
                </chakra.h4>
                <chakra.p color="fg.muted" fontSize="sm">
                  {label(member.type)} · {member.repository}
                  {member.surface && ` · ${member.surface}`}
                </chakra.p>
                <EffortStatus effort={{ ...member, stale: member.sourceStale ?? member.stale }} />
                <EffortDetails effort={member} source />
              </chakra.section>
            ))}
          </chakra.div>
        </chakra.details>
      ) : null}
      <EffortQuickLinks effort={effort} members={members} access={access} />
    </chakra.article>
  );
}

export function EffortBoard({ effortId }: { effortId?: string } = {}) {
  const id = useId();
  const [older, setOlder] = useState(false);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('active');
  const [type, setType] = useState('all');
  const [staleOnly, setStaleOnly] = useState(false);
  const [family, setFamily] = useState('all');
  const [sort, setSort] = useState('updated');
  const filtersActive =
    query !== '' || status !== 'active' || type !== 'all' || staleOnly || family !== 'all';
  const resetFilters = () => {
    setQuery('');
    setStatus('active');
    setType('all');
    setStaleOnly(false);
    setFamily('all');
  };
  // Snapshot-dependent controls first render after the client has loaded its saved order.
  const [familyOrder, setFamilyOrder] = useState<FamilyOrder>(readFamilyOrder);
  const [limit, setLimit] = useState(50);
  const [view, setView] = useState<'tiles' | 'list' | 'panorama'>('tiles');
  const feed = useLiveEfforts({ older });
  const { snapshot } = feed;
  const complete = snapshot ? effortCollectionComplete(snapshot) : false;
  const countLabel = (count: number) => (count > 0 || complete ? count : '—');
  const folded = useMemo(() => foldEfforts(snapshot?.efforts ?? []), [snapshot]);
  const efforts = useMemo(() => {
    const search = query.trim().toLowerCase();
    return folded
      .filter(
        (effort) =>
          (status === 'all' ||
            (status === 'active' ? isActiveEffort(effort) : effort.status === status)) &&
          (type === 'all' || effort.members.some((member) => member.type === type)) &&
          (!staleOnly || effort.stale) &&
          (family === 'all' || effort.members.some((member) => member.family === family)) &&
          (!search ||
            effort.members.some((member) =>
              [
                member.title,
                member.repository,
                member.family,
                member.note,
                member.branch,
                member.path,
                member.surface,
                member.model,
                member.effort,
                member.number == null ? undefined : `#${member.number}`,
                ...member.links.map((link) => link.label),
              ]
                .join(' ')
                .toLowerCase()
                .includes(search),
            )),
      )
      .sort((a, b) =>
        sort === 'title'
          ? a.title.localeCompare(b.title)
          : sort === 'status'
            ? a.status.localeCompare(b.status)
            : (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0),
      );
  }, [folded, status, type, staleOnly, family, query, sort]);
  const families = useMemo(
    () => (snapshot ? orderFamilies({ ...snapshot, efforts: folded }, familyOrder) : []),
    [snapshot, folded, familyOrder],
  );
  const familyNames = new Map(families.map(({ id, name }) => [id, name]));
  const effortsByFamily = new Map<string, FoldedEffort[]>();
  if (view === 'panorama') {
    for (const effort of efforts) {
      const group = effortsByFamily.get(effort.family);
      if (group) group.push(effort);
      else effortsByFamily.set(effort.family, [effort]);
    }
  }
  const renderedCount =
    view === 'panorama'
      ? [...effortsByFamily.values()].reduce((sum, group) => sum + Math.min(limit, group.length), 0)
      : Math.min(limit, efforts.length);
  const selected = effortId
    ? (folded.find(({ id }) => id === effortId) ??
      folded.find(({ members }) => members.some(({ id }) => id === effortId)))
    : undefined;
  return (
    <chakra.section aria-label="Effort board" mb="14">
      <EffortFeedStatus feed={feed} />
      {effortId ? (
        <>
          <TextLink href="/efforts">← All efforts</TextLink>
          {selected && snapshot ? (
            <EffortCard
              effort={selected}
              members={selected.members}
              familyName={familyNames.get(selected.family) ?? selected.family}
              access={snapshot.access}
            />
          ) : snapshot && !snapshot.refreshing ? (
            <>
              <chakra.p>This effort is unavailable in the current collection.</chakra.p>
              {!older && (
                <chakra.button css={control} type="button" onClick={() => setOlder(true)}>
                  Load older history
                </chakra.button>
              )}
            </>
          ) : null}
        </>
      ) : (
        snapshot && (
          <>
            <chakra.div
              display="grid"
              gridTemplateColumns="repeat(auto-fit, minmax(120px, 1fr))"
              gap="2"
              mb="8"
            >
              {EFFORT_STATUSES.map((s) => (
                <chakra.button
                  key={s}
                  onClick={() => setStatus(status === s ? 'active' : s)}
                  aria-pressed={status === s}
                  textAlign="left"
                  bg={effortStatusStyles[s].tile}
                  color="tile.fg"
                  p="3"
                  minHeight="100px"
                  cursor="pointer"
                  border="2px solid transparent"
                  _pressed={{ borderColor: 'fg' }}
                  _focusVisible={tileFocus}
                >
                  <chakra.span
                    display="flex"
                    alignItems="center"
                    justifyContent="space-between"
                    gap="2"
                    fontSize="3xl"
                    fontWeight="light"
                    lineHeight="short"
                  >
                    {countLabel(folded.filter((e) => e.status === s).length)}
                    <StatusGlyph status={s} size={24} />
                  </chakra.span>
                  <chakra.span display="flex" alignItems="center" gap="1.5" mt="1" fontSize="sm">
                    <Dot color={effortStatusStyles[s].tint} />
                    {label(s)}
                  </chakra.span>
                </chakra.button>
              ))}
            </chakra.div>
            <chakra.div
              display="flex"
              alignItems="end"
              justifyContent="space-between"
              flexWrap="wrap"
              gap="2"
              mb="3"
            >
              <chakra.h2 textStyle="metro.subheader">project families</chakra.h2>
              <chakra.div display="flex" alignItems="center" flexWrap="wrap" gap="2">
                <chakra.span id={`${id}-sort-families`} fontSize="sm" color="fg.muted">
                  Sort project families
                </chakra.span>
                <chakra.select
                  css={control}
                  aria-labelledby={`${id}-sort-families`}
                  value={familyOrder}
                  onChange={(e) => {
                    const order = e.target.value === 'name' ? 'name' : 'activity';
                    setFamilyOrder(order);
                    saveFamilyOrder(order);
                  }}
                >
                  <option value="activity">Latest activity</option>
                  <option value="name">A–Z</option>
                </chakra.select>
              </chakra.div>
            </chakra.div>
            <HorizontalStrip label="Project families" gap="2" mb="6" resetKey={familyOrder}>
              {families.map((f) => (
                <chakra.button
                  key={f.id}
                  width="240px"
                  minHeight="120px"
                  alignSelf="stretch"
                  display="flex"
                  flexDirection="column"
                  alignItems="start"
                  justifyContent="space-between"
                  gap="2"
                  textAlign="left"
                  p="4"
                  bg="bg.panel"
                  color="fg"
                  _pressed={{ bg: 'tile.cobalt' }}
                  _focusVisible={tileFocus}
                  cursor="pointer"
                  aria-label={f.name}
                  aria-describedby={`${id}-family-${f.id}`}
                  aria-pressed={family === f.id}
                  onClick={() => setFamily(family === f.id ? 'all' : f.id)}
                >
                  <chakra.span
                    display="flex"
                    alignItems="center"
                    gap="2.5"
                    minWidth="0"
                    textStyle="metro.title"
                    overflowWrap="anywhere"
                  >
                    <FamilyGlyph family={f.id} size={25} />
                    {f.name}
                  </chakra.span>
                  <chakra.span
                    id={`${id}-family-${f.id}`}
                    display="grid"
                    gap="0.5"
                    fontSize="sm"
                    lineHeight="short"
                  >
                    <span>
                      {f.repositories.length}{' '}
                      {f.repositories.length === 1 ? 'repository' : 'repositories'}
                      {' · '}
                      {countLabel(f.count)} {f.count === 1 ? 'effort' : 'efforts'}
                    </span>
                    <span>
                      {f.latest ? (
                        <>
                          Latest{' '}
                          <chakra.time whiteSpace="nowrap" dateTime={f.latest.timestamp}>
                            {localTime(f.latest.timestamp).absolute}
                          </chakra.time>
                        </>
                      ) : complete ? (
                        'No activity'
                      ) : (
                        'Activity unavailable'
                      )}
                    </span>
                  </chakra.span>
                </chakra.button>
              ))}
            </HorizontalStrip>
            <chakra.div display="flex" gap="2" flexWrap="wrap" mb="5">
              <chakra.input
                css={control}
                flex="1 1 220px"
                placeholder="Search efforts"
                aria-label="Search efforts"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <chakra.select
                css={control}
                aria-label="Filter status"
                value={status}
                onChange={(e) => setStatus(e.target.value)}
              >
                <option value="active">Active work</option>
                <option value="all">All statuses, including recent closed</option>
                {EFFORT_STATUSES.map((s) => (
                  <option value={s} key={s}>
                    {label(s)}
                  </option>
                ))}
              </chakra.select>
              <chakra.select
                css={control}
                aria-label="Filter type"
                value={type}
                onChange={(e) => setType(e.target.value)}
              >
                <option value="all">All types</option>
                {EFFORT_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {label(t)}
                  </option>
                ))}
              </chakra.select>
              <chakra.button
                css={control}
                display="inline-flex"
                alignItems="center"
                gap="1.5"
                cursor="pointer"
                aria-pressed={staleOnly}
                onClick={() => setStaleOnly(!staleOnly)}
              >
                <StaleFlag />
                Stale · {countLabel(folded.filter((e) => e.stale).length)}
              </chakra.button>
              {filtersActive && <ResetFiltersButton onReset={resetFilters} />}
              <chakra.select
                css={control}
                aria-label="Sort efforts"
                value={sort}
                onChange={(e) => setSort(e.target.value)}
              >
                <option value="updated">Recently updated</option>
                <option value="title">Title</option>
                <option value="status">Status</option>
              </chakra.select>
              {(['tiles', 'panorama', 'list'] as const).map((option) => (
                <chakra.button
                  key={option}
                  css={control}
                  cursor="pointer"
                  aria-pressed={view === option}
                  onClick={() => setView(option)}
                >
                  {option === 'panorama'
                    ? 'Family panorama'
                    : option === 'tiles'
                      ? 'Tiles'
                      : 'List'}
                </chakra.button>
              ))}
            </chakra.div>
            {complete || efforts.length > 0 ? (
              <chakra.p color="#b8b8b8" mb="3">
                Showing {renderedCount} of {efforts.length} matching{' '}
                {efforts.length === 1 ? 'effort' : 'efforts'}
              </chakra.p>
            ) : (
              <chakra.p color="#b8b8b8" mb="3" role="status">
                {snapshot.refreshing
                  ? 'Collecting efforts…'
                  : folded.length > 0
                    ? 'No matches in the partial collection.'
                    : 'No data from the current effort collection.'}
              </chakra.p>
            )}
            {view === 'panorama' ? (
              <HorizontalStrip label="Efforts grouped by family" gap="3" resetKey={familyOrder}>
                {families.flatMap((group) => {
                  const groupEfforts = effortsByFamily.get(group.id);
                  if (!groupEfforts) return [];
                  return (
                    <chakra.section
                      key={group.id}
                      width={{ base: 'min(85dvw, 380px)', md: 'min(30vw, 380px)' }}
                      minWidth={{ md: '320px' }}
                      bg="#191f2b"
                      p="3"
                    >
                      <chakra.h3
                        display="flex"
                        alignItems="center"
                        gap="2.5"
                        textStyle="metro.subheader"
                      >
                        <FamilyGlyph family={group.id} size={24} />
                        <chakra.span overflowWrap="anywhere">{group.name}</chakra.span>
                      </chakra.h3>
                      <chakra.p color="fg.muted" fontSize="sm" mb="3">
                        {Math.min(limit, groupEfforts.length)} of {groupEfforts.length}{' '}
                        {groupEfforts.length === 1 ? 'effort' : 'efforts'}
                      </chakra.p>
                      <chakra.div display="grid" gap="2">
                        {groupEfforts.slice(0, limit).map((e) => (
                          <EffortCard
                            key={e.id}
                            effort={e}
                            members={e.members}
                            familyName={group.name}
                            access={snapshot.access}
                          />
                        ))}
                      </chakra.div>
                    </chakra.section>
                  );
                })}
              </HorizontalStrip>
            ) : (
              <chakra.div
                display="grid"
                gridTemplateColumns={
                  view === 'tiles'
                    ? {
                        base: '1fr',
                        md: 'repeat(2, minmax(0, 1fr))',
                        xl: 'repeat(3, minmax(0, 1fr))',
                      }
                    : '1fr'
                }
                gap="2"
              >
                {efforts.slice(0, limit).map((e) => (
                  <EffortCard
                    key={e.id}
                    effort={e}
                    members={e.members}
                    familyName={familyNames.get(e.family) ?? e.family}
                    access={snapshot.access}
                  />
                ))}
              </chakra.div>
            )}
            {(view === 'panorama'
              ? [...effortsByFamily.values()].some((group) => group.length > limit)
              : efforts.length > limit) && (
              <chakra.button
                css={control}
                cursor="pointer"
                mt="5"
                onClick={() => setLimit(limit + 50)}
              >
                Show more efforts
              </chakra.button>
            )}
            {folded.length > 0 && efforts.length === 0 ? (
              <>
                <chakra.p py="6">No efforts match the current filters.</chakra.p>
                {filtersActive ? (
                  <ResetFiltersButton onReset={resetFilters} />
                ) : (
                  <ShowAllStatusesButton onShowAll={() => setStatus('all')} />
                )}
              </>
            ) : (
              complete &&
              efforts.length === 0 && <chakra.p py="6">No efforts match these filters.</chakra.p>
            )}
            <chakra.button
              css={control}
              cursor="pointer"
              mt="5"
              onClick={() => {
                setOlder(!older);
                if (!older) setStatus('all');
              }}
            >
              {older ? 'Hide older history' : 'Load older history'}
            </chakra.button>
          </>
        )
      )}
    </chakra.section>
  );
}
