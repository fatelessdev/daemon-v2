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
        for name in ["result", "ack", "menus", "toast", "problem", "add_page", "droid_watch", "droid_watch_session", "droid_turn_word", "droid_watch_files", "droid_watch_progress", "droid_watch_reviews", "open_tab", "close_tab", "cost", "palette_source", "open_url"] {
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
/// search and its empty state; a fold kept for the lead; a click and Down opening agents under the lead (`roster_open`); a letter giving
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

    // The listing answered: a waiting agent, two idle ones.
    let now = chrono::Utc::now();
    let ago = |h: i64| (now - chrono::Duration::hours(h)).to_rfc3339();
    {
        let mut p = play.proxy.borrow_mut();
        let ticket = p.read_wanted().unwrap();
        p.read_answered(
            ticket,
            Some(json!([{ "sessionId": "lead", "agents": [
                { "sessionId": "a1", "status": "idle", "title": "Parser", "updatedAt": ago(1) },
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

/// An agent's doc request (`RequestAttention`) as the desktop app 1.28.0
/// shows it (`J_h`, `vXn`, `GVd`, `Fas`): read from each listed agent's own
/// session, it makes the agent wait on you with the note's first line, and
/// the lead's card shows the oldest with its file, Open file and Dismiss.
/// Dismiss clears that one; Open file opens the agent beside the lead and
/// the file in Shared files, then clears every request for the file, the
/// lead's own included; the card moves on as Droid drops each.
#[test]
fn an_agents_doc_request_is_on_its_leads_card_and_open_file_clears_it_everywhere() {
    use super::agent_requests::Clear;
    use zeron_proto::droid_session::{AttentionHeading, AttentionRequest, DroidSessionState};
    let play = Rc::new(Play::default());
    let chats = json!([{ "id": "c-lead", "deviceId": "d", "title": null, "archived": false, "createdAt": "2026-11-01T00:00:00Z", "harnessSessionId": "lead", "parentChatId": null, "config": { "harness": zeron_proto::DROID_SLUG, "modelOptions": { "missionMode": "v2" } } }]);
    play.proxy.borrow_mut().chats_read(Some("d"), &chats);
    let (mut app, told) = page(play.clone());
    publish(&app, &play);
    pump(&mut app, &play);
    let request = |id: &str, path: &str, heading: Option<&str>, note: &str, at: i64| AttentionRequest {
        request_id: id.into(),
        path: path.into(),
        heading: heading.map(|h| AttentionHeading { slug: h.to_lowercase(), text: h.into() }),
        note: note.into(),
        requested_at: at,
    };
    let frame = |requests: Vec<AttentionRequest>| serde_json::to_value(DroidSessionState { attention_requests: requests, ..Default::default() }).unwrap();
    let tickets = {
        let mut p = play.proxy.borrow_mut();
        let ticket = p.read_wanted().unwrap();
        p.read_answered(
            ticket,
            Some(json!([{ "sessionId": "lead", "agents": [
                { "sessionId": "a1", "status": "idle", "title": "Parser" },
                { "sessionId": "a2", "status": "idle", "title": "Tests" },
            ] }])),
        );
        // The listed agents' sessions watched, as the bridge starts them.
        let wanted = p.agent_requests_wanted();
        let tries = p.agent_requests.want(wanted).tries;
        assert_eq!(tries.iter().map(|t| t.target.params()).collect::<Vec<_>>(), [json!({ "sessionId": "a1" }), json!({ "sessionId": "a2" })]);
        for t in &tries {
            assert!(p.agent_requests.started(&t.session, t.ticket, ()).is_none());
        }
        // Tests asked later than Parser; the lead has one for the same file.
        assert!(p.agent_requests.heard("a1", tries[0].ticket, &frame(vec![request("q1", "plan.md", Some("Goals"), "Read the plan\nthen the rest", 1_000)])));
        assert!(p.agent_requests.heard("a2", tries[1].ticket, &frame(vec![request("q2", "plan.md", None, "Check it", 2_000)])));
        let lead = p.sessions.show("other", "c-lead", true, Some("d"), &chats).tries;
        assert!(p.sessions.started("c-lead", lead[0].ticket, ()).is_none());
        assert!(p.sessions.heard("c-lead", lead[0].ticket, &frame(vec![request("l1", "plan.md", None, "Mine", 500)])));
        (tries[0].ticket, tries[1].ticket)
    };
    pump(&mut app, &play);
    // The oldest agent's request on the card, the file in its line.
    assert!(app.wait_until(|a| a.find("#droid-attention-card >> role:button \"Open file\"").is_some()), "{}", app.tree());
    let tree = app.tree();
    assert!(tree.contains("\"Read the plan · plan.md \u{203a} Goals · 2 waiting\""), "{tree}");
    assert!(app.find("#droid-attention-card >> role:button \"View Agent\"").is_none(), "{tree}");
    // Both wait on you in the Agents tab, each with its note's first line.
    assert!(app.wait_until(|a| a.find("role:button \"Parser\"").is_some()), "{}", app.tree());
    for text in ["Waiting on you", "Read the plan", "Check it"] {
        assert!(app.tree().contains(&format!("\"{text}\"")), "{text}: {}", app.tree());
    }
    ok(&app, &told, "requested");

    // Dismiss: that one request.
    app.click("#droid-attention-card >> role:button \"Dismiss\"");
    app.frames(5);
    let clears = asked(&told, "attention_clear");
    assert_eq!(clears.last().map(|c| (&c["workstream"], &c["session"], &c["request"], &c["path"])), Some((&json!("lead"), &json!("a1"), &json!("q1"), &Json::Null)), "{clears:?}");
    let dismissed = match super::call(clears.last().unwrap(), |p| p == "droid") {
        Ok(super::Asked::Attention { workstream, clear }) => play.proxy.borrow().attention_clears(&workstream, &clear),
        other => panic!("{other:?}"),
    };
    assert_eq!(dismissed, [json!({ "sessionId": "a1", "action": { "kind": "clearAttention", "requestId": "q1" } })]);

    // Open file: the agent beside the lead (not the Agents tab), the file in
    // Shared files, then the file's requests cleared everywhere.
    let tabs: Vec<Json> = said(&told, "open_tab");
    app.click("#droid-attention-card >> role:button \"Open file\"");
    app.frames(5);
    assert_eq!(asked(&told, "roster_open").last().map(|o| o["session"].clone()), Some(json!("a1")));
    assert!(app.wait_until(|_| said(&told, "open").last() == Some(&json!({ "session": "c-a1", "beside": "c-lead", "add": false }))), "{:?}", told.borrow());
    assert_eq!(asked(&told, "files_open_path").last().map(|o| (o["workstream"].clone(), o["path"].clone())), Some((json!("lead"), json!("plan.md"))));
    let opened: Vec<Json> = said(&told, "open_tab")[tabs.len()..].to_vec();
    assert!(opened.iter().all(|t| t["kind"] != "droid-agents") && !opened.is_empty(), "{opened:?}");
    let open = asked(&told, "attention_clear").last().cloned().unwrap();
    assert_eq!((&open["workstream"], &open["path"]), (&json!("lead"), &json!("plan.md")));
    let cleared = play.proxy.borrow().attention_clears("lead", &Clear::Path("plan.md".into()));
    let ids: Vec<(&str, &str)> = cleared.iter().map(|c| (c["sessionId"].as_str().unwrap(), c["action"]["requestId"].as_str().unwrap())).collect();
    assert_eq!(ids, [("lead", "l1"), ("a1", "q1"), ("a2", "q2")]);
    ok(&app, &told, "opened");

    // Droid drops Parser's: the card moves to Tests; then Tests': gone.
    assert!(play.proxy.borrow_mut().agent_requests.heard("a1", tickets.0, &frame(vec![])));
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.tree().contains("\"Check it · plan.md\"")), "{}", app.tree());
    assert!(play.proxy.borrow_mut().agent_requests.heard("a2", tickets.1, &frame(vec![])));
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("#droid-attention-card").is_none()), "{}", app.tree());
    // No roster shows it any longer: its agents let go.
    play.proxy.borrow_mut().roster_show("droid", "lead", false);
    let wanted = play.proxy.borrow().agent_requests_wanted();
    assert_eq!(play.proxy.borrow_mut().agent_requests.want(wanted).let_go.len(), 2);
    ok(&app, &told, "cleared");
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

/// An archived lead chat preceding an active lead chat for the same workstream
/// must not shadow the active chat: the rendered lead activity line and roster
/// remain visible instead of being suppressed by `lead_cards::line`.
#[test]
fn archived_lead_chat_preceding_active_lead_chat_keeps_activity_line_and_roster_visible() {
    let play = Rc::new(Play::default());
    let v2 = json!({ "harness": "droid", "modelOptions": { "missionMode": "v2" } });
    play.proxy.borrow_mut().chats_read(
        Some("d"),
        &json!([
            { "id": "c-lead-old", "deviceId": "d", "title": "Archived Lead", "archived": true, "createdAt": "2026-11-01T00:00:00Z", "harnessSessionId": "lead", "parentChatId": null, "config": v2 },
            { "id": "c-lead", "deviceId": "d", "title": "Active Lead", "archived": false, "createdAt": "2026-11-02T00:00:00Z", "harnessSessionId": "lead", "parentChatId": null, "config": v2 },
        ]),
    );
    let (mut app, told) = page(play.clone());
    publish(&app, &play);
    pump(&mut app, &play);
    {
        let mut p = play.proxy.borrow_mut();
        let ticket = p.read_wanted().unwrap();
        p.read_answered(
            ticket,
            Some(json!([{ "sessionId": "lead", "agents": [
                { "sessionId": "a1", "status": "working", "title": "Parser" },
            ] }])),
        );
    }
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("role:button \"Parser\"").is_some()), "{}", app.tree());
    assert!(app.wait_until(|a| a.find("#droid-activity-line").is_some()), "activity line suppressed: {}", app.tree());
    ok(&app, &told, "active lead line and roster visible");
}
