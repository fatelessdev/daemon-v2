//! Settings → Workstream Defaults: the orchestrator compaction budget, as the
//! Factory desktop app's page has it (`missionDefaultsV2Section`, R:1031635):
//! the same options, a draft with Discard and Save, and Factory's words. Its
//! machines, environments and remote delegation need Factory's cloud, so
//! they're not here (deviation 91). Droid keeps the budget in its settings,
//! since its airgap has no backend to ask (`mission-v2/compaction.ts`).
use gpui::{
    AnyElement, Context, Entity, InteractiveElement, IntoElement, ParentElement, Render,
    SharedString, StatefulInteractiveElement, Styled, Task, Window, div, prelude::FluentBuilder, px,
};
use serde_json::{Value, json};
use zeron_rpc::methods;

use crate::{popover, popover::Loadable, settings::widgets, state::AppState, theme::Theme};

/// Factory's choices (`_Re`, R:655235).
const BUDGETS: [u64; 11] = [
    100_000, 200_000, 250_000, 300_000, 400_000, 500_000, 600_000, 700_000, 800_000, 900_000, 1_000_000,
];
/// Without a saved budget (`LPl`, R:502224).
const DEFAULT_BUDGET: u64 = 500_000;

/// `Out`, R:1031100.
fn budget_label(budget: u64) -> String {
    if budget >= 1_000_000 {
        format!("{}M", budget as f64 / 1_000_000.0)
    } else {
        format!("{}K", budget as f64 / 1_000.0)
    }
}

/// The choices, with a saved budget that isn't one of them first (`Sx`).
fn budget_options(current: u64) -> Vec<u64> {
    let mut options = BUDGETS.to_vec();
    if !options.contains(&current) {
        options.insert(0, current);
    }
    options
}

fn saved_budget(defaults: &Value) -> u64 {
    defaults["orchestratorCompactionTokenLimit"].as_u64().unwrap_or(DEFAULT_BUDGET)
}

pub struct WorkstreamDefaultsPage {
    state: Entity<AppState>,
    defaults: Loadable<Value>,
    /// A budget chosen and not yet saved.
    draft: Option<u64>,
    select: widgets::SelectState,
    scroll: widgets::PageScroll,
    saving: bool,
    error: Option<String>,
    task: Option<Task<()>>,
}

impl WorkstreamDefaultsPage {
    pub fn new(state: Entity<AppState>, cx: &mut Context<Self>) -> Self {
        let mut page = Self {
            state,
            defaults: Loadable::Loading,
            draft: None,
            select: widgets::SelectState::default(),
            scroll: widgets::PageScroll::default(),
            saving: false,
            error: None,
            task: None,
        };
        page.read(None, cx);
        page
    }

