You are auditing work package WP9: theme, motion, UI components and accessibility.

First read `_audit/brief.md` and follow it exactly; it sets the steps, evidence rules and report format. Paths below are relative to your working directory.

Starting modules (follow the code beyond them wherever the behavior lives):

- waku: waku/src/ui/ (all), waku/src/theme.rs, waku/src/app/components.rs, waku/src/app/window_chrome.rs, waku/AGENTS.md (performance and accessibility rules)
- diri: diri/diri/crates/diri-ui, diri/diri/crates/diri-app/src/toast.rs, diri/diri/crates/diri-app/src/floating.rs, diri/diri/crates/diri-app/src/held_hints.rs, diri/AGENTS.md, diri/diri/docs
- zeron: zeron/crates/ui/src/theme.rs, zeron/crates/ui/src/motion.rs, zeron/crates/ui/src/motion/, zeron/crates/ui/src/popover.rs, zeron/crates/ui/src/visuals.rs, zeron/crates/ui/src/typography.rs, zeron/crates/ui/src/frost.rs, zeron/crates/ui/src/glass.rs, zeron/crates/ui/src/loaders.rs, zeron/crates/ui/src/icons.rs, zeron/crates/ui/src/badges.rs, zeron/crates/ui/src/surface_chrome.rs, zeron/crates/ui/src/roll_text.rs, zeron/crates/theme

Cover theming and tokens, motion and reduce-motion, focus rings and keyboard operability, screen-reader roles, status encoded beyond color, menus and scrollbars, i18n.
