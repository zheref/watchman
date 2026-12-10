// @vitest-environment happy-dom
import { ChakraProvider } from '@chakra-ui/react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { system } from '@/theme/system';
import { EFFORT_STATUSES, EFFORT_TYPES } from '@/lib/efforts';
import { EffortBoard } from './EffortBoard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const snapshot = {
  authenticated: true,
  fetchedAt: '2026-12-10T12:00:00Z',
  includeOlder: false,
  access: { canWrite: true, canViewPrivate: true, canWriteCode: true },
  health: [{ source: 'GitHub', status: 'healthy' }],
  families: [{ id: 'tools', name: 'Tools', repositories: ['repo'] }],
  efforts: [
    {
      id: 'issue-1',
      number: 1,
      title: 'Fix it',
      family: 'tools',
      repository: 'repo',
      type: 'issue',
      status: 'ongoing',
      stale: true,
      updatedAt: '2026-12-10T11:00:00Z',
      note: 'A note',
      noteAt: '2026-12-10T10:00:00Z',
      links: [{ label: 'GitHub', url: 'https://example.com' }],
    },
    {
      id: 'issue-2',
      title: 'Done',
      family: 'tools',
      repository: 'repo',
      type: 'issue',
      closedAt: '2026-12-10T09:00:00Z',
      status: 'finished',
      stale: false,
      updatedAt: '2026-12-10T09:00:00Z',
      links: [],
    },
  ],
};
let root: Root;
let container: HTMLDivElement;
const click = async (button: HTMLElement) => act(async () => button.click());
const button = (text: string) =>
  [...container.querySelectorAll('button')].find((e) => e.textContent?.includes(text))!;
const change = async (
  element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
  value: string,
) =>
  act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!;
    setter.call(element, value);
    element.dispatchEvent(
      new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }),
    );
  });
