# Droid port review: our build vs the Zeron PRs vs the Factory app

Date: 2026-11-03. Branch `daemon/droid` at `357c59f2`. Nothing in this review has been built or changed. It is for you to read and decide on.

Sources:
- Last session: "Factory Droid client/server architecture" (`dabd9d9d…jsonl`).
- PRs fetched as `refs/remotes/pr/{1131,1114,372}` from `zeronsh/zeron`.
- New reverse-engineering of the Factory desktop app 1.1.0 in `Documents/Reverse Engineer/factory-re/` (notes `00`, `10`, `20`).
- Our Droid source, including `droid/packages/daemon-core` and `daemon-sdk`.

---

## 1. The short version

1. **The main cause of the bad port is the plumbing, not the screens.**
   - The Factory app never runs `droid exec`. It starts one `droid daemon` and talks to it over one connection with about 150 `daemon.*` methods. That daemon holds the lead and every agent, and it labels every event and question with the session it came from.
   - We run one `droid exec` per chat, and then patched Droid four times to make up for it:
     - a relay for agents' questions;
     - a relay for agents' streams;
     - a run-request file plus a new `droid automation` command;
     - a "local recipient" fix for the hidden second copy of the lead.
   - Each of these exists only because we picked the wrong client surface.
2. **Our "spec" was the wrong Factory product.** We copied the Droid *CLI terminal UI*. Daemon is a desktop app, and Factory has a desktop app that disagrees with the CLI in places that matter:
   - The roster groups are **Waiting on you / Working / Idle / Archived**, not Needs attention / Working / Ready.
   - **Agents can be archived.**
   - An agent opens as **its own session view**, with "Message this agent…" and "Back to workstream: X".
   - The lead's chat shows an **"N waiting · View Agent" card**.
3. **The airgap blocker from last session was wrong.**
   - Last session said Droid's daemon only accepts Factory-signed-in clients.
   - The daemon source says that under airgap both sides share a synthetic identity, `'airgapped-token'`, so Daemon can connect as a client.
   - Not yet proven live: it needs one test.
4. **PR 1131 has a better-tested core driver than ours**: the settings check, plan approval, subagent draining and install routes. **We are far ahead on features**: Missions, Workstreams, Automations, quota, proxy and the slider. 1114 and 372 are thin ACP integrations with a few small things worth taking.
5. **Both bugs you hit are real, and I found the causes** (section 3).

---

## 2. Where things stand: what's left from last session

**Done and committed** (`7a877eef` … `357c59f2`):
- Automations page with Run now / Pause / Resume / Delete.
- Daemon keeps `droid daemon` running.
- Session-index fix.
- Agent messages reach the live lead.
- Workstreams page, Workstream tab (roster), the Mission slider card.
- Live agent transcripts, steering an agent, agent Stop/Rename.
- "Needs you" limited to questions and permissions.
- `AGENTS.md`.

**Paused by you, never done:**

| | Item |
|---|---|
| C | Automation runs: run history, open and steer a run, live "running" state |
| E | Droid's daemon single-instance record. Daemon still only probes port 37643 |
| F | Parity re-run (not run for `4d870e0f`), upstream merge, release build |

**Still open from the audit:**
- #3 automation create/edit form.
- #10 Workstream settings (agents' reasoning, lead model and effort, Workstream Defaults).
- #11 New Workstream form.
- #12 Pull requests tab.
- #13 workstream rename and archive.
- #15 agents folded under the lead in the sidebar (deferred).
- #16 listeners and shared context spaces (blocked under airgap).
- "Orchestrator waiting" note in the roster.
- Later: webhook and chained automations, Software Factory, connectors.

**Housekeeping:** seven `zeron.*.exe.bak` files (1.4 GB) in `%LOCALAPPDATA%\Programs\Daemon`, waiting on your word.

---

## 3. The two bugs

