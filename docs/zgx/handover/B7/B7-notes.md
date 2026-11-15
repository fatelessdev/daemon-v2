# B7 notes

WT = C:\Users\dashi\Documents\daemon-v2\.claude\worktrees\zgx-upstream-merge-349f10

## Read so far (main checkout docs)
- Brief B7, findings 5.16, 5.8 line 33/49 (5.8 line 33: "session.luau draws a compaction" -> must check zgx working line for compaction!)
- references FRESH: zgx-droid-proxy.md, zgx-plugin-ui.md (both read; key: shown() in droid.luau ~144-169; droid_publish only for showing(); automations_bridge pattern; page_tests page_in)
- Build: PowerShell + vcvars64; RUST_MIN_STACK=8388608. My helper: scratchpad b7/cargo.ps1 -Dir <dir> -Log <file> <cargo args>

## Facts (worktree)
- zgx working line: turn_state.luau speaks only Cloud machine words + Interrupted; session.luau "compact" = compact transcript pref, "retry" = message retry button. Deck alerts (ds/composer_dock.luau 85-121, fed only by cloud_tray.luau 146) and notice: no compaction/retry. => no STOP.
- StatusLine: crates/ui/src/harness/status_line.rs (62 lines, has a test); users: harness/mod.rs:40 `pub mod status_line;`, shell/droid_session.rs:13 import, :189-213 draws it (12px text_muted + gradient spinner when spins).
- proto: droid_session.rs DroidSessionState (working_state, retry: Option<LlmRetry{attempt,reason}>, working() = != "idle", new(id)). lib.rs:13 `pub mod droid_session;`.
- GPUI watch (shell/droid_session.rs 47-180): target = chat config.harness==Droid && harness_session_id non-empty; targetDeviceId when chat.device_id != local device. Loop: subscribe WATCH_DROID_SESSION {sessionId,targetDeviceId?}; each frame parsed DroidSessionState (bad frames skipped); on fail or end -> if still wanted, sleep 2s, again. Watch replaced when session id changes.
- Engine: rpc.rs 4156 WATCH_DROID_SESSION -> droid_session::watch (stream); forwardable (2539) + stream (2699).
- zgx Rpc: engine/rpc.rs watch_ending(method, params, on_item, on_end(why)) -> Watch (drop cancels). bridge.rs droid_start shows usage with crate::engine::get().connection(5s).
- Proxy: droid.rs Proxy<S,W,E> fields; showing() = watching ∪ automations.watching; published() json {workstreams, automations}; droid_publish (bridge.rs 278) sets same value to every showing plugin that may("droid").
- bridge.rs droid_expose registers actions: droid_call, droid_rule, droid_watch_automations, droid_watch. droid_watch_automations (automations_bridge 122-153): may check, count, first->follow, publish deferred via tasks.spawn.
- sessions::with_chats(|here, chats_json| ..): chat json has id, deviceId, harnessSessionId, config.modelOptions, parentChatId... need harness field name (TODO check proto Chat config.harness wire).
- droid.luau shown(action) 152-177 counts globally; need per-chat variant.
- Placement: zeron.place before/after -> ui.contribute{target, before=Guard}; zgx lower.rs in_place 2577-2590: siblings added beside target become children of target's PARENT (display:contents wrapper providing target's provides). #chat-composer's parent = ui.row id chat-composer-dock (screens/chat/composer.luau 1645-1676, justify center, horizontal) => a `before` node sits LEFT of the composer, not above. Zeron's own floating things above composer are absolute (ds/composer.luau tray_pill top=-(PILL_H 30+PILL_GAP 6)). Transcript foot = composer height - FOOTER (dock.luau room) => no room reserved above composer.
- GPUI status line replaced the strip's own word (shell.rs 13237-13245); zgx's equivalent word is the transcript turn foot (turn_state.luau).

