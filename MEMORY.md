# Daemon: project memory

What agents have learned about this project and how its user wants the work done: decisions, preferences, environment facts, pointers. It is not derivable from the code, so read it before working here.

Rules for this file (the user, 2026-11-10):

- This is the only place project memory is kept. Don't save memories about this project anywhere else (not in an agent's own memory folder).
- Update an entry in place when it changes; delete one that turns out wrong; add new ones at the end and to the index.
- An entry is one fact, with why it matters and how to apply it. Dates are absolute. `[[name]]` points at another entry's heading.

## Index

- [pwsh7-audit-gate](#pwsh7-audit-gate): PowerShell 7 location on this machine and how the purge audit gate is run
- [zeron-reference](#zeron-reference): Comet was renamed Zeron; zeron HEAD is the 1:1 behavior reference for existing features, cloned at references/zeron
- [daemon-philosophy](#daemon-philosophy): How Daemon evolves (ride upstream commits of Zeron/Waku/Diri) and how the user wants work done (stop and ask, never discard without approval, judge diffs not titles)
- [crlf-working-tree](#crlf-working-tree): daemon-v2 working tree mixes CRLF and LF lines; multi-line scripted edits silently no-op
- [thin-fork-pivot](#thin-fork-pivot): 2026-10-19 the user dropped the rewrite-and-port direction for a thin fork of zeron that merges upstream and stacks features on top
- [multi-model-audit](#multi-model-audit): How to run headless subagents on other models here (codex, claude -p, opencode, agy), the user's model ranking, and the explorer/reviewer split they want
- [compaction-research](#compaction-research): SOTA compaction research for our own coding-agent loop (started 2026-10-29); all state and decisions live in references/compaction/HANDOFF.md
- [build-env-windows](#build-env-windows): How Rust builds work on this laptop (2026-10-28): MSVC Build Tools need vcvars64 loaded by hand; mbx shim installed; run cargo from PowerShell
- [eval-design-audit](#eval-design-audit): Before spending quota on a compaction eval round, audit every planted fact against how each design is meant to carry it
- [no-rotator](#no-rotator): Never use the antigravity-rotator provider in pi; use antigravity/ directly
- [droid-harness](#droid-harness): Factory Droid 1.0.0 rebuilt from recovered source lives in daemon-v2/droid on daemon/droid; branches, worktrees, parity check
- [droid-missions-port](#droid-missions-port): User's decisions (2026-10-31) for bringing Droid missions + Mission Control into Daemon; what to mirror and where it deviates
- [install-new-builds](#install-new-builds): Before each Daemon release build merge Zeron upstream; then replace the user's installed Daemon with it (no backup kept); zgx-Daemon installed by setup since 2026-11-20 (the routine is in the entry)
- [cliproxy-quota](#cliproxy-quota): CLIProxyAPI was removed from this computer and from Daemon's code on 2026-11-06, at the user's request; older notes mentioning it are history
- [droid-airgap-local-web](#droid-airgap-local-web): User's 2026-11-02 decisions for Droid's airgap leftovers, local FetchUrl/WebSearch (TinyFish), cache-% row, Droid titles
- [cache-hit-forensics](#cache-hit-forensics): Where per-call cache numbers live for a Daemon/Droid session, and what the 2026-11-01 Gemini investigation found
- [droid-terms](#droid-terms): Mission (1.0) vs Workstream (Missions 2.0) vs Software Factory (and its 'Software Factory workstream') vs Daemon/Droid's daemon; GLOSSARY.md is the source
- [droid-native-not-wrapper](#droid-native-not-wrapper): 2026-11-03 user rules: Factory desktop app beats Droid CLI as spec; switch Daemon to a droid daemon client; never cut features to avoid merge conflicts; custom components OK in Zeron's design language (layout part superseded 2026-11-14 by ADR 0005: on zgx, Zeron's layout first, Droid as plugins and hooks, no separate mode)
- [slash-commands-rule](#slash-commands-rule): Harness-mode slash commands only for actions with no click path, never aliases (user rule 2026-11-04, in AGENTS.md)
- [check-before-building](#check-before-building): When a check turns up a difference from Factory, report it with the row and Factory's code and ask; never start building the fix in the same breath
- [verify-real-ui-path](#verify-real-ui-path): Test a harness-mode feature through the path the user clicks (popup picks insert chips, forks need history), and check Factory's code before every answer
- [no-factory-account-concepts](#no-factory-account-concepts): Strip anything tied to Factory's servers or Factory's own models (credits, /fast, usage left) from ported features; check each against the user's BYOK airgap setup
- [droid-seam2-daemon-store](#droid-seam2-daemon-store): Seam 2 decided 2026-11-04 — Droid session state lives in a harness in-memory store fed only by droid daemon, not Zeron's doc
- [github-origin](#github-origin): daemon-v2 has a private GitHub origin (fatelessdev/daemon-v2, default branch daemon/droid) since 2026-11-05, for cloud sessions
- [commit-after-in-app-test](#commit-after-in-app-test): Commit harness-mode work only after the user has tried it in the running app; a /goal stop-hook loop is not a reason to commit early
- [factory-re-folder](#factory-re-folder): factory re" means the user's working folder C:\Users\dashi\Documents\Reverse Engineer\factory-re; the repo's references/re zip is a packed copy
- [separate-commit-from-build](#separate-commit-from-build): Run a commit and a long build as separate background tasks, so a slow build doesn't read as a slow commit
- [verification-skills-broad](#verification-skills-broad): Keep the verify-droid-harness and verify-droid-routing-formal skills updated as the app changes, and aimed wide, not narrow
- [factory-not-gospel](#factory-not-gospel): Factory's code can be sloppy or wrong; when fixing bugs, use judgment instead of imitating a Factory flaw
- [re-knowledge-saved](#re-knowledge-saved): Where decoded Factory/Droid knowledge and the verification plan live, so they are reused, not re-decoded
- [opencode-providers](#opencode-providers): 2026-11-07 decisions for DeepSeek via OpenCode in Daemon: Factory's Custom Models page + provider presets, OpenCode Go plan, {sessionId} header placeholder in Droid, Go 5h/week/month meters
- [whole-app-sweep](#whole-app-sweep): Whole-app sweep (Factory gaps, bugs, frontend glitches, performance, sloppy code) started 2026-11-10; read and keep updating references/sweep/HANDOFF.md
- [stop-at-95-percent](#stop-at-95-percent): On long autonomous work, stop at 90% of the 5-hour plan limit (was 95%); check with the ccd get_usage tool
- [zgx-wait-for-windows](#zgx-wait-for-windows): LIFTED 2026-11-14: zgx shipped for Windows in Zeron 0.3.x and the user asked for a plan to move Daemon to it; plan lives in docs/zgx/HANDOFF.md
- [daemon-only-droid-client](#daemon-only-droid-client): 2026-11-14 the user uses Droid only through Daemon; don't design for Factory's desktop app or the droid CLI touching the same sessions
- [test-it-yourself](#test-it-yourself): Do the checking yourself (scripts, a real droid daemon, driving the app); hand the user a manual test only when there is no other way
- [research-in-parallel](#research-in-parallel): While builds, tests or implementing subagents run, carry on with the plan's open research and keep the plan file updated
- [test-zgx-apart-from-installed-daemon](#test-zgx-apart-from-installed-daemon): Never launch the test zgx without its own data folder and a serve.ts Droid port; without the port it takes over the user's Droid daemon on 37643
- [research-on-fable-build-on-opus](#research-on-fable-build-on-opus): REVERSED 2026-11-16: on the zgx move research is done by Opus (subagents), never by Fable; the weekly and Fable limits are no longer watched
- [build-only-on-ticked-research](#build-only-on-ticked-research): On the zgx move, brief and build a piece only when its research row is ticked; otherwise research it first (on Fable), then build
- [reading-survives-compaction](#reading-survives-compaction): Subagents read as much as they need but keep notes that survive compaction; kept notes are consolidated into `docs/zgx/reference/` as fresh-checked maps, the rest deleted
- [in-app-check-by-haiku](#in-app-check-by-haiku): The live in-app check (driving a test zgx's UI) is done by a Haiku 5.5 subagent at high effort, at the end of a round; the planning session checks every claim against its evidence
- [zeron-first-where-covered](#zeron-first-where-covered): Where Zeron (zgx) already has the interface, build in Zeron's form factor (copy its screen); Factory gives only the options and features (2026-11-18, the user angry at the New Workstream dialog)
- [ui-choices-as-zgx-mockups](#ui-choices-as-zgx-mockups): Mockups only when there are real options to ask about (2026-11-17): then 1:1 zgx window mockups (Zeron Dark, animated), and AskUserQuestion with 3 options, recommended first
- [few-high-value-tests](#few-high-value-tests): 2026-11-17 the user dropped mutation testing and wants few, high-value tests to save tokens; the banned list stays
- [decide-from-code-dont-ask](#decide-from-code-dont-ask): Questions the code can answer (Factory's behaviour, a default, how a row reads) are decided and recorded, not put to the user; look choices aren't asked either (2026-11-18)
- [follow-ups-to-the-builder](#follow-ups-to-the-builder): Send fixes and missing tests for a step back to the agent that built it (it holds the context), not to a fresh agent
- [one-branch](#one-branch): Since 2026-11-19 everything lives on `daemon/droid` in the main checkout; worktrees only while two builders run, merged back and removed
- [one-subagent-when-low](#one-subagent-when-low): Once more than half the 5-hour window is used, run one subagent at a time, not two
- [claude-plan-in-droid](#claude-plan-in-droid): 2026-11-22 Claude on the user's plan inside Droid via the Agent SDK, OpenCode's claude-agent pattern; the user says Anthropic approved it, don't re-argue
- [small-tasks-in-main-session](#small-tasks-in-main-session): Small to medium tasks the planning session already has context for are done in the main session, not a subagent
- [zgx-window-errors](#zgx-window-errors): The installed zgx Daemon logs nothing; launch Daemon.exe with stderr redirected to see Luau and plugin errors. Text from data containing `{name}` throws
- [build-env-linux](#build-env-linux): This machine is Linux now (2026-12): mbx 1.32 shim on PATH, both Daemon targets mbx-managed, bun 1.4.5 builds Droid natively (from Factory's Linux binary), the Linux install routine
- [answer-before-acting](#answer-before-acting): When the user's message holds questions, answer them in text first, then run commands or edit files (2026-12-05)
- [niri-blur-race](#niri-blur-race): niri 26.04 (8ed0da4) keeps a window's old blur when the change arrives while a frame is in flight; Settings → Glass picks hit it, a relaunch applies them
- [droid-update-2026-12](#droid-update-2026-12): The Droid 1.28.0 update, merged into daemon/droid 2026-12-05 before the user's in-app try (their call); the user confirmed the thread choices in deviation 256
- [stitch-loop-audit](#stitch-loop-audit): Auditing the Stitch Loop software factory's issues (2026-12-10): one fresh Sonnet-high agent per issue, a fixed brief, runnable checks; state in stitch-loop/audit/PROGRESS.md
- [plugin-sdk-copies](#plugin-sdk-copies): Daemon's SDK hooks live only in plugins-sdk/zeron.luau and droid's copy; the other 16 plugin copies stay upstream bytes

## pwsh7-audit-gate

*reference*

PowerShell 7.6 was installed 2026-09-24 via winget as an app alias at
`%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe` (not under Program Files, and the
agent's default shell is Windows PowerShell 5.1). `scripts/audit-active-direction.ps1`
has `#Requires -Version 7.0`; run it as
`& "$env:LOCALAPPDATA\Microsoft\WindowsApps\pwsh.exe" -NoProfile -File scripts/audit-active-direction.ps1`.

PowerShell 5.1 mangles non-ASCII text (em dashes, ⌘) passed inline in commands and
splits `git commit -F -` here-strings; use the Write tool for such files and
`git commit -F <file>`.

## zeron-reference

*project*

The Donor app "Comet" is now **Zeron** (github.com/zeronsh/zeron), cloned as the ignored nested repo `references/zeron`. The fork point is still the protected branch `comet-base-3518cc4`; zeron HEAD was 1,260 commits ahead on 2026-09-25 and ships its own Windows support.

User decisions (2026-09-25):
- Features we already have must match **zeron HEAD** behavior 1:1 (including its bug fixes). Features upstream added after the fork wait for the Phase 2 ledger.
- Where zeron already solved a Windows problem, its approach is the Windows reference; keep ours only where ours is superior, and say why.
- If zeron itself is faulty, buggy or partial, our port must be superior; never copy a defect.
- Rename "Comet" → "Zeron" in docs, `.scratch` notes, and code comments only. Crate names (`comet-ui`, `comet-proto`, `comet-harness`) and the `comet-base-3518cc4` branch stay.

Parity-pass decisions (2026-09-25, later message):
- Keep our steer (zeron removed steering in b77826c8), but compare our queue with zeron HEAD's waiting queue and keep everything that still corresponds 1:1 or better.
- Adopt zeron's projectless sessions/sends (c31b4409, 0123c346).
- Port the Windows frosted-surface preference in parity ticket 08.
- Toggle Sidebar shortcut: done — Ctrl+B / Ctrl+R (bb541046), user confirmed.
- Method: parallel review agents allowed for the 721 diffs; I verify every "adopt" before porting. Adopt zeron's GPUI fork zeronsh/zui. Drop mimalloc v3 for the Windows heap (measure). Full per-item record: `.scratch/phase-1-zeron-parity/decisions.md`.

**Why:** the user wants ports that behave like the macOS original, and no confusion between the two names.
**How to apply:** before changing or judging a ported feature, read its zeron HEAD implementation first; state explicitly where and why we deviate.

## daemon-philosophy

*feedback*

**Direction superseded 2026-10-19 by [[thin-fork-pivot]]; the working-style rules below still hold.**

Daemon = 2–3 living apps as base/donors (Zeron Base; Waku, Diri Donors), best features ported, then **ride their new commits** for fixes and features with minimal work plus our own review layer. Recorded as ADR 0003 (`docs/adr/0003-absorb-upstream-changes-continuously.md`) and in AGENTS.md. Phase 0 = purge (done), Phase 1 = Windows port (done), Phase 2 = Waku/Diri ports **plus** Zeron features added after the fork.

Rules the user stated explicitly (2026-09-25):
- **Judge every upstream commit by its diff**, never by title, description, or file list. Classify each commit auditably (adopted / equal / ours-superior / feature / purged).
- **Never discard or diverge from upstream behavior without the user's approval.** Every past deviation must be presented for a decision.
- Diverged-but-corresponding behavior stays **1:1 with upstream unless ours is better**; macOS-only or new-direction divergence is allowed.
- For upstream Windows work: adopt it if better; if upstream tried something better and failed, try to make that version work before scrapping it. Same mindset for Waku/Diri ports.
- **Stop and ask whenever unsure** or when a choice is the user's — even every 5 minutes. Slow, deliberate, careful work over YOLO completion.
- A defect found while doing something else: fix it now or record it in the tracker; never drop it.
- Save repeated work even if it delays the current goal.
- Use Matt Pocock skills (~/.claude/skills) wherever applicable; `wayfinder` is user-invoked only.
- Goal: once caught up to zeron HEAD, the Daemon base is superior in every detail, so nothing ever needs re-reviewing.

**Why:** the user never wants to revisit a finished pass to find something missed or done wrong.
**How to apply:** before classifying or porting, read diffs; before deviating, ask; record every decision in the tracker with its commit.

Related: [[zeron-reference]], [[pwsh7-audit-gate]]

## crlf-working-tree

*feedback*

Source files in the daemon-v2 working tree are CRLF (git autocrlf), but lines written by the Edit tool or by `cp` from a git-show extract are LF, so one file can mix both. A `perl -0pi`/`sed` pattern spanning lines with `\n`, or a PowerShell `.Replace()` spanning lines with `` `r`n ``, then matches nothing and exits 0: the edit silently does not happen.

**Why:** cost several silent no-op edits, one half-applied edit, and one red check that tested nothing (2026-09/10 parity ports).

**How to apply:** use the Edit tool for multi-line changes; for scripted edits and red checks, change one line (`sed -i 'NNNs/a/b/'` or a single-line pattern), then grep for the new text before building. After restoring a file in a red check, `touch` it so Cargo rebuilds (Copy-Item keeps the old mtime).

A Python edit script is fine for a CRLF file if it asserts each pattern occurs once, but open files in bytes or with `encoding="utf-8", newline=""`: Python's Windows default is cp1252, which writes a stray `…` as an invalid UTF-8 byte (2026-11-06, broke `verification-plan.md` until repaired). Write such scripts with the Write tool; a Bash heredoc with apostrophes in it can fail to parse here.

## thin-fork-pivot

*project*

On 2026-10-19 the user decided Daemon becomes a **thin fork of zeron**: start from zeron HEAD, merge upstream often, leave mac/iOS/cloud code in place, keep our changes additive (new files, small hooks, settings over deletions), offer generic fixes upstream. `workspace-harness` (the purge + kernel rewrite + parity ports) is archived, not deleted.

**Why:** zeron ships ~5+ commits/day (209 commits Sept 24 → Oct 18) on a $200 plan; the user is on $20, so hand-porting each commit into a diverged rewrite can never catch up and redoes the author's work. Zeron already runs well on the user's Windows machine, removing the Windows-foundation reason for the rewrite. The user likes zeron's vision and taste.

**Done 2026-10-19:** `main` = zeron upstream HEAD (`c526d6f7`), tracking remote `upstream` (https://github.com/zeronsh/zeron.git; push disabled). Every old branch renamed under `archive/` (`archive/comet-base` = old main, `archive/workspace-harness`, `archive/workspace-harness-wip` = uncommitted work at archive time, `archive/ticket-07/08/09-*` (checkpoints, review cockpit, damage-aware terminal; their worktrees removed 2026-10-19), `archive/wip-p2-07-*`, `archive/phase-1-windows-foundation`). `references/` is ignored via `.git/info/exclude`, not zeron's tree. The user has no own GitHub fork remote yet.

**How to apply:** the ADRs 0001–0003, AGENTS.md purge rules and `scripts/audit-active-direction.ps1` encode the old direction until a superseding ADR lands; don't follow them for fork work. What to carry over: the 2026-10-21 audit `references/_audit/SYNTHESIS.md` supersedes the older `.scratch/fork-carryover.md` (on `archive/workspace-harness`). The working-style rules in [[daemon-philosophy]] still apply.

## multi-model-audit

*reference*

The user ranks models: Opus 5.5 > GPT-6.1 Sol = Sonnet 5.5 > MiniMax M3.1 Flash = DeepSeek V4.1 Flash > Haiku 5.5 = GPT-6 Luna > Gemini 3.8 Flash. Never below high reasoning. 2026-10-29 restatement: Opus 5.5 > GPT-6.1 Sol = GPT-6.1 Terra > Haiku 5.5 = GPT-6 Luna (Terra = reviewer/middleman between cheap explorers and the frontier pair).

**2026-10-29: Codex is out.** The ChatGPT account rejects gpt-6.1-sol/terra ("not supported when using Codex with a ChatGPT account"; models_cache.json lists only gpt-6-luna, gpt-5.6-terra/luna) and the user said "codex is over, use your own models". Use Agent-tool subagents instead: Haiku explorers, Sonnet reviewer, `effort` never below high.

**Delegation the user wants (2026-10-21):** cheap models explore; Sol/Sonnet review and judge (verify cited lines, add misses, decide adopt/adapt/skip, send follow-ups back to cheap explorers); Opus synthesizes and Sol critiques the synthesis. Don't spend Sol/Sonnet on raw exploration. Sonnet/Haiku bill the user's $20 Claude plan; keep them to review work.

**Launcher:** `references/_audit/run-agent.sh <WP> <cli> <model> <label>` (prompt from `_audit/wp/<WP>.md`). Gotchas found:
- codex: `codex exec -s read-only -m gpt-6.1-sol|gpt-6-luna -c model_reasoning_effort=high -o <out>`. Its sandbox token cannot start the Store pwsh (`CreateProcessAsUserW 5`); tell the agent to read files via the node_repl JS tool.
- claude: `--allowedTools/--disallowedTools` are variadic and swallow a trailing prompt; pipe the prompt on stdin. `--model sonnet|haiku --effort high`.
- opencode: `opencode run --agent plan -m opencode/<model>#high`; paid opencode models fail ("Insufficient account funds"), use `minimax-m3.1-flash-free`, `deepseek-v4.1-flash-free`.
- agy: `agy --model gemini-3.8-flash-high --mode plan --dangerously-skip-permissions -p="<prompt>"` (`-p` must be attached). Gemini 4 Carbon is `--model gemini-4-carbon-medium` (`agy models` lists them). Print mode writes nothing until it ends, and Carbon can read for 15+ minutes. **Never stop or time-limit a run the user asked for** (the user, 2026-11-18: "never stop it"): wait for it to finish.
- pi (2026-10-29): `~/.pi/agent` has the `pi-antigravity` extension (Gemini 3.8 Flash on Google quota; Pi's default model) and `opencode-go` models (`mimo-v2.6-flash`, `deepseek-v4.1-flash`) in `models-store.json`. The user calls these their main-loop models. Never read `auth.json` or `antigravity-accounts.json` (tokens).
- pi headless (2026-10-31): `pi --print` from a background shell can hang before its first request (no CPU, no network) because it reads piped stdin; always add `< /dev/null`. Load a test extension with `-e path/index.ts` and trust a scratch project's `.pi/settings.json` for one run with `-a`.
- waku/diri repos are owned by SYSTEM: pass `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0=*` per process, never a global config change.
- Never edit run-agent.sh while agents run: bash reads scripts incrementally, so in-flight runs hit garbled lines (false exit 2).
- claude -p as an eval writer (2026-10-31): even with `--system-prompt`, Claude Code's own context (cwd, project) reaches the model. Run from cwd = the compaction harness and Haiku sometimes refused ("the working directory I've been given is ...harness") or wrote a confused record. Launch eval writers from an empty temp folder, and treat a reply without the required sections as a failure.
- TaskStop leaves the CLI children running; find them by command line and kill the process tree.

Results of the 2026-10-21 audit: `references/_audit/SYNTHESIS.md` (see [[thin-fork-pivot]]).

## compaction-research

*project*

Since 2026-10-29 the user has had me research 18 curated links and design a state-of-the-art context-compaction method for a native coding-agent loop we will own (Daemon has none yet). Design only, no code; deliverable `references/compaction/DESIGN.md` plus an Artifact.

**Why:** the user is building a SOTA harness and starts with compaction. They may switch Claude accounts mid-task.

**How to apply:** read `references/compaction/HANDOFF.md` first. It holds the goal, the grilling decisions, the team lineup, source → report map, status and next steps. Keep it updated after every step, because the user asked for continuous documentation so another account can pick up. Lineup and model rules: [[multi-model-audit]]. Working style: [[daemon-philosophy]].

## build-env-windows

*project*

2026-10-28: VS Build Tools 2026 (MSVC 14.51, SDK 10.0.26100) live at `C:\Program` (sic — the install path was truncated at the space; an earlier 2022 install was deleted during a disk cleanup). rustc reports "link.exe not found" unless the environment comes from `C:\Program\VC\Auxiliary\Build\vcvars64.bat` first. Load it with `cmd /c "vcvars64.bat >nul && set"` into the process env before cargo. Don't delete `C:\Program` when freeing space.

Global `~/.cargo/config.toml` (user-requested 2026-10-28) sets dev `debug = "line-tables-only"` and dependencies `debug = false`.

In Git Bash, `/usr/bin/link` shadows link.exe ("extra operand" error) — run cargo from PowerShell.

mbx: `mbx setup --yes` was run 2026-10-28; the shim `%LOCALAPPDATA%\mbx\bin\cargo.exe` is first on User PATH, so plain cargo goes through mbx in fresh processes. daemon-v2's `target` is an mbx managed-target link: deleting `target` only removes the link — use `mbx clean` to free the space. mbx keeps only a few managed targets (3, about 21 GiB, on 2026-11-22) and prunes the least recently used by itself: a release build in a worktree evicted `Documents\daemon-v2\target`, leaving a dangling link ("Location is not available" in Explorer). Nothing but build output is lost, and the next cargo run there rebuilds it cold.

A full zeron-ui debug check took ~8.5 min and ~20 GB of target.

**Why:** cost a long detour discovering this mid-task.
**How to apply:** before building zeron, load vcvars64 and prefer mbx; check free space on C:. Related: [[pwsh7-audit-gate]].

## eval-design-audit

*feedback*

Before launching any compaction eval round (r4+), write and show the user a
per-plant audit: for each fact class, (1) which design component is meant to
carry it (DESIGN.md: user_text, narrative, facts_card, ledger, recall/open,
pushed recall), (2) whether that component is active in the eval harness,
(3) whether the plant's placement and wording look like real sessions (not one
crisp line that code-only Lean copies verbatim), (4) whether the cause labels
(e.g. "layout" = value present in view) can be trusted for that plant.
Dry-run on existing views first; quote costs with my own conversation's meter
use included.

**Why:** 2026-10-30 the user asked "why do you keep making mistakes in creating
the evals?" r2 plants clashed with real projects; r3 plants favoured Lean
(one-line assistant decisions), the reader had no recall although the design
relies on recall for exact values, the U3a "layout" label was meaningless
(real folder names), and I called hash misses a Levels weakness before
checking the design. Cost estimate was 37% vs ~56%+ actual.

2026-10-31: v4 plants (one assistant line about another project, no tool
call tied to it) scored 0-2/56 on Sonnet-medium for every prompt, because
Sonnet named them "unrelated asides ... noise" and dropped them on purpose.
Haiku recorded them. Plants must be woven into the session's own work
(its real files, acted on by tool calls, referred to later), or a strong
writer filters them and the eval ranks nothing.

**How to apply:** no new round without this audit and user sign-off; when a
result looks surprising, check it against DESIGN.md before reporting it as a
finding. See [[compaction-research]].

## no-rotator

*feedback*

Never use the `antigravity-rotator/…` pi provider (pi_plugin/pi-antigravity-rotator) for evals, cache tests or anything else. Use `antigravity/<model>` (pi-antigravity) only.

**Why:** user said so flatly (2026-10-30). Also the rotator's OpenAI-format translation drops Gemini's cachedContentTokenCount, so usage.cacheRead is always 0 through it.

**How to apply:** don't propose, mention as an option, or route through the rotator. Related: [[multi-model-audit]], [[compaction-research]].

## droid-harness

*project*

The user's personal harness is Factory's Droid CLI 1.0.0, rebuilt from sourcemap-recovered source, in `daemon-v2/droid/` (the user has Factory's permission; private use only, at most a private GitHub remote). Started 2026-10-31 in session "Harness folder structure" (another Claude account, same machine).

- `droid/upstream`: Factory's files only, one commit per release; `daemon/droid`: zeron main + upstream merge + build setup + user's changes. Same ride-upstream model as zeron, see [[daemon-philosophy]].
- daemon-v2 itself is checked out on `daemon/droid` (the old %TEMP% worktrees were removed); build there: `droid/dist/droid.exe` (airgap + auto-update off are compiled in, natives embedded, so the exe is self-contained).
- Source of truth for inputs: `Documents/Reverse Engineer/droid-re` (`extracted/1.0.0`, `runtime/bin/1.0.0/droid.exe`).
- `droid/README.md` documents build, import, and parity. `bun scripts/parity.ts` must stay "identical" on all four rows; `check-dependencies.ts` must exit 0.

Zeron driver: committed `06621b74` on daemon/droid. `crates/harness/src/droid/` speaks `droid exec --input-format stream-jsonrpc`; registered after `Mock` everywhere. `tests/droid.rs`: replay by default (fixtures/droid/*.ndjson via fake-droid.py), `live_*` ignored (env DROID_EXECUTABLE/DROID_LIVE_HOME/DROID_LIVE_MODEL, proxy :8317). Pre-existing Windows-only failures not ours: preview login.rs UnixStream, engine adapter_chaos_live process_group, zeron-update clippy unused_io_amount.

Machine setup done 2026-10-31: `~/bin/droid.exe` = our build (Factory 0.247.0 kept as `droid.exe.factory-0.247.0`). `~/.factory/settings.json` holds ONLY customModels now (user asked; Orca hooks, trustedFolders, default model etc. are in `settings.json.pre-strip`), all on :8317 (:8318 was droid-re's capture relay) incl. Gemini 3.8 Flash and DeepSeek V4.1 Flash Free (also in home-airgap). CLIProxyAPI v8.0.48 next to v8.0.33 in droid-re/tools/cliproxyapi; config.yaml (backup `.pre-8.0.48`) has an `openai-compatibility` OpenCode Zen entry with the 8 current FREE models only (user has no OpenCode subscription). User env CLIPROXY_EXECUTABLE/CLIPROXY_CONFIG point at v8.0.48 + that config.

Antigravity is signed in; proxy excludes every Antigravity model but `gemini-3.8-flash-high` (Antigravity's real id; `-high` is the baked-in thinking level) via droid-re/tools/cliproxyapi/limit-antigravity.py — rerun it after a new sign-in. OpenCode free quota for DeepSeek hit 429 FreeUsageLimitError 2026-10-31.

Droid rows (both homes) keep the exact provider model names; `baseModelId` only picks the Factory profile (gemini-3.8-flash, deepseek-v4.1-flash-1017 (user confirmed OpenCode serves 1017), glm-5.3-flash, gpt-*). User rejected adding fake entries to Factory's registry idea? — I proposed rows instead (registry entries carry Factory routing/billing/flags); confirm if they push back. OpenCode free rows carry OpenCode's models.dev limits: maxOutputTokens 32000 and maxContextLimit 168000 (Big Pickle 160000 input cap; Beam 917504/131072) so compaction (min(250k, maxContextLimit)) fires before the 200K context fills. Unmatched models (MiMo, Big Pickle, Beam) get base prompt, 11 classic tools, no reasoning_effort; fallback max_tokens is CLAUDE_MAX_OUTPUT_TOKENS 32000. OpenCode is Cloudflare-blocking the proxy (error 1010) as of 2026-10-31; never bypass it. Captured 2026-10-31 with droid-re's variant_capture_server.py; pinned rows match Factory's own captures. 2026-10-31: daemon/droid also merged daemon/theme-packs (wallpaper in chats) and zeron upstream.

Script mode for any model (`9fd3d243` droid side, `2261d553` Zeron picker switch, per chat, default = model's own surface). Account flags: `~/.factory/feature-flags-snapshot.json` + user env FACTORY_FEATURE_FLAGS_SNAPSHOT_PATH, so script_tool_models etc. load in airgap (Daemon and CLI). 2026-11-22: that env var was set at neither User nor Machine scope, so the snapshot (which has `mid_conversation_tool_changes: true`) was not being read; airgap then gives compiled defaults plus `AIRGAP_PINNED_FLAGS` (`runtime/feature-flags/src/service.ts:75`). User wants Script ON by default for models Factory lists.

Proxy autostart + sign-in (`5818b532`, `crates/harness/src/droid/proxy.rs`): Zeron startup and each Droid launch start the proxy detached if Droid's settings use it; a run whose model the proxy doesn't list runs `-<provider>-login` (gemini→Antigravity) and waits. The user says agy's CLI keeps logging them out — that is why. Not yet verified end to end (I wasn't allowed to start/stop the proxy myself).

**Why:** the user asked for an industry-standard, maintainable setup with no hand patches inside Factory's code. Build only what the harness needs. Don't chase pieces that weren't recovered and aren't wanted (e.g. @factory/frontend).
**How to apply:** Factory's files change only via import-upstream.ts on droid/upstream. Our changes go on daemon/droid. Re-run parity after any dependency or build change.

## droid-missions-port

*project*

Started 2026-10-31 (side session of the Droid harness work, see [[droid-harness]]): bring Factory Droid's missions (v1; the user's flags have missions_v2 and missions_v2_tui off) and its Mission Control into Daemon on `daemon/droid`.

User's decisions (asked 2026-10-31):
- Mission Control is 1:1 in substance (every view, field, state, control, navigation path) but drawn with Zeron components/theme/wallpapers. Input: all of Droid's keys inside Mission Control AND the same actions clickable; footer hints as Zeron key hints.
- Entry: Mission choice next to Plan in the composer mode control; Mission Control button in a mission chat's header + Ctrl+T; `/missions` picker (list/start/resume/exit). ALSO mission chats live in the sidebar with a mark distinguishing them from normal chats (user asked "do we even need to distinguish?" — answer: yes, mark + state).
- Orchestrator model: DEVIATION — keep the chat's current model on entering Mission mode (Droid would switch to missionOrchestratorModel). Per-role mission models (worker, validator, …) must be pickable from the user's proxy custom models.
- Worker interrupt+chat (`s` in the session viewer): user approved adding `droid.interrupt_worker_session` and `droid.send_worker_message` to our Droid's exec runner (daemon/droid side, parity re-checked) — workers run in-process in the orchestrator, exec had only kill_worker_session. Also approved: our Droid forwards each worker's live session notifications to the exec client (opt-in, wrapped with workerSessionId) so worker transcripts stream live and the activity line matches the TUI.
- "BRING EVERYTHING THAT MISSIONS HAS TO OFFER": onboarding modal, readiness gate, Exit Mission, mission defaults, proposal/run tool displays, handoffs, etc.

State 2026-11-01: committed aaa65d7f (Droid exec additions) + 041e29a3 (Daemon: proto/doc/engine/driver/UI). Mission mode = model_options `missionMode: "on"`. Open: user look-check, "set as mission default", readiness gate R/F actions.

2026-11-01 pivot: Droid gets its own app mode ("harness mode", docs/design/harness-mode.md), fully decoupled from Zeron mode (no Droid in Zeron's lists/pickers/MCP, sessions don't mix, models may still read across). Design rule from the user: Zeron's established patterns win (project switcher on top, sessions fill sidebar, Zeron's picker/transcript/composer); copy Factory only for what Zeron lacks, mix where clearly better. Copy-edit Zeron code only if the end result shares most lines with it. `/missions` removed at the user's request. **Superseded 2026-11-03 by [[droid-native-not-wrapper]]** (no feature cuts for merge-conflict reasons; Factory desktop app is the spec).

**Why:** the user wants Droid 1:1 but native-looking in Zeron, and runs only proxy models (airgapped).
**How to apply:** ask before any other deviation from Droid's behaviour; check the look with the user as each view lands. Design/progress notes live in the shared side-session notes folder (MISSIONS.md).

## install-new-builds

*feedback*

Always install each new Daemon release build for the user (said 2026-11-01). Since 2026-11-20 (session 45, B29f) the installed Daemon is the zgx build: `%LOCALAPPDATA%\Programs\Daemon\Daemon.exe` with `beta\<version>\` beside it (engine, Luau UI, plugins, bundled `bin\droid.exe`); data in `%LOCALAPPDATA%\Daemon`, engine port 27690; Start menu "Daemon" and `zeron://` point at `Daemon.exe`.

**The routine:** merge upstream; `pwsh -File scripts/package-daemon-windows.ps1` (release builds, about 26 min; then Inno Setup 6 builds `target\package\daemon-<v>-windows-x86_64-setup.exe`); run the setup (it stops whatever runs from `Programs\Daemon` itself, `daemon.iss` `StopDaemon`, since Windows' Restart Manager can't shut the windowless engine and Droid and the setup rolled back, exit 5, on 2026-11-20; it closes the user's open Daemon) with `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /LOG=<file>`; open Daemon from the Start menu; `pwsh -File scripts/check-daemon-install.ps1` must show no FAIL. The setup replaces `~/bin/droid.exe` with the bundled one and Windows' Restart Manager closes the Droid that holds it (the one on 37643); Daemon's engine starts it again on open, sometimes replacing it once more in its first seconds, so run the check after it settles. `-SecondLaunch` minimizes the window and launches again: the restore is checkable, but a script can't give the window the foreground (Windows' focus rule), so that line FAILs from a script; the user's Start-menu click is the real check.

The steps below were for the GPUI build and are kept for their reasons (no `.bak` copies; merge upstream first).

2026-11-02 additions from the user:
- **Merge Zeron upstream (`upstream/main`) into the branch before every final release build**, judging each new commit by its diff as usual ([[daemon-philosophy]]).
- **Remove the existing install and put the final build in its place**: don't keep `zeron.<date>.exe.bak` copies around. A running exe can't be deleted, only renamed, so rename it aside, copy the new one in, check the hashes match, then delete the renamed old exe (if Windows still holds it because Daemon is running, delete it once the user has restarted). Keep `DirectML.dll` and the rest of the folder.

CAUTION (learned 2026-11-01): the engine runs as a separate long-lived process (`zeron.exe engine`, ws://127.0.0.1:27654) that survives quitting the app; a restarted window reconnects to the OLD engine, so engine-side changes don't take effect. The engine must be stopped too (Task Manager → end the `zeron.exe` whose command line ends in `engine`); the window then respawns it from the new exe. Killing it from a tool call was denied (auto mode), so ask the user to do it. Check `%LOCALAPPDATA%\Zeron\logs\zeron-engine.log` and the engine's CreationDate to confirm.

An old exe in the install folder that won't delete is the sign: the engine is still running from it (seen 2026-11-06, `zeron.exe.old` held by an engine a build behind). Delete it after the user ends that engine.

**Why:** the user tests every phase in their real app, wants it on current upstream, and doesn't want old builds piling up.
**How to apply:** after each phase of [[droid-missions-port]]-style work: merge upstream → release build → replace the install as above, without asking; never close their running Daemon.

## cliproxy-quota

*project*

2026-11-06: the user asked to delete CLIProxyAPI from the computer and from Daemon/Droid. Done: the process stopped; `droid-re/tools/cliproxyapi/` and `%LOCALAPPDATA%\Zeron\droid-quota.json` moved to the Recycle Bin (the user empties it; the folder held OAuth sign-ins); `CLIPROXY_EXECUTABLE` and `CLIPROXY_CONFIG` cleared; `crates/harness/src/droid/proxy.rs` and `crates/engine/src/droid_quota.rs` removed, so Droid has no usage ring in the composer, as upstream Zeron.

The user also had all 8 custom models removed from `~/.factory/settings.json` the same day (OpenCode, Gemini 3.8 Flash, GPT-6.1 Sol, GPT-6 Luna), so `customModels` is empty and Droid has no model until the user picks a provider.

**How to apply:** don't suggest or rely on the proxy, :8317 or `/v0/management`. Mentions in [[droid-harness]], [[cache-hit-forensics]] and others describe the past setup.

## droid-airgap-local-web

*project*

Decisions from the user (2026-11-02, session "Cache hits / mission UI plan"), all for our Droid build on `daemon/droid` ([[droid-harness]]):

- Our Droid is the user's own harness: change Factory's code at the root, no opt-in env switches. Stay in airgap mode (it is Factory's maintained "no Factory servers" switch, ~105 files); only undo the spots where airgap means "no internet".
- KEEP Factory's backend paths (FetchUrl `/api/tools/get-url-contents`, Exa/You/Parallel search formats, Factory-docs-only mode) for future use; local executors run under airgap beside them.
- KEEP the Software Factory skills: the user plans to make Software Factory work in airgap later and use them.
- Local FetchUrl must be able to read Factory docs (docs.factory.ai) — use the normal Factory-docs prompt bullet instead of the airgap bullet.
- Web search/fetch: TinyFish direct API (agent.tinyfish.ai key, not Monid) by default, with DDG→Bing local fallback; local reader first for fetch, TinyFish fetch for empty/blocked/JS pages.
- TinyFish key: user env var `TINYFISH_API_KEY` (set 2026-11-02, verified: search + fetch work). Droid only — the user declined `tiny-fish connect --all` (no MCP in other agents). Free: search 12k/day 30/min, fetch 1k URLs/day 150/min.
- Delete the `Co-authored-by: factory-droid[bot]` commit trailer.
- Cache-hit % shows only for Droid chats in harness mode (session card row, session + last call).
- Droid titles: use Droid's own `session_title_updated`, drop Daemon's extra title run.
- Mission panel: only fix the raw `custom:...-N` id display (N = list index); don't change the pickers.

State 2026-11-02: all of the above implemented and committed on daemon/droid (df40d29f Daemon side, 44aaa004 Droid side); installed builds in both apps. Droid: `src/tools/executors/client/local-web/` (TinyFish → DDG POST → Bing; local Readability/Turndown reader → TinyFish fetch for thin/blocked pages; address guard), deps @mozilla/readability 0.6.0, linkedom 0.18.13, turndown 7.2.4 (exact pins); parity.ts strips INTENDED_TEXT/INTENDED_TOOLS (all 4 rows identical); README documents it; installed to ~/bin/droid.exe (backup droid.exe.2026-11-01.bak). Daemon: AgentEvent::CacheUsage + SessionTitle, ContextUsage.session_cache/last_call_cache, titles.rs adopt(), `titles_own_sessions`. Deferred: retracted-reply removal (needs transcript "take back text"), live command output (no Daemon feature for any harness).

2026-11-02 (session "verify Droid client/server claims"), user asked to enable local Automations + Missions 2.0 under airgap (uncommitted on daemon/droid, installed to ~/bin/droid.exe, backup droid.exe.2026-11-02.bak):
- Automations: tool registration + /automations ungated, `isAutomationsProductEnabled` true in airgap, every daemon write-back skipped/vetoed (Factory's daemon posted /api/automations/sync to Factory's host every 5 min under airgap — its veto only covered customer-prem origins), computer-automation list skipped. E2E verified: local every-minute automation dispatched and replied. Remote/webhook/Slack/chained stay unavailable.
- Missions 2.0: user chose a code pin over editing the flag snapshot: `AIRGAP_PINNED_FLAGS` (missions_v2_tui only) in packages/runtime/feature-flags/src/service.ts; mode.ts treats cloudSessionSync off in airgap. `missions_v2` (shared context spaces = Factory Context API at /api/context on the Prem host) stays off. TUI mission run not yet tried.
- Known leak left: daemon-core ApiClient does no airgap veto ("left to callers"), so other daemon callers may still reach Factory.
- parity.ts INTENDED_TOOLS/TEXT now include the 7 automation tools; all 4 rows identical.

**Why:** the user wants a Droid that never depends on Factory's servers but still has internet, without carrying runtime switches.
**How to apply:** `parity.ts` needs a list of intended differences once these land; ask before deviating from these.

2026-11-02 (session continuing "Factory Droid client/server architecture"), user chose (asked): Daemon KEEPS `droid daemon` RUNNING (detached, port 37643, restarted within a minute; only it runs the automation scheduler, TUI/exec cores never do), and automation buttons go through a small Droid command (`droid automation pause|resume|run|delete <id>`, our addition) rather than the daemon socket (needs Factory sign-in). Droid's daemon now follows HEARTBEAT.md pause both ways; run-now = `memory/run-requested` file the poller takes at once. Commits: 3b51e541 (droid), c1e78c29 (Daemon). Verified live.
- Found + fixed (79f035b2): our build's session index NEVER opened (`near "B": syntax error`): resolve-plugin dropped `with {type:'text'}` for `.sql?raw`, so the exe ran the embedded path `B:\~BUN\...` as SQL. After the fix a Missions 2.0 lead via exec (`interactionMode: mission`, tag `mission-v2` {kind: orchestrator, missionId: <client-chosen sessionId>, agentModel}) spawned an agent that ran and wrote its file. Without `agentModel` agents use the machine default model (the user's GPT-6.1 Sol row is misconfigured: provider generic-chat-completion-api, 401 from proxy).
- User said no to a faster-but-slower-app release profile; rust-lld linker added to ~/.cargo/config.toml (machine-wide) at their OK.
- Missions 2.0 is hub-and-spoke by Factory's design: agents may SendMessage only their lead ("Workstream agents may only send messages to their orchestrator"). Under exec, agent->lead messages used to hit a hidden second copy of the lead; fixed in c4a9185c (local mission recipient, AsyncResource-bound). Verified round trip Asker->lead->Keeper->lead->Asker in 51 s, all in the exec stream with sender. Test driver: scratchpad m2/drive.py (exec stream-jsonrpc, lead tag with client-chosen sessionId + agentModel).
- Right pane (side chats, Mission Control) stays SOLID as Zeron draws it (panel_bg); the user wants it kept as is (2026-11-02, after I misread "dont let it be the way it is" and started changing it — reverted, never committed). Chat wallpaper stays in the conversation column only.

## cache-hit-forensics

*reference*

Daemon chat → Droid session: `%LOCALAPPDATA%\Zeron\profiles\local\docs.sqlite3`, `snapshots` row `registry1` holds `"harnessSessionId"` next to the chat `"id"`. Droid keeps session totals + last call in `~/.factory/sessions/<cwd-slug>/<id>.settings.json` (`tokenUsage`, `lastCallTokenUsage`), and **per call** in `~/.factory/logs/droid-log-single.log`: `[Agent] Streaming result` lines (`inputTokens` uncached, `cacheReadInputTokens`, tags.sessionId). `messageCallType: session-title-generation` marks Droid's own title calls.

Finding 2026-11-01 (chat "Project Workstreams Overview", Gemini 3.8 Flash via Antigravity/CLIProxy): 91% session hit, but the first call of every user turn got 0% (5/5), ~757k of 1.04M uncached tokens; same account throughout. NOT idle expiry: tested 5-min idle → ~95% hit via proxy, pi (antigravity/) and plain `droid exec` (direct and `--tool-execution-mode script-only`). Prompts under ~16k tokens never cache. Each turn-start miss follows Droid's "tool registry rebuilt" (`skill_loaded_count` log line); plain exec survives that rebuild, so the cause is in the Daemon setup (zeron MCP server → 7 tools vs 4, long-lived stream-jsonrpc process). Follow-up same day with CLIProxy `request-log: true` (logs land in cliproxyapi\auth\logs, sections REQUEST BODY / API REQUEST 1 = upstream Gemini payload): a fresh Daemon Droid chat with identical setup kept 86–99% at every turn start, and upstream payloads across turn starts were byte-identical prefixes (systemInstruction, tools, sessionId, all prior contents). A mid-turn 0% miss also had an identical prefix → Antigravity's implicit cache is best-effort; the morning's 5/5 turn-start misses were upstream, not our stack. Logging turned back off (config.yaml.pre-request-log is the backup).

Titles: Daemon's title run for Droid (`supports_titles` includes Droid, crates/engine/src/titles.rs) launches a separate Droid session in a %TEMP%\.tmpXXXX dir, which also runs Droid's own title generation; Droid titles the real session too. So 3 title model calls per new chat, plus leftover temp sessions under ~/.factory/sessions. Related: [[cliproxy-quota]], [[droid-harness]].

## droid-terms

*project*

The user asked (2026-11-02) to keep these apart for good; `GLOSSARY.md` at the daemon-v2 root holds the definitions:
- **Mission** = Droid Missions 1.0: orchestrator + plan (features/milestones) + workers/validators. Missions page.
- **Workstream** = Factory's UI name for Missions 2.0 (`mission-v2` in Droid's code): a lead + agents, each its own session, agents message only the lead, no plan/state. Workstreams page.
- **Listener** = a permanent agent of a workstream watching Sentry/GitHub/Linear/Slack and feeding the lead (flag `listeners`, old key `workstreams_v2`; in 0.247 "workstreams" meant these). Droid 1.0 removed CreateWorkstream; listeners replace SF-workstream creation.
- **Software Factory** = Factory's server-side system; its record is a **"Software Factory workstream"** (always in full). A workstream can create one (it stores the lead as `missionId`). SF uses automations + signals (connectors). Not built under airgap.
- **Daemon** = this app; **Droid's daemon** = Droid's background service (`droid daemon`). Never say "the daemon" bare.

**Why:** "workstream" means two different things in Factory's code, and Daemon/daemon collide.
Sources: droid-re notes `98-delta-1.0.0.md` ("Missions v2 becomes Workstreams, with listeners"), `30-mission-control.md`, `01-SYNTHESIS.md` — read droid-re notes BEFORE defining Droid terms (user asked, 2026-11-02).
**How to apply:** use these words in UI copy, docs, commits and replies; code identifiers keep Droid's names (`mission_v2`). Related: [[droid-missions-port]], [[droid-airgap-local-web]].

## droid-native-not-wrapper

*feedback*

Decided 2026-11-03 after the port review (`references/droid-port-review.md`, Factory app RE in `Documents/Reverse Engineer/factory-re`):

- **Spec order:** the Factory desktop app first, then Droid CLI/`droid/`. Take everything learned from the Factory app (roster Waiting on you/Working/Idle/Archived, agent archive, agent opens as its own view, lead "N waiting · View Agent" card, sidebar Workstreams section, New Workstream form, Workstream Defaults).
- **Plumbing:** Daemon becomes a client of `droid daemon` (airgap auth via the synthetic `airgapped-token`). Our droid daemon **outlives** Daemon (keeps automations firing), unlike Factory's child daemon; take Factory's stale/second-instance detection.
- **PR zeronsh/zeron#1131's driver wins are adopted** (requestId settings barrier, plan proposal markdown + per-access approval, empty-panel guard, subagent header check + drain, stream edge cases, cache-hash rule, installers, fixture tests).
- **No sandbagging:** keeping the Zeron diff small to avoid merge conflicts is NOT a reason to cut or bend features. Workstreams, missions, Software Factory, automations must feel native (like Codex/Claude Code in their apps), not a UI wrapper for Droid. Use Zeron primitives where they fit, custom components where they don't, always in Zeron's design language.

- **Balance (same day):** where it doesn't cost the feature, still edit in the way that causes the fewest merge conflicts, in both Droid and Daemon: new files/modules, small hooks into upstream code.

- **Rebuild, not wrapper (2026-11-03, later):** harness mode = the Factory desktop app rebuilt in Rust/GPUI, 1:1 parity with everything Factory's app has. Zeron mode isn't the priority. Harness mode may look and lay out unlike Zeron mode when a feature needs it; keep only Zeron's design language. No backward compat, migrations or fallbacks (single user, no serious data yet). Differences from Factory go in `references/factory-deviations.md`, and still need a think-through first. ADR `docs/adr/0003-harness-mode-rebuilds-the-factory-app.md`. The user wants Matt Pocock skills used (codebase-design for seams, domain-modeling, tdd).

- **Look: native, not pixel parity (2026-11-05).** The goal is not to make Zeron look like Factory. Zeron's own features already beat Factory's. The Factory-introduced features (Workstreams, Mission Control, Automations, agents and subagents, specs) look scuffed in Daemon because they were built by reusing Zeron's chat primitives as much as possible, which the user now calls a mistake. Design those features freely in Zeron's design language so they feel like they belong ("free flowing"), with their own surfaces where the chat shape doesn't fit. Factory still decides behaviour, states and wording; it does not decide the pixels. UI map and screenshots: `references/ui-map/` (factory-app/, daemon-app/).

**Why:** the user said minimising change for merge conflicts "is sandbagging the app".
**How to apply:** supersedes the 2026-11-01 "copy Factory only for what Zeron lacks / copy-edit only if most lines shared" rule in [[droid-missions-port]]. Also recorded in `AGENTS.md`.

## slash-commands-rule

*feedback*

A Droid chat's `/` popup offers a Factory command only when Daemon has no click path for it, and never under a second name. Removed on 2026-11-04: `/pin`, `/favorite`, `/cost`, `/model`, `/rewind-conversation`, `/rename`, `/fork`, `/new`, `/clear`, `/settings`, `/help`, `/copy`, `/btw`, `/compact`. Kept: `/compress`, `/handoff`, `/context`, `/create-skill`, `/readiness-report`, `/readiness-fix`.

**Why:** the user saw `/compress` and `/compact` side by side and asked "why tf are there two commands for same shit", and said a command for something doable by hand adds nothing ("/cost opens the session details that was already there").

**How to apply:** before adding any slash command (Factory's or new), check whether a button or menu already does it; if so, leave it out and note it in deviation 33. The rule lives in `AGENTS.md` ("Native, not a wrapper"). Kept because nothing else does them: compress, handoff, context, create-skill, readiness, migrate (turns Ledger on, 2026-11-05). Related: [[check-before-building]], [[no-factory-account-concepts]].

## check-before-building

*feedback*

When investigating turns up something that differs from Factory (or any change the user hasn't asked for), stop at the finding. Report what Daemon does, what Factory does (with its code line), whether a `references/factory-deviations.md` row exists and who decided it, and ask. Start building only on the user's yes.

**Why:** 2026-11-04, after fixing picked `/` commands, I found `/fork` opens a side chat (deviation row 23, decided "me", never approved) and announced I'd build Factory's version, already reading its dialog code. The user stopped me: they wanted to keep the side chat, and were angry that I "immediately hop onto building instead of checking things first". Earlier sessions made the same mistake by building row 23 without asking.

**How to apply:** a row whose "Decided by" isn't **user** is a question for the user, not a to-do. Treat "I'll build X next" as a question to ask instead. Related: [[verify-real-ui-path]], [[no-factory-account-concepts]].

## verify-real-ui-path

*feedback*

Before calling a harness-mode feature done, trace it through the path the user actually takes in the app, not just the parser or a unit test. 2026-11-04: `/cost`, `/context` and every other Factory command reached Droid as chat messages, because picking a command from the `/` popup inserts an invocation chip (`Invocation::link()`), not the text `/name`, and the interception only matched plain text. Rewind and `/create-skill` opened their new chat on Droid's forked session with an empty Zeron doc (seam 1 isn't done), so rewind looked like it deleted the chat. The Mission slider's title was drawn at 15pt beside 13pt menu rows.

**Why:** the user tests every build by hand and found all of these in minutes. They were angry that this happened with the Factory app's code available as a reference ("YOU HAVE THE FACTORY APP REFERENCE... ALWAYS CHECK IT").

**How to apply:** for each behaviour, (1) read Factory's code for it (`factory-re/extracted/pretty`) before building or answering, and quote the line; (2) list the real entry points (typed, picked from a popup, keyboard shortcut, button) and the state the result lands in (doc history, store, archived chats), and cover each with a test or a check; (3) match neighbouring UI's sizes and row styles. Related: [[no-factory-account-concepts]], [[droid-native-not-wrapper]].

## no-factory-account-concepts

*feedback*

When porting a Factory feature into harness mode, leave out every part that only means something with a Factory account: Factory Standard Credits, usage/limits left, Factory's built-in models and their fast variants (`/fast`), cloud sync, Factory's gateway. Text that merely names such a concept goes too (2026-11-04: the `/context` card's "…not Factory Standard Credits" line was removed; `/cost` opens the session card without a credits section; `/fast` dropped).

**Why:** the user runs Droid airgapped on their own custom (BYOK) models through CLIProxy ([[cliproxy-quota]], [[droid-airgap-local-web]]); there is no Factory account, credits or Factory models. Copying Factory's list wholesale ("Factory is the spec") without that check produced dead commands, and the user called it a basic common-sense miss. When they asked about the credits note, I flip-flopped twice; they wanted a plain answer: Daemon has no Factory credits, so the line goes.

**How to apply:** before recommending or building any Factory command, screen or line, ask "does this only work or only make sense with Factory's backend or Factory's models?" If yes, leave it out and record it in `references/factory-deviations.md` — don't recommend it to the user. Give one clear answer; don't reverse a stated position just because the user pushes back with a question. Read the question for what it asks.

## droid-seam2-daemon-store

*project*

Seam 2 in `references/factory-parity-ranking.md` was decided by the user on 2026-11-04: **option B, the daemon is the store.** A harness-owned per-session store mirrors Factory's renderer store (renderer-index.js:98600-98800), filled by `daemon.load_session` on open plus live notifications, and read by a new harness transcript view (seam 3). Droid chats stop writing transcripts into Zeron's session doc. The doc keeps only what the shell needs (sidebar row, title). No new AgentEvent variants.

**Why:** one source of truth, the same as Factory. Option A (an `AgentEvent::Droid` variant plus a doc container, like Mission's) would keep two copies to reconcile. The user accepted losing cross-device sync of Droid transcripts.

**How to apply:** build seam 1 (rank 36) and ranks 19-25 on this store, and don't add proto or doc parts for Droid state. Tier sizes don't matter to the user, since everything gets finished. Rank 52 (Mission 1.0 reading Droid's files) must be fixed: no fallbacks. See [[droid-native-not-wrapper]] and [[droid-missions-port]].

## github-origin

*reference*

Created 2026-11-05 at the user's request so cloud sessions can work on Daemon: https://github.com/fatelessdev/daemon-v2 (private). `origin` = that repo; `upstream` = zeronsh/zeron (push disabled). Pushed `daemon/droid` (default branch, cloud sessions start there) and `main` (plain Zeron). The `archive/*`, `daemon/theme-packs` and `droid/upstream` branches are local only. gh CLI is signed in as `fatelessdev`.

GitHub Actions is turned off in the repo's settings (2026-12-10, the user). Zeron's `.github/workflows` stay in the tree untouched so upstream merges don't conflict; don't delete them. If a PR shows stale failed checks, `gh run delete <id>` clears them.

The repo must stay private: `references/re/factory-re.zip` holds Factory's app code. references/ is tracked; nested clones and bulk eval data are excluded via `.git/info/exclude`. Related: [[commit-after-in-app-test]].

## commit-after-in-app-test

*feedback*

2026-11-04: asked "commit now or after your in-app check?", the user answered "After the test". I had already committed under /goal stop-hook pressure and had to undo it (`git reset --soft HEAD~1 && git reset`).

**Why:** the user tests every change in the real Daemon app before it goes into history.
**How to apply:** when built work waits on the user's in-app check, leave it uncommitted and ask; never treat a /goal stop-hook loop as permission to commit. A draft commit message can be kept in the scratchpad for later. Related: [[separate-commit-from-build]], [[install-new-builds]].

**2026-11-15 (session 16), for the zgx move's build rounds:** the user said "just run every build thing that the research is done for and finish it and test it too and commit it for the driving the app manually use haiku 5.5 at the very end". So in those rounds a brief's work is committed on the worktree branch once it is reviewed and its tests pass (nothing pushed); the in-app try is the Haiku check at the round's end ([[in-app-check-by-haiku]]), not the user's own. Outside those rounds the rule above stands.

## factory-re-folder

*reference*

When the user says "factory re" they mean `C:\Users\dashi\Documents\Reverse Engineer\factory-re` (`extracted/`, `notes/`, `runtime/`, `scripts/`, `tools/`). Sibling folders there: `droid-re`, `amp-re`, `capy-re`, `kuro-re`.

`references/re/factory-re.zip` in daemon-v2 is the copy AGENTS.md points to. Checked 2026-11-06: every file in both copies is identical (`extracted/pretty/*`, `notes/*`), but the zip lacks 513 entries the Documents folder has: the raw lazy-loaded renderer chunks in `extracted/app/.vite/renderer/main_window/assets`, `app/.vite/build`, `node_modules`, `package.json`, and `tools/app-1.1.0.asar`. (`runtime/` and `scripts/` are empty.)

**How to apply:** grep the Documents folder when deciding Factory behaviour; a grep of the repo copy can miss code that lives only in a lazy chunk.

Related: [[droid-native-not-wrapper]]

## separate-commit-from-build

*feedback*

Don't bundle `git commit` and a release build into one background task: run the commit in the foreground (it takes under a second here), then start the build as its own task. Report how long each took.

**Why:** on 2026-11-04 the user asked why "a commit bg task" was taking 10 minutes. The commit had finished at once; the release build sharing the task was the slow part (about 11-13 minutes, mostly thin LTO in the final link).

**How to apply:** any commit-then-build sequence, including the install routine in [[install-new-builds]].

## verification-skills-broad

*feedback*

Daemon has two project skills built from Cursor's pstack `create-verification-skill` and `create-formal-verification-skill`: `.claude/skills/verify-droid-harness` (drives a real `droid daemon` and the app) and `.claude/skills/verify-droid-routing-formal` (TLA+ models plus fake-daemon Rust confirm tests). Findings live in `references/harness-findings.md`.

Rule (user, 2026-11-06): every change to harness mode updates these skills in the same change, and the checks cover the whole harness surface (approvals, routing, roster, shared folder, Ledger, listeners, automations, missions, launch, screens), taken from Factory's feature list. Don't restrict them to the one area being touched.

**Why:** the first pass aimed the skills narrowly at workstream routing, so the code-reading review found more bugs. That included the worst one, a parked lead auto-refusing its agents' approvals, which the model left out because it stopped at the driver.

**How to apply:** after a harness change, rerun the relevant checks. Add a journey, test or model for any new behaviour. Move each skill's sync commit only after confirming it still describes the code. Widen to features nobody has checked yet: drive the app, not just the protocol. See [[droid-harness]], [[check-before-building]], [[verify-real-ui-path]].

## factory-not-gospel

*feedback*

User, 2026-11-06, while harness bugs were being fixed: "somewhere even factory code could be sloppy or wrong so don't try to imitate there use your own brain".

**Why:** Factory is the spec for behaviour, but copying it line for line also copies its bugs (a missing timeout, a race, a dropped frame).

**How to apply:** read Factory first, as AGENTS.md says. Where its behaviour is clearly a flaw, not a design choice, build the sound version without stopping to ask. Still add the row to `references/factory-deviations.md` with the reason, and mention it in the report. Product-shape choices (which screen shows what, wording, which states exist) still follow Factory or get asked. This refines [[check-before-building]].

## re-knowledge-saved

*reference*

- `references/re/factory-map.md`: Factory desktop renderer areas → line ranges → minified names → Daemon file, plus facts learned by running Droid's daemon. The fine-grained index is the `R:n` citations in code comments (grep `R:[0-9]` in crates). Add to the map after any new decoding.
- `references/verification-plan.md`: the model→trace→test→prove-break loop, TLA+ models done, what's left, and GPUI/engine gaps. The nine Droid harness items were finished 2026-11-06, so what's left is the rest of the codebase (sync command ledger first) and the screens. Update it with every model.
- `droid/packages/daemon-sdk` carries Factory's own comments on behaviour the renderer has minified (for example why `clearStalePromptsOnResume` keeps a concurrent tail). Read it beside the bundle: it explains the reason, not only the rule. It can differ from the desktop app, which still wins.
- TLA tools are installed at `C:\Users\dashi\tools\tla` (`jdk-21.0.13+9-jre\bin\java.exe`, `tla2tools.jar`), moved out of a temp scratchpad on 2026-11-06.

**Why:** the user didn't want to redo the decoding every session. Before 2026-11-06, factory-re's notes stopped at Nov 3, and everything decoded later lived only in code comments.
**How to apply:** read these before grepping the bundle; write new findings back. See [[droid-harness]], [[verification-skills-broad]].

## opencode-providers

*project*

2026-11-07 the user asked to use DeepSeek through OpenCode (Zen/Go) in Daemon, modular so providers can be switched, showing usage, cache hit and 5h limits. Their answers:

- **Provider UI**: build Factory's Settings › Custom Models page 1:1 (daemon.list/upsert/delete/test_custom_model), plus a deviation: provider presets (OpenCode Zen, OpenCode Go, custom) filling base URL, format, headers, and the model list from the provider's `/v1/models`.
- **Plan**: OpenCode Go (`https://opencode.ai/inference/go`, DeepSeek on `/openai/v1/chat/completions` → Droid `generic-chat-completion-api`). Free models 403 outside OpenCode itself.
- **Session header**: Go requires `x-opencode-session`; Droid sends no session header to custom models. Decided: small Droid hook, an `extraHeaders` value `{sessionId}` is replaced by the Droid session id per request.
- **Limits**: Go meters from `GET https://opencode.ai/zen/go/v1/usage` (Bearer key; opencode also sends `x-opencode-org-id`) → `{usage:{rolling,weekly,monthly:{status,percent,resetsAt}}}` (opencode `packages/core/src/usage-limits.ts`).

Cache hit and context already show for Droid chats (`session_token_usage_changed` → CacheUsage). Related: [[cliproxy-quota]], [[no-factory-account-concepts]], [[check-before-building]].

2026-11-07 setup: `~/.factory/settings.json` holds exactly three Go models (user's pick): DeepSeek V4.1 Flash (default), GLM-5.3-Flash (both chat completions) and Muse Spark 1.3 Contributor (provider `openai`, Responses). Ids `custom:opencode-go-<model>`, apiKey `${OPENCODE_API_KEY}` (user env var, set by the user; never write the key yourself), header `x-opencode-session: {sessionId}`. Daemon's `%LOCALAPPDATA%\Zeron\opencode-go.json` = `{"env":"OPENCODE_API_KEY"}`. Muse needs "Allow paid endpoints that train on request data" in OpenCode's privacy settings (user's call).

2026-11-20: at the user's request ("every model shows"), every current paid Go model was added the same way, 28 in all, through `daemon.upsert_custom_model` (via the engine's `DroidDaemonCall`), formats from models.dev's `opencode-go` entry: `@ai-sdk/anthropic` → provider `anthropic`, baseUrl `https://opencode.ai/inference/go/anthropic` (the SDK adds `/v1/messages`); `@ai-sdk/openai` → `openai` on `.../go/openai/v1`; the rest chat completions. Each format answered a live `droid exec` test. Left out: deprecated and `-free` models, and Gemini (Google format, which Droid can't speak). The user's rule for model lists: what an agent or provider itself withholds stays hidden; anything Daemon hides should show. On 2026-11-20 Daemon hid nothing (Droid's airgap drops its built-in Factory models itself; Codex's `hidden` flag is Codex's). A "hardcoded" model in the picker is a chat's saved model shown as a selected-only row, not code.

2026-11-24: the user asked for an out-of-the-box installer and, told the key can be pulled out of it, chose "bake the key and models into the exe". `package-daemon-windows.ps1 -BakeOpenCodeKey` makes `daemon-<v>-windows-x86_64-setup-opencode.exe`: the OpenCode rows of `~/.factory/settings.json` with the `OPENCODE_API_KEY` value written in (not `${...}`), the default model, and `opencode-go.json` `{apiKey}`; `dist/windows/seed-factory.ps1` merges them at install, keeping rows the settings already have. The plain setup still carries no key. The Claude-plan rows are baked too (user: "bake the claude ones too"), but they hold no key: they work once Claude Code is signed in on that PC; the Claude login is never baked.

## whole-app-sweep

*project*

On 2026-11-10 the user asked for a sweep of the whole app, area by area: gaps against Factory, code-read bugs (races and the like), frontend glitches, performance, sloppy code. They asked for a handoff document that is kept up to date constantly: `references/sweep/HANDOFF.md` (goal, what's covered, what's fixed, what's found, what's left, open questions).

**Why:** harness mode feels half-baked beside Factory's app, and the user can't put all of it into words, so the sweep has to find it.

**How to apply:** read the handoff first in any session touching this; update it in the same change as any sweep work. Don't wait on test builds: start them in the background and read the next area (user's instruction). User is on Windows using the GPUI app, not zgx. Related: [[droid-native-not-wrapper]], [[commit-after-in-app-test]], [[build-env-windows]].

## stop-at-95-percent

*feedback*

On long autonomous work (the whole-app sweep), stop at 90% of the 5-hour usage limit. The user first said 95% on 2026-11-10 during [[whole-app-sweep]] ("also stop around 95% 5h limit"), then confirmed 90% the same day when asked which one holds ("keep it 90%"). The entry keeps its old name.

**Why:** not stated; my reading is they want to keep a little of the window for themselves and not have work cut off mid-edit.

**How to apply:** check `mcp__ccd_session_mgmt__get_usage` now and then during long runs; before reaching 90%, bring the handoff document up to date and end the turn cleanly.

## zgx-wait-for-windows

**Lifted 2026-11-14.** Upstream v0.3.0 is "the zgx app's first stable release" and 0.3.4 ships Windows terminal tabs; the user asked for a plan to move everything Daemon built on GPUI to zgx. The notes are the folder `docs/zgx/`: `HANDOFF.md` is the short page that is always true as of now (the handoff prompt, where it stands, what to do next, an index); findings, briefs, decisions and the dated log each have their own file, so sessions on several accounts don't edit the same one. Read `HANDOFF.md` before any zgx work, then only the files its step names, and write findings into the file the index gives as you go (the user runs short sessions across several accounts and resumes from that folder; they chose the folder over one big file on 2026-11-14, when the single `docs/zgx-migration.md` had grown to 171 KB). What follows is history. The user says "plugin" and "template" interchangeably (their words, 2026-11-14: "make sure to correct me and not take it at face value"): in zgx a plugin is a sandboxed add-on and a template is Zeron's own interface files replaced one by one, so work out which is meant and say so.

*project*

Don't build, launch, fix or plan a move to zgx (`apps/zgx`) until Zeron officially ships it for Windows. User, 2026-11-10: "zgx still has a ton of issues on windows leave it for when it officially arrives for windows".

**Why:** it compiles on Windows after a one-line fix (a `HarnessId::Droid` arm in `apps/zgx/src/updates.rs`) and opens a window, but the user finds it full of problems there. A debug build also looks for a staging engine and staging data, not Daemon's.

**How to apply:** zgx being parked does not put the GPUI side back in scope: the user said the same day to keep GPUI out of the sweep ("still dont work on GPUI part remove it from the scope only all the rest"). Sweep the driver, the engine, Droid and the shared crates only; fix GPUI code only for a bug the user reports. On each upstream merge, check whether zgx's Windows support has been announced before raising it again. See [[whole-app-sweep]].

## daemon-only-droid-client

*project*

The user, 2026-11-14, asked about a Droid chat's queue on zgx: "forget about factory desktop app or cli compatability ... we're only using the harness through zeron now". Droid's daemon has one client that matters, Daemon. Factory's code is still the spec for how a Droid feature behaves.

**Why:** I had framed a design question around messages queued from Factory's app or the CLI; the user doesn't use either on these sessions.

**How to apply:** don't count "another client changed the session" as a requirement or a risk, and don't raise it in questions. My reading, not the user's words: this covers Factory's app and the `droid` CLI used by hand; Droid's own background work (automations, workstream agents) is still Daemon's to follow. Related: [[droid-native-not-wrapper]].

## test-it-yourself

*feedback*

The user, 2026-11-14, handed a five-step in-app checklist for the Droid mirror: "i aint doing this shit you run a script to manually monitor or if possible to do it all yourself ... i want to do as less as possible only if there's no way shall you tell me what to do then".

**Why:** manual test passes cost the user time they don't want to spend; they had just done one for session 3.

**How to apply:** before listing anything "to try", do it: drive a real `droid daemon` (the `verify-droid-harness` skill), script the engine's RPC, read the doc, logs and process list, drive zgx (`--inspect`) where a window is needed. Tell the user only the steps nothing here can reach (their phone, a process I'm not permitted to stop), each with why. Whether my own run stands in for the in-app try before a commit ([[commit-after-in-app-test]]): 2026-11-14 (session 7), asked about the zgx mirror work (all targeted tests plus the full real-Droid run green), the user picked "Yes, tests are enough" and it was committed. My reading, not their words: this covers engine and driver work that a real-Droid run exercises; for something only visible in a window, look at it in zgx yourself before committing, and ask if neither covers it.
2026-11-15 (session 14): "dont do any testing" (session 12) meant only driving the app's UI by hand and taking screenshots, which spends tokens. Ordinary tests (cargo tests, headless page tests, scripts) are always run after a build, with short output.


## research-in-parallel

*feedback*

The user, 2026-11-14: "can you not proceed with the other research stuff that is left from the doc and keep updating it cause checks and tests and builds or even subagents implementing take too much time so to parallize the work".

**How to apply:** on the zgx move (`docs/zgx/HANDOFF.md`), never idle on a background build, test run or implementing subagent: take the next unticked research item (R8 groups in 5.1, then the rest of section 7), write it into the plan file and commit that file as each batch lands. Related: [[zgx-wait-for-windows]].

## test-zgx-apart-from-installed-daemon

*feedback*

The user, 2026-11-15, while a test zgx ran beside their installed Daemon: "is there a way to not ufck the existing daemon that is running???". A test zgx (or any test engine) is launched only with `ZERON_ZGX_ENGINE_DATA` set to the test folder (`%USERPROFILE%\.daemon-zgx-test`), `ZERON_DROID_DAEMON_PORT` set to a `serve.ts` Droid's port, and `FACTORY_HOME_OVERRIDE` set to that Droid's home.

**Why:** without the port the test engine stops whatever holds Droid's daemon port 37643 and starts its own, which is the user's working Droid daemon; it happened several times on 2026-11-14.

**How to apply:** use the recipe in `.claude/skills/verify-droid-harness/features/zgx-app.md`; never 37643; stop only processes the session started itself, and tell the user which test processes are left running. Related: [[test-it-yourself]], [[zgx-wait-for-windows]].

**2026-11-22: kill by PID, never by image name.** A Claude-plan abort test ran `taskkill /F /IM droid.exe` to kill its own `droid exec`, and it also killed the user's installed Droid daemon (the installed Daemon restarted it, interrupting any running turn). Stop a test `droid`, `claude` or `zeron` only by the PID it was started with (`Start-Process -PassThru`, `$!`, or a command-line match on the test home), never `taskkill /IM`, `Stop-Process -Name` or `pkill`.

**2026-11-15 (session 16): the rule did not hold.** A test zgx launched with `ZERON_DROID_DAEMON_PORT`, its own data folder and `FACTORY_HOME_OVERRIDE` still had its engine stop the user's Droid daemon on 37643 (`zeron_harness::droid: stopping what holds the droid daemon's port ... identity=Factory`; the installed Daemon restarted it). Some engine path ignores the override. Until that is found and fixed (`docs/zgx/briefs/B6-in-app-check.md`, "Run 1"), launch no test zgx or engine. Found the same day (`docs/zgx/findings/5.21-test-engine-droid-port.md`): every managed engine runs the daemon keeper (`daemon.rs` `keep_running`), which knows only 37643; the override can't help until 5.21's fix and launch guard are built.

## research-on-fable-build-on-opus

*feedback*

**Reversed 2026-11-16 (session 21; the entry keeps its old name).** The user: "maybe they used fable to od research in that sessions thats why it hit the usage limit so fast sooo uhh dont do the same mistake use opus for research only". Session 20 had handed two research rows to Fable subagents and hit its 5-hour limit nine minutes later. So: a research step on the zgx move goes to an Opus 5.5 subagent at high effort, whatever model the planning session is; never to a Fable subagent, and a Fable planning session doesn't do the long reading itself. Builds still go to Opus 5.5 builders; in-app checks still to Haiku 5.5 ([[in-app-check-by-haiku]]). The same day: "dont worry about the fable and wekly limit usage", so the 93% weekly Fable stop is lifted (the 90% 5-hour stop in [[stop-at-95-percent]] was not named and stands: my reading). What follows is the earlier rule, kept for its other points (the cheap-model in-app checks).

The user, 2026-11-15 (session 11, an Opus 5.5 session that had done R8 research while a build ran): "im running multiple acounts multiple sessions and doing research only with fable and implementing with opus ... cease all research (complete the ongoain one) and only focus on building and implementing".

**Why:** the user splits the zgx move across accounts and sessions by model: Fable sessions read and write the findings, Opus sessions build. An Opus session doing research duplicates or collides with a Fable session's.

**How to apply:** check which model this session is. On Opus, do no research on the zgx move: no new `findings/` files, no R-steps, no R8 rows; build and implement from what the findings and briefs already say, and when a build needs a fact no finding holds, read just enough code to build it and leave the rest to a Fable session. In-app checks (driving zgx through the inspector, writing the repeatable check script) go to a Sonnet subagent, not Opus, to save usage (the user, 2026-11-15: "cant we do it using a cheaper model like haiku or sonnet"); the Opus builder hands over notes on what to check, and the checker takes over from them rather than starting again; a check the builder already drove isn't run again on Sonnet. On 2026-11-15 (session 16) the user asked for Haiku 5.5 at high effort for B6's in-app check, with two conditions: it asks the planning session when stuck, and the planning session checks its work against the evidence because it is Haiku ("do make sure it did it work and diligently"); use Haiku that way for later in-app checks unless the user says otherwise. If a check (headless and in-app together) costs about 10% of a 5-hour window or more, the user would rather try the page by hand; B5's Sonnet check was measured to decide (`docs/zgx/decisions.md`). This supersedes [[research-in-parallel]] for Opus sessions: while a build or subagent runs, review, test or prepare the next brief instead. On Fable, research as before.

## build-only-on-ticked-research

*feedback*

The user, 2026-11-15 (session 11), after asking whether the pieces being built had their research ticked off: "write somewhere that work shall be only started on the ticked off research ... or first do research then build it".

**Why:** a build started on research that isn't finished builds on guesses; the user wants the research done (and ticked) first so builds follow Factory's code, not a half-read finding.

**How to apply:** before writing or handing out any zgx brief, find the piece's row in the R8 worklist (`docs/zgx/findings/5-ledger-and-worklist.md`) or its step in `docs/zgx/research.md`. Ticked: build it. Not ticked: don't brief it; it goes to a Fable session as research first ([[research-on-fable-build-on-opus]]). A piece covered by a decided finding inside an unticked group (as B3's autonomy chip in 5.8) is not enough on its own: say so and ask before building it. The one exception the user allowed: 5.14 (Opus-written, ticked) stands without a Fable check, since B4 was already built on it.

## reading-survives-compaction

*feedback*

The user, 2026-11-15 (session 11), after B5 (the Automations page) made 264 read steps to 24 writes and re-read the same sources after each of its two compactions: "i dont want it to read any less ... if it started writing the findings to a file or called subagents to save up on context so it'll survive the compaction and dont have to reread the files thats good thats what we need to tackle". Then: at the end, keep what must outlive the session (consolidated if it's spread over partial files) and delete the rest; then yes to six improvements, and "a particular caveat with many MDs is to keep them fresh, so handle that too".

**Why:** thorough reading is wanted; the waste is losing it at a compaction and paying for it again (B5: about 62M cached tokens in 40 minutes, about 230k per step, the cost coming from context size times steps). Kept Markdown goes stale as Zeron and Droid change, and a stale note misleads.

**How to apply:** never tell a subagent to read less or build sooner. The rules are written once, in `docs/zgx/briefs/README.md` ("Every brief"), and every brief points at them: notes as it reads; big surveys through an Explore subagent; check a summary's fact in the source before building on it; near the context limit, hand over to a fresh subagent from the notes rather than compact again; at the end one consolidated keep-file, the rest deleted. The planning session decides what's kept and merges it into `docs/zgx/reference/` (builder's notes, not findings, so it doesn't collide with the Fable sessions; maps not copies; one file per topic; front matter `checked` + `sources`). It cuts a big page into several small briefs (same reading, smaller context per step). Freshness: `bun docs/zgx/reference/fresh.ts --rev <code branch>` lists notes whose sources changed since `checked`; run it before a brief that points at a reference, after each upstream merge, and at each session's end; correct, move `checked` forward, delete references nobody uses. The planning session sorts its own scratchpad the same way. Related: [[research-on-fable-build-on-opus]].

Raw notes that an agent or session has already consolidated into a keep-file are left alone (the user, 2026-11-15): merge the keep-file into `docs/zgx/reference/`, and don't re-read or re-merge the raw notes behind it.

## in-app-check-by-haiku

*feedback*

The user, 2026-11-15 (session 16): "use haiku 5.5 high to do the tests by driving the UI", "tell it to ask you if it gets stuck somewhere and since its haiku do make sure it did it work and diligently at that", later "for the driving the app manually use haiku 5.5 at the very end", and "save the running live tests on the app ... as a note".

What it is: an Agent subagent on Haiku 5.5 at high effort launches a test zgx beside the user's Daemon and drives its UI through the zgx inspector (`zi.ts` commands `click`, `fill`, `tree`, `find`, `frames`, `key`), with screenshots, item by item from a check brief. The first one and the template for later ones: `docs/zgx/briefs/B6-in-app-check.md` (rules, paths, start steps, items, "Run 1" with results and the incident). Evidence goes to `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-<name>/` in the worktree (`NN-<item>.png` and `checks.md`). The launch recipe is the `verify-droid-harness` skill's `features/zgx-app.md` (its own `serve.ts` Droid, its own data folder, never port 37643).

**Why:** the user wants as little in-app work as possible ([[test-it-yourself]]), but Haiku is the cheapest model and can be sloppy, so its word alone is not proof.

**How to apply:**
- Run it once, at the end of a build round, covering everything built since the last run; the checker builds nothing (the planning session rebuilds the engine and zgx from the worktree first) and changes no code.
- Its brief tells it: never touch the user's Daemon or the Droid daemon on 37643; no PASS without the inspector lines and a screenshot; when stuck, stop and message the planning session (SendMessage), don't guess.
- The planning session reads every screenshot and the quoted inspector lines itself before believing a PASS, and writes the result into the check brief's "Run N".
- After the run, stop only the checker's own `serve.ts`, test zgx and test engine, matched by their exe paths in the worktree.
- **Until B8 (`docs/zgx/briefs/B8-test-engine-port-guard.md`) is committed and its launch script's dry check passes, no test zgx is launched** ([[test-zgx-apart-from-installed-daemon]], finding 5.21): a test engine's Droid keeper still stops the user's Droid daemon. After B8, launch only through the skill's `scripts/zgx-test.ps1`, which refuses an engine without the fix.

## zeron-first-where-covered

*feedback*

The user, 2026-11-17 (session 26), on the roster's Q1 (where an agent opens): "tbh i don't want factory behaviour for stuff zeron already has covered like im thinking split panes will do a wonder full job here first remove the factory bias and then think from a neutral stnadpoint what would be the best".

**Why:** Factory is the spec for what Droid's features do, but where Zeron already has a piece doing the same job (split panes, the composer dock, session rows, the sidebar), copying Factory's shape on top of it gives a worse, less native app.

**How to apply:** for layout and placement where a Zeron piece covers the job, set Factory aside, compare the options on their merits (what you can see at once, clicks, screen size, code), and recommend the best one. Factory still decides states, rules, guards and wording ([[factory-not-gospel]]). Any result that differs from Factory still gets its row in `references/factory-deviations.md`. First applied: 5.22's answers (Q1 split beside the lead, Q9 no Subagents tab, Q10 Zeron's session row, Q11 no header).

**Restated hard, 2026-11-18 (session 34),** at screenshots of the New Workstream dialog and Workstream settings: "fuck factory where zeron already has an interface for both workstream settings and that card popup ... When i said i want factory features or 1:1 i wanted the options and features in zeron's form factor". The dialog's faults: the name field not on one line with the symbol (flag) button, a messy folder picker, the line under it, the "Enter to start" hint; "Nothing like the clean interface that zeron has". The user is also angry that every implementation leaves a bug behind.
**How to apply, concretely:** before drawing a Daemon screen, find the Zeron screen that does the same kind of job and copy its layout, spacing and component use row by row: a dialog that names a thing with a symbol follows `ui/screens/shell/project_editor.luau` (tile beside the name in its head); a settings page follows `ui/ds/settings.luau` (Page, Section, Group, Row) as Zeron's own pages use it. Then put Factory's options and actions into that shape, none dropped. No extra hints or labels Zeron's version doesn't show. Check the result against a screenshot of the Zeron original before calling it done.

## ui-choices-as-zgx-mockups

*feedback*

The user, 2026-11-17 (session 26): questions came back as "give pros and cons", then "i am not familiar with zeron's zgx version DO ONE THING MAKE HTML ARTIFACTS", "make them perfect as zeron does it today for all options show the transition too maybe animate it", and "check the artifacts u already made want it like that" (the Automations mockup, a 1440x900 zgx frame in Zeron Dark with a screen switcher).

**Why:** the user doesn't know zgx's pieces by name (panel tab, dock, split), so words alone don't let them choose.

**How to apply:** for any UI or placement choice, publish an HTML artifact that draws zgx's real window (Zeron Dark tokens from `apps/zgx/ui/ds/themes/zeron-dark.json`, sidebar 277 px, panel 420 px, the composer with its dock, panel tabs, split panes), one screen per option, each replaying the click and its transition with a step caption, and pros/cons under it. Then ask with AskUserQuestion: 3 options, the recommended one first. Example: "Roster on zgx", https://claude.ai/artifact/22Jm4NhRYBA8kJ7CDAdohx.

**Narrowed 2026-11-17 (session 27):** "u dont need to build mockup for something onyl build it when u have multiple options and want to ask me which onet o choose". A mockup is made only when there are real options to put to the user and a question follows. When the user's standing rules ([[zeron-first-where-covered]], Factory for behaviour) already settle a look, decide it, record it in `decisions.md`, and let the in-app check's screenshots show it; a brief that says "mockup first" doesn't override this. (Artifacts made on another account can't be read from this one.)

## few-high-value-tests

*feedback*

2026-11-17 (session 29), after comparing the `testing-policy` rules with the Claude Code team's verification write-up: the user dropped mutation testing ("drop it"), kept the banned list ("needs to stay"), and wants tests kept few: "i need testing i also need to conserve tokens so i only ought to keep the highest alpha tests ... cant write a million tests at every point". Built on branch `testing-policy` (`3fbe1a28`, not merged): AGENTS.md "Testing rules" now has a red check instead of the mutation gate, "one good test, not several", no retrying flaky tests, stop after three failed fix attempts, and a "how verified" line in each commit; the mutation script, Stryker and the CI workflow are gone.

**Why:** a full mutation run is days and each mutant minutes of rebuilding on this laptop; tokens matter more than exhaustive tests.
**How to apply:** brief builders for one strong test per behaviour (E2E or property first, red-checked), extending an existing test before adding one; never ask for mutation runs. Related: [[test-it-yourself]], [[in-app-check-by-haiku]].

## decide-from-code-dont-ask

*feedback*

On 2026-11-18 (session 36), the user was annoyed at being asked where Create-with-Droid gets its default model and how Droid's search rows read in ⌘K: "it's your job ... you can just read the code and understand it." They also said not to ask about look choices: they will say what they want changed, a bit at a time.

**Why:** questions the code already answers cost the user time and make the work look unsure.

**How to apply:** when Factory's code, Droid's code or the research settles a choice, decide it, build it, and record it (a deviation row if it differs from Factory; `docs/zgx/decisions.md` if it was an open item). Ask only for real product choices that Factory's code can't settle, or for departures from Factory ([[check-before-building]] and AGENTS.md still hold for those). Don't put screenshots to the user for judgement on looks. Related: [[ui-choices-as-zgx-mockups]], [[factory-not-gospel]].

## follow-ups-to-the-builder

*feedback*

2026-11-18 (session 37): after B24 the planning session gave B24's two missing tests to a fresh test writer; the user asked why not the agent that built B24, since it had all the context. A fresh agent re-reads the notes and code first, so the same work costs more.

**Why:** the 5-hour window is the constraint; re-deriving context is the expensive path.
**How to apply:** a fix, missing test or review finding on a step goes to that step's builder via SendMessage while it's resumable; start a fresh agent only when the builder is gone or the work is unrelated. Related: [[research-on-fable-build-on-opus]].

## one-branch

*project*

2026-11-19 (session 41), the user: "consolidate them all into 1 branch without losing any other extra work". `daemon/workstream-parity` (notes, memory, packaging), the zgx code branch `claude/zgx-upstream-merge-349f10` and the R35 fixes were merged into `daemon/droid` (`2b428fdd`, `4112f0f2`); those branches, the zgx worktree and the `daemon-v2-droid-carry` checkout are gone. The zgx worktree's git-ignored skill files (`zgx-test.ps1`, `wider/`, `journeys/`, `zgx/` helpers) were copied into the main checkout first. Kept: `droid/upstream` (Factory's pristine Droid). Side threads are in one backlog, `references/backlog.md`.

**Why:** the user lost track of five or six parallel lines and wants one place for all work.
**How to apply:** work on `daemon/droid` in `C:\Users\dashi\Documents\daemon-v2`, notes and code together. When two builders must run at once, give the second a short-lived worktree branch, merge it back as soon as it's reviewed, and remove the worktree and branch the same day. Never leave a branch or worktree behind at the end of a session. Related: [[droid-harness]], [[follow-ups-to-the-builder]].

## one-subagent-when-low

*feedback*

2026-11-19 (session 42), the user: "whenever you are low on usage, like less than 50%, you don't need to open two sub agents. You only need to open one." Read as: once less than half of the 5-hour window is left (`get_usage` above 50% used), run one subagent at a time. Below 50% used, the user's earlier cap of two at once still holds.

**Why:** two subagents at once burn the remaining window twice as fast, and a subagent dies with the window (session 42 started two at 75% used).
**How to apply:** check `mcp__ccd_session_mgmt__get_usage` before starting a subagent. Above 50% used, queue the second piece behind the first instead of running both. Related: [[stop-at-95-percent]], [[follow-ups-to-the-builder]].

## small-tasks-in-main-session

*feedback*

2026-11-19 (session 42), the user: for small, low or low-to-medium tasks, and bugs whose context the main session already holds, do the work in the main session. Open a subagent only when the task is big, or when the main session lacks the context for that part of the code, so a fresh agent re-reading it costs nothing extra.

**Why:** a subagent starts cold and reads every file again, spending the 5-hour window on work the main session has already done.
**How to apply:** before delegating, ask: is it big, and does the main session lack this context? If neither, do it here. This supersedes the older rule in `docs/zgx/HANDOFF.md` that the planning session never writes code beyond a three-line fix. Big builds, research and the Haiku in-app checks still go to subagents. Related: [[one-subagent-when-low]], [[follow-ups-to-the-builder]].

## zgx-window-errors

*reference*

2026-11-22: the installed Daemon (`%LOCALAPPDATA%\Programs\Daemon\Daemon.exe`, the zgx window) is a GUI-subsystem build: its Luau errors, plugin withdrawals and panics go to stderr only. `zeron-headed.log` stays empty and Windows records no crash. To see them, start it from PowerShell with `Start-Process Daemon.exe -PassThru -RedirectStandardError <file>` and reproduce. That is how the Custom Models "crash" was found: `text ... names unknown state OPENCODE_API_KEY`.

zgx reads `{name}` in any string shown as text as a state binding (zgx-script `node.rs` `template`; `{{`/`}}` are literal braces). An unknown name throws. A thrown error in a plugin withdraws the whole plugin, and the window may then fail to reload, so its pages stay on screen with nothing behind them and every call fails ("Failed to load…"). Text that comes from data (Droid's model names, key masks like `${OPENCODE_API_KEY}`, URLs, errors) must be passed as a function (`function() return s end`, which is never templated) or with `literal = true` on `ui.text`.

**Why:** a whole session went into finding where the window's errors go, and a single `${…}` key mask took down every Daemon settings page.
**How to apply:** when the window "crashes" or a Daemon page says it failed, capture stderr first. When drawing Droid's or any user's strings, never hand them to `ui.text` or a ds component as a plain string. Related: [[test-zgx-apart-from-installed-daemon]], [[install-new-builds]].

## claude-plan-in-droid

*project*

2026-11-22 the user wants Claude models in Droid on their Claude plan (no API key), the way OpenCode's `claude-agent` provider does it: the user's own `claude` through the Agent SDK, Claude Code's tools off, the harness's tools served as MCP and held until its own loop runs them (OpenCode `specs/v2/claude-agent-provider.md`, `packages/core/src/plugin/provider/claude-agent/`; t3code's SDK adapter read too). The user says Anthropic approved this use publicly (on Twitter), so don't treat it as a grey area or re-argue the terms.

**Why:** the user can't use the API for Claude and wants Droid's features (missions, workstreams, automations) with Claude as the model.
**How to apply:** the user said to ignore tool-name familiarity and accept a few downsides. Research across OpenCode, t3code and earendil-works/pi-claude-code (2026-11-22) favours pi's design: a loopback relay as Claude Code's `ANTHROPIC_BASE_URL`, one upstream request per turn, the response captured raw (parallel tool calls and signed thinking intact). Proposed beyond pi: Droid authors the whole body, and only Claude Code's two leading system blocks, its headers and `metadata` are kept. Captured on 2.1.329: with `--system-prompt-file` Claude Code adds only a billing-header block (`cc_entrypoint=<CLAUDE_CODE_ENTRYPOINT>`) and "You are a Claude agent, built on Anthropic's Claude Agent SDK." It already sends the `mid-conversation-tool-changes` beta and 1h caching. It also puts the account email into the first user message, which the relay must drop. The billing block carries a 3-hex code taken from a few characters of the conversation's first user message, so it is fixed for a conversation. Prompt caching was tested on Haiku 5.5 on 2026-11-22. A second fresh `claude` process read the first one's 27,212 cached tokens. A third, whose first message (and so whose code) differed, still read 26,518 of them. So caching ignores the process and that code. The user's condition: "just make sure caching isnt fucked". Never read or store the Claude login; the relay passes Claude Code's headers through untouched. Guard against plan overage (`rate_limit_event.isUsingOverage`). A second agent's review (2026-11-22) added, and this session checked: anthropics/claude-code#97074 measured headless `claude -p` (`entrypoint: "sdk-cli"`, not only the SDK's `sdk-ts`) using ~1.8x more of the 5-hour window than the TUI for the same tokens, so the relay route likely drains faster too until measured; and Claude Code should get a synthetic `end_turn` reply while the real stream goes only to Droid, so it never sees Droid's tool calls (no inert MCP needed). pi-claude-code's open PRs (#32 #33 #35 #41 #44 #51 #66) are the bug list a replay design keeps hitting. 2026-11-22 the build plan is `docs/claude-plan-relay.md` (deviation row 220). It plugs in as Factory's own ChatGPT-plan pattern: credential source `claude-plan` and a leased-credential provider (`droid-core/src/llms/provider/leased-credentials.ts`). Built 2026-11-22: the relay in droid-core (`provider/anthropic/claude-plan/relay/`, rows 220–222) and Daemon's "Model Provider Accounts" Claude row on the Custom Models page (row 223); the doc's Decisions list holds every choice made under the user's /goal. Live (Haiku 5.5, test home): cache held across turns, processes and an effort change, billing code matched. Live tests stay on Haiku 5.5 with tiny prompts: the user's weekly Claude use was 87%. 2026-11-21/22, the checks:
- The `claude-plan` journey in verify-droid-harness checks the rows offline. Its live part (`DAEMON_LIVE_CLAUDE=1`) runs turns, a model switch and a stop.
- `bun scripts/check-claude-plan.ts [--offline] [--accept]` is the after-every-`claude`-update check, against `scripts/check-claude-plan.baseline.json`.
- Droid writes its log to disk only every 20 s. Point it at a file with `FACTORY_LOG_FILE` and poll it; never read it once.
- This session runs under the installed Daemon, and the installer closes it. Build the release, then leave the install for the user.
- Installing while a Daemon-hosted Claude session is open fails: Setup stops the engine, Daemon starts it again to bring the session back, and Setup rolls back (2026-11-22, code 5 on `engine\zeron.exe`). Install only with Daemon fully closed. `daemon.iss` `FreeTarget` now guards against it, but that is untested.
- The user interrupts heavy runs from a Daemon-hosted session (test installers, cold builds, the full zgx test run). Ask before starting one.
- 2026-11-22: a Daemon started by the installer's last page inherits Inno Setup 6.7's RedirectionGuard, so its sessions (bun, cargo, pwsh, even processes they start through WMI) can't follow any symlink or junction: "untrusted mount point", or bun's `EUNKNOWN` on `node_modules`. Check a PID with `GetProcessMitigationPolicy(…, 16, …)` (0x1 = on). `daemon.iss` now sets `RedirectionGuard=no`. In a session that still has it, hand a `.cmd` to `explorer.exe` to run it without the guard, or start Daemon again from the Start menu.

Related: [[droid-harness]], [[no-factory-account-concepts]].

## build-env-linux

*project*

Since late 2026-11 Daemon is built and installed on Linux (fish login shell); the Windows entries ([[build-env-windows]], [[install-new-builds]]) describe the old laptop.

mbx (jdx's Mr. Boxington, crates.io `mbx`) was installed 2026-12-04 at the user's request ("take full advantage of it"): `cargo install mbx --locked`, `mbx setup --yes` (shim `~/.local/share/mbx/bin/cargo`, rust-analyzer check through it). The shim is first on PATH in fish (`fish_add_path -m`, universal) and in `~/.bashrc`; a shell opened before that still resolves `~/.cargo/bin/cargo`. Both `target/` and `apps/zgx/target/` were `mbx adopt`ed: they are links into `~/.cache/mbx/targets/v1/<hash>`, so `rm -rf target` frees nothing (use `mbx clean`). Budgets raised from the defaults, which would evict one Daemon target while the other builds: `target.max_size = 40GiB`, `gc.max_size = 15GiB` (disk ~114 GiB).

Bun 1.4.5 is installed (Droid 1.27.0's own version), so Droid builds here natively (2026-12-05, the 1.27.0 update). Natives come from Factory's **Linux** release, not the Windows extract (its natives are Windows builds): `~/Reverse Engineer/droid-re/runtime/bin/1.27.0-linux/droid`, from Factory's CDN (sha256 published, checked). Build order in `droid/` (README "Build"): `bun install`; `bun scripts/natives.ts <that binary>`; `bun scripts/reconstruct.ts <droid-re>/extracted/1.27.0` (rerun after any import change: barrels re-export only what importers name; run it after natives, or it writes stub natives); `bun scripts/check-dependencies.ts <extract>`; `bun scripts/build.ts` → `dist/droid`.

The bundler never checks free identifiers, so a name a merge leaves unimported compiles and throws a ReferenceError at runtime. After a merge, run `npx tsc --noEmit -p .` and keep only the errors on lines that aren't in Factory's own source of that version (the recovered source has ~12k erased-type errors of its own); any TS2304 there is a real bug.

Live suite model: `custom:opencode-go-deepseek-v4.1-flash` at low effort (the user's pick for E2E), through a scratch home holding a copy of `~/.factory/settings.json` with `sessionDefaultSettings.reasoningEffort: low`.

**Install routine (Linux):** merge upstream; `LUAU_CXXFLAGS=-DNDEBUG cargo build --release --locked -p zeron`; `(cd apps/zgx && cargo build --release --locked --features daemon)`; `scripts/install-daemon-linux.sh` (installs into `~/.local/opt/daemon/<version>`, `current` link, `~/.local/bin/daemon` launcher, desktop entry).

Known zgx test failures on Linux that aren't merge damage: `a_beta_build_manages_zeron_app_s_engine` (a macOS bundle path). Also failing on `8d18ac7a6` (checked 2026-12-05 in a clean worktree, so not the 1.27.0 update's): `activity_cost_tests::a_reply_made_from_its_patches_is_the_reply_built_whole`, `transcript_scroll_tests::a_synced_chat_scrolled_up_from_its_end_passes_through_every_message`, `reload::a_reload_keeps_the_project_editor_open`. Run zgx tests with `--no-fail-fast`: the first failing binary otherwise hides the rest. Since the 0.3.24 merge `the_newest_known_version_is_the_engine_s_or_a_later_check` (`apps/zgx/src/about.rs:583`) also fails: it expects a 0.2.x build.

**Why:** the user's builds and installs now happen here, and mbx changes where build output lives.
**How to apply:** build through the shim; check `mbx doctor` if a build looks cold; follow the routine above for installs.

## answer-before-acting

*feedback*

On 2026-12-05, during the Droid 1.27.0 update, the user replied to five open questions with three new questions of their own and an approval. The agent went straight to grepping, editing a test and starting a live run; the user stopped it twice and said "answer my question … before running commands and editing files".

**Why:** the user reads the reply, not the tool calls; a turn that opens with commands leaves their questions unanswered while things change under them.

**How to apply:** when a message asks something, the turn's first output is the answer. Reads needed to answer it are fine; edits, runs and commits wait until the answer is written, unless the message is only a go-ahead. Questions go in plain text (the user can't see AskUserQuestion dialogs). Related: [[decide-from-code-dont-ask]].

## niri-blur-race

*project*

2026-12-04, found while checking Settings → Appearance → Glass → Clear (`apps/zgx/src/window_glass.rs`). On this machine's niri 26.04 (8ed0da4), a blur change made while one of the window's frames is still held by niri's dmabuf blocker is lost. niri keeps showing the old blur until the window's next blur request.

The mechanism: niri's `handlers/background_effect.rs` sets `pending_dirty` when the request arrives. Its post-commit hook then spends that flag on the first commit niri applies, which is the older, held frame. smithay (ff5fa7df `compositor/transaction.rs`) applies held commits in order, so the commit that carries the change applies afterwards with no flag left, and `get_cached_blur_region` keeps the stale region.

Evidence (`WAYLAND_DEBUG=1`): Daemon sent `get_background_effect` + `set_blur_region` about 50 µs after a frame commit, followed by more commits, and the glass stayed sharp, including after a resize. The same requests sent while the window was idle (`zgx inspect set window.glass_blur`) applied every time. A Settings click always sends its request right after a frame, so it hit the race 4 times out of 4. The value saved at launch applies correctly.

**Why:** this looks like Daemon's bug and isn't. The client's requests are right; the fix belongs in niri (for example, clear `pending_dirty` only once the applied `blur_region` matches the pending one).
**How to apply:** when glass or blur doesn't follow a change on niri, check with `WAYLAND_DEBUG=1` and a screenshot sharpness score (variance of the Laplacian) before touching Daemon. Hyprland and KWin don't use this code.

## droid-update-2026-12

*project*

2026-12-05, the Droid update work in the worktree `/home/fate1ess/Projects/daemon-droid-1.27` (branch `droid-1.27`, plan in the session's plan file "there-was-a-new-eager-octopus"). The user's answers that day:
- Import Droid **1.28.0** (the version bundled with Factory's desktop app 1.28.0) on top of 1.27.0: yes.
- S7: install the result over the user's Daemon app: yes ("install" given).
- Build MessageUser threads (desktop 1.28.0's thread UI): yes.
- The notice for a session's **own** doc requests (deviation 253 (2)): the user didn't know what it was and left it; Claude kept it, because Factory has no UI for it and the request would otherwise reach nobody.

**Why:** these were the open questions blocking the update; asking them again wastes the user's time.
**How to apply:** proceed with the 1.28.0 import, MessageUser threads and the install without asking again; explain a question in plain words before asking it (the user couldn't tell what "the lead's own doc requests" meant).

Later the same day the user said to merge `droid-1.27` into `daemon/droid` now and try it in the app afterwards (an exception to [[commit-after-in-app-test]] for this update), to remove the timing-test leftovers, and to delete the `daemon-tsc-base` worktree. Merged as a fast-forward to 3726d434a. The user then confirmed deviation 256's thread choices: thread in a panel tab, waiting questions answered in the question box, reply box closes after sending ("cool"); for quote-reply they pointed at Daemon's own select-and-quote (which fills the chat's message box, not the thread's). The user also wondered whether MessageUser threads fit a single user; Factory ships them for one person talking to their lead, so they stay.

## stitch-loop-audit

*project*

2026-12-10: the user set up Stitch Loop (an external 24/7 "software factory", `stitch` CLI 0.14.0, workspace bound in the untracked `.stitch.json`) and asked for an audit of every issue it raises: is it true, how good is each solution, and which to pick (or our own, with the extra changes listed). The CLI can't start a build (no task endpoint in `stitch api --schema`), so worth-doing items go in `stitch-loop/START-THESE-SOLUTIONS.md` (git-excluded folder). The user's choices: one loop and one issue at a time; Sonnet does the grunt work so the orchestrator's context doesn't rot; "ignore hydrogen" (Gemini 4 Hydrogen via agy is not used here). The model bake-off on issue 1.1 (`stitch-loop/audit/BAKEOFF.md`) picked Sonnet 5.5 high: the most correct and the cheapest per issue (about $1 API-equivalent; Haiku max cost more, because its prompts passed Haiku 5.5's 100K price tier).

**Why:** the factory's claims are often right on code lines but wrong on premises (e.g. Factory features behind off-by-default Statsig flags, Wayland limits, things the user already parked), so every verdict needs proof.
**How to apply:** read `stitch-loop/audit/PROGRESS.md` and `BRIEF.md`; continue the next issue in order; run `finish-issue.py` after each; never build fixes from this audit without the user's go-ahead.

Later on 2026-12-10, the user's goal: Stitch does all the heavy work (code, rebases, specs) and we only audit and verify, to keep token use low. The 18 started solutions came back as PRs #1–#19 on `fatelessdev/daemon-v2` (#8 is Dependabot). The whole cycle, checked facts and next steps are in `stitch-loop/WORKFLOW.md`, adapted from `~/hackbot/stitch-loops/WORKFLOW.md`. The Stitch docs are saved in `stitch-loop/docs/`, with the index in `docs/llms.txt`. The user's loop (2026-12-10):
- Fix a solution's gaps by editing that solution's spec (API PATCH or the UI pencil), then press Start. Don't change Stitch's workspace skills and don't wait for the PR to send the audit as comments.
- We fix gaps and conflicts of about 10–20 lines ourselves, so we don't get stuck in a review loop. Bigger ones go back to Stitch in one PR comment.
- The user approves each merge wave.
- Archive an insight only after 3 straight review rounds call it false.
- On 2026-12-11 the user added:
  - Edit specs through the API whenever possible.
  - Always review the PR too.
  - Skill changes are allowed, but only with the user's approval each time.
  - Comment on all 18 open PRs with the audit findings and review feedback.
  - Once the open PRs are done, do 2.7, 2.8 and 3.9 (PATCH the spec, then Start).
  - Don't review a PR before commenting: post the audit findings first, and review only after Stitch pushes its fixes (PR #1 got a push and a reply about 5 minutes after the comment).
- Reviews run in the worktree `../daemon-train`. It reuses the main checkout's cargo targets through `CARGO_TARGET_DIR`, and has links to `references/re/*-re` and `stitch-loop`. The brief is `stitch-loop/audit/REVIEW-BRIEF.md`.
- Wave 1 merged on 2026-12-11 (all 18 PRs, head 4429967f1): `stitch-loop/audit/train/merge.sh <pr>` squash-merges a PR pinned to its head, with a `Verified:` line. When several PRs add the same deviation row, merge base into the later PR branch and renumber its row (that time: 258, 259, 260). `references/factory-deviations.md` has CRLF line endings, so edit it with `newline=''` or the whole file shows as changed. 2.7, 2.8 and 3.9 have patched specs (`train/specs/`) and still need Start in the Stitch UI; the links are in `train/specs/START-LINKS.md`.

## plugin-sdk-copies

*project*

2026-12-12: Daemon's SDK hooks live only in `apps/zgx/plugins-sdk/zeron.luau` and `apps/zgx/plugins-builtin/droid/zeron.luau`. The other 16 plugin copies (`plugins-builtin/{git,github,parallax-scenes}` and the 13 under `plugins-dev`) stay upstream bytes; `sdk_copies_match_canonical` checks only droid's copy, and packaging stamps the canonical SDK over each plugin at package time.

**Why:** copying Daemon's SDK edits into all 16 upstream plugins added ~4,800 redundant diff lines and caused merge noise even though none of those plugins uses a Daemon extension.
**How to apply:** on an upstream SDK change, take upstream for the 16 plugin copies, resolve `apps/zgx/plugins-sdk/zeron.luau` once, and `cp apps/zgx/plugins-sdk/zeron.luau apps/zgx/plugins-builtin/droid/zeron.luau`.
