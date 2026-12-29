import type { EffortFamily, EffortSnapshot } from '@/lib/efforts';

export type FamilyOrder = 'activity' | 'name';

const storageKey = 'watchman.effortFamilyOrder';

export function readFamilyOrder(): FamilyOrder {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(storageKey) === 'name'
      ? 'name'
      : 'activity';
  } catch {
    return 'activity';
  }
}

export function saveFamilyOrder(order: FamilyOrder) {
  try {
    window.localStorage.setItem(storageKey, order);
  } catch {
    // The current view still uses the selected order when browser storage is unavailable.
  }
}

interface FamilySummary extends EffortFamily {
  count: number;
  latest?: { time: number; timestamp: string };
}

export function orderFamilies(snapshot: EffortSnapshot, order: FamilyOrder) {
  const families = new Map<string, FamilySummary>(
    snapshot.families.map((family) => [family.id, { ...family, count: 0 }]),
  );
  const unregistered = new Map<FamilySummary, Set<string>>();
  for (const effort of snapshot.efforts) {
    let family = families.get(effort.family);
    if (!family) {
      family = { id: effort.family, name: effort.family, repositories: [], count: 0 };
      families.set(effort.family, family);
      unregistered.set(family, new Set());
    }
    unregistered.get(family)?.add(effort.repository);
    family.count++;
    const time = Date.parse(effort.updatedAt);
    if (Number.isFinite(time) && (!family.latest || time > family.latest.time)) {
      family.latest = { time, timestamp: effort.updatedAt };
    }
  }

  for (const [family, repositories] of unregistered) {
    family.repositories = [...repositories];
  }

  return [...families.values()].sort((a, b) => {
    if (order === 'activity') {
      if (a.latest && b.latest && a.latest.time !== b.latest.time) {
        return b.latest.time - a.latest.time;
      }
      if (Boolean(a.latest) !== Boolean(b.latest)) return a.latest ? -1 : 1;
    }
    return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  });
}
