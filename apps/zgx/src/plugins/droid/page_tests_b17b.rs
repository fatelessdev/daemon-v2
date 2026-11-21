//! A workstream's Agents tab (B17b: plugins-builtin/droid agents_tab.luau),
//! headless in a lead's chat panel (ui/droid_agents_fixture.luau), with the
//! real proxy behind it: the plugin's `droid_watch_roster` goes to a
//! `Proxy`'s roster (roster_proxy.rs), the workstream's listing is answered
//! by the test, and what the proxy publishes is what the tab draws. Its
//! `roster_open` is checked as the proxy reads it (`droid::call`).

use std::{cell::RefCell, rc::Rc};

use serde_json::{Value as Json, json};
use zgx_script::{ScriptHost, Value, testing::TestApp};

use super::super::{builtin_dir, examples_tests::builtin, expose_own, expose_surface, json_value, lend_design_system, locales, value_json};

type Told = Rc<RefCell<Vec<(String, String)>>>;
type Plain = super::Proxy<(), (), ()>;

#[derive(Default)]
struct Play {
    proxy: RefCell<Plain>,
    watches: RefCell<Vec<Json>>,
    automations: RefCell<Vec<bool>>,
}

fn lead_rows() -> Json {
    json!([{ "id": "lead", "chat": "c-lead", "title": "Port billing", "agents": 3, "state": "working", "sessions": ["lead"] }])
}

fn page(play: Rc<Play>) -> (TestApp, Told) {
    let entry = crate::ui_dir().join("droid_agents_fixture.luau");
    let item = builtin("droid");
    let told: Told = Told::default();
    let heard = told.clone();
    let app = TestApp::new(move |runtime| {
        let host = lend_design_system(ScriptHost::new(runtime, &entry), &entry);
        // (The app's lint, as its entry turns it on: what the plugin draws
        // here keeps to the theme's tokens, R41 A.)
        host.design_lint(zgx_script::DesignLint::Warn);
        expose_surface(&host);
        expose_own(&host, "droid");
        locales::publish(&host, "droid", &builtin_dir().join("droid"));
        for name in ["result", "ack", "menus", "toast", "problem", "add_page", "droid_watch", "droid_watch_listeners", "droid_watch_session", "droid_watch_files", "droid_watch_progress", "droid_watch_reviews", "open_tab", "close_tab", "cost", "palette_source", "open_url"] {
            let (heard, key) = (heard.clone(), name.to_string());
            host.action(format!("plugin.droid.{name}"), move |v: Value| heard.borrow_mut().push((key.clone(), v.to_json())));
        }
        host.action("zeron.open", {
            let heard = heard.clone();
            move |v: Value| heard.borrow_mut().push(("open".into(), v.to_json()))
        });
        host.action("zeron.compose.focus", {
            let heard = heard.clone();
            move |v: Value| heard.borrow_mut().push(("focus_composer".into(), v.to_json()))
        });
        {
            let (heard, play) = (heard.clone(), play.clone());
            host.action("plugin.droid.droid_watch_roster", move |v: Value| {
                heard.borrow_mut().push(("droid_watch_roster".into(), v.to_json()));
                play.watches.borrow_mut().push(value_json(&v));
            });
        }
        {
            let play = play.clone();
            host.action("plugin.droid.droid_watch_automations", move |v: Value| play.automations.borrow_mut().push(v.truthy()));
        }
        {
            // (Storage as the host keeps it: written, then published.)
            let (heard, store) = (heard.clone(), host.shared("plugin.droid.store", json_value(&json!({}))));
            host.action("plugin.droid.store_set", move |v: Value| {
                heard.borrow_mut().push(("store_set".into(), v.to_json()));
                let asked = value_json(&v);
                let mut now = value_json(&store.signal().with_untracked(Value::clone));
                if !now.is_object() {
                    now = json!({});
                }
                now[asked["key"].as_str().unwrap()] = asked["value"].clone();
                store.set(json_value(&now));
            });
        }
        let asks = heard.clone();
        host.async_action("plugin.droid.droid_call", move |v: Value| {
            let v = value_json(&v);
            asks.borrow_mut().push(("droid_call".into(), v.to_string()));
            let answer = match super::call(&v, |p| p == "droid") {
                Ok(super::Asked::RosterOpen { session, .. }) => Ok(json!({ "chat": format!("c-{session}") })),
                Ok(_) => Ok(Json::Null),
                Err(e) => Err(e),
            };
            async move { answer.map(|a| json_value(&a)) }
        });
        host.set_plugins(item.plugin().into_iter().collect());
        host
    });
    app.ui.scene.borrow_mut().resize(1000., 800.);
    app.frames(10);
    (app, told)
}

