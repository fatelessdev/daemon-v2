# Gates: workstreams and automations, done properly

OWNS: crates/**, droid/src/**, droid/packages/**, droid/README.md, droid/scripts/parity.ts, references/**

Status 2026-11-02: the user paused C, E and F ("pause C, E and F do the rest and build"); A, B, D go on and get built.

Scope: fix every shortcut and miss listed for the Mission choice, workstream agents (live transcripts, history, steering, live status and attention, no full scans, stop/rename/archive), automation runs (open, steer, history, live state) and Droid's daemon detection, on both the Droid and Daemon sides, verified live, then released and installed.

- [ ] A1: the Mission choice is one slider card (title = the chosen kind, wrapped description, three-stop slider), covered by a unit test of its stops
  CHECK: node references/unlazy/gate.mjs ui-tests
  EXPECT: GATE ui-tests PASSED
  EVIDENCE: pending

- [ ] A2: the Mission slider card looks right and works by click in the installed app (checked by the user)
  EVIDENCE: pending

- [ ] B1: Droid relays a workstream agent's live session notifications to the exec client, and the driver turns them into the agent's worker events (live, through the driver)
  CHECK: node references/unlazy/gate.mjs live-workstreams
  EXPECT: GATE live-workstreams PASSED
  EVIDENCE: pending

- [ ] B2: an agent's transcript is the real transcript view (worker doc + Transcript), with its history written into the doc for agents that ran before the chat watched them; the plain-text disk reader for transcripts is gone
  CHECK: node references/unlazy/gate.mjs harness-tests
  EXPECT: GATE harness-tests PASSED
  EVIDENCE: pending

- [ ] B3: the composer steers the agent on show: its placeholder names the agent and a send reaches that agent's session, which answers (live test live_workstream_agents_stream_and_take_steering)
  CHECK: node references/unlazy/gate.mjs live-workstreams
  EXPECT: GATE live-workstreams PASSED
  EVIDENCE: pending

- [ ] B4: the roster's status comes from live state (working, idle, waiting on you for a question or a permission, failed) carried in the chat's mission state, not from transcript tails, and the open lead no longer rescans every session file every 3 seconds
  CHECK: node references/unlazy/gate.mjs ui-tests
  EXPECT: GATE ui-tests PASSED
  EVIDENCE: pending

- [ ] C1: an automation's run history (its tagged run sessions, outcomes from runs.json, in progress from Droid's live run markers) is read and tested
  CHECK: node references/unlazy/gate.mjs harness-tests
  EXPECT: GATE harness-tests PASSED
  EVIDENCE: pending

- [ ] C2: a run opens as a chat with its transcript, can be continued (steered) once it has ended, and shows as running (not continuable) while Droid's daemon still runs it (live test live_automation_run_opens_and_continues)
  CHECK: node references/unlazy/gate.mjs live-automations
  EXPECT: GATE live-automations PASSED
  EVIDENCE: pending

- [ ] D1: stop and rename an agent from the roster reach Droid through Factory's own stopDroid / renameDroid (as a mission session), live test live_workstream_agent_actions. Archive is not an agent action in Factory's roster (only a lead's, agents left alone), so none is added.
  CHECK: node references/unlazy/gate.mjs live-workstreams
  EXPECT: GATE live-workstreams PASSED
  EVIDENCE: pending

- [ ] E1: our Droid's daemon records itself (pid, port) and a second `droid daemon` refuses to start while one runs; Daemon finds the running one from that record, not port 37643 alone
  CHECK: node references/unlazy/gate.mjs droid-single-instance
  EXPECT: GATE droid-single-instance PASSED
  EVIDENCE: pending

- [ ] F1: Droid builds and parity stays identical on all four rows
  CHECK: node references/unlazy/gate.mjs parity-identical
  EXPECT: GATE parity-identical PASSED
  EVIDENCE: pending

- [ ] F2: engine, UI and harness compile and their tests pass after everything
  CHECK: node references/unlazy/gate.mjs engine-check
  EXPECT: GATE engine-check PASSED
  EVIDENCE: pending

- [ ] F3: release build installed over the user's Daemon (hash match) and the new Droid installed to ~/bin, both committed
  EVIDENCE: pending
