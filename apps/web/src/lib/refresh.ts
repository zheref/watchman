/**
 * Each request reads the current snapshot. An open page refreshes after 20 minutes
 * once hidden or idle, so it never interrupts someone reading or typing.
 * Keep scheduleRefresh self-contained for the inline boot script.
 */

/** How long an open page waits before reloading itself. */
export const PAGE_REFRESH_MS = 20 * 60 * 1000;
/** How long without input counts as idle. */
export const IDLE_MS = 2 * 60 * 1000;

/** The slice of `window` the refresher uses, so tests can pass a fake. */
export interface RefreshHost {
  addEventListener: (type: string, listener: () => void, options?: unknown) => void;
  setInterval: (handler: () => void, ms: number) => unknown;
  document: {
    visibilityState: string;
    addEventListener: (type: string, listener: () => void) => void;
  };
  location: { reload: () => void };
}

/**
 * Reloads `host` once `refreshMs` has passed since it loaded and either its document is hidden or
 * no input arrived for `idleMs`. Checks every minute and whenever visibility changes.
 */
export function scheduleRefresh(host: RefreshHost, refreshMs: number, idleMs: number): void {
  const loaded = Date.now();
  let lastInput = loaded;
  let reloading = false;
  const onInput = () => {
    lastInput = Date.now();
  };
  const events = ['keydown', 'pointerdown', 'wheel', 'touchstart'];
  for (let i = 0; i < events.length; i++) {
    host.addEventListener(events[i]!, onInput, { capture: true, passive: true });
  }
  const check = () => {
    const now = Date.now();
    if (reloading || now - loaded < refreshMs) return;
    if (host.document.visibilityState === 'hidden' || now - lastInput >= idleMs) {
      reloading = true;
      host.location.reload();
    }
  };
  host.setInterval(check, 60 * 1000);
  host.document.addEventListener('visibilitychange', check);
}

/** The inline script the root layout puts in `<head>`. Static text: no data in it. */
export function refreshBootScript(): string {
  return `(${scheduleRefresh.toString()})(window,${PAGE_REFRESH_MS},${IDLE_MS});`;
}
