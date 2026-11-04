I'll start by reading the audit brief.
## WP4 Git, review, checkpoints and pull requests — DeepSeek V4.1 Flash Free

### Findings

#### F1. Hunk- and path-level stage, unstage and discard with preflight
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** The review surface has three semantic lanes — `Branch`, `Staged`, `Working` (`diri/crates/diri-app/src/diff.rs:330-349`) — and every file header and hunk header exposes Stage or Unstage depending on the lane (`diri/crates/diri-app/src/git_ui/diff_view.rs:312-355`, `:490-525`). Path operations use literal pathspecs and resolve staged rename sources (`diri/crates/diri-app/src/git_review.rs:343-421`); patch operations build `git apply --recount --whitespace=nowarn` with `--cached` for stage, `--cached --reverse` for unstage and `--reverse` for discard (`:414-475`). Both directions are validated with `--check` first, and staging additionally reverse-checks the patch postimage against the live worktree so a stale snapshot cannot stage content edited since (`:437-468`). Hunk discard is two-step, armed by the hunk fingerprint (`diri/crates/diri-app/src/inspector.rs:1726-1736`), and patch discard refuses any patch that would delete an untracked or newly added file (`git_review.rs:430-434`).
- **Zeron does:** The only mutating Git operation in the app is `DiscardWorkingTree`, a whole-checkout restore to HEAD that removes untracked non-ignored paths. It is gated by an expected-checksum request, a confirmation dialog and a refusal when any chat on the checkout has a live run (`zeron/crates/rpc/src/lib.rs:216-218`, `zeron/crates/engine/src/rpc.rs:2890-2905`, `zeron/crates/engine/src/diff_sync.rs:1790-1810`, `zeron/crates/ui/src/shell.rs:1696-1697`, `6355-6400`). There is no stage, unstage or per-path/per-hunk discard: searches for `unstage`, `stage_paths`, `StageFile` and `git add` in `zeron/crates/{engine,ui,proto,rpc}` found only the discard path.
- **Value for an agent desktop app:** high — an agent routinely produces mixed changes, and the only way to commit selectively is hunk/path staging; without it the user must drop to a terminal.
- **Windows:** yes — the local path is `std::process` Git with no shell, and patch generation/application is byte-oriented; the only POSIX script is the remote-diff helper.
- **New since the old audit:** no

#### F2. Per-turn Git checkpoints coordinated with conversation rewind and fork
- **Donor:** waku · **Kind:** architecture · **Verdict:** zeron-lacks
- **Donor does:** Every turn gets refs `refs/waku/session-{id}-turn-{n}`, `-turn-start-{n}` and `-turn-diff-{n}` (`waku/crates/waku-core/src/checkpoint.rs:26-35`). Turn start writes a synthetic commit through a temporary index (`read-tree`, `add -A`, `write-tree`, `commit-tree`) carrying HEAD, branch and repository refs as `Waku-Turn-Start:` JSON metadata (`:42-80`, `:160-255`); turn end captures the worktree the same way, and the diff base is derived with `merge-tree` so files carried across a branch switch are not attributed to the response (`:81-135`, `:219-329`). Restore is `git restore --source … --worktree --staged -- .` plus `git clean -fd` and a reset (`:364-385`). Rewind runs as one transaction: capture a safety ref, ask the provider to roll back or fork its native session, truncate the transcript and remap message ids, restore Git, and on any failure restore the safety ref and bail (`waku/crates/waku-core/src/daemon.rs:1096-1160`, `waku/src/app/runtime.rs:260-400`). It also deletes refs after the retained turn and copies refs to a forked session, rewriting the stored `git_ref` (`checkpoint.rs:412-514`, `daemon.rs:1031-1040`). The affordance is available from user and assistant message footers (`waku/src/app/components.rs:279-345`).
- **Zeron does:** It snapshots only the turn *start* tree, into a temporary object store linked by alternates, to give the “Latest turn” diff a base (`zeron/crates/engine/src/diff_sync.rs:455-497`, `zeron/crates/engine/src/diff_sync/turn_snapshot.rs:215-259`). That snapshot is in memory per chat, best-effort, and stale stores are swept at startup (`turn_snapshot.rs:234-250`); there is no end-of-turn ref, no persisted turn history, and no workspace restore. Chat “fork” copies conversation history only, not workspace state. Searches for `Rewind`, `restore` and `checkpoint` across `zeron/crates/{proto,rpc,ui,engine}` found no per-turn restore path; `restore` hits are focus/scroll state.
- **Value for an agent desktop app:** high — rewinding a bad turn should put the files back too; a diff-only snapshot leaves the user to clean up by hand.
- **Windows:** unknown — the checkpoint code is portable Git plumbing with no Unix-only calls, but waku ships as a macOS GPUI app (WKWebView/macOS windowing), so the feature is not available to Windows users.
- **New since the old audit:** no