### 3a. The Mission slider only clicks
**Cause (confirmed in code).** `mission_slider` in `crates/ui/src/pickers/compact.rs:1420-1494` is three click zones over a fixed thumb.
- No drag handler, no thumb animation, and no live retitle while dragging.
- The effort slider in the same file has all three:
  - `effort_dragging` and `drag_fraction` (:96, :651-654, :1079-1160);
  - `ScalarTransition` motion;
  - retitling while it drags (:922).
- So the card looks like the effort slider but behaves like three buttons.

**Fix.** Pull the effort slider's drag and motion code into one shared slider that both use:
- the thumb follows the pointer and snaps to the nearest stop on release;
- it glides between stops;
- the title and description change as you drag;
- Left and Right arrow keys work too.

This is about one file, plus a test that drags.

### 3b. A worker's question shows on the lead, then disappears
**What happens now (confirmed in code):**
1. Our Droid relays the agent's question to the *lead's* exec connection. The driver adds the agent's name to the header and posts it as an input request **in the lead's chat** (`crates/harness/src/droid/permission.rs:252-266`, `session.rs:981-990`).
2. The composer shows a question only if it sits in the lead's **latest assistant message** (`pending_input_request`, `composer.rs:706-724`). Once the transcript has anything and the question isn't in that latest message, the panel lets go of it (`composer.rs:9024-9050`).
3. While an agent is on show, **Enter goes to the agent before the question panel gets it** (`on_submit`, `composer.rs:9236-9248`). That's why it feels like the question belongs to nobody.

**The likely trigger for "switch away and back, it's gone":** the lead's chat gets a newer assistant message while you're away. The lead wakes for another agent's message, or the relay opens a new entry. The question is then no longer in the "latest" message, so the panel drops it. Meanwhile the agent is still blocked waiting for an answer. One debug run with the engine log will confirm which of the two it is, before any fix.

**How Factory does it:**
- Every question carries its session id. The roster's attention rule matches `sessionId === agentSessionId` (`renderer-index.js:864345-864377`).
- The question belongs to **the agent**:
  - its roster row says "Has 1 question for you" under **Waiting on you**;
  - the lead's chat shows a **"1 waiting · View Agent"** card;
  - the question is answered **in the agent's own view**, where the composer already says "Message this agent…".

**Fix (recommended):** do it Factory's way.
- The question goes into the agent's own transcript, and the composer answers it while that agent is on show.
- The lead's chat gets the "N waiting · View Agent" card instead of the question itself.
- The roster row gets the attention line.

It also gets much simpler if we switch to the daemon client (section 4), since questions would arrive already tagged with the agent's session.

---

## 4. Why the port keeps going wrong, and the fix

| | Factory desktop app | Daemon today |
|---|---|---|
| Process | One `droid daemon --listen ipc` (or `--port` + `--parent-pid`), a child of the app (`main-initLifecycle:22704-22739`, :23568-23805; confirmed in `desktop-droid.log`) | One `droid exec` per chat, plus a detached `droid daemon` for automations |
| Lead and agents | All sessions inside that one daemon | The lead in exec; agents in exec's in-process core; a second core in the detached daemon |
| Agent stream | `daemon.session_notification` tagged with its session | Our relay patch → `mission_worker_notification` |
| Agent question | `receive_ask_user_request` tagged with its session | Our relay patch → shown in the lead's chat |
| Automations | `run_/pause_/resume_/create_/update_/delete_automation`, `get_automation_history` | Reading files, plus a run-request file and our own `droid automation` command |
| Second-instance guard | HTTP probe + process identity, then kill or refuse with a reason (`XH`) | Port 37643 probe only |
| Auth | `daemon.authenticate`; airgap = the synthetic `airgapped-token` identity | n/a |

**The recommendation:** make Daemon a client of `droid daemon` for everything except plain one-chat use, which can stay on exec at first.
- **What that buys:**
  - Agent streams, questions, permissions, stop, rename and archive all come from Factory's own server code, with session tags.
  - Automation verbs, history and live run state come for free (items C and E).
  - Our four Droid patches can mostly be retired, so Droid moves back toward stock and parity gets easier.
