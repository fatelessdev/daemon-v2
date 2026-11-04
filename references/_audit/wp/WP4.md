You are auditing work package WP4: Git, review, checkpoints and pull requests.

First read `_audit/brief.md` and follow it exactly; it sets the steps, evidence rules and report format. Paths below are relative to your working directory.

Starting modules (follow the code beyond them wherever the behavior lives):

- waku: waku/src/review_diff.rs, waku/src/app/commit_dialog.rs, waku/src/app/branches.rs, waku/src/app/activity_diff.rs, waku/src/app/runtime.rs (rewind/fork). Locate waku's per-turn Git checkpoints: the old audit cites src/checkpoint.rs.
- diri: diri/diri/crates/diri-app/src/git_review.rs, diri/diri/crates/diri-app/src/git_ui/, diri/diri/crates/diri-app/src/diff.rs, diri/diri/crates/diri-app/src/pr_card.rs, diri/diri/crates/diri-app/src/inspector.rs, diri/diri/crates/diri-engine/src/pr_monitor.rs, diri/diri/crates/diri-engine/src/git.rs
- zeron: zeron/crates/engine/src/source_control.rs, zeron/crates/engine/src/diff_sync.rs, zeron/crates/engine/src/diff_sync/, zeron/crates/engine/src/change_requests.rs, zeron/crates/engine/src/change_request_store.rs, zeron/crates/engine/src/source_control_review_threads.rs, zeron/crates/engine/src/repos.rs, zeron/crates/ui/src/changes.rs, zeron/crates/ui/src/pull_request*.rs, zeron/crates/ui/src/change_requests.rs, zeron/crates/ui/src/comments.rs

Cover checkpoints and rewinding code together with the conversation, forking, hunk-level stage/unstage/discard, the commit flow, branch and worktree handling, PR status and review threads, diff rendering and virtualization.
