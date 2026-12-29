'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { EffortResponse } from './efforts';
import { EFFORT_REFRESH_MS, PROGRESSIVE_REFRESH_MS } from './live-efforts';

type Access = 'checking' | 'authenticated' | 'unavailable';

export function useLiveEfforts({ older = false }: { older?: boolean } = {}) {
  const [access, setAccess] = useState<Access>('checking');
  const [snapshot, setSnapshot] = useState<EffortResponse | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);

  const refresh = useCallback(
    async (force = false) => {
      if (request.current && !force) return;
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      const options = { cache: 'no-store' as const, signal: controller.signal };
      setLoading(true);
      // Losing access must clear what an earlier, authorised load put on screen.
      const revoke = () => {
        setAccess('unavailable');
        setSnapshot(null);
        setError('');
      };
      try {
        const accessResponse = await fetch('/api/efforts/access', options);
        if (controller.signal.aborted) return;
        if (accessResponse.status === 401 || accessResponse.status === 403) return revoke();
        if (!accessResponse.ok) throw new Error('Could not check effort access');
        const access = (await accessResponse.json()) as { authenticated: boolean };
        if (controller.signal.aborted) return;
        if (access.authenticated !== true) return revoke();
        setAccess('authenticated');
        const response = await fetch(
          `/api/efforts?older=${older ? '1' : '0'}${force ? '&refresh=1' : ''}`,
          options,
        );
        if (controller.signal.aborted) return;
        if (response.status === 401 || response.status === 403) return revoke();
        if (!response.ok) throw new Error('Could not load efforts');
        const result = (await response.json()) as EffortResponse;
        if (controller.signal.aborted) return;
        setSnapshot(result);
        setError('');
      } catch {
        if (!controller.signal.aborted) {
          setError('Could not refresh efforts. Please check the connection and try again.');
        }
      } finally {
        if (request.current === controller) {
          request.current = null;
          setLoading(false);
        }
      }
    },
    [older],
  );

  useEffect(() => {
    const initial = window.setTimeout(() => void refresh(), 0);
    return () => {
      window.clearTimeout(initial);
      request.current?.abort();
      request.current = null;
    };
  }, [refresh]);

  const rapid = snapshot?.refreshing;
  useEffect(() => {
    const timer = window.setInterval(
      () => void refresh(),
      rapid ? PROGRESSIVE_REFRESH_MS : EFFORT_REFRESH_MS,
    );
    return () => window.clearInterval(timer);
  }, [refresh, rapid]);

  return { access, error, loading, refresh, snapshot };
}
