Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`. Section numbers (4.4, 5.6, 6a, R8, Q11) are kept from when this was one file, and `HANDOFF.md` says which file holds each.

## 2. What zgx is

Source: `apps/zgx/README.md`, `apps/zgx/Cargo.toml`, `apps/zgx/docs/plugins.md` on `upstream/main`.

- **A different UI technology, not a GPUI upgrade.** zgx is Zeron's own framework (`github.com/zeronsh/zgx`, pinned by commit in `apps/zgx/Cargo.toml`). The interface is **Luau scripts** in `apps/zgx/ui/`, hot-reloaded on save with state kept. A Rust host (`apps/zgx/src/`) makes windows, registers fonts, answers the scripts' calls and talks to the engine over its local IPC (`src/engine/`).
- **Its own cargo workspace**, not a member of the root one (patched winit, wgpu-hal, accesskit that must not reach GPUI's renderer).
- **Layout of `apps/zgx/ui/`:**
  - `ds/` (162 files): the design system. Tokens, themes as JSON (`ds/themes/zeron-dark.json`, `zeron-light.json`), Text, Button, Surface, Sidebar, ContextMenu and so on. "The only place values live."
  - `screens/`: `shell/` (frame, router, sidebar, title bar, palette, split, session tabs, settings shell), `chat/` (composer, session, lanes, asks, turn state, store), `panel/` (terminal, browser, previews, home), `files/`, `settings/`, `onboarding/`, `plugins/`, `templates/`, `themes/`.
  - `gallery.luau`: every component in both themes; `*_fixture.luau`: headless fixtures; `tests/` (176 files).
- **Rust host modules** (`apps/zgx/src/`): `chat.rs`, `sessions.rs`, `projects.rs`, `agents.rs`, `settings.rs`, `files.rs`, `terminal.rs`, `themes.rs`, `updates.rs`, `engine/{manager,rpc,lists}.rs`, `plugins/` (32 files).
- **New things zgx brings that GPUI Zeron did not have:**
  - **Plugins** (section 2.1).
  - **Templates** (`docs/templates.md`) and **themes as plugins/JSON** (`docs/themes.md`).
  - **i18n** (`docs/i18n.md`, `ui/locales`).
  - `ui.router`, `ui.terminal`, `ui.webview`, `ui.scene3d`, `ui.fetch`, an inspector (`--inspect`, with an MCP server), virtualized lists, layer shaders.
  - Session tabs, split view and "lanes" in the shell; an Activity page; a command palette.
- **`apps/zgx/zgx-asks/`**: about 60 folders of open requests to the zgx framework (focus, popups, Windows transparency, Windows caption buttons, plugin window size, …). Read as a list of known framework gaps before relying on a primitive.

### 2.1 Plugins

A plugin is a folder: `zeron-plugin.json` (manifest), `init.luau`, `zeron.luau` (the SDK, `apps/zgx/plugins-sdk/zeron.luau`). It runs sandboxed in Zeron's window with only the permissions its manifest asks for.

What a plugin can do (from `docs/plugins.md`):

| Capability | Permission | Notes |
|---|---|---|
| Add nodes before/after Zeron's elements by selector | `ui.add` | Stable selectors: `#sidebar`, `.session-row`, `#session-header`, `.message`, `#chat-composer`, `.panel-tab`, `.md-code`, … |
| Replace listed elements | `ui.change` | |
| Replace whole screens (`@app/screens/…`) | `ui.replace` | "Runs as Zeron's own code". Never the plugins screen or settings shell. |
| Add pages to the sidebar | `pages.add` | |
| Add tabs to a chat's side panel | `panel.tabs` | |
| Menu items, slots other plugins fill | `ui.add` | `zeron.menu`, `zeron.slot` |
| Read sessions, messages, files, models, usage, accounts | `sessions.read`, `messages.read`, `files.read`, `models.read`, `usage.read`, `accounts.read` | Open chat's messages are role + text only. |
| Send messages, start chats, answer asks, set models | `messages.send`, `models.set` | Always asks the person. |
| Run named programs as the user | `commands` | No shell; `zeron.run("gh", {...})`. |
| Own SQLite database, small JSON store | none | `zeron.db`, `zeron.store` |
| **Service**: a headless Luau half run by the engine on each device | `service` | `zeron.serve(name, fn)`; windows and agent tools call it. |
| Tools agents can call | `tools` | |
| Its own MCP server program | `native` | Named `plugin-<id>`. |
| Settings page rows, translations, notifications, network | various | |

Built-in plugins ship in `apps/zgx/plugins-builtin/` (`git`, `github`, `parallax-scenes`). They are ordinary sandboxed plugins: Git's manifest asks for `ui.add`, `sessions.read`, `files.read`, `panel.tabs`, `service`, `commands`, `clipboard`, `compose` and nothing special. Examples in `plugins-dev/`.

### 2.2 Templates (the important one)

Source: `apps/zgx/docs/templates.md`, `apps/zgx/src/plugins/official.rs`, `apps/zgx/ui/templates/zeron-v2/`.

- **A template is a whole interface laid over Zeron's own**, "like a WordPress theme": a folder holding any part of `ui/` (`app.luau`, `screens/`, `ds/`, `assets/`). Any file left out is Zeron's own, so a small template stays current as Zeron updates. One template is in use at a time; colour themes are separate and worn over any template.
- **It runs as Zeron's own code** with the app's powers (once kept), not in the plugin sandbox.
- **Per-file fallback:** a file that fails to load or build is replaced by Zeron's copy of that file alone.
- **Staleness guard:** `.base.json` records the hash of each default file the template replaces; `template_status` lists replaced files whose Zeron original has changed since. This is a built-in "upstream changed a file we forked" detector.
- **Official templates** ship in `ui/templates/<id>/` and are registered in one constant, `OFFICIAL` in `src/plugins/official.rs`. Zeron ships two: **Zeron v3** (default: chats as rounded cards, up to 6 side by side) and **Zeron v2** (single page, 8 files laid over the default). An official one is installed and updated with the app and "run with the app's powers without asking".
- Never a template's: `screens/plugins/`, `screens/templates/`, `account/`, `.luaurc`.
- A template should keep Zeron's stable element names so plugins keep working on it.

### 2.3 How the host exposes engine data to scripts (R1)

Each host module has `pub fn install(host: &ScriptHost)` and registers named actions, e.g. `apps/zgx/src/projects.rs`:

```rust
host.async_action("projects.folders", |arg| async move {
    let found = call("ListFolders", params, &arg).await?;   // engine RPC by method name, JSON in and out
    Ok(value(&json!({ ... })))
});
```

The engine client (`src/engine/rpc.rs`) is one WebSocket to `ws://127.0.0.1:{port}` with `{id, method, params}` requests and streamed watches, the same RPC `crates/rpc` defines, authenticated by `{data_dir}/ipc-token`. So Daemon's existing mission, workstream, automation and Droid-session RPC methods are reachable from a new host module with no engine change: one new file plus one `mod` line and one `install` call in `main.rs`.

zgx's own references to `HarnessId` are few (`updates.rs` display names, `completion.rs`); harness lists come from the engine. The engine links Luau itself (`crates/engine/Cargo.toml`) to run plugin services (R9: what else, still open).

