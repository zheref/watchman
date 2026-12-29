import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Read access for the Efforts views. Almighty is strictly read-only: a direct loopback
 * connection may see private local detail, but no connection may change anything.
 */
export interface EffortAccess {
  authenticated: boolean;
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
      canViewPrivate: origin !== null,
      origin,
    }),
    run,
  );
}
