# E18: Empryo (SoulForge) compaction

Source: `proxysoul/Empryo` @ `c27dac11` (2026-10-16), `src/core/compaction/`
(808 lines), callers in `src/hooks/useChat.ts`, pruning in
`src/core/agents/step-utils.ts`, docs `mintlify-docs/context/compaction.mdx`,
tests `tests/compaction-v2.test.ts`. Read in full by Opus 5.5 (no explorer).
The repo's CLAUDE.md calls the project SoulForge.

## How it works

- **Trigger**: context > 70% of the window, re-armed below 40%
  (`useChat.ts:1371-1390`). Manual `/compact` too. Blocking: the turn waits.
- **Kept verbatim**: the last 4 messages (`keepRecent: 4`), adjusted so a
  tool result is not split from its call (`useChat.ts:935-945`).
- **v2 (default), "working state"**: rule-based extractors run on every
  message as it arrives, before pruning truncates it
  (`extractor.ts`, called at `useChat.ts:1884, 2988`):
  - first user message → `task` (400 chars); later user messages →
    `userRequirements` (300 chars each);
  - assistant text → `assistantNotes`: up to 5 "substantive" sentences,
    500 chars (filler regex);
  - read/edit tools → `files` with action details (edit old→new, 300 chars
    each side; file outline from export/def regexes);
  - shell → `ran: <cmd>` plus output (800 chars, 1,500 on error);
    grep/find/analyze → counts and previews;
  - error-shaped results (regex on the first 500 chars) → `failures`.
  At compaction the state is serialized as markdown sections
  (`working-state.ts:140-206`).
- **Gap-fill LLM pass** (`summarize.ts`): only if the state has < 15 slots.
  Gets the serialized state plus the older messages flattened to at most
  12,000 chars (each message cut to 2,000), asked to output only what is
  missing, or `COMPLETE`. `maxOutputTokens 2048`, `maxRetries 0`; any error
  falls back to the state alone.
- **v1**: one prose summary by a cheap model (sections: environment, files,
  tool results, decisions, work, errors, current state), older messages at
  6,000 chars per text part, 8,000 per tool result.
- **Result**: history becomes `[summary as user msg, "Continuing.",
  ...last 4]` (`useChat.ts:1240`). Summaries < 50 chars abort the compaction.
- **Separate pruning**: tool results older than the last 4 messages are
  replaced by one-line summaries each step, except edit results
  (`step-utils.ts:274`).

## Claims vs code

| Claim | Verdict | Evidence |
|---|---|---|
| v2 tracks "decisions, discoveries" (docs l.19) | ✘ | `addDecision`, `addDiscovery`, `addEnvironment` have no callers outside `working-state.ts` and tests. "Key Decisions", "Discoveries", "Environment" are always empty. |
| `llmExtraction`: "cheap LLM pass for fuzzy extraction (decisions from AI text)" (`types.ts`) | ✘ | the only LLM use is the gap-fill; nothing extracts decisions |
| "Most sessions compact in zero LLM calls" | ✔, by gate | `slotCount()` counts up to 30 tool results plus files, notes and requirements, so almost any real session is ≥ 15 and the gap-fill never runs |
| v1 "sends the older half" | ✘ (minor) | everything except the last 4 messages |
| Edit results kept intact | ✔ | `EDIT_TOOLS` skip in `compactOldToolResults` |

## Weaknesses (for us, each is a rule our design already has)

1. **Each compaction forgets the previous ones.** After compaction
   `wsm.reset()` empties the state (`useChat.ts:1067`). The old summary sits
   in history as a user message, but it is never fed to the extractor, so
   at the next compaction (gap-fill skipped, the usual case) the new summary
   is built only from events since the last one, and the old summary is
   replaced. The 4 kept messages are lost the same way: extracted before the
   reset, wiped by it. Only a session resume re-extracts, and then the old
   summary becomes `task`, cut to 400 chars. This is remark 2's failure
   ("drop very important old text") in its plainest form.
2. **FIFO caps drop the oldest user requirements.** Every list is capped at
   25 with `shift()`; user messages past the first are cut to 300 chars.
   Our rule: all user text verbatim with its own budget (§6.1, M5/M6).
3. **Gap-fill sees the wrong end.** The 12,000-char budget is filled from the
   oldest message forward, so on a large compaction it reads the start and
   never the end of the span.
4. **No store, no recall.** Nothing compacted can be read back; no
   `open`/`recall`. Our backbone is the lossless log plus search.
5. **Tiny tail** (4 messages vs our 20k-token W_floor) and a blocking
   compaction at 70%.
6. **Head rewrite each time**: the summary replaces the start of history,
   so every compaction is a full cache miss (expected for head-summary
   designs; we keep records append-only).
7. **Tests check mechanics only** (`compaction-v2.test.ts`, 395 lines): no
   test runs two compactions in a row, which is where weakness 1 shows.

## Worth taking

Little that we do not have. v2 is essentially a weaker Lean (§7): code-only
records, no detectors for failed approaches, no verbatim narrative.

- **Extract at ingest, before pruning** (their stated "structural
  advantage"): matches our facts card built by code at ingest (§5.2, §6.1).
  Confirms the choice; nothing new.
- **"Output only what is missing, or COMPLETE"** contract for the LLM pass:
  our writer already gets Lean detector candidates to confirm or correct
  (§6.4 input 6). A possible cost lever to test later: give the writer the
  full Lean record and ask only for what it misses. Not adopted now.
- **Edit diffs kept in the file list** (old→new, 300 chars each side): a
  cheap facts-card addition. Our card lists files written with counts, not
  the change. Candidate, low priority.
- **Abort on a too-short summary** (< 50 chars): same as the E17 "refuse an
  empty record" build note (DESIGN §16).
- **Strip ephemeral hint footers before they enter the record**
  (`stripMemoryHintFooter`): if we add pushed recall notes inside tool
  results (§6.8), they should not be copied into records. Our design
  already says injected recall is stored as `harness_inject`, never as
  content; worth a test.

## Verdict

Skip as a method. It is a useful negative example for two rules we already
hold: never reset or rebuild state in a way that drops earlier compactions,
and never cap user text FIFO. Add a "two compactions in a row" case to our
own tests (the §16 lifecycle fuzz covers it).
