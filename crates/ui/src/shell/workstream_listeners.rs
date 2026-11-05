//! A workstream's listeners in the shell: their badges and marks
//! ([`crate::harness::listeners`]), and what the marks, the Listener card and
//! the data flow do (`hc(tab, id)`, `onOpenAutomation`, `onOpenAgentChat`,
//! `openFolder`; R:904309, R:904510, R:906833).
use std::collections::{BTreeMap, HashMap};
use std::rc::Rc;

use super::*;
use crate::automations::model::{self, Row};
use crate::automations::page::ListenerAction;
use crate::harness::listener_mark::{self, Action, MarkActions};
use crate::harness::listeners::{self, Automation, Badge, Mark};
use crate::harness::tabs::HarnessTab;
use zeron_proto::mission::MissionV2Agent;

/// Which tab a mark's filter acts on (`filterTarget`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum FilterTarget {
    Agents,
    PullRequests,
}

/// What the workstream's marks are read from.
#[derive(Default)]
pub(super) struct Listeners {
    pub(super) automations: HashMap<String, Vec<Automation>>,
    pub(super) badges: BTreeMap<String, Badge>,
}

impl Listeners {
    pub(super) fn mark_of(&self, agent: &MissionV2Agent) -> Option<Mark> {
        listeners::mark(
            &self.badges,
            &self.automations,
            &agent.session_id,
            agent.listener_id.as_deref(),
            agent.listener_item.as_ref(),
        )
    }
}

impl Shell {
    /// This device's automations, as the workstream pane lists them.
    fn local_automation_rows(&self, cx: &mut Context<Self>) -> Vec<Row> {
        let Some(device) = self.state.read(cx).local_device_id.clone() else {
            return Vec::new();
        };
        let store = crate::automations::store::AutomationsStore::global(&self.state, cx);
        let Some(Ok(listed)) = store.read(cx).listed().get(&device).cloned() else {
            return Vec::new();
        };
        let map = HashMap::from([(device, listed)]);
        model::rows(&map, map.keys().collect())
    }

    /// The workstream's listeners (`Nru`, `Fru`).
    pub(super) fn workstream_listeners(&self, cx: &mut Context<Self>) -> Listeners {
        let rows = self.local_automation_rows(cx);
        let Some(view) = self.mission_v2.as_ref() else {
            return Listeners::default();
        };
        let automations = listeners::automations_by_session(&rows);
        let agents = view.listing.as_ref().map(|l| l.agents.as_slice()).unwrap_or_default();
        let badges = listeners::badges(agents, view.files.read(cx).listener_configs(), &automations);
        Listeners { automations, badges }
    }

    /// What a mark does here.
    pub(super) fn listener_mark_actions(&self, mark: &Mark, target: Option<FilterTarget>, cx: &mut Context<Self>) -> MarkActions {
        let weak = cx.entity().downgrade();
        let open_automation = mark.automation.as_ref().map(|automation| {
            let (weak, id) = (weak.clone(), automation.id.clone());
            Rc::new(move |cx: &mut App| {
                weak.update(cx, |this, cx| this.open_workstream_automation(id.clone(), cx)).ok();
            }) as Action
        });
        let filter = target.map(|target| {
            let listener = mark.listener.clone();
            let label = match target {
                FilterTarget::Agents => listener_mark::FILTER_AGENTS,
                FilterTarget::PullRequests => listener_mark::FILTER_PULL_REQUESTS,
            };
            let action = Rc::new(move |cx: &mut App| {
                weak.update(cx, |this, cx| this.filter_workstream_tab(target, Some(listener.clone()), cx)).ok();
            }) as Action;
            (label, action)
        });
        MarkActions { open_automation, filter }
    }

    /// A workstream tab on show, in the right pane.
    pub(super) fn show_workstream_tab(&mut self, tab: HarnessTab, cx: &mut Context<Self>) {
        self.set_surfaces_open(true, cx);
        let key = self.panel_key(cx);
        push_unique_right_surface(self.right_tabs.entry(key).or_default(), RightSurface::Harness(tab));
        self.set_right_active(RightSurface::Harness(tab), cx);
        cx.notify();
    }