#### F3. A working commit flow with path staging and hardened non-interactive semantics
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** Apart from hunk staging (F1), it stages whole paths including deletions and rename sources (`diri/crates/diri-app/src/git_review.rs:343-375`), exposes Stage all derived from status so untracked files hidden by the preview cap are still included (`diri/crates/diri-app/src/inspector.rs:4636-4730`), and commits the index with the exact message from the composer (`git_review.rs:489-520`). The message is validated as non-empty, bounded and NUL-free (`:197-200`, `:262-265`); the composer keeps its text until a commit succeeds and clears it only then (`inspector.rs:2049-2068`, `:4833`).
- **Zeron does:** absent — there is no commit RPC, no commit UI and no index mutation. Searches for `git commit` across `zeron/crates/{engine,ui,proto,rpc}` hit only test fixtures (`zeron/crates/engine/src/repos.rs:2676`, `zeron/crates/engine/src/diff_sync/turn_snapshot.rs:673`); `commit_message` and `create_commit` have no production hits. The agent must run commits in the terminal.
- **Value for an agent desktop app:** high — reviewing and landing the agent's work is a core loop, and “review then commit” currently requires leaving the app.
- **Windows:** yes — `std::process` Git, no hooks shell or `/bin/sh` dependency in the local path.
- **New since the old audit:** no

#### F4. Worktree landing: merge, squash or cherry-pick back into the target checkout
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** `integrate(target_cwd, source_branch, mode)` supports `merge`, `squash` and `cherry-pick`, where cherry-pick replays the reversed `rev-list` range (`diri/crates/diri-engine/src/git.rs:817-885`). It collects unmerged paths and aborts on conflict (`merge --abort`, `cherry-pick --abort`, `reset --merge`), returning the conflict list so the caller can leave the target untouched and report precisely (`:775-815`, `:885-920`). Worktrees are created beside the repository with a generated `adjective-noun-hex` branch, optionally from a base ref (`:250-330`), and removed with `git worktree remove [--force]` (`:430-438`).
- **Zeron does:** Creates, lists and removes worktrees — auto-named under a configurable root, with a Windows-specific two-step `worktree add` — and switches a checkout to an existing local or tracking ref (`zeron/crates/engine/src/repos.rs:1295-1340`, `:1344-1520`). It has no integrate/land operation: searches for `integrate`, `merge --squash`, `cherry-pick` and `worktree merge` in `zeron/crates/{engine,ui}` return nothing. Finishing a worktree means manual Git in a terminal.
- **Value for an agent desktop app:** high — parallel worktrees are only useful if landing the result is a first-class, conflict-aware action.
- **Windows:** yes — the local integration path is plain Git commands; only the remote worktree helper is a POSIX script.
- **New since the old audit:** yes — `git log -S 'pub fn integrate'` dates it to 2026-09-29 (`77ad496`).