fn publish(app: &TestApp, play: &Play) {
    let mut out = play.proxy.borrow().published();
    out["workstreams"] = lead_rows();
    app.host.shared("plugin.droid.droid", Value::Nil).set(json_value(&out));
}

/// What the plugin asked, done as the bridge does it, then published.
fn pump(app: &mut TestApp, play: &Play) {
    for _ in 0..3 {
        app.frames(3);
        let watches: Vec<Json> = play.watches.borrow_mut().drain(..).collect();
        for w in &watches {
            play.proxy.borrow_mut().roster_show("droid", w["workstream"].as_str().unwrap(), w["on"] == true);
        }
        // (The automations watch, as automations_bridge.rs keeps it.)
        for on in play.automations.borrow_mut().drain(..) {
            let watching = &mut play.proxy.borrow_mut().automations.watching;
            if on { watching.insert("droid".into()) } else { watching.remove("droid") };
        }
        publish(app, play);
    }
    app.frames(5);
}

fn said(told: &Told, name: &str) -> Vec<Json> {
    told.borrow().iter().filter(|(k, _)| k == name).map(|(_, v)| serde_json::from_str(v).unwrap()).collect()
}

fn asked(told: &Told, op: &str) -> Vec<Json> {
    said(told, "droid_call").into_iter().filter(|a| a["op"] == op).collect()
}

fn ok(app: &TestApp, told: &Told, at: &str) {
    assert_eq!(app.error(), None, "{at}");
    assert!(said(told, "problem").is_empty() && said(told, "toast").is_empty(), "{at}: {:?}", told.borrow());
    let lint: Vec<String> = app.host.warnings().into_iter().filter(|w| w.contains("design lint")).collect();
    assert!(lint.is_empty(), "{at}: {lint:#?}");
}

/// The rows' names as drawn, top to bottom.
fn drawn(app: &mut TestApp, names: &[&str]) -> Vec<String> {
    let tree = app.tree();
    let mut at: Vec<(usize, String)> = names.iter().filter_map(|n| tree.find(&format!("button \"{n}\"")).map(|i| (i, n.to_string()))).collect();
    at.sort();
    at.into_iter().map(|(_, n)| n).collect()
}