- **What it costs:**
  - A new Rust client for the `daemon.*` protocol, over WebSocket since Node IPC framing is awkward from Rust.
  - Re-pointing the Workstream and Automations code at it.
- Factory's own client library (`droid/packages/daemon-sdk/src/DaemonClient.ts`, `RequestEngine.ts`) is the reference.
- **Step 0 before anything:** one live `daemon.authenticate` against an airgapped daemon, to prove the token route.

---

## 5. Comparison 1: our build vs the three PRs

What each PR is:
- **1131** (Pratham Dubey, 2026-11-03, +4,743): a native `stream-jsonrpc` driver plus subagent streaming. It has a written wire contract (`droid/PROTOCOL.md`) and a large test suite.
- **1114** (2026-10-30, +282): Droid through ACP (`droid exec --output-format acp`). Brand mark, installer and pickers.
- **372** (2026-09-15, +799): Droid through ACP, plus a "Permission" control added to every harness. Older; Zeron's three access modes have since replaced the idea.

| Area | Ours | 1131 | 1114 | 372 | Winner |
|---|---|---|---|---|---|
| Transport | `stream-jsonrpc` exec + proxy + our Droid | `stream-jsonrpc` exec, stock Droid | ACP | ACP | Ours/1131 over ACP. Neither beats the daemon (section 4) |
| Applying settings | Reads `settings_updated`, no tie to the request | **Waits for the `settings_updated` whose `requestId` matches the update**, checks the effective model, effort, spec model, autonomy and `availableAutonomyLevels` before prompting, never updates mid-turn | ACP config | ACP config | **1131.** Stops a capped or coerced model from running silently |
| Plan approval (spec mode) | Mission proposal injected as text; spec handled | **The plan is real markdown kept outside the work fold**, survives the privacy filter and reload, copies with the reply; answer mapped per access mode (`proceed_once` / `_auto_run_medium` / `_high`); missing option = visible cancel; a test keeps the buttons on screen | Not exposed | n/a | **1131** |
| Question panel | Latches on the first frame | **Won't latch an empty panel** before the questions arrive (`composer.rs` fix) | n/a | n/a | **1131** (small, and related to 3b) |
| Subagents (Task) | Tail the child file, settle on `agent_turn_outcome` | Tail, **check the file header** (child/parent/tool ids), settle on `child_session_settled`, **drain until 2 s quiet (10 s max)**, fall back to chip-only | none | none | **1131** (more robust), on the same Zeron subagent primitive we use |
| Stream edge cases | most | Text retractions keep text and warn; EOF mid-turn = error; steer receipt by `requestId`; `-32004` = fresh session with a notice; auth failure = `/login` hint | partial | partial | **1131** |
| Model list and cache | Proxy-aware list, quota | `list_models`; **cache hashes only `settings*.json` and `auth-deployment.json`**, so keyring rewrites don't bust it (1114's `b33eb1f4` does the same) | ACP list, exact id match | ACP | Ours for features; **adopt the cache rule** (matches our cache-miss finding) |
| Install and update | Our own `~/bin` build | **Native installer, then brew, then npm; updates through its owner; auto-update off for children** | installer + paths | n/a | **1131** for stock users. Ours stays for our build |
| Effort mapping | Proxy rows | Only standard levels | `minimal` → `off/minimal/low` ladder | n/a | Ours; check 1114's ladder |
| Access modes | Zeron's 3 modes → autonomy | Same | Same | Droid's own Off/Low/Medium/High | Ours/1131. 372 is superseded |
| Missions 1.0, Workstreams, Automations, quota, proxy, Mission slider | **Yes** | No | No | No | **Ours, by far** |
| Mobile brand marks, picker screenshot, README section | partial | yes | yes | yes | **Adopt** (cheap) |
| Tests | Live tests + 143 UI | **1,118-line driver test + fake RPC fixture**, UI layout test | probe | small | **1131** |

