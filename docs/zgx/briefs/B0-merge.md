# B0: merge upstream (done)

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`. Section numbers (4.4, 5.6, 6a, R8, Q11) are kept from when this was one file, and `HANDOFF.md` says which file holds each.

### B0: merge upstream v0.3.4

- **Do:** on a new branch from `daemon/workstream-parity` (e.g. `daemon/zgx`), merge `upstream/main`. Use the `resolving-merge-conflicts` skill. Expect real conflicts in `crates/engine/src/{sessions,rpc,doc_host}.rs`, `crates/doc/src/schema.rs`, `crates/rpc/src/lib.rs`, `crates/proto/src/agent.rs`, and a trivial one in `apps/zgx/src/updates.rs` (3.3, 4.8). Upstream wins on its own code; Daemon's additions are re-applied on top. Judge by diffs, never discard upstream behaviour (memory: `daemon-philosophy`).
- **Then:** make Daemon's Droid driver satisfy whatever `Harness` / `TurnControl` gained upstream (4.6). The frozen GPUI harness mode must still compile (ADR 0005).
- **Build:** see memory `build-env-windows` and the `rust-build-cache` skill; long builds in the background.
- **Done when:** the root workspace builds; `crates/harness` and `crates/engine` tests pass; the `verify-droid-harness` skill passes; the conflict resolutions are listed in the commit message. Don't push, don't open a PR; the user tries the GPUI app before the merge is called good (memory: `commit-after-in-app-test`, `install-new-builds`).

### B0 state at handoff (2026-11-14, checked by the planning session from the worktree and the session's transcript)

**Merged and resolved, not committed, not fully tested. The implementing session was stopped by the user mid-run.**

- **Where:** worktree `C:\Users\dashi\Documents\daemon-v2\.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`, HEAD still `d20d3aa1`. The merge of `upstream/main` (`ae99dcfc`) is **in progress** there (`MERGE_HEAD` exists): 0 unmerged paths, about 780 files staged, and **8 files with unstaged fixes on top**: `Cargo.lock`, `crates/engine/src/droid_transcript.rs`, `crates/harness/src/droid/{catalog,normalize,subagent,thread}.rs`, `crates/ui/src/harness/{roster,workstream_settings}.rs`. Don't `git merge --abort` or reset there: that throws the resolutions away.
- **Reported by that session, not re-verified:** 4 conflicts resolved; upstream's new fields added at Droid's three construction sites (`normalize.rs`, `subagent.rs`, `catalog.rs`); `cargo check --workspace` clean except upstream's Unix-only `delete_ends_run` test; harness tests 674 passed, 3 failed (`codex_availability` npm shim, `pi_mcp` ESM URL). The three failing tests and the non-Droid code they exercise are byte-identical to `upstream/main`, so they are taken as Windows environment failures, not built on upstream to confirm.
- **Not done:** engine tests (never ran to completion), `verify-droid-harness`, the commit, the "B0 result" write-up. A commit message was drafted inside that session's conversation only.
- **Why it stopped:** C: filled up (0 bytes) and six engine test binaries failed to link. The user freed space (84 GB free afterwards). The next engine test run then failed at link: the linker could not find the `windows.0.5x.lib` import libraries. That session's reading: the disk cleanup removed files from the cargo registry. Unconfirmed.
- **To finish B0** (in that worktree, by that session if it can be resumed, else a fresh one told to read this entry):
  1. Repair the build inputs first: check the `windows_x86_64_msvc-0.5x.*` crate folders under `%USERPROFILE%\.cargo\registry\src\` for their `lib\windows.0.5x.0.lib`; if missing, delete those crate folders (cargo re-extracts them from its `.crate` cache) or run `cargo fetch`. If the `mbx` cache was also hit, see the `rust-build-cache` skill. `mbx gc` was **not** approved by the user.
  2. `git add` the 8 unstaged files after reading their diffs.
  3. Run the engine tests once in the background; re-run only failures. Then `verify-droid-harness` once.
  4. Commit the merge with the resolutions listed file by file, replace this entry with the "B0 result", and report. The planning session then reviews the merge commit; the user tries the GPUI app on that branch before it is called good.
- The user finds the test runs slow: batch them, never re-run a whole suite after a small fix.

### B0 result (2026-11-14, session 2): tested, staged, waiting on the user's GPUI try before the commit

Everything above under "To finish B0" is done except the commit itself (memory `commit-after-in-app-test`). The worktree and branch are the same; `MERGE_HEAD` is still there, 786 files staged, nothing unstaged, no conflict markers.

- **Build inputs were fine.** `windows_x86_64_msvc-0.52.6` and `-0.53.1` both have their `.lib`; the engine test binaries linked with no repair. The earlier link failure did not come back.
- **The 8 fix files** were read and staged. They only add upstream's new fields at Daemon's construction sites (`preview_paths`, `image_payloads`, `provider`, `default`), and `droid_transcript.rs` clones entries out of upstream's new shared pointers.
- **The 4 conflicts** (`crates/doc/src/parts.rs`, `crates/engine/src/lib.rs`, `crates/engine/src/rpc.rs`, `crates/ui/src/transcript.rs`, re-found with `git merge-tree`) are unions: in each, the result differs from upstream by exactly Daemon's change and from Daemon by exactly upstream's (`rpc.rs` is one line off, 484/27 against 483/26).
- **`verify-droid-harness`: all journeys passed** (run from the worktree with `DROID_EXECUTABLE` set to the main checkout's `droid/dist/droid.exe`, built 2026-11-11, newer than the last `droid/` commit).
- **Engine tests: 1,401 passed, 31 failed, 24 ignored** (`cargo test --locked -p zeron-engine --no-fail-fast --lib --bins --test <each file but delete_ends_run>`; the build takes about 25 minutes cold, the run about 6). `delete_ends_run.rs` is left out because it does not compile on Windows (`libc::kill`); it is upstream's file unchanged. Every failing test file is byte-identical to upstream's. The failures, by cause read from the panic text:
  - Fake agents that are Unix scripts (`fake-codex.sh`, `fake-claude.sh`, `acp-lifecycle.py`, Cursor's shim): `codex_login_resolution` (4), `m5c_accounts_uploads_titles` (2), `session_publication` (1), `side_chats` (1), `acp_lifecycle` (1).
  - A Windows terminal the test cannot open ("Access is denied", no `sh`, terminal event timed out): `terminals::windows_tests` (6), `m5_repos_diffs_terminals` (4), `worktree_on_run` (1), `device_routing` (3, seen once the stack is raised).
  - `HOME` unset on Windows: `projectless` (2), `rich_composer_delivery` (1).
  - Line endings, file names, a file still open, a Windows path compared after `{:?}` doubled its backslashes: `diff_sync_churn` (2), `m5_repos_diffs_terminals` (2), `workspace_files` (1), `device_routing` (1).
  - Load only, pass with `--test-threads=1`: `local_first` (2), `runtime_survival` (1 to 3), `doc_host::sync_lifecycle_tests::cold_jobs…` (1).
  - `device_routing`'s `mcp_standalone_session_executes_on_the_selected_device` overflows the default 2 MB test stack and takes the binary down; with `RUST_MIN_STACK=16777216` it passes (18 of 22 pass, the 4 above fail).
- **Not proven:** that plain upstream fails the same tests on this machine. No upstream baseline was built (a second 25-minute build); the attribution rests on the panic text and on the test files being upstream's. The stack overflow is the one worth a baseline if anything misbehaves: Daemon's only change on that path is the `delegable` filter in `crates/mcp/src/tools.rs`, which adds no depth.
- **For the plan, found in passing:** that `delegable` filter keeps Droid out of delegation targets "because Droid lives in its own app mode". ADR 0005 ends the modes, so whether Droid becomes a delegation target on zgx is a question for the user (add to section 8 when B1 starts).
- **Commit message, ready:** "Merge upstream Zeron v0.3.4+81 (`ae99dcfc`)"; body lists the 4 conflicts as unions, the 8 follow-up files and why, and the test numbers above.
- **Next:** the user tries the GPUI app on `claude/zgx-upstream-merge-349f10`; on their yes, commit the merge, then B1.

