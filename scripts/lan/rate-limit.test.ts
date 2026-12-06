import { describe, expect, it } from 'vitest';
import { createAuthRateLimiter } from './rate-limit.ts';

describe('createAuthRateLimiter', () => {
  it('delays repeated failures, blocks once threshold is reached, and resets on success', async () => {
    let nowMs = 1_000_000;
    const delays: number[] = [];
    const limiter = createAuthRateLimiter({
      maxFailures: 4,
      windowMs: 60_000,
      blockMs: 30_000,
      baseDelayMs: 100,
      maxDelayMs: 500,
      now: () => nowMs,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(limiter.check('192.168.1.10')).toEqual({ allowed: true });

    // Failure 1: no delay yet
    expect(await limiter.recordFailure('192.168.1.10')).toEqual({ blocked: false });
    expect(delays).toEqual([]);

    // Failure 2: base delay
    expect(await limiter.recordFailure('192.168.1.10')).toEqual({ blocked: false });
    expect(delays).toEqual([100]);

    // Failure 3: doubled delay
    expect(await limiter.recordFailure('192.168.1.10')).toEqual({ blocked: false });
    expect(delays).toEqual([100, 200]);

    // Failure 4: reaches maxFailures -> blocked for 30s
    const fourth = await limiter.recordFailure('192.168.1.10');
    expect(fourth).toEqual({ blocked: true, retryAfterSeconds: 30 });
    expect(limiter.check('192.168.1.10')).toEqual({ allowed: false, retryAfterSeconds: 30 });

    // Unrelated IP is unaffected
    expect(limiter.check('192.168.1.20')).toEqual({ allowed: true });

    // After block expires, client is allowed again
    nowMs += 30_001;
    expect(limiter.check('192.168.1.10')).toEqual({ allowed: true });

    // Success clears prior failures
    await limiter.recordFailure('192.168.1.10');
    limiter.recordSuccess('192.168.1.10');
    delays.length = 0;
    await limiter.recordFailure('192.168.1.10');
    expect(delays).toEqual([]);
  });

  it('bounds memory by evicting the oldest entry when maxEntries is exceeded', async () => {
    const limiter = createAuthRateLimiter({
      maxFailures: 5,
      maxEntries: 2,
      sleep: async () => {},
    });
    await limiter.recordFailure('192.168.1.1');
    await limiter.recordFailure('192.168.1.2');
    await limiter.recordFailure('192.168.1.3');
    expect(limiter.size()).toBe(2);
  });
});