    /// Set a tab's automation filter and show the tab (`hc`, R:904309).
    pub(super) fn filter_workstream_tab(&mut self, target: FilterTarget, listener: Option<String>, cx: &mut Context<Self>) {
        let Some(view) = self.mission_v2.as_mut() else {
            return;
        };
        let tab = match target {
            FilterTarget::Agents => {
                view.listener_filter = listener;
                HarnessTab::Agents
            }
            FilterTarget::PullRequests => {
                view.prs.listener_filter = listener;
                HarnessTab::Prs
            }
        };
        self.show_workstream_tab(tab, cx);
    }

    /// An automation in the workstream's Automations tab (`onOpenAutomation`).
    fn open_workstream_automation(&mut self, id: String, cx: &mut Context<Self>) {
        let pane = self.ensure_workstream_automations(cx);
        pane.update(cx, |pane, cx| pane.open(id, cx));
        self.show_workstream_tab(HarnessTab::Automations, cx);
    }

    /// What the Listener card and the data flow asked for.
    pub(super) fn listener_action(&mut self, action: &ListenerAction, cx: &mut Context<Self>) {
        match action {
            ListenerAction::OpenAgent(session) => self.open_mission_v2_agent(session.clone(), cx),
            ListenerAction::OpenSkills(folder) => {
                let Some(view) = self.mission_v2.as_ref() else {
                    return;
                };
                let files = view.files.clone();
                files.update(cx, |files, cx| files.open_folder(folder, cx));
                self.show_workstream_tab(HarnessTab::Files, cx);
            }
            ListenerAction::ShowAgents(listener) => {
                self.filter_workstream_tab(FilterTarget::Agents, Some(listener.clone()), cx)
            }
            ListenerAction::ShowPullRequests(listener) => {
                self.filter_workstream_tab(FilterTarget::PullRequests, Some(listener.clone()), cx)
            }
        }
    }

    /// "Started by …" above an agent's composer (`CFl`, R:880121).
    pub(super) fn workstream_agent_origin(&mut self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let session = self.mission_v2_agent_on_show(cx)?;
        let chat_id = self.mission_v2_chat(cx)?;
        let listeners = self.workstream_listeners(cx);
        let view = self.mission_v2.as_ref().filter(|v| v.chat_id == chat_id)?;
        let agent = view.listing.as_ref()?.agents.iter().find(|a| a.session_id == session)?;
        let mark = listeners.mark_of(agent)?;
        let actions = self.listener_mark_actions(&mark, None, cx);
        Some(listener_mark::origin_line(mark, actions, theme))
    }

    /// The chip naming a tab's automation filter (`d1o`).
    pub(super) fn listener_filter_chip(
        &self,
        target: FilterTarget,
        name: String,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        div().mx(px(16.0)).mt(px(8.0)).flex().child(
            div()
                .id(match target {
                    FilterTarget::Agents => "workstream-listener-filter",
                    FilterTarget::PullRequests => "workstream-pr-listener-filter",
                })
                .h(px(24.0))
                .px(px(8.0))
                .flex()
                .items_center()
                .gap(px(6.0))
                .rounded(px(12.0))
                .bg(theme.glass_hover())
                .cursor_pointer()
                .text_size(crate::typography::ui_rems(12.0))
                .tooltip(crate::settings::widgets::text_tooltip(format!("Clear automation filter {name}")))
                .on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(view) = this.mission_v2.as_mut() {
                        match target {
                            FilterTarget::Agents => view.listener_filter = None,
                            FilterTarget::PullRequests => view.prs.listener_filter = None,
                        }
                    }
                    cx.notify();
                }))
                .child(icon(icons::RESTART).size(px(11.0)).text_color(theme.text_muted))
                .child(SharedString::from(name))
                .child(icon(icons::CLOSE).size(px(10.0)).text_color(theme.text_faint)),
        )
    }
}
