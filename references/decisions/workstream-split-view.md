# Decision: show a workstream's lead and agents side by side?

Status: **open**, waiting on the user. Raised 2026-11-04 by the best-of-both check (`AGENTS.md`, "Overlaps: best of both") on upstream Zeron's split chats.

## What prompted it

Upstream Zeron commit `280a0612` (#1199) made "Zeron v3" the default in **zgx**, Zeron's next interface (`apps/zgx`: its own UI framework and renderer, screens written in Luau). Zeron v3 brings split chats: up to 6 chats side by side or stacked. You drag a chat onto a pane's edge to split it there, and ⌘W closes the focused pane.

Daemon runs the **GPUI app** (`apps/zeron` + `crates/ui`), which this commit didn't change. So split chats don't exist in Daemon's app.

## The overlap

The harness-mode piece split chats overlaps is how you watch a workstream (Missions 2.0: a lead and its agents):

- **Today:** Daemon folds agent lines into the lead chat (rank 28, `harness/lead_cards.rs`, `harness/agent_group.rs`) and has the Workstream roster tab.
- **Planned, as Factory does it:** rank 37 opens each agent as its own view, one at a time, with "Back to workstream", "Message this agent…", Stop, Rename and Archive (`references/factory-parity-ranking.md`).
- **Factory:** has no side-by-side session view at all. Its only "Split" is the diff viewer's view mode (`viewModes: { unified, split }`, `i18n-en.js`). It does have a chat panel you can open and close beside a page ("Open chat panel" / "Close chat panel").

## Options

1. **Factory's way only.** Build rank 37 as Factory does: one agent view at a time. No deviation.
2. **Factory's way plus a split.** Build rank 37, and also let you put the lead and one or more agents side by side, as Zeron v3's split chats do. A deviation from Factory (needs a row in `references/factory-deviations.md`).
3. **Wait for Zeron.** Build rank 37 Factory's way now, and revisit the split when the GPUI app gets split chats or Daemon moves to zgx, then merge the two by the best-of-both rule.

## What each costs

- A split is a new build in GPUI: zgx's split is Luau code on a different framework, so nothing carries over except the design (edge drop targets, pane limit, ⌘W behaviour).
- Zeron may bring split chats to the GPUI app later. Building our own now could mean merging two versions then, which the rule handles but costs a second pass.
- If Zeron moves its main app to zgx, every harness-mode screen needs rebuilding there anyway, and the split would come with Zeron's.

## Recommendation

Option 3: build rank 37 Factory's way, watch upstream merges for split chats reaching the GPUI app, and decide the split then. Side by side would help watching a busy workstream, which is the case for option 2 if that matters to you sooner.

## Decision

_(yours)_