**Result of comparison 1:** keep our feature set and port 1131's driver guarantees into our driver:
- the `requestId` settings check;
- plan proposals as markdown outside the fold, with per-access-mode approval mapping;
- the empty-panel guard;
- subagent header check and draining;
- the stream edge cases;
- the cache-hash rule;
- install routes;
- the test fixture style.

Take the brand marks and README from 1114. Nothing from 372.

---

## 6. Comparison 2: our build vs the Factory desktop app

| Area | Ours | Factory app | Winner |
|---|---|---|---|
| Plumbing | exec per chat + patches | One daemon, one connection, session-tagged | **Factory** (section 4) |
| Where workstreams live | A Workstreams page in Droid nav; the lead is a normal sidebar chat | A **"Workstreams" sidebar section** beside Projects/Recent/Pinned, plus New Workstream | **Factory**. Matches your "agents folded" idea without nesting every agent |
| Starting one | The slider's Workstream stop in the composer | "New Workstream" form: orchestrator machine, folder, worktree or branch with live description; setup steps shown where the composer goes | **Both.** Keep the slider as a Daemon shortcut (you approved it); add Factory's form |
| Roster groups | Needs you / Working / Ready | **Waiting on you / Working / Idle / Archived**; Working sorted by name, others by last change | **Factory** (desktop beats CLI for a desktop app; needs your OK, see section 9) |
| Roster status | Live state | Same, plus **optimistic "New agent" rows** while the lead's spawn is in flight, an unread dot, and an "attention line" (earliest question or permission, with text) | **Factory** |
| Agent view | Transcript in the main column, composer "Message ‹agent›…", Stop/Rename | Its **own session view**, "Back to workstream: X", "Message this agent…", the questions answered there | **Factory** layout on our Zeron transcript primitive |
| Lead chat | Plain transcript | **"N waiting · View Agent" card**, **"N agents working · View agents"** line, lead's agent tool calls folded into "Started 2 of 3 agents" / "Sent message to 2 agents" / "Interrupted 1 agent" | **Factory** |
| Agent actions | Stop, Rename | Stop ("Stop agent?"), Rename, **Archive** ("Archiving X"), "Didn't interrupt X; it was already idle" | **Factory** |
| Side panels | One Workstream tab | Agents, Files, Terminal, PRs, Automations, Browser | **Factory** for Agents and PRs; Zeron already has files and terminal |
| Settings | Agents' model only | **Workstream Defaults**: orchestrator model and reasoning, agent model, compaction budget | **Factory** |
| Automations | Page + 4 actions over files | Full verb set over the daemon + history + per-workstream automations | **Factory** |
| Second-instance guard | Port probe | Probe + identity + clear refusal reasons; daemon is the app's child | **Factory** for detection. **Ours** for keeping it alive while Daemon is closed, if you want schedules to fire then (your call) |
| Mission slider | Yes (click-only bug) | None | **Ours** (Daemon-only, approved), once it drags |
| Visual look | Zeron glass, wallpaper, Zeron components | React web UI | **Ours.** Keep Zeron's look; take Factory's behaviour |

---

## 7. Comparison 3: the two winners, merged

Not everything compares:
- The PRs don't own the harness and have no Missions, Workstreams or Automations.
- The Factory app is TypeScript/React talking to a daemon, not Rust.

So the merge is: **Factory's plumbing and behaviour, 1131's driver discipline, our features and Zeron's look.**

