import { Client } from '@modelcontextprotocol/client';
import { FilterError } from '@watchman/core';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import {
  FAILURE_MESSAGE,
  READ_ONLY_ANNOTATIONS,
  SERVER_VERSION,
  TOOL_NAMES,
  createWatchmanServer,
  describeError,
  resolveFilter,
  type ServerDeps,
} from './server';
import { loadSnapshot } from './snapshot';

const NOW = new Date('2026-01-14T15:00:00Z');
const clients: Client[] = [];

async function connect(deps: Partial<ServerDeps> = {}): Promise<Client> {
  const server = createWatchmanServer({
    now: () => NOW,
    load: (now) => loadSnapshot({}, now),
    ...deps,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'watchman-test', version: '0.0.0' });
  await client.connect(clientTransport);
  clients.push(client);
  return client;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

describe('the registered tool list', () => {
  it('is exactly the five read tools: adding any other tool, a write tool included, fails here', async () => {
    const { tools } = await (await connect()).listTools();
    expect(tools.map((t) => t.name)).toEqual([
      'watchman_summary',
      'get_attention',
      'get_flow',
      'get_spend',
      'get_metrics',
    ]);
    expect(TOOL_NAMES).toEqual([
      'watchman_summary',
      'get_attention',
      'get_flow',
      'get_spend',
      'get_metrics',
    ]);
  });

  it('advertises watchman_summary as read-only and non-destructive', async () => {
    const { tools } = await (await connect()).listTools();
    const summary = tools.find((t) => t.name === 'watchman_summary');
    expect(summary).toBeDefined();
    expect(summary?.annotations).toMatchObject(READ_ONLY_ANNOTATIONS);
    expect(summary?.annotations?.readOnlyHint).toBe(true);
    expect(summary?.annotations?.destructiveHint).toBe(false);
  });

  it('annotates every tool read-only, non-destructive, idempotent and closed-world', async () => {
    const { tools } = await (await connect()).listTools();
    for (const tool of tools) {
      expect(tool.annotations, tool.name).toMatchObject(READ_ONLY_ANNOTATIONS);
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      expect(tool.annotations?.destructiveHint, tool.name).toBe(false);
      expect(tool.description, tool.name).toMatch(/source and as_of/);
    }
  });

  it('advertises tools only: no resources and no prompts', async () => {
    const client = await connect();
    const capabilities = client.getServerCapabilities() ?? {};
    expect(capabilities.tools).toBeDefined();
    expect(capabilities.resources).toBeUndefined();
    expect(capabilities.prompts).toBeUndefined();
  });

  it('carries the package version', async () => {
    expect(SERVER_VERSION).toBe(pkg.version);
    expect((await connect()).getServerVersion()).toMatchObject({
      name: 'watchman',
      version: pkg.version,
    });
  });
});

describe('tool calls', () => {
  it('reads the snapshot afresh on every call, at the instant of the call', async () => {
    const seen: string[] = [];
    const client = await connect({
      load: (now) => {
        seen.push(now.toISOString());
        return loadSnapshot({}, now);
      },
    });
    await client.callTool({ name: 'get_flow', arguments: {} });
    await client.callTool({ name: 'get_spend', arguments: {} });
    expect(seen).toEqual([NOW.toISOString(), NOW.toISOString()]);
  });

  it('returns the summary headlines, optionally narrowed by project', async () => {
    const client = await connect();
    const all = await client.callTool({ name: 'watchman_summary', arguments: {} });
    expect(all.structuredContent).toMatchObject({
      synthetic: true,
      attention: {
        state: 'value',
        waiting: expect.any(Number),
        top: { title: expect.any(String) },
      },
      flow: {
        state: 'value',
        done_this_week: expect.any(Number),
        done_last_week: expect.any(Number),
        delta: expect.any(Number),
        open_prs: expect.any(Number),
        open_issues: expect.any(Number),
        stale_count: expect.any(Number),
      },
      spend: { state: 'value', month: '2026-01' },
      metrics: { state: 'no_data' },
    });
    const alpha = await client.callTool({
      name: 'watchman_summary',
      arguments: { project: ' Project Alpha ' },
    });
    expect(alpha.structuredContent).toMatchObject({
      filter: { project: 'Project Alpha' },
      spend: { state: 'no_data', reason: 'spend is reported per provider, not per project' },
    });
  });

  it('applies the limit and the filter', async () => {
    const result = await (
      await connect()
    ).callTool({
      name: 'get_attention',
      arguments: { project: ' Project Alpha ', window: '7d', limit: 1 },
    });
    expect(result.structuredContent).toMatchObject({
      filter: { project: 'Project Alpha', since: '2026-01-07T15:00:00.000Z' },
      attention: { items: [{ project: 'Project Alpha' }] },
    });
  });

  it.each([
    [{ limit: 0 }],
    [{ limit: 51 }],
    [{ window: '400d' }],
    [{ since: '2026-01-14' }],
    [{ project: '' }],
    [{ state: 'closed' }],
  ])('refuses invalid input %j as a tool error', async (args) => {
    const result = await (await connect()).callTool({ name: 'get_attention', arguments: args });
    expect(result.isError).toBe(true);
  });

  it('reports an unexpected failure without leaking it, and logs it for the operator', async () => {
    const logged: string[] = [];
    const client = await connect({
      load: () =>
        Promise.reject(Object.assign(new Error('EACCES /secret/path'), { code: 'EACCES' })),
      log: (m) => logged.push(m),
    });
    const result = await client.callTool({ name: 'get_metrics', arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(FAILURE_MESSAGE);
    expect(JSON.stringify(result.content)).not.toContain('/secret/path');
    // The operator gets the class and code; the message, which can carry a path, goes nowhere.
    expect(logged).toEqual(['tool call failed: Error (EACCES)']);
  });

  it('reports a non-Error failure, with no logger configured', async () => {
    const client = await connect({ load: () => Promise.reject('boom') });
    const result = await client.callTool({ name: 'get_spend', arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(FAILURE_MESSAGE);
  });

  it("passes core's FilterError message through, and no other RangeError's", async () => {
    const filter = await connect({
      load: () => Promise.reject(new FilterError('window must be at most 366d, got 9999d')),
    });
    const ok = await filter.callTool({ name: 'get_flow', arguments: {} });
    expect(ok.isError).toBe(true);
    expect(JSON.stringify(ok.content)).toContain('at most 366d');
    const other = await connect({
      load: () => Promise.reject(new RangeError('Invalid time value /secret/path')),
    });
    const hidden = await other.callTool({ name: 'get_flow', arguments: {} });
    expect(JSON.stringify(hidden.content)).toContain(FAILURE_MESSAGE);
    expect(JSON.stringify(hidden.content)).not.toContain('/secret/path');
  });
});

describe('resolveFilter', () => {
  it('echoes the project and resolves the bound', () => {
    expect(resolveFilter({}, NOW)).toEqual({});
    expect(resolveFilter({ project: 'A', window: '1d' }, NOW)).toEqual({
      project: 'A',
      since: '2026-01-13T15:00:00.000Z',
    });
  });
});

describe('describeError', () => {
  it('names the class and a well-formed code only', () => {
    expect(describeError(new TypeError('x /a/b'))).toBe('TypeError');
    expect(describeError(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe('Error (ENOENT)');
    expect(describeError(Object.assign(new Error('x'), { code: '/a/b' }))).toBe('Error');
    expect(describeError('text')).toBe('string');
  });
});
