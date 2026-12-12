# Almighty controls

Almighty uses the authenticated Watchman LaunchAgent. On the intranet, open `https://192.168.1.81:4778/efforts` to read tracked effort summaries. Open `http://127.0.0.1:4777/efforts` on the Watchman host to view session excerpts and use controls. Substitute your configured address and ports if they differ. Both dashboard listeners require the Watchman LAN credentials.

The gateway grants localhost privileges only when the authenticated socket connects from loopback to loopback using a direct loopback hostname and matching port. Proxies and forwarding headers do not grant privileges. The private API rejects requests outside the gateway. Writes use a confirmed same-origin JSON POST, and authenticated effort responses use `Cache-Control: private, no-store`.

## Available actions

| Target                                                                  | Confirmed action                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tracked issue or pull request                                           | Assign, unassign, add or remove one label, comment, close, reopen                                                                                                                                                                                             |
| Local branch or same-repository pull request with a matching local head | Create a linked checkout under the host's Codex worktree directory                                                                                                                                                                                            |
| Registered linked worktree                                              | Lock or unlock it                                                                                                                                                                                                                                             |
| Tracked pull request                                                    | Read the CON-32 verdict with Nen PR state, list current review threads, or run Izanami for 1–20 observations at 30-second intervals. A reached cap, unreadable outcome, repeated errors, or terminal pull request is reported separately from a met condition |
| Tracked repository effort                                               | Read its current backlog through Nen. Each resource is limited to 100 rows and Nen reports any truncation                                                                                                                                                     |
| Tracked issue or branch                                                 | Apply user-supplied replacements to selected tracked source files, or request bounded model-written replacements when configured                                                                                                                              |
| Active Almighty job                                                     | Request cancellation. Watchman holds the cancellation handle for jobs it launched in the current service process                                                                                                                                              |

GitHub writes use the host's signed-in `gh` and the repository and object resolved from the inventory. Git calls resolve the local checkout's origin before creating or updating linked worktrees. Branch worktree creation attaches an existing local branch. Pull request worktree creation checks that the confirmed GitHub head still matches the local branch immediately before creating the detached checkout. Coding jobs create a new local branch at the selected tracked commit. Review and publish any resulting code from the worktree in the normal workflow.

Coding jobs accept up to eight explicitly selected regular tracked UTF-8 source files. Watchman validates their paths and size, and applies the replacements as one working-tree patch. Normal review is required before any generated code is executed. The key-free option accepts complete local replacements pasted by the operator.

The available model option sends the confirmed instruction and selected source contents to the OpenAI Responses API. It requests structured replacements with tool access disabled. The model receives no shell, checkout, host credentials, GitHub credentials or MCP tools. Set `WATCHMAN_OPENAI_MODEL` in the owner-only LAN configuration file to make this option available on macOS. In Keychain Access, create a generic password named `dev.zheref.watchman.openai`, with your macOS short username as the account. Watchman reads it only for an explicitly confirmed model job. Approve Keychain access on the host if prompted. The UI shows the destination before the user confirms.

Almighty jobs are bounded to three concurrent jobs and 15 minutes per job. Recent Almighty job outcomes and Stop handles live in the service process. The independently observed GitHub, worktree and session inventory is reconstructed on refresh.

## Effort shortcuts on macOS

An authenticated localhost connection can open a registered checkout in Finder, start an
interactive session in the repository's primary Git checkout, or resume an observed session by ID.
New is available for any effort with a verified primary checkout, including an issue or pull request
with no linked worktree. Watchman verifies the selected checkout again when you confirm a shortcut.
Refresh if the checkout was recreated or changed branches. Watchman uses the harness's own
permission settings.

New in Codex Desktop opens the verified primary checkout and puts a Hatsu Ren prompt with the effort
reference in the composer for you to review and send. Other launchers open an empty composer. A
failed Codex desktop handoff falls back to an empty Codex CLI session when installed.

For Codex, a registered Codex or ChatGPT desktop app can open an observed conversation
directly. Claude Code uses its Desktop handoff when Claude Desktop and a supported native CLI
version (2.1.285 or later) are installed. This handoff requires a Claude subscription. CLI
launches use Terminal, including the fallback for unavailable desktop handoffs. Terminal resume
requires an exact recognized checkout. A Codex desktop link can still open the exact conversation
when its checkout cannot be identified. Install the
desired tools in `~/.local/bin` as `codex`, `claude`, `grok` or `agy`. The Mac needs a signed-in
GUI session. macOS may require permission for Watchman to control Terminal under System Settings →
Privacy & Security → Automation.

[Codex desktop deep links](https://learn.chatgpt.com/docs/reference/commands#deeplinks)
· [Claude Code Desktop handoff](https://code.claude.com/docs/en/desktop#coming-from-the-cli)
· [Grok Build CLI](https://docs.grok.com/build/overview)
· [Antigravity CLI session resume](https://antigravity.google/docs/cli/commands/resume/)

## Service configuration

Use the stable checkout and owner-only `lan.env` described in the [Watchman LAN guide](../README.md#running-on-your-lan). The LaunchAgent PATH includes the configured Node installation's bin directory, the user's `~/.local/bin`, standard Homebrew bins and system bins. Reinstall the LaunchAgent from the updated serving checkout to apply the PATH template. GitHub actions require a signed-in GitHub CLI with access to the recorded repositories, and Hatsu reads require Nen on that PATH. Izanami uses a release-checksum-verified Nen 0.30.0 from the default Nen cache only for repositories explicitly declaring the legacy `nen.workflow/v0.1` schema. If the compatible binary is unavailable, the legacy job reports blocked.

The optional `WATCHMAN_EFFORT_CODE_ROOT`, `WATCHMAN_EFFORT_GITHUB_OWNERS` and `WATCHMAN_EFFORT_OVERRIDES` settings can be passed through the same configuration file. Configure HTTPS on the private network for clients accessing effort summaries, including issue and pull request notes. The LAN HTTP root is a redirect in HTTPS mode. Reach local controls over a direct loopback connection.
