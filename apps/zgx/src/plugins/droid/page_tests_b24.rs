//! Daemon: missions (Droid 1.0) on zgx (B24; findings 5.27, 5.28), headless:
//! the Droid plugin in a page's or a chat's place (`ui/droid_missions_
//! fixture.luau`, …), its asks answered by the proxy's own rules, what it
//! tells the host heard.

use std::{cell::RefCell, rc::Rc};

use serde_json::{Value as Json, json};
use zgx_script::{ScriptHost, Value, testing::TestApp};

use super::super::{builtin_dir, examples_tests::builtin, expose_own, expose_surface, json_value, lend_design_system, locales, value_json};
use super::automations::{Bound, RESUME_MISSION, session_calls};
use super::missions_page::{MissionsPage, Op as PageOp};
use super::{Chat, Opening};

type Told = Rc<RefCell<Vec<(String, Json)>>>;

/// What a test answers a `droid_call` with (the proxy's rules, played).
type Answer = Rc<dyn Fn(&Json) -> Result<Json, String>>;

/// The plugin in `fixture`'s place, `answer` answering its `droid_call`s.
fn page_in(fixture: &str, told: Told, answer: Answer) -> TestApp {
    let entry = crate::ui_dir().join(fixture);
    let item = builtin("droid");
    let app = TestApp::new(move |runtime| {
        let host = lend_design_system(ScriptHost::new(runtime, &entry), &entry);
        expose_surface(&host);
        expose_own(&host, "droid");
        locales::publish(&host, "droid", &builtin_dir().join("droid"));
        for name in [
            "result", "ack", "menus", "toast", "problem", "add_page", "droid_watch", "droid_watch_session", "droid_watch_reviews", "droid_watch_automations", "droid_watch_listeners",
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
    Chat { id: id.into(), device: "d".into(), title: None, archived, session: Some(session.into()), lead: false, at: None, parent: None, worker: false }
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
    let mut app = page_in("droid_missions_fixture.luau", told.clone(), answer);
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
