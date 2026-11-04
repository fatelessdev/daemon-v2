## WP3 terminal — GPT-6

### Findings

#### F1. Damage-aware rendering and bounded history cache
- **Donor:** diri · **Kind:** architecture · **Verdict:** zeron-weaker
- **Donor does:** Diri applies full-grid snapshots or changed-row patches to a row-major buffer, then tracks row generations so a render snapshot clones only rows changed since the previous frame. Its terminal element prepares changed rows and reuses cached history-line shapes where content and font still match; sparse damage does not rotate the cache. The decoded scrollback window is capped at 4 MiB and fetched around the viewport. Evidence: `diri/diri/crates/diri-term/src/buffer.rs:227`, `diri/diri/crates/diri-term/src/buffer.rs:268`, `diri/diri/crates/diri-term/src/element.rs:653`, `diri/diri/crates/diri-term/src/element.rs:1186`, `diri/diri/crates/diri-term/src/element.rs:2597`, `diri/diri/crates/diri-term/src/scrollback.rs:27`, `diri/diri/crates/diri-term/src/scrollback.rs:789`.
- **Zeron does:** Zeron’s renderer obtains viewport rows from the emulator and builds paint lines by iterating the snapshot. Its Alacritty emulator retains 10,000 history lines. The engine separately caps replay at 1 MiB, but the UI still reconstructs and visits the visible rows on render; no corresponding changed-row snapshot or terminal row-shape cache was found. Evidence: `zeron/crates/ui/src/terminal/emulator.rs:44`, `zeron/crates/ui/src/terminal/emulator.rs:329`, `zeron/crates/ui/src/terminal/emulator.rs:370`, `zeron/crates/ui/src/terminal/view.rs:493`, `zeron/crates/engine/src/terminals.rs:36`.
- **Value for an agent desktop app:** high — reduces repeated cell copying and shaping during high-output sessions, while bounding renderer-side history memory.
- **Windows:** yes — Diri has a native Windows terminal/ConPTY path, though its Windows document says release correctness still needs runtime evidence. Evidence: `diri/diri/crates/diri-pty/src/windows.rs:84`, `diri/diri/WINDOWS.md:107`.
- **New since the old audit:** no

#### F2. Session survival, screen reattach, and process ownership
- **Donor:** diri · **Kind:** architecture · **Verdict:** zeron-weaker
- **Donor does:** Diri’s engine keeps a parsed screen as the authoritative terminal state. An attach seeds a client with a full grid and terminal modes, then a per-session pump publishes subsequent updates; reconnecting clients receive a fresh snapshot rather than replaying raw bytes through a new emulator. Diri also writes screen checkpoints atomically and its Windows Holder owns the ConPTY and a kill-on-close Job, so the Engine can detach from the process owner. Completed-terminal storage exists, but its module says it is not wired into lifecycle, so completed-run restoration through that path is unverified. Evidence: `diri/diri/crates/diri-engine/src/attach.rs:4`, `diri/diri/crates/diri-engine/src/attach.rs:595`, `diri/diri/crates/diri-engine/src/attach.rs:1174`, `diri/diri/crates/diri-engine/src/session.rs:6577`, `diri/diri/crates/diri-engine/src/checkpoint.rs:166`, `diri/diri/crates/diri-engine/src/holder/windows/server.rs:1`, `diri/diri/crates/diri-engine/src/completed_terminal.rs:1`.
- **Zeron does:** Zeron keeps a 1 MiB in-memory event replay buffer per terminal, replays it to subscribers, and retains exited terminals for 30 minutes before reaping. PTY shutdown and ConPTY cleanup are implemented, but searches for `ScreenCheckpoint` and `AttachHub` in `zeron/crates/engine` found no equivalent durable screen checkpoint or snapshot-seeded attach path; recovery after Engine loss is therefore unverified and appears weaker. Evidence: `zeron/crates/engine/src/terminals.rs:9`, `zeron/crates/engine/src/terminals.rs:34`, `zeron/crates/engine/src/terminals.rs:36`, `zeron/crates/engine/src/terminals.rs:388`, `zeron/crates/engine/src/terminals.rs:629`, `zeron/crates/engine/src/terminals.rs:660`.
- **Value for an agent desktop app:** high — sessions can outlive UI or Engine disconnects, and a reattached screen avoids replay-dependent reconstruction.
- **Windows:** yes — Diri implements ConPTY and a detached Holder/Job tree; Windows logoff and `wsl --shutdown` are explicitly outside detach guarantees. Evidence: `diri/diri/crates/diri-pty/src/windows.rs:84`, `diri/diri/crates/diri-pty/src/windows.rs:372`, `diri/diri/WINDOWS.md:40`.
- **New since the old audit:** yes

