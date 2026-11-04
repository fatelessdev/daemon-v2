You are auditing work package WP2: state, persistence and performance architecture.

First read `_audit/brief.md` and follow it exactly; it sets the steps, evidence rules and report format. Paths below are relative to your working directory.

Starting modules (follow the code beyond them wherever the behavior lives):

- waku: waku/src/query.rs, waku/src/app/drafts.rs, waku/src/app/sessions.rs, waku/src/daemon.rs, waku/src/platform.rs, waku/crates/waku-core, waku/crates/waku-daemon, waku/crates/waku-protocol, waku/db, waku/AGENTS.md (performance rules). Locate waku's persistence and blob store: the old audit cites src/persistence.rs and src/blob_store.rs, which may have moved.
- diri: diri/diri/crates/diri-app/src/store/, diri/diri/crates/diri-app/src/perf_overlay.rs, diri/diri/PERF.md, diri/diri/PERF-AUDIT.md, diri/diri/crates/diri-engine/src/governor.rs, diri/diri/crates/diri-engine/src/registry.rs, diri/diri/crates/diri-engine/src/migrate.rs, diri/diri/crates/diri-engine/src/log.rs, diri/diri/crates/diri-engine/src/events.rs, diri/diri/crates/diri-proto
- zeron: zeron/crates/engine/src/doc_host.rs, zeron/crates/engine/src/chat_persistence.rs, zeron/crates/engine/src/transcript_history.rs, zeron/crates/engine/src/run_journal.rs, zeron/crates/engine/src/home_index.rs, zeron/crates/engine/src/uploads.rs, zeron/crates/doc, zeron/crates/sync, zeron/crates/ui/src/state.rs

Cover generation-safe background queries, caches and their bounds, lazy loading, crash recovery, migrations, memory discipline, frame-path rules, and performance tooling (overlays, benches, budgets).