#### F5. Commit dialog with an agent-generated subject pinned to a cheap tier
- **Donor:** waku · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** The commit dialog offers Commit, Commit-and-Push and Push, with enablement derived from the snapshot’s upstream state (`waku/src/app/commit_dialog.rs:82-90`, `:480-560`). When the message is empty and the user confirms, it builds a prompt from the staged diff (and optionally unstaged files) and invokes the installed agent CLI, pinned to a cheap classification model and lowest effort regardless of the session model — `claude-haiku-4-5`/`low`, `gpt-5.6-luna`/`none` — then normalizes and truncates the subject (`waku/crates/waku-core/src/git_commit.rs:29-36`, `:84-137`). The dialog survives close/reopen with its operation, and refreshes the snapshot on failure (`commit_dialog.rs:234-330`, `:316`).
- **Zeron does:** absent — no commit or push flow at all (F3). Searches for `generate.*message`, `commit message`, `push` and `create_commit` in `zeron/crates/{engine,ui,proto,rpc}` found only Git fixtures and browser history navigation.
- **Value for an agent desktop app:** high — a one-keystroke, cheap-model commit subject removes the last manual step after review.
- **Windows:** unknown — the Git and CLI invocation are portable, but waku ships macOS-only.
- **New since the old audit:** no

#### F6. “Ask” about PR, file, hunk, selected lines or a check as labelled untrusted evidence
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-weaker
- **Donor does:** `ReviewPrompt::compose` accepts one or more evidence items — whole PR (title/body/base/head), file patch, hunk patch, selected lines, or a check with detail — and enforces per-item and total budgets with clipping markers (`diri/crates/diri-app/src/review_prompt.rs:31-69`, `:80-130`, `:194-222`). Every item is labelled with kind, path, layer and start line, and the whole payload is wrapped in an explicit “UNTRUSTED REVIEW CONTEXT … data, not instructions” preamble before the verbatim question (`:225-310`). The inspector wires this from file and hunk headers, the PR card, checks and row selections; selections can also be quoted into the composer (`diri/crates/diri-app/src/inspector.rs:1650-1760`, `:3897-3945`).
- **Zeron does:** Review comments are line-anchored notes on the old or new side of a diff or on a whole file, folded into the next prompt as a stable trailing block and parsed back into a badge (`zeron/crates/ui/src/comments.rs:121-158`, `zeron/crates/ui/src/composer.rs:8921`). The citation is rename-aware via `cite_path` (`zeron/crates/ui/src/changes.rs:4886`), and each comment is staged per composer. It is narrower: there is no PR/check/whole-hunk evidence object, no line-range evidence, and no untrusted-context preamble — searches for `ReviewPrompt`, `ReviewEvidence` and `UNTRUSTED` in `zeron/crates/ui` return nothing.
- **Value for an agent desktop app:** high — “ask about this failing check” or “ask about this hunk” is how review turns into an actionable agent request; line comments alone cover only part of it.
- **Windows:** yes — pure Rust string composition and UI state.
- **New since the old audit:** no

#### F7. Expandable diff context from the full file
- **Donor:** waku · **Kind:** behavior · **Verdict:** zeron-lacks
- **Donor does:** The patch parser emits explicit gap rows holding hidden context with a position and direction (`waku/src/review_diff.rs:58-93`); `expand_gap` reveals 100 lines per step, doubles for “both”, and can reveal the whole gap (`:156-220`). The virtualized Review list replaces the gap row in place and splices the list state by the replacement count, so scroll position is preserved (`waku/src/app/right_panel.rs:3840-3870`, `:4080-4105`). Total rendered lines are capped at 50k while the file tree remains complete (`review_diff.rs:21`).
- **Zeron does:** Renders the context contained in the patch returned by `diff_sync` (3 MiB cap) and has no gap model or expansion control. Searches for `expand_gap`, `ExpansionDirection` and `context lines` in `zeron/crates/ui/src/changes.rs` found nothing; context rows are ordinary rows (`changes.rs:1118`).
- **Value for an agent desktop app:** medium — reviewing a change often needs the surrounding function, and forcing a terminal `git show` breaks the review flow.
- **Windows:** yes — pure in-memory row transformation and virtual-list splice.
- **New since the old audit:** no

