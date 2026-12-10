import 'server-only';

import { randomUUID } from 'node:crypto';
import type { AlmightyEffort } from '@/lib/controls';
import type { Effort } from '@/lib/efforts';
import { ControlError } from './access';

const MAX_ACTIVE = 3;
const MAX_RETAINED = 60;
const RECENT_MS = 30 * 24 * 60 * 60 * 1_000;

interface ManagedRun {
  row: AlmightyEffort;
  targetId: string;
  workflow: string;
  controller: AbortController;
  active: boolean;
}

interface JobResult {
  applied?: true;
  status?: 'finished' | 'blocked' | 'cancelled';
  note?: string;
  path?: string;
}

const key = Symbol.for('watchman.managed-effort-runs');
const scope = globalThis as typeof globalThis & { [key]?: Map<string, ManagedRun> };
const records = (scope[key] ??= new Map());

export function startManagedRun(
  target: Effort,
  workflow: string,
  task: (signal: AbortSignal) => Promise<JobResult>,
): string {
  const active = [...records.values()].filter((run) => run.active);
  if (
    active.length >= MAX_ACTIVE ||
    active.some((run) => run.targetId === target.id && run.workflow === workflow)
  ) {
    throw new ControlError(409, 'Another Almighty job is already using this slot.');
  }
  if (records.size >= MAX_RETAINED) {
    for (const [id, run] of records) {
      if (!run.active) {
        records.delete(id);
        break;
      }
    }
  }

  const id = 'almighty-run:' + randomUUID();
  const startedAt = new Date().toISOString();
  const controller = new AbortController();
  const run: ManagedRun = {
    row: {
      id,
      type: 'hatsu',
      title: `${workflow} · ${target.title}`,
      family: target.family,
      repository: target.repository,
      status: 'ongoing',
      stale: false,
      createdAt: startedAt,
      updatedAt: startedAt,
      links: target.links.filter((link) => link.url.startsWith('https://github.com/')),
    },
    targetId: target.id,
    workflow,
    controller,
    active: true,
  };
  records.set(id, run);

  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60 * 1_000)]);
  const finish = (status: AlmightyEffort['status'], details?: JobResult) => {
    const ended = new Date().toISOString();
    run.row = { ...run.row, ...details, status, updatedAt: ended, closedAt: ended };
    run.active = false;
  };
  void Promise.resolve()
    .then(() => task(signal))
    .then(
      ({ applied, status, ...result }) => {
        if (applied) finish('finished', result);
        else if (controller.signal.aborted) finish('cancelled');
        else if (signal.aborted) finish('blocked', { note: 'The job time limit expired.' });
        else finish(status ?? 'finished', result);
      },
      (error: unknown) => {
        if (controller.signal.aborted) finish('cancelled');
        else if (signal.aborted) finish('blocked', { note: 'The job time limit expired.' });
        else
          finish('blocked', {
            note: error instanceof ControlError ? error.message : 'The job could not finish.',
          });
      },
    );
  return id;
}

export function stopManagedRun(id: string): void {
  const run = records.get(id);
  if (!run?.active || run.controller.signal.aborted) {
    throw new ControlError(404, 'No active Almighty job matches this effort.');
  }
  run.controller.abort();
  run.row = { ...run.row, note: 'Stop requested.' };
}

export function managedRunRows(privileged: boolean, includeOlder: boolean): AlmightyEffort[] {
  const cutoff = Date.now() - RECENT_MS;
  return [...records.values()].reverse().flatMap(({ row, active, controller }) => {
    if (!includeOlder && !active && Date.parse(row.updatedAt) < cutoff) return [];
    if (privileged) return [{ ...row, canStop: active && !controller.signal.aborted }];

    const { path: _path, note: _note, ...safe } = row;
    void _path;
    void _note;
    return [safe];
  });
}
