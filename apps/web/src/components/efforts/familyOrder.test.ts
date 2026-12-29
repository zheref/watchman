// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Effort, EffortSnapshot } from '@/lib/efforts';
import { orderFamilies, readFamilyOrder, saveFamilyOrder } from './familyOrder';

const row: Effort = {
  id: '1',
  title: 'A branch',
  family: 'future',
  repository: 'example/future',
  type: 'branch',
  status: 'finished',
  stale: false,
  updatedAt: '2026-12-10T12:00:00Z',
  links: [],
};

const snapshot: EffortSnapshot = {
  efforts: [],
  families: [],
  health: [],
  fetchedAt: row.updatedAt,
  includeOlder: false,
};

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('project family activity', () => {
  it('uses the latest valid instant and lists repositories for a family missing from the registry', () => {
    const latest = '2026-12-10T08:00:00-05:00';
    const effortRows = [
      row,
      { ...row, id: '2', repository: 'example/other', updatedAt: 'invalid' },
      { ...row, id: '3', updatedAt: latest },
      { ...row, id: '4', updatedAt: '2026-12-10T12:55:00Z' },
    ];

    expect(orderFamilies({ ...snapshot, efforts: effortRows }, 'activity')).toEqual([
      {
        id: 'future',
        name: 'future',
        repositories: ['example/future', 'example/other'],
        count: 4,
        latest: { timestamp: latest, time: Date.parse(latest) },
      },
    ]);
  });

  it('resolves identical display names by family ID for stable ordering', () => {
    const families = [
      { id: 'tools-web', name: 'Tools', repositories: ['example/web'] },
      { id: 'tools-app', name: 'Tools', repositories: ['example/app'] },
    ];

    expect(orderFamilies({ ...snapshot, families }, 'name').map(({ id }) => id)).toEqual([
      'tools-app',
      'tools-web',
    ]);
  });

  it('defaults to activity order when storage is unavailable', () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new Error('Storage unavailable');
    });

    expect(readFamilyOrder()).toBe('activity');
    expect(() => saveFamilyOrder('name')).not.toThrow();
  });
});
