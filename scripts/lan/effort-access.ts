import { AsyncLocalStorage } from 'node:async_hooks';

export interface EffortAccess {
  authenticated: boolean;
  canWrite: boolean;
  canViewPrivate: boolean;
  origin: string | null;
}

// The custom HTTP gateway and the Next server bundle load this module separately.
const key = Symbol.for('watchman.effort-access');
const scope = globalThis as typeof globalThis & {
  [key]?: AsyncLocalStorage<EffortAccess>;
};
const storage = (scope[key] ??= new AsyncLocalStorage<EffortAccess>());

const denied: EffortAccess = Object.freeze({
  authenticated: false,
  canWrite: false,
  canViewPrivate: false,
  origin: null,
});

export function currentEffortAccess(): EffortAccess {
  return storage.getStore() ?? denied;
}

export function withAuthenticatedEffortAccess<T>(origin: string | null, run: () => T): T {
  return storage.run(
    Object.freeze({
      authenticated: true,
      canWrite: origin !== null,
      canViewPrivate: origin !== null,
      origin,
    }),
    run,
  );
}
