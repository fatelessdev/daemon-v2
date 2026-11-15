# B12: the Ledger's progress report, a workstream's Migration tab

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`.

Written by session 16 (2026-11-15) from `findings/5.20-ledger-progress-on-zgx.md` (worklist row "Workstreams: listeners, Ledger, PRs, settings", Ledger part ticked). Read it whole. It starts after B11 is committed and uses B11's shared-folder reader (`apps/zgx/src/plugins/droid/shared_folder.rs`; B11's keep-file gives its interface). For one Opus 5.5 subagent at high effort, following `briefs/README.md`, "Every brief". Work in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`; commit nothing.

**Launch no zgx, no engine and no Droid daemon, and touch no running process.** Ordinary tests only.

## What to build

1. **The rules in Rust** (5.4): `crates/ui/src/harness/ledger.rs` moves beside the proxy (`apps/zgx/src/plugins/droid/ledger.rs`) with its tests. `content()` keeps `Yau`'s order exactly.
   - `prose_tree` doesn't move. Instead, a rule rewrites each prose field to Factory's allowed elements (5.20 point 1): a heading's marks stripped, a quote's `>` stripped, a rule dropped, a table's rows as lines. Write its tests from `prose_tree`'s: the same inputs, the rewritten text expected.
   - The GPUI file stays as it is (frozen).
2. **The proxy:**
   - For a workstream with `ledger` set that a plugin shows the tab for, read `ledger/progress.json`, `ledger/promise.md` and `ledger/plan.md` through the shared-folder reader.
   - The report is read every 15 s while the tab shows and not at all while none does (5.20 point 3, `Wau`/`WXe`). Parse once per `(id, version)`. Keep the last readable report until one of another document or a newer version replaces it (`bft`, R:897564).
   - Publish per Ledger workstream `progress = { state = "ready" | "unavailable" | "loading" | "unreadable" | "missing", words?, report? }`. The report's sections come ready to draw:
     - percent (rounded, clamped 0 to 100) and the updated label ("Updated just now" under a minute);
     - status, summary;
     - efforts, each agent joined to the roster: name, Working or Idle, or "Agent unavailable";
     - "{n} working", remaining work;
     - history with both time labels (short, and the full time for hover);
     - which of the two documents exist.
   - The 30 s clock is the proxy's: publish again while the tab shows.
   - The four no-report states come in `Yau`'s order (R:899472-899482).
3. **The tab**, the plugin's second panel tab beside Automations.
   - It is offered on the panel's empty page only on a lead's chat whose workstream has `ledger`, as `init.luau:109-142` offers Automations with its letter.
   - Name: "Migration" (Factory, `mi` R:906816).
   - Pick a letter no Zeron or plugin entry uses, and say which.
   - Strings: Factory's `missions.progress` (`i18n-en.js`, object `BFu`), through `locales/`.
   - Prose is drawn by `@ds/markdown` with the plugin's own `open`. Agent chips open the session through `Asked::Session`.
4. **Links that have nowhere to go yet** (5.20 point 2): opening a shared-folder file, the two document chips, and a GitHub pull request link.
   - The first two wait for the Files tab, so draw the chips unpressable. Shared-folder links stay plain text.
   - For pull request links: if the GitHub plugin's viewer can't be opened by another plugin today (check `plugins-builtin/github` and the plugin SDK; 5.3 left it unchecked), leave them as ordinary external links.
   - Add one deviation row covering all three, next number after the last (re-read the file first): what Daemon does, what Factory does (R:906817), why (the tabs don't exist on zgx yet), who decided ("session 16 build, B12; from 5.20"), state.
   - Deviation 82 (the chips' icons) carries over.

## Tests

- `ledger.rs`'s tests carried over.
- The prose rewrite.
- The proxy's state: polling only while shown, last readable report kept, the four states in order.
- A page test: the tab is offered only on a Ledger lead's chat; the ready state draws the estimate, Now, Up next, History and the chips; each no-report state draws its words.
- `cargo test --locked --bin zeron-zgx plugins::droid`. Paste the counts.

## Report

What changed, file by file. Tests and counts. The letter picked. The deviation row's number and text. What you found about opening the GitHub viewer. Any difference from Factory with no row: report it as a question. The keep-file (`B12-keep.md`).

## Result

(To be filled from the builder's report.)
