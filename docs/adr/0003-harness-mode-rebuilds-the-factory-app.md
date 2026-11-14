# Harness mode rebuilds the Factory app

**Superseded on 2026-11-14 by `0005-droid-lives-in-zerons-zgx-interface.md`** for layout and for where the code goes. It still describes the frozen GPUI harness mode.

Harness mode is the Factory desktop app rebuilt in Rust and GPUI, aiming for 1:1 parity with it. It is not a skin of Zeron mode over Droid's daemon. It keeps Zeron's design language (theme tokens, glass, type, spacing, motion) and reuses Zeron's primitives where they fit a Factory feature. Where they don't fit, it builds its own, and it lays screens out differently from Zeron mode wherever a Factory feature needs that. Factory's behaviour wins by default, and every departure goes in `references/factory-deviations.md`. Merge conflicts with upstream Zeron and Droid are kept down by where code goes (new modules, small hooks), never by cutting or bending a feature. There is no backward compatibility: Daemon has one user, so old paths are replaced, not kept as fallbacks.

## Considered options

- **Harness mode as Zeron mode plus Droid panels** (the 2026-11-01 harness-mode design): the smallest diff, but every Factory feature that didn't match a Zeron shape got cut or squeezed into one. The user called it sandbagging.
- **A fork of Factory's React app**: Factory's look for free, but it isn't Daemon, and it would drop Zeron's engine, sync and design.
