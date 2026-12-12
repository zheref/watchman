import { chakra, Menu, Portal, VisuallyHidden } from '@chakra-ui/react';
import { useState, type ReactNode } from 'react';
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

const shortcutLayout = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: '1.5',
  maxWidth: '100%',
  minHeight: '11',
  minWidth: '11',
  px: '2',
  py: '1',
  bg: '#292929',
  color: '#b6e1ff',
  border: '1px solid',
  borderColor: '#777',
  fontSize: 'xs',
  lineHeight: 'shorter',
  textAlign: 'start',
  overflowWrap: 'anywhere',
  cursor: 'default',
} as const;

const shortcut = {
  ...shortcutLayout,
  _hover: { bg: 'tile.cobalt', color: 'white', borderColor: 'fg' },
  _focusVisible: { outline: '3px solid', outlineColor: 'focusRing', outlineOffset: '2px' },
  _disabled: { opacity: 0.6 },
} as const;

const menuPosition = {
  placement: 'bottom-start',
  strategy: 'fixed',
  fitViewport: true,
  hideWhenDetached: true,
  gutter: 5,
} as const;

type GithubShortcut = {
  kind: 'pull-request' | 'issue' | 'branch';
  label: string;
  repository: string;
  url: string;
};

function decodedRef(ref: string) {
  try {
    return decodeURIComponent(ref);
  } catch {
    return ref;
  }
}

function githubShortcut(url: URL): GithubShortcut | undefined {
  if (url.origin !== 'https://github.com' || url.username || url.password) return undefined;
  const match = /^\/([\w.-]+\/[\w.-]+)\/(pull|issues|tree)\/(.+)$/.exec(url.pathname);
  if (!match) return undefined;
  const [, repository, route, target] = match;
  if (!repository || !target) return undefined;
  if (route === 'tree') {
    return { kind: 'branch', label: decodedRef(target), repository, url: url.href };
  }
  if (!/^\d+$/.test(target)) return undefined;
  const kind = route === 'pull' ? 'pull-request' : 'issue';
  return {
    kind,
    label: `${kind === 'issue' ? 'Issue' : 'PR'} #${target}`,
    repository,
    url: url.href,
  };
}

function compactPathLabels(paths: string[]) {
  const totals = new Map<string, number>();
  const occurrences = new Map<string, number>();
  const labels = paths.map((path) => {
    const segments = path.split('/').filter((segment) => segment && segment !== '.');
    const label = segments.length > 3 ? `./…/${segments.slice(-3).join('/')}` : path;
    totals.set(label, (totals.get(label) ?? 0) + 1);
    return label;
  });
  return labels.map((label) => {
    if (totals.get(label) === 1) return label;
    const occurrence = (occurrences.get(label) ?? 0) + 1;
    occurrences.set(label, occurrence);
    return `${label} (${occurrence})`;
  });
}

const menuItem = {
  minHeight: '11',
  minWidth: '11',
  gap: '1.5',
  overflowWrap: 'anywhere',
  cursor: 'default',
  _highlighted: { bg: 'tile.cobalt', color: 'tile.fg' },
} as const;

