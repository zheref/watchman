import { afterEach, describe, expect, it, vi } from 'vitest';

const connection = vi.hoisted(() => vi.fn());
vi.mock('next/server', () => ({ connection }));
const { getDashboardData } = await import('./dashboard');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('getDashboardData', () => {
  it('defers the snapshot read until Next admits a live request', async () => {
    vi.stubEnv('WATCHMAN_SNAPSHOT_DIR', '');
    const pending = Promise.withResolvers<void>();
    connection.mockReturnValueOnce(pending.promise);
    const result = getDashboardData();
    expect(connection).toHaveBeenCalledOnce();
    vi.stubEnv('WATCHMAN_SNAPSHOT_DIR', '/missing/watchman-request-test');
    pending.resolve();
    expect((await result).origin).toBe('unavailable');
  });

  it('reads again on every request without sharing cached data', async () => {
    vi.stubEnv('WATCHMAN_SNAPSHOT_DIR', '');
    expect((await getDashboardData()).origin).toBe('synthetic-fixture');
    vi.stubEnv('WATCHMAN_SNAPSHOT_DIR', '/missing/watchman-request-test');
    expect((await getDashboardData()).origin).toBe('unavailable');
    expect(connection).toHaveBeenCalledTimes(2);
  });
});
