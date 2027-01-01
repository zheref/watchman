import type { GhRunner } from '../adapters/gh';

/**
 * A fake `gh` for tests: no process, no network. It answers the read-only calls the GitHub
 * adapter makes from a small synthetic world and records every call it receives.
 */

export interface FakePr {
  number: number;
  title: string;
  createdAt: string;
  updatedAt: string;
  isDraft?: boolean;
  reviewRequests?: { login?: string; name?: string }[];
  milestone?: { dueOn: string | null } | null;
  mergedAt?: string;
}

export interface FakeIssue {
  number: number;
  title: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
  stateReason?: string;
}

export interface FakeRepo {
  owner: string;
  name: string;
  isArchived?: boolean;
  isFork?: boolean;
  hasIssues?: boolean;
  parent?: { owner: string; name: string };
  openPrs?: FakePr[];
  mergedPrs?: FakePr[];
  openIssues?: FakeIssue[];
  closedIssues?: FakeIssue[];
  /**
   * Text of `nen/workflow.json`. Absent or `null` answers the contents API with HTTP 404.
   * A string that is not JSON is returned as the file body so the adapter can omit the mode.
   */
  workflowJson?: string | null;
  /** When set, the contents API returns this payload instead of a base64 file (for error cases). */
  workflowContents?: unknown;
}

export interface FakeWorld {
  viewer: string;
  accounts: Record<string, 'User' | 'Organization'>;
  repos: FakeRepo[];
}

const url = (repo: FakeRepo, kind: 'pull' | 'issues', n: number) =>
  `https://example.com/${repo.owner}/${repo.name}/${kind}/${n}`;

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** UTF-8 → base64, wrapping at 60 characters the way GitHub's contents API does. */
function encodeBase64(text: string): string {
  const bytes: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += B64[a >> 2];
    out += B64[((a & 3) << 4) | ((b ?? 0) >> 4)];
    out += b === undefined ? '=' : B64[((b & 15) << 2) | ((c ?? 0) >> 6)];
    out += c === undefined ? '=' : B64[c & 63];
  }
  return out.replace(/(.{60})/g, '$1\n');
}

export function fakeGh(world: FakeWorld): { run: GhRunner; calls: string[][] } {
  const calls: string[][] = [];
  const flag = (args: readonly string[], name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const run: GhRunner = (args) => {
    calls.push([...args]);
    const [command, sub, third] = args;
    const reply = (value: unknown) => Promise.resolve(JSON.stringify(value));
    if (command === 'api' && sub === 'user') return reply({ login: world.viewer, type: 'User' });
    if (command === 'api' && sub?.startsWith('users/')) {
      const login = sub.slice('users/'.length);
      const type = world.accounts[login];
      return type ? reply({ login, type }) : Promise.reject(new Error('HTTP 404'));
    }
    if (command === 'api' && sub?.includes('/contents/nen/workflow.json')) {
      const match = /^repos\/([^/]+)\/([^/]+)\/contents\/nen\/workflow\.json$/.exec(sub);
      if (!match) return Promise.reject(new Error('HTTP 404'));
      const repo = world.repos.find((r) => r.owner === match[1] && r.name === match[2]);
      if (!repo) return Promise.reject(new Error('HTTP 404'));
      if (repo.workflowContents !== undefined) return reply(repo.workflowContents);
      if (repo.workflowJson == null) return Promise.reject(new Error('HTTP 404'));
      return reply({ encoding: 'base64', content: encodeBase64(repo.workflowJson) });
    }
    if (command === 'repo' && sub === 'list') {
      return reply(
        world.repos
          .filter((r) => r.owner.toLowerCase() === String(third).toLowerCase())
          .map((r) => ({
            name: r.name,
            owner: { login: r.owner },
            isArchived: r.isArchived ?? false,
            isFork: r.isFork ?? false,
            hasIssuesEnabled: r.hasIssues ?? true,
            parent: r.parent ? { name: r.parent.name, owner: { login: r.parent.owner } } : null,
          })),
      );
    }
    if ((command === 'pr' || command === 'issue') && sub === 'list') {
      const full = flag(args, '--repo');
      const repo = world.repos.find((r) => `${r.owner}/${r.name}` === full);
      if (!repo) return Promise.reject(new Error('HTTP 404'));
      const state = flag(args, '--state');
      if (command === 'pr') {
        const rows = state === 'open' ? (repo.openPrs ?? []) : (repo.mergedPrs ?? []);
        return reply(
          rows.map((pr) => ({
            ...pr,
            url: url(repo, 'pull', pr.number),
            isDraft: pr.isDraft ?? false,
            reviewRequests: pr.reviewRequests ?? [],
            milestone: pr.milestone ?? null,
          })),
        );
      }
      // Like GitHub: a repository with issues turned off refuses the call.
      if (repo.hasIssues === false)
        return Promise.reject(new Error('the repository has disabled issues'));
      const rows = state === 'open' ? (repo.openIssues ?? []) : (repo.closedIssues ?? []);
      return reply(rows.map((issue) => ({ ...issue, url: url(repo, 'issues', issue.number) })));
    }
    return Promise.reject(new Error(`fake gh: unexpected call ${args.join(' ')}`));
  };
  return { run, calls };
}
