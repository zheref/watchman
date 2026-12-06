export interface RateLimiterOptions {
  /** Failed attempts with credentials inside `windowMs` before temporary block (default 5). */
  maxFailures?: number;
  /** Sliding failure window in milliseconds (default 5 minutes). */
  windowMs?: number;
  /** Block duration once `maxFailures` is reached, in milliseconds (default 60 seconds). */
  blockMs?: number;
  /** Initial artificial delay on the second consecutive failure (default 250 ms). */
  baseDelayMs?: number;
  /** Maximum per-attempt artificial delay in milliseconds (default 2000 ms). */
  maxDelayMs?: number;
  /** Maximum tracked client IP entries to keep memory bounded (default 1024). */
  maxEntries?: number;
  /** Clock function (injectable for deterministic tests). */
  now?: () => number;
  /** Sleep function (injectable for deterministic tests). */
  sleep?: (ms: number) => Promise<void>;
}

export type RateLimitCheck = { allowed: true } | { allowed: false; retryAfterSeconds: number };
export type FailureOutcome = { blocked: false } | { blocked: true; retryAfterSeconds: number };

interface Bucket {
  failures: number;
  windowStart: number;
  blockedUntil: number;
}

export interface AuthRateLimiter {
  check(ip: string): RateLimitCheck;
  recordFailure(ip: string): Promise<FailureOutcome>;
  recordSuccess(ip: string): void;
  size(): number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * In-memory per-IP rate limiter and backoff for failed HTTP Basic Auth attempts. Bounded in size
 * so repeated requests from many addresses cannot exhaust process memory.
 */
export function createAuthRateLimiter(options: RateLimiterOptions = {}): AuthRateLimiter {
  const maxFailures = options.maxFailures ?? 5;
  const windowMs = options.windowMs ?? 5 * 60 * 1000;
  const blockMs = options.blockMs ?? 60 * 1000;
  const baseDelayMs = options.baseDelayMs ?? 250;
  const maxDelayMs = options.maxDelayMs ?? 2000;
  const maxEntries = options.maxEntries ?? 1024;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;

  const buckets = new Map<string, Bucket>();

  function pruneExpired(currentMs: number): void {
    for (const [key, bucket] of buckets) {
      const expiredBlock = bucket.blockedUntil <= currentMs;
      const expiredWindow = currentMs - bucket.windowStart > windowMs;
      if (expiredBlock && expiredWindow) {
        buckets.delete(key);
      }
    }
  }

  function evictIfNeeded(): void {
    while (buckets.size >= maxEntries) {
      const oldest = buckets.keys().next();
      if (oldest.done) break;
      buckets.delete(oldest.value);
    }
  }

  return {
    check(ip: string): RateLimitCheck {
      const currentMs = now();
      const bucket = buckets.get(ip);
      if (!bucket) return { allowed: true };
      if (bucket.blockedUntil > currentMs) {
        const remainingMs = bucket.blockedUntil - currentMs;
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)) };
      }
      if (currentMs - bucket.windowStart > windowMs) {
        buckets.delete(ip);
      }
      return { allowed: true };
    },

    async recordFailure(ip: string): Promise<FailureOutcome> {
      const currentMs = now();
      pruneExpired(currentMs);
      let bucket = buckets.get(ip);
      if (!bucket || currentMs - bucket.windowStart > windowMs) {
        if (!bucket) evictIfNeeded();
        bucket = { failures: 0, windowStart: currentMs, blockedUntil: 0 };
        buckets.set(ip, bucket);
      }
      bucket.failures += 1;

      if (bucket.failures >= maxFailures) {
        bucket.blockedUntil = currentMs + blockMs;
        return { blocked: true, retryAfterSeconds: Math.max(1, Math.ceil(blockMs / 1000)) };
      }

      if (bucket.failures >= 2 && baseDelayMs > 0) {
        const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (bucket.failures - 2));
        await sleep(delay);
      }
      return { blocked: false };
    },

    recordSuccess(ip: string): void {
      buckets.delete(ip);
    },

    size(): number {
      return buckets.size;
    },
  };
}
