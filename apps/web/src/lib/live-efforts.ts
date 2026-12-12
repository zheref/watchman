import type { EffortResponse } from './controls';
import type { Effort } from './efforts';
import { foldEfforts, type FoldedEffort } from './foldEfforts';

export const EFFORT_REFRESH_MS = 60_000;
export const PROGRESSIVE_REFRESH_MS = 2_000;
const DAY_MS = 24 * 60 * 60 * 1_000;
export const LOCAL_SESSION_SOURCE = 'Codex, Claude Code, Grok Build, and Antigravity CLI';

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

export function isActiveEffort({ status, closedAt }: Effort): boolean {
  return (
    ['pending', 'ongoing', 'blocked', 'in-review'].includes(status) ||
    (status === 'finished' && !closedAt)
  );
}

export function effortHref(id: string): string {
  return `/efforts?effort=${encodeURIComponent(id)}`;
}

export const ATTENTION_RULES = [
  { id: 'blocked', label: 'Blocked' },
  { id: 'stale', label: 'Stale' },
  { id: 'in-review', label: 'In review' },
  { id: 'finished', label: 'Finished, still open' },
] as const;

export type AttentionRule = (typeof ATTENTION_RULES)[number]['id'];

function attentionMatches(effort: FoldedEffort): AttentionRule[] {
  return ATTENTION_RULES.flatMap(({ id }) =>
    (id === 'stale' ? effort.stale : effort.status === id) ? [id] : [],
  );
}

export function effortCollectionComplete(snapshot: EffortResponse): boolean {
  const reporting = snapshot.health.filter(
    ({ source }) => snapshot.access?.canViewPrivate || source !== LOCAL_SESSION_SOURCE,
  );
  // An incomplete feed has insufficient evidence to show a confirmed zero.
  return (
    !snapshot.refreshing &&
    reporting.some(({ source }) => !source.endsWith(' discovery')) &&
    reporting.every(({ status }) => status === 'healthy')
  );
}

/** Fold API rows before deriving counts, lists, or links for any dashboard view. */
export function effortDashboard(snapshot: EffortResponse) {
  const canViewPrivate = snapshot.access?.canViewPrivate === true;
  const efforts = foldEfforts(
    canViewPrivate ? snapshot.efforts : snapshot.efforts.filter(({ type }) => type !== 'session'),
  );
  const active = efforts.filter(isActiveEffort);
  const attention = active
    .map((effort) => ({ effort, rules: attentionMatches(effort) }))
    .filter(({ rules }) => rules.length)
    .sort((a, b) => Number(b.rules.includes('blocked')) - Number(a.rules.includes('blocked')));
  const projects = new Map<string, number>();
  for (const effort of active) {
    projects.set(effort.repository, (projects.get(effort.repository) ?? 0) + 1);
  }
  const sessionGroups = canViewPrivate
    ? efforts
        .flatMap((effort) => {
          const sessions = effort.members.filter(({ type }) => type === 'session');
          if (!sessions.length) return [];
          const latest = sessions.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a));
          return [{ effort, sessions, latest }];
        })
        .sort((a, b) => b.latest.updatedAt.localeCompare(a.latest.updatedAt))
    : [];

  const at = Date.parse(snapshot.fetchedAt);
  const delivered = efforts.filter(({ status }) => status === 'delivered');
  const deliveredThisWeek = delivered.filter(({ closedAt }) => {
    const deliveredAt = Date.parse(closedAt ?? '');
    return deliveredAt > at - 7 * DAY_MS && deliveredAt <= at;
  }).length;
  const sessionHealth = snapshot.health.find(({ source }) => source === LOCAL_SESSION_SOURCE);
  return {
    efforts,
    active,
    attention,
    projects: [...projects.entries()].sort(([a, ac], [b, bc]) => bc - ac || a.localeCompare(b)),
    sessionGroups,
    sessionCount: new Set(sessionGroups.flatMap(({ sessions }) => sessions.map(({ id }) => id)))
      .size,
    canViewPrivate,
    complete: effortCollectionComplete(snapshot),
    sessionsComplete: !snapshot.refreshing && sessionHealth?.status === 'healthy',
    delivered: delivered.length,
    deliveredThisWeek,
  };
}
