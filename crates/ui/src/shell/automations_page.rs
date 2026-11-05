//! Harness mode's Automations page in the shell: its route and what its rows
//! ask for. Its sidebar entry sits under Missions (`render_harness_nav`).
use super::*;
use crate::automations::{AutomationsPage, AutomationsPageEvent, AutomationsPane};

impl Shell {
    /// The sidebar's Automations entry: from elsewhere, show the page; on it
    /// already, read the automations again.
    pub(super) fn open_automations(&mut self, cx: &mut Context<Self>) {
        if matches!(self.route, Route::Automations) {
            if let Some((page, _)) = &self.automations_page {
                page.update(cx, |page, cx| page.refresh(cx));
            }
            return;
        }
        self.enter_automations_route(cx);
        if self.nav.current() != &NavEntry::Automations {
            self.nav.push(NavEntry::Automations);
        }
    }

    /// Show the page without recording a navigation.
    pub(super) fn enter_automations_route(&mut self, cx: &mut Context<Self>) {
        if matches!(self.route, Route::Automations) {
            return;
        }
        self.command_palette = None;
        self.set_voice_stage_open(false, cx);
        self.set_route(Route::Automations, cx);
        self.close_user_menu(cx);
        self.close_chat_menu(cx);
        self.close_spaces_menu(cx);
        // A page made earlier shows what changed since.
        if let Some((page, _)) = &self.automations_page {
            page.update(cx, |page, cx| page.refresh(cx));
        }
        cx.notify();
    }

    pub(super) fn render_automations_page(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if self.automations_page.is_none() {
            let data_dir = self.data_dir.clone();
            let browser = self.browser_context.clone();
            let page = cx.new(|cx| AutomationsPage::new(self.state.clone(), data_dir, browser, cx));
            let subscription =
                cx.subscribe_in(&page, window, |this, _, event, window, cx| match event {
                    AutomationsPageEvent::OpenChat(chat) => this.open_chat(chat.clone(), cx),
                    AutomationsPageEvent::OpenSession { session_id, title } => {
                        this.open_droid_search_hit(
                            zeron_proto::droid_session::SessionSearchHit {
                                session_id: session_id.clone(),
                                title: title.clone(),
                                updated_at: None,
                                snippet: None,
                            },
                            cx,
                        );
                    }
                    // Create with Droid (`Q7o`): a new Droid session, its
                    // composer filled and not sent.
                    AutomationsPageEvent::NewChatWithDraft(draft) => {
                        this.open_new_session(None, cx);
                        let draft = draft.clone();
                        this.composer.update(cx, |composer, cx| {
                            composer.pickers().update(cx, |pickers, cx| {
                                pickers.use_harness(zeron_proto::HarnessId::Droid, cx)
                            });
                            composer.input.update(cx, |input, cx| input.set_text(draft, cx));
                        });
                        let _ = window;
                        this.focus_composer(cx);
                    }
                });
            self.automations_page = Some((page, subscription));
        }
        let page = self
            .automations_page
            .as_ref()
            .map(|(page, _)| page.clone().into_any_element())
            .unwrap_or_else(|| Empty.into_any_element());
        div()
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .flex_col()
            .child(div().flex_1().min_h_0().child(page))
            .into_any_element()
    }

    /// A workstream's Automations tab: the automations aimed at its lead or
    /// agents, as Factory's pane lists them.
    pub(super) fn render_workstream_automations(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let chat_id = self.mission_v2_chat(cx)?;
        let view = self.mission_v2.as_ref().filter(|v| v.chat_id == chat_id)?;
        let mut sessions: std::collections::HashSet<String> = view.agent_sessions().into_iter().collect();
        if let Some(lead) = self
            .state
            .read(cx)
            .chats
            .iter()
            .find(|c| c.id == chat_id)
            .and_then(|c| c.harness_session_id.clone())
        {
            sessions.insert(lead);
        }
        if self.workstream_automations.is_none() {
            let pane = cx.new(|cx| AutomationsPane::new(self.state.clone(), cx));
            let subscription = cx.subscribe(&pane, |this, _, event, cx| match event {
                AutomationsPageEvent::OpenChat(chat) => this.open_chat(chat.clone(), cx),
                AutomationsPageEvent::OpenSession { session_id, title } => this.open_droid_search_hit(
                    zeron_proto::droid_session::SessionSearchHit {
                        session_id: session_id.clone(),
                        title: title.clone(),
                        updated_at: None,
                        snippet: None,
                    },
                    cx,
                ),
                AutomationsPageEvent::NewChatWithDraft(_) => {}
            });
            self.workstream_automations = Some((pane, subscription));
        }
        let (pane, _) = self.workstream_automations.as_ref()?;
        let pane = pane.clone();
        pane.update(cx, |pane, cx| pane.set_sessions(sessions, cx));
        Some(pane.into_any_element())
    }
}
