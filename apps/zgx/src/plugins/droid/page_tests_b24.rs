//! Daemon: missions (Droid 1.0) on zgx (B24; findings 5.27, 5.28), headless:
//! the Droid plugin in a page's or a chat's place (`ui/droid_missions_
//! fixture.luau`, …), its asks answered by the proxy's own rules, what it
//! tells the host heard.

use std::{cell::RefCell, rc::Rc};

use serde_json::{Value as Json, json};
use zgx_script::{ScriptHost, Value, testing::TestApp};

use super::super::{builtin_dir, examples_tests::builtin, expose_own, expose_surface, json_value, lend_design_system, locales, value_json};
use super::automations::{Bound, RESUME_MISSION, session_calls};
use super::mission_bridge::Op as MissionOp;
use super::mission_watch::Missions;
use super::missions_page::{MissionsPage, Op as PageOp};
use super::{Chat, Opening};

type Told = Rc<RefCell<Vec<(String, Json)>>>;

/// What a test answers a `droid_call` with (the proxy's rules, played).
type Answer = Rc<dyn Fn(&Json) -> Result<Json, String>>;

/// The plugin in `fixture`'s place, `answer` answering its `droid_call`s and
/// `agents` its `zeron.models`, `zeron.chat_model` and `zeron.set_model`.
fn page_in(fixture: &str, told: Told, answer: Answer, agents: Answer) -> TestApp {
    let entry = crate::ui_dir().join(fixture);
    let item = builtin("droid");
    // (With a clipboard: a message's Copy.)
    let app = TestApp::with_desktop(move |runtime| {
        let host = lend_design_system(ScriptHost::new(runtime, &entry), &entry);
        expose_surface(&host);
        expose_own(&host, "droid");
        locales::publish(&host, "droid", &builtin_dir().join("droid"));
        for name in [
            "result", "ack", "menus", "toast", "problem", "add_page", "droid_watch", "droid_watch_session", "droid_watch_reviews", "droid_watch_automations",
            "droid_watch_progress", "droid_watch_files", "droid_watch_missions", "droid_watch_mission", "droid_watch_roster", "open_tab", "close_tab", "store_set", "cost", "palette_source",
        ] {
            let (heard, key) = (told.clone(), name.to_string());
            host.action(format!("plugin.droid.{name}"), move |v: Value| heard.borrow_mut().push((key.clone(), value_json(&v))));
        }
        for name in ["zeron.open"] {
            let (heard, key) = (told.clone(), name.to_string());
            host.action(name, move |v: Value| heard.borrow_mut().push((key.clone(), value_json(&v))));
        }
        let heard = told.clone();
        host.async_action("plugin.droid.droid_call", move |v: Value| {
            let v = value_json(&v);
            heard.borrow_mut().push(("droid_call".into(), v.clone()));
            let out = answer(&v);
            async move { out.map(|a| json_value(&a)) }
        });
        let heard = told.clone();
        host.async_action("plugin.droid.agents", move |v: Value| {
            let v = value_json(&v);
            heard.borrow_mut().push(("agents".into(), v.clone()));
            let out = agents(&v);
            async move { out.map(|a| json_value(&a)) }
        });
        host.set_plugins(item.plugin().into_iter().collect());
        host
    });
    app.ui.scene.borrow_mut().resize(1300., 800.);
    app.frames(10);
    app
}

/// The proxy publishing `value` as `plugin.droid.droid`.
fn publish(app: &mut TestApp, value: Json) {
    app.host.shared("plugin.droid.droid", Value::Nil).set(json_value(&value));
    app.frames(5);
}

fn heard(told: &Told, name: &str) -> Vec<Json> {
    told.borrow().iter().filter(|(k, _)| k == name).map(|(_, v)| v.clone()).collect()
}

fn chat(id: &str, session: &str, archived: bool) -> Chat {
    Chat { id: id.into(), device: "d".into(), title: None, archived, session: Some(session.into()), lead: false, at: None, parent: None, worker: false, mission: false, cwd: None, branch: None }
}

