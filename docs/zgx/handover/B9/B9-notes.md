# B9 notes (worktree zgx-upstream-merge-349f10)

WT = C:\Users\dashi\Documents\daemon-v2\.claude\worktrees\zgx-upstream-merge-349f10

## Zeron side
- TurnControl (crates/harness/src/lib.rs:81-): set_background_processes(Vec<BackgroundTask>) :133 whole set oldest first; set_background_output(id, OutputSource) :138; background_stop_requested() :153; set_wakes_on_background :193; set_background_agents :199; note_wake :205.
- background.rs: BackgroundWork::set drops outputs of ids that left the list (:102); output() reads File tail 16KB; request_stop only if listed.
- BackgroundTask {id, command, description: Option, started_at: DateTime<Utc>} proto/entities.rs:665.
- Claude: claude/mod.rs:1518-1526 set_background_processes(shells.tasks()) when listed changed, then set_background_output File for each output file; :1336 set_wakes_on_background(true); :1533 set_background count + agents; :1541 note_wake; :1802 stop arm `if !interrupted` sends stop_task control request; failure logged (:1508 "control request failed").
- Codex: codex/mod.rs:2591-2617 publish_background, sorted by started_at then id, description None; :2427 stop arm, terminate failure -> tracing::debug.

## Droid Runner (crates/harness/src/droid/session.rs)
- Runner.turn: TurnControl (:115), default at :224 (replaced by mod.rs?). run() select loop :605-618.
- open(): load_session branch :436-502 (`loaded` json; store reads loaded["backgroundProcesses"]).
- notification() match :1181-1327; droid_working_state_changed :1227-1237.
- self.mission.notification(...) early return :1172 — check it doesn't eat background frames.

## Store (droid/store.rs)
- :256 load: processes(&result["backgroundProcesses"]) ; :496 frame: processes(n); processes() :651-667 reads snapshot["processes"][] {id, pid, command, startedAtMs, toolUseId, outputFile}.
