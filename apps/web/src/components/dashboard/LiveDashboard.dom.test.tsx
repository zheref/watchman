// @vitest-environment happy-dom

import { ChakraProvider } from '@chakra-ui/react';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EffortResponse } from '@/lib/controls';
import type { Effort } from '@/lib/efforts';
import { LOCAL_SESSION_SOURCE } from '@/lib/live-efforts';
import { system } from '@/theme/system';
import { LiveDashboard } from './LiveDashboard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const at = '2026-12-10T12:00:00Z';
const repository = 'owner/repo';
const effort = (id: string, fields: Partial<Effort> = {}): Effort => ({
  id,
  title: id,
  type: 'issue',
  repository,
  family: 'tools',
  status: 'ongoing',
  stale: false,
  links: [],
  updatedAt: at,
  ...fields,
});
const issue = effort('issue:owner/repo:3', { title: 'Original issue', status: 'blocked' });
const pull = effort('pull:owner/repo:7', {
  title: 'Build the dashboard',
  type: 'pull-request',
  status: 'in-review',
  closingIssues: [issue.id],
});
const session = effort('session:private', { type: 'session', title: 'Private session title' });
const base: EffortResponse = {
  efforts: [issue, pull],
  families: [],
  includeOlder: false,
  health: [{ source: 'GitHub open', status: 'healthy' }],
  fetchedAt: at,
  access: { canWrite: false, canViewPrivate: false },
};

let container: HTMLDivElement;
let root: Root;
let authenticated: boolean;
let snapshot: EffortResponse;

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const table = (label: string) =>
  container.querySelector<HTMLElement>(`[role="region"][aria-label="${label}"]`);
const button = (label: string) =>
  [...container.querySelectorAll('button')].find((item) => item.textContent === label)!;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  authenticated = true;
  snapshot = base;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
    String(url) === '/api/efforts/access' ? json({ authenticated }) : json(snapshot),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function render(view: ComponentProps<typeof LiveDashboard>['view'], demo?: React.ReactNode) {
  await act(async () => {
    root.render(
      <ChakraProvider value={system}>
        <LiveDashboard view={view} demo={demo} />
      </ChakraProvider>,
    );
  });
  await act(async () => vi.advanceTimersByTimeAsync(0));
}

describe('live effort dashboard', () => {
  it('keeps the demo for unauthenticated viewers and never fetches the protected collection', async () => {
    authenticated = false;
    await render('start', <p>Labelled demo</p>);
    expect(container.textContent).toContain('Labelled demo');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      '/api/efforts/access',
      expect.objectContaining({ cache: 'no-store' }),
    );
  });

  it('renders the four customizable live tiles and supports forced collection', async () => {
    await render('start', <p>Labelled demo</p>);
    expect(container.textContent).not.toContain('Labelled demo');
    expect(container.textContent).toContain('Customise tiles');
    expect(
      [...container.querySelectorAll('[data-tile-slot]')].map((tile) =>
        tile.getAttribute('data-tile-slot'),
      ),
    ).toEqual(['attention', 'flow', 'spend', 'metrics']);
    expect(container.textContent).toContain('Build the dashboard');
    expect(container.textContent).not.toContain('Original issue');
    await act(async () => button('Refresh now').click());
    expect(fetch).toHaveBeenCalledWith('/api/efforts?older=0&refresh=1', expect.anything());
  });

  it('shows linked folded efforts and their projects in Attention and Flow', async () => {
    await render('attention');
    const attention = table('Efforts that need attention');
    expect(attention?.querySelector('a')?.getAttribute('href')).toBe(
      '/efforts?effort=pull%3Aowner%2Frepo%3A7',
    );
    expect(attention?.textContent).toContain('Blocked');
    expect(attention?.textContent).toContain(repository);
    await render('flow');
    expect(table('Active efforts')?.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(table('Active efforts')?.textContent).toContain('Build the dashboard');
    expect(table('Active efforts per project')?.textContent).toContain(repository);
  });

  it('paginates long actionable lists', async () => {
    snapshot = {
      ...base,
      efforts: Array.from({ length: 45 }, (_, index) => effort(`issue-${index}`)),
    };
    await render('flow');
    expect(table('Active efforts')?.querySelectorAll('tbody tr')).toHaveLength(40);
    await act(async () => button('Show more').click());
    expect(table('Active efforts')?.querySelectorAll('tbody tr')).toHaveLength(45);
  });

  it('shows measured and unmeasured activity separately in Spend and Metrics', async () => {
    snapshot = {
      ...base,
      efforts: [...base.efforts, session],
      health: [...base.health, { source: LOCAL_SESSION_SOURCE, status: 'healthy' }],
      access: { canWrite: true, canViewPrivate: true },
    };
    await render('spend');
    expect(table('Local session activity')?.textContent).toContain('Private session title');
    expect(container.textContent).toContain('No measured cost or quota snapshot is available.');
    await render('metrics');
    expect(table('Operational metrics')?.textContent).toContain('Tracked efforts2');
    expect(container.textContent).toContain('No measured quality snapshot is available.');
  });

  it('does not surface sessions on LAN and distinguishes a healthy zero', async () => {
    snapshot = { ...base, efforts: [session] };
    await render('spend');
    expect(container.textContent).toContain('available on privileged connections');
    expect(container.textContent).not.toContain('Private session title');
    await render('attention');
    expect(container.textContent).toContain('No efforts need attention.');
    await render('flow');
    expect(container.textContent).toContain('No active efforts.');
  });

  it('updates progressive rows after two seconds and steady rows after one minute', async () => {
    snapshot = { ...base, efforts: [], refreshing: true };
    await render('flow');
    expect(container.textContent).toContain('collecting remaining sources');
    expect(container.textContent).toContain('No data');
    expect(fetch).toHaveBeenCalledTimes(2);
    snapshot = base;
    await act(async () => vi.advanceTimersByTimeAsync(1_999));
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(table('Active efforts')?.textContent).toContain('Build the dashboard');
    await act(async () => vi.advanceTimersByTimeAsync(59_999));
    expect(fetch).toHaveBeenCalledTimes(4);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it('keeps the last collection on request failure and clears it when gateway access is lost', async () => {
    await render('metrics');
    vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
    await act(async () => button('Refresh now').click());
    expect(container.textContent).toContain('last available collection');
    expect(container.textContent).toContain('Could not refresh efforts');
    expect(table('Operational metrics')).not.toBeNull();
    authenticated = false;
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(container.textContent).toContain('authenticated Watchman gateway');
    expect(table('Operational metrics')).toBeNull();
  });
});