/// The Missions page (B24b), Factory's Mission Control page (`Sjo`): this
/// device's missions as the proxy reads them, newest first, filtered as
/// `hhu` filters; a pressed row opens the chat that holds its orchestrator,
/// else a new chat in Mission mode ("on", never a Missions 2.0 lead's "v2")
/// resumed on it, in the listing's folder (GPUI's `resume_mission`;
/// Factory's row opens the session, `G` R:918270).
#[test]
fn the_missions_page_lists_the_missions_and_a_row_opens_its_chat_else_resumes_it_in_mission_mode() {
    let model: Rc<RefCell<MissionsPage<()>>> = Rc::default();
    let chats = Rc::new(vec![chat("c-old", "m-held", true), chat("c-held", "m-held", false)]);
    let resumed: Told = Told::default();
    let answer: Answer = {
        let (model, chats, resumed) = (model.clone(), chats.clone(), resumed.clone());
        Rc::new(move |v: &Json| match super::call(v, |p| p == "droid") {
            Ok(super::Asked::MissionsPage(PageOp::Open { id })) => match model.borrow().opening(&id, &chats, Some("d"))? {
                Opening::Held(chat) => Ok(json!({ "chat": chat })),
                Opening::Resume { session, cwd, title } => {
                    for (method, params) in session_calls(Bound::Mission, &session, title.as_deref(), &cwd, "c-new", "d", None) {
                        resumed.borrow_mut().push((method.to_string(), params));
                    }
                    Ok(json!({ "chat": "c-new" }))
                }
            },
            Ok(_) => Ok(Json::Null),
            Err(e) => Err(e),
        })
    };
    let told = Told::default();
    let mut app = page_in("droid_missions_fixture.luau", told.clone(), answer, Rc::new(|_: &Json| Err("no agents here".into())));
    assert_eq!(app.error(), None);
    assert!(heard(&told, "add_page").iter().any(|v| v.to_string().contains("\"Mission Control\"")), "{:?}", told.borrow());
    assert_eq!(heard(&told, "droid_watch_missions"), vec![json!(true)], "the list wanted while the page shows");
    // Loading, then the list read.
    model.borrow_mut().watching.insert("droid".into());
    publish(&mut app, json!({ "missions": model.borrow().published(&chats, Some("d")) }));
    assert!(app.tree().contains("\"Plan and ship long-horizon projects"), "{}", app.tree());
    let ticket = model.borrow_mut().read_wanted().expect("a read");
    model.borrow_mut().read_answered(
        ticket,
        Ok(json!([
            { "sessionId": "m-held", "state": "running", "title": "Offline sync", "workingDirectory": "C:/work/app", "updatedAt": "2026-11-18T10:00:00Z", "createdAt": "2026-11-17T10:00:00Z", "completedFeatures": 2, "totalFeatures": 5 },
            { "sessionId": "m-free", "state": "paused", "title": " Retry backoff ", "workingDirectory": "C:/work/net", "updatedAt": "2026-11-18T11:00:00Z" },
            { "sessionId": "ws-lead", "state": "running", "title": "A workstream", "v2Agents": 2 },
        ])),
    );
    publish(&mut app, json!({ "missions": model.borrow().published(&chats, Some("d")) }));
    let tree = app.tree();
    for text in ["Offline sync", "C:/work/app", "2/5", "Retry backoff", "C:/work/net", "—"] {
        assert!(tree.contains(&format!("\"{text}\"")), "{text}: {tree}");
    }
    assert!(!tree.contains("A workstream"), "a workstream isn't the page's: {tree}");
    assert!(tree.find("Retry backoff").unwrap() < tree.find("Offline sync").unwrap(), "newest first: {tree}");
    // A chat holds it: that chat.
    app.click("role:button \"Offline sync\"");
    app.frames(10);
    assert_eq!(heard(&told, "droid_call").last(), Some(&json!({ "op": "mission_open", "id": "m-held" })), "the id alone: the proxy decides");
    assert_eq!(heard(&told, "zeron.open"), vec![json!({ "session": "c-held" })]);
    // None does: a chat in Mission mode, resumed on it.
    app.click("role:button \"Retry backoff\"");
    app.frames(10);
    assert_eq!(heard(&told, "zeron.open").last(), Some(&json!({ "session": "c-new" })));
    let calls = resumed.borrow();
    let create = &calls[0].1;
    assert!(zeron_proto::mission::mission_mode(create["config"]["modelOptions"].as_object().expect("options")), "Mission mode on: {create}");
    assert_eq!(create["cwd"], json!("C:/work/net"));
    assert_eq!((calls[1].0.as_str(), &calls[1].1["sessionId"]), (RESUME_MISSION, &json!("m-free")), "resumed, not bound");
    drop(calls);
    // The filter: Paused shows only the paused one; Completed none.
    app.click("role:radio \"Paused\"");
    app.frames(5);
    let tree = app.tree();
    assert!(tree.contains("\"Retry backoff\"") && !tree.contains("\"Offline sync\""), "{tree}");
    app.click("role:radio \"Completed\"");
    app.frames(5);
    assert!(app.tree().contains("\"No completed missions\""), "{}", app.tree());
    assert_eq!(app.error(), None);
    assert!(heard(&told, "problem").is_empty(), "{:?}", told.borrow());
}

