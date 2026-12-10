import 'server-only';

import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import type { EffortFamily } from '@/lib/efforts';
import { directory, inBatches, object, strings, type EffortCommand } from './runtime';

const OWNER = 'zheref';
const SLUG = /^[\w.-]+\/[\w.-]+$/;
const ID = /^[a-z0-9][a-z0-9-]*$/;
const KNOWN_FAMILIES = [
  { id: 'filo', name: 'Filo', names: ['filo'], match: /^filo(?:-|$)/i },
  { id: 'gymkai', name: 'GymKai', names: ['GymKai'], match: /^gymkai(?:-|$)/i },
  {
    id: 'bankai',
    name: 'Bankai',
    names: [
      'Bankai',
      'BankaiAndroid',
      'BankaiApple',
      'BankaiCore',
      'BankaiLegacy',
      'BankaiWest.NET',
      'bankai-core',
      'bankai-handbooks',
      'bankai-library',
      'bankai-scaffold',
      'bankai-site',
      'hatsu',
      'hatsu-sandbox',
      'nen',
      'akatsuki-ai',
    ],
    match: /^(?:bankai|hatsu|akatsuki-ai$|nen$)/i,
  },
  {
    id: 'kro',
    name: 'Kro',
    names: [
      'Kro',
      'KroApple',
      'KroAndroid',
      'KroWindows',
      'KroOfficial',
      'kro-pwa',
      'kro-spec',
      'kro-assets',
    ],
    match: /^kro/i,
  },
  {
    id: 'almighty',
    name: 'Almighty',
    names: ['watchman'],
    match: /^(?:watchman|almighty)(?:-|$)/i,
  },
  {
    id: 'anteiku',
    name: 'Anteiku',
    names: ['AnteikuNET', 'AnteikuTV'],
    match: /^anteiku/i,
  },
  { id: 'symbiot', name: 'SymbIOT', names: ['SymbIOT'], match: /^symbiot/i },
  {
    id: 'instartius',
    name: 'Instartius',
    names: ['instarti.us'],
    match: /^instarti/i,
  },
  { id: 'valleia', name: 'ValleIA', names: ['ValleIA'], match: /^valleia/i },
];

export interface RegisteredRepository {
  slug: string;
  family: string;
  path?: string;
  defaultBranch?: string;
}

export interface Registry {
  repositories: RegisteredRepository[];
  families: EffortFamily[];
}

export interface Config {
  root: string;
  home: string;
  owners: Set<string>;
  families: { id: string; name: string; repositories: string[] }[];
  staleHours: Record<string, unknown>;
  invalidOverrides: boolean;
}

interface GithubRepo {
  slug: string;
  defaultBranch?: string;
}

interface LocalRepo {
  slug: string;
  path: string;
}

export function readConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home = homedir(),
): Config {
  const owners = new Set(
    (env.WATCHMAN_EFFORT_GITHUB_OWNERS ?? OWNER)
      .toLowerCase()
      .split(',')
      .map((name) => name.trim())
      .filter((name) => /^[a-z0-9][a-z0-9-]*$/.test(name)),
  );
  let overrides: Record<string, unknown> = {};
  let invalidOverrides = false;
  if (env.WATCHMAN_EFFORT_OVERRIDES) {
    try {
      const parsed: unknown = JSON.parse(env.WATCHMAN_EFFORT_OVERRIDES);
      overrides = object(parsed);
      invalidOverrides = overrides !== parsed;
    } catch {
      invalidOverrides = true;
    }
  }
  const families = Object.entries(object(overrides.families))
    .filter(([id]) => ID.test(id))
    .map(([id, raw]) => {
      const entry = object(raw);
      return {
        id,
        name: typeof entry.name === 'string' ? entry.name.trim().slice(0, 60) : '',
        repositories: strings(entry.repositories).filter((slug) => SLUG.test(slug)),
      };
    });
  const configuredRoot = env.WATCHMAN_EFFORT_CODE_ROOT;
  return {
    root: configuredRoot && isAbsolute(configuredRoot) ? configuredRoot : join(home, 'Code'),
    home,
    owners,
    families,
    staleHours: object(overrides.staleHours),
    invalidOverrides,
  };
}

export function repoSlug(remote: string): string | undefined {
  const slug = remote
    .trim()
    .match(
      /^(?:(?:https:\/\/|ssh:\/\/git@)github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)\/?$/i,
    )?.[1]
    ?.replace(/\.git$/i, '');
  return slug && SLUG.test(slug) ? slug : undefined;
}

