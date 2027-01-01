# Almighty effort sources

Almighty combines GitHub and local effort records on the Watchman server. Authenticated LAN
clients receive tracked repository, issue, PR, branch, worktree and Hatsu summaries. Private
Codex, Claude Code, Grok Build and Antigravity CLI session rows and local worktree paths appear
on authenticated loopback connections.
Session rows carry structured metadata only (harness, model, effort level, status, branch and
timestamps); transcript prose and user-authored session titles or notes never leave the server.
LAN clients also receive no local commit subjects or Nen ledger prose: Hatsu rows carry a
structured phase or run summary instead. LAN clients receive no free-form titles or ref names
either: GitHub issues and PRs are labelled `owner/repo #123`, branches `branch 1`, worktrees
`worktree 1` and Hatsu rows `Hatsu effort 1` or `Hatsu run 1`. One label per ref is used
throughout a response, so branch, worktree and PR rows still fold together; branch links,
which name the ref, are omitted. An issue number in a branch name is resolved before the
label replaces it, so the branch still groups with that issue. A Nen ledger's issue reference
reaches LAN clients only when it names an issue in the row's own repository. Model values are
kept only when they are exact known model names, and phase values only when they are known
names. The full titles and refs appear on authenticated loopback. The server filters the
remaining loopback-only text
for common credential formats, command-line secrets, signed-URL parameters and local paths, and
limits note length. Links come from verified GitHub repository references only.

## Project families

Almighty discovers repositories from the GitHub CLI's authenticated catalog and Git origins
under `~/Code`. When the server's environment sets `GH_TOKEN` (or `GITHUB_TOKEN`), the GitHub CLI
authenticates only with that token, against an empty private configuration directory, so a
dashboard read never refreshes or rewrites the stored `gh` login. Without a token it reads the
current stored access token with `gh auth token --no-refresh` from a private staging copy, then
runs each collector `gh` invocation against its own private configuration directory that holds
only that access token. GitHub CLI 2.103.0 or later is required for that stored-login path; an
older CLI is refused with a sanitized diagnostic that appears in GitHub source health, and is
never handed the stored login, which could refresh it. Matching
ignores case. The current default families are:

| Family     | Repositories and discovery                                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Filo       | `filo` and `filo-*`                                                                                                             |
| GymKai     | `GymKai` and `gymkai-*`                                                                                                         |
| Bankai     | All `bankai*` and `hatsu*` repositories plus `nen` and `akatsuki-ai`, including the core, handbooks, library, scaffold and site |
| Kro        | All `kro*` repositories, including Apple, Android, Windows, PWA, official, spec and assets                                      |
| Almighty   | `watchman`, `almighty`, and their hyphenated variants                                                                           |
| Anteiku    | `AnteikuNET`, `AnteikuTV` and future `anteiku*` repositories                                                                    |
| SymbIOT    | `SymbIOT` and future `symbiot*` repositories                                                                                    |
| Instartius | `instarti.us` and future `instarti*` repositories                                                                               |
| ValleIA    | `ValleIA` and future `valleia*` repositories                                                                                    |

The catalog includes repositories without local checkouts and preserves tracked entries if GitHub
discovery is unavailable. Local checkout discovery stops at Git roots and traverses up to three
directories below the code root. With multiple clones, the checkout whose directory matches the
GitHub repository name is preferred, then the shorter path. Each checkout's registered Git
worktrees are enumerated independently.

The server accepts the following optional environment variables:

- `WATCHMAN_EFFORT_CODE_ROOT` sets the checkout discovery root. The default is `~/Code`.
- `WATCHMAN_EFFORT_GITHUB_OWNERS` sets a comma-separated owner list for automatic
  matching. The default is `zheref`.
- `WATCHMAN_EFFORT_OVERRIDES` accepts a JSON object for family assignments and stale
  thresholds. Add a repository slug to a family to include it without an automatic
  name match or move it between families. Explicit repository assignments may extend
  the owner list.

For example:

```json
{
  "families": {
    "anteiku": { "repositories": ["example/streaming-services"] },
    "custom": {
      "name": "Custom products",
      "repositories": ["example/another-app"]
    }
  },
  "staleHours": {
    "default": 72,
    "issue": 96,
    "kro": 120,
    "anteiku": { "pull-request": 48 }
  }
}
```

