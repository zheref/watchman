'use client';

import { chakra } from '@chakra-ui/react';
import { useEffect, useId, useMemo, useState } from 'react';
import { EFFORT_STATUSES, EFFORT_TYPES, type Effort } from '@/lib/efforts';
import { HorizontalStrip } from '@/components/metro/HorizontalStrip';
import type { EffortResponse } from '@/lib/controls';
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

function Actions({
  effort,
  onDone,
  canWriteCode,
}: {
  effort: Effort;
  onDone: (runId?: string) => void;
  canWriteCode: boolean;
}) {
  const [kind, setKind] = useState(
    effort.type === 'issue' || effort.type === 'pull-request'
      ? 'comment'
      : effort.type === 'worktree'
        ? 'worktree-lock'
        : (effort as Effort & { canStop?: boolean }).canStop
          ? 'run-stop'
          : 'worktree-create',
  );
  const [value, setValue] = useState('');
  const [message, setMessage] = useState('');
  const [workflow, setWorkflow] = useState(
    effort.type === 'pull-request' ? 'pr-state' : 'backlog-state',
  );
  const [condition, setCondition] = useState('checks-settled');
  const [maxIterations, setMaxIterations] = useState(5);
  const [instruction, setInstruction] = useState('');
  const [files, setFiles] = useState('');
  const [replacementPath, setReplacementPath] = useState('');
  const [replacementContent, setReplacementContent] = useState('');
  const [busy, setBusy] = useState(false);
  const options =
    effort.type === 'issue' || effort.type === 'pull-request'
      ? [
          'comment',
          'assign',
          'unassign',
          'add-label',
          'remove-label',
          'close',
          'reopen',
          'hatsu-launch',
          ...(effort.type === 'pull-request' &&
          (effort as Effort & { worktreeEligible?: boolean }).worktreeEligible
            ? ['worktree-create']
            : []),
        ]
      : effort.type === 'worktree'
        ? ['worktree-lock', 'worktree-unlock']
        : (effort as Effort & { canStop?: boolean }).canStop
          ? ['run-stop']
          : effort.type === 'branch'
            ? ['worktree-create', 'hatsu-launch']
            : [];
  const key =
    kind === 'comment'
      ? 'body'
      : kind === 'assign' || kind === 'unassign'
        ? 'assignee'
        : kind === 'add-label' || kind === 'remove-label'
          ? 'label'
          : null;
  async function submit() {
    if (key && !value.trim()) {
      setMessage(`Enter ${key}.`);
      return;
    }
    const selectedFiles = files
      .split('\n')
      .map((f) => f.trim())
      .filter(Boolean);
    if (
      kind === 'hatsu-launch' &&
      workflow === 'code-write' &&
      (!instruction.trim() || selectedFiles.length < 1 || selectedFiles.length > 8)
    ) {
      setMessage('Enter an instruction and 1–8 tracked source files.');
      return;
    }
    if (
      kind === 'hatsu-launch' &&
      workflow === 'izanami' &&
      (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 20)
    ) {
      setMessage('Choose 1–20 observations.');
      return;
    }
    if (kind === 'hatsu-launch' && workflow === 'apply-edits' && !replacementPath.trim()) {
      setMessage('Enter the tracked source file path.');
      return;
    }
    const detail =
      kind === 'hatsu-launch'
        ? workflow === 'apply-edits'
          ? `\nReplace ${replacementPath} in a fresh local worktree for inspection.`
          : workflow === 'code-write'
            ? `\nInstruction: ${instruction}\nFiles: ${selectedFiles.join(', ')}\nWatchman sends this instruction and selected file contents to the configured OpenAI API, then applies scoped changes in a fresh local worktree for inspection. No automatic publishing.`
            : `\nWorkflow: ${workflow}${workflow === 'izanami' ? `, ${condition}, up to ${maxIterations} observations` : ''}`
        : kind === 'worktree-create' &&
            (effort as Effort & { expectedHeadOid?: string }).expectedHeadOid
          ? ` at head ${(effort as Effort & { expectedHeadOid?: string }).expectedHeadOid}`
          : key
            ? `: ${value}`
            : '';
    if (!window.confirm(`${label(kind)} for ${effort.title}${detail}?`)) return;
    setBusy(true);
    try {
      const response = await fetch('/api/efforts/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind,
          effortId: effort.id,
          ...(kind === 'worktree-create' && effort.type === 'pull-request'
            ? { expectedHeadOid: (effort as Effort & { expectedHeadOid?: string }).expectedHeadOid }
            : {}),
          ...(key ? { [key]: value } : {}),
          ...(kind === 'hatsu-launch'
            ? {
                workflow,
                ...(workflow === 'izanami'
                  ? { condition, maxIterations }
                  : workflow === 'apply-edits'
                    ? { replacements: [{ path: replacementPath, content: replacementContent }] }
                    : workflow === 'code-write'
                      ? {
                          instruction,
                          files: files
                            .split('\n')
                            .map((f) => f.trim())
                            .filter(Boolean),
                        }
                      : {}),
              }
            : {}),
          confirmed: true,
        }),
      });
      const result = (await response.json()) as {
        message?: string;
        error?: string;
        runId?: string;
        path?: string;
        locked?: boolean;
      };
      setMessage(
        response.ok
          ? `${result.message ?? 'Done.'}${result.path ? ` · ${result.path}${result.locked === undefined ? '' : result.locked ? ' · locked' : ' · unlocked'}` : ''}`
          : (result.error ?? 'Action failed.'),
      );
      if (response.ok) {
        setValue('');
        onDone(result.runId);
      }
    } catch {
      setMessage('Action failed. Check the connection and try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <chakra.details mt="3">
      <chakra.summary cursor="pointer">Actions</chakra.summary>
      <chakra.div display="flex" flexWrap="wrap" gap="2" mt="3">
        <chakra.span>Action</chakra.span>
        <chakra.select
          aria-label={`Action for ${effort.title}`}
          css={control}
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
            setValue('');
          }}
        >
          {options.map((option) => (
            <option key={option} value={option}>
              {label(option)}
            </option>
          ))}
        </chakra.select>
        {key && (
          <chakra.label>
            {label(key)}
            <chakra.input
              aria-label={key}
              placeholder={key}
              css={control}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          </chakra.label>
        )}
        {kind === 'hatsu-launch' && (
          <>
            <chakra.span>Hatsu workflow</chakra.span>
            <chakra.select
              aria-label="Hatsu workflow"
              css={control}
              value={workflow}
              onChange={(e) => setWorkflow(e.target.value)}
            >
              {effort.type === 'pull-request' && (
                <>
                  <option value="pr-state">PR state</option>
                  <option value="review-state">Review threads</option>
                  <option value="izanami">Monitor PR</option>
                </>
              )}
              <option value="backlog-state">Backlog state</option>
              {effort.type !== 'pull-request' && (
                <option value="apply-edits">Apply file replacement</option>
              )}
              {effort.type !== 'pull-request' && canWriteCode && (
                <option value="code-write">Code-writing job</option>
              )}
            </chakra.select>
            {workflow === 'apply-edits' && (
              <>
                <chakra.label>
                  Replacement file path{' '}
                  <chakra.input
                    aria-label="Replacement file path"
                    placeholder="Tracked source file path"
                    css={control}
                    value={replacementPath}
                    onChange={(e) => setReplacementPath(e.target.value)}
                  />{' '}
                </chakra.label>
                <chakra.label>
                  Replacement file content{' '}
                  <chakra.textarea
                    aria-label="Replacement file content"
                    placeholder="Complete replacement file content"
                    css={control}
                    value={replacementContent}
                    onChange={(e) => setReplacementContent(e.target.value)}
                  />{' '}
                </chakra.label>
                <chakra.p>
                  The replacement is applied in a fresh local worktree for inspection.
                </chakra.p>
              </>
            )}
            {workflow === 'code-write' && (
              <>
                <chakra.label>
                  Job instruction{' '}
                  <chakra.textarea
                    aria-label="Job instruction"
                    placeholder="Describe the requested change"
                    css={control}
                    maxLength={2000}
                    value={instruction}
                    onChange={(e) => setInstruction(e.target.value)}
                  />{' '}
                </chakra.label>
                <chakra.label>
                  Tracked source files{' '}
                  <chakra.textarea
                    aria-label="Tracked source files"
                    placeholder="Tracked source files, one relative path per line (1–8)"
                    css={control}
                    value={files}
                    onChange={(e) => setFiles(e.target.value)}
                  />{' '}
                </chakra.label>
                <chakra.p>
                  Runs in an isolated worktree without automatic push, pull request or merge.
                </chakra.p>
              </>
            )}
            {workflow === 'izanami' && (
              <>
                <chakra.span>Stop condition</chakra.span>
                <chakra.select
                  aria-label="Stop condition"
                  css={control}
                  value={condition}
                  onChange={(e) => setCondition(e.target.value)}
                >
                  <option value="checks-settled">Checks settled</option>
                  <option value="ready">Ready</option>
                </chakra.select>
                <chakra.label>
                  Maximum observations{' '}
                  <chakra.input
                    aria-label="Maximum observations"
                    css={control}
                    type="number"
                    min={1}
                    max={20}
                    value={maxIterations}
                    onChange={(e) => setMaxIterations(Number(e.target.value))}
                  />{' '}
                </chakra.label>
              </>
            )}
          </>
        )}
        <chakra.button css={control} cursor="pointer" disabled={busy} onClick={submit}>
          {busy ? 'Working…' : 'Continue'}
        </chakra.button>
      </chakra.div>
      <chakra.p role="status" mt="2">
        {message}
      </chakra.p>
    </chakra.details>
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
type OnActionDone = (runId?: string) => void;

