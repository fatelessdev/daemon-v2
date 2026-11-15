# B3: Droid's autonomy levels in Zeron's access chip

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`.

## The brief (session 11, 2026-11-15)

**Decided by the user** (`decisions.md`, "Autonomy"): Droid's four autonomy levels go in Zeron's own access chip, through a small hook, not in the model menu. Research behind it: `findings/5.6-5.10-chat-actions-pages-models.md` 5.8, "Autonomy" (way (2)).

**Work in** the worktree `.claude\worktrees\zgx-upstream-merge-349f10` (branch `claude/zgx-upstream-merge-349f10`). Don't commit: the planning session reviews, looks at it in zgx, and commits.

### What Factory does (the spec)

GPUI's frozen copy is the behaviour reference: `crates/ui/src/pickers/autonomy.rs` (Factory's `chat.chatComposerAutonomyMenuV3`). Check it against the desktop app's renderer (`references/re/factory-re/extracted/`, grep `chatComposerAutonomyMenuV3`, `triggerLabel`, `cycleAutonomyLevelCtrlL`, `toggleSpecModeShiftTab`) before building, and name the source in comments.

- The chip names the level: "Autonomy off", "Low Autonomy", "Medium Autonomy", "High Autonomy".
- Its menu has the heading "Autonomy level" over the four levels, each with its description and a check on the current one.
- Spec stays a toggle of its own: on zgx, Zeron's existing Plan row at the access panel's foot (`supports_plan`, `crates/harness/src/droid/mod.rs:911`).
- Words, wire values, the nearest access mode and `next()` are already in `zeron_proto::droid_session::Autonomy` (`crates/proto/src/droid_session.rs:333-385`): use it, don't copy it.

### Where the level lives (already built, keep it)

The level is the chat's model option `droidAutonomy` (`zeron_proto::droid_session::AUTONOMY_OPTION`), with `access` set to the level's nearest mode (`Autonomy::access()`) for the rest of Zeron. The driver reads the option first (`crates/harness/src/droid/session.rs:314-317`). Reading a chat's level: `Autonomy::of(&model_options, access)`. GPUI's `pick_autonomy` shows the write for a chat and for a draft.

### zgx today

- The chip's three modes are fixed in Luau: `apps/zgx/ui/ds/composer.luau:362-382` (`supervised`, `edits`, `full`, icons `access-*`, words `ds.composer.access.*`).
- The host turns the chat's config into the chip's value at `apps/zgx/src/chat.rs:5746` (`access` → `supervised` / `edits` / `full`), and the script's choice back into config at `chat.rs:3315-3325`.
- The draft of a new chat goes another way (find it: where a new chat's `access` is sent, `new_chat` / the composer's draft config); a new Droid chat must start at the level picked in its draft, as GPUI's `self.config.autonomy`.

### Build

1. **Host:** for a Droid chat (`zeron_proto::DROID_SLUG`, `acp.daemon-droid`), the context the composer reads carries the chip's choices (the four levels: value = `Autonomy::wire()`, label, description, icon of the level's nearest access mode) and the current level; for every other harness, nothing changes. When the script picks a level, write `modelOptions.droidAutonomy` and `access` together, through the same path a model option is set now. The same for a new Droid chat's draft.
2. **Composer:** the chip draws the choices it is given when the host gives some, else Zeron's three, with the menu's heading ("Autonomy level") when they are Droid's. Keep Zeron's look and fold rules (`composer.luau:1254-1330`): the label is the level's, the icon the nearest mode's. A small hook, not a rewrite: a new file for Droid's pieces if more than a few lines.
3. **Words:** Factory's English, through zgx's locale file (`ui/locales/en.json`, keys beside `ds.composer.access.*`) if the composer's words come from there; otherwise as the host sends them. Follow what zgx does for Zeron's three.
4. **Keys: not in this build.** Factory's Ctrl+L cycles the level, but zgx already binds Ctrl+L on Windows to "Open Location" (`ui/screens/shell/keys.luau:50`, `cmd+l`, `elsewhere = true`). That is the user's call; leave Ctrl+L out. Shift+Tab for Spec: leave out too unless zgx's composer already has a Plan key.
5. **Deviations:** add rows to `references/factory-deviations.md` (the worktree's copy, next number after 116) for every place the result differs from Factory, at least: the chip's icon is the nearest Zeron mode's; Ctrl+L doesn't cycle yet (state **open**, waiting on the user).

### Checks

- Unit tests for the host's mapping both ways (a Droid chat's level in, a picked level out to `droidAutonomy` + `access`; a Claude Code or Codex chat unchanged): `cargo test --locked --bin zeron-zgx` filtered to the new tests, from PowerShell with vcvars64 loaded (memory `build-env-windows`). zgx's own Luau tests for the composer, if it has them (`apps/zgx/docs` or `ui/tests`).
- Build zgx (`cargo build --locked` in `apps/zgx`, under a minute warm). The engine needs no rebuild unless you touch `crates/`.
- See it in zgx on a test Droid, following `.claude/skills/verify-droid-harness/features/zgx-app.md` exactly: `serve.ts` first, then zgx with `ZERON_DROID_DAEMON_PORT` = serve.ts's port, `ZERON_ZGX_ENGINE_DATA` = `%USERPROFILE%\.daemon-zgx-test`, `FACTORY_HOME_OVERRIDE` = serve.ts's home. **Never without the port: without it the test engine takes over the user's own Droid daemon on 37643.** Never stop a process you didn't start. Through the inspector (`--inspect`; `help` lists commands; with more than one inspector file alive, pin the pid): open a Droid chat, open the chip, see the four levels under "Autonomy level", pick Medium, see the chip say "Medium Autonomy", send `RUN_COMMAND`, and find in serve.ts's `wire.jsonl` that the session got Medium (the field the driver sends; read `session.rs:314-317`). A non-Droid chat's chip still shows Zeron's three, if one can be opened.
- Stop what you started (zgx, its engine, serve.ts) at the end.

### Report

What you built (files, lines), what each check showed, the deviations rows, anything Factory's code said that this brief didn't, and anything left.

## Result (session 11): committed `5823e68d`

Built by an Opus 5.5 subagent, reviewed, committed on its in-app check (the user's earlier rule: a look in zgx stands in for things only a window shows).

- **New:** `apps/zgx/src/droid_autonomy.rs` (248: the levels for `acp.daemon-droid` only, the chip's value from `Autonomy::of`, `merge` writing `droidAutonomy` and `access` together, 6 tests), `ui/ds/composer_levels.luau` (47), `ui/screens/chat/access_levels.luau` (98: levels for a chat or a draft, a draft's value kept in the chip's own words).
- **Hooks in Zeron's files:** `chat.rs` +48 (the catalog's `access_levels`, `droidAutonomy` left out of the model picker's options, `merged_config` ends in `droid_autonomy::merge`, `session_value`, one test); `ds/composer.luau` an optional `access_levels` prop (nil: Zeron's three, as before); `ds/dropdown.luau` an optional `heading`; one line each in `main.rs`, `ds/init.luau`, `screens/chat/store.luau`; `screens/chat/composer.luau` +12, `lane_tab.luau` +16; locale keys `ds.composer.access.autonomy.*` in `en.json` and (English for now) `zh-Hans.json`.
- **Checks:** `autonomy` 7 passed, `i18n_tests` 4, two existing chat tests; build clean. In zgx on a `serve.ts` Droid: the menu reads "Autonomy level" over the four levels with Factory's descriptions, then the Plan row; Medium, then High, reached Droid's session settings (`autonomyLevel` "medium" / "high", `autonomyMode` "auto-medium" / "auto-high", seen in the session's `.settings.json`); a Claude Code draft shows Zeron's three with no heading. Luau tests not run (the `zgx` CLI isn't on this machine); the live app's `errors` showed none.
- **Deviations:** 117 the chip's icon is the nearest Zeron mode's, not Factory's bar meter (**waiting on the user**); 118 no key cycles the level (**user**: Zeron keeps Ctrl+L); 119 no "Learn more" link (airgap); 120 Shift+Tab doesn't toggle Spec, zgx's composer has no Plan key (**open, waiting on the user**).
- **Factory had more than the brief said** (renderer `_pa`, R:335480-335720): a level cap by org policy and a hidden Off (`maxAutonomyLevel`, `offAutonomyLevelAvailable`: Factory-account policy, out under the airgap rule); in a mission the chip is locked at High with its own tooltip (`missionRequiresHighAutonomy`: to build with Droid missions); a "Loading session settings" shimmer; an optimistic change that only logs a failure.
- **Left:** translate zh-Hans's nine keys; the mission lock at High; a draft at Medium moved to another agent and back returns at Low (Zeron's three can't say Medium).