| Layer | Final pick | From |
|---|---|---|
| Client surface | `droid daemon` client for Workstreams and Automations (and eventually everything); exec stays for plain chats until the client is proven | Factory |
| Driver guarantees | `requestId` settings check, plan proposal as markdown + per-mode approval, empty-panel guard, subagent header check + draining, stream edge cases, cache-hash rule, test fixture | 1131 |
| Install and update | 1131's routes for stock Droid; our `~/bin` build stays the default for us | 1131 + ours |
| Workstream placement | A sidebar **Workstreams** section + New Workstream form; the Workstreams page stays as the full list | Factory |
| Roster | Waiting on you / Working / Idle / Archived, optimistic rows, attention line, unread dot | Factory |
| Agent view | Own view with back link, composer "Message this agent…", questions answered there; on Zeron's transcript | Factory + Zeron |
| Lead chat | Waiting card, working line, folded agent tool lines | Factory |
| Agent actions | Stop, Rename, Archive | Factory |
| Settings | Workstream Defaults (orchestrator and agent model and reasoning, compaction) from the proxy rows | Factory + ours |
| Automations | Daemon verbs, history, open a run, live state | Factory |
| Mission slider | Keep; make it drag | Ours |
| Visuals | Zeron components and glass throughout | Ours (Zeron) |
| Our Droid patches | Retire the relays, run-request file and `droid automation` once the daemon client covers them; keep the session-index fix | Cleanup |

---

## 8. UI, UX and polish: where we are against all four

| | Ours | 1131 | Factory app |
|---|---|---|---|
| Look | Strongest: Zeron glass, wallpaper, consistent components | Stock Zeron | Clean web UI |
| Plan review | Weak: proposal is plain injected text | Best: markdown outside the fold, buttons stay on screen | Good: "Steer it, then approve it" |
| Questions | Broken for agents (3b) | Solid for one chat | Best: per agent, with roster and lead-chat cues |
| Team overview | One tab, groups only | n/a | Best: sidebar section, roster with attention text, lead cards |
| Feedback while starting | None | n/a | Best: "Starting 3 agents", setup steps where the composer goes |
| Controls | Slider looks right, doesn't drag | n/a | n/a |

---

## 9. Decisions I need from you (per `AGENTS.md`)

1. **Which Factory product is the spec** when the CLI terminal UI and the desktop app disagree? My recommendation is the desktop app, since Daemon is a desktop app. Known disagreements:
   - roster group names (Needs attention / Working / Ready vs Waiting on you / Working / Idle / Archived);
   - archive for agents (CLI: no; desktop: yes);
   - how an agent opens (CLI: a pane; desktop: its own session view).
2. **Switch to a `droid daemon` client?** Recommended, starting with Workstreams and Automations, after the step-0 auth test.
3. **Detached daemon or child daemon?**
   - Factory: the daemon lives and dies with the app.
   - Ours: it stays up so automations fire while Daemon is closed.
   - Keep ours (with Factory's detection), or follow Factory?
4. **Adopt the 1131 driver guarantees** listed in section 5 into our driver? Recommended.
5. **Fix order.** Proposed:
   - both bugs;
   - step-0 auth test;
   - daemon client;
   - Workstreams on it (roster, agent view, lead cards, archive);
   - Automations on it (C, E);
   - 1131 driver guarantees;
   - forms and Workstream Defaults;
   - PRs tab;
   - F (parity, upstream merge, release).

---

## 10. Evidence index

- Factory launch: `factory-re/extracted/pretty/main-initLifecycle-Coh4Gd7d.js:22704-22739, 23568-23805`; stale check `XH`; log `%APPDATA%/Factory/logs/desktop-droid.log`.
- Preload bridge: `main-preload.js:36425-36460`.
- Roster logic: `renderer-index.js:864319-864501`.
- Strings: `factory-re/extracted/pretty/i18n-en.js` (see `factory-re/notes/20-workstreams-ui.md`).
- Airgap auth: `droid/packages/daemon-core/src/server/auth/utils.ts:605-616`; `droid/packages/runtime/auth/src/auth/common/constants.ts:25`.
- Slider: `crates/ui/src/pickers/compact.rs:1420-1494` vs :96, :651, :922, :1079-1160.
- Question path: `crates/harness/src/droid/permission.rs:252-266`, `session.rs:981-990`, `crates/ui/src/composer.rs:706-724, 9024-9050, 9236-9248`.
- PR 1131 contract: `git show pr/1131:crates/harness/src/droid/PROTOCOL.md`.
