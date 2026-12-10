'use client';

import { chakra } from '@chakra-ui/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  EFFORT_STATUSES,
  EFFORT_TYPES,
  type Effort,
  type EffortSnapshot,
  type EffortStatus,
} from '@/lib/efforts';

const colors: Record<EffortStatus, string> = {
  pending: '#556677',
  ongoing: '#0063B1',
  blocked: '#A20025',
  'in-review': '#76608A',
  finished: '#007A00',
  delivered: '#00827F',
  cancelled: '#825A2C',
};
const glyphs: Record<string, string> = {
  issue: '◉',
  'pull-request': '⑂',
  branch: '⑃',
  worktree: '▦',
  session: '◷',
  hatsu: '✦',
};
const label = (s: string) => s.replaceAll('-', ' ');
type Snapshot = EffortSnapshot & {
  access: { canWrite: boolean; canViewPrivate: boolean; canWriteCode?: boolean };
  refreshing?: boolean;
};

export function localTime(value: string, now = Date.now()) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { relative: 'Unknown time', absolute: value };
  const seconds = Math.round((date.getTime() - now) / 1000);
  const [amount, unit]: [number, Intl.RelativeTimeFormatUnit] =
    Math.abs(seconds) < 60
      ? [seconds, 'second']
      : Math.abs(seconds) < 3600
        ? [Math.round(seconds / 60), 'minute']
        : Math.abs(seconds) < 86400
          ? [Math.round(seconds / 3600), 'hour']
          : [Math.round(seconds / 86400), 'day'];
  return {
    relative: new Intl.RelativeTimeFormat('en', { numeric: 'auto' }).format(amount, unit),
    absolute: new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(
      date,
    ),
  };
}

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

function EffortCard({
  effort,
  canWrite,
  canWriteCode,
  onDone,
}: {
  effort: Effort;
  canWrite: boolean;
  canWriteCode: boolean;
  onDone: (runId?: string) => void;
}) {
  const time = localTime(effort.updatedAt);
  return (
    <chakra.article
      bg="#222"
      borderLeft="4px solid"
      borderColor={colors[effort.status]}
      p="4"
      minWidth="0"
    >
      <chakra.div display="flex" justifyContent="space-between" gap="3" alignItems="start">
        <chakra.div minWidth="0">
          <chakra.p color="#b8b8b8" fontSize="sm" textTransform="uppercase" letterSpacing="0.06em">
            <span aria-hidden="true">{glyphs[effort.type] ?? '◇'} </span>
            {label(effort.type)} · {effort.repository}
          </chakra.p>
          <chakra.h3 fontSize="lg" fontWeight="semibold" overflowWrap="anywhere">
            {effort.number != null && `#${effort.number} · `}
            {effort.title}
          </chakra.h3>
        </chakra.div>
        <chakra.span fontSize="sm" whiteSpace="nowrap">
          {label(effort.status)}
          {effort.stale ? ' · stale' : ''}
        </chakra.span>
      </chakra.div>
      {effort.note && (
        <chakra.p mt="2" color="#d0d0d0" overflowWrap="anywhere">
          {effort.note}
          {effort.noteAt && (
            <>
              {' '}
              ·{' '}
              <time dateTime={effort.noteAt}>
                {localTime(effort.noteAt).relative} · {localTime(effort.noteAt).absolute}
              </time>
            </>
          )}
        </chakra.p>
      )}
      {effort.path && (
        <chakra.p mt="2" color="#d0d0d0" overflowWrap="anywhere">
          Worktree: <code>{effort.path}</code>
          {effort.locked === undefined ? '' : effort.locked ? ' · locked' : ' · unlocked'}
        </chakra.p>
      )}
      <chakra.p mt="3" color="#b8b8b8" fontSize="sm">
        Updated{' '}
        <time dateTime={effort.updatedAt} title={time.absolute}>
          {time.relative} · {time.absolute}
        </time>
      </chakra.p>
      <chakra.div display="flex" gap="4" flexWrap="wrap" mt="2">
        {effort.links.map((link) => (
          <chakra.a
            key={`${link.label}-${link.url}`}
            href={link.url}
            color="#8fcaff"
            textDecoration="underline"
          >
            {link.label} ↗
          </chakra.a>
        ))}
      </chakra.div>
      {canWrite &&
        (effort.type === 'issue' ||
          effort.type === 'pull-request' ||
          effort.type === 'branch' ||
          effort.type === 'worktree' ||
          (effort as Effort & { canStop?: boolean }).canStop) && (
          <Actions effort={effort} onDone={onDone} canWriteCode={canWriteCode} />
        )}
    </chakra.article>
  );
}