#### F3. Terminal find across live and retained output
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** Diri searches snapshots of retained scrollback and the live grid, caps matches, and can capture older retained rows through a bounded capture interface. Its scheduler coalesces newer requests into a dirty slot instead of queueing stale snapshots or blocking jobs; terminal-pane work coordinates snapshot reads and scans off the UI path. Evidence: `diri/diri/crates/diri-term/src/find/search.rs:3`, `diri/diri/crates/diri-term/src/find/search.rs:72`, `diri/diri/crates/diri-term/src/find/search.rs:170`, `diri/diri/crates/diri-term/src/find/scheduler.rs:80`, `diri/diri/crates/diri-term/src/find/scheduler.rs:196`, `diri/diri/crates/diri-term/src/find/retained.rs:88`.
- **Zeron does:** Searches for `find`, `search`, and `Regex` in `zeron/crates/ui/src/terminal` found no terminal search implementation. The emulator exposes row text and selection, but the terminal panel has no find overlay or query workflow. Evidence: `zeron/crates/ui/src/terminal/emulator.rs:396`, `zeron/crates/ui/src/terminal/panel.rs:878`.
- **Value for an agent desktop app:** high — lets users locate commands and agent output without relying on the shell’s own history tools.
- **Windows:** yes — the terminal implementation is Rust shared code and Diri has a Windows terminal backend; Windows-specific search behavior was not separately verified.
- **New since the old audit:** no

#### F4. Clipboard image paste and inline terminal images
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** Diri detects image entries on the clipboard, stages them, and pastes the staged path into the terminal; remote sessions upload the image before pasting the remote path. The terminal also fetches and decodes inline images by key, and bounds locally retained staged clipboard images to 32. Evidence: `diri/diri/crates/diri-app/src/terminal_pane.rs:1479`, `diri/diri/crates/diri-app/src/terminal_pane.rs:1500`, `diri/diri/crates/diri-app/src/terminal_pane.rs:3793`, `diri/diri/crates/diri-app/src/terminal_pane.rs:3830`, `diri/diri/crates/diri-app/src/terminal_pane.rs:3863`, `diri/diri/crates/diri-app/src/terminal_pane.rs:6283`.
- **Zeron does:** The terminal panel reads clipboard text and sends it with bracketed-paste framing when enabled. Searches for `ClipboardEntry::Image`, `new_image`, and `inline_images` under `zeron/crates/ui/src/terminal` found no image-paste or inline-image path. Evidence: `zeron/crates/ui/src/terminal/panel.rs:946`, `zeron/crates/ui/src/terminal/view.rs:310`.
- **Value for an agent desktop app:** medium — users can provide image context to agents directly from terminal workflows.
- **Windows:** unknown — Diri’s native clipboard and ConPTY paths exist, but clipboard-image staging and image display were not verified on Windows.
- **New since the old audit:** yes

#### F5. Clickable source references from terminal output
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** Diri recognizes terminal file references and URLs, exposes the reference under a cell for command-click, and resolves local paths against the session directory and workspace. Its code-intelligence layer can open a bounded source view at a parsed line and column. Evidence: `diri/diri/crates/diri-term/src/element.rs:42`, `diri/diri/crates/diri-term/src/element.rs:1548`, `diri/diri/crates/diri-app/src/code_intelligence.rs:32`, `diri/diri/crates/diri-app/src/code_intelligence.rs:125`, `diri/diri/crates/diri-app/src/code_intelligence.rs:183`.
- **Zeron does:** Searches for `hyperlink`, `link_at`, `open_url`, and `file_reference` in `zeron/crates/ui/src/terminal` found no terminal link or source-reference handling. The view handles cell rendering and pointer selection, but has no terminal-reference activation path. Evidence: `zeron/crates/ui/src/terminal/view.rs:138`, `zeron/crates/ui/src/terminal/panel.rs:1080`.
- **Value for an agent desktop app:** medium — compiler errors and agent-mentioned files become direct navigation targets.
- **Windows:** unknown — Diri has Windows terminal support, but Windows path/reference activation was not confirmed.
- **New since the old audit:** no

