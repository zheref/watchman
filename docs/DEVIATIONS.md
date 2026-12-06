# Deviations from rendered files

Some files in this repository are rendered by `hatsu:tenkai` from Hatsu templates (their headers
say `RENDERED BY hatsu:tenkai`). `tenkai_adopt.sh diagnose` reports a hand-edit as drift and
`apply` overwrites it. This register lists every place Watchman deliberately differs from its
rendering, so that a re-render is a decision and not a surprise. Each file also carries a
`DEVIATION` note in its own header.

The lasting template fix belongs in Hatsu. Refs [zheref/hatsu#659](https://github.com/zheref/hatsu/issues/659).

| Date       | Files                                                                                                                                                                          | Deviation                                                                                                                                                                                                                                                                                                                                                | Reason                                                                                                                                                                              | Ruling                   | Ends                                                                                                                         |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-06 | `.github/workflows/pr-readiness.yml`, `.github/workflows/forbidden-commit-trailers.yml`, `scripts/consumer_trailer_ci.mts` (plus `.github/CODEOWNERS`, which has no rendering) | `on.pull_request_target` becomes `on.pull_request` in both workflows (same activity types). The trailers workflow gains the same same-repository and not-draft job guard as readiness, and its two actions are pinned to the full SHAs `ci.yml` uses. The trailers script also accepts a workflow-ref suffix that is exactly `refs/pull/<digits>/merge`. | GitHub Dec 2 2026 default blocks `pull_request_target` on public repos; both workflows ended in `startup_failure` (runs 47564841487 and 47564840326) and blocked PR #22 from READY. | Isaac Netero, 2026-12-06 | Reverts on the next Hatsu re-render (`hatsu:tenkai`), unless Hatsu has moved its template off `pull_request_target` by then. |

## What the 2026-12-06 deviation does and does not change

- `pr-readiness.yml` keeps its `pull_request_review` trigger, its same-repository and not-draft guard,
  its data-only PR-head checkout (nothing from the head is executed) and its pin on every action.
- Both workflows run only for pull requests from this repository. Fork pull requests are skipped,
  as before, so no fork can reach a token.
- Neither workflow uses a secret. Their token grants stay `checks: write`, `contents: read` and, for
  readiness, `pull-requests: read` and `actions: read`.
- A pull request can now edit the workflow that runs on it (a `pull_request` run uses the merge
  ref's copy). `.github/CODEOWNERS` puts `.github/workflows/**` under `@zheref`; it takes effect as
  a required review only if branch protection asks for code-owner review, which this change does not
  alter.

## One-time named exception (this PR only)

The trailers check is red only on the pull request that lands this deviation. The job checks out
`main`'s copy of `scripts/consumer_trailer_ci.mts` into `.base` and runs that, and `main`'s copy
rejects a `GITHUB_WORKFLOW_REF` whose suffix is `refs/pull/N/merge` (the ref a `pull_request` run
reports). The script change in this pull request therefore cannot take effect until it is on
`main`. Failing log line: `Error: invalid GITHUB_WORKFLOW_REF`
(https://github.com/zheref/watchman/actions/runs/47666180608/job/146134556045#step:4:14).

After this pull request merges, rebase [PR #22](https://github.com/zheref/watchman/pull/22) onto
`main`. The trailers check must then be green on #22 before #22 is marked READY.