Threshold precedence is family-and-type, family, type, global, then 72 hours. Valid
thresholds are finite positive numbers. Open records are flagged stale when their
last observed activity reaches the threshold. The activity flag is independent of
the record's status.

## How the board groups efforts

Each PR leads one card. GitHub closing references and explicit Nen assignments link issues,
including across repositories. Each PR shows its linked issue URLs even when an issue falls
outside the loaded history. Without a matching PR, an issue or branch can lead the card.
The board groups records before applying filters and keeps each source record available for
its own links.

Git links use the PR's head repository and case-sensitive branch name. A closed PR needs a
matching branch or worktree tip to absorb Git rows. A detached checkout in a Watchman-managed location
links to a PR when its registered managed location and exact tip identify one same-repository
PR. When a ref has several possible PRs, an exact tip match can identify one. For branches without an explicit issue assignment, a
leading issue number or an `issue-` marker can link an unambiguous number in the same
repository. Reused or ambiguous refs and unresolved issues stay visible when a reliable link
is unavailable. Private chats group by their verified worktree or a unique verified non-default
branch. Default-branch chats and chats with uncertain checkout context stay separate.

An open blocked record makes its card blocked. Any open stale member marks the card stale.
The card shows the newest activity and the newest timestamped note from its members.

## Status and history

| Status    | Evidence                                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pending   | Unassigned open issue or a recorded batch without claims                                                                                          |
| Ongoing   | Assigned or active issue, draft PR, a branch without a recorded terminal outcome, a running Nen phase or an in-progress chat turn                 |
| Blocked   | GitHub blocked or on-hold label, unsuccessful Nen phase, or parked claim                                                                          |
| In review | Open ready PR, issue linked to that PR, issue with a review label, or a Nen review phase                                                          |
| Finished  | Open non-draft PR with affirmative completion or a clean GitHub merge state, finished Nen phase without a delivery record, or completed chat turn |
| Delivered | Merged PR or completed issue                                                                                                                      |
| Cancelled | Closed unmerged PR, not-planned or duplicate issue, explicit cancellation label on an eligible record, or aborted Codex turn                      |

Related GitHub PRs also inform the status of their same-repository branches and worktrees.
Branch activity comes from its latest commit and associated PR. GitHub and Nen notes
use the latest available timestamped comment, review, phase note or manifest state.

All open GitHub issues, PRs and branches are paginated. Default history includes records
closed within the last 30 days. The older-history switch pages through the remaining
closed GitHub records. Local Nen phases and run manifests use the same date filter.
The private session inventory returns up to 120 recent sessions. Codex discovery checks the last
30 days of daily logs and the archive. Claude Code discovery checks project logs for tracked
checkouts. Grok Build discovery uses session IDs and timestamps from tracked workspaces' prompt
history. Antigravity CLI discovery uses the latest conversation per tracked workspace and that
conversation database's file timestamps. Grok and Antigravity rows display harness labels and
timing metadata. Antigravity databases are never read. Session file reads are bounded to
256 KiB. A completed turn describes chat activity. Delivery state comes from GitHub and Nen.

The first read starts the live scan and returns available sources while the rest load. The in-process cache combines concurrent reads
for each source. GitHub discovery is cached for 15 minutes, local discovery for
10 minutes, open GitHub items and Git worktrees for one minute, Nen for two minutes,
and remote branches and recent closed history for five minutes, and full closed history
for ten minutes. A manual refresh can renew local sources after ten seconds and GitHub sources after one minute. A failed
source is shown as degraded when its refresh cannot fully complete. GitHub history retries
transient failures in smaller requests and keeps prior rows for any repository collection
that still fails.

Open GitHub refresh scans the newest updates every minute, including closures and reopens.
A two-minute overlap covers changes recorded near a refresh boundary. Almighty rebuilds the
full open set every 15 minutes.

The initial LAN response returns within about 1.5 seconds while a cold scan continues.
The browser retries every two seconds until collection finishes, then returns to its
one-minute cadence. A live incremental scan of 33 repositories used nine GitHub GraphQL
points and took roughly eight seconds with no recent changes.
