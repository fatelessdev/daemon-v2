//! The Droid plugin's Workstreams page (plugins-builtin/droid), headless, in
//! its page's place (ui/droid_workstreams_fixture.luau), as GitHub's board is
//! tested (examples_tests.rs `board`): the host's `plugin.droid.droid` played
//! here, what the plugin tells the host heard.

use std::{cell::RefCell, rc::Rc};

use serde_json::json;
use zgx_script::{ScriptHost, Value, testing::TestApp};

use super::super::{builtin_dir, examples_tests::builtin, expose_own, expose_surface, json_value, lend_design_system, locales, value_json};

type Told = Rc<RefCell<Vec<(String, String)>>>;

fn page() -> (TestApp, Told) {
    page_in("droid_workstreams_fixture.luau", |_| {})
}

/// The plugin in a page's place (`fixture`), `more` adding the host's
/// functions a page asks of it.
fn page_in(fixture: &str, more: impl Fn(&ScriptHost) + 'static) -> (TestApp, Told) {
    let entry = crate::ui_dir().join(fixture);
    let item = builtin("droid");
    let told: Told = Told::default();
    let heard = told.clone();
    let app = TestApp::new(move |runtime| {
        let host = lend_design_system(ScriptHost::new(runtime, &entry), &entry);
        expose_surface(&host);
        expose_own(&host, "droid");
        locales::publish(&host, "droid", &builtin_dir().join("droid"));
        for name in ["result", "ack", "menus", "toast", "problem", "add_page", "droid_watch", "droid_watch_automations", "droid_watch_listeners", "droid_watch_progress", "droid_watch_reviews", "droid_watch_session", "open_tab", "close_tab", "store_set", "cost", "palette_source"] {
            let (heard, key) = (heard.clone(), name.to_string());
            host.action(format!("plugin.droid.{name}"), move |v: Value| heard.borrow_mut().push((key.clone(), v.to_json())));
        }
        more(&host);
        host.set_plugins(item.plugin().into_iter().collect());
        host
    });
    app.ui.scene.borrow_mut().resize(1100., 800.);
    app.frames(10);
    (app, told)
}

/// The proxy publishing `value` as `plugin.droid.droid`.
fn publish(app: &TestApp, value: serde_json::Value) {
    app.host.shared("plugin.droid.droid", Value::Nil).set(json_value(&value));
    app.frames(5);
}

fn said(told: &Told, name: &str) -> Vec<String> {
    told.borrow().iter().filter(|(k, _)| k == name).map(|(_, v)| v.clone()).collect()
}