#### F6. Launch geometry and resize pacing
- **Donor:** both · **Kind:** behavior · **Verdict:** different
- **Donor does:** Waku creates its terminal at a fixed 52×36 before the view reports measured dimensions, then resizes the PTY from layout. Diri supports optional initial columns and rows in its launch recipe and rate-limits subsequent PTY resize submissions to an 8 ms cadence; the resize gesture path also holds reflow briefly to avoid exposing intermediate wrapping. Evidence: `waku/src/terminal.rs:651`, `waku/src/terminal.rs:1090`, `diri/diri/crates/diri-app/src/launch_recipe.rs:865`, `diri/diri/crates/diri-app/src/terminal_pane.rs:101`, `diri/diri/crates/diri-app/src/terminal_pane.rs:129`.
- **Zeron does:** Zeron’s terminal view reports measured grid metrics from its render geometry to the panel, which resizes the emulator immediately and debounces the engine resize by 80 ms. This avoids a guessed ongoing size but means the initial PTY geometry is not proven to come from the final measured viewport; the initial reserved-session size path was not verified here. Evidence: `zeron/crates/ui/src/terminal/view.rs:460`, `zeron/crates/ui/src/terminal/panel.rs:991`, `zeron/crates/ui/src/terminal/panel.rs:1012`, `zeron/crates/ui/src/terminal/panel.rs:1017`.
- **Value for an agent desktop app:** medium — startup wrapping and resize storms affect interactive TUIs.
- **Windows:** yes — Zeron uses ConPTY on Windows; Diri has native ConPTY support. Evidence: `zeron/crates/engine/src/terminals/windows.rs:14`, `diri/diri/crates/diri-pty/src/windows.rs:84`.
- **New since the old audit:** no

### Checked, zeron equal or better

| Donor behavior | Zeron counterpart (`path:line`) | Note |
| --- | --- | --- |
| 10,000-line bounded terminal scrollback | `zeron/crates/ui/src/terminal/emulator.rs:44`, `zeron/crates/ui/src/terminal/emulator.rs:181` | Same configured line count as Waku’s 10,000-line history (`waku/src/terminal.rs:61`, `waku/src/terminal.rs:207`); Diri’s cited 4 MiB cap is a renderer cache window, not the engine’s total history bound. |
| Selection, text copy, and bracketed text paste | `zeron/crates/ui/src/terminal/emulator.rs:294`, `zeron/crates/ui/src/terminal/emulator.rs:311`, `zeron/crates/ui/src/terminal/panel.rs:946`, `zeron/crates/ui/src/terminal/panel.rs:1210` | Zeron includes selection and text clipboard paths. Its measured-cell geometry supports pointer mapping; Waku and Diri also provide these basics. |
| Windows ConPTY and process-tree cleanup | `zeron/crates/engine/src/terminals/windows.rs:14`, `zeron/crates/engine/src/terminals/windows.rs:133`, `zeron/crates/engine/src/terminals/windows.rs:430` | Zeron has a real Windows backend and Job-based termination; this is not an absent feature. Diri’s detached Holder gives it broader session survival. |

### Coverage

| Starting module | Read: full / partial / not | Note |
| --- | --- | --- |
| `waku/src/terminal.rs` | partial | PTY setup, dirty signaling, rendering, clipboard, links, resize and cursor scheduling traced. |
| `diri/diri/crates/diri-term` | partial | Buffer, renderer, scrollback and find paths traced; remaining themes, input and image internals not fully audited. |
| `diri/diri/crates/diri-terminal-state` | partial | Screen snapshot/history and find-capture references inspected; full parser/state lifecycle not traced. |
| `diri/diri/crates/diri-pty` | partial | Windows ConPTY and process cleanup paths inspected; Unix backend not traced in depth. |
| `diri/diri/crates/diri-app/src/terminal_pane.rs` | partial | Resize, image paste, image loading, find and damage hooks traced. |
| `diri/diri/crates/diri-app/src/terminal_pane/` | partial | Controller reconnect, scrollback, paste and search workflow paths traced. |
| `diri/diri/crates/diri-app/src/launch_recipe.rs` | partial | Initial geometry options inspected; complete recipe execution path not traced. |
| `diri/diri/crates/diri-app/src/code_intelligence.rs` | partial | Terminal-reference resolution and source opening inspected. |
| `diri/diri/crates/diri-app/src/external_drop.rs` | partial | Path staging and terminal-drop plan inspected. |
| `diri/diri/crates/diri-engine/src/completed_terminal.rs` | partial | Checkpoint format/storage inspected; module says lifecycle wiring is absent. |
| `diri/diri/crates/diri-engine/src/attach.rs` | partial | Attach seeding, per-session pump and re-seed behavior inspected. |
| `diri/diri/crates/diri-engine/src/inject.rs` | partial | Search pass only; no terminal-specific behavior established. |
| `diri/diri/crates/diri-engine/src/holder/` | partial | Windows Holder ownership and server paths inspected; complete Holder protocol not traced. |
| `diri/diri/WINDOWS.md` | partial | Terminal support and outstanding Windows validation statements inspected. |
| `zeron/crates/ui/src/terminal/` | partial | Emulator, render and panel paths inspected; remaining terminal interactions not fully traced. |
| `zeron/crates/engine/src/terminals.rs` | partial | Caps, replay, lifecycle and cleanup inspected. |
| `zeron/crates/engine/src/terminals/` | partial | Windows ConPTY backend inspected; other platform implementations not fully traced. |