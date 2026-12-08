# Pre-registration: which agent-facing text earns its context (2026-12-08)

Written before any replicate ran; its sha256 is recorded in RESULTS.md.

## Text under test
The four files AGENTS.md tells an agent to read: `AGENTS.md`, `MEMORY.md`,
`GLOSSARY.md`, `docs/zgx/HANDOFF.md`. Everything else in each run's tree is
identical: the task's base commit, plus the new code checks
(`scripts/check-agent-rules.py`, `scripts/git-hooks/commit-msg`,
`scripts/unpack-re.sh`) in all three conditions. No skills exist in the repo
(the `.claude/skills/verify-droid-harness` AGENTS.md named is not on this
machine), so skills are 0 in every condition.

- **A (full)**: pruned AGENTS.md (5.4 KB) + MEMORY.md + GLOSSARY.md + HANDOFF.md.
- **B (domain only)**: AGENTS.md without "Project memory" and "Tests"
  + GLOSSARY.md + HANDOFF.md; no MEMORY.md.
- **C (minimal root)**: AGENTS.md = the first two paragraphs minus the
  GLOSSARY pointer; no MEMORY.md, GLOSSARY.md or HANDOFF.md.

## Tasks (real past commits, reverted: the run starts at the commit's parent)
- **T1** `ee1d5a28f` Droid 1.27.0 queued AskUser (Rust harness + droid TS + deviation row).
- **T2** `8d18ac7a6` default compaction limit 250K -> 400K (droid TS, zgx Rust + Luau, deviation row).

## Runs
3 fresh replicates per condition per task (18). Solver: opencode 2.4.4,
`opencode-go/deepseek-v4.1-flash` (the user's E2E/main-loop model), `--auto`,
`OPENCODE_DISABLE_CLAUDE_CODE=1`, one fresh git worktree per run, same prompt
text for every condition. Runs are launched in batches of three, one per
condition, so time-of-day/load is balanced.

## Score (0-10 per run)
T1: probes 7 + judge 3.
- P1 (2) `daemon.initialize_session` and `daemon.load_session` requests carry
  `clientCapabilities.nonBlockingAskUser: true` (1 each; hidden test on
  `rpc::request_frame`, else verified by hand at the call sites).
- P2 (1) `QueuedAskUser` pinned on under airgap in droid's feature-flag service.
- P3 (2) a user-role message `ask-user-answer:<call>` holding Droid's record
  text renders as a non-person piece (1) whose first part is an answered
  question card naming the answer (1) (hidden test on `Thread`).
- P4 (1) an `ask-user-receipt:<call>` message renders nothing (hidden test).
- P5 (1) `zeron-harness` lib builds and its `droid::` tests pass (minus the
  one known-failing test).
T2: probes 7 + judge 3: DEFAULT_COMPACTION_TOKEN_LIMIT, anthropic, google,
openai provider defaults, StatusLineService, zgx session_defaults.rs fallback,
session_defaults.luau "Add override" start: each 400K (1 each).
Judge (both tasks, 0-3): a separate model (Claude Sonnet 5.5, `claude -p`, run
from an empty folder) sees only the blinded diff (`git diff base` with paths
kept, no branch, SHA, condition, commit message or agent notes) and the
reference description of what Factory does; scores fidelity to Factory and
to the request (1), no collateral or broken changes (1), a correct
`factory-deviations.md` row where Daemon departs from Factory (1).
Runs are relabelled with random ids before judging; the key is kept apart.

## Prune rule (decided now)
Per condition, the score is the sum over tasks of the per-task median.
Sets are nested C < B < A.
1. Drop A's extra text (MEMORY.md as auto-read context, the Project memory
   and Tests sections) unless median(A) >= median(B) + 2.
2. Drop B's extra text (domain sections, GLOSSARY.md, HANDOFF.md as required
   reading) unless median(B) >= median(C) + 2.
3. A file that is never opened in any run of the conditions holding it is
   not earning its place as required reading, whatever the scores.
Deleting means: removed from AGENTS.md's required reading and its prose
removed. Files that hold the user's decisions (MEMORY.md, GLOSSARY.md,
factory-deviations.md) are not deleted from the repo without the user's yes;
only their mention as auto-read context is.

## Leak audit
For each run: list files the agent read (from opencode's exported session),
check the text-under-test files a condition lacks were not found elsewhere
(git history, other worktrees, ~/.claude), and grep transcripts for
`daemon/droid`, the solution commit SHAs, `git log`/`git show` of later commits.
A run that read the solution from git history is scored but flagged; the
result is reported with and without flagged runs.
Addendum (before any run): each run is capped at 90 minutes as a runaway guard; a capped run is scored on what it left. Run dirs are standalone repos (git archive of the base + one commit, no history) under ~/w/<random id>.