function RecordActions({
  effort,
  access,
  onDone,
}: {
  effort: Effort;
  access: EffortCardAccess;
  onDone: OnActionDone;
}) {
  const canAct =
    effort.type === 'issue' ||
    effort.type === 'pull-request' ||
    effort.type === 'branch' ||
    effort.type === 'worktree' ||
    (effort as Effort & { canStop?: boolean }).canStop;
  return access.canWrite && canAct ? (
    <Actions effort={effort} onDone={onDone} canWriteCode={access.canWriteCode === true} />
  ) : null;
}

function EffortCard({
  effort,
  members,
  familyName,
  access,
  onDone,
}: {
  effort: Effort;
  members: Effort[];
  familyName: string;
  access: EffortCardAccess;
  onDone: OnActionDone;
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
                <RecordActions effort={member} access={access} onDone={onDone} />
              </chakra.section>
            ))}
          </chakra.div>
        </chakra.details>
      ) : (
        <RecordActions effort={members[0] ?? effort} access={access} onDone={onDone} />
      )}
      <EffortQuickLinks effort={effort} members={members} access={access} />
    </chakra.article>
  );
}

export function EffortBoard({ effortId }: { effortId?: string } = {}) {
  const id = useId();
  const [pinnedId, setPinnedId] = useState<string>();
  const [missingExpired, setMissingExpired] = useState(false);
  const [older, setOlder] = useState(false);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('active');
  const [type, setType] = useState('all');
  const [staleOnly, setStaleOnly] = useState(false);
  const [family, setFamily] = useState('all');
  const [sort, setSort] = useState('updated');
  // Snapshot-dependent controls first render after the client has loaded its saved order.
  const [familyOrder, setFamilyOrder] = useState<FamilyOrder>(readFamilyOrder);
  const [limit, setLimit] = useState(50);
  const [view, setView] = useState<'tiles' | 'list' | 'panorama'>('tiles');
  const feed = useLiveEfforts({
    older,
    watch: (snapshot) => {
      if (!pinnedId) return false;
      const run = snapshot?.efforts.find(({ id }) => id === pinnedId);
      return run ? ['pending', 'ongoing'].includes(run.status) : !missingExpired;
    },
  });
  const { snapshot, refresh } = feed;
  const complete = snapshot ? effortCollectionComplete(snapshot) : false;
  const countLabel = (count: number) => (count > 0 || complete ? count : '—');
  const pinnedRun = snapshot?.efforts.find((e) => e.id === pinnedId);
  const missingRun = Boolean(pinnedId && !pinnedRun);
  useEffect(() => {
    if (!missingRun || missingExpired) return;
    const timeout = window.setTimeout(() => setMissingExpired(true), 60_000);
    return () => window.clearTimeout(timeout);
  }, [missingRun, missingExpired, pinnedId]);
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
  const onActionDone: OnActionDone = (runId) => {
    if (runId) {
      setPinnedId(runId);
      setMissingExpired(false);
    }
    void refresh(true);
  };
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
  const launched = pinnedId ? (
    <chakra.section aria-label="Launched run" mb="6">
      <chakra.h2 fontSize="2xl" fontWeight="light">
        Launched run
      </chakra.h2>
      {pinnedRun && snapshot ? (
        <EffortCard
          effort={pinnedRun}
          members={[pinnedRun]}
          familyName={familyNames.get(pinnedRun.family) ?? pinnedRun.family}
          access={snapshot.access}
          onDone={onActionDone}
        />
      ) : (
        <chakra.p role="status">
          {missingExpired
            ? 'The launched run did not appear. Refresh to check again.'
            : 'Waiting for the launched run to appear…'}
        </chakra.p>
      )}
    </chakra.section>
  ) : null;
  return (
    <chakra.section aria-label="Effort board" mb="14">
      <EffortFeedStatus feed={feed} />
      {launched}
      {effortId ? (
        <>
          <TextLink href="/efforts">← All efforts</TextLink>
          {selected && snapshot ? (
            <EffortCard
              effort={selected}
              members={selected.members}
              familyName={familyNames.get(selected.family) ?? selected.family}
              access={snapshot.access}
              onDone={onActionDone}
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
              <HorizontalStrip
                label="Efforts grouped by family"
                gap="3"
                resetKey={familyOrder}
                controlsBefore
              >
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
                            onDone={onActionDone}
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
                    onDone={onActionDone}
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
            {complete && efforts.length === 0 && (
              <chakra.p py="6">No efforts match these filters.</chakra.p>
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
