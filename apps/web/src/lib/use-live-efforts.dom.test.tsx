// @vitest-environment happy-dom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EffortResponse } from './efforts';
import { useLiveEfforts } from './use-live-efforts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type State = ReturnType<typeof useLiveEfforts>;
let container: HTMLDivElement;
let root: Root;
const probe: { current?: State } = {};
const state = new Proxy({} as State, { get: (_, key) => probe.current![key as keyof State] });
let accessStatus: number;

const feed = {
  efforts: [{ id: 'issue:example/watchman:1' }],
  refreshing: false,
} as unknown as EffortResponse;

function Probe() {
  const live = useLiveEfforts();
  useEffect(() => {
    probe.current = live;
  });
  return null;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  accessStatus = 200;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url === '/api/efforts/access'
        ? accessStatus === 200
          ? json({ authenticated: true })
          : json({ error: 'denied' }, accessStatus)
        : json(feed),
    ),
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

it.each([401, 403])(
  'clears a previously loaded feed when the access check later answers %i',
  async (status) => {
    await act(async () => root.render(<Probe />));
    await settle();
    expect(state.access).toBe('authenticated');
    expect(state.snapshot).toEqual(feed);

    accessStatus = status;
    await act(async () => state.refresh(true));
    expect(state.access).toBe('unavailable');
    expect(state.snapshot).toBeNull();
    expect(state.error).toBe('');
  },
);

it('keeps the feed and reports an error when the access check fails for another reason', async () => {
  await act(async () => root.render(<Probe />));
  await settle();
  accessStatus = 500;
  await act(async () => state.refresh(true));
  expect(state.access).toBe('authenticated');
  expect(state.snapshot).toEqual(feed);
  expect(state.error).toMatch(/Could not refresh efforts/);
});
