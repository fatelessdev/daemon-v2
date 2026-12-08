# Droid lives in Zeron's zgx interface, not in a separate mode

Supersedes `0003-harness-mode-rebuilds-the-factory-app.md` for layout and for where the code goes. Factory stays the spec for behaviour; each departure is a row in `references/factory-deviations.md`.

On zgx, Zeron's Luau interface (`apps/zgx`), Droid is an ordinary harness in Zeron's own window, and Droid's features (workstreams, missions, Software Factory, automations) are added to that window. There is no harness mode and no mode switch. For layout, Zeron's way comes first: where Zeron v3 already does what Factory's app does, Daemon uses Zeron's. Where it doesn't, the feature is built from Zeron's primitives, shown to the user as a mockup first, and the user decides.

ADR 0003 made Factory's app the layout reference because the GPUI Zeron lacked the primitives Factory's features needed: fitting them into Zeron's screens meant cutting or squeezing them, and hooks all over files upstream kept changing. zgx removes both causes. It has plugin pages with their own side panel, panel tabs, declared hooks in the shell (`shell.sidebar`, `shell.page`, `settings.nav`, …), slots, menus, split view and lanes, and a plugin's code lives in its own folder, outside Zeron's files (the user, 2026-11-14: "due to lacking zeron primitives reverse that").

Where each piece goes:

- **It adds something beside Zeron's interface** (a page, a panel tab, a sidebar section, a card after a message, a banner over the composer): a Daemon built-in plugin in `apps/zgx/plugins-builtin/`, with the plugin system extended where it falls short (a `droid` permission and a host proxy for Droid's state, as upstream lends GitHub to plugins).
- **It changes how one of Zeron's own pieces behaves or draws**: a small hook in Zeron's file (a named slot, one more field through the host) filled from a Daemon plugin. A template file, Daemon's own copy of a whole Zeron file, only when most of the file would differ anyway.

What does not change from ADR 0003: no feature is cut, shrunk or bent to keep the diff small or to fit a Zeron shape. When Zeron has no shape for a Factory feature, Daemon builds one as a plugin or a hook; it does not drop the feature. Everything drawn keeps Zeron's design language. Every departure from Factory's behaviour still gets a row in `references/factory-deviations.md`. No backward compatibility.

The GPUI harness mode (`crates/ui/src/harness/` and the rest) is frozen: it stays compiling as the behaviour reference and the daily app, gets no new features, and is deleted when zgx reaches parity. The plan and its findings are in `docs/zgx/HANDOFF.md`.

## Considered options

- **Keep ADR 0003 on zgx: an official "Daemon" template with Factory's layout.** Full control of the window, but Daemon would carry its own copies of Zeron's hottest files (shell, sidebar, chat), going stale on every upstream merge, to solve a problem zgx's plugins already solve.
- **Patch Droid's screens into Zeron's Luau files in place.** One interface, but a merge conflict in every file touched, as `shell.rs` was on GPUI.
- **Sandboxed plugins only, with no extension.** Not possible: a plugin as shipped cannot read mission or workstream state, or a message beyond its role and text.

## Consequences

- Droid chats share the sidebar with every other harness's chats; the old rule that each mode hides the other's sessions is gone.
- Daemon edits a handful of upstream lines for the `droid` permission (`apps/zgx/src/plugins/grants.rs`, `crates/engine/src/plugins/manifest.rs` and `capability.rs`, the consent words) and adds hooks one at a time; each is listed in `docs/zgx/HANDOFF.md`.
- The 2026-11-01 design's failure (features "sandbagged" into Zeron shapes) is guarded by the mockup step and by the rule above that nothing is cut.
