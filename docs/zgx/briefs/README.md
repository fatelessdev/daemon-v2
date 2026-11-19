Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`. Section numbers (4.4, 5.6, 6a, R8, Q11) are kept from when this was one file, and `HANDOFF.md` says which file holds each.

## 6a. Implementation briefs (ready to hand to an implementing session)

Research is **not** finished: R8 (5.1, group by group) and R13 (mockups) decide phases 3 and 4. Phases 0 and 1 depend on neither and can start now. The user's wish (2026-11-14): implementation by Opus 5.5 at high effort, with the planning model reviewing the result.

To start one, tell a fresh session: "Read `AGENTS.md`, `MEMORY.md`'s index and `docs/zgx/HANDOFF.md`, then do brief B0" (or B1). Each brief ends by writing what happened into this file under "Status".


## Every brief: notes and context (the user's rules, 2026-11-15)

Every brief says "Follow `briefs/README.md`, 'Every brief'", and its subagent does this. These rules don't make anyone read less: read as much as the work needs. They make sure reading survives a compaction and isn't paid for twice.

1. **Start from what's known.** Run `bun docs/zgx/reference/fresh.ts --rev <the code's branch>` and read the references in `docs/zgx/reference/` that the brief names. Where the script lists one as stale, check those parts against the source before relying on them.
2. **Notes as you read.** Write what you learn to one notes file in your scratchpad (`<brief>-notes.md`), with file paths and lines: component props, SDK calls, layout shapes, Factory's wording and rules for each screen. After a compaction, read the notes file first and go back to a source only for what it lacks.
3. **Big surveys through a subagent,** if you have the Agent tool: an Explore subagent reads and returns a summary, and the summary goes in the notes file, so the raw reads never fill your context.
4. **GPUI code is in git history.** Daemon's GPUI app (`crates/ui`, harness mode under `crates/ui/src/harness/`) was retired at the session-44 upstream merge. A `crates/ui/...` path in these notes reads as of `b81032c7`: `git show b81032c7:crates/ui/src/harness/<file>`.
5. **Check before you build on a summary.** Before code relies on a fact from a summary (a subagent's, or your notes from before a compaction), read that one line in the source.
6. **Near the limit, hand over rather than compact again.** When your context is close to full, bring the notes up to date and say so in your report. The planning session can then start a fresh subagent from the notes, which begins small with exactly what was written down.
7. **At the end, sort the notes.** What a later builder needs goes into one clean file, `<brief>-keep.md`, in the shape `reference/README.md` gives (a map, front matter with `checked` and `sources`). Delete what only mattered to this task: scratch scripts, drafts, notes on finished steps. Your report says what the keep-file holds and what you deleted. The planning session decides what's kept and merges it into `reference/`.

For the planning session: a big page is cut into several briefs of one or two screens each, so each subagent's context, and so each step's cost, stays small. That doesn't mean less reading. Before handing out a brief, run the freshness check and fix or flag what it lists.
