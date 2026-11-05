# Workstreams, listeners and Software Factory (2026-11-05)

These three are easy to mix up. A listener is part of a workstream. Software Factory is a separate system, and listeners replace its entry points when they're on. Terms follow `GLOSSARY.md`.

## Side by side

| | Workstream | Listener | Software Factory |
|---|---|---|---|
| **What it is** | A lead and long-lived agents, each owning an area | A permanent agent in a workstream that watches a source | An assembly line: triage → signals → changes → worker → PR → steward |
| **Who runs the work** | Sessions you can open and message | The workstream's lead spawns an agent per item | Headless workers from a pool |
| **Can you steer it?** | Yes, any session, at any time | Yes, it's an ordinary agent in the workstream | Through its gates, not by talking to a worker mid-run |
| **How work arrives** | You tell the lead | `poll.py`, filtered by `triage.md`, sent to the lead as a `listener-item` | Connectors and scheduled triage produce signals |
| **Where its records live** | Each session on Droid's daemon | The workstream's shared folder, under `listeners/<slug>/` | Its own store, `/api/v1/software-factory/...` |
| **Limits and gates** | None built in | `implement.md` tells the lead how to handle an item | `requireChangeApproval`, `requireApproval`, `autoMerge`, `workerConcurrency`, `stewardConcurrency`, `taskLimit`, 3 activity retries |
| **Best for** | Work you want to follow and steer | The same, fed from outside | Unattended work |
| **Works in Daemon today?** | Yes, code built, live run pending | No: needs the shared folder and flags | No: needs a local store |

## How they relate, from the code

- **Listeners replace Software Factory's entry points while on.** The flag's own comment says so: "Replaces the Software Factory workstream entry points while on." (`droid/packages/common/src/feature-flags/constants.ts:923-931`).
- **`ProposeWorkstream` makes way for `CreateListener`.** "Listeners replace that flow with CreateListener wherever listeners run, which needs the shared folder." (`droid/src/utils/toolAvailability.ts:164-177`).
- **The workstream stops being told about Software Factory.** There's no announcement while listeners are on (`droid/src/services/mission-v2/messages.ts:210-224`).
- **The desktop app hides Software Factory.** Its nav entry goes (R:1063149 `pc = sp && !Mu`, R:1066872) and its routes redirect to Sessions (R:1072808, R:1072828).

R = `references/re/factory-re/extracted/pretty/renderer-index.js`.

## Common mix-ups

- **"Listeners and shared folders are Software Factory features."** They aren't. Both belong to workstreams and need no Software Factory store.
- **"A Software Factory workstream is a workstream."** It isn't. It's Software Factory's own record of tracked work, so it's always written in full.
- **"The lead and its agents behave like Software Factory's workers."** They don't. Agents stay open for you to message, while workers run headless and answer to gates.
- **"The prompts keep parallel agents from colliding."** They only assign areas ("each owning one area"). Agents on a machine share one checkout (I:1745), and nothing sets up separate worktrees. Mirroring Factory, Daemon has the same behaviour.

## What each one still needs in Daemon

- **Workstreams:** `workstream-parity.md`.
- **Listeners:**
  - a local Context API for the shared folder
  - the `listeners` and `missions_v2` flags on
  - delivery into a session (uncommitted, needs a live run, `droid/packages/daemon-core/src/automations/shared-session-delivery.ts`)
  - a source to poll, with connectors or your own script
  - the listener screens
- **Software Factory:** a local store and the other routes its client calls, then its pages (`droid-airgap-todo.md`, rank 50). If listeners are also on, Factory's own code hides these entry points.