export async function githubCatalog(run: EffortCommand): Promise<GithubRepo[]> {
  const query = `query($endCursor:String) {
    viewer { repositories(first:100, after:$endCursor, affiliations:[OWNER, ORGANIZATION_MEMBER, COLLABORATOR]) {
      nodes { nameWithOwner defaultBranchRef { name } }
      pageInfo { endCursor hasNextPage }
    } }
  }`;
  const pages = JSON.parse(
    await run('gh', [
      'api',
      'graphql',
      '--hostname',
      'github.com',
      '--paginate',
      '--slurp',
      '-f',
      `query=${query}`,
    ]),
  ) as {
    data?: {
      viewer?: {
        repositories?: {
          nodes?: {
            nameWithOwner: string;
            defaultBranchRef?: { name: string };
          }[];
        };
      };
    };
    errors?: unknown[];
  }[];
  if (
    pages.length === 0 ||
    pages.some((page) => page.errors?.length || !page.data?.viewer?.repositories?.nodes)
  ) {
    throw new Error('GitHub repository catalog was incomplete.');
  }
  return pages
    .flatMap((page) => page.data?.viewer?.repositories?.nodes ?? [])
    .filter((node) => SLUG.test(node.nameWithOwner))
    .map((node) => ({
      slug: node.nameWithOwner,
      defaultBranch: node.defaultBranchRef?.name,
    }));
}

const IGNORED = new Set(['node_modules', 'vendor', 'coverage', 'build', 'dist', 'Pods']);

async function discoverCheckouts(root: string, depth: number): Promise<string[]> {
  const entries = await directory(root);
  const marker = entries.find((entry) => entry.name === '.git');
  if (marker?.isDirectory() || marker?.isFile()) return [root];
  if (depth === 0) return [];
  const children = entries.filter(
    (entry) => entry.isDirectory() && !entry.name.startsWith('.') && !IGNORED.has(entry.name),
  );
  return (
    await inBatches(children, 12, (entry) => discoverCheckouts(join(root, entry.name), depth - 1))
  ).flat();
}

export async function localCatalog(root: string, run: EffortCommand): Promise<LocalRepo[]> {
  const checkouts = await discoverCheckouts(root, 3);
  const results = await inBatches(checkouts, 8, async (path) => {
    try {
      const slug = repoSlug(await run('git', ['config', '--get', 'remote.origin.url'], path));
      return slug ? { slug, path } : null;
    } catch {
      // Missing origins and local-only repositories cannot serve GitHub-backed controls.
      return null;
    }
  });
  return results.filter((result): result is LocalRepo => result !== null);
}

export function assembleRegistry(
  config: Config,
  remote: GithubRepo[],
  local: LocalRepo[],
): Registry {
  const manual = new Map<string, string>();
  for (const family of config.families) {
    for (const slug of family.repositories) manual.set(slug.toLowerCase(), family.id);
  }
  const familyBySlug = (slug: string) => {
    const [owner = '', name = ''] = slug.split('/');
    return (
      manual.get(slug.toLowerCase()) ??
      (config.owners.has(owner.toLowerCase())
        ? KNOWN_FAMILIES.find((family) => family.match.test(name))?.id
        : undefined)
    );
  };
  const repositories = new Map<string, RegisteredRepository>();
  const register = (item: Omit<RegisteredRepository, 'family'>) => {
    const family = familyBySlug(item.slug);
    if (!family) return;
    const key = item.slug.toLowerCase();
    repositories.set(key, { ...repositories.get(key), ...item, family });
  };
  for (const family of KNOWN_FAMILIES) {
    for (const name of family.names) register({ slug: `${OWNER}/${name}` });
  }
  for (const family of config.families) for (const slug of family.repositories) register({ slug });
  const rankedLocal = [...local].sort((a, b) => {
    const exact = (repo: LocalRepo) =>
      basename(repo.path).toLowerCase() === repo.slug.split('/')[1]?.toLowerCase();
    return (
      Number(exact(a)) - Number(exact(b)) ||
      b.path.length - a.path.length ||
      b.path.localeCompare(a.path)
    );
  });
  for (const item of rankedLocal) register(item);
  for (const item of remote) register(item);
  const rows = [...repositories.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  const names = new Map<string, string>(KNOWN_FAMILIES.map(({ id, name }) => [id, name]));
  for (const item of config.families)
    names.set(item.id, item.name || names.get(item.id) || item.id);
  return {
    repositories: rows,
    families: [...names].map(([id, name]) => ({
      id,
      name,
      repositories: rows.filter((row) => row.family === id).map((row) => row.slug),
    })),
  };
}
