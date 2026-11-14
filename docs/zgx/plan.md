Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`. Section numbers (4.4, 5.6, 6a, R8, Q11) are kept from when this was one file, and `HANDOFF.md` says which file holds each.

## 6. Draft plan (phases)

Order chosen so each phase ends in something that runs.

- **Phase 0: merge upstream.** Merge `upstream/main` (v0.3.4) into a new branch. Resolve the shared-crate conflicts (3.3). GPUI harness mode keeps compiling for now. Run `verify-droid-harness`.
- **Phase 1: zgx runs Daemon's engine on Windows.** Build `apps/zgx` here, pointed at Daemon's engine and data instead of staging (`ZERON_ZGX_ENV`, `beta` feature, `src/engine/manager.rs`). A Droid chat opens and streams in zgx's stock chat screen.
- **Phase 2: the host module.** Expose Droid session state, missions, workstreams and automations to scripts.
- **Phase 3: Droid chat parity.** Transcript parts, composer additions, pickers, queue, rewind, spec review, children.
- **Phase 4: pages.** Workstreams, Mission Control, Software Factory, Automations, shared files, Ledger, listeners, worktrees, custom models, defaults.
- **Phase 5: retire.** Remove Daemon's GPUI harness-mode code and hooks; update AGENTS.md, ADR 0003, GLOSSARY, `factory-deviations.md`, packaging.

Each phase gets its feature checklist from section 3.2's file list, one row per file, when its turn comes.

