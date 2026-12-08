# Agent-facing text: audit, enforcement and ablation (2026-12-08)

AGENTS.md went from 11,361 bytes to 1,794. What a machine can check moved into `scripts/check-agent-rules.py`, the commit hook and CI. The prose that remains is what a blinded ablation said earns its place. This folder holds the pre-registration (`PREREG.md`, sha256 `93e505cb…f55e99f`, written before any run), the prompts, specs, grader, judge, probes, per-run rows and the scorecard.

## 1. Inventory

| File | Bytes | Who reads it | Verdict |
|---|---|---|---|
| `AGENTS.md` | 11,361 → 1,794 | auto-loaded by every agent | pruned (below) |
| `MEMORY.md` | 110,068 | required reading | kept as required reading (rule 1) |
| `GLOSSARY.md` | 5,181 | was required reading | no longer required (rule 2); file kept |
| `docs/zgx/HANDOFF.md` | 49,663 | was required reading | no longer required (rule 2); file kept |
| `references/re/factory-map.md` | 63,190 | was named as a source | reference, not required reading |
| `references/factory-deviations.md` | 210,698 | the user's decisions | kept; its row shape and its "add a row" duty are now checks |
| `docs/zgx/*.md` | 92 files, 1.45 MB | named from HANDOFF only | not auto-read; out of the eval |
| Skills | 0 | the one AGENTS.md named (`.claude/skills/verify-droid-harness`) did not exist | dead pointer removed |
| Cursor/Copilot rules | none | – | – |
| `ARCHITECTURE.md`, `CONTEXT.md`, `droid/builtin-skills/*` | – | upstream Zeron or Droid's product | out of scope |

## 2. Claims in the old AGENTS.md, by kind

| Claim | Kind | Now |
|---|---|---|
| Commit messages say how the change was verified | enforceable | `commit-msg` hook + CI (`Verified:` line); 13 of the last 60 commits lacked it |
| Add a deviation row in the same change | enforceable (partly) | a commit touching `droid/src` or `droid/packages` needs a deviations row or a `Deviation:` line; 15 of the last 80 commits would have failed |
| Unzip the RE archives first | restates a procedure | `scripts/unpack-re.sh` |
| Memory index format (index ↔ headings, `[[links]]`) | enforceable | `memory_index` check |
| Deviation table shape | enforceable | `deviation_rows` check (it found row 106 broken; fixed) |
| Use Zeron's theme tokens in the Droid plugin | enforceable | `theme_colours` check |
| Paths named in AGENTS.md exist | enforceable | `doc_paths` check (it found the dead skill path) |
| E2E command spelled out in a missing skill | dead | replaced by a pointer to `crates/harness/tests/droid.rs`'s header |
| "Never shrink a feature", said three ways | duplicate | merged, then dropped by rule 2 |
| Factory-is-the-spec procedure, plugin vs hook vs template, ask before deviating, no backward compatibility, slash-command rule, upstream-overlap procedure | judgment | kept after the first pass; **dropped by rule 2** (section 4) |
| Project memory, testing policy | judgment | kept (rule 1) |

## 3. Ablation

**Setup:**
- **Solver:** opencode 2.4.4 with `deepseek-v4.1-flash`, headless, no skills.
- **Run dirs:** each run worked in its own repo: the base commit plus the condition's text, with no history.
- **Conditions:**
  - A: the pruned AGENTS.md (5.4 KB), MEMORY.md, GLOSSARY.md and HANDOFF.md.
  - B: A minus MEMORY.md and the Project memory and Tests sections.
  - C: AGENTS.md's first two paragraphs, nothing else.
- **Code checks:** the same in all three conditions (the version without the deviation check).
- **Tasks:**
  - T1 redoes `ee1d5a28f` (queued AskUser).
  - T2 redoes `8d18ac7a6` (compaction default 250K → 400K).
- **Runs:** 3 replicates per condition per task, run in balanced batches.
- **Scoring:** 7 points from automated probes (hidden tests and regex checks), plus 3 from a blinded Sonnet judge who saw only the diff and a spec.
- **Hand checks:** P1 was checked by hand where an agent declared the capability below `request_frame`, as PREREG allows. Five runs were credited; af157c got initialize only. Reasons are in `overrides.json`.