/// The Mission tab (B24c), Factory's mission panel (`MKd`): opened by
/// itself as the orchestrator's chat shows its mission; the features under
/// their milestones in `eLo`'s order (finished, under way, not started),
/// each milestone's in `bKd`'s (completed, in progress, pending,
/// cancelled); and a Worker model picked sends the mission's settings
/// (`fJ`: `MissionCommand::Settings` with the worker's model alone and its
/// starting level), never the Validator's or the chat's own model.
#[test]
fn the_mission_tab_lists_features_by_milestone_in_factorys_order_and_a_worker_pick_sends_the_missions_settings() {
    let feature = |id: &str, milestone: &str, status: &str| json!({ "id": id, "description": format!("{id} work"), "status": status, "skillName": "worker", "milestone": milestone });
    let frame = json!({
        "state": "running",
        "title": "Offline sync",
        "workingDirectory": "C:/work/app",
        "features": [
            feature("retry-backoff", "net-layer", "pending"),
            feature("drop-legacy", "core-sync", "cancelled"),
            feature("schema-v2", "core-sync", "pending"),
            feature("delta-upload", "core-sync", "in_progress"),
            feature("local-cache", "core-sync", "completed"),
            feature("conflict-ui", "polish", "completed"),
        ],
        "progressLog": [{ "type": "mission_accepted", "timestamp": "2026-11-18T10:00:00Z", "title": "Offline sync" }],
        "missionSettings": { "workerModel": "sonnet", "workerReasoningEffort": "medium", "validationWorkerModel": "sonnet" },
    });
    let mut missions: Missions<()> = Missions::default();
    let tries = missions.show("droid", "c-orch", true).tries;
    assert!(missions.heard("c-orch", tries[0].ticket, &frame, |_| false));
    let mission = json!(missions.published(|_| Some("orch".into()), chrono::Utc::now().timestamp_millis()));
    // (Its next frame, a moment later: the mission's log moved.)
    let mut moved = frame.clone();
    moved["progressLog"].as_array_mut().unwrap().push(json!({ "type": "milestone_started", "timestamp": "2026-11-18T10:01:00Z", "title": "Polish" }));
    assert!(missions.heard("c-orch", tries[0].ticket, &moved, |_| false));
    let mission_moved = json!(missions.published(|_| Some("orch".into()), chrono::Utc::now().timestamp_millis()));
    assert_ne!(mission, mission_moved);
    let models = json!([
        { "id": "sonnet", "label": "Sonnet", "efforts": ["low", "medium", "high"] },
        { "id": "opus", "label": "Opus", "efforts": ["low", "medium", "high"] },
    ]);
    let answer: Answer = Rc::new(|v: &Json| match super::call(v, |p| p == "droid") {
        Ok(_) => Ok(json!({ "ok": true })),
        Err(e) => Err(e),
    });
    let agents: Answer = Rc::new(move |v: &Json| match v["op"].as_str() {
        Some("models") => Ok(models.clone()),
        Some("chat_model") => Ok(json!({ "chat": "c-orch", "provider": "acp.daemon-droid", "model": "opus", "effort": "high" })),
        _ => Ok(json!({})),
    });
    let told = Told::default();
    let mut app = page_in("droid_mission_fixture.luau", told.clone(), answer, agents);
    assert_eq!(app.error(), None);
    publish(&mut app, json!({ "mission_chats": { "c-orch": "c-orch" }, "mission": {} }));
    assert!(heard(&told, "droid_watch_mission").contains(&json!({ "chat": "c-orch", "on": true })), "{:?}", told.borrow());
    assert!(heard(&told, "open_tab").is_empty(), "not before the mission is heard");
    // R39/R40 bug C: ready, and moved again before the next frame (a
    // launch's burst of frames): the tab still opens, once. (A deferred open
    // made in the opener's effect went with that effect's next run.)
    let droid = app.host.shared("plugin.droid.droid", Value::Nil);
    droid.set(json_value(&json!({ "mission_chats": { "c-orch": "c-orch" }, "mission": mission })));
    droid.set(json_value(&json!({ "mission_chats": { "c-orch": "c-orch" }, "mission": mission_moved })));
    app.frames(5);
    let opened = heard(&told, "open_tab");
    assert_eq!(opened.len(), 1, "opened once: {opened:?}");
    assert_eq!((&opened[0]["kind"], &opened[0]["data"]["chat"]), (&json!("droid-mission"), &json!("c-orch")));
    // Features: milestones in `eLo`'s order, features in `bKd`'s.
    let tree = app.tree();
    let at = |text: &str| tree.find(&format!("\"{text}\"")).unwrap_or_else(|| panic!("{text}: {tree}"));
    assert!(at("Milestone 1: Polish") < at("Conflict ui"), "{tree}");
    assert!(at("Conflict ui") < at("Milestone 2: Core Sync"), "{tree}");
    let core = ["Milestone 2: Core Sync", "Local cache", "Delta upload", "Schema v2", "Drop legacy", "Milestone 3: Net Layer", "Retry backoff"];
    for pair in core.windows(2) {
        assert!(at(pair[0]) < at(pair[1]), "{} before {}: {tree}", pair[0], pair[1]);
    }
    assert!(tree.contains("\"2/6\""), "done/total: {tree}");
    // The Worker row's picker (folded on its model: pressed, its list
    // opens out): Opus picked.
    app.click("role:button \"Worker\"");
    app.frames(20);
    app.click("role:option \"Sonnet\"");
    app.frames(20);
    app.click("role:option \"Opus\"");
    app.frames(20);
    let sent: Vec<Json> = heard(&told, "droid_call").into_iter().filter(|v| v["op"] == json!("mission_settings")).collect();
    assert_eq!(sent.len(), 1, "{:?}\n{}", told.borrow(), app.tree());
    match super::call(&sent[0], |p| p == "droid") {
        Ok(super::Asked::Mission(MissionOp::Settings { chat, settings })) => {
            assert_eq!(chat, "c-orch");
            assert_eq!((settings.worker_model.as_deref(), settings.worker_reasoning_effort.as_deref()), (Some("opus"), Some("medium")), "{}", sent[0]);
            assert_eq!((settings.worker_model.as_deref(), settings.worker_reasoning_effort.as_deref()), (Some("opus"), Some("medium")));
            assert_eq!((settings.validation_worker_model, settings.validation_worker_reasoning_effort), (None, None), "the Validator's left alone");
        }
        other => panic!("{other:?}"),
    }
    assert!(!heard(&told, "agents").iter().any(|v| v["op"] == json!("set_model")), "the chat's own model left alone");
    assert_eq!(app.error(), None);
    assert!(heard(&told, "problem").is_empty(), "{:?}", told.borrow());
}

