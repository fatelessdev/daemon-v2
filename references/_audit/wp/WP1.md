You are auditing work package WP1: transcript, streaming and markdown rendering.

First read `_audit/brief.md` and follow it exactly; it sets the steps, evidence rules and report format. Paths below are relative to your working directory.

Starting modules (follow the code beyond them wherever the behavior lives):

- waku: waku/src/app/streaming.rs, waku/src/app/transcript.rs, waku/src/app/transcript_view.rs, waku/src/app/transcript_search.rs, waku/src/app/render.rs, waku/src/app/activity_diff.rs, waku/src/md/ (all), waku/src/ui/scrollbar.rs
- diri: diri/diri/crates/diri-app/src/markdown.rs, diri/diri/crates/diri-app/src/history.rs, diri/diri/crates/diri-app/src/session_links.rs (diri is terminal-first: find how it shows agent output and history)
- zeron: zeron/crates/ui/src/transcript.rs, zeron/crates/ui/src/markdown/, zeron/crates/ui/src/rail.rs, zeron/crates/ui/src/history.rs, zeron/crates/ui/src/overscroll.rs, zeron/crates/ui/src/edge_fade.rs, zeron/crates/ui/src/syntax_cache.rs, zeron/crates/markdown, zeron/crates/text, zeron/crates/veil, zeron/crates/zatex, zeron/crates/syntax

Architecture matters most here. The user's example: waku drives transcript streaming with per-frame budgets. Explain exactly how, and exactly what zeron does instead: scheduling, reveal pacing, virtualization, measurement, anchoring, caches and their bounds, search, selection.