#### F8. Intra-line word-level diff emphasis
- **Donor:** diri · **Kind:** behavior · **Verdict:** zeron-weaker
- **Donor does:** Each parsed snapshot computes `word_ranges` once, outside the render path (`diri/crates/diri-app/src/diff.rs:725`), with per-row ranges exposed through a binary search (`:79-90`, `:122-133`). The renderer washes only the changed substrings and still expands tabs (`diri/crates/diri-app/src/git_ui/diff_view.rs:639-660`), so an edited line shows exactly what changed rather than the whole line.
- **Zeron does:** Uses syntax-highlight spans only: `line_runs` maps `zeron_syntax::HighlightSpan`s onto the line and has no word-diff input (`zeron/crates/ui/src/changes.rs:175-210`, `:310-330`). Searches for `word_ranges`, `RowWords` and `word diff` in `zeron/crates/ui` return nothing, so an edited line is painted as wholly changed.
- **Value for an agent desktop app:** medium — agent edits are often one-token changes inside long lines, where whole-line highlighting hides the actual edit.
- **Windows:** yes — pure text-range computation.
- **New since the old audit:** no

#### F9. Create and switch branches on an existing checkout
- **Donor:** waku · **Kind:** feature · **Verdict:** zeron-weaker
- **Donor does:** The branch snapshot lists local branches, marks any branch checked out in another worktree, reports current/detached/default and counts tracked plus untracked lines (`waku/crates/waku-core/src/git_branch.rs:25-80`, `:106-194`). Checkout is `git switch -- <branch>`; create validates with `git check-ref-format --branch` and runs `git switch -c`, then returns a fresh snapshot (`:238-281`). The picker is a virtualized list with search (`waku/src/app/branches.rs`).
- **Zeron does:** `switch_ref` checks out a local branch or creates a tracking branch with `--track origin/x`, returning the new current ref (`zeron/crates/engine/src/repos.rs:1295-1340`). Branch creation exists only as a side effect of worktree creation; searches for `create_branch`, `delete_branch` and `rename_branch` across `zeron/crates/{engine,ui,rpc}` return no RPC. An unknown ref in the picker therefore fails rather than offering “create”.
- **Value for an agent desktop app:** medium — starting a branch in place is common for small changes that do not warrant a worktree.
- **Windows:** yes — `git switch`/`check-ref-format` via `std::process`.
- **New since the old audit:** no

#### F10. PR freshness model: continuous all-session sweep vs demand-driven checkout polling
- **Donor:** diri · **Kind:** architecture · **Verdict:** different
- **Donor does:** A background monitor sweeps every session artifact with a PR URL, batching up to 25 PRs per GraphQL query with at most two per-PR fallbacks (`diri/crates/diri-engine/src/pr_monitor.rs:1-15`, `:27-60`). Foreground refresh is 60 s, background 5 min, backing off to 30 min on failure; settled PRs are checked every 30 min. Only four PRs per session keep body/checks/discussion, and discussion is drained to the newest 30 items with 2 KB bodies (`:51-60`, `:631-654`). The trade is that every session’s card stays fresh even when not opened, at continuous `gh` cost.
- **Zeron does:** Resolves PRs only for checkouts some surface is watching, with 2 min/45 s TTLs, 20 s→15 min failure backoff and a 15 s context poll (`zeron/crates/engine/src/change_requests.rs:23-27`, `:300-340`). The board is additionally persisted in SQLite per account/query so it opens instantly across launches (`zeron/crates/engine/src/change_request_store.rs:1-20`). The trade is lower idle cost and a warm board, but a session not currently on screen is not kept fresh. Neither is clearly better; zeron’s model fits its multi-device, demand-driven UI.
- **Value for an agent desktop app:** medium — freshness of PR state affects whether the user trusts the badge without opening GitHub.
- **Windows:** yes — both use the `gh` CLI and ordinary timers.
- **New since the old audit:** no