/// The tab as a person meets it: its roster watched while drawn, loading,
/// then the proxy's groups in Factory's order (Waiting on you, Working,
/// Idle) with the worded lines; the waiting count on its own chip only; the
/// search and its empty state; a fold kept for the lead; a row's automation
/// mark filtering to its listener's agents, the chip clearing it; a click
/// and Down opening agents under the lead (`roster_open`); a letter giving
/// the message box the keys; the watch let go with the tab.
#[test]
fn the_agents_tab_draws_the_proxys_roster_and_opens_an_agent_under_its_lead() {
    let play = Rc::new(Play::default());
    play.proxy.borrow_mut().chats_read(
        Some("d"),
        &json!([{ "id": "c-lead", "deviceId": "d", "title": null, "archived": false, "createdAt": "2026-11-01T00:00:00Z", "harnessSessionId": "lead", "parentChatId": null, "config": { "harness": "droid", "modelOptions": { "missionMode": "v2" } } }]),
    );
    let (mut app, told) = page(play.clone());
    publish(&app, &play);
    pump(&mut app, &play);
    assert_eq!(said(&told, "droid_watch_roster"), [json!({ "workstream": "lead", "on": true })]);
    assert!(app.wait_until(|a| a.tree().contains("\"Loading agents…\"")), "{}", app.tree());
    ok(&app, &told, "loading");

    // The listing answered: a waiting agent, two idle ones (one a listener's).
    let now = chrono::Utc::now();
    let ago = |h: i64| (now - chrono::Duration::hours(h)).to_rfc3339();
    {
        let mut p = play.proxy.borrow_mut();
        let ticket = p.read_wanted().unwrap();
        p.read_answered(
            ticket,
            Some(json!([{ "sessionId": "lead", "agents": [
                { "sessionId": "a1", "status": "idle", "title": "Parser", "updatedAt": ago(1), "listenerId": "l1" },
                { "sessionId": "a2", "status": "waiting_on_you", "title": "Tests", "pendingPermissions": 1 },
                { "sessionId": "a3", "status": "idle", "title": "Docs", "updatedAt": ago(30) },
            ] }])),
        );
        // The lead's run relays Tests' live request (its `WatchMission` frame).
        assert!(p.roster.started("lead", 1, ()).is_none());
        let mut mission = zeron_proto::mission::MissionSnapshot::default();
        mission.agent_attention.insert("a2".into(), zeron_proto::mission::AgentAttention::Permission);
        p.roster_heard("lead", 1, &json!({ "mission": mission, "spawns": [] }), now.timestamp_millis());
    }
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("role:button \"Tests\"").is_some()), "{}", app.tree());
    assert_eq!(drawn(&mut app, &["Tests", "Parser", "Docs"]), ["Tests", "Parser", "Docs"], "waiting first, idle newest first");
    let tree = app.tree();
    for text in ["Waiting on you", "Idle", "Needs your approval"] {
        assert!(tree.contains(&format!("\"{text}\"")), "{text}: {tree}");
    }
    // The waiting count: on the Agents chip, not on the Shared files one.
    assert!(app.find(".droid-agents-waiting").is_some(), "one badge: {}", app.tree());
    let (chip, b) = (app.bounds("chip-agents"), app.bounds(".droid-agents-waiting"));
    assert!(b.x >= chip.x && b.x + b.width <= chip.x + chip.width + 1., "on the Agents chip: {chip:?} {b:?}");
    // Over the lead's message box: the attention card for Tests (5.11), no
    // activity line (none works).
    assert!(app.find("#droid-attention-card >> role:button \"View Agent\"").is_some(), "the card: {}", app.tree());
    assert!(app.find("#droid-activity-line").is_none(), "no line: {}", app.tree());
    // The card is the composer's head: the trays' pill floats over it, never
    // on it (it stood on the card when the card sat outside the composer).
    let (card, pill) = (app.bounds("#droid-attention-card"), app.bounds("role:toolbar \"What's waiting\""));
    assert!(pill.y + pill.height <= card.y, "the pill over the card: {pill:?} {card:?}");
    ok(&app, &told, "listed");

    // The search: by name, case-blind; none matching says so.
    const SEARCH: &str = "role:textbox \"Search agents…\"";
    app.fill(SEARCH, "PARS");
    app.frames(5);
    assert_eq!(drawn(&mut app, &["Tests", "Parser", "Docs"]), ["Parser"]);
    app.fill(SEARCH, "parsx");
    assert!(app.wait_until(|a| a.tree().contains("\"No agents match your search\"")), "{}", app.tree());
    app.fill(SEARCH, "");
    app.frames(5);
    assert_eq!(drawn(&mut app, &["Tests", "Parser", "Docs"]), ["Tests", "Parser", "Docs"]);

    // The Idle window, as kept for the lead (Last activity: 4 hours), drops
    // Docs; its button says the window. (Its menu is a popup window, not
    // drawn headless.)
    app.host.shared("plugin.droid.store", Value::Nil).set(json_value(&json!({ "agents_panes": { "order": ["lead"], "panes": { "lead": { "window": "4h" } } } })));
    app.frames(10);
    assert_eq!(drawn(&mut app, &["Tests", "Parser", "Docs"]), ["Tests", "Parser"], "Docs idle 30 hours");
    app.hover("droid-agents-head-idle");
    assert!(app.wait_until(|a| a.tree().contains("\"Last activity: 4 hours\"")), "{}", app.tree());
    // Folded: the Idle group's rows gone, its header kept.
    app.click("droid-agents-head-idle");
    app.frames(20);
    assert_eq!(drawn(&mut app, &["Tests", "Parser"]), ["Tests"]);
    let kept = said(&told, "store_set").last().unwrap()["value"].clone();
    assert_eq!((&kept["panes"]["lead"]["folded"]["idle"], &kept["panes"]["lead"]["window"]), (&json!(true), &json!("4h")), "the fold kept beside the window");
    app.click("droid-agents-head-idle");
    app.frames(20);
    ok(&app, &told, "window and fold");

    // A row's automation mark: only that listener's agents, the chip clears it.
    app.click(".droid-agent-automation");
    app.frames(5);
    assert_eq!(drawn(&mut app, &["Tests", "Parser"]), ["Parser"]);
    assert!(app.find("droid-agents-filter-chip").is_some(), "{}", app.tree());
    app.click("droid-agents-filter-clear");
    app.frames(5);
    assert_eq!(drawn(&mut app, &["Tests", "Parser"]), ["Tests", "Parser"]);

    // A click opens the agent's child chat under the lead; Down the next.
    app.click("role:button \"Tests\"");
    app.frames(5);
    let opens = asked(&told, "roster_open");
    assert_eq!(opens.last().map(|o| (o["workstream"].clone(), o["session"].clone())), Some((json!("lead"), json!("a2"))), "{opens:?}");
    assert!(app.wait_until(|_| said(&told, "open").last() == Some(&json!({ "session": "c-a2", "beside": "c-lead", "add": false }))), "{:?}", told.borrow());
    app.keys("ArrowDown");
    app.frames(5);
    assert_eq!(asked(&told, "roster_open").last().unwrap()["session"], "a1", "Down: the next row");
    // A letter: the message box takes the keys.
    app.keys("h");
    app.frames(3);
    assert_eq!(said(&told, "focus_composer").len(), 1, "{:?}", told.borrow());
    // The card's View Agent: Tests opened beside the lead, the Agents tab too.
    let tabs = said(&told, "open_tab").len();
    app.click("#droid-attention-card >> role:button \"View Agent\"");
    app.frames(5);
    assert_eq!(asked(&told, "roster_open").last().unwrap()["session"], "a2", "View Agent");
    assert_eq!(said(&told, "open_tab").len(), tabs + 1, "the Agents tab: {:?}", told.borrow());
    ok(&app, &told, "opened");

    // Q6's auto-open: the lead spawns an agent, a new activation: the
    // Agents tab opens by itself (R:904112-904145, R:907478-907500).
    // R41 A (`d33cc56f`): the spawn published, and the roster moved again
    // before the next frame (a burst, as frames come at a launch): the tab
    // still opens, once. (A deferred open made in the card's effect went
    // with that effect's next run, which no longer saw the spawn as new.)
    let tabs = said(&told, "open_tab").len();
    let spawn = |title: &str| {
        let mut p = play.proxy.borrow_mut();
        let mut mission = zeron_proto::mission::MissionSnapshot::default();
        mission.agent_attention.insert("a2".into(), zeron_proto::mission::AgentAttention::Permission);
        // (A spawn shows while its lead works, as the proxy's own test.)
        p.heard(&json!({ "sessionId": "lead", "state": "executing_tool", "changedAtMs": now.timestamp_millis() }));
        let spawn = json!([{ "toolUseId": "t9", "title": title, "calledAtMs": now.timestamp_millis(), "settled": false, "failed": false }]);
        p.roster_heard("lead", 1, &json!({ "mission": mission, "spawns": spawn }), now.timestamp_millis());
    };
    spawn("Bench");
    publish(&app, &play);
    spawn("Bench runner");
    publish(&app, &play);
    let rows = play.proxy.borrow().published()["roster"]["lead"]["rows"].clone();
    assert!(rows.as_array().is_some_and(|r| r.iter().any(|r| r["pending"] == true)), "the spawn's row: {rows}");
    app.frames(10);
    assert_eq!(said(&told, "open_tab").len(), tabs + 1, "opened once: {:?}", told.borrow());
    assert_eq!(said(&told, "open_tab").last().unwrap()["kind"], "droid-agents");
    ok(&app, &told, "auto-open");
}