/// R41: Mission is never what a new chat starts with. The new-chat page
/// keeps its own settings for the next new chat and the next launch,
/// options included, but Factory's new session never recalls Mission
/// (`czd`'s `recalledInteraction`, R:846018-846021: `p !== Da.Mission ? p :
/// void 0`); it is on only as New Mission or the switch asks (`ke`,
/// R:850483). On Zeron's chat fixture, Mission asked as New Mission asks it.
#[test]
fn a_new_chat_never_starts_in_mission_mode_after_one_did() {
    let storage = std::env::temp_dir().join(format!("zgx-r41b-mission-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&storage);
    std::fs::create_dir_all(&storage).unwrap();
    let launch = || {
        let (entry, storage) = (crate::ui_dir().join("chat_fixture.luau"), storage.clone());
        let mut app = TestApp::new(move |runtime| ScriptHost::new(runtime, entry).storage(storage));
        app.ui.scene.borrow_mut().resize(900., 700.);
        app.frames(10);
        app.host.run_command("go_new");
        app.frames(30);
        app
    };
    let options = |app: &TestApp| app.host.states().into_iter().find(|(n, _)| n == "chat_options" || n.ends_with("::chat_options")).map(|(_, v)| value_json(&v)).unwrap_or(Json::Null);
    let mut app = launch();
    assert_eq!(app.error(), None);
    // Another of the model's options picked, then Mission asked.
    app.host.set_state("chat_options", json_value(&json!({ "lead": "sol" }))).unwrap();
    app.frames(10);
    app.host.shared("chat.mode_asked", Value::Nil).set(json_value(&json!({ "option": "missionMode", "value": "on", "seq": "r41b:1" })));
    app.frames(30);
    assert_eq!(options(&app), json!({ "lead": "sol", "missionMode": "on" }), "Mission taken");
    // The next new chat: the page's option back, Mission not.
    app.host.run_command("go_s1");
    app.frames(30);
    app.host.run_command("go_new");
    app.frames(30);
    assert_eq!(options(&app), json!({ "lead": "sol" }), "the next new chat");
    // New Mission (R42 item 2): Mission asked over the Missions page (a
    // plugin's page, the composer a new chat's under it), then the new chat
    // opened, as `mission_mode.new_mission` does: Mission kept.
    app.host.run_command("go_plugin");
    app.frames(30);
    app.host.shared("chat.mode_asked", Value::Nil).set(json_value(&json!({ "option": "missionMode", "value": "on", "seq": "r42:1" })));
    app.frames(30);
    app.host.run_command("go_new");
    app.frames(30);
    assert_eq!(options(&app), json!({ "lead": "sol", "missionMode": "on" }), "New Mission's new chat");
    // Then New chat (the sidebar's, ⌘N) on that page: a new chat without
    // Mission, as Factory's new session never recalls it.
    app.host.run_command("go_new");
    app.frames(30);
    assert_eq!(options(&app), json!({ "lead": "sol" }), "New chat on a Mission new-chat page");
    // Mission switched on on the new-chat page, then a plugin's page, then
    // New chat: the composer under the page kept it, but a new session never
    // recalls Mission (`czd`); only New Mission's ask over the page brings it.
    app.host.shared("chat.mode_asked", Value::Nil).set(json_value(&json!({ "option": "missionMode", "value": "on", "seq": "r45:1" })));
    app.frames(30);
    assert_eq!(options(&app), json!({ "lead": "sol", "missionMode": "on" }), "Mission switched on");
    app.host.run_command("go_plugin");
    app.frames(30);
    app.host.run_command("go_new");
    app.frames(30);
    assert_eq!(options(&app), json!({ "lead": "sol" }), "New chat from a plugin's page over a Mission new chat");
    // Mission asked again, then a relaunch.
    app.host.shared("chat.mode_asked", Value::Nil).set(json_value(&json!({ "option": "missionMode", "value": "on", "seq": "r41b:2" })));
    app.frames(30);
    assert_eq!(options(&app)["missionMode"], json!("on"));
    app.host.save();
    drop(app);
    let app = launch();
    assert_eq!(options(&app), json!({ "lead": "sol" }), "after a relaunch");
    assert_eq!(app.error(), None);
    let _ = std::fs::remove_dir_all(&storage);
}

/// The overlay (a popover's panel, a modal) `node` shows in, if any.
fn overlay_of(app: &TestApp, node: zgx::scene::NodeId) -> Option<zgx::scene::NodeId> {
    let overlays: Vec<_> = app.ui.portals().into_iter().map(|(_, overlay)| overlay).collect();
    let scene = app.ui.scene.borrow();
    let mut at = Some(node);
    while let Some(id) = at {
        if overlays.contains(&id) {
            return Some(id);
        }
        at = scene.parent(id);
    }
    None
}

/// The chat's options as the fixture's composer holds them.
fn mission_mode_options(app: &TestApp) -> Json {
    value_json(&app.host.shared("droid_mission_mode_fixture.options", Value::Nil).signal().get())
}

/// Mission mode (B24e), Factory's new session (`KHd` R:845370, `ZOd`
/// R:791262, `$l` R:851772): the plugin's Mission row stands in the access
/// chip's panel under Plan (hook `chat.composer.modes`, inside the
/// Dropdown's popover); switched on in a folder with a readiness gate, it
/// asks the gate and shows the onboarding with the gate's warning and
/// "Proceed anyway", Mission still off; Proceed acknowledges the warning
/// and turns Mission on (Plan off: one interaction mode); switched off and
/// on again in that folder in the same run, it goes straight in.
#[test]
fn mission_mode_asks_a_folder_with_a_gate_once_and_proceeding_acknowledges_it_and_turns_mission_on() {
    const WARNING: &str = "You are about to run a Mission on a repository that is not yet agent-ready enough for this. Your current score is a 2/5.";
    let answer: Answer = Rc::new(|v: &Json| match super::call(v, |p| p == "droid") {
        Ok(super::Asked::Mission(MissionOp::Entry { acknowledge: false, .. })) => Ok(json!({ "gate": { "state": "low_score", "level": 2, "warning": WARNING } })),
        Ok(super::Asked::Mission(MissionOp::Entry { acknowledge: true, .. })) => Ok(json!({})),
        other => Err(format!("{other:?}")),
    });
    let told = Told::default();
    let mut app = page_in("droid_mission_mode_fixture.luau", told.clone(), answer, Rc::new(|_: &Json| Ok(json!({}))));
    assert_eq!(app.error(), None);
    app.host.shared("droid_mission_mode_fixture.plan", Value::Nil).set(Value::Bool(true));
    app.frames(5);
    let entries = |told: &Told| -> Vec<Json> { heard(told, "droid_call").into_iter().filter(|v| v["op"] == json!("mission_entry")).collect() };

    // The access chip's panel: the Mission row under Plan's, in the popover.
    app.click("role:button \"Access\"");
    app.frames(20);
    let row = app.target("droid-mission-mode").unwrap_or_else(|e| panic!("{e}\n{}\n{:?}", app.tree(), heard(&told, "problem")));
    let plan = app.target("role:switch \"Plan mode\"").unwrap_or_else(|e| panic!("{e}\n{}", app.tree()));
    let popover = overlay_of(&app, row).expect("the row is inside the access chip's popover");
    assert_eq!(overlay_of(&app, plan), Some(popover), "beside Plan, in the same panel");
    let (row_at, plan_at, panel) = {
        let scene = app.ui.scene.borrow();
        (scene.transformed_bounds(row), scene.transformed_bounds(plan), scene.transformed_bounds(popover))
    };
    assert!(row_at.width > 100. && row_at.height > 20., "laid out: {row_at:?}");
    assert!(row_at.y >= plan_at.y + plan_at.height, "under Plan: {row_at:?} {plan_at:?}");
    assert!(row_at.x >= panel.x && row_at.x + row_at.width <= panel.x + panel.width + 0.5, "inside the panel: {row_at:?} {panel:?}");
    assert!(row_at.y + row_at.height <= panel.y + panel.height + 0.5, "inside the panel: {row_at:?} {panel:?}");
    // Its words as big as Plan's, the row above it: title and hint.
    let (mission, plan_title) = (app.bounds("role:text \"Mission\""), app.bounds("role:text \"Plan mode\""));
    let (hint, plan_hint) =
        (app.bounds("role:text \"Autonomous Multi-Agent Execution\""), app.bounds("role:text ~\"Explore and propose a plan\""));
    assert_eq!(mission.height, plan_title.height, "the titles' line: {mission:?} {plan_title:?}");
    // (Plan's hint wraps to more lines than Mission's one: the same line, a
    // whole number of times.)
    let lines = plan_hint.height / hint.height;
    assert!(hint.height > 0. && (lines - lines.round()).abs() < 0.01, "the hints' line: {hint:?} {plan_hint:?}");

    // On: the gate asked, the onboarding shows its warning; Mission not yet.
    app.click("droid-mission-mode");
    app.frames(30);
    assert_eq!(entries(&told), vec![json!({ "op": "mission_entry", "cwd": "C:/work/app", "acknowledge": false })], "{:?}", told.borrow());
    let warning = app.bounds(&format!("\"{WARNING}\""));
    assert!(warning.width > 100. && warning.height > 10., "the warning is laid out: {warning:?}\n{}", app.tree());
    assert!(app.shown("\"Repository not agent-ready\""), "{}", app.tree());
    assert!(app.shown("\"How it works:\""), "the first time: the onboarding's lists");
    assert_ne!(mission_mode_options(&app)["missionMode"], json!("on"), "not before it's answered");

    // Proceed: the warning acknowledged, Mission on, Plan off.
    app.click("role:button \"Proceed anyway\"");
    app.frames(30);
    let asked = entries(&told);
    assert_eq!(asked.len(), 2, "{asked:?}");
    assert_eq!(asked[1], json!({ "op": "mission_entry", "cwd": "C:/work/app", "acknowledge": true }));
    assert_eq!(mission_mode_options(&app)["missionMode"], json!("on"));
    assert_eq!(value_json(&app.host.shared("droid_mission_mode_fixture.plan", Value::Nil).signal().get()), json!(false), "one mode at a time");
    assert!(!app.shown("\"Proceed anyway\""), "the dialog closed");

    // Off, and on again in that folder: straight in, nothing asked.
    if !app.shown("role:listbox \"Access\"") {
        app.click("role:button \"Access\"");
        app.frames(20);
    }
    app.click("droid-mission-mode");
    app.frames(20);
    assert_ne!(mission_mode_options(&app)["missionMode"], json!("on"), "switched off");
    if !app.shown("role:listbox \"Access\"") {
        app.click("role:button \"Access\"");
        app.frames(20);
    }
    app.click("droid-mission-mode");
    app.frames(30);
    assert_eq!(mission_mode_options(&app)["missionMode"], json!("on"), "straight in");
    assert_eq!(entries(&told).len(), 2, "nothing asked again: {:?}", told.borrow());
    assert!(!app.shown("\"Proceed anyway\""), "no dialog the second time");
    assert_eq!(app.error(), None);
    assert!(heard(&told, "problem").is_empty(), "{:?}", told.borrow());
}

/// The onboarding's readiness report (B24e; Factory's `x4c`/`w4c` buttons,
/// R:791262): a folder with no report offers "Run agent readiness report",
/// which leaves Mission off and starts a Droid chat in the folder sent
/// Droid's own `/readiness-report` (the user's Q9), opened; the transcript
/// draws that message in the button's words (`chat.prompt_lines`, which
/// the plugin fills), and its Copy still copies the command.
#[test]
fn a_folder_without_a_readiness_report_offers_one_sent_as_droids_command_in_a_new_chat() {
    let answer: Answer = Rc::new(|v: &Json| match super::call(v, |p| p == "droid") {
        Ok(super::Asked::Mission(MissionOp::Entry { .. })) => Ok(json!({ "gate": { "state": "no_report", "warning": "No agent readiness report yet." } })),
        other => Err(format!("{other:?}")),
    });
    let agents: Answer = Rc::new(|v: &Json| match v["op"].as_str() {
        Some("new_chat") => Ok(json!({ "status": "sent", "chat": "c-report", "id": "m1" })),
        _ => Ok(json!({})),
    });
    let told = Told::default();
    let mut app = page_in("droid_mission_mode_fixture.luau", told.clone(), answer, agents);
    assert_eq!(app.error(), None);
    app.click("role:button \"Access\"");
    app.frames(20);
    app.click("droid-mission-mode");
    app.frames(30);
    assert!(app.shown("role:button \"Run agent readiness report\""), "{}", app.tree());
    assert!(app.find("role:button \"Fix agent readiness report\"").is_none(), "Fix only for a low score");
    app.click("role:button \"Run agent readiness report\"");
    app.frames(30);
    let started: Vec<Json> = heard(&told, "agents").into_iter().filter(|v| v["op"] == json!("new_chat")).collect();
    assert_eq!(started.len(), 1, "{:?}", told.borrow());
    let s = &started[0]["args"];
    assert_eq!((&s["prompt"], &s["harness"], &s["model"], &s["cwd"]), (&json!("/readiness-report"), &json!("acp.daemon-droid"), &json!("opus"), &json!("C:/work/app")), "{s}");
    assert_eq!(heard(&told, "zeron.open"), vec![json!({ "session": "c-report" })]);
    assert_ne!(mission_mode_options(&app)["missionMode"], json!("on"), "Mission left off");
    // The opened chat's transcript, its prompt as the chat holds it: drawn
    // in the button's words, copied as sent.
    let prompt = json!([{ "id": "m1", "role": "user", "text": "/readiness-report", "copy": "/readiness-report", "at": "4:12 PM" }]);
    app.host.shared("droid_mission_mode_fixture.messages", Value::Nil).set(json_value(&prompt));
    app.frames(20);
    assert!(app.shown(".message-user >> \"Run agent readiness report\""), "{}", app.tree());
    assert!(!app.tree().contains("\"/readiness-report\""), "the command's words not drawn: {}", app.tree());
    app.hover(".message-user");
    app.frames(10);
    app.click(".message-user >> role:button \"Copy message\"");
    app.frames(5);
    assert_eq!(app.desktop.as_ref().unwrap().clipboard(), "/readiness-report");
    assert_eq!(app.error(), None);
    assert!(heard(&told, "problem").is_empty(), "{:?}", told.borrow());
}

/// New Mission (B24e), as Factory's opens a new session in Mission mode
/// (its onboarding first, `KHd` R:845373): pressed on the Missions page, it
/// opens a new chat whose access chip reads "Mission"; a new chat whose
/// model isn't Droid's gets Droid's first listed model first.
#[test]
fn new_mission_opens_a_new_chat_in_mission_mode_on_droids_first_model_when_its_own_isnt_droids() {
    let answer: Answer = Rc::new(|v: &Json| match super::call(v, |p| p == "droid") {
        Ok(super::Asked::Mission(MissionOp::Entry { .. })) => Ok(json!({})),
        Ok(_) => Ok(Json::Null),
        Err(e) => Err(e),
    });
    let agents: Answer = Rc::new(|v: &Json| match v["op"].as_str() {
        Some("models") => Ok(json!([{ "id": "sonnet", "label": "Sonnet 5", "efforts": ["medium", "high"] }, { "id": "opus", "label": "Opus 5.5", "efforts": ["medium", "high"] }])),
        _ => Ok(json!({})),
    });
    let told = Told::default();
    let mut app = page_in("droid_mission_mode_fixture.luau", told.clone(), answer, agents);
    assert_eq!(app.error(), None);
    let set = |app: &mut TestApp, name: &str, value: Json| {
        app.host.shared(&format!("droid_mission_mode_fixture.{name}"), Value::Nil).set(json_value(&value));
        app.frames(20);
    };
    let model = |app: &TestApp| value_json(&app.host.shared("droid_mission_mode_fixture.model", Value::Nil).signal().get());
    // New Mission pressed on the page; the host opens home, a new chat.
    let new_mission = |app: &mut TestApp| {
        set(app, "route", json!("missions"));
        app.click("role:button \"New Mission\"");
        app.frames(10);
        assert_eq!(heard(&told, "zeron.open").last(), Some(&json!("home")), "{:?}", told.borrow());
        set(app, "route", json!("chat"));
        app.frames(30);
    };
    let chip_reads_mission = |app: &mut TestApp| app.find("role:button \"Access\" >> \"Mission\"").is_some();

    // A Droid chat: the onboarding, then Mission on.
    new_mission(&mut app);
    assert!(app.shown("role:button \"Continue\""), "Mission asked of the new chat, its onboarding first: {}", app.tree());
    app.click("role:button \"Continue\"");
    app.frames(30);
    assert_eq!(mission_mode_options(&app)["missionMode"], json!("on"), "{}", app.tree());
    assert!(chip_reads_mission(&mut app), "{}", app.tree());
    assert_eq!(model(&app), json!("acp.daemon-droid/opus"), "its own model kept");

    // Another agent's chat: Droid's first model, then Mission on.
    set(&mut app, "options", json!({}));
    set(&mut app, "model", json!("acp.codex/gpt"));
    assert!(!chip_reads_mission(&mut app));
    new_mission(&mut app);
    assert_eq!(model(&app), json!("acp.daemon-droid/sonnet"), "{:?}", told.borrow());
    assert_eq!(mission_mode_options(&app)["missionMode"], json!("on"), "{}", app.tree());
    assert!(chip_reads_mission(&mut app), "{}", app.tree());
    assert_eq!(app.error(), None);
    assert!(heard(&told, "problem").is_empty(), "{:?}", told.borrow());
}

/// The mission's header (B24f), Factory's (`oLo`, `HKd`): over the
/// orchestrator's chat and its worker's, the worker's leading back to the
/// orchestrator's; Pause while Running sends `mission_pause`; Resume while
/// Paused, then "Resuming" (off) until the mission's newest log entry
/// changes (`_Vd`, kept by the proxy); and the flag with "Mission · n/m
/// features" on the orchestrator's sidebar row alone.
#[test]
fn the_mission_header_pauses_a_running_mission_and_resumes_a_paused_one_resuming_until_the_log_moves() {
    let feature = |id: &str, status: &str| json!({ "id": id, "description": format!("{id} work"), "status": status, "skillName": "worker", "milestone": "core" });
    let frame = |state: &str, log: Json| {
        json!({
            "state": state,
            "title": "Offline sync",
            "workingDirectory": "C:/work/app",
            "workerSessionIds": ["w-sess"],
            "features": [feature("a", "completed"), feature("b", "completed"), feature("c", "in_progress"), feature("d", "pending"), feature("e", "pending"), feature("f", "pending")],
            "progressLog": log,
        })
    };
    let accepted = json!({ "type": "mission_accepted", "timestamp": "2026-11-18T10:00:00Z", "title": "Offline sync" });
    let mut missions: Missions<()> = Missions::default();
    let tries = missions.show("droid", "c-orch", true).tries;
    let ticket = tries[0].ticket;
    let now = chrono::Utc::now().timestamp_millis();
    assert!(missions.heard("c-orch", ticket, &frame("running", json!([accepted])), |_| false));
    let heard_now = |m: &Missions<()>| json!({ "mission_chats": { "c-orch": "c-orch", "c-work": "c-orch" }, "mission_workers": { "c-work": "w-sess" }, "mission": m.published(|_| Some("orch".into()), now) });
    let answer: Answer = Rc::new(|v: &Json| match super::call(v, |p| p == "droid") {
        Ok(_) => Ok(json!({ "ok": true })),
        Err(e) => Err(e),
    });
    let told = Told::default();
    let mut app = page_in("droid_mission_header_fixture.luau", told.clone(), answer, Rc::new(|_: &Json| Ok(json!({}))));
    assert_eq!(app.error(), None);
    // R41 bug C: the mission's chats first heard, then another publish
    // before the next frame (a relaunch's burst: the listing, the rosters):
    // the header still asks for the mission. (Its ask, deferred in the
    // effect that follows the chat, went with that effect's next run.)
    let droid = app.host.shared("plugin.droid.droid", Value::Nil);
    let chats = json!({ "mission_chats": { "c-orch": "c-orch", "c-work": "c-orch" }, "mission_workers": { "c-work": "w-sess" }, "mission": {} });
    droid.set(json_value(&chats));
    let mut listed = chats.clone();
    listed["workstreams"] = json!([]);
    droid.set(json_value(&listed));
    app.frames(5);
    assert!(heard(&told, "droid_watch_mission").contains(&json!({ "chat": "c-orch", "on": true })), "the mission asked for: {:?}", told.borrow());
    publish(&mut app, heard_now(&missions));
    let tree = app.tree();
    assert_eq!(tree.matches("#droid-mission-header ").count(), 2, "over both chats: {tree}");
    assert!(tree.contains("\"RUNNING\""), "{tree}");
    // Each header inside its chat, under the head hook (above the list).
    let orch = app.bounds("#chat-c-orch");
    let header = app.bounds("#chat-c-orch >> #droid-mission-header");
    let inside = |a: zgx::scene::Rect, b: zgx::scene::Rect| a.width > 0. && a.height > 0. && a.x >= b.x - 0.5 && a.y >= b.y - 0.5 && a.x + a.width <= b.x + b.width + 0.5 && a.y + a.height <= b.y + b.height + 0.5;
    assert!(inside(header, orch), "{header:?} in {orch:?}");
    // The flag on the orchestrator's row alone, inside it.
    assert_eq!(tree.matches("#droid-mission-mark ").count(), 1, "{tree}");
    assert!(tree.contains("\"Mission · 2/6 features\""), "{tree}");
    let (row, mark) = (app.bounds("#row-c-orch"), app.bounds("#droid-mission-mark"));
    assert!(inside(mark, row), "{mark:?} in {row:?}");
    // The worker's way back: its header alone has it, and it opens the
    // orchestrator's chat.
    assert_eq!(tree.matches("#droid-mission-header-back ").count(), 1, "{tree}");
    app.click("#chat-c-work >> #droid-mission-header-back");
    app.frames(5);
    assert!(heard(&told, "zeron.open").contains(&json!({ "session": "c-orch" })), "{:?}", told.borrow());
    // Pause while Running.
    assert!(app.find("#chat-c-orch >> #droid-mission-resume").is_none());
    app.click("#chat-c-orch >> #droid-mission-pause");
    app.frames(5);
    let asked = |told: &Told, op: &str| heard(told, "droid_call").into_iter().filter(|v| v["op"] == json!(op)).collect::<Vec<_>>();
    let paused = asked(&told, "mission_pause");
    assert_eq!(paused.len(), 1, "{:?}", told.borrow());
    assert!(matches!(super::call(&paused[0], |p| p == "droid"), Ok(super::Asked::Mission(MissionOp::Pause { ref chat })) if chat == "c-orch"), "{}", paused[0]);
    // Paused: Resume, then Resuming (off) as the proxy keeps it.
    let log = json!([accepted, { "type": "mission_paused", "timestamp": "2026-11-18T10:05:00Z" }]);
    assert!(missions.heard("c-orch", ticket, &frame("paused", log.clone()), |_| false));
    publish(&mut app, heard_now(&missions));
    assert!(app.find("#chat-c-orch >> #droid-mission-pause").is_none(), "{}", app.tree());
    app.click("#chat-c-orch >> #droid-mission-resume");
    app.frames(5);
    assert_eq!(asked(&told, "mission_resume").len(), 1, "{:?}", told.borrow());
    missions.resume("c-orch");
    publish(&mut app, heard_now(&missions));
    let tree = app.tree();
    assert!(tree.contains("\"RESUMING\"") && app.find("#chat-c-orch >> #droid-mission-resuming").is_some() && app.find("#chat-c-orch >> #droid-mission-resume").is_none(), "{tree}");
    // The same log heard again: still resuming.
    missions.heard("c-orch", ticket, &frame("paused", log.clone()), |_| false);
    publish(&mut app, heard_now(&missions));
    assert!(app.find("#chat-c-orch >> #droid-mission-resuming").is_some(), "{}", app.tree());
    // The newest entry changes: Resuming gone.
    let mut moved = log.as_array().unwrap().clone();
    moved.push(json!({ "type": "mission_resumed", "timestamp": "2026-11-18T10:06:00Z" }));
    assert!(missions.heard("c-orch", ticket, &frame("running", json!(moved)), |_| false));
    publish(&mut app, heard_now(&missions));
    let tree = app.tree();
    assert!(app.find("#chat-c-orch >> #droid-mission-resuming").is_none() && app.find("#chat-c-orch >> #droid-mission-pause").is_some() && tree.contains("\"RUNNING\""), "{tree}");
    assert_eq!(app.error(), None);
    assert!(heard(&told, "problem").is_empty(), "{:?}", told.borrow());
}

/// Daemon (Hackbot HQ, deviation 237): a team's chats as the proxy
/// publishes them (`hackbot_chats`): the lead's sidebar row alone gets the
/// "H" tile; the lead's composer says "Hackbot HQ · bwrap" and opens the
/// Hackbot HQ page, an agent's says "AskUser: disabled · bwrap"; the lead's
/// panel offers Profile (letter P), whose tab shows the profile, its folder
/// and branch, and the gateway as the daemon's host reports it. Any other
/// chat gets none of it.
#[test]
fn a_hackbot_hq_team_is_marked_in_its_rows_composers_and_leads_panel() {
    let answer: Answer = Rc::new(|v: &Json| match super::call(v, |p| p == "droid") {
        Ok(super::Asked::NewWorkstream(super::new_workstream::Op::Host)) => Ok(super::new_workstream::host(&json!({ "platform": "linux", "hackbotGateway": true }))),
        Ok(_) => Ok(json!({})),
        Err(e) => Err(e),
    });
    let models: Answer = Rc::new(|_: &Json| Ok(json!({})));
    let team = |lead: &str, agent: &str| json!({ "workstreams": [], "hackbot_chats": { lead: { "role": "lead", "cwd": "/srv/arc", "branch": "audit/arc" }, agent: { "role": "agent" } } });

    // The sidebar's rows and the chats' composers.
    let told = Told::default();
    let mut app = page_in("droid_mission_header_fixture.luau", told.clone(), answer.clone(), models.clone());
    publish(&mut app, team("c-orch", "c-work"));
    assert!(app.wait_until(|a| a.find("#chat-c-orch >> #droid-hackbot-status").is_some()), "{}", app.tree());
    let tree = app.tree();
    let tiled = |a: &mut TestApp, row: &str| a.find(&format!("#row-{row} >> .droid-hackbot-tile")).is_some();
    assert!(tiled(&mut app, "c-orch") && !tiled(&mut app, "c-work") && !tiled(&mut app, "c-other"), "the lead's row alone: {tree}");
    assert!(app.find("#chat-c-work >> #droid-hackbot-status").is_none() && app.find("#chat-c-work >> #droid-hackbot-agent-status").is_some(), "{tree}");
    assert!(tree.contains("\"AskUser: disabled\"") && tree.contains("\"Hackbot HQ\""), "{tree}");
    app.click("#chat-c-orch >> #droid-hackbot-status");
    app.frames(5);
    assert!(heard(&told, "zeron.open").contains(&json!({ "plugin": "hackbot-hq", "page": "hackbot-hq" })), "{:?}", told.borrow());
    publish(&mut app, json!({ "workstreams": [], "hackbot_chats": {} }));
    assert!(app.wait_until(|a| a.find("#droid-hackbot-status").is_none()), "{}", app.tree());
    assert!(app.find(".droid-hackbot-tile").is_none() && app.find("#droid-hackbot-agent-status").is_none(), "{}", app.tree());
    assert_eq!(app.error(), None);
    assert!(heard(&told, "problem").is_empty(), "{:?}", told.borrow());

    // The lead's panel: Profile offered, by click and by its letter.
    let told = Told::default();
    let mut app = page_in("droid_migration_fixture.luau", told.clone(), answer, models);
    publish(&mut app, team("c-lead", "c-agent"));
    app.host.set_state("droid_migration_fixture.mode", Value::from("empty")).unwrap();
    assert!(app.wait_until(|a| a.find("#droid-open-hackbot-profile").is_some()), "{}", app.tree());
    app.click("#droid-open-hackbot-profile");
    assert!(app.wait_until(|_| !heard(&told, "open_tab").is_empty()), "{:?}", told.borrow());
    let tab = heard(&told, "open_tab").pop().unwrap();
    assert_eq!((tab["kind"].as_str(), tab["title"].as_str(), tab["data"]["chat"].as_str()), (Some("droid-hackbot-profile"), Some("Profile"), Some("c-lead")), "{tab}");
    assert!(super::super::surfaces::tab(&tab).is_ok(), "the host refuses it: {tab}");
    app.host.set_state("droid_migration_fixture.panel_key", json_value(&json!({ "key": "p", "n": 1 }))).unwrap();
    assert!(app.wait_until(|_| heard(&told, "open_tab").len() == 2), "{:?}", told.borrow());

    // Its tab.
    app.host.set_state("droid_migration_fixture.mode", Value::from("profile")).unwrap();
    assert!(app.wait_until(|a| a.find("#droid-hackbot-profile").is_some() && a.tree().contains("\"Bound\"")), "{}", app.tree());
    let tree = app.tree();
    for text in ["workstreamProfile: \"hackbot-hq\"", "/srv/arc", "audit/arc", "bb-*", "disableBuiltinSkills: true"] {
        assert!(tree.contains(&format!("\"{}\"", text.replace('"', "\\\""))), "{text}: {tree}");
    }

    // Not a team's lead: no Profile, and P opens nothing.
    publish(&mut app, team("c-other", "c-lead"));
    app.host.set_state("droid_migration_fixture.mode", Value::from("empty")).unwrap();
    app.frames(10);
    assert!(app.find("#droid-open-hackbot-profile").is_none(), "{}", app.tree());
    app.host.set_state("droid_migration_fixture.panel_key", json_value(&json!({ "key": "P", "n": 2 }))).unwrap();
    app.frames(10);
    assert_eq!(heard(&told, "open_tab").len(), 2, "not offered: {:?}", told.borrow());
    assert_eq!(app.error(), None);
    assert!(heard(&told, "problem").is_empty(), "{:?}", told.borrow());
}

/// The Missions page recovers automatically from `{ "state": "failed" }` to
/// `{ "state": "ready" }` after an engine reconnect triggers a fresh read.
#[test]
fn missions_page_recovers_from_failed_to_ready_on_reconnect() {
    let mut model: MissionsPage<()> = MissionsPage::default();
    let chats = vec![chat("c-held", "m-held", false)];
    let told = Told::default();
    let mut app = page_in(
        "droid_missions_fixture.luau",
        told.clone(),
        Rc::new(|_: &Json| Ok(Json::Null)),
        Rc::new(|_: &Json| Err("no agents here".into())),
    );
    assert_eq!(app.error(), None);

    model.watching.insert("droid".into());
    // Fail initial read + 3 retries so MissionsPage enters { "state": "failed" }.
    let mut ticket = model.read_wanted().expect("initial read");
    for _ in 0..3 {
        let super::automations::Landed::Retry { ticket: next, .. } = model.read_answered(ticket, Err("engine restarting".into())) else {
            panic!("expected retry");
        };
        ticket = next;
    }
    assert_eq!(
        model.read_answered(ticket, Err("engine restarting".into())),
        super::automations::Landed::Done { again: false }
    );
    let failed = model.published(&chats, Some("d"));
    assert_eq!(failed["state"], json!("failed"));
    publish(&mut app, json!({ "missions": failed }));
    assert!(app.tree().contains("\"engine restarting\""), "error state shown: {}", app.tree());

    // Engine reconnects: MissionsPage::reconnect() starts a fresh read immediately.
    let retry_ticket = model.reconnect().expect("reconnect starts fresh read");
    assert!(retry_ticket > ticket);
    assert_eq!(
        model.read_answered(
            retry_ticket,
            Ok(json!([
                { "sessionId": "m-held", "state": "running", "title": "Recovered mission", "workingDirectory": "C:/work/app", "updatedAt": "2026-11-18T10:00:00Z", "completedFeatures": 3, "totalFeatures": 4 }
            ]))
        ),
        super::automations::Landed::Done { again: false }
    );
    let ready = model.published(&chats, Some("d"));
    assert_eq!(ready["state"], json!("ready"));
    publish(&mut app, json!({ "missions": ready }));
    let tree = app.tree();
    assert!(tree.contains("\"Recovered mission\""), "recovered mission row shown: {tree}");
    assert!(tree.contains("\"3/4\""), "progress shown: {tree}");
    assert!(!tree.contains("\"engine restarting\""), "error state cleared: {tree}");
    assert_eq!(app.error(), None);
    assert!(heard(&told, "problem").is_empty(), "{:?}", told.borrow());
}
