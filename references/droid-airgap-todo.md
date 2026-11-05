# Droid under airgap: to-do

Terms follow `GLOSSARY.md` at the repo root: a mission (1.0), a workstream
(Missions 2.0: a lead and its agents) and Software Factory (with its own
"Software Factory workstream" record) are different things.

From session "verify Droid client/server claims" (2026-11-02). Everything below is
for our Droid build on `daemon/droid` and Daemon's Droid harness.

## Done and committed (`16fdc14f`)

- Local automations under airgap (tools, `/automations`, poller, all backend
  write-backs skipped/vetoed, cloud list skipped). Verified end to end.
- Missions 2.0 local half: `AIRGAP_PINNED_FLAGS` pins `missions_v2_tui`;
  mission discovery treats cloud sync as off. Flag verified; no mission run yet.
- parity.ts intended tools, README section, installed to `~/bin/droid.exe`.

## Status 2026-11-02 (evening)

Done and committed on daemon/droid: Automations page with Run now / Pause /
Resume / Delete (7a877eef, c1e78c29); Droid's daemon kept running by Daemon;
`droid automation` command + resume fix (3b51e541); session index opens
(79f035b2); agent messages reach an exec-hosted lead (c4a9185c); agents'
questions and permissions relayed to Daemon (8e2b6407); Workstreams page,
composer Off | Mission | Workstream, Workstream roster tab, lead chats in the
sessions list, GLOSSARY.md (51064764); agent question cards + agents' model
(54dfd0c4). Not done: agents folded under the lead in the sidebar (needs
the sidebar's drag/height code reworked; the user may still want it), a
"needs attention" status in the roster (an agent waiting on you is only
seen by its question card), the roster's Pull requests tab, listeners and
shared context spaces.

## Housekeeping

- [x] Commit the changes above (only this session's files; the branch has other
      uncommitted work from earlier sessions).
- [ ] End the leftover test daemon (`droid.exe daemon`, PID 2964) in Task
      Manager, then delete `~/bin/droid.exe.interim-2026-11-02`.
- [ ] Test automation parked in the session scratchpad (`airgap-e2e-test`);
      delete it or move it back.

## Daemon UI (requested 2026-11-02)

- [x] Automations page in Daemon (harness mode sidebar, under Missions): lists
      every device's automations with schedule, status, run count, last run;
      opens the last run's chat. Read-only.
- [x] (Done, brief phase 5.) Automations actions in Daemon: create (schedule only), edit, pause,
      run now, delete, run history (from each automation's `memory/state.json`
      and `memory/runs.json`). Needs the Droid driver to call the daemon's
      automation methods over exec.
- [x] (Replaced: workstreams have their own sidebar section and Agents tab, brief §3.) Missions 2.0 in Daemon's Mission tab next to Missions 1.0 (design below).
- [x] (Settled by brief §3 and §4; the proposal and storage notes below are history.) Open question: how both mission kinds are listed (see proposal).

How Missions 2.0 is stored (checked 2026-11-02): no mission folder. The lead
is an ordinary Droid session whose `.settings.json` carries the tag
`{name: "mission-v2", metadata: {kind: "orchestrator", missionId: <own id>}}`;
each agent is its own session tagged `kind: "agent"` with the lead's id as
`missionId` (and `callingSessionId`). Exec can start a lead (initialize with
`tags: [{name: "mission-v2"}]`), but agents run in Droid's local daemon
(`DelegationCore` → `TuiDaemonAdapter`), not in the exec process. So Daemon
lists 2.0 missions by scanning session settings for the tag, and shows agents
read-only from their transcripts (or attaches through the daemon). The only
lead on disk ("Bruh", council of cats, 2026-11-01) is empty: no 2.0 mission
has run end to end yet.

Automations page actions (pause/resume, run now, delete, create) must go
through Droid's daemon: it keeps pause state in memory ahead of
`HEARTBEAT.md`, so editing the file alone doesn't take hold until rediscovery.

Proposal for listing both mission kinds: one Missions list, each row marked by
kind. A 1.0 mission opens today's Mission Control (features, workers,
validation). A 2.0 mission opens a roster view (lead + agents as separate
sessions, their status, messages between them). Starting a mission asks which
kind. Confirm with the user before building.

## Verification left

- [ ] Run a Missions 2.0 mission in Droid's TUI (`/missions`) under airgap.
- [ ] Open `/automations` in Droid's TUI once.
- [ ] Watch logs for any other Factory 401s after a day of normal use.

## Airgap leaks

- [x] (Fixed: `ApiClient` now throws `AirgapBlockedError` for every backend request, `ApiClient.ts:274-280`.) daemon-core `ApiClient` has no airgap veto ("left to the callers"):
      decide whether to block every daemon call to Factory in airgap.

## Automations: what's left

- [ ] Webhook triggers locally: route on the daemon's `Bun.serve`, secret +
      `payloadRegex`, pass the payload into the run, lift the local refusal.
      Outside callers need a tunnel.
- [ ] Chained automations locally: start B when A's run ends (daemon already
      sees run end; dispatch already carries chain context).
- [ ] Slack triggers: only with the user's own Slack app/token; most work.
- [ ] (In progress, uncommitted: airgap confirms the target locally; needs a live run.) Shared-session delivery (`deliverToSessionId`) fails in airgap
      (`readBackendSession`); decide whether to resolve it locally.
- [ ] Tool descriptions still offer "remote"; consider airgap-only wording
      (parity impact).

## Workstreams (Missions 2.0): what's left

The full list is `workstream-parity.md`.

- [ ] Shared context spaces (`missions_v2`): local Context API server
      (`/api/context`, ~18 routes, schemas in
      `packages/droid-sdk-core/src/protocol/context/schemas.ts`). Hard part:
      the server's `auto` merge. Design-first card proposed (task_c4fa18bf).
- [ ] Listeners (need shared spaces).
- [x] (Dropped, user 2026-11-05, rank 47.) Multi-machine missions: need Factory computers; out of scope.

## Software Factory

- [ ] Local store server for `POST /api/v1/software-factory/store`: 6 batch
      ops (get/list/create/update/delete/count) in one transaction, exact
      `first`/`require`/`onConflict` semantics and `[code] operation <i>:`
      errors, 7 entities.
- [ ] Other routes the client calls: drafts, activate, kick (coordinator
      lease), content, signal attachments, triage-inputs, dashboard, teams
      (Firestore routes with server logic: acyclic parent, reparent on delete).
- [ ] Point `apiBaseUrl` for the SF store at it; worker pool then runs locally.
- [ ] Keep the SF builtin skills (user plans to use them).

## Connectors

- [ ] Not unlockable: Factory's gateway holds the OAuth tokens. Local path is
      MCP servers or CLIs (`gh`, `glab`) with the user's own credentials.
      Decide which integrations matter first.