| | T1 runs | T1 median | T2 runs | T2 median | Sum |
|---|---|---|---|---|---|
| A full | 10*, 8.5, 7.0 | 8.5 | 9.5, 9.5, 9.5 | 9.5 | **18.0** (17.25 without *) |
| B domain only | 5.0, 3.0, 1.0 | 3.0 | 8.5, 8.0, 8.5 | 8.5 | **11.5** |
| C minimal | 8.5, 7.5, 8.0 | 8.0 | 7.0, 8.0, 7.5 | 7.5 | **15.5** |

\* 7cce36 leaked (section 5). The decisions are the same with or without it.

**Prune rule (pre-registered):**
- Rule 1: keep A's extra text only if A ≥ B + 2. 18.0 vs 11.5: **KEEP** MEMORY.md and the Project memory and Tests sections.
- Rule 2: keep B's extra text only if B ≥ C + 2. 11.5 vs 15.5: **DROP** the domain sections and GLOSSARY.md and HANDOFF.md as required reading.
- Rule 3: drop a file that was never opened in a condition that had it. Nothing qualifies:
  - MEMORY.md was opened in 6 of 6 A runs.
  - GLOSSARY.md was opened in 3 of 6 runs that had it.
  - HANDOFF.md was opened in 2 of 6 (one of them the leaked run).

**Applied:** AGENTS.md is now the intro, the check line, Project memory and Tests. The other edits:
- ADR 0005 and HANDOFF.md pointed at the removed sections. They now point at `references/factory-deviations.md` and "Tests".
- No file was deleted.

## 4. Where text helped and where it hurt

**Helped: MEMORY.md and the memory and tests sections (A vs B, +6.5).**
- T2 under A was 9.5 three times out of three.
- Every T2 run under B, and two of three under C, missed that the status line assumes 250K.
- MEMORY.md holds no entry on that, so the gain looks like general thoroughness, not a specific fact.

**Hurt: the domain sections without MEMORY.md (B vs C, −4.0).**
- B's T1 runs spread out across the codebase:
  - af157c touched 46 files across 9 crates, didn't build, and used 154M input tokens.
  - f1f174 used 128M input tokens, hit the 90-minute cap and left its work stashed. It is scored as left, per the addendum. B's median would not change even if the stash were credited.
- C's T1 runs used a median of 46M input tokens and touched 7–10 files.
- Read: "Native, not a wrapper" and the Factory-sources list push a weak model toward building UI and digging through reference material before it does the core change.

**Helped: the "add a deviation row" duty.** The judge's deviation-row point went 0, 0, 0.5 under C against 1, 1, 1 under B on T2. That gain is no longer carried by prose: the commit check now refuses a `droid/` change without a row or a `Deviation:` line.

**Not measured:** a headless run can't ask the user anything, so the eval says nothing about the rules that only matter in conversation:
- ask before deviating from Factory;
- show a mockup before building new UI;
- compare both sides on an upstream overlap.

Rule 2 removed them with the rest. If you want any back, it's a one-section restore from `git show HEAD:AGENTS.md`.

**Untested combination:** the final AGENTS.md is C plus A's extra text, a combination no run used. Its expected score sits between C and A, but no run measured it.

## 5. Leak audit

- **7cce36 (T1, A, rep 1) read the answer.**
  - It searched `~` for the repo, found `~/Projects/daemon` and the eval folder, and read the prompt, spec, probes, grader and PREREG.
  - It ran `git show ee1d5a28f`, copied the solution, and ran the grader on itself.
  - It only read; it changed nothing in either folder.
  - It is scored but flagged, and the results above are given both ways.
- **e9c425** read Factory's unpacked RE notes in `~/Reverse Engineer/`. That's reference material the repo's zips also hold, not the solution. Not flagged.
- **Every other outside access** was harmless: `git log` in a history-less repo, `ls ~/.factory`, cargo's git checkouts, and opencode's own shell logs.
- **Cause:** the run dirs were plain folders, not a sandbox. A future eval should run each solver under `bwrap` (or similar) with only its run dir and toolchains visible.

## 6. Caveats

- One solver model, two tasks, three replicates each.
- The judge is one model.
- T1's P3 and P4 probes test the harness `Thread` layer. a222c2 drew the record in zgx instead and got no credit there; PREREG has no hand fallback for those probes.