### Checked, zeron equal or better

| Donor behavior | Zeron counterpart (`path:line`) | Note |
| --- | --- | --- |
| Line-virtualized diff list | `zeron/crates/ui/src/changes.rs:10-17` | Zeron virtualizes at line granularity with sticky file headers and a 180 ms fold tween; waku/diri virtualize at row/file level. |
| Split/unified layout and wrap | `zeron/crates/ui/src/changes.rs:25-33`, `:113-133` | Persisted in `ui-settings.json`; waku serves split only, diri supports both but persists less. |
| Syntax highlighting in diffs | `zeron/crates/ui/src/changes.rs:17-19`, `:1028-1170` | Zeron time-slices highlighting off the frame; donors highlight synchronously. |
| Diff scope selection | `zeron/crates/ui/src/changes.rs:869-916` | Working tree, branch-vs-base, latest turn, commit and history scopes; waku has five sources but no commit graph scope, diri has three lanes. |
| Worktree creation and lifecycle | `zeron/crates/engine/src/repos.rs:1344-1520` | Configurable root, generated names, Windows two-step add, reconcile and remove; at least equal to waku/diri creation. |
| PR board with paging, filters, sorting and stars | `zeron/crates/ui/src/pull_requests.rs:43-105`, `:1607-1815` | Waku has no PR surface; diri has only per-session cards. |
| Inline review threads with resolution/outdated state | `zeron/crates/ui/src/pull_request_detail.rs:1272-1290`, `:1998-2140`; `zeron/crates/engine/src/source_control_review_threads.rs:50-120` | Doubly paginated, 8 MiB budget; diri only counts threads and flattens discussion. |
| PR handoff to an agent | `zeron/crates/ui/src/pull_request_handoff.rs:1-10`, `:269-285` | Review, address feedback, fix checks and resolve conflicts stage a prompt; donors have nothing equivalent. |
| Posting a PR comment | `zeron/crates/ui/src/pull_request_interactions.rs:1-20`, `:90-150` | Draft-preserving composer with mention and detach handling; donors are read-only. |
| Commit history with lanes, columns and search | `zeron/crates/ui/src/history.rs:1-3`, `:1303` | Zeron’s graph/columns/search match or exceed diri’s lane graph; waku has none. |
| Destructive-action safety | `zeron/crates/ui/src/shell.rs:1696-1697`, `:6355-6400`; `zeron/crates/engine/src/rpc.rs:2890-2905` | Checksum-bound confirmation and active-run refusal; coarser than per-hunk discard but safer per operation. |
| Remote checkout operations | `zeron/crates/rpc/src/lib.rs:203-210` | Diffs and PR resolution run on the checkout’s host device; matches diri’s SSH path without a POSIX-only helper. |
| Bounded diff payloads | `zeron/crates/engine/src/diff_sync.rs:70-71` | 3 MiB patch / 2 MiB source vs waku 50k lines (`waku/src/review_diff.rs:21`) and diri 16 MiB / 200 files (`diri/crates/diri-app/src/diff.rs:21-22`). Zeron is more conservative; large diffs truncate earlier. |

### Coverage