export function EffortBoard() {
  const requestId = useRef(0);
  const [pinnedId, setPinnedId] = useState<string>();
  const [missingExpired, setMissingExpired] = useState(false);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [available, setAvailable] = useState(true);
  const [older, setOlder] = useState(false);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('active');
  const [type, setType] = useState('all');
  const [staleOnly, setStaleOnly] = useState(false);
  const [family, setFamily] = useState('all');
  const [sort, setSort] = useState('updated');
  const [limit, setLimit] = useState(50);
  const [view, setView] = useState<'tiles' | 'list' | 'panorama'>('tiles');
  const refresh = useCallback(async (includeOlder: boolean, force = false) => {
    const id = ++requestId.current;
    setLoading(true);
    try {
      const accessResponse = await fetch('/api/efforts/access', { cache: 'no-store' });
      if (!accessResponse.ok) throw new Error('Could not check effort access');
      const access = (await accessResponse.json()) as { authenticated: boolean };
      if (id !== requestId.current) return;
      setAvailable(access.authenticated);
      if (!access.authenticated) return;
      const response = await fetch(
        `/api/efforts?older=${includeOlder ? '1' : '0'}${force ? '&refresh=1' : ''}`,
        { cache: 'no-store' },
      );
      if (!response.ok) throw new Error('Could not load efforts');
      const result = (await response.json()) as Snapshot;
      if (id === requestId.current) {
        setSnapshot(result);
        setError('');
      }
    } catch {
      if (id === requestId.current)
        setError('Could not refresh efforts. Please check the connection and try again.');
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, []);
  const pinnedRun = snapshot?.efforts.find((e) => e.id === pinnedId);
  const missingRun = Boolean(pinnedId && !pinnedRun);
  const watchingRun = Boolean(
    pinnedId && (pinnedRun ? ['pending', 'ongoing'].includes(pinnedRun.status) : !missingExpired),
  );
  useEffect(() => {
    if (!missingRun || missingExpired) return;
    const timeout = window.setTimeout(() => setMissingExpired(true), 60_000);
    return () => window.clearTimeout(timeout);
  }, [missingRun, missingExpired, pinnedId]);
  useEffect(() => {
    const currentRequest = requestId;
    const initial = window.setTimeout(() => void refresh(older), 0);
    const timer = window.setInterval(
      () => void refresh(older),
      snapshot?.refreshing || watchingRun ? 2_000 : 60_000,
    );
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
      currentRequest.current++;
    };
  }, [older, refresh, snapshot?.refreshing, watchingRun]);
  const efforts = useMemo(
    () =>
      (snapshot?.efforts ?? [])
        .filter(
          (e) =>
            (status === 'all' ||
              (status === 'active'
                ? ['pending', 'ongoing', 'blocked', 'in-review'].includes(e.status) ||
                  (e.status === 'finished' && !e.closedAt)
                : e.status === status)) &&
            (type === 'all' || e.type === type) &&
            (!staleOnly || e.stale) &&
            (family === 'all' || e.family === family) &&
            `${e.title} ${e.repository} ${e.family} ${e.note ?? ''} ${e.number ?? ''} #${e.number ?? ''}`
              .toLowerCase()
              .includes(query.toLowerCase()),
        )
        .sort((a, b) =>
          sort === 'title'
            ? a.title.localeCompare(b.title)
            : sort === 'status'
              ? a.status.localeCompare(b.status)
              : Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
        ),
    [snapshot, status, type, staleOnly, family, query, sort],
  );
  const groups = Array.from(new Set(efforts.map((e) => e.family)));
  const renderedCount =
    view === 'panorama'
      ? groups.reduce(
          (sum, group) => sum + Math.min(limit, efforts.filter((e) => e.family === group).length),
          0,
        )
      : Math.min(limit, efforts.length);
  return (
    <chakra.section aria-labelledby="efforts-heading" mb="14">
      <chakra.div
        display="flex"
        justifyContent="space-between"
        alignItems="end"
        flexWrap="wrap"
        gap="4"
        mb="5"
      >
        <chakra.div>
          <chakra.p color="#8fcaff" fontSize="sm" textTransform="uppercase" letterSpacing="0.14em">
            Your work, in motion
          </chakra.p>
          <chakra.h2 id="efforts-heading" fontSize={{ base: '3xl', md: '5xl' }} fontWeight="light">
            efforts
          </chakra.h2>
          <chakra.p color="#b8b8b8">A live panorama of projects, people and progress.</chakra.p>
        </chakra.div>
        <chakra.button
          css={control}
          cursor="pointer"
          onClick={() => void refresh(older, true)}
          disabled={loading}
        >
          {loading ? 'Refreshing…' : '↻ Refresh now'}
        </chakra.button>
      </chakra.div>
      <chakra.div role="status" color="#ccc" fontSize="sm" mb="5">
        {snapshot ? (
          <>
            Synced {localTime(snapshot.fetchedAt).relative} ·{' '}
            {localTime(snapshot.fetchedAt).absolute} ·{' '}
            {snapshot.access?.canWrite ? 'Private controls available' : 'Read-only view'} ·
            {snapshot.refreshing ? ' collecting remaining sources…' : ' refreshes every minute'}
          </>
        ) : available ? (
          'Connecting to effort sources… The first collection may take a little longer.'
        ) : (
          'Efforts are available through the authenticated Watchman gateway.'
        )}
        {error && <chakra.p color="#ffaaa0">{error}</chakra.p>}
      </chakra.div>
      {snapshot && (
        <>
          <chakra.div display="flex" gap="2" flexWrap="wrap" mb="6" aria-label="Source health">
            {snapshot.health.map((h) => (
              <chakra.span
                key={h.source}
                bg="#292929"
                px="3"
                py="2"
                fontSize="sm"
                title={h.message}
              >
                {h.status === 'healthy' ? '●' : '○'} {h.source}: {h.status}
                {h.message ? ` — ${h.message}` : ''}
              </chakra.span>
            ))}
          </chakra.div>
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
                bg={colors[s]}
                color="white"
                p="3"
                minHeight="100px"
                cursor="pointer"
                outline={status === s ? '3px solid white' : undefined}
                outlineOffset="-4px"
              >
                <chakra.span display="block" fontSize="3xl" fontWeight="light">
                  {snapshot.efforts.filter((e) => e.status === s).length}
                </chakra.span>
                <chakra.span fontSize="sm">{label(s)}</chakra.span>
              </chakra.button>
            ))}
          </chakra.div>
          {pinnedId && (
            <chakra.section aria-label="Launched run" mb="6">
              <chakra.h3 fontSize="2xl" fontWeight="light">
                Launched run
              </chakra.h3>
              {pinnedRun ? (
                <EffortCard
                  effort={pinnedRun}
                  canWrite={snapshot.access?.canWrite === true}
                  canWriteCode={snapshot.access?.canWriteCode === true}
                  onDone={(runId) => {
                    if (runId) {
                      setPinnedId(runId);
                      setMissingExpired(false);
                    }
                    void refresh(older, true);
                  }}
                />
              ) : (
                <chakra.p role="status">
                  {missingExpired
                    ? 'The launched run did not appear. Refresh to check again.'
                    : 'Waiting for the launched run to appear…'}
                </chakra.p>
              )}
            </chakra.section>
          )}
          <chakra.h3 fontSize="2xl" fontWeight="light" mb="3">
            project families
          </chakra.h3>
          <chakra.div display="flex" overflowX="auto" gap="2" pb="3" mb="6">
            {snapshot.families.map((f) => (
              <chakra.button
                key={f.id}
                minWidth="180px"
                minHeight="100px"
                textAlign="left"
                p="4"
                bg={family === f.id ? '#0050EF' : '#303030'}
                cursor="pointer"
                aria-pressed={family === f.id}
                onClick={() => setFamily(family === f.id ? 'all' : f.id)}
              >
                <chakra.span display="block" fontSize="xl">
                  {f.name}
                </chakra.span>
                <chakra.span fontSize="sm">
                  {f.repositories.length} repositories ·{' '}
                  {snapshot.efforts.filter((e) => e.family === f.id).length} efforts
                </chakra.span>
              </chakra.button>
            ))}
          </chakra.div>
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
              cursor="pointer"
              aria-pressed={staleOnly}
              onClick={() => setStaleOnly(!staleOnly)}
            >
              Stale · {snapshot.efforts.filter((e) => e.stale).length}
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
                {option === 'panorama' ? 'Family panorama' : option === 'tiles' ? 'Tiles' : 'List'}
              </chakra.button>
            ))}
          </chakra.div>
          <chakra.p color="#b8b8b8" mb="3">
            Showing {renderedCount} of {efforts.length} matching{' '}
            {efforts.length === 1 ? 'effort' : 'efforts'}
          </chakra.p>
          {view === 'panorama' ? (
            <chakra.div
              display="flex"
              overflowX="auto"
              gap="3"
              pb="4"
              aria-label="Efforts grouped by family"
            >
              {groups.map((group) => (
                <chakra.section
                  key={group}
                  minWidth={{ base: '85%', md: '320px' }}
                  maxWidth="380px"
                  bg="#191f2b"
                  p="3"
                >
                  <chakra.h3 fontSize="2xl" fontWeight="light" mb="3">
                    {snapshot.families.find((f) => f.id === group)?.name ?? group}{' '}
                    <chakra.span color="#b8b8b8" fontSize="sm">
                      {Math.min(limit, efforts.filter((e) => e.family === group).length)} of{' '}
                      {efforts.filter((e) => e.family === group).length} efforts
                    </chakra.span>
                  </chakra.h3>
                  <chakra.div display="grid" gap="2">
                    {efforts
                      .filter((e) => e.family === group)
                      .slice(0, limit)
                      .map((e) => (
                        <EffortCard
                          key={e.id}
                          effort={e}
                          canWrite={snapshot.access?.canWrite === true}
                          canWriteCode={snapshot.access?.canWriteCode === true}
                          onDone={(runId) => {
                            if (runId) {
                              setPinnedId(runId);
                              setMissingExpired(false);
                            }
                            void refresh(older, true);
                          }}
                        />
                      ))}
                  </chakra.div>
                </chakra.section>
              ))}
            </chakra.div>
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
                  canWrite={snapshot.access?.canWrite === true}
                  canWriteCode={snapshot.access?.canWriteCode === true}
                  onDone={(runId) => {
                    if (runId) {
                      setPinnedId(runId);
                      setMissingExpired(false);
                    }
                    void refresh(older, true);
                  }}
                />
              ))}
            </chakra.div>
          )}
          {(view === 'panorama'
            ? groups.some((group) => efforts.filter((e) => e.family === group).length > limit)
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
          {efforts.length === 0 && <chakra.p py="6">No efforts match these filters.</chakra.p>}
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
      )}
    </chakra.section>
  );
}
