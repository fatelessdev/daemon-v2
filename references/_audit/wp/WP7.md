You are auditing work package WP7: composer, text input, editor and code intelligence.

First read `_audit/brief.md` and follow it exactly; it sets the steps, evidence rules and report format. Paths below are relative to your working directory.

Starting modules (follow the code beyond them wherever the behavior lives):

- waku: waku/src/input.rs, waku/src/app/composer.rs, waku/src/app/autocomplete.rs, waku/src/app/drafts.rs, waku/src/app/image_preview.rs
- diri: diri/diri/crates/diri-app/src/code_editor/, diri/diri/crates/diri-app/src/code_viewer.rs, diri/diri/crates/diri-app/src/code_intelligence.rs, diri/diri/crates/diri-app/src/external_drop.rs, diri/diri/crates/diri-app/src/open_handler.rs; also find diri's prompt or composer input, if it has one
- zeron: zeron/crates/ui/src/composer.rs, zeron/crates/ui/src/composer/, zeron/crates/ui/src/composer_markdown.rs, zeron/crates/ui/src/composer_dock.rs, zeron/crates/ui/src/attachments.rs, zeron/crates/ui/src/pickers.rs, zeron/crates/ui/src/pickers/, zeron/crates/ui/src/files/editor.rs, zeron/crates/ui/src/files/editor_adapter.rs, zeron/crates/ui/src/files/preview.rs, zeron/crates/ui/src/image_viewer.rs, zeron/crates/text

Cover the text buffer (rope, IME, undo), mentions and autocomplete, drafts, attachments and images, find and replace, editor features, go-to-definition and source navigation.
