# Almighty effort sources

Almighty combines GitHub and local effort records on the Watchman server. Authenticated LAN
clients receive tracked repository, issue, PR, branch, worktree and Hatsu summaries. Private
Codex and Claude Code session rows and local worktree paths appear on privileged connections.
The server filters text for common credential formats and local paths and limits note length.
Links come from verified repository references and Codex UUIDs.

## Project families

Almighty discovers repositories from the GitHub CLI's authenticated catalog and Git origins
under `~/Code`. Matching ignores case. The current default families are:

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
Private chat discovery is bounded to the latest 120 candidates across the last 30
days of Codex daily logs, its archive, and the Claude Code project directories for
discovered checkouts. Each candidate reads at most 256 KiB. Completed turns describe
chat activity. Delivery state comes from the issue, PR and Nen sources.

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

After an issue or PR change, Almighty reads the affected object directly and updates the
shared server cache. Worktree changes expire the local Git and ledger caches. Opening
a PR worktree requires a same-repository head and a matching local branch commit.
