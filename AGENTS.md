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

Daemon is moving from GPUI to zgx, Zeron's Luau interface (`apps/zgx`). On zgx, Droid is an ordinary harness in Zeron's own window and its features are added there as Daemon plugins and small hooks; there is no separate mode (`docs/adr/0005-droid-lives-in-zerons-zgx-interface.md`, which supersedes ADR 0003). Read `docs/zgx-migration.md` before any interface work: it holds the plan, the findings and where each piece goes. The goal is still 1:1 parity in behaviour: whatever Factory's app can do, Daemon can do.

The GPUI harness mode (`crates/ui/src/harness/` and its hooks) is frozen: keep it compiling as the behaviour reference, add nothing to it, fix only a bug the user reports. The rules below that speak of "harness mode" apply to Droid's features wherever they are drawn.

Layout: where Zeron v3 already does what Factory's app does, use Zeron's. Where it doesn't, build the feature from Zeron's primitives, show the user a mockup, and let them decide. Never cut, shrink or bend a feature to make it fit.

Workstreams, missions, Software Factory and automations must feel like first-class parts of Daemon, the way Codex or Claude Code feel in their own apps, not like a pretty shell around Droid's daemon with features missing.

- Where a piece goes on zgx: something added beside Zeron's interface (a page, a panel tab, a sidebar section, a card, a banner) is a Daemon built-in plugin. Something that changes how one of Zeron's own pieces behaves or draws is a small hook in Zeron's file, filled from a plugin; a template file (Daemon's own copy of a whole Zeron file) only when most of the file would differ. A plugin and a template are different things: say which you mean.
- Keep it modular, custom primitives included: deep modules with small interfaces, each in its own file under the harness-mode tree, reusable rather than one-off.
- No backward compatibility, migrations or fallbacks: Daemon has one user and no data worth keeping. Replace old code paths; don't keep them beside the new ones.

- Daemon talks to Droid the way the Factory desktop app does: as a client of `droid daemon`, not through file reads or patches to Droid that work around the client surface.
- Never shrink a feature to keep the diff against Zeron small. Fewer merge conflicts is not a reason to cut behaviour, skip a screen, or bend a Factory feature into a Zeron shape that doesn't fit it.
- Among ways that deliver the same feature, pick the one that edits the least upstream code, in Zeron (`crates/`) and in Factory's Droid (`droid/`) alike: new files and modules over rewrites, small hooks into upstream code over changing it in place.
- The Factory desktop app is the reference for what a Droid-native desktop app does. Use Zeron's primitive or Zeron's way wherever it carries the Factory feature whole. Where it doesn't, build a custom piece from Zeron's primitives instead of patching around the misfit or dropping part of the feature.
- A slash command exists only for an action with no click path, and never as an alias. When Factory offers a command for something Daemon already does by hand (pin, rename, model, rewind, …) or under a second name (`/compact`, `/favorite`, `/clear`), leave it out and note it in deviation 33.
- Everything you draw keeps Zeron's design language: its theme tokens, glass, typography, spacing, motion and component patterns. A custom component should look like Zeron built it.

## Overlaps: best of both

The common case: to bring a Factory feature to life, Daemon built its own piece (a UI component, a primitive, a store, a driver path), and later upstream Zeron ships its own version of that same piece, in the GPUI app or in zgx, Zeron's next interface (`apps/zgx`). Harness mode being separate from Zeron mode changes nothing: it is built from Zeron's code and design language, so the rule holds there too. Check every upstream merge for this, and whenever you notice it, merge the two before keeping either:

1. Read both side by side: behaviour, states, edge cases, wording, look, and code shape (which module is deeper, which edits less upstream code, which Zeron will keep improving).
2. Think through what each does better and why, and what the Factory feature needs from the piece.
3. Build one version that keeps the better part of each, and retire the other code path in harness mode.

Done when one version remains and each of its parts is the better of the two, with the reason. When the better choice isn't clear, or the merge would change what the Factory feature does, stop and ask the user, setting both versions side by side. Where the merged version departs from Factory, add the row to `references/factory-deviations.md`.

## Testing rules

### Why
Tests cost tokens to write, run and keep up, and agent-written unit tests
mostly restate the implementation: they pass by construction, catch few
real bugs and break whenever code is restructured. So keep few tests, each
the highest-value check for what it guards. A test that can't catch a real
bug is a cost with no return.

### Which tests
- **E2E tests** are the main way to verify features. Test through public
  behaviour (UI, CLI, HTTP API), not internals.
  - Every E2E run must produce a verifiable, repeatable artifact:
    screenshot, output file, recorded response or log.
  - Command: `bun .claude/skills/verify-droid-harness/drive.ts [journey…]`
    (a real `droid daemon` driven as Daemon drives it; evidence in
    `.claude/skills/verify-droid-harness/evidence/<stamp>-<journey>/`). zgx's
    interface: `apps/zgx/scripts/smoke.sh` (macOS) and the
    `verify-droid-harness` skill's `wider/zgx-workstreams.ts`.
- **Property-based tests** (proptest for Rust, fast-check for droid/'s
  TypeScript) for logic. Assert rules that hold for ALL inputs, for example
  decode(encode(x)) == x, running an operation twice == running it once, or
  never throws on valid input.
- Golden master / snapshot tests of real output are fine for refactors.
- When something must be tested below E2E level, test the largest unit
  possible, never the smallest.
- **One good test, not several.** Add a test only for behaviour a person
  would notice breaking, or a rule that is easy to get wrong. Before adding
  one, look for an existing test of that behaviour and extend it instead.
  Nothing the compiler or type checker already guards gets a test.

### Every new or changed test
- It fails on the code without the change (or with the fix set aside),
  then passes. A test that never failed proves nothing: delete it.
- Never edit a test or weaken an assertion just to make it pass. Change an
  existing test that judges your own change only to fix a real mistake in
  it, and say so in the commit message.

### Bug fixes
- Add the one test (property or E2E) that would have caught the whole
  class of bug, not a single hard-coded example. It must fail on the
  unfixed code and pass on the fix.

### Flaky tests
- Never rerun until it passes, add a sleep, or skip it. Find the cause; if
  you can't, delete the test and say why in the commit message.

### Stop instead of looping
- If a check still fails after three attempts to fix it, stop and ask the
  user rather than keep spending tokens.

### Say how it was verified
- Each commit message says how the change was verified: the tests run, an
  in-app check, or "not verified".

### Banned
- Example-based unit tests written after the code that restate the
  implementation.
- Tautological tests: tests that pass by definition (e.g. asserting a
  constant contains its own substrings, or a mock returns what it was
  told to return).
- Change-detector tests: tests that break when code is restructured but
  can't catch a behaviour bug (asserting call order, private methods,
  internal structure).
- Coverage targets of any kind.
- TDD as a ritual.
- Editing a test or weakening an assertion just to make it pass.
- Mocking the thing under test.
- Mutation testing (the user dropped it on 2026-11-17: days per full run,
  minutes per mutant, and it says nothing about whether a feature works).

### Allowed
- Executable specs (e.g. Quint) for state machines and user flows, and
  code contracts (e.g. LemmaScript for TypeScript).
