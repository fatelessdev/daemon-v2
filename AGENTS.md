# Daemon

Daemon is a Zeron fork (`crates/`) with a rebuilt Factory Droid (`droid/`); Droid's features live in Zeron's zgx interface (`apps/zgx`).

`python3 -I scripts/check-agent-rules.py` checks the rules a machine can check; run it before you commit. Once per clone: `git config core.hooksPath scripts/git-hooks` (commit messages need a `Verified:` line, and a commit that changes `droid/src` or `droid/packages` needs a `references/factory-deviations.md` row or a `Deviation:` line).

## Project memory

`MEMORY.md` holds what earlier sessions learned: the user's decisions and preferences, environment facts, pointers. Read its index before working, and the entries that bear on the task. Save or update project memories there, never in your own memory folder.

## Tests

Keep few tests, each the highest-value check for what it guards; tests that restate the implementation cost tokens and catch nothing.

- E2E through public behaviour first, each run leaving an artifact (screenshot, output file, log): the live Droid journeys in `crates/harness/tests/droid.rs` (its header says how to run them), zgx's `apps/zgx/scripts/smoke.sh` (macOS only; only `--explore` works because its driver smoke.py is not in the tree). Property tests (proptest, fast-check) for logic. Below E2E, test the largest unit possible.
- Add a test only for behaviour a person would notice breaking, extending an existing test before adding one. A new test must fail without the change, then pass; a bug fix gets the one test that would have caught its whole class.
- Never weaken a test or rerun a flaky one until it passes: find the cause or delete it and say why. Banned: tests written after the code that restate it, tautologies, change-detectors, mocking the thing under test, coverage targets, mutation testing.
- If a check still fails after three attempts to fix it, stop and ask the user.
- Run `cd droid && bun run check` before you commit a change to `droid/src` or `droid/packages`.

## Theming

Read `docs/zgx/reference/zgx-theming.md` before researching how theming works. Any change to theming (tokens, palettes, themes, material, `crates/theme`, `apps/zgx/ui/ds/tokens.luau`) updates `docs/zgx/reference/zgx-theming.md` in the same commit.
