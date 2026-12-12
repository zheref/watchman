import { chakra } from '@chakra-ui/react';
import { useState } from 'react';
import type { EffortLaunch, EffortResponse, LaunchSurface } from '@/lib/controls';
import type { Effort } from '@/lib/efforts';
import { ShortcutGlyph } from './EffortGlyph';

type Access = EffortResponse['access'];
type LocalShortcut = { launch: EffortLaunch; label: string; description: string };

const surfaceNames: Record<LaunchSurface, string> = {
  codex: 'Codex',
  claude: 'Claude',
  grok: 'Grok',
  antigravity: 'Antigravity',
};
const supportedSurfaces = Object.keys(surfaceNames) as LaunchSurface[];

const shortcut = {
  display: 'inline-flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '0.5',
  minWidth: '52px',
  width: 'max-content',
  aspectRatio: '1',
  alignSelf: 'start',
  flexShrink: 0,
  px: '1',
  bg: '#292929',
  color: '#b6e1ff',
  border: '1px solid',
  borderColor: '#777',
  fontSize: '10px',
  lineHeight: 'shorter',
  textAlign: 'center',
  whiteSpace: 'pre-line',
  cursor: 'pointer',
  _hover: { bg: 'tile.cobalt', color: 'white', borderColor: 'fg' },
  _focusVisible: { outline: '3px solid', outlineColor: 'focusRing', outlineOffset: '2px' },
  _disabled: { cursor: 'wait', opacity: 0.6 },
} as const;

type GithubShortcut = {
  kind: 'pull-request' | 'issue' | 'branch';
  label: string;
  repository: string;
  url: string;
};

function githubShortcut(url: URL): GithubShortcut | undefined {
  if (url.origin !== 'https://github.com' || url.username || url.password) return undefined;
  const match = /^\/([\w.-]+\/[\w.-]+)\/(pull|issues|tree)\/(.+)$/.exec(url.pathname);
  if (!match) return undefined;
  const [, repository, route, target] = match;
  if (!repository || !target) return undefined;
  if (route === 'tree') return { kind: 'branch', label: 'Branch', repository, url: url.href };
  if (!/^\d+$/.test(target)) return undefined;
  const kind = route === 'pull' ? 'pull-request' : 'issue';
  return {
    kind,
    label: `${kind === 'issue' ? 'Issue' : 'PR'} #${target}`,
    repository,
    url: url.href,
  };
}