/// A node reading `droid.automations()` (no page draws them yet): the SDK
/// beside a script of the test's own, in a folder of the run's, the host's
/// `plugin.droid.droid` played here and its rules answered by the proxy's.
#[test]
fn droid_automations_reads_the_rows_the_proxy_publishes() {
    let dir = std::env::temp_dir().join(format!("zgx-droid-automations-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::copy(builtin_dir().join("droid").join("droid.luau"), dir.join("droid.luau")).unwrap();
    let entry = dir.join("fixture.luau");
    std::fs::write(
        &entry,
        r#"
local droid = require("./droid")("droid")
return ui.column {
	id = "root",
	ui.presence(function() return "shown" end, function(_)
		local automations = droid.automations()
		local preview = droid.automation.schedule("every Monday at 9am PST").preview
		return ui.presence(function()
			local now = automations()
			if now == nil then
				return "unheard"
			end
			local lines = {}
			for _, r in now.rows do
				table.insert(lines, `{r.name} · {r.status_label} · {r.schedule_label}`)
			end
			if now.failed then
				table.insert(lines, `failed: {now.failed}`)
			end
			return table.concat(lines, "|")
		end, function(key)
			local texts = { ui.text { preview } }
			for line in string.gmatch(key, "[^|]+") do
				table.insert(texts, ui.text { line })
			end
			return ui.column(texts)
		end)
	end),
}
"#,
    )
    .unwrap();
    let told: Told = Told::default();
    let heard = told.clone();
    let mut app = TestApp::new(move |runtime| {
        let host = ScriptHost::new(runtime, &entry);
        expose_own(&host, "droid");
        let (heard, key) = (heard.clone(), "droid_watch_automations".to_string());
        host.action("plugin.droid.droid_watch_automations", move |v: Value| heard.borrow_mut().push((key.clone(), v.to_json())));
        host.function("plugin.droid.droid_rule", |asked: Value| match super::call(&value_json(&asked), |p| p == "droid") {
            Ok(super::Asked::Local(answer)) => json_value(&answer),
            other => json_value(&json!({ "error": format!("{other:?}") })),
        });
        host
    });
    app.frames(10);
    assert_eq!(app.error(), None);
    assert_eq!(said(&told, "droid_watch_automations"), vec!["true".to_string()], "the list wanted while the node shows");
    assert!(app.tree().contains("\"unheard\""), "nothing read yet: {}", app.tree());
    let listing = json!({
        "automations": [
            { "id": "nightly", "name": "Nightly", "path": "/a/nightly", "paused": true, "schedule": "0 6 * * 1-5" },
            { "id": "broken", "name": "Broken", "path": "/a/broken", "latestRun": { "runId": "r", "status": "failure", "startedAt": "2026-11-05T04:06:00Z" } },
        ],
        "pendingSetups": [{ "automationUuid": "u-2", "state": "creating" }],
    });
    let mut list = super::automations::Automations::<()>::default();
    let ticket = list.read_wanted().unwrap();
    list.read_answered(ticket, Ok(listing));
    publish(&app, json!({ "workstreams": null, "automations": list.published() }));
    let tree = app.tree();
    for text in [
        "Runs every Monday at 9:00 AM PST (5:00 PM UTC)",
        "Setting up… · Creating · Not configured",
        "Broken · Failed · Not configured",
        "Nightly · Paused · Weekdays at 6am UTC",
    ] {
        assert!(tree.contains(&format!("\"{text}\"")), "{text}: {tree}");
    }
    // A failed read: no rows, and why.
    publish(&app, json!({ "automations": { "rows": [], "failed": "offline" } }));
    let tree = app.tree();
    assert!(tree.contains("\"failed: offline\"") && !tree.contains("Nightly"), "{tree}");
    assert_eq!(app.error(), None);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_page_lists_each_workstream_as_the_proxy_shapes_it() {
    let (mut app, told) = page();
    assert_eq!(app.error(), None);
    assert!(said(&told, "problem").is_empty(), "{:?}", told.borrow());
    let tree = app.tree();
    assert!(!tree.contains("\"placeholder\""), "the plugin fills its page: {tree}");
    // Listed in the sidebar under its title, and the workstreams wanted.
    assert!(said(&told, "add_page").iter().any(|v| v.contains("\"Workstreams\"")), "{:?}", told.borrow());
    assert_eq!(said(&told, "droid_watch"), vec!["true".to_string()]);
    // Not heard yet: no rows, no empty state.
    assert!(!tree.contains("No workstreams yet"), "{tree}");
    publish(&app, json!({ "workstreams": [] }));
    assert!(app.tree().contains("\"No workstreams yet\""), "{}", app.tree());
    publish(
        &app,
        json!({ "workstreams": [
            { "id": "lead-a", "chat": "c-a", "title": "Ship the parser", "agents": 2, "state": "working" },
            { "id": "lead-b", "title": "Docs", "agents": 1, "state": "idle" },
            { "id": "lead-q", "title": "Billing", "agents": 3, "state": "question" },
            { "id": "lead-p", "title": "Search", "agents": 1, "state": "approval" },
            { "id": "c-new", "chat": "c-new", "agents": 0, "state": "idle" },
        ] }),
    );
    let tree = app.tree();
    for text in [
        "Ship the parser",
        "2 agents · Working",
        "Docs",
        "1 agent",
        "3 agents · Has a question",
        "1 agent · Waiting for approval",
        "New session",
        "0 agents",
    ] {
        assert!(tree.contains(&format!("\"{text}\"")), "{text}: {tree}");
    }
    assert!(!tree.contains("No workstreams yet"), "{tree}");
    // A workstream that starts working changes its row, no reload.
    publish(&app, json!({ "workstreams": [{ "id": "lead-b", "title": "Docs", "agents": 1, "state": "working" }] }));
    let tree = app.tree();
    assert!(tree.contains("\"1 agent · Working\"") && !tree.contains("Ship the parser"), "{tree}");
    assert_eq!(app.error(), None);
}

/// A Workstreams row is a button: pressed, it asks the proxy
/// (`workstream_open`, the row's id alone) and opens the chat it answers
/// with; a failure is said in the GPUI app's words.
#[test]
fn pressing_a_workstream_row_opens_the_chat_the_proxy_answers_with() {
    let window: Told = Told::default();
    let heard = window.clone();
    let (mut app, told) = page_in("droid_workstreams_fixture.luau", move |host| {
        let (open, asked) = (heard.clone(), heard.clone());
        host.action("zeron.open", move |v: Value| open.borrow_mut().push(("zeron.open".into(), v.to_json())));
        host.async_action("plugin.droid.droid_call", move |v: Value| {
            let v = value_json(&v);
            asked.borrow_mut().push(("droid_call".into(), v.to_string()));
            let answer = match v["id"].as_str() {
                Some("lead-a") => Ok(json!({ "chat": "c-a" })),
                _ => Err("offline".to_string()),
            };
            async move { answer.map(|a| json_value(&a)) }
        });
    });
    publish(
        &app,
        json!({ "workstreams": [
            { "id": "lead-a", "title": "Ship the parser", "agents": 2, "state": "working" },
            { "id": "lead-b", "title": "Docs", "agents": 1, "state": "idle" },
        ] }),
    );
    app.click("role:button \"Ship the parser\"");
    app.frames(10);
    assert_eq!(app.error(), None);
    let asked: Vec<serde_json::Value> = said(&window, "droid_call").iter().map(|v| serde_json::from_str(v).unwrap()).collect();
    assert_eq!(asked, vec![json!({ "op": "workstream_open", "id": "lead-a" })], "the id alone: the proxy decides");
    let parsed = |told: &Told, name: &str| -> Vec<serde_json::Value> { said(told, name).iter().map(|v| serde_json::from_str(v).unwrap()).collect() };
    assert_eq!(parsed(&window, "zeron.open"), vec![json!({ "session": "c-a" })]);
    // A failure: said, nothing opened.
    app.click("role:button \"Docs\"");
    app.frames(10);
    assert_eq!(parsed(&told, "toast"), vec![json!("Couldn't resume the mission: offline")]);
    assert_eq!(said(&window, "zeron.open").len(), 1);
    assert_eq!(app.error(), None);
    assert!(said(&told, "problem").is_empty(), "{:?}", told.borrow());
}

/// The Automations page (`plugins-builtin/droid/auto_page.luau`) in its
/// page's place: the welcome on the first visit, then the list as the proxy
/// publishes and filters it; with none, "No automations yet".
#[test]
fn the_automations_page_draws_the_list_the_proxy_publishes() {
    type List = super::automations::Automations<()>;
    let list: Rc<RefCell<List>> = Rc::default();
    let rules = list.clone();
    let (mut app, told) = page_in("droid_automations_fixture.luau", move |host| {
        let rules = rules.clone();
        host.function("plugin.droid.droid_rule", move |asked: Value| match super::call(&value_json(&asked), |p| p == "droid" || p == "files") {
            Ok(super::Asked::Local(answer)) => json_value(&answer),
            Ok(super::Asked::Listed(asked)) => json_value(&rules.borrow().filtered(&asked)),
            other => json_value(&json!({ "error": format!("{other:?}") })),
        });
    });
    assert_eq!(app.error(), None);
    assert!(said(&told, "problem").is_empty(), "{:?}", told.borrow());
    assert!(said(&told, "add_page").iter().any(|v| v.contains("\"Automations\"")), "{:?}", told.borrow());
    assert_eq!(said(&told, "droid_watch_automations"), vec!["true".to_string()]);
    // The first visit: How automations work.
    let tree = app.tree();
    assert!(tree.contains("\"Put Droid to work on a trigger\""), "{tree}");
    let listing = json!({
        "automations": [
            { "id": "nightly", "name": "Nightly", "path": "/a/nightly", "paused": true, "schedule": "0 6 * * 1-5" },
            { "id": "broken", "name": "Broken", "path": "/a/broken", "latestRun": { "runId": "r", "status": "failure", "startedAt": "2026-11-05T04:06:00Z" } },
        ],
        "pendingSetups": [{ "automationUuid": "u-2", "state": "creating" }],
    });
    {
        let mut l = list.borrow_mut();
        let ticket = l.read_wanted().unwrap();
        l.read_answered(ticket, Ok(listing));
    }
    let published = list.borrow().published();
    publish(&app, json!({ "automations": published }));
    let tree = app.tree();
    for text in ["Automations", "New automation", "Title", "Trigger type", "Runs on", "Nightly", "Broken", "Setting up…", "This machine", "Scheduled"] {
        assert!(tree.contains(&format!("\"{text}\"")), "{text}: {tree}");
    }
    assert!(!tree.contains("No automations yet"), "{tree}");
    // None at all.
    *list.borrow_mut() = List::default();
    {
        let mut l = list.borrow_mut();
        let ticket = l.read_wanted().unwrap();
        l.read_answered(ticket, Ok(json!({ "automations": [], "pendingSetups": [] })));
    }
    let published = list.borrow().published();
    publish(&app, json!({ "automations": published }));
    let tree = app.tree();
    assert!(tree.contains("\"No automations yet\"") && tree.contains("\"Browse templates\""), "{tree}");
    assert_eq!(app.error(), None);
    assert!(said(&told, "problem").is_empty(), "{:?}", told.borrow());
}

/// The Automations page with the list below read, the welcome put away: the
/// proxy's rules answered as `automations` answers them, Droid's models
/// `models`; what the window and the host's agents are asked, heard.
fn automations_page(models: serde_json::Value) -> (TestApp, Told, Told) {
    type List = super::automations::Automations<()>;
    let list: Rc<RefCell<List>> = Rc::default();
    let rules = list.clone();
    let window: Told = Told::default();
    let heard = window.clone();
    let (mut app, told) = page_in("droid_automations_fixture.luau", move |host| {
        let rules = rules.clone();
        host.function("plugin.droid.droid_rule", move |asked: Value| match super::call(&value_json(&asked), |p| p == "droid" || p == "files") {
            Ok(super::Asked::Local(answer)) => json_value(&answer),
            Ok(super::Asked::Listed(asked)) => json_value(&rules.borrow().filtered(&asked)),
            other => json_value(&json!({ "error": format!("{other:?}") })),
        });
        for name in ["zeron.open", "zeron.compose.insert"] {
            let (heard, key) = (heard.clone(), name.to_string());
            host.action(name, move |v: Value| heard.borrow_mut().push((key.clone(), v.to_json())));
        }
        host.async_action("plugin.droid.droid_call", |_asked: Value| async move { Ok::<_, String>(Value::Nil) });
        let (heard, models) = (heard.clone(), models.clone());
        host.async_action("plugin.droid.agents", move |asked: Value| {
            let asked = value_json(&asked);
            let op = asked["op"].as_str().unwrap_or_default().to_string();
            heard.borrow_mut().push(("agents".into(), op.clone()));
            let answer = if op == "models" { models.clone() } else { json!({ "model": "m-1" }) };
            async move { Ok::<_, String>(json_value(&answer)) }
        });
    });
    {
        let mut l = list.borrow_mut();
        let ticket = l.read_wanted().unwrap();
        l.read_answered(
            ticket,
            Ok(json!({
                "automations": [
                    { "id": "nightly", "name": "Nightly", "path": "/a/nightly", "paused": true, "schedule": "0 6 * * 1-5" },
                    { "id": "broken", "name": "Broken", "path": "/a/broken" },
                ],
                "pendingSetups": [{ "automationUuid": "u-2", "state": "creating" }],
            })),
        );
    }
    let published = list.borrow().published();
    publish(&app, json!({ "automations": published }));
    app.click("role:button \"Skip\"");
    app.frames(30);
    assert_eq!(app.error(), None);
    (app, told, window)
}

/// The page's Title header: none, ascending, descending, none again (`rCr`),
/// the rows in each order; none is the list's own (setups first).
#[test]
fn the_automations_title_header_sorts_the_list() {
    let (mut app, told, _) = automations_page(json!([]));
    let order = |app: &mut TestApp| {
        let tree = app.tree();
        let mut at: Vec<(usize, &str)> = ["Setting up…", "Broken", "Nightly"]
            .into_iter()
            .map(|name| (tree.find(&format!("\"{name}\"")).unwrap_or_else(|| panic!("{name}: {tree}")), name))
            .collect();
        at.sort();
        at.into_iter().map(|(_, name)| name).collect::<Vec<_>>()
    };
    assert_eq!(order(&mut app), ["Setting up…", "Broken", "Nightly"], "none: the list's own order");
    for want in [["Broken", "Nightly", "Setting up…"], ["Setting up…", "Nightly", "Broken"], ["Setting up…", "Broken", "Nightly"]] {
        app.click("role:button \"Title\"");
        app.frames(10);
        assert_eq!(order(&mut app), want);
    }
    assert_eq!(app.error(), None);
    assert!(said(&told, "problem").is_empty(), "{:?}", told.borrow());
}

/// Create with Droid when Droid lists no model: the dialog stays and says
/// so, no model is set and no chat opened.
#[test]
fn create_with_droid_with_no_model_keeps_the_dialog() {
    let (mut app, told, window) = automations_page(json!([]));
    app.click("droid-automations-new");
    app.frames(20);
    app.click("droid-templates-create-with-droid");
    app.frames(20);
    app.fill("droid-automation-droid-what", "Summarize my open pull requests every morning");
    app.click("role:button \"Continue in chat\"");
    assert!(app.wait_until(|a| a.tree().contains("\"No models available.\"")), "{}", app.tree());
    app.frames(20);
    assert!(app.find("droid-automation-create-with-droid").is_some(), "the dialog stays: {}", app.tree());
    assert!(said(&window, "zeron.open").is_empty() && said(&window, "zeron.compose.insert").is_empty(), "{:?}", window.borrow());
    assert!(!said(&window, "agents").iter().any(|op| op == "set_default_model"), "{:?}", window.borrow());
    assert_eq!(app.error(), None);
    assert!(said(&told, "problem").is_empty(), "{:?}", told.borrow());
}

/// Every screen of the Automations page, walked as a person would: a row's
/// Overview and Dashboard, its edit form, the row menu, Templates and the
/// five-step wizard with its step errors, Create with Droid filling the
/// composer (not sending). The host's calls answered as the bridge shapes
/// them (`automations::history`, `events`), the window's heard.
#[test]
fn the_automations_page_walks_every_screen() {
    type List = super::automations::Automations<()>;
    let list: Rc<RefCell<List>> = Rc::default();
    let rules = list.clone();
    let window: Told = Told::default();
    let heard = window.clone();
    let (mut app, told) = page_in("droid_automations_fixture.luau", move |host| {
        let rules = rules.clone();
        host.function("plugin.droid.droid_rule", move |asked: Value| match super::call(&value_json(&asked), |p| p == "droid" || p == "files") {
            Ok(super::Asked::Local(answer)) => json_value(&answer),
            Ok(super::Asked::Listed(asked)) => json_value(&rules.borrow().filtered(&asked)),
            other => json_value(&json!({ "error": format!("{other:?}") })),
        });
        for name in ["zeron.open", "zeron.compose.insert"] {
            let (heard, key) = (heard.clone(), name.to_string());
            host.action(name, move |v: Value| heard.borrow_mut().push((key.clone(), v.to_json())));
        }
        let runs = json!({
            "runs": [
                { "runId": "r2", "kind": "scheduled", "status": "success", "startedAt": "2026-11-14T06:00:00Z", "durationMs": 64000, "sessionId": "s-2" },
                { "runId": "r1", "kind": "manual", "status": "failed", "startedAt": "2026-11-13T06:00:00Z", "durationMs": 3000 },
            ],
            "totalCount": 2,
        });
        host.async_action("plugin.droid.droid_call", move |asked: Value| {
            let asked = value_json(&asked);
            let answer = match super::call(&asked, |p| p == "droid" || p == "files") {
                Ok(super::Asked::Engine { answer: super::Answer::History(_), .. }) => super::automations::history(runs.clone(), None, chrono::Utc::now()),
                Ok(super::Asked::Engine { answer: super::Answer::Events(page), .. }) => super::automations::events(runs.clone(), page),
                Ok(super::Asked::Engine { answer: super::Answer::Visual, .. }) => {
                    Ok(json!({ "exists": true, "content": "<html><body>theme</body></html>" }))
                }
                Ok(super::Asked::Open { .. } | super::Asked::Session { .. }) => Ok(json!({ "chat": "c-1" })),
                Ok(super::Asked::Folder { .. }) => Ok(json!("/work")),
                Ok(_) => Ok(serde_json::Value::Null),
                Err(e) => Err(e),
            };
            async move { answer.map(|v| json_value(&v)) }
        });
        host.async_action("plugin.droid.agents", move |asked: Value| {
            let asked = value_json(&asked);
            let answer = match asked["op"].as_str() {
                Some("models") => json!([{ "id": "m-1", "label": "Model One", "efforts": ["low", "high"] }]),
                _ => json!({ "model": "m-1" }),
            };
            async move { Ok::<_, String>(json_value(&answer)) }
        });
    });
    let ok = |app: &TestApp, told: &Told, at: &str| {
        assert_eq!(app.error(), None, "{at}");
        assert!(said(told, "problem").is_empty(), "{at}: {:?}", told.borrow());
    };
    let listing = json!({
        "automations": [
            { "id": "nightly", "name": "Nightly", "description": "Every night", "path": "/a/nightly", "paused": true, "schedule": "0 6 * * 1-5", "prompt": "Check it.", "model": "m-1" },
            { "id": "broken", "name": "Broken", "path": "/a/broken", "latestRun": { "runId": "r", "status": "failure", "startedAt": "2026-11-05T04:06:00Z" } },
        ],
        "pendingSetups": [{ "automationUuid": "u-2", "state": "creating" }],
    });
    {
        let mut l = list.borrow_mut();
        let ticket = l.read_wanted().unwrap();
        l.read_answered(ticket, Ok(listing));
    }
    let published = list.borrow().published();
    publish(&app, json!({ "automations": published }));
    // How automations work, skipped.
    app.click("role:button \"Skip\"");
    app.frames(30);
    ok(&app, &told, "welcome");
    assert!(!app.tree().contains("\"Put Droid to work on a trigger\""), "{}", app.tree());
    // The row menu.
    app.click("role:button \"Automation actions\" [3]");
    app.frames(5);
    let tree = app.tree();
    for text in ["Run now", "Edit with session", "Resume", "Delete"] {
        assert!(tree.contains(&format!("\"{text}\"")), "{text}: {tree}");
    }
    app.key(zgx::input::Key::Escape);
    app.frames(10);
    ok(&app, &told, "menu");
    // The trigger filter: "Trigger type" over its two choices, each with
    // its glyph as Zeron's own chips list theirs (no letter tile in the
    // accent); Scheduled applied, then All again.
    app.click("role:button \"Filter automations\"");
    app.frames(10);
    assert!(app.find("role:listbox \"Filter automations\"").is_some(), "{}", app.tree());
    assert!(app.find("role:listbox \"Filter automations\" >> \"Trigger type\"").is_some(), "{}", app.tree());
    for tile in ["A", "S"] {
        assert!(app.find(&format!("role:listbox \"Filter automations\" >> \"{tile}\"")).is_none(), "a letter tile {tile}: {}", app.tree());
    }
    // (No "Clear filters" while nothing is applied: Factory's R:547368.)
    assert!(app.find("\"Clear filters\"").is_none(), "{}", app.tree());
    app.click("role:listbox \"Filter automations\" >> \"Scheduled\"");
    app.frames(10);
    assert!(app.find("role:button \"Filter automations, 1 applied\"").is_some(), "{}", app.tree());
    app.click("role:button \"Filter automations, 1 applied\"");
    app.frames(10);
    app.click("role:listbox \"Filter automations, 1 applied\" >> \"All\"");
    app.frames(10);
    assert!(app.find("role:button \"Filter automations\"").is_some(), "{}", app.tree());
    // Applied again, "Clear filters" under it takes it back to All.
    app.click("role:button \"Filter automations\"");
    app.frames(10);
    app.click("role:listbox \"Filter automations\" >> \"Scheduled\"");
    app.frames(10);
    app.click("role:button \"Filter automations, 1 applied\"");
    app.frames(10);
    app.click("\"Clear filters\"");
    app.frames(10);
    assert!(app.find("role:button \"Filter automations\"").is_some(), "{}", app.tree());
    ok(&app, &told, "trigger filter");
    // A row: its Overview.
    app.click("role:button \"Nightly\"");
    assert!(app.wait_until(|a| a.tree().contains("\"Triggers\"") && a.tree().contains("\"Go to Session\"")), "{}", app.tree());
    let tree = app.tree();
    for text in ["Configuration", "Prompt", "Events", "Model One", "Check it."] {
        assert!(tree.contains(&format!("\"{text}\"")), "{text}: {tree}");
    }
    ok(&app, &told, "overview");
    // Its Dashboard (once the detail has faded in: a node fading in takes
    // no clicks yet).
    app.frames(20);
    app.click("role:tab \"Dashboard\"");
    assert!(app.wait_until(|a| a.tree().contains("\"Recent runs\"")), "{}", app.tree());
    assert!(app.wait_until(|a| a.tree().lines().any(|l| l.contains("#droid-automation-fullscreen") && !l.contains("disabled"))), "{}", app.tree());
    ok(&app, &told, "dashboard");
    // Edit: Save off until a field changes.
    app.click("droid-automation-edit");
    app.frames(10);
    ok(&app, &told, "edit");
    let save = |app: &mut TestApp| app.tree().lines().find(|l| l.contains("#droid-automation-edit-save")).unwrap_or_default().to_string();
    assert!(save(&mut app).contains("disabled"), "{}", app.tree());
    app.fill("droid-automation-edit-name", "Nightly run");
    app.frames(5);
    assert!(!save(&mut app).contains("disabled"), "{}", app.tree());
    ok(&app, &told, "edit changed");
    app.click("droid-automation-edit-cancel");
    app.frames(10);
    ok(&app, &told, "edit cancelled");
    // Back to the list, then Templates and the wizard.
    app.click("role:link \"Automations\"");
    app.frames(20);
    app.click("droid-automations-new");
    app.frames(20);
    ok(&app, &told, "templates");
    app.click("droid-template-scheduled");
    app.frames(20);
    ok(&app, &told, "wizard");
    app.click("droid-wizard-next");
    app.frames(5);
    assert!(app.tree().contains("\"Add a name\""), "{}", app.tree());
    app.fill("droid-wizard-name", "Morning digest");
    app.click("droid-wizard-next");
    app.frames(10);
    app.fill("droid-wizard-schedule", "0 9 * * *");
    app.frames(5);
    app.click("droid-wizard-next");
    app.frames(10);
    app.click("droid-wizard-next");
    app.frames(10);
    app.click("droid-wizard-next");
    app.frames(5);
    assert!(app.tree().contains("\"Describe what Droid should do\""), "{}", app.tree());
    app.fill("droid-wizard-prompt", "Summarize my pull requests.");
    app.click("droid-wizard-next");
    app.frames(10);
    assert!(app.tree().contains("\"Create with session\""), "{}", app.tree());
    ok(&app, &told, "wizard steps");
    app.click("droid-wizard-cancel");
    app.frames(20);
    // Create with Droid: the composer filled, not sent.
    app.click("droid-templates-create-with-droid");
    app.frames(20);
    ok(&app, &told, "create with droid");
    assert!(app.find("droid-automation-create-with-droid").is_some(), "{}", app.tree());
    app.fill("droid-automation-droid-what", "Summarize my open pull requests every morning");
    app.click("role:button \"Continue in chat\"");
    assert!(app.wait_until(|_| !said(&window, "zeron.compose.insert").is_empty()), "{:?}", window.borrow());
    assert_eq!(said(&window, "zeron.open"), vec!["\"home\"".to_string()]);
    let draft = &said(&window, "zeron.compose.insert")[0];
    assert!(draft.contains("Summarize my open pull requests every morning") && !draft.contains("with Factory"), "{draft}");
    assert!(said(&told, "send").is_empty());
    ok(&app, &told, "end");
}

/// A workstream's Automations tab (auto_pane.luau) in a lead's chat: an
/// automation aimed at a listener agent with a badge opens with the Listener
/// card (Factory's `Ncc`), whose "Open listener agent" asks to open that
/// session and opens the chat answered, and its Dashboard draws the data
/// flow (`Occ`, auto_flow.luau) whose Triage does the same; Agents and PRs
/// take no click (deviation 126). The card's "Open skills" opens the
/// listener's folder in the workstream's Shared files tab (R:883897-883901).
/// Without a badge, neither draws.
#[test]
fn the_automations_tab_draws_a_listeners_card_and_flow() {
    use super::{listener_flow, listeners::DataSource};
    type List = super::automations::Automations<()>;
    let list: Rc<RefCell<List>> = Rc::default();
    let rules = list.clone();
    let window: Told = Told::default();
    let heard = window.clone();
    let (mut app, told) = page_in("droid_automations_pane_fixture.luau", move |host| {
        let rules = rules.clone();
        host.function("plugin.droid.droid_rule", move |asked: Value| match super::call(&value_json(&asked), |p| p == "droid" || p == "files") {
            Ok(super::Asked::Local(answer)) => json_value(&answer),
            Ok(super::Asked::Listed(asked)) => json_value(&rules.borrow().filtered(&asked)),
            other => json_value(&json!({ "error": format!("{other:?}") })),
        });
        let (open, asked) = (heard.clone(), heard.clone());
        host.action("zeron.open", move |v: Value| open.borrow_mut().push(("zeron.open".into(), v.to_json())));
        host.async_action("plugin.droid.droid_call", move |v: Value| {
            let v = value_json(&v);
            asked.borrow_mut().push(("droid_call".into(), v.to_string()));
            let answer = match super::call(&v, |p| p == "droid" || p == "files") {
                Ok(super::Asked::Session { .. }) => Ok(json!({ "chat": "c-9" })),
                Ok(super::Asked::Engine { answer: super::Answer::History(_), .. }) => {
                    super::automations::history(json!({ "runs": [], "totalCount": 0 }), None, chrono::Utc::now())
                }
                Ok(_) => Ok(serde_json::Value::Null),
                Err(e) => Err(e),
            };
            async move { answer.map(|a| json_value(&a)) }
        });
    });
    let ok = |app: &TestApp, told: &Told, at: &str| {
        assert_eq!(app.error(), None, "{at}");
        assert!(said(told, "problem").is_empty(), "{at}: {:?}", told.borrow());
    };
    let parsed = |told: &Told, name: &str| -> Vec<serde_json::Value> { said(told, name).iter().map(|v| serde_json::from_str(v).unwrap()).collect() };
    ok(&app, &told, "mounted");
    assert!(!app.tree().contains("\"placeholder\""), "the plugin fills its tab: {}", app.tree());
    {
        let mut l = list.borrow_mut();
        let ticket = l.read_wanted().unwrap();
        l.read_answered(
            ticket,
            Ok(json!({ "automations": [
                { "id": "sweep", "name": "Sentry sweep", "path": "/a/s", "schedule": "daily", "targetSessionId": "l1" },
            ], "pendingSetups": [] })),
        );
    }
    // As the proxy publishes it (droid.rs `published`): the row aimed at the
    // listener says so, and the workstream's listeners carry its badge.
    let sources = [DataSource { kind: "sentry".into(), label: None }, DataSource { kind: "github".into(), label: Some("web".into()) }];
    let badge = json!({
        "name": "Sentry triage",
        "description": "Watches errors",
        "sources": [
            { "key": "sentry", "label": "Sentry", "glyph": "bell", "detail": null },
            { "key": "github", "label": "GitHub", "glyph": "github", "detail": "web" },
        ],
        "folder": "listeners/sentry",
        "title": "Sentry watch",
        "flow": listener_flow::shapes(&sources),
    });
    let workstreams = json!([{ "id": "lead", "chat": "c-lead", "title": "Lead", "agents": 1, "state": "idle", "sessions": ["lead", "l1"] }]);
    let published = |listener: bool| {
        let mut automations = list.borrow().published();
        let listeners = if listener {
            for row in automations["rows"].as_array_mut().unwrap() {
                if row["id"] == "sweep" {
                    row["listener"] = json!("l1");
                }
            }
            json!({ "lead": { "l1": badge.clone() } })
        } else {
            json!({ "lead": {} })
        };
        json!({ "workstreams": workstreams.clone(), "automations": automations, "listeners": listeners })
    };
    publish(&app, published(true));
    ok(&app, &told, "published");
    // The workstream led from this chat: its listeners wanted while the tab shows.
    assert!(parsed(&told, "droid_watch_listeners").contains(&json!({ "workstream": "lead", "on": true })), "{:?}", told.borrow());
    // The row: its Overview starts with the Listener card.
    app.click("role:button \"Sentry sweep\"");
    assert!(app.wait_until(|a| a.find("droid-pane-listener").is_some()), "{}", app.tree());
    let tree = app.tree();
    for text in ["Listener", "Sentry triage", "Watches errors", "Data sources", "Sentry", "GitHub", "web", "Open listener agent", "Open skills"] {
        assert!(tree.contains(&format!("\"{text}\"")), "{text}: {tree}");
    }
    ok(&app, &told, "card");
    // Open skills: the listener's folder shown in the Shared files tab.
    app.frames(20);
    app.click("droid-pane-open-skills");
    assert!(app.wait_until(|_| !said(&told, "open_tab").is_empty()), "{:?} {:?} {:?}", told.borrow(), window.borrow(), app.error());
    let asked: Vec<serde_json::Value> = parsed(&window, "droid_call").into_iter().filter(|a| a["op"] == "files_open_folder").collect();
    assert_eq!(asked, vec![json!({ "op": "files_open_folder", "workstream": "lead", "folder": "listeners/sentry" })], "{:?}", window.borrow());
    let tab = &parsed(&told, "open_tab")[0];
    assert_eq!((tab["kind"].as_str(), tab["data"]["key"].as_str()), (Some("droid-files"), Some("droid-files:c-lead")), "{tab}");
    ok(&app, &told, "open skills");
    // Open listener agent: the listener's session asked for, the chat answered opened.
    app.frames(20);
    app.click("droid-pane-open-listener-agent");
    assert!(app.wait_until(|_| !said(&window, "zeron.open").is_empty()), "{:?}", window.borrow());
    let asked: Vec<serde_json::Value> = parsed(&window, "droid_call").into_iter().filter(|a| a["op"] == "automation_open_session").collect();
    assert_eq!(asked.len(), 1, "{:?}", window.borrow());
    assert_eq!((&asked[0]["session"], &asked[0]["title"]), (&json!("l1"), &json!("Sentry watch")));
    assert_eq!(parsed(&window, "zeron.open"), vec![json!({ "session": "c-9" })]);
    ok(&app, &told, "open listener agent");
    // Its Dashboard: the flow above the stats; Triage opens the listener
    // agent too, Agents the Agents tab (B17b, `onSelectAgents`); PRs takes
    // no click until its tab.
    app.click("role:tab \"Dashboard\"");
    assert!(app.wait_until(|a| a.find("droid-pane-flow").is_some() && a.find("droid-pane-dashboard").is_some()), "{}", app.tree());
    assert!(app.find("droid-pane-flow >> \"TRIAGE\"").is_some(), "{}", app.tree());
    for stage in ["PRs", "Integrations", "Signals"] {
        assert!(app.find(&format!("role:button \"{stage}\"")).is_none(), "{stage} takes no click: {}", app.tree());
    }
    let tabs = parsed(&told, "open_tab").len();
    app.click("role:button \"Agents\"");
    assert!(app.wait_until(|_| parsed(&told, "open_tab").len() == tabs + 1), "{:?}", told.borrow());
    let tab = parsed(&told, "open_tab").pop().unwrap();
    assert_eq!((tab["kind"].as_str(), tab["data"]["key"].as_str()), (Some("droid-agents"), Some("droid-agents:c-lead")), "{tab}");
    app.frames(20);
    // Resting on Triage: what it does (`nodeDetails`), beside the stage, not
    // at the pane's corner (R26 item 24). Its label is part of the stage
    // (B19f): the tip sits by the stage's footprint, over the label.
    app.hover("droid-pane-flow >> \"TRIAGE\"");
    let says = "\"Polls connected integrations and generates signals.\"";
    assert!(app.wait_until(|a| a.find(says).is_some()), "{}", app.tree());
    let (stage, tip) = (app.bounds("role:button \"Triage\""), app.bounds(says));
    let beside = tip.x < stage.x + stage.width && tip.x + tip.width > stage.x && (tip.y + tip.height <= stage.y + 1.0 || tip.y >= stage.y + stage.height - 1.0);
    assert!(beside, "Triage {stage:?}, its tooltip {tip:?}, the flow {:?}", app.bounds("droid-pane-flow"));
    app.click("role:button \"Triage\"");
    assert!(app.wait_until(|_| said(&window, "zeron.open").len() == 2), "{:?}", window.borrow());
    ok(&app, &told, "flow");
    // No badge for the target any more: neither the flow nor the card.
    publish(&app, published(false));
    app.frames(10);
    assert!(app.find("droid-pane-flow").is_none(), "{}", app.tree());
    assert!(app.find("droid-pane-dashboard").is_some(), "the stats stay: {}", app.tree());
    app.click("role:tab \"Overview\"");
    app.frames(20);
    assert!(app.find("droid-pane-run-now").is_some(), "{}", app.tree());
    assert!(app.find("droid-pane-listener").is_none(), "{}", app.tree());
    ok(&app, &told, "no badge");
}

/// Droid's status line (plugins-builtin/droid/status_line.luau): the plugin
/// watches each chat shown beside a transcript (`droid_watch_session`), words
/// what the proxy publishes for it from its `locales/` (Factory's text,
/// pinned here to `StatusLine::text()`), and the window's `chat.turn_word`
/// says it in that chat's turn's working word's place, not another's (the
/// user's placement, deviation 43). The host's side is played as
/// session_watch_bridge.rs does it: each word checked (`word_of`) and the
/// window's `chat.turn_word` set.
#[test]
fn the_status_line_stands_in_its_own_chats_working_word() {
    use std::collections::BTreeMap;
    use zeron_proto::droid_status_line::StatusLine;

    let window: Told = Told::default();
    let heard = window.clone();
    let (mut app, told) = page_in("droid_status_line_fixture.luau", move |host| {
        for name in ["droid_watch_session", "droid_turn_word"] {
            let (heard, key) = (heard.clone(), name.to_string());
            host.action(format!("plugin.droid.{name}"), move |v: Value| heard.borrow_mut().push((key.clone(), v.to_json())));
        }
        // (B28a: a loop's action asked; a Stop refused, as Droid's daemon
        // refuses a cron it no longer has.)
        let asks = heard.clone();
        host.async_action("plugin.droid.droid_call", move |asked: Value| {
            let asked = value_json(&asked);
            asks.borrow_mut().push(("droid_call".into(), asked.to_string()));
            let answer = if asked["action"]["kind"] == "stopLoop" { Err("Cron not found".to_string()) } else { Ok(json!(null)) };
            async move { answer.map(|v| json_value(&v)) }
        });
    });
    assert_eq!(app.error(), None);
    assert!(said(&told, "problem").is_empty(), "{:?}", told.borrow());
    let watched: Vec<serde_json::Value> = said(&window, "droid_watch_session").iter().map(|v| serde_json::from_str(v).unwrap()).collect();
    assert!(watched.contains(&json!({ "chat": "chat-a", "on": true })), "{watched:?}");
    assert!(watched.contains(&json!({ "chat": "chat-b", "on": true })), "{watched:?}");
    assert!(said(&window, "droid_turn_word").is_empty(), "nothing said before anything's heard");
    assert!(app.tree().contains("\"chat-a: working\""), "{}", app.tree());

    // The host taking what the plugin said since `from`, as the bridge does.
    let mut words: BTreeMap<String, serde_json::Value> = BTreeMap::new();
    let mut from = 0;
    let mut apply = |app: &TestApp, words: &mut BTreeMap<String, serde_json::Value>| -> Vec<serde_json::Value> {
        let all = said(&window, "droid_turn_word");
        let new: Vec<serde_json::Value> = all[from..].iter().map(|v| serde_json::from_str(v).unwrap()).collect();
        from = all.len();
        for asked in &new {
            let chat = asked["chat"].as_str().unwrap().to_string();
            match super::session_watch::word_of(asked) {
                Some(word) => words.insert(chat, word),
                None => words.remove(&chat),
            };
        }
        app.host.shared("chat.turn_word", Value::Nil).set(json_value(&json!(words)));
        app.frames(5);
        new
    };

    // Compacting, on chat-a alone.
    publish(&app, json!({ "sessions": { "chat-a": { "status": { "key": "compacting", "spins": true } }, "chat-b": {} } }));
    let new = apply(&app, &mut words);
    let compacting = StatusLine::Compacting.text();
    assert_eq!(new, vec![json!({ "chat": "chat-a", "text": compacting, "spinner": true })]);
    let tree = app.tree();
    // (The tree cuts a long text short: its start, and the whole of it as told.)
    assert!(tree.contains("\"chat-a: (spins) Compressing session history."), "{tree}");
    assert!(tree.contains("\"chat-b: working\""), "another chat keeps its working word: {tree}");

    // A model retry: Factory's words, no spinner.
    publish(&app, json!({ "sessions": { "chat-a": { "status": { "key": "retrying", "attempt": 2, "spins": false } } } }));
    let new = apply(&app, &mut words);
    let retrying = StatusLine::Retrying { attempt: 2 }.text();
    assert_eq!(new, vec![json!({ "chat": "chat-a", "text": retrying, "spinner": false })]);
    assert!(app.tree().contains(&format!("\"chat-a: {retrying}\"")), "{}", app.tree());

    // Over: the working word again.
    publish(&app, json!({ "sessions": { "chat-a": {} } }));
    let new = apply(&app, &mut words);
    assert_eq!(new, vec![json!({ "chat": "chat-a", "text": null, "spinner": false })]);
    assert!(app.tree().contains("\"chat-a: working\""), "{}", app.tree());

    // R35 (a): a chat Droid works in with no run here (chat-c: its engine
    // session not running, its reply begun past the grace) reads Zeron's
    // "Interrupted" until its session is heard. Droid waiting on the user:
    // Factory's waiting words, with its spinner (`Svl` R:446657, `xla`
    // R:317070, `kla`'s `y1` R:317256), never "Interrupted".
    assert!(app.tree().contains("\"chat-c: Interrupted\""), "{}", app.tree());
    publish(&app, json!({ "sessions": { "chat-c": { "working": true, "waiting": true } } }));
    let new = apply(&app, &mut words);
    let waiting = "Waiting for your input...";
    assert_eq!(new, vec![json!({ "chat": "chat-c", "text": waiting, "spinner": true, "live": true })]);
    let tree = app.tree();
    assert!(tree.contains(&format!("\"chat-c: (spins) {waiting}\"")), "{tree}");
    assert!(!tree.contains("Interrupted"), "{tree}");
    // Working on: live, with Zeron's own working word.
    publish(&app, json!({ "sessions": { "chat-c": { "working": true } } }));
    apply(&app, &mut words);
    let tree = app.tree();
    assert!(tree.contains("\"chat-c: working\""), "{tree}");
    assert!(!tree.contains("Interrupted"), "{tree}");

    // B28a, the loops pill over the message box (loops.luau): the proxy's
    // watch heard a session with two loops (one paused, one that has run
    // three times), published as session_watch.rs does it; Factory's pill
    // (`Kyl`, its label `Pyl`), its list (`qyl`, `Vyl`), and a row's Pause
    // asked of the session and holding the row busy until answered
    // (`pendingLoopIds`, loops.rs `busy_of`); a refused Stop is Factory's
    // toast.
    use zeron_proto::droid_session::{DroidSessionState, SessionLoop};
    let mut sessions: super::session_watch::Sessions<(), ()> = Default::default();
    let chats = json!([{ "id": "chat-a", "config": { "harness": zeron_proto::DROID_SLUG }, "harnessSessionId": "s-a" }]);
    let ticket = sessions.show("droid", "chat-a", true, None, &chats).tries[0].ticket;
    let mut state = DroidSessionState::new("s-a");
    state.loops = vec![
        SessionLoop { id: "cron-b".into(), status: "paused".into(), expression: "0 */2 * * *".into(), prompt: "tidy the branch".into(), fire_count: 3, ..Default::default() },
        SessionLoop { id: "cron-a".into(), status: "active".into(), expression: "*/5 * * * *".into(), prompt: "check the build\nthen report".into(), ..Default::default() },
    ];
    assert!(sessions.heard("chat-a", ticket, &serde_json::to_value(&state).unwrap()));
    assert!(app.find("droid-loops").is_none(), "no pill before the session has a loop: {}", app.tree());
    publish(&app, json!({ "sessions": sessions.published() }));
    let label = "Scheduled loops: 2 loops active \u{b7} every 5m";
    assert!(app.wait_until(|a| a.find(&format!("role:button \"{label}\"")).is_some()), "{}", app.tree());
    assert!(app.tree().contains("\"2 loops active \u{b7} every 5m\""), "{}", app.tree());
    app.click(&format!("role:button \"{label}\""));
    assert!(app.wait_until(|a| a.find("droid-loops-list").is_some()), "{}", app.tree());
    let tree = app.tree();
    assert!(tree.contains("\"SCHEDULED LOOPS\"") && tree.contains("\"2\""), "{tree}");
    assert!(tree.contains("\"check the build\"") && tree.contains("\"every 5m\""), "live first, its prompt's first line: {tree}");
    assert!(tree.contains("\"every 2h \u{b7} paused \u{b7} ran 3\u{d7}\""), "{tree}");
    assert!(tree.find("check the build") < tree.find("tidy the branch"), "{tree}");
    assert!(app.find("droid-loop-resume-cron-b").is_some() && app.find("droid-loop-pause-cron-b").is_none(), "{tree}");

    app.click("droid-loop-pause-cron-a");
    let asked = |window: &Told| -> Vec<serde_json::Value> { said(window, "droid_call").iter().map(|c| serde_json::from_str(c).unwrap()).collect() };
    assert!(app.wait_until(|_| asked(&window).len() == 1), "{:?}", window.borrow());
    let pause = asked(&window)[0].clone();
    assert_eq!((&pause["op"], &pause["chat"], &pause["action"]), (&json!("session_act"), &json!("chat-a"), &json!({ "kind": "pauseLoop", "cronId": "cron-a" })));
    assert!(matches!(super::call(&pause, |p| p == "droid"), Ok(super::Asked::SessionOp(_))), "a session action a plugin may ask");
    // (The bridge holds it busy while it's on its way, as automations_bridge.rs does.)
    let (chat, cron) = super::loops::busy_of(&pause).expect("a loop's action");
    assert!(sessions.loop_busy(&chat, &cron, true));
    publish(&app, json!({ "sessions": sessions.published() }));
    let line = |app: &mut TestApp, id: &str| app.tree().lines().find(|l| l.contains(&format!("#{id}"))).unwrap_or_default().to_string();
    assert!(app.wait_until(|a| line(a, "droid-loop-pause-cron-a").contains("disabled")), "{}", app.tree());
    assert!(line(&mut app, "droid-loop-stop-cron-a").contains("disabled") && !line(&mut app, "droid-loop-stop-cron-b").contains("disabled"), "{}", app.tree());
    assert!(sessions.loop_busy(&chat, &cron, false));
    publish(&app, json!({ "sessions": sessions.published() }));
    assert!(app.wait_until(|a| !line(a, "droid-loop-pause-cron-a").contains("disabled")), "{}", app.tree());

    // Stop, with no confirmation; refused: Factory's toast and the reason.
    app.click("droid-loop-stop-cron-b");
    assert!(app.wait_until(|_| asked(&window).len() == 2), "{:?}", window.borrow());
    assert_eq!(asked(&window)[1]["action"], json!({ "kind": "stopLoop", "cronId": "cron-b" }));
    let toasts = |told: &Told| said(told, "toast").iter().map(|t| serde_json::from_str::<String>(t).unwrap()).collect::<Vec<_>>();
    assert!(app.wait_until(|_| toasts(&told).contains(&"Failed to update loop: Cron not found".to_string())), "{:?}", told.borrow());
    assert_eq!(app.error(), None);
    assert!(said(&told, "problem").is_empty(), "{:?}", told.borrow());
}

/// A Ledger workstream's Migration tab (ledger_pane.luau) in its lead's
/// chat (ui/droid_migration_fixture.luau): its report wanted while it shows
/// (`droid_watch_progress`); each state with no report in its words (Factory's
/// `Wsc`); a ready report's header (the documents, the estimate) and body
/// (`qsc`: History, Now, Active, Up next), an effort opening to its agents
/// and an agent to its session (`Qsc`); then the panel's empty page offering
/// Migration, letter M, only on a Ledger lead's chat.
#[test]
fn the_migration_tab_is_offered_on_a_ledger_lead_and_draws_its_report() {
    let window: Told = Told::default();
    let heard = window.clone();
    let (mut app, told) = page_in("droid_migration_fixture.luau", move |host| {
        let (open, asked) = (heard.clone(), heard.clone());
        host.action("zeron.open", move |v: Value| open.borrow_mut().push(("zeron.open".into(), v.to_json())));
        host.async_action("plugin.droid.droid_call", move |v: Value| {
            let v = value_json(&v);
            asked.borrow_mut().push(("droid_call".into(), v.to_string()));
            let answer = match super::call(&v, |p| p == "droid") {
                Ok(super::Asked::Session { .. }) => Ok(json!({ "chat": "c-9" })),
                Ok(_) => Ok(serde_json::Value::Null),
                Err(e) => Err(e),
            };
            async move { answer.map(|a| json_value(&a)) }
        });
    });
    let ok = |app: &TestApp, told: &Told, at: &str| {
        assert_eq!(app.error(), None, "{at}");
        assert!(said(told, "problem").is_empty(), "{at}: {:?}", told.borrow());
    };
    let parsed = |told: &Told, name: &str| -> Vec<serde_json::Value> { said(told, name).iter().map(|v| serde_json::from_str(v).unwrap()).collect() };
    let rows = |ledger: bool| {
        json!([{ "id": "lead", "chat": "c-lead", "title": "Port billing", "agents": 2, "state": "working", "sessions": ["lead", "a1", "a2"], "ledger": ledger }])
    };
    let shown = |progress: serde_json::Value| json!({ "workstreams": rows(true), "progress": { "lead": progress } });
    ok(&app, &told, "mounted");
    assert!(!app.tree().contains("\"placeholder\""), "the plugin fills its tab: {}", app.tree());

    // Listed, nothing read yet: the report wanted, and loading.
    publish(&app, json!({ "workstreams": rows(true) }));
    assert!(parsed(&told, "droid_watch_progress").contains(&json!({ "workstream": "lead", "on": true })), "{:?}", told.borrow());
    assert!(app.wait_until(|a| a.tree().contains("\"Loading progress…\"")), "{}", app.tree());
    assert!(app.tree().contains("\"Port billing\""), "{}", app.tree());
    ok(&app, &told, "loading");

    // Each state with no report, in its words; an unreadable report with its chip.
    let chip = |kind: &str, path: &str, name: &str, extension: &str| json!({ "kind": kind, "path": path, "name": name, "extension": extension });
    for (state, words) in [
        ("loading", vec!["Loading progress…"]),
        ("unavailable", vec!["Progress isn't available", "Progress is published in the workstream's shared folder, which can't be reached from here."]),
        ("unreadable", vec!["Progress couldn't be read", "progress", ".json"]),
        ("missing", vec!["No progress yet", "This will fill in once the orchestrator publishes its first report."]),
    ] {
        let file = if state == "unreadable" { chip("progress", "ledger/progress.json", "progress", ".json") } else { serde_json::Value::Null };
        publish(&app, shown(json!({ "state": state, "key": state, "working": false, "documents": [], "file": file })));
        let tree = app.tree();
        for w in words {
            assert!(tree.contains(&format!("\"{}", w.chars().take(48).collect::<String>())), "{state}: {w}: {tree}");
        }
        assert!(app.find("droid-ledger-timeline").is_none(), "{state}: {tree}");
        ok(&app, &told, state);
    }

    // Ready: the header and the report's sections.
    let report = |updated: serde_json::Value| {
        shown(json!({
            "state": "ready",
            "key": "r1",
            "working": true,
            "documents": [chip("promise", "ledger/promise.md", "promise", ".md"), chip("plan", "ledger/plan.md", "plan", ".md")],
            "report": {
                "percent": 42,
                "updated": updated,
                "status": "Invoices moving",
                "summary": "Half the **tables** are across.",
                "efforts": [{
                    "id": "e1", "title": "Move invoices", "description": "Copy then verify.", "working": 1, "total": 2,
                    "agents": [
                        { "session": "a1", "name": "Ada", "working": true, "assignment": "Copy the rows" },
                        { "session": "a9", "name": null, "working": false, "assignment": "Check the totals" },
                    ],
                }],
                "remaining": "Switch the readers over.",
                "history": [{ "id": "h1", "title": "Planned the cut-over", "description": "Agreed the order.", "time": "9:05 AM", "full_time": "Nov 16, 2026, 9:05 AM" }],
            },
        }))
    };
    publish(&app, report(json!({ "ago": "5 minutes ago" })));
    assert!(app.wait_until(|a| a.find("droid-ledger-timeline").is_some()), "{}", app.tree());
    let tree = app.tree();
    for text in [
        "Port billing", "promise", "plan", ".md", "Planned the cut-over", "9:05 AM", "Now", "Updated 5 minutes ago", "Invoices moving", "Active",
        "Move invoices", "1 working", "Up next", "Switch the readers over.",
    ] {
        assert!(tree.contains(&format!("\"{text}\"")), "{text}: {tree}");
    }
    assert!(tree.contains("tables"), "the summary's prose: {tree}");
    assert!(app.find("droid-ledger-estimate").is_some(), "the estimate's meter: {tree}");
    assert!(app.find("role:button \"About the progress estimate\"").is_some(), "{tree}");
    // History before Now, Now before Up next (`qsc`).
    let at = |t: &str| tree.find(&format!("\"{t}\"")).unwrap();
    assert!(at("Planned the cut-over") < at("Now") && at("Now") < at("Up next"), "{tree}");
    // Closed until pressed: an entry's description, an effort's agents.
    assert!(!tree.contains("Agreed the order.") && !tree.contains("\"Ada\""), "{tree}");
    ok(&app, &told, "ready");

    // The clock moves only "Updated …".
    publish(&app, report(json!({ "just_now": true })));
    assert!(app.wait_until(|a| a.tree().contains("\"Updated just now\"")), "{}", app.tree());
    ok(&app, &told, "clock");

    app.click("role:button \"Details for Planned the cut-over\"");
    assert!(app.wait_until(|a| a.tree().contains("Agreed the order.")), "{}", app.tree());
    app.click("role:button \"Details for Move invoices\"");
    assert!(app.wait_until(|a| a.tree().contains("\"Ada\"")), "{}", app.tree());
    let tree = app.tree();
    for text in ["Copy then verify.", "Working", "Agent unavailable", "Idle"] {
        assert!(tree.contains(&format!("\"{text}\"")), "{text}: {tree}");
    }
    // An agent's assignment on hover (`Qsc`'s tooltip, shown by `Gn`'s
    // wrapper): an unavailable agent's disabled row too (R26 item 21).
    assert!(!tree.contains("Check the totals"), "{tree}");
    app.hover("role:button \"Open agent session: Agent unavailable, Idle\"");
    assert!(app.wait_until(|a| a.tree().contains("Check the totals")), "the unavailable agent's assignment: {}", app.tree());
    app.hover("role:button \"Open agent session: Ada, Working\"");
    assert!(app.wait_until(|a| a.tree().contains("Copy the rows")), "Ada's assignment: {}", app.tree());
    ok(&app, &told, "opened");
    // An agent opens its session (`Asked::Session`), the chat answered opened.
    app.frames(20);
    app.click("role:button \"Open agent session: Ada, Working\"");
    assert!(app.wait_until(|_| !said(&window, "zeron.open").is_empty()), "{:?}", window.borrow());
    let asked: Vec<serde_json::Value> = parsed(&window, "droid_call").into_iter().filter(|a| a["op"] == "automation_open_session").collect();
    assert_eq!(asked.len(), 1, "{:?}", window.borrow());
    assert_eq!((&asked[0]["session"], &asked[0]["title"]), (&json!("a1"), &json!("Ada")));
    assert_eq!(parsed(&window, "zeron.open"), vec![json!({ "session": "c-9" })]);
    ok(&app, &told, "open agent");

    // The panel's empty page: the tab gone, its report no longer wanted;
    // Migration offered before Automations on a Ledger lead's chat.
    app.host.set_state("droid_migration_fixture.mode", Value::from("empty")).unwrap();
    assert!(app.wait_until(|a| a.find("#droid-open-migration").is_some()), "{}", app.tree());
    assert!(app.wait_until(|_| parsed(&told, "droid_watch_progress").last() == Some(&json!({ "workstream": "lead", "on": false }))), "{:?}", told.borrow());
    let tree = app.tree();
    assert!(tree.find("droid-open-migration").unwrap() < tree.find("droid-open-automations").unwrap(), "{tree}");
    assert!(tree.contains("\"M\""), "its letter: {tree}");
    app.click("#droid-open-migration");
    assert!(app.wait_until(|_| !said(&told, "open_tab").is_empty()), "{:?}", told.borrow());
    let tab = parsed(&told, "open_tab").remove(0);
    assert_eq!(
        (tab["kind"].as_str(), tab["title"].as_str(), tab["icon"].as_str(), tab["data"]["chat"].as_str(), tab["data"]["key"].as_str()),
        (Some("droid-migration"), Some("Migration"), Some("checklist"), Some("c-lead"), Some("droid-migration:c-lead")),
        "{tab}"
    );
    assert!(super::super::surfaces::tab(&tab).is_ok(), "the host refuses it: {tab}");
    // Its letter, M, as the home hears it.
    app.host.set_state("droid_migration_fixture.panel_key", json_value(&json!({ "key": "m", "n": 1 }))).unwrap();
    assert!(app.wait_until(|_| parsed(&told, "open_tab").len() == 2), "{:?}", told.borrow());
    assert_eq!(parsed(&told, "open_tab")[1]["kind"], "droid-migration");
    ok(&app, &told, "offered");

    // Not a Ledger workstream: Automations only, and M opens nothing.
    publish(&app, json!({ "workstreams": rows(false) }));
    assert!(app.wait_until(|a| a.find("#droid-open-migration").is_none()), "{}", app.tree());
    assert!(app.find("#droid-open-automations").is_some(), "{}", app.tree());
    app.host.set_state("droid_migration_fixture.panel_key", json_value(&json!({ "key": "M", "n": 2 }))).unwrap();
    app.frames(10);
    assert_eq!(parsed(&told, "open_tab").len(), 2, "not offered: {:?}", told.borrow());
    ok(&app, &told, "not a ledger");
}

/// The Migration tab's Factory details (the user's answers to B12's
/// questions, 2026-11-16): the view held on the newest History entry until
/// the person scrolls (`qsc`'s effect, R:558430-558458); a pull request's
/// link as a pill of the name the proxy gives it (`ledger::pull_requests`:
/// GitHub's `#N`, GitLab's `!N`), any other link left as words (`K_e`).
#[test]
fn the_migration_tab_holds_the_newest_entry_and_draws_pull_requests_as_pills() {
    let (mut app, told) = page_in("droid_migration_fixture.luau", |_| {});
    let rows = json!([{ "id": "lead", "chat": "c-lead", "title": "Port billing", "agents": 0, "state": "working", "sessions": ["lead"], "ledger": true }]);
    // (Room enough under the newest entry for it to reach the view's top:
    // with less, the view stops at its end, as Factory's `scrollTop` does.)
    let more: String = (1..=40).map(|i| format!("

Then part {i}.")).collect();
    let report = |entries: usize| {
        let history: Vec<serde_json::Value> = (1..=entries)
            .map(|i| json!({ "id": format!("h{i}"), "title": format!("Step {i} done"), "description": "", "time": "9:05 AM", "full_time": "Nov 16, 2026, 9:05 AM" }))
            .collect();
        json!({ "workstreams": rows, "progress": { "lead": {
            "state": "ready", "key": format!("r{entries}"), "working": false, "documents": [],
            "report": {
                "percent": 10, "updated": { "just_now": true }, "status": "Moving",
                "summary": "Opened [the PR](https://github.com/Factory-AI/factory/pull/0123) and read [the docs](https://example.com/docs).",
                "efforts": [], "remaining": format!("Merge [it](https://gitlab.com/g/sub/proj/-/merge_requests/7).{more}"),
                "history": history,
                "pull_requests": { "https://github.com/Factory-AI/factory/pull/0123": "Factory-AI/factory#123", "https://gitlab.com/g/sub/proj/-/merge_requests/7": "g/sub/proj!7" },
            },
        } } })
    };
    publish(&app, report(30));
    assert!(app.wait_until(|a| a.find("#droid-ledger-history-h30").is_some()), "{}", app.tree());
    app.frames(10);
    assert_eq!(app.error(), None);
    assert!(said(&told, "problem").is_empty(), "{:?}", told.borrow());

    // Pills for the pull requests; the other link stays its words.
    let tree = app.tree();
    for text in ["Factory-AI/factory#123", "g/sub/proj!7", "the docs"] {
        assert!(tree.contains(text), "{text}: {tree}");
    }
    assert!(!tree.contains("the PR"), "the PR's words give way to its pill: {tree}");

    // Held: the newest entry at the view's top, the older ones above it.
    let top = |app: &mut TestApp| app.bounds("#droid-ledger-scroll").y;
    let newest = |app: &mut TestApp, id: &str| app.bounds(&format!("#droid-ledger-history-{id}")).y;
    let view = top(&mut app);
    assert!((newest(&mut app, "h30") - view).abs() <= 2.0, "h30 at {} under a view at {view}", newest(&mut app, "h30"));
    assert!(newest(&mut app, "h1") < view, "the older entries scrolled out above");

    // A new entry: held on it.
    publish(&app, report(31));
    assert!(app.wait_until(|a| a.find("#droid-ledger-history-h31").is_some()), "{}", app.tree());
    app.frames(10);
    assert!((newest(&mut app, "h31") - top(&mut app)).abs() <= 2.0, "held on h31");

    // Scrolled up: let go, a new entry no longer pulls the view.
    app.scroll("#droid-ledger-scroll", -200.0);
    app.frames(10);
    let before = newest(&mut app, "h31");
    publish(&app, report(32));
    assert!(app.wait_until(|a| a.find("#droid-ledger-history-h32").is_some()), "{}", app.tree());
    app.frames(10);
    assert!((newest(&mut app, "h32") - top(&mut app)).abs() > 2.0, "no longer held");
    assert!((newest(&mut app, "h31") - before).abs() <= 2.0, "the view stayed where it was scrolled");
    assert_eq!(app.error(), None);
}

/// Droid's status line while a prompt still waits for its first reply (a
/// model request retried before anything streams): the transcript's waiting
/// line draws what's said in the working word's place. It called
/// `turn_line` before the local was declared, so a retry before the first
/// reply threw "attempt to call a nil value" (the round's in-app check,
/// 2026-11-16, `ui/ds/transcript.luau` `waiting_line`).
#[test]
fn the_status_line_shows_while_a_prompt_waits_for_its_reply() {
    let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("ui/turn_word_waiting_fixture.luau");
    let mut app = TestApp::new(|runtime| {
        let host = ScriptHost::new(runtime, path);
        let waiting = json!([{ "id": "m1", "role": "user", "text": "MODEL_RETRY now", "waiting": "waiting", "here": true }]);
        host.shared("transcript_messages", json_value(&waiting));
        host
    });
    app.ui.scene.borrow_mut().resize(900., 900.);
    app.frames(20);
    assert_eq!(app.error(), None, "{}", app.tree());
    let retrying = zeron_proto::droid_status_line::StatusLine::Retrying { attempt: 2 }.text();
    app.host.shared("turn_word", Value::Nil).set(json_value(&json!({ "text": retrying, "spinner": true })));
    app.frames(20);
    assert_eq!(app.error(), None, "{}", app.tree());
    assert!(app.tree().contains("Retrying the model request"), "{}", app.tree());
}

/// The Plan tab (plan_pane.luau, plan_bar.luau) in a chat's panel
/// (ui/droid_plan_fixture.luau), as Factory's review panel (`ZJl`, `Plu`):
/// a waiting spec's header, plan and approval bar (`GJl`: the autonomy
/// button stepping through the offered levels, Keep iterating, Approve Spec
/// with This chat / New chat); approving in a new chat answers the request
/// at the level chosen, closes the tab (H6) and opens the chat answered; a
/// new chat that couldn't start is said (`E0`); a mission's bar (no autonomy,
/// Request changes needing a comment); an answered call read back from its
/// journal (row 140), read-only; and the transcript opening the tab once a
/// request (`beu`).
#[test]
fn the_plan_tab_shows_a_review_and_answers_it_as_factorys_panel_does() {
    let window: Told = Told::default();
    let heard = window.clone();
    let (mut app, told) = page_in("droid_plan_fixture.luau", move |host| {
        let (open, asked, focus) = (heard.clone(), heard.clone(), heard.clone());
        host.action("zeron.open", move |v: Value| open.borrow_mut().push(("zeron.open".into(), v.to_json())));
        host.action("zeron.compose.focus", move |v: Value| focus.borrow_mut().push(("focus".into(), v.to_json())));
        host.async_action("plugin.droid.droid_call", move |v: Value| {
            let v = value_json(&v);
            asked.borrow_mut().push(("droid_call".into(), v.to_string()));
            let answer = match (v["op"].as_str(), v["request"].as_str()) {
                (Some("review_input"), _) => Ok(json!({ "kind": "spec", "plan": "# Old plan\n\nDone before.", "title": "Old spec" })),
                (Some("review_answer"), Some("r4")) => Err("Failed to continue the spec in a new chat".to_string()),
                (Some("review_answer"), _) if v["new_chat"] == json!(true) => Ok(json!({ "chat": "c-next" })),
                _ => Ok(serde_json::Value::Null),
            };
            async move { answer.map(|a| json_value(&a)) }
        });
    });
    let ok = |app: &TestApp, told: &Told, at: &str| {
        assert_eq!(app.error(), None, "{at}");
        assert!(said(told, "problem").is_empty(), "{at}: {:?}", told.borrow());
    };
    let parsed = |told: &Told, name: &str| -> Vec<serde_json::Value> { said(told, name).iter().map(|v| serde_json::from_str(v).unwrap()).collect() };
    let answers = |window: &Told| -> Vec<serde_json::Value> { parsed(window, "droid_call").into_iter().filter(|a| a["op"] == "review_answer").collect() };
    let closed = |told: &Told| -> Vec<serde_json::Value> { parsed(told, "close_tab").into_iter().map(|t| t["key"].clone()).collect() };
    let spec = |request: &str| {
        json!({ "reviews": { "c-spec": {
            "kind": "spec", "plan": "# The plan\n\nBuild the **parser** first.", "title": "Ship the parser", "request": request, "tool": "t-1",
            "levels": ["off", "low", "medium"], "handoff": true, "default_level": "medium", "savings": 40,
        } } })
    };
    // (The panel here only hears `close_tab`: the closed tab mounted afresh
    // once the next request waits, as the opener's `open_tab` would.)
    let remount = |app: &TestApp, n: &str| {
        app.host.set_state("droid_plan_fixture.mount", Value::from(n)).unwrap();
        app.frames(5);
    };
    ok(&app, &told, "mounted");
    assert!(!app.tree().contains("\"placeholder\""), "the plugin fills its tab: {}", app.tree());
    assert_eq!(said(&told, "droid_watch_reviews"), vec!["true".to_string()], "{:?}", told.borrow());

    // A waiting spec: the header, the plan, the approval bar.
    publish(&app, spec("r1"));
    assert!(app.wait_until(|a| a.find("droid-plan-approval").is_some()), "{}", app.tree());
    let tree = app.tree();
    for text in ["Ship the parser", "The plan", "Keep iterating", "Approve Spec", "Autonomy: Medium"] {
        assert!(tree.contains(&format!("\"{text}\"")), "{text}: {tree}");
    }
    assert!(tree.contains("parser"), "the plan's prose: {tree}");
    assert!(app.find("droid-plan-download").is_some() && app.find("droid-plan-close").is_some(), "{tree}");
    // One approve button (`zJl`, R:539898), its menu's anchor drawn once
    // (R26 item 4 saw two stacked).
    assert_eq!(tree.matches("#droid-plan-approve ").count(), 1, "{tree}");
    ok(&app, &told, "waiting");

    // The autonomy button steps through the offered levels, round.
    app.click("droid-plan-autonomy");
    assert!(app.wait_until(|a| a.tree().contains("\"Autonomy: Off\"")), "{}", app.tree());
    app.click("droid-plan-autonomy");
    assert!(app.wait_until(|a| a.tree().contains("\"Autonomy: Low\"")), "{}", app.tree());

    // Approve opens This chat / New chat; New chat answers at Low, closes
    // the tab and opens the chat answered.
    app.click("droid-plan-approve");
    assert!(app.wait_until(|a| a.tree().contains("\"Start fresh with only the approved spec\"")), "{}", app.tree());
    assert!(app.tree().contains("\"(40% context savings)\""), "{}", app.tree());
    assert_eq!(app.tree().matches("#droid-plan-approve ").count(), 1, "the menu open: {}", app.tree());
    if let Err(e) = app.target("\"New chat\"") {
        panic!("{e}: {}", app.tree());
    }
    app.click("\"New chat\"");
    assert!(app.wait_until(|_| !said(&window, "zeron.open").is_empty()), "{:?} {}", window.borrow(), app.tree());
    let asked = answers(&window);
    assert_eq!(asked.len(), 1, "{:?}", window.borrow());
    assert_eq!(
        (&asked[0]["chat"], &asked[0]["request"], &asked[0]["level"], &asked[0]["new_chat"], &asked[0]["comments"]),
        (&json!("c-spec"), &json!("r1"), &json!("low"), &json!(true), &json!([]))
    );
    assert_eq!(closed(&told), vec![json!("plan:c-spec")]);
    assert_eq!(parsed(&window, "zeron.open"), vec![json!({ "session": "c-next" })]);
    ok(&app, &told, "approved");

    // The next request: Keep iterating sends the review back, no comments.
    publish(&app, spec("r3"));
    remount(&app, "1");
    assert!(app.wait_until(|a| a.find("droid-plan-approval").is_some()), "{}", app.tree());
    assert!(app.tree().contains("\"Autonomy: Medium\""), "a new review starts clean: {}", app.tree());
    app.click("droid-plan-reject");
    assert!(app.wait_until(|_| answers(&window).len() == 2), "{:?}", window.borrow());
    let asked = answers(&window);
    assert_eq!((&asked[1]["request"], &asked[1]["outcome"], &asked[1]["comments"]), (&json!("r3"), &json!("cancel"), &json!([])));
    assert!(app.wait_until(|_| closed(&told).len() == 2), "{:?}", told.borrow());
    // (`Plu`: sent back, the composer takes the keys, R:900984-900987.)
    assert_eq!(said(&window, "focus").len(), 1, "{:?}", window.borrow());
    ok(&app, &told, "sent back");

    // A new chat that couldn't start: said, and the tab closed.
    publish(&app, spec("r4"));
    remount(&app, "2");
    assert!(app.wait_until(|a| a.find("droid-plan-approval").is_some()), "{}", app.tree());
    app.click("droid-plan-approve");
    assert!(app.wait_until(|a| a.find("\"New chat\"").is_some()), "{}", app.tree());
    app.click("\"New chat\"");
    assert!(app.wait_until(|_| !said(&told, "toast").is_empty()), "{:?}", told.borrow());
    assert!(said(&told, "toast")[0].contains("Failed to continue the spec in a new chat"), "{:?}", told.borrow());
    assert!(app.wait_until(|_| closed(&told).len() == 3), "{:?}", told.borrow());
    ok(&app, &told, "handoff failed");

    // A mission: no autonomy button; Request changes waits for a comment.
    app.host.set_state("droid_plan_fixture.mode", Value::from("mission")).unwrap();
    app.frames(5);
    publish(
        &app,
        json!({ "reviews": { "c-mission": {
            "kind": "mission", "plan": "## Milestones\n\n1. Move invoices", "title": "Port billing", "request": "r2", "tool": "m-1",
            "levels": ["off", "low", "medium", "high"], "handoff": false, "default_level": "high",
        } } }),
    );
    assert!(app.wait_until(|a| a.find("droid-plan-approval").is_some()), "{}", app.tree());
    let tree = app.tree();
    for text in ["Port billing", "Milestones", "Request changes", "Approve Mission"] {
        assert!(tree.contains(&format!("\"{text}\"")), "{text}: {tree}");
    }
    assert!(app.find("droid-plan-autonomy").is_none(), "{tree}");
    assert_eq!(tree.matches("#droid-plan-approve ").count(), 1, "{tree}");
    // Off, it says why on hover (`HJl`'s `Gn`, R:539849-539897; R28 B3).
    assert!(!tree.contains("Add an inline comment"), "{tree}");
    app.hover("droid-plan-reject");
    assert!(app.wait_until(|a| a.tree().contains("Add an inline comment to request changes")), "{}", app.tree());
    app.click("droid-plan-reject");
    app.frames(10);
    assert_eq!(answers(&window).len(), 3, "a mission sent back needs a comment: {:?}", window.borrow());
    app.click("droid-plan-approve");
    assert!(app.wait_until(|_| answers(&window).len() == 4), "{:?}", window.borrow());
    let asked = answers(&window);
    assert_eq!((&asked[3]["chat"], &asked[3]["request"], &asked[3]["new_chat"]), (&json!("c-mission"), &json!("r2"), &json!(false)));
    assert!(app.wait_until(|_| closed(&told).last() == Some(&json!("plan:c-mission"))), "{:?}", told.borrow());
    ok(&app, &told, "mission");

    // An answered call: its plan read back from the journal, read-only;
    // Close closes it.
    app.host.set_state("droid_plan_fixture.mode", Value::from("answered")).unwrap();
    assert!(app.wait_until(|a| a.tree().contains("\"Old spec\"")), "{}", app.tree());
    // (The tabs before, still mounted here after their `close_tab`, read
    // theirs too once their review left: only this one's is looked at.)
    let read: Vec<serde_json::Value> = parsed(&window, "droid_call").into_iter().filter(|a| a["op"] == "review_input" && a["chat"] == "c-old").collect();
    assert_eq!(read, vec![json!({ "op": "review_input", "chat": "c-old", "tool": "t-old" })]);
    assert!(app.tree().contains("\"Old plan\""), "{}", app.tree());
    assert!(app.find("droid-plan-approval").is_none(), "read-only: {}", app.tree());
    app.click("droid-plan-close");
    assert!(app.wait_until(|_| closed(&told).last() == Some(&json!("plan:c-old"))), "{:?}", told.borrow());
    ok(&app, &told, "answered");

    // The transcript opens the tab as a request comes, once a request.
    app.host.set_state("droid_plan_fixture.mode", Value::from("transcript")).unwrap();
    app.frames(5);
    let fresh = |request: &str| json!({ "reviews": { "c-new": { "kind": "spec", "plan": "x", "title": "Fresh", "request": request, "tool": "t-9", "levels": [], "handoff": false } } });
    publish(&app, fresh("r9"));
    assert!(app.wait_until(|_| !said(&told, "open_tab").is_empty()), "{:?}", told.borrow());
    assert_eq!(
        parsed(&told, "open_tab"),
        vec![json!({
            "session": "c-new", "kind": "droid-plan", "title": "Plan", "icon": "document", "replace": true,
            "data": { "chat": "c-new", "key": "plan:c-new", "tool": "t-9", "kind": "spec", "title": "Fresh", "pending": true },
        })]
    );
    publish(&app, fresh("r9"));
    app.frames(10);
    assert_eq!(parsed(&told, "open_tab").len(), 1, "once a request: {:?}", told.borrow());
    publish(&app, fresh("r10"));
    assert!(app.wait_until(|_| parsed(&told, "open_tab").len() == 2), "{:?}", told.borrow());
    ok(&app, &told, "opened");
}

/// The Plan tab's comments (plan_comments.luau), as Factory's spec reviewer
/// (`Qco`, R:435560-436060) in Zeron's form (layout B): text selected in the
/// plan (the host lending where its ends are, src/selection_ends.rs, H3)
/// shows "Add comment"; it opens a draft under the paragraph, Escape drops
/// it, Enter saves it as a card under the paragraph (the words marked,
/// `@ds/markdown`'s marks, H4); a card's Delete takes it away; an approval
/// carries the comments; a sent-back review sends them as a message of
/// their own and gives the composer the keys (row 142). And the plan's
/// pictures (row 143): a file read through the proxy, asked again after a
/// connection that failed, a web address never read.
#[test]
fn the_plan_tabs_comments_mark_the_text_selected_and_go_with_the_answer() {
    use std::cell::Cell;
    let window: Told = Told::default();
    let heard = window.clone();
    let failed_once = Rc::new(Cell::new(false));
    let (mut app, told) = page_in("droid_plan_fixture.luau", move |host| {
        let (focus, asked, failed_once, fetched) = (heard.clone(), heard.clone(), failed_once.clone(), heard.clone());
        host.action("zeron.compose.focus", move |v: Value| focus.borrow_mut().push(("focus".into(), v.to_json())));
        // (The network as a test has it: none, a picture from the web
        // answered 404 at once.)
        host.fetcher(move |request: zgx_script::Request| {
            fetched.borrow_mut().push(("fetch".into(), request.url.clone()));
            async move { Ok(zgx_script::Response { status: 404, headers: Vec::new(), body: Vec::new() }) }
        });
        host.async_action("plugin.droid.droid_call", move |v: Value| {
            let v = value_json(&v);
            asked.borrow_mut().push(("droid_call".into(), v.to_string()));
            let answer = match v["op"].as_str() {
                // (The first read's connection fails; the next is answered.)
                Some("review_picture") if !failed_once.replace(true) => Err("connection closed".to_string()),
                Some("review_picture") => Ok(json!({ "error": "ENOENT" })),
                _ => Ok(serde_json::Value::Null),
            };
            async move { answer.map(|a| json_value(&a)) }
        });
    });
    crate::selection_ends::install(&app.host, app.ui.downgrade(), app.handle.clone());
    let ok = |app: &TestApp, told: &Told, at: &str| {
        assert_eq!(app.error(), None, "{at}");
        assert!(said(told, "problem").is_empty(), "{at}: {:?}", told.borrow());
    };
    let calls = |window: &Told, op: &str| -> Vec<serde_json::Value> {
        said(window, "droid_call").iter().map(|v| serde_json::from_str::<serde_json::Value>(v).unwrap()).filter(|a| a["op"] == op).collect()
    };
    let spec = |request: &str, plan: &str| {
        json!({ "reviews": { "c-spec": {
            "kind": "spec", "plan": plan, "title": "Ship the parser", "request": request, "tool": "t-1",
            "levels": ["off", "low", "medium"], "handoff": false, "default_level": "medium",
        } } })
    };
    // A press let go after dragging across run `id`'s words, as a person
    // selects them.
    let select = |app: &mut TestApp, id: &str| {
        app.frames(5);
        let node = app.handle.find(id).unwrap_or_else(|| panic!("no run {id}: {}", app.tree()));
        let b = app.ui.scene.borrow().bounds(node);
        zgx_script::driver::drag_between(&mut app.ui, (b.x + 1., b.y + b.height / 2.), (b.x + b.width - 1., b.y + b.height / 2.));
        app.frames(10);
    };
    let typed = |app: &mut TestApp, text: &str| {
        app.ui.dispatch(zgx::input::InputEvent::Text(text.into()));
        app.frames(5);
    };
    ok(&app, &told, "mounted");

    publish(&app, spec("r1", "# The plan\n\nBuild the parser first."));
    assert!(app.wait_until(|a| a.find("droid-plan-approval").is_some()), "{}", app.tree());
    // Each run of the plan's words is named for the selection (H4).
    assert!(app.handle.find("droid-plan-1:1.1").is_some() && app.handle.find("droid-plan-1:2.1").is_some(), "{}", app.tree());

    // Selected: "Add comment"; Escape drops the draft.
    select(&mut app, "droid-plan-1:2.1");
    assert!(app.wait_until(|a| a.find("droid-plan-add-comment").is_some()), "the bar over the selection: {}", app.tree());
    app.click("droid-plan-add-comment");
    assert!(app.wait_until(|a| a.find("droid-plan-draft-save").is_some()), "the draft: {}", app.tree());
    assert!(app.find("droid-plan-add-comment").is_none(), "no bar while drafting: {}", app.tree());
    app.key(zgx::input::Key::Escape);
    assert!(app.wait_until(|a| a.find("droid-plan-draft-save").is_none()), "{}", app.tree());

    // Again; Enter saves it as a card under the paragraph.
    select(&mut app, "droid-plan-1:2.1");
    assert!(app.wait_until(|a| a.find("droid-plan-add-comment").is_some()), "{}", app.tree());
    app.click("droid-plan-add-comment");
    assert!(app.wait_until(|a| a.find("droid-plan-draft-save").is_some()), "{}", app.tree());
    typed(&mut app, "Do it first");
    app.key(zgx::input::Key::Enter);
    assert!(app.wait_until(|a| a.find("droid-plan-comment-c1").is_some()), "the card: {}", app.tree());
    assert!(app.find("droid-plan-draft-save").is_none(), "{}", app.tree());
    let card = app.bounds("droid-plan-comment-c1");
    let words = app.ui.scene.borrow().bounds(app.handle.find("droid-plan-1:2.1").expect("the run, named still"));
    assert!(card.y >= words.y + words.height - 1., "under the paragraph: {card:?} {words:?}");

    // A second, deleted.
    select(&mut app, "droid-plan-1:1.1");
    assert!(app.wait_until(|a| a.find("droid-plan-add-comment").is_some()), "{}", app.tree());
    app.click("droid-plan-add-comment");
    assert!(app.wait_until(|a| a.find("droid-plan-draft-save").is_some()), "{}", app.tree());
    typed(&mut app, "Rename");
    app.click("droid-plan-draft-save");
    assert!(app.wait_until(|a| a.find("droid-plan-comment-c2").is_some()), "{}", app.tree());
    app.hover("droid-plan-comment-c2");
    // (Its Delete fades in, 120 ms.)
    app.frames(15);
    assert!(app.opacity("droid-plan-comment-delete-c2") > 0.99, "shown under the pointer");
    app.click("droid-plan-comment-delete-c2");
    assert!(app.wait_until(|a| a.find("droid-plan-comment-c2").is_none()), "{}", app.tree());
    ok(&app, &told, "commented");

    // Approved, the comment goes with the answer.
    app.click("droid-plan-approve");
    assert!(app.wait_until(|_| calls(&window, "review_answer").len() == 1), "{:?}", window.borrow());
    let comments = &calls(&window, "review_answer")[0]["comments"];
    assert_eq!(comments.as_array().map(Vec::len), Some(1), "{comments}");
    assert_eq!((&comments[0]["anchor"], &comments[0]["body"]), (&json!("Build the parser first."), &json!("Do it first")), "{comments}");
    assert!(said(&window, "focus").is_empty(), "approved: the composer keeps what it had");
    ok(&app, &told, "approved");

    // The next review, with a picture of a file and one from the web: sent
    // back with a comment, the comment goes as a message of its own, and
    // the composer takes the keys.
    let plan = "Steps.\n\n![Shot](file:///C:/repo/docs/shot%20one.png)\n\n![Web](https://example.com/a.png)";
    publish(&app, spec("r2", plan));
    app.host.set_state("droid_plan_fixture.mount", Value::from("1")).unwrap();
    app.frames(5);
    assert!(app.wait_until(|a| a.find("droid-plan-approval").is_some()), "{}", app.tree());
    assert!(app.wait_until(|_| calls(&window, "review_picture").len() == 2), "read again after the connection failed: {:?}", window.borrow());
    let pictures = calls(&window, "review_picture");
    assert!(pictures.iter().all(|p| p["chat"] == "c-spec" && p["path"] == "C:/repo/docs/shot one.png"), "{pictures:?}");
    app.frames(20);
    assert_eq!(calls(&window, "review_picture").len(), 2, "Droid's answer isn't asked again, nor the web's: {:?}", window.borrow());
    assert_eq!(said(&window, "fetch"), vec!["https://example.com/a.png".to_string()], "the web's drawn as it is: {:?}", window.borrow());

    select(&mut app, "droid-plan-2:1.1");
    assert!(app.wait_until(|a| a.find("droid-plan-add-comment").is_some()), "{}", app.tree());
    app.click("droid-plan-add-comment");
    assert!(app.wait_until(|a| a.find("droid-plan-draft-save").is_some()), "{}", app.tree());
    typed(&mut app, "More steps");
    app.keys("cmd+Enter");
    assert!(app.wait_until(|a| a.find("droid-plan-comment-c1").is_some()), "{}", app.tree());
    app.click("droid-plan-reject");
    assert!(app.wait_until(|_| !calls(&window, "review_retry").is_empty()), "{:?} {}", window.borrow(), app.tree());
    let answered = calls(&window, "review_answer");
    assert_eq!((&answered[1]["outcome"], &answered[1]["comments"]), (&json!("cancel"), &json!([])), "{answered:?}");
    let retried = &calls(&window, "review_retry")[0];
    assert_eq!((&retried["comments"][0]["anchor"], &retried["comments"][0]["body"]), (&json!("Steps."), &json!("More steps")), "{retried}");
    assert!(app.wait_until(|_| !said(&window, "focus").is_empty()), "the composer takes the keys: {:?}", window.borrow());
    ok(&app, &told, "sent back");
}


/// A Droid chat's typed commands as they finish (plugins-builtin/droid/
/// session_commands.luau): each event the proxy publishes on a chat acted on
/// once (a toast in deviation 43's or Factory's words, the handoff's chat
/// opened, `/create-skill`'s dialog with its text), none of those published
/// before the plugin first heard the chat; a handoff's chat says what it
/// continues; and the context breakdown offered on the Droid chats shown,
/// a click on the ring running it (a menu call), drawn as the proxy shapes
/// it (`context_breakdown::shaped`).
#[test]
fn session_commands_act_once_and_open_their_dialogs() {
    let window: Told = Told::default();
    let heard = window.clone();
    let (mut app, told) = page_in("droid_status_line_fixture.luau", move |host| {
        for name in ["zeron.open", "plugin.droid.droid_turn_word"] {
            let (heard, key) = (heard.clone(), name.to_string());
            host.action(name, move |v: Value| heard.borrow_mut().push((key.clone(), v.to_json())));
        }
        let asks = heard.clone();
        host.async_action("plugin.droid.droid_call", move |asked: Value| {
            let asked = value_json(&asked);
            asks.borrow_mut().push(("droid_call".into(), asked.to_string()));
            let skills: Vec<serde_json::Value> = (1..=7).map(|n| json!({ "name": format!("skill-{n}"), "location": "personal", "tokens": n * 100 })).collect();
            let answer = match super::call(&asked, |p| p == "droid") {
                Ok(super::Asked::SessionOp(super::session_actions::Op::Breakdown { .. })) => Ok(super::context_breakdown::shaped(&json!({
                    "modelDisplayName": "Opus", "contextBudget": 200000, "usedTokens": 50000, "freeTokens": 150000,
                    "categories": [{ "name": "System prompt", "tokens": 20000, "colorKey": "systemPrompt" }, { "name": "Messages", "tokens": 30000, "colorKey": "messages" }],
                    "skills": skills,
                    "mcpServers": [{ "name": "github", "toolCount": 12, "tokens": 4000 }],
                    "droids": [],
                }))),
                Ok(super::Asked::SessionOp(super::session_actions::Op::CreateSkill { .. })) => Ok(json!({ "chat": "c-skill" })),
                Ok(super::Asked::SessionOp(super::session_actions::Op::Act { chat, action })) if action["kind"] == "markdown" => {
                    if chat == "chat-a" { Ok(json!({ "markdown": "## User" })) } else { Err("Session file not found".to_string()) }
                }
                Ok(other) => Err(format!("{other:?}")),
                Err(e) => Err(e),
            };
            async move { answer.map(|v| json_value(&v)) }
        });
    });
    let toasts = |told: &Told| said(told, "toast").iter().map(|t| serde_json::from_str::<String>(t).unwrap()).collect::<Vec<_>>();

    // Heard first with an event already there (told before a reload): kept.
    publish(&app, json!({ "sessions": { "chat-a": { "events": [{ "id": 1, "kind": "compressed", "removed": 9 }] }, "chat-b": {} } }));
    assert!(toasts(&told).is_empty(), "{:?}", told.borrow());

    // Then each new one, once.
    let events = json!([
        { "id": 1, "kind": "compressed", "removed": 9 },
        { "id": 2, "kind": "compressed", "removed": 3 },
        { "id": 3, "kind": "compressed", "removed": 0 },
        { "id": 4, "kind": "failed", "name": "handoff", "error": "boom" },
        { "id": 5, "kind": "handoff", "chat": "c-new" },
    ]);
    publish(&app, json!({ "sessions": { "chat-a": { "events": events }, "chat-b": {} } }));
    publish(&app, json!({ "sessions": { "chat-a": { "events": events, "status": { "key": "compressing", "spins": true } }, "chat-b": {} } }));
    assert_eq!(toasts(&told), ["Compressed 3 messages into a summary", "Nothing to compress yet", "Failed to hand off session: boom"]);
    assert_eq!(said(&window, "zeron.open"), [json!({ "session": "c-new" }).to_string()]);

    // A handoff's chat: Factory's note, its link opening the source.
    publish(&app, json!({ "sessions": { "chat-a": { "events": events }, "chat-b": { "continues": { "chat": "chat-a", "title": "Parser" } } } }));
    let tree = app.tree();
    assert!(tree.contains("This session is a continuation from a compressed session:") && tree.contains("Parser"), "{tree}");
    // Its link takes the click where the chat page lays it out (over the
    // transcript, in its flow): beside the hooked column it lay under it.
    app.click("#droid-continues >> \"Parser\"");
    app.frames(3);
    assert_eq!(said(&window, "zeron.open")[1], json!({ "session": "chat-a" }).to_string(), "{:?}", window.borrow());

    // `/create-skill`: its dialog, the text trimmed; Start opens the new chat.
    let mut more = events.as_array().unwrap().clone();
    more.push(json!({ "id": 6, "kind": "create_skill", "text": "  Triage CI  " }));
    publish(&app, json!({ "sessions": { "chat-a": { "events": more }, "chat-b": {} } }));
    assert!(app.wait_until(|a| a.find("droid-create-skill").is_some()), "{}", app.tree());
    assert!(app.tree().contains("Workflow to capture"), "{}", app.tree());
    app.click("role:button \"Start skill creation\"");
    assert!(app.wait_until(|_| said(&window, "zeron.open").len() == 3), "{:?}", window.borrow());
    let asked: serde_json::Value = serde_json::from_str(&said(&window, "droid_call")[0]).unwrap();
    assert_eq!((&asked["op"], &asked["chat"], &asked["description"]), (&json!("create_skill"), &json!("chat-a"), &json!("Triage CI")));
    assert_eq!(said(&window, "zeron.open")[2], json!({ "session": "c-skill" }).to_string());
    assert!(app.wait_until(|a| a.find("droid-create-skill").is_none()), "closed: {}", app.tree());

    // The breakdown: offered on the Droid chats shown; run on chat-a.
    let menus: Vec<serde_json::Value> = said(&told, "menus").iter().map(|m| serde_json::from_str(m).unwrap()).collect();
    let last = menus.last().cloned().unwrap_or_default();
    assert_eq!((&last[0]["kind"], &last[0]["id"], &last[0]["only"]), (&json!("context"), &json!("breakdown"), &json!(["chat-a", "chat-b"])), "{menus:?}");
    app.host.shared("plugin.droid.calls", Value::Nil).set(json_value(&json!([{ "id": "m1", "kind": "menu", "item": "breakdown", "args": { "id": "chat-a" } }])));
    assert!(app.wait_until(|a| a.find("droid-context-breakdown").is_some()), "{}", app.tree());
    let tree = app.tree();
    assert!(tree.contains("CONTEXT USAGE") && tree.contains("50K/200K tokens (25.0%) · compaction at 200K"), "{tree}");
    assert!(tree.contains("Free Space") && tree.contains("150K tokens (75.0%)") && tree.contains("MCP servers"), "{tree}");
    assert!(tree.contains("skill-7") && tree.contains("skill-3") && !tree.contains("skill-2\"") && tree.contains("Show 2 more"), "the fold: {tree}");
    app.click("droid-context-fold");
    assert!(app.wait_until(|a| a.tree().contains("Show less")), "{}", app.tree());
    assert!(app.tree().contains("skill-1"), "{}", app.tree());

    // B15c, "Copy as Markdown": on the Droid chats shown, not a mission's
    // agent; picked, Droid's text read and copied (a headless window has no
    // clipboard: Factory's "unavailable" toast); a failure to read it
    // toasted with Droid's words.
    assert_eq!((&last[1]["kind"], &last[1]["id"], &last[1]["label"], &last[1]["only"]), (&json!("session"), &json!("copy_markdown"), &json!("Copy as Markdown"), &json!(["chat-a", "chat-b"])), "{menus:?}");
    publish(&app, json!({ "sessions": { "chat-a": { "events": more }, "chat-b": { "missionAgent": true } } }));
    assert!(app.wait_until(|_| {
        let menus: Vec<serde_json::Value> = said(&told, "menus").iter().map(|m| serde_json::from_str(m).unwrap()).collect();
        menus.last().is_some_and(|m| m[1]["only"] == json!(["chat-a"]))
    }), "a mission's agent isn't offered it: {:?}", told.borrow());
    let before = toasts(&told).len();
    app.host.shared("plugin.droid.calls", Value::Nil).set(json_value(&json!([{ "id": "m2", "kind": "menu", "item": "copy_markdown", "args": { "id": "chat-a" } }])));
    assert!(app.wait_until(|_| toasts(&told).len() == before + 1), "{:?}", told.borrow());
    assert_eq!(toasts(&told)[before], "Failed to copy session as Markdown: Clipboard is unavailable. Try again.");
    let asked: Vec<serde_json::Value> = said(&window, "droid_call").iter().map(|c| serde_json::from_str(c).unwrap()).collect();
    assert!(asked.iter().any(|a| a["op"] == "session_act" && a["chat"] == "chat-a" && a["action"] == json!({ "kind": "markdown" })), "{asked:?}");
    app.host.shared("plugin.droid.calls", Value::Nil).set(json_value(&json!([{ "id": "m3", "kind": "menu", "item": "copy_markdown", "args": { "id": "chat-b" } }])));
    assert!(app.wait_until(|_| toasts(&told).len() == before + 2), "{:?}", told.borrow());
    assert_eq!(toasts(&told)[before + 1], "Failed to copy session as Markdown: Session file not found");
    assert_eq!(app.error(), None);
    assert!(said(&told, "problem").is_empty(), "{:?}", told.borrow());
}

/// Session search (B15c, session_search.luau): the plugin offers the palette
/// a search; asked, Droid's hits come back as rows (Factory's "Untitled
/// Session", "N matches" only when there are any, the proxy's two
/// snippets, the chat holding it); a row chosen opens its chat, or the
/// chat the proxy makes for it, a failure toasted in the proxy's words.
#[test]
fn session_search_answers_the_palette_and_opens_a_hit() {
    let window: Told = Told::default();
    let heard = window.clone();
    let (mut app, told) = page_in("droid_status_line_fixture.luau", move |host| {
        let opened = heard.clone();
        host.action("zeron.open", move |v: Value| opened.borrow_mut().push(("zeron.open".into(), v.to_json())));
        let asks = heard.clone();
        host.async_action("plugin.droid.droid_call", move |asked: Value| {
            let asked = value_json(&asked);
            asks.borrow_mut().push(("droid_call".into(), asked.to_string()));
            let answer = match super::call(&asked, |p| p == "droid") {
                Ok(super::Asked::Engine { answer: super::Answer::Search, .. }) => {
                    let hits = json!([
                        { "sessionId": "s-1", "title": "Cache the parser", "updatedAt": 7, "hitCount": 3, "snippets": ["the <mark>cache</mark>", "two", "three"] },
                        { "sessionId": "s-2", "hitCount": 0 },
                        { "sessionId": "s-3", "title": "Gone", "hitCount": 1 },
                    ]);
                    Ok(super::session_search::rows(&hits, &json!([{ "id": "c-1", "harnessSessionId": "s-1", "deviceId": "d-1" }]), Some("d-1")))
                }
                Ok(super::Asked::Session { session, .. }) if session == "s-2" => Ok(json!({ "chat": "c-new" })),
                Ok(super::Asked::Session { .. }) => Err("Couldn't open the Droid session: offline".to_string()),
                Ok(other) => Err(format!("{other:?}")),
                Err(e) => Err(e),
            };
            async move { answer.map(|v| json_value(&v)) }
        });
    });
    assert!(said(&told, "palette_source").iter().any(|v| v == "true"), "offered: {:?} {:?}", told.borrow(), app.error());
    let results = |told: &Told| said(told, "result").iter().map(|r| serde_json::from_str::<serde_json::Value>(r).unwrap()).collect::<Vec<_>>();

    app.host.shared("plugin.droid.calls", Value::Nil).set(json_value(&json!([{ "id": "p1", "kind": "palette_search", "query": "cache" }])));
    assert!(app.wait_until(|_| results(&told).iter().any(|r| r["id"] == "p1")), "{:?}", told.borrow());
    let answer = results(&told).into_iter().find(|r| r["id"] == "p1").unwrap();
    assert_eq!(answer["ok"], true, "{answer}");
    let rows = answer["value"].as_array().unwrap().clone();
    assert_eq!(rows.len(), 3);
    assert_eq!((rows[0]["label"].as_str(), rows[0]["hint"].as_str(), rows[0]["chat"].as_str()), (Some("Cache the parser"), Some("3 matches"), Some("c-1")));
    assert_eq!((rows[0]["section"].as_str(), rows[0]["mark"].as_str()), (Some("In Sessions"), Some("droid")));
    assert_eq!(rows[0]["snippets"].as_array().unwrap().len(), 2);
    assert_eq!(rows[1]["label"], "Untitled Session");
    assert!(rows[1]["hint"].is_null(), "no count at none (`xn > 0`)");
    assert_eq!(rows[2]["hint"], "1 match");
    let asked: Vec<serde_json::Value> = said(&window, "droid_call").iter().map(|c| serde_json::from_str(c).unwrap()).collect();
    assert_eq!(asked[0], json!({ "op": "search_sessions", "query": "cache" }));

    // Chosen: the chat holding it; one made for it; a failure toasted.
    for (id, row) in [("o1", "s-1"), ("o2", "s-2"), ("o3", "s-3")] {
        app.host.shared("plugin.droid.calls", Value::Nil).set(json_value(&json!([{ "id": id, "kind": "palette_open", "row": row }])));
        assert!(app.wait_until(|_| results(&told).iter().any(|r| r["id"] == id)), "{:?}", told.borrow());
    }
    assert!(app.wait_until(|_| said(&window, "zeron.open").len() == 2 && !said(&told, "toast").is_empty()), "{:?} {:?}", window.borrow(), told.borrow());
    assert_eq!(said(&window, "zeron.open"), [json!({ "session": "c-1" }).to_string(), json!({ "session": "c-new" }).to_string()]);
    assert_eq!(said(&told, "toast"), [json!("Couldn't open the Droid session: offline").to_string()]);
    assert_eq!(app.error(), None);
    assert!(said(&told, "problem").is_empty(), "{:?}", told.borrow());
}

/// Rewind (B15b, rewind.luau): Factory's button among a person's message's
/// hover actions only where the proxy offers it (`pAl`, `nb`), not on a
/// reply's; pressed while Droid works, Factory's toast (`nA`); idle, the
/// modal at its confirm step for that message (`fWd`: the message's
/// preview, Cancel and Rewind, no Back), the person's messages asked of the
/// proxy with the mirror's prefix taken off the message's id; a failure
/// toasted with the modal kept; Rewind then opens the new chat, whose node
/// puts the message's words in its composer (`LZd`).
#[test]
fn rewind_offers_factorys_button_and_modal() {
    let window: Told = Told::default();
    let heard = window.clone();
    let (mut app, told) = page_in("droid_rewind_fixture.luau", move |host| {
        for name in ["zeron.open", "zeron.compose.insert"] {
            let (heard, key) = (heard.clone(), name.to_string());
            host.action(name, move |v: Value| heard.borrow_mut().push((key.clone(), v.to_json())));
        }
        let asks = heard.clone();
        let rewinds = Rc::new(RefCell::new(0));
        host.async_action("plugin.droid.droid_call", move |asked: Value| {
            let asked = value_json(&asked);
            asks.borrow_mut().push(("droid_call".into(), asked.to_string()));
            let answer = match super::call(&asked, |p| p == "droid") {
                Ok(super::Asked::SessionOp(super::session_actions::Op::Act { action, .. })) if action["kind"] == "rewindPoints" => Ok(json!([
                    { "messageId": "u2", "text": "Second question" },
                    { "messageId": "u1", "text": "First question\n\nwith   lines" },
                ])),
                Ok(super::Asked::SessionOp(super::session_actions::Op::Rewind { .. })) => {
                    *rewinds.borrow_mut() += 1;
                    if *rewinds.borrow() == 1 { Err("boom".to_string()) } else { Ok(json!({ "chat": "c-fork" })) }
                }
                Ok(other) => Err(format!("{other:?}")),
                Err(e) => Err(e),
            };
            async move { answer.map(|v| json_value(&v)) }
        });
    });
    let toasts = |told: &Told| said(told, "toast").iter().map(|t| serde_json::from_str::<String>(t).unwrap()).collect::<Vec<_>>();
    let button = "role:button \"Rewind conversation to this message\"";
    let calls = |window: &Told| said(window, "droid_call").iter().map(|c| serde_json::from_str::<serde_json::Value>(c).unwrap()).collect::<Vec<_>>();

    // Not offered: no button, even on a person's message.
    publish(&app, json!({ "sessions": { "chat-a": {}, "c-fork": {} } }));
    app.hover("\"Second question\"");
    assert!(app.wait_until(|a| a.tree().contains("Sep 8, 4:12 PM")) && app.find(button).is_none(), "{}", app.tree());

    // Offered: on a person's message, beside Copy; never on a reply.
    publish(&app, json!({ "sessions": { "chat-a": { "rewind": { "idle": false } }, "c-fork": {} } }));
    app.hover("\"An answer.\"");
    assert!(app.find(button).is_none(), "a reply has none: {}", app.tree());
    app.hover("\"First question\"");
    assert!(app.wait_until(|a| a.find(button).is_some()), "{}
{:?}", app.tree(), told.borrow());

    // Droid working: Factory's toast, nothing asked or opened.
    app.click(button);
    assert_eq!(toasts(&told), ["Rewind is only available while Droid is idle."]);
    assert!(calls(&window).is_empty() && app.find("droid-rewind").is_none());

    // Idle: the modal at its confirm step for that message.
    publish(&app, json!({ "sessions": { "chat-a": { "rewind": { "idle": true } }, "c-fork": {} } }));
    app.hover("\"First question\"");
    app.click(button);
    assert!(app.wait_until(|a| a.find("droid-rewind").is_some()), "{}", app.tree());
    let tree = app.tree();
    assert!(tree.contains("Rewind Conversation") && tree.contains("Are you sure you want to rewind to this message?"), "{tree}");
    assert!(tree.contains("First question with lines") && tree.contains("Cancel") && !tree.contains("Back"), "{tree}");
    assert_eq!((&calls(&window)[0]["op"], &calls(&window)[0]["chat"], &calls(&window)[0]["action"]), (&json!("session_act"), &json!("chat-a"), &json!({ "kind": "rewindPoints" })));

    // A failure: toasted, the modal kept.
    app.click("role:button \"Rewind\"");
    assert!(app.wait_until(|_| toasts(&told).len() == 2), "{:?}", told.borrow());
    assert_eq!(toasts(&told)[1], "Failed to rewind conversation: boom");
    assert!(app.find("droid-rewind").is_some(), "{}", app.tree());
    assert_eq!((&calls(&window)[1]["op"], &calls(&window)[1]["message"]), (&json!("rewind"), &json!("u1")), "Droid's id, the mirror's prefix off");

    // Then through: the new chat opened, the message's words in its composer.
    app.click("role:button \"Rewind\"");
    // (Written into the fork's own draft, `session`, whether it's shown yet
    // or not, then the fork opened.)
    assert!(app.wait_until(|_| !said(&window, "zeron.open").is_empty()), "{:?}", window.borrow());
    assert_eq!(said(&window, "zeron.open"), [json!({ "session": "c-fork" }).to_string()]);
    let composed: Vec<serde_json::Value> = said(&window, "zeron.compose.insert").iter().map(|v| serde_json::from_str(v).unwrap()).collect();
    assert_eq!(composed, [json!({ "text": "First question\n\nwith   lines", "replace": false, "session": "c-fork" })]);
    assert!(app.wait_until(|a| a.find("droid-rewind").is_none()), "closed: {}", app.tree());

    // `/rewind-conversation` (`sb`: `nA()`, told as an event): while Droid
    // works, the same toast; idle, the modal at its list, a row picked
    // leading to the confirm step with Back (not Cancel) back to the list.
    let event = |id: u64| json!({ "id": id, "kind": "rewind_conversation" });
    publish(&app, json!({ "sessions": { "chat-a": { "rewind": { "idle": false }, "events": [event(1)] }, "c-fork": {} } }));
    assert!(app.wait_until(|_| toasts(&told).len() == 3), "{:?}", told.borrow());
    assert_eq!(toasts(&told)[2], "Rewind is only available while Droid is idle.");
    assert!(app.find("droid-rewind").is_none(), "{}", app.tree());
    publish(&app, json!({ "sessions": { "chat-a": { "rewind": { "idle": true }, "events": [event(1), event(2)] }, "c-fork": {} } }));
    assert!(app.wait_until(|a| a.find("droid-rewind").is_some()), "{}", app.tree());
    let tree = app.tree();
    assert!(tree.contains("Pick a message to rewind to.") && tree.contains("Second question") && tree.contains("First question with lines"), "{tree}");
    app.click("role:button \"Second question\"");
    assert!(app.wait_until(|a| a.tree().contains("Are you sure you want to rewind to this message?")), "{}", app.tree());
    assert!(app.find("role:button \"Back\"").is_some() && app.find("role:button \"Cancel\"").is_none(), "{}", app.tree());
    app.click("role:button \"Back\"");
    assert!(app.wait_until(|a| a.tree().contains("Pick a message to rewind to.")), "{}", app.tree());
    assert_eq!(app.error(), None);
    assert!(said(&told, "problem").is_empty(), "{:?}", told.borrow());
}

/// An answered review's card (ui/ds/review_card.luau, in
/// ui/review_card_fixture.luau): a Droid chat's tool part carries no result
/// (`crates/doc/src/parts.rs`, the `ToolResult` fold), so a call sent back
/// (`isError`) would read "Failed"; its state comes from the result its
/// host's journal reads back (`ReadReviewInput`, row 140) when the part has
/// none. A spec sent back with Keep iterating reads "Changes requested"
/// (`Wjn` R:408527-408539, ToolExecutor.ts `EXIT_SPEC_MODE_REJECTED`), a
/// mission proposal sent back "changes requested" (deviation 138).
#[test]
fn a_sent_back_reviews_card_reads_changes_requested_from_its_journal() {
    let entry = crate::ui_dir().join("review_card_fixture.luau");
    let mut app = TestApp::new(move |runtime| ScriptHost::new(runtime, &entry));
    app.frames(5);
    fn show(app: &TestApp, n: f64, name: &str, output: &str) {
        let is_error = !output.starts_with('{');
        // The tool part as a Droid chat's doc has it: resolved, no output.
        let part = json!({ "kind": "tool", "id": "t1", "resolved": true, "isError": is_error, "call": { "kind": "unknown", "name": name } });
        let review = crate::droid_spec::row(&part).unwrap();
        let kind = if name == "ExitSpecMode" { "spec" } else { "mission" };
        let answer = json!({ "kind": kind, "plan": "# Plan", "title": "Release checklist", "result": { "output": output, "isError": is_error } });
        app.host.shared("review_card.review", Value::Nil).set(review);
        app.host.shared("review_card.input", Value::Nil).set(json_value(&super::spec::input_read(&answer)));
        app.host.shared("review_card.n", Value::Num(0.)).set(Value::Num(n));
        app.frames(10);
        assert_eq!(app.error(), None);
    }
    show(&app, 1., "ExitSpecMode", "Plan not approved - remaining in Spec Mode. Provide feedback to refine the spec.");
    assert!(app.wait_until(|a| a.tree().contains("\"Release checklist\"")), "{}", app.tree());
    let tree = app.tree();
    assert!(tree.contains("\"Changes requested\"") && !tree.contains("\"Failed\""), "{tree}");
    show(&app, 2., "ProposeMission", "Tool execution cancelled by user");
    assert!(app.wait_until(|a| a.tree().contains("\"changes requested\"")), "{}", app.tree());
    // A call that failed on its own still reads Failed.
    show(&app, 3., "ExitSpecMode", "Error: something broke");
    assert!(app.wait_until(|a| a.tree().contains("\"Failed\"")), "{}", app.tree());
    // B20a (R28's B1): an approved spec's file, named only in its result,
    // has the card's file buttons (`ktl`'s `filePath`, R:408483).
    show(&app, 4., "ExitSpecMode", r#"{"approved":true,"message":"Spec mode exited.","filePath":"C:\\specs\\release-checklist.md"}"#);
    assert!(app.wait_until(|a| a.tree().contains("\"Approved\"")), "{}", app.tree());
    let tree = app.tree();
    assert!(["\"Download\"", "\"Default App\"", "\"File Explorer\""].iter().all(|b| tree.contains(b)), "{tree}");
}