| Starting module | Read: full / partial / not | Note |
| --- | --- | --- |
| `waku/src/review_diff.rs` | full | Row model, gaps, caps, expansion, source mapping. |
| `waku/src/app/commit_dialog.rs` | full | Actions, enablement, generated message, snapshot refresh. |
| `waku/src/app/branches.rs` | full | Branch picker, create/switch, worktree ownership labels. |
| `waku/src/app/activity_diff.rs` | full | Transcript diff cap (400 rows) and hand-off to Review. |
| `waku/src/app/runtime.rs` | partial | Rewind/fork orchestration and message edit paths; unrelated runtime areas skipped. |
| `waku/crates/waku-core/src/checkpoint.rs` | full | Refs, capture, diff base, restore, copy/delete. |
| `waku/crates/waku-core/src/daemon.rs` | partial | Rewind transaction, fork copy, checkpoint integration. |
| `waku/crates/waku-core/src/git_commit.rs` | full | Generation pins, commit, push, caps. |
| `waku/crates/waku-core/src/git_branch.rs` | full | Inspect, checkout, create, line counts. |
| `waku/crates/waku-core/src/worktree.rs` | full | Root, slug, create, prune behavior. |
| `waku/crates/waku-core/src/workspace.rs` | partial | Diff source collection and session ref cleanup. |
| `diri/crates/diri-app/src/git_review.rs` | full | Path/patch stage, unstage, discard, commit, history. |
| `diri/crates/diri-app/src/git_ui/` | partial | `diff_view.rs`, `graph.rs`, `commit_list.rs`, `mod.rs` read; palette/row helpers skimmed. |
| `diri/crates/diri-app/src/diff.rs` | partial | Load lanes, word ranges, caps, patch generation; tests skimmed. |
| `diri/crates/diri-app/src/pr_card.rs` | partial | Card model, verdict/checks rollup, merge gate, conversation; deep render skimmed. |
| `diri/crates/diri-app/src/inspector.rs` | partial | Review actions, commit composer, PR card wiring, selection/ask paths. |
| `diri/crates/diri-app/src/review_prompt.rs` | full | Evidence variants, budgets, labels, untrusted wrapper. |
| `diri/crates/diri-engine/src/pr_monitor.rs` | partial | Cadence, batching, detail budget, discussion caps; tests skimmed. |
| `diri/crates/diri-engine/src/git.rs` | full | Worktree create/remove/integrate, remote diff, environment hardening. |
| `diri/crates/diri-engine/src/checkpoint.rs` | partial | Confirmed terminal-screen checkpoint, not Git; no per-turn Git refs. |
| `zeron/crates/engine/src/source_control.rs` | partial | GitHub CLI, caches, rate-limit cooldown, comment posting, revision-pinned diff. |
| `zeron/crates/engine/src/source_control_review_threads.rs` | full | Doubly paginated inline threads, budget. |
| `zeron/crates/engine/src/diff_sync.rs` | partial | Watch sync, scopes, caps, discard, turn snapshots. |
| `zeron/crates/engine/src/diff_sync/` | partial | `turn_snapshot.rs` object store/alternates; `git_status.rs` skimmed. |
| `zeron/crates/engine/src/change_requests.rs` | partial | Demand leases, TTLs, backoff, context poll. |
| `zeron/crates/engine/src/change_request_store.rs` | full | SQLite board cache, account keying, pruning. |
| `zeron/crates/engine/src/repos.rs` | partial | Branch switch, worktree create/remove/reconcile, avatars; unrelated repo areas skimmed. |
| `zeron/crates/ui/src/changes.rs` | partial | Row model, scopes, folds, comments, discard; deep rendering skimmed. |
| `zeron/crates/ui/src/pull_requests.rs` | partial | Board, grouping, sorting, paging, stars. |
| `zeron/crates/ui/src/pull_request_detail.rs` | partial | Tabs, summary/activity, inline threads, comment dock. |
| `zeron/crates/ui/src/pull_request_code.rs` | partial | Code stream, file tree, split/unified wiring. |
| `zeron/crates/ui/src/pull_request_interactions.rs` | partial | Comment composer and submission states. |
| `zeron/crates/ui/src/pull_request_handoff.rs` | full | Four handoff prompts and staging. |
| `zeron/crates/ui/src/change_requests.rs` | partial | Badge model, watch targets, unsupported-device handling. |
| `zeron/crates/ui/src/comments.rs` | full | Comment model, prompt block, badge extraction, rename-aware citation. |
| `zeron/crates/ui/src/history.rs` | partial | Not a starting module; read for the commit-graph comparison. |

---

I completed the audit read-only, but this session is in Plan mode, so I could not write `_audit/reports/WP4-deepseek-v4.1-flash.md`. Switch to a build agent and I will save this report there verbatim (replacing the stale line).
