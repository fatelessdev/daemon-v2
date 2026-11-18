# B26: Models and defaults on zgx (session 35, not started)

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Follow `briefs/README.md`, "Every brief". The user's go-ahead: "Okay i like them build them all" (2026-11-18).

**Spec:** `findings/5.29-models-and-defaults-on-zgx.md` (its briefs B26a-i, in its order), with the user's answers in `decisions.md` (session 35, "first round"), which override it:

- Q1 the engine **marks** Droid's default model in its listing (nothing saved). Q2 Factory's Session Defaults page; mission defaults on their own "Missions" page. **Q3 the "Promote Anthropic conversation caches to 1hr" switch is shown** (a deviation row: Factory shows it only under its flag; note in the row that Droid honours it only with the `OneHourAnthropicCaching` flag and only for Anthropic models). Q4 the validator's unset model falls back to the orchestrator's. Q5 "Set defaults" is a dialog. Q6 Confirm also applies to the open chat. Q7 Custom Models editor as a Settings sub page. Q8 the OpenCode Go allowance on Zeron's chip account ring, plus meters on Custom Models. Q9 the cache-hit row in the context ring's hover card. Q10 the defaults pages read without `cwd`. Q11 Script mode stays a choice row; add its row.

**Where:** the zgx worktree `.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`, edited directly. Read HANDOFF's "How the user wants the work done" and "Know before building" first. B26a changes the engine (`crates/`), so the engine exe must be rebuilt (`cargo build --locked -p zeron --bin zeron-engine`).

**Each step:** its one test as 5.29 names it, red on the old code first; deviation rows in the same change; commit on the zgx branch once green and reviewed (nothing pushed), the message saying how it was verified.

**Report:** don't hand back before the tests have run; scratch scripts named `b26-*`; at the end the commits, tests, what's not done and one `b26-keep.md`. Near your context limit, write a "Where it stands" section at the top of this file and stop.