/// The automation mark's hover card (B17f; Factory's `s1o` R:507988 and
/// `o1o` R:507821): resting on the listener's own mark shows its name,
/// Active, its description, its schedule and next run, "Open automation"
/// and the filter; on an agent it started, the item it was started for, a
/// web link opening it. A click on a mark with an automation behind it
/// opens that automation on the Automations page, as Factory's does. The
/// tab reads the automations itself while it shows, as Factory's roster
/// runs their query (`acu` R:901627), not only once the Automations page has
/// been opened (R33).
#[test]
fn the_automation_mark_shows_factorys_card_and_opens_its_automation() {
    let play = Rc::new(Play::default());
    play.proxy.borrow_mut().chats_read(
        Some("d"),
        &json!([{ "id": "c-lead", "deviceId": "d", "title": null, "archived": false, "createdAt": "2026-11-01T00:00:00Z", "harnessSessionId": "lead", "parentChatId": null, "config": { "harness": "droid", "modelOptions": { "missionMode": "v2" } } }]),
    );
    let (mut app, told) = page(play.clone());
    publish(&app, &play);
    pump(&mut app, &play);
    let now = chrono::Utc::now();
    let ago = |h: i64| (now - chrono::Duration::hours(h)).to_rfc3339();
    {
        let mut p = play.proxy.borrow_mut();
        let ticket = p.read_wanted().unwrap();
        p.read_answered(
            ticket,
            Some(json!([{ "sessionId": "lead", "agents": [
                { "sessionId": "l1", "status": "idle", "title": "Sentry watch", "updatedAt": ago(1), "listenerId": "l1" },
                { "sessionId": "a1", "status": "idle", "title": "Fix checkout", "updatedAt": ago(2), "listenerId": "l1",
                  "listenerItem": { "source": "sentry", "id": "ISSUE-7", "title": "Checkout is down", "url": "https://sentry.example/issues/7" } },
                { "sessionId": "a2", "status": "idle", "title": "Docs", "updatedAt": ago(3) },
            ] }])),
        );
        assert!(p.automations.watching.contains("droid"), "the tab reads the automations itself");
        let ticket = p.automations.read_wanted().unwrap();
        p.automations.read_answered(
            ticket,
            Ok(json!({ "automations": [
                { "id": "auto-1", "name": "Sentry triage", "description": "Watches checkout errors", "path": "/a/s", "schedule": "0 9 * * *", "targetSessionId": "l1" },
            ], "pendingSetups": [] })),
        );
    }
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("role:button \"Docs\"").is_some()), "{}", app.tree());
    let rows = play.proxy.borrow().published()["roster"]["lead"]["rows"].clone();
    let mark = |s: &str| rows.as_array().unwrap().iter().find(|r| r["session"] == s).unwrap()["mark"].clone();
    assert_eq!((mark("l1")["is_listener"].clone(), mark("l1")["automation"]["id"].clone()), (json!(true), json!("auto-1")), "{rows}");
    assert_eq!(mark("a1")["signal"]["title"], "Checkout is down", "{rows}");
    assert!(mark("a2").is_null(), "no listener, no mark: {rows}");
    const OWN: &str = "role:button \"Sentry watch\" >> role:button \"Open automation Sentry triage\"";
    const STARTED: &str = "role:button \"Fix checkout\" >> role:button \"Open automation Sentry triage\"";

    // An agent the listener started: the item it was started for, a web
    // link. (The card's clicks are a popup window's, left to the in-app
    // check: headless the card is drawn inside its row, clipped.)
    let tree = app.tree();
    assert!(!tree.contains("Checkout is down"), "no card before the pointer rests: {tree}");
    app.hover(STARTED);
    assert!(app.wait_until(|a| a.shown("\"Checkout is down\"")), "the item: {}", app.tree());
    let tree = app.tree();
    for text in ["Sentry triage", "Watches checkout errors", "Active", "Open automation", "Show only this automation's agents"] {
        assert!(tree.contains(&format!("\"{text}\"")), "{text}: {tree}");
    }
    assert!(tree.contains("button \"Open Checkout is down in Sentry\""), "its link: {tree}");
    assert!(!tree.contains("Next run"), "no schedule on a started agent's card: {tree}");
    app.hover("droid-agents-search");
    assert!(app.wait_until(|a| !a.shown("\"Checkout is down\"")), "the card goes with the pointer: {}", app.tree());

    // The listener's own mark: its schedule and next run.
    let own = OWN;
    app.hover(own);
    assert!(app.wait_until(|a| a.shown(".droid-agent-automation-schedule")), "the schedule: {}", app.tree());
    assert!(app.tree().contains("Next run"), "{}", app.tree());

    // A click on the mark itself: the automation, on the Automations page.
    app.click(own);
    assert!(app.wait_until(|_| said(&told, "open").last() == Some(&json!({ "plugin": "droid", "page": "automations" }))), "{:?}", told.borrow());
    ok(&app, &told, "opened the automation");
}