export function EffortQuickLinks({
  effort,
  members,
  access,
}: {
  effort: Effort;
  members: Effort[];
  access: Access;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const local = access.canViewPrivate && access.canWrite;
  const surfaces = local ? (access.launchSurfaces ?? []) : [];
  const resumable = new Set(local ? access.resumeSessionIds : undefined);
  const primaryRepo = effort.repository.toLowerCase();
  const github = new Map<string, GithubShortcut>();
  const other = new Map<string, Effort['links'][number]>();

  for (const link of [...effort.links, ...members.flatMap((member) => member.links)]) {
    let url: URL;
    try {
      url = new URL(link.url);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || url.username || url.password) continue;
    const item = githubShortcut(url);
    if (item) {
      const destination = url.pathname.replace(item.repository, item.repository.toLowerCase());
      if (!github.has(destination)) github.set(destination, item);
    } else if (local || url.origin === 'https://github.com') {
      other.set(url.href, link);
    }
  }

  async function launch(action: EffortLaunch, description: string) {
    if (!window.confirm(`${description}?`)) return;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/efforts/launch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...action, confirmed: true }),
      });
      const result = (await response.json()) as { ok?: boolean; error?: string };
      setMessage(
        response.ok && result.ok
          ? 'Opened on this Mac.'
          : (result.error ?? 'Could not open on this Mac.'),
      );
    } catch {
      setMessage('Could not reach the local launcher.');
    } finally {
      setBusy(false);
    }
  }

  const checkouts = local
    ? members
        .flatMap(({ type, id, path, checkoutGeneration }) =>
          type === 'worktree' && path && checkoutGeneration
            ? [{ id, path, checkoutGeneration }]
            : [],
        )
        .sort((a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id))
    : [];
  const checkoutShortcuts = checkouts.flatMap<LocalShortcut>(
    ({ id: effortId, path, checkoutGeneration }, index) => {
      const ordinal = checkouts.length > 1 ? ` ${index + 1}` : '';
      return [
        ...(access.canOpenFolder
          ? [
              {
                launch: { effortId, action: 'folder' as const, checkoutGeneration },
                label: `Finder${ordinal}`,
                description: `Open ${path} in Finder`,
              },
            ]
          : []),
        ...surfaces.map((surface) => ({
          launch: { effortId, action: 'new' as const, surface, checkoutGeneration },
          label: `New${ordinal}\n${surfaceNames[surface]}`,
          description: `New ${surfaceNames[surface]} in ${path}`,
        })),
      ];
    },
  );
  const resumes = members.flatMap((member) => {
    if (member.type !== 'session' || !resumable.has(member.id)) return [];
    const surface = supportedSurfaces.find((candidate) =>
      member.id.startsWith(`session:${candidate}:`),
    );
    return surface ? [{ member, surface }] : [];
  });
  const resumeTotals = new Map<LaunchSurface, number>();
  const resumeOrdinals = new Map<LaunchSurface, number>();
  for (const { surface } of resumes) {
    resumeTotals.set(surface, (resumeTotals.get(surface) ?? 0) + 1);
  }
  const resumeShortcuts = resumes.map<LocalShortcut>(({ member, surface }) => {
    const ordinal = (resumeOrdinals.get(surface) ?? 0) + 1;
    resumeOrdinals.set(surface, ordinal);
    const repeated = (resumeTotals.get(surface) ?? 0) > 1;
    return {
      launch: { effortId: member.id, action: 'resume', surface },
      label: `${surfaceNames[surface]}${repeated ? ` ${ordinal}` : ''}`,
      description: `Resume ${surfaceNames[surface]} session ${member.title}${repeated ? ` (${ordinal})` : ''}`,
    };
  });
  const localShortcuts = [...checkoutShortcuts, ...resumeShortcuts];

  if (!github.size && !localShortcuts.length && !other.size) return null;

  const githubLinks = [...github.values()];
  return (
    <>
      <chakra.div
        aria-label="Effort shortcuts"
        role="group"
        display="flex"
        gap="2"
        flexWrap="wrap"
        mt="3"
      >
        {(['pull-request', 'issue', 'branch'] as const).flatMap((kind) =>
          githubLinks
            .filter((link) => link.kind === kind)
            .map((link) => (
              <chakra.a
                css={shortcut}
                key={link.url}
                href={link.url}
                aria-label={
                  link.repository.toLowerCase() === primaryRepo
                    ? link.label
                    : `${link.label} in ${link.repository}`
                }
                title={`Open ${link.label} in ${link.repository}`}
              >
                <ShortcutGlyph kind={kind} />
                {link.label.replace(' #', '\n#')}
              </chakra.a>
            )),
        )}
        {localShortcuts.map(({ launch: request, label, description }) => (
          <chakra.button
            css={shortcut}
            key={`${request.effortId}-${request.action}-${'surface' in request ? request.surface : ''}`}
            type="button"
            disabled={busy}
            aria-label={description}
            title={description}
            onClick={() => void launch(request, description)}
          >
            <ShortcutGlyph kind={request.action} />
            <span>{label}</span>
          </chakra.button>
        ))}
      </chakra.div>
      {other.size > 0 && (
        <chakra.div display="flex" gap="4" flexWrap="wrap" mt="2">
          {[...other].map(([url, link]) => (
            <chakra.a key={url} href={url} color="#8fcaff">
              {link.label} ↗
            </chakra.a>
          ))}
        </chakra.div>
      )}
      {message && (
        <chakra.p role="status" mt="2">
          {message}
        </chakra.p>
      )}
    </>
  );
}
