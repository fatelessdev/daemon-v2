//! Harness mode's banners above the composer, stacked in the Factory desktop
//! app's order (its `bannerContent`, `renderer-index.js` R:880070-880160):
//! the session's scheduled loops at the right, then a workstream lead's
//! attention card and its agents-working line.
use super::*;

impl Shell {
    pub(super) fn composer_banners(&mut self, composer_width: f32, cx: &mut Context<Self>) -> Option<AnyElement> {
        let theme = Theme::of(cx).clone();
        let mut banners: Vec<AnyElement> = self.droid_loops(&theme, cx).into_iter().collect();
        banners.extend(self.workstream_lead_banners(&theme, cx));
        banners.extend(self.workstream_agent_origin(&theme, cx));
        banners.extend(self.droid_handoff_note(&theme, cx));
        if banners.is_empty() {
            return None;
        }
        Some(
            div()
                .w(px(composer_width))
                .mx_auto()
                .px(px(Theme::SPACE_LG))
                .flex()
                .flex_col()
                .gap(px(8.0))
                .pb(px(8.0))
                .children(banners)
                .into_any_element(),
        )
    }
}
