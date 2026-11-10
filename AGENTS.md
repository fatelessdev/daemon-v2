# Daemon

Daemon is a Zeron fork (`crates/`) with a rebuilt Factory Droid (`droid/`); harness mode brings Droid's features into Daemon's UI. Terms (mission, workstream, Software Factory, automation, Droid's daemon) are fixed in `GLOSSARY.md`.

## Project memory

`MEMORY.md` (repo root) holds what earlier sessions learned here: the user's decisions and preferences, environment facts, pointers. Read its index before working, and the entries that bear on the task. It is the only place project memory is kept: save or update a memory there, never in your own memory folder.

## Factory is the spec

Whenever Daemon shows or drives a Droid feature (missions, workstreams, Software Factory, automations, rosters, prompts, statuses, actions), Factory's code is the spec for its behaviour: which states exist, how they group, what an action does and guards against, what it asks to confirm, what text it shows. Daemon supplies the look; Factory supplies the behaviour.

Two Factory sources, in this order:

1. **The Factory desktop app**, reverse-engineered in `references/re/factory-re.zip`. Unzip it in place first (`references/re/factory-re/`, ignored by git). Start with `notes/01-SYNTHESIS.md`, then `references/re/factory-map.md`: which renderer lines decide what, and what has been decoded already. Add to it whatever you decode, so nobody decodes it twice. The prettified bundles, English strings and stylesheet are in `extracted/`. Daemon is a desktop app, so where the desktop app and the Droid CLI disagree, the desktop app wins. Its UI, mapped with screenshots: `references/ui-map/`.
2. **Droid itself** in `droid/`: `src` (the CLI and its terminal UI) and `packages/daemon-core` (the daemon the desktop app talks to). The study notes on Droid's behaviour are in `references/re/droid-re.zip` (`notes/`), unzipped the same way.

For each behaviour you write:

1. Find Factory's implementation first: grep the desktop app's renderer and strings, then `droid/src` and `droid/packages` (components, `services/`, hooks, `i18n/locales/en`), and read the code that decides it.
2. Mirror it exactly: same states and groupings, same guards, same confirmations, same wording.
3. When Factory has no answer, or you want something Factory doesn't do (an extra state, a missing action, a different rule), stop and ask the user, showing the Factory code you read. Build it only on their yes.
4. Name the Factory source in the code comment or commit message (for example "grouped as the desktop roster's `rLo` groups agents").

Done when every behaviour choice traces to a line of Factory code or to the user's explicit decision.

Factory is usually right, not always. When you think Daemon should differ, think it through first: read the Factory code that decides it, and work out what its behaviour protects against. If you still want to differ, stop and ask the user before building it, setting Factory's behaviour beside yours.

Every place Daemon differs from Factory gets a row in `references/factory-deviations.md`: what Daemon does, what Factory does (with its source), why, who decided, and its state. Add the row in the same change that introduces the difference.

## Native, not a wrapper

Harness mode is the Factory desktop app rebuilt in Rust and GPUI (`docs/adr/0003-harness-mode-rebuilds-the-factory-app.md`). The goal is 1:1 parity: whatever Factory's app has, harness mode has. Zeron mode is not the priority.

Workstreams, missions, Software Factory and automations must feel like first-class parts of Daemon, the way Codex or Claude Code feel in their own apps, not like a pretty shell around Droid's daemon with features missing.

- Harness mode may look and lay out differently from Zeron mode wherever a Factory feature needs it. Don't bend a feature to fit how Zeron mode looks.
- Keep it modular, custom primitives included: deep modules with small interfaces, each in its own file under the harness-mode tree, reusable rather than one-off.
- No backward compatibility, migrations or fallbacks: Daemon has one user and no data worth keeping. Replace old code paths; don't keep them beside the new ones.

- Daemon talks to Droid the way the Factory desktop app does: as a client of `droid daemon`, not through file reads or patches to Droid that work around the client surface.
- Never shrink a feature to keep the diff against Zeron small. Fewer merge conflicts is not a reason to cut behaviour, skip a screen, or bend a Factory feature into a Zeron shape that doesn't fit it.
- Among ways that deliver the same feature, pick the one that edits the least upstream code, in Zeron (`crates/`) and in Factory's Droid (`droid/`) alike: new files and modules over rewrites, small hooks into upstream code over changing it in place.
- The Factory desktop app is the reference for how a Droid-native desktop app works. Use Zeron's primitive or Zeron's way only where it fits the Factory feature as well or better. Where it doesn't fit, build a custom piece instead of patching around the misfit.
- A slash command exists only for an action with no click path, and never as an alias. When Factory offers a command for something Daemon already does by hand (pin, rename, model, rewind, …) or under a second name (`/compact`, `/favorite`, `/clear`), leave it out and note it in deviation 33.
- Everything you draw keeps Zeron's design language: its theme tokens, glass, typography, spacing, motion and component patterns. A custom component should look like Zeron built it.

## Overlaps: best of both

The common case: to bring a Factory feature to life, Daemon built its own piece (a UI component, a primitive, a store, a driver path), and later upstream Zeron ships its own version of that same piece, in the GPUI app or in zgx, Zeron's next interface (`apps/zgx`). Harness mode being separate from Zeron mode changes nothing: it is built from Zeron's code and design language, so the rule holds there too. Check every upstream merge for this, and whenever you notice it, merge the two before keeping either:

1. Read both side by side: behaviour, states, edge cases, wording, look, and code shape (which module is deeper, which edits less upstream code, which Zeron will keep improving).
2. Think through what each does better and why, and what the Factory feature needs from the piece.
3. Build one version that keeps the better part of each, and retire the other code path in harness mode.

Done when one version remains and each of its parts is the better of the two, with the reason. When the better choice isn't clear, or the merge would change what the Factory feature does, stop and ask the user, setting both versions side by side. Where the merged version departs from Factory, add the row to `references/factory-deviations.md`.