    fn read(&mut self, save: Option<u64>, cx: &mut Context<Self>) {
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        self.saving = save.is_some();
        self.task = Some(cx.spawn(async move |this, cx| {
            let saved = match save {
                Some(budget) => engine
                    .client()
                    .call(methods::UPDATE_DROID_DEFAULTS, json!({ "patch": { "orchestratorCompactionTokenLimit": budget } }))
                    .await
                    .map(drop)
                    .map_err(|e| e.to_string()),
                None => Ok(()),
            };
            let read = engine.client().call(methods::DROID_DEFAULTS, json!({})).await.map_err(|e| e.to_string());
            this.update(cx, |page, cx| {
                page.saving = false;
                match saved {
                    Ok(()) => page.draft = None,
                    Err(error) => page.error = Some(error),
                }
                match read {
                    Ok(defaults) => page.defaults = Loadable::Ready(defaults),
                    Err(error) if matches!(page.defaults, Loadable::Ready(_)) => page.error = Some(error),
                    Err(error) => page.defaults = Loadable::Error(error),
                }
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    fn render_budget(&mut self, defaults: &Value, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let saved = saved_budget(defaults);
        let shown = self.draft.unwrap_or(saved);
        let options = budget_options(shown);
        let selected = options.iter().position(|b| *b == shown).unwrap_or(0);
        let reach: fn(&mut Self) -> &mut widgets::SelectState = |page| &mut page.select;
        let labels: Vec<_> = options.iter().map(|b| widgets::SelectOption::new(budget_label(*b))).collect();
        let select = widgets::select("workstream-compaction-budget", "Orchestrator compaction budget", theme, reach)
            .options(labels, selected)
            .width(120.0)
            .on_select(move |page: &mut Self, ix, _, cx| {
                if let Some(budget) = options.get(ix) {
                    // Back to what's saved, nothing is left to save (`wqu`).
                    page.draft = (*budget != saved).then_some(*budget);
                    cx.notify();
                }
            })
            .render(&self.select, cx);
        let card = widgets::section_card(theme).child(
            widgets::card_row(theme, true)
                .flex()
                .flex_row()
                .items_center()
                .gap(px(16.0))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .child(widgets::row_title(theme, "Orchestrator compaction budget"))
                        .child(
                            div()
                                .text_size(crate::typography::ui_rems(12.0))
                                .text_color(theme.text_muted)
                                .child("Applies to every workstream orchestrator, including running ones, whatever model it uses. Capped at the model’s context window."),
                        ),
                )
                .child(select),
        );
        let saving = self.saving;
        div()
            .mt(px(16.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(card)
            .when(self.draft.is_some(), |el| {
                el.child(
                    div()
                        .flex()
                        .justify_end()
                        .gap(px(8.0))
                        .child(
                            popover::btn_ghost(theme, "Discard", "workstream-defaults-discard")
                                .id("workstream-defaults-discard")
                                .on_click(cx.listener(|page, _, _, cx| {
                                    if !page.saving {
                                        page.draft = None;
                                        cx.notify();
                                    }
                                })),
                        )
                        .child(
                            popover::btn_primary(theme, if saving { "Saving…" } else { "Save" })
                                .id("workstream-defaults-save")
                                .on_click(cx.listener(|page, _, _, cx| {
                                    if !page.saving {
                                        let draft = page.draft;
                                        page.read(draft, cx);
                                    }
                                })),
                        ),
                )
            })
            .into_any_element()
    }
}

impl Render for WorkstreamDefaultsPage {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        crate::toast::take_error(&mut self.error, cx);
        let theme = Theme::of(cx).for_settings_surface();
        let body: AnyElement = match &self.defaults {
            Loadable::Idle | Loadable::Loading => div()
                .mt(px(24.0))
                .text_color(theme.text_muted)
                .child(SharedString::from("Loading workstream defaults…"))
                .into_any_element(),
            Loadable::Error(error) => widgets::error_strip(&theme, error.clone()).into_any_element(),
            Loadable::Ready(defaults) => self.render_budget(&defaults.clone(), &theme, cx),
        };
        div().id("workstream-defaults-host").relative().size_full().child(
            div()
                .id("workstream-defaults")
                .size_full()
                .overflow_y_scroll()
                .track_scroll(&self.scroll.scroll)
                .child(widgets::page_column().child(widgets::page_header(&theme, "Workstream Defaults", None)).child(body)),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn budgets_read_as_factorys() {
        assert_eq!(budget_label(250_000), "250K");
        assert_eq!(budget_label(1_000_000), "1M");
        assert_eq!(budget_label(1_500_000), "1.5M");
    }

    #[test]
    fn a_saved_budget_off_the_list_stays_a_choice() {
        assert_eq!(budget_options(500_000).len(), 11);
        assert_eq!(budget_options(1_500_000)[0], 1_500_000);
    }

    #[test]
    fn no_saved_budget_is_factorys_default() {
        assert_eq!(saved_budget(&json!({})), 500_000);
        assert_eq!(saved_budget(&json!({"orchestratorCompactionTokenLimit": 200000})), 200_000);
    }
}