async function load() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <ChakraProvider value={system}>
        <EffortBoard />
      </ChakraProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.restoreAllMocks();
});
describe('interactive efforts', () => {
  it('offers the shared statuses and effort types in the filters', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => snapshot,
    } as Response);
    await load();
    const values = (selector: string) =>
      Array.from(container.querySelectorAll<HTMLOptionElement>(`${selector} option`)).map(
        (option) => option.value,
      );
    expect(values('[aria-label="Filter status"]')).toEqual(['active', 'all', ...EFFORT_STATUSES]);
    expect(values('[aria-label="Filter type"]')).toEqual(['all', ...EFFORT_TYPES]);
  });
  it('filters active, stale, family and type; switches views and loads history', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ ok: true, json: async () => snapshot } as Response);
    await load();
    expect(container.textContent).toContain('#1 · Fix it');
    expect(container.textContent).not.toContain('Done');
    await click(button('Stale · 1'));
    expect(button('Stale · 1').getAttribute('aria-pressed')).toBe('true');
    await click(button('Stale · 1'));
    await change(container.querySelector('[aria-label="Filter status"]')!, 'all');
    expect(container.textContent).toContain('Done');
    await change(container.querySelector('[aria-label="Filter type"]')!, 'branch');
    expect(container.textContent).toContain('No efforts match');
    await change(container.querySelector('[aria-label="Filter type"]')!, 'all');
    await click(button('Family panorama'));
    expect(
      container.querySelector('[aria-label="Efforts grouped by family"]')?.textContent,
    ).toContain('Tools');
    await click(button('List'));
    await click(button('Tools'));
    await change(container.querySelector('[aria-label="Filter status"]')!, 'active');
    expect(container.textContent).not.toContain('Done');
    await click(button('Load older history'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(container.textContent).toContain('Done');
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('older=1'))).toBe(true);
    await click(button('Refresh now'));
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('refresh=1'))).toBe(true);
  });
  it('confirms and submits an action with explicit payload', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (url) =>
        String(url).includes('/actions')
          ? ({ ok: true, json: async () => ({ message: 'Saved' }) } as Response)
          : ({ ok: true, json: async () => snapshot } as Response),
      );
    window.confirm = vi.fn(() => true);
    await load();
    const input = container.querySelector<HTMLInputElement>('[aria-label="body"]')!;
    await change(input, 'Hello');
    await click(button('Continue'));
    expect(window.confirm).toHaveBeenCalled();
    const action = fetchMock.mock.calls.find(([url]) => String(url).includes('/actions'));
    expect(JSON.parse(String(action?.[1]?.body))).toEqual({
      kind: 'comment',
      effortId: 'issue-1',
      body: 'Hello',
      confirmed: true,
    });
    expect(container.textContent).toContain('Saved');
  });
  it('finds issue numbers and shows each matching family beyond the page limit', async () => {
    const many = {
      ...snapshot,
      efforts: [
        ...Array.from({ length: 51 }, (_, i) => ({
          ...snapshot.efforts[0],
          id: `one-${i}`,
          title: `First ${i}`,
          number: i + 1,
        })),
        {
          ...snapshot.efforts[0],
          id: 'second',
          family: 'other',
          title: 'Other family',
          number: 999,
        },
      ],
      families: [...snapshot.families, { id: 'other', name: 'Other', repositories: ['repo'] }],
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => many,
    } as Response);
    await load();
    expect(container.textContent).toContain('Showing 50 of 52 matching efforts');
    await click(button('Family panorama'));
    expect(container.textContent).toContain('Showing 51 of 52 matching efforts');
    expect(container.textContent).toContain('Other family');
    await change(container.querySelector('[aria-label="Search efforts"]')!, '#999');
    expect(container.textContent).toContain('Other family');
    expect(container.textContent).not.toContain('First 0');
  });
  it('orders families by unfiltered snapshot activity and restores alphabetical order', async () => {
    const orderedSnapshot = {
      ...snapshot,
      families: [
        { id: 'almighty', name: 'Almighty', repositories: [] },
        { id: 'anteiku', name: 'Anteiku', repositories: [] },
        { id: 'kro', name: 'Kro', repositories: ['repo'] },
        { id: 'filo', name: 'Filo', repositories: ['repo'] },
      ],
      efforts: [
        { ...snapshot.efforts[0], id: 'a', family: 'kro', title: 'Alpha' },
        { ...snapshot.efforts[0], id: 'b', family: 'filo', title: 'Zulu' },
        {
          ...snapshot.efforts[1],
          family: 'kro',
          title: 'Recently delivered',
          status: 'delivered',
          updatedAt: '2026-12-10T12:00:00Z',
        },
        { ...snapshot.efforts[0], id: 'c', family: 'anteiku', updatedAt: 'invalid' },
      ],
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => orderedSnapshot,
    } as Response);
    const familyTiles = () =>
      Array.from(
        container.querySelectorAll('[aria-label="Project families"] button[aria-pressed]'),
        (button) => button.getAttribute('aria-label'),
      );
    const groupNames = () =>
      Array.from(
        container.querySelectorAll('[aria-label="Efforts grouped by family"] section > h3'),
        (heading) => heading.textContent,
      );

    await load();
    expect(familyTiles()).toEqual(['Kro', 'Filo', 'Almighty', 'Anteiku']);
    expect(container.querySelector('[aria-label="Kro"] time')?.getAttribute('datetime')).toBe(
      '2026-12-10T12:00:00Z',
    );
    expect(container.querySelector('[aria-label="Anteiku"]')?.textContent).toContain('No activity');
    expect(container.textContent).not.toContain('Recently delivered');
    await click(button('Family panorama'));
    await change(container.querySelector('[aria-label="Sort efforts"]')!, 'title');
    expect(groupNames()).toEqual(['Kro', 'Filo', 'Anteiku']);

    const order = [...container.querySelectorAll('select')].find((select) =>
      [...select.options].some((option) => option.text === 'A–Z'),
    )!;
    await change(order, 'name');
    expect(familyTiles()).toEqual(['Almighty', 'Anteiku', 'Filo', 'Kro']);
    expect(groupNames()).toEqual(['Anteiku', 'Filo', 'Kro']);

    await act(async () => root.unmount());
    container.remove();
    await load();
    expect(familyTiles()).toEqual(['Almighty', 'Anteiku', 'Filo', 'Kro']);
  });
  it('shows action validation next to persistent field labels', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => snapshot,
    } as Response);
    await load();
    expect(container.querySelector('label')?.textContent).toContain('body');
    await click(button('Continue'));
    expect(container.textContent).toContain('Enter body.');
  });
  it('does not request effort data when access is unavailable', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ ok: true, json: async () => ({ authenticated: false }) } as Response);
    await load();
    expect(container.textContent).toContain('authenticated Watchman gateway');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('reports connection failures without treating them as empty data', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    await load();
    expect(container.textContent).toContain('Could not refresh efforts');
    expect(container.textContent).not.toContain('No efforts match');
  });
  it('keeps a launched completed run visible despite active filters', async () => {
    let launched = false;
    const run = {
      ...snapshot.efforts[0],
      id: 'almighty-run:1',
      title: 'Finished job',
      type: 'hatsu',
      status: 'finished',
      closedAt: '2026-12-10T12:00:00Z',
      path: '/tmp/job-worktree',
      note: 'Completed',
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/actions')) {
        launched = true;
        return { ok: true, json: async () => ({ message: 'Started', runId: run.id }) } as Response;
      }
      return {
        ok: true,
        json: async () => ({
          ...snapshot,
          efforts: launched ? [...snapshot.efforts, run] : snapshot.efforts,
        }),
      } as Response;
    });
    window.confirm = vi.fn(() => true);
    await load();
    await change(container.querySelector('[aria-label="Action for Fix it"]')!, 'hatsu-launch');
    await click(button('Continue'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const pinned = container.querySelector('[aria-label="Launched run"]');
    expect(pinned?.textContent).toContain('Finished job');
    expect(pinned?.textContent).toContain('/tmp/job-worktree');
    expect(pinned?.textContent).toContain('Completed');
  });
  it('renders new rows from a progressive snapshot immediately', async () => {
    let partial = false;
    const newRow = {
      ...snapshot.efforts[0],
      id: 'new',
      title: 'Newly collected',
      family: 'new-family',
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/access'))
        return { ok: true, json: async () => ({ authenticated: true }) } as Response;
      return {
        ok: true,
        json: async () =>
          partial
            ? {
                ...snapshot,
                refreshing: true,
                families: [
                  ...snapshot.families,
                  { id: 'new-family', name: 'New family', repositories: ['repo'] },
                ],
                efforts: [...snapshot.efforts, newRow],
              }
            : snapshot,
      } as Response;
    });
    await load();
    partial = true;
    await click(button('Refresh now'));
    expect(container.textContent).toContain('Newly collected');
    expect(container.textContent).toContain('New family');
    expect(container.textContent).toContain('collecting remaining sources');
  });
  it('stops rapid polling when a launched run never appears', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      String(url).includes('/actions')
        ? ({ ok: true, json: async () => ({ runId: 'missing', message: 'Started' }) } as Response)
        : ({ ok: true, json: async () => snapshot } as Response),
    );
    window.confirm = vi.fn(() => true);
    await load();
    const original = window.setTimeout.bind(window);
    let expire: (() => void) | undefined;
    vi.spyOn(window, 'setTimeout').mockImplementation(((handler: TimerHandler, delay?: number) => {
      if (delay === 60_000 && typeof handler === 'function') {
        expire = handler as () => void;
        return 999;
      }
      return original(handler, delay);
    }) as typeof window.setTimeout);
    await change(container.querySelector('[aria-label="Action for Fix it"]')!, 'hatsu-launch');
    await click(button('Continue'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(expire).toBeDefined();
    await act(async () => expire?.());
    expect(container.textContent).toContain('The launched run did not appear');
  });
});
