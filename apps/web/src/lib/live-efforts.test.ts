import { describe, expect, it } from 'vitest';
import type { EffortResponse } from './controls';
import type { Effort } from './efforts';
import { effortDashboard, effortHref, isActiveEffort, LOCAL_SESSION_SOURCE } from './live-efforts';

const at = '2026-12-10T12:00:00Z';
const repository = 'watchman/test';
const row = (id: string, fields: Partial<Effort> = {}): Effort => ({
  id,
  title: id,
  type: 'issue',
  repository,
  family: 'watchman',
  status: 'ongoing',
  stale: false,
  links: [],
  updatedAt: at,
  ...fields,
});
const snapshot = (efforts: Effort[], fields: Partial<EffortResponse> = {}): EffortResponse => ({
  efforts,
  families: [],
  fetchedAt: at,
  includeOlder: false,
  health: [{ source: 'GitHub open', status: 'healthy' }],
  access: { canWrite: false, canViewPrivate: false },
  ...fields,
});

describe('live effort dashboard', () => {
  it('folds linked rows before counting, keeps active finished effort and ranks blocked once', () => {
    const issue = row('issue:watchman/test:1', { status: 'blocked', stale: true });
    const pull = row('pull:watchman/test:7', {
      type: 'pull-request',
      status: 'in-review',
      closingIssues: [issue.id],
    });
    const model = effortDashboard(
      snapshot([
        issue,
        pull,
        row('review', { status: 'in-review' }),
        row('ready', { status: 'finished' }),
        row('stale', { stale: true }),
        row('cancelled', { status: 'cancelled', closedAt: at }),
        row('finished-run', { type: 'hatsu', status: 'finished', closedAt: at }),
      ]),
    );
    expect(model.efforts).toHaveLength(6);
    expect(model.active).toHaveLength(4);
    expect(model.projects).toEqual([[repository, 4]]);
    expect(model.attention.map(({ effort, rules }) => [effort.id, rules])).toEqual([
      [pull.id, ['blocked', 'stale']],
      ['ready', ['finished']],
      ['review', ['in-review']],
      ['stale', ['stale']],
    ]);
    expect(model.active.every(isActiveEffort)).toBe(true);
    expect(effortHref(pull.id)).toBe('/efforts?effort=pull%3Awatchman%2Ftest%3A7');
  });

  it('distinguishes complete zero from partial and progressive collections', () => {
    expect(effortDashboard(snapshot([])).complete).toBe(true);
    expect(effortDashboard(snapshot([], { refreshing: true })).complete).toBe(false);
    expect(
      effortDashboard(
        snapshot([], {
          health: [{ source: 'GitHub open', status: 'degraded' }],
        }),
      ).complete,
    ).toBe(false);
    expect(effortDashboard(snapshot([], { health: [] })).complete).toBe(false);
  });

  it('counts delivered work against the collection date', () => {
    const model = effortDashboard(
      snapshot([
        row('recent', { status: 'delivered', closedAt: '2026-12-09T00:00:00Z' }),
        row('older', { status: 'delivered', closedAt: '2026-12-02T00:00:00Z' }),
        row('unexpected-future', { status: 'delivered', closedAt: '2026-12-11T00:00:00Z' }),
        row('cancelled', { status: 'cancelled', closedAt: at }),
      ]),
    );
    expect(model.delivered).toBe(3);
    expect(model.deliveredThisWeek).toBe(1);
  });

  it('only measures observed local sessions with privileged access', () => {
    const session = row('session:private', { type: 'session', title: 'Local session' });
    const health = [{ source: LOCAL_SESSION_SOURCE, status: 'healthy' as const }];
    const lan = effortDashboard(snapshot([session], { health }));
    expect(lan.sessionGroups).toEqual([]);
    expect(lan.efforts).toEqual([]);
    const owner = effortDashboard(
      snapshot([session], {
        access: { canWrite: true, canViewPrivate: true },
        health,
      }),
    );
    expect(owner.sessionsComplete).toBe(true);
    expect(owner.sessionCount).toBe(1);
    expect(owner.sessionGroups[0]?.effort.id).toBe(session.id);
  });
});