/// A file link into the lead's shared folder (B16e): the chat hands it to
/// the Droid plugin (screens/chat/droid_links, Factory's `Vwn` R:200293:
/// slashes either way, the space any case, no ".."), which opens the Shared
/// files tab at its path from the chat it was clicked in (R:905905); a link
/// into another space, or out of the folder, is left to the chat.
#[test]
fn a_link_into_the_leads_shared_folder_opens_shared_files_at_it() {
    let play = Rc::new(Play::default());
    play.proxy.borrow_mut().chats_read(
        Some("d"),
        &json!([{ "id": "c-lead", "deviceId": "d", "title": null, "archived": false, "createdAt": "2026-11-01T00:00:00Z", "harnessSessionId": "lead", "parentChatId": null, "config": { "harness": "droid", "modelOptions": { "missionMode": "v2" } } }]),
    );
    let (mut app, told) = page(play.clone());
    publish(&app, &play);
    pump(&mut app, &play);
    {
        let mut p = play.proxy.borrow_mut();
        let ticket = p.read_wanted().unwrap();
        p.read_answered(ticket, Some(json!([{ "sessionId": "lead", "spaceId": "0b5d2c1a-3e4f-4a6b-8c7d-9e0f1a2b3c4d", "agents": [] }])));
    }
    // (As the bridge publishes the window's lead chats.)
    app.host.shared("chat.droid_spaces", Value::Nil).set(json_value(&play.proxy.borrow().lead_spaces()));
    app.frames(3);
    let claimed = |app: &TestApp| app.host.shared("fixture.link_claimed", Value::Nil).signal().with_untracked(Value::clone);
    for other in ["link_other", "link_up"] {
        assert!(app.host.run_command(other));
        app.frames(5);
        assert_eq!(claimed(&app), Value::Bool(false), "{other}: left to the chat");
    }
    assert!(asked(&told, "files_open_path").is_empty() && said(&told, "open_tab").is_empty(), "{:?}", told.borrow());
    assert!(app.host.run_command("link_in"));
    app.frames(10);
    assert_eq!(claimed(&app), Value::Bool(true));
    let opened = asked(&told, "files_open_path");
    assert_eq!(opened, [json!({ "op": "files_open_path", "workstream": "lead", "path": "notes/plan.md" })], "{:?}", told.borrow());
    let tab = said(&told, "open_tab").last().cloned().expect("the tab opened");
    assert_eq!((&tab["session"], &tab["kind"], &tab["data"]["chat"]), (&json!("c-lead"), &json!("droid-files"), &json!("c-lead")), "{tab}");
    ok(&app, &told, "opened");
}