function ShortcutMenu({
  kind,
  label,
  busy,
  children,
}: {
  kind: 'branch' | 'folder' | 'new';
  label: string;
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <Menu.Root positioning={menuPosition} lazyMount unmountOnExit>
      <Menu.Trigger
        css={shortcut}
        aria-disabled={busy || undefined}
        data-disabled={busy ? '' : undefined}
        onKeyDownCapture={(event) => {
          if (busy && ['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
            event.preventDefault();
          }
        }}
      >
        <ShortcutGlyph kind={kind} />
        <span>{label}</span>
        <span aria-hidden="true">▾</span>
      </Menu.Trigger>
      <Portal>
        <Menu.Positioner>
          <Menu.Content
            width="max-content"
            minWidth="min(10rem, var(--available-width, 100dvw))"
            maxWidth="var(--available-width, 100dvw)"
            border="1px solid"
            borderColor="fg"
            bg="bg.panel"
          >
            {children}
          </Menu.Content>
        </Menu.Positioner>
      </Portal>
    </Menu.Root>
  );
}

type PathShortcut = {
  path: string;
  description: string;
  title?: string;
  href?: string;
  onSelect?: () => void;
};

function PathShortcuts({
  kind,
  shortcuts,
  busy,
}: {
  kind: 'branch' | 'folder';
  shortcuts: PathShortcut[];
  busy?: boolean;
}) {
  const [item] = shortcuts;
  if (!item) return null;
  const labels = compactPathLabels(shortcuts.map(({ path }) => path));
  if (shortcuts.length === 1) {
    const title = item.title ?? item.description;
    const contents = (
      <>
        <ShortcutGlyph kind={kind} />
        <span>{labels[0]}</span>
      </>
    );
    if (item.href) {
      return (
        <chakra.a css={shortcut} href={item.href} aria-label={item.description} title={title}>
          {contents}
        </chakra.a>
      );
    }
    if (item.onSelect) {
      return (
        <chakra.button
          css={shortcut}
          type="button"
          disabled={busy}
          aria-label={item.description}
          title={title}
          onClick={item.onSelect}
        >
          {contents}
        </chakra.button>
      );
    }
    return (
      <chakra.span css={shortcutLayout} title={title}>
        <ShortcutGlyph kind={kind} />
        <span aria-hidden="true">{labels[0]}</span>
        <VisuallyHidden>{item.description}</VisuallyHidden>
      </chakra.span>
    );
  }
  const category = kind === 'branch' ? 'Branches' : 'Worktrees';
  return (
    <ShortcutMenu kind={kind} label={`${category} (${shortcuts.length})`} busy={busy}>
      {shortcuts.map((item, index) => {
        const contents = (
          <>
            <ShortcutGlyph kind={kind} />
            <span>{labels[index]}</span>
          </>
        );
        return (
          <Menu.Item
            key={item.description}
            asChild={Boolean(item.href)}
            value={String(index)}
            valueText={item.path}
            aria-label={item.description}
            title={item.title ?? item.description}
            css={menuItem}
            disabled={!item.href && (!item.onSelect || busy)}
            onSelect={item.onSelect}
          >
            {item.href ? <a href={item.href}>{contents}</a> : contents}
          </Menu.Item>
        );
      })}
    </ShortcutMenu>
  );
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
  const branches = new Map<string, PathShortcut>();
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
    if (item?.kind === 'branch') {
      const key = `${item.repository.toLowerCase()}:${item.label}`;
      if (!branches.has(key)) {
        branches.set(key, {
          path: item.label,
          description: `Branch ${item.label} in ${item.repository}`,
          title: `Open branch ${item.label} in ${item.repository}`,
          href: item.url,
        });
      }
    } else if (item) {
      const destination = url.pathname.replace(item.repository, item.repository.toLowerCase());
      if (!github.has(destination)) github.set(destination, item);
    } else if (local || url.origin === 'https://github.com') {
      other.set(url.href, link);
    }
  }

  if (local) {
    for (const member of members) {
      if (member.type !== 'branch' || !member.branch) continue;
      const key = `${member.repository.toLowerCase()}:${member.branch}`;
      if (!branches.has(key)) {
        branches.set(key, {
          path: member.branch,
          description: `Branch ${member.branch} in ${member.repository}`,
        });
      }
    }
  }

  async function launch(action: EffortLaunch, description: string) {
    if (busy || !window.confirm(`${description}?`)) return;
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

  const worktreeShortcuts =
    local && access.canOpenFolder
      ? members
          .flatMap<PathShortcut>(({ type, id, path, checkoutGeneration }) => {
            if (type !== 'worktree' || !path || !checkoutGeneration) return [];
            const description = `Open ${path} in Finder`;
            return [
              {
                path,
                description,
                onSelect: () =>
                  void launch({ effortId: id, action: 'folder', checkoutGeneration }, description),
              },
            ];
          })
          .sort((a, b) => a.path.localeCompare(b.path))
      : [];
  const coreGeneration = local ? access.coreCheckouts?.[primaryRepo] : undefined;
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
  const showNew = Boolean(coreGeneration && surfaces.length > 0);
  if (
    !github.size &&
    !branches.size &&
    !worktreeShortcuts.length &&
    !resumeShortcuts.length &&
    !other.size &&
    !showNew
  ) {
    return null;
  }
  const githubLinks = [...github.values()];
  const branchShortcuts = [...branches.values()].sort(
    (a, b) => a.path.localeCompare(b.path) || a.description.localeCompare(b.description),
  );
  return (
    <chakra.footer mt="auto" pt="3">
      {message && (
        <chakra.p role="status" mb="2">
          {message}
        </chakra.p>
      )}
      <chakra.div aria-label="Effort shortcuts" role="group" display="flex" gap="2" flexWrap="wrap">
        {(['pull-request', 'issue'] as const).flatMap((kind) =>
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
                <span>{link.label}</span>
              </chakra.a>
            )),
        )}
        <PathShortcuts kind="branch" shortcuts={branchShortcuts} />
        <PathShortcuts kind="folder" shortcuts={worktreeShortcuts} busy={busy} />
        {resumeShortcuts.map(({ launch: request, label, description }) => (
          <chakra.button
            css={shortcut}
            key={`${request.effortId}-${request.action}`}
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
        {[...other].map(([url, link]) => (
          <chakra.a css={shortcut} key={url} href={url}>
            <ShortcutGlyph kind="link" />
            <span>{link.label}</span>
          </chakra.a>
        ))}
        {showNew && coreGeneration && (
          <ShortcutMenu kind="new" label="New" busy={busy}>
            {surfaces.map((surface) => {
              const description = `New ${surfaceNames[surface]} in the ${effort.repository} core checkout`;
              return (
                <Menu.Item
                  key={surface}
                  value={surface}
                  aria-label={description}
                  title={description}
                  css={menuItem}
                  disabled={busy}
                  onSelect={() =>
                    void launch(
                      {
                        action: 'new',
                        effortId: effort.id,
                        surface,
                        checkoutGeneration: coreGeneration,
                      },
                      description,
                    )
                  }
                >
                  {surfaceNames[surface]}
                </Menu.Item>
              );
            })}
          </ShortcutMenu>
        )}
      </chakra.div>
    </chakra.footer>
  );
}
