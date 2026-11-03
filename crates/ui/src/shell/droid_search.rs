//! Harness mode's search over Droid's sessions in the command palette, as
//! the Factory desktop app searches them (`daemon.search_sessions` with the
//! query, `renderer-index.js` R:923560-923640): the sessions whose content
//! matches, each with a snippet. A result opens the chat that holds the
//! session, or a new Droid chat on it when none does (Factory lists every
//! session, so every result opens).
use super::*;
use zeron_proto::droid_session::SessionSearchHit;

/// Shorter queries match nearly everything; they are not sent.
const MIN_QUERY_CHARS: usize = 2;
/// Droid's search waits for typing to pause.
const DEBOUNCE: std::time::Duration = std::time::Duration::from_millis(150);
pub(super) const SECTION: &str = "Droid sessions";

#[derive(Default)]
pub(super) struct DroidSearch {
    pub(super) hits: Vec<SessionSearchHit>,
    pub(super) searching: bool,
    _task: Option<Task<()>>,
}

impl Shell {
    /// Ask Droid's daemon on this device for sessions matching the
    /// palette's query (harness mode only).
    pub(super) fn search_droid_sessions(&mut self, query: String, cx: &mut Context<Self>) {
        let harness = self.state.read(cx).mode.is_harness();
        let engine = self.state.read(cx).engine().cloned();
        let Some(search) = self.command_palette.as_mut().map(|p| &mut p.droid) else {
            return;
        };
        let (Some(engine), true) = (engine, harness && query.chars().count() >= MIN_QUERY_CHARS) else {
            *search = DroidSearch::default();
            return;
        };
        search.searching = true;
        search._task = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(DEBOUNCE).await;
            let hits = engine
                .client()
                .call(methods::SEARCH_DROID_SESSIONS, serde_json::json!({ "query": query }))
                .await
                .ok()
                .and_then(|v| serde_json::from_value::<Vec<SessionSearchHit>>(v).ok())
                .unwrap_or_default();
            this.update(cx, |shell, cx| {
                if let Some(search) = shell.command_palette.as_mut().map(|p| &mut p.droid) {
                    search.hits = hits;
                    search.searching = false;
                    cx.notify();
                }
            })
            .ok();
        }));
    }

    /// Open a result: the chat holding its session, else a new Droid chat
    /// bound to it in its folder's project.
    pub(super) fn open_droid_search_hit(&mut self, hit: SessionSearchHit, cx: &mut Context<Self>) {
        let held = self
            .state
            .read(cx)
            .chats
            .iter()
            .find(|c| c.harness_session_id.as_deref() == Some(hit.session_id.as_str()))
            .map(|c| c.id.clone());
        if let Some(chat) = held {
            self.open_chat(chat, cx);
            return;
        }
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let (device, resolved) = {
            let state = self.state.read(cx);
            (state.local_device_id.clone(), self.composer.read(cx).pickers().read(cx).resolved(cx))
        };
        let spaces: Vec<(String, String)> = self
            .state
            .read(cx)
            .spaces
            .iter()
            .filter(|s| Some(&s.device_id) == device.as_ref())
            .map(|s| (s.id.clone(), s.path.trim_end_matches(['/', '\\']).to_lowercase()))
            .collect();
        let config = zeron_proto::ChatConfig {
            harness: zeron_proto::HarnessId::Droid,
            model: (resolved.harness == Some(zeron_proto::HarnessId::Droid))
                .then_some(resolved.model)
                .flatten(),
            reasoning: None,
            model_options: Default::default(),
            sandbox: zeron_proto::SandboxLevel::WorkspaceWrite,
            access: resolved.access,
            plan: false,
        };
        cx.spawn(async move |this, cx| {
            let cwd = engine
                .client()
                .call(methods::DROID_SESSION_CWD, serde_json::json!({ "sessionId": hit.session_id }))
                .await
                .ok()
                .and_then(|v| v["cwd"].as_str().map(str::to_owned))
                .unwrap_or_default();
            let wanted = cwd.trim_end_matches(['/', '\\']).to_lowercase();
            let chat_id = uuid::Uuid::new_v4().to_string();
            let mut create = serde_json::json!({
                "op": "createChat",
                "chatId": chat_id,
                "cwd": cwd,
                "config": config,
            });
            match spaces.iter().find(|(_, path)| *path == wanted) {
                Some((space, _)) => create["spaceId"] = serde_json::json!(space),
                None => create["deviceId"] = serde_json::json!(device.unwrap_or_default()),
            }
            let bind = serde_json::json!({ "chatId": chat_id, "sessionId": hit.session_id, "cwd": cwd });
            let opened = async {
                engine.client().call(methods::MUTATE, create).await?;
                engine.client().call(methods::BIND_DROID_SESSION, bind).await?;
                if let Some(title) = &hit.title {
                    engine
                        .client()
                        .call(
                            methods::MUTATE,
                            serde_json::json!({"op": "renameChat", "chatId": chat_id, "title": title}),
                        )
                        .await?;
                }
                Ok::<_, zeron_rpc::RpcError>(())
            }
            .await;
            match opened {
                Ok(()) => {
                    this.update(cx, |shell, cx| shell.open_chat(chat_id, cx)).ok();
                }
                Err(err) => {
                    cx.update(|cx| crate::toast::error(cx, format!("Couldn't open the Droid session: {err}")));
                }
            }
        })
        .detach();
    }
}
