//! A workstream's Shared files tab (B16b: plugins-builtin/droid
//! files_tab.luau), headless in a lead's chat panel
//! (ui/droid_files_fixture.luau), with the real proxy behind it: the
//! plugin's asks (`droid_call` `files_*`, `droid_watch_files`) go to a
//! `Proxy`'s `files` and `folders` (files.rs, shared_folder.rs), its folder's
//! listing landed by the test, and what the proxy publishes is what the tab
//! draws. Then the panel's empty page offering it (letter D) and Migration's
//! document chips opening it (ui/droid_migration_fixture.luau).

use std::{cell::RefCell, rc::Rc};

use serde_json::{Value as Json, json};
use zgx_script::{ScriptHost, Value, testing::TestApp};

use super::super::{SetPlugins, builtin_dir, examples_tests::builtin, serve_own, serve_surface, json_value, lend_design_system, locales, value_json};
use super::shared_files::tests::sample_docs;

type Told = Rc<RefCell<Vec<(String, String)>>>;
type Plain = super::Proxy<(), (), ()>;

/// The proxy as the bridge drives it, played by the test: the asks heard,
/// done in `pump`.
#[derive(Default)]
struct Play {
    proxy: RefCell<Plain>,
    watches: RefCell<Vec<Json>>,
    ops: RefCell<Vec<super::files::Op>>,
    /// The folder's listing lands when asked (else it stays loading).
    deliver: RefCell<bool>,
    /// The transfers' asks (B16d), the answers among them done in `pump`.
    transfers: RefCell<Vec<super::files_transfers::Ask>>,
    /// The Tasks tabs' asks (`droid_watch_tasks`), done in `pump`.
    task_watches: RefCell<Vec<Json>>,
    /// The folder's tasks, when set: listed in place of the files, each
    /// `(document id, path, body)`, their reads answered with the body.
    tasks: RefCell<Option<Vec<(String, String, String)>>>,
}

const LEAD_ROWS: fn() -> Json = || json!([{ "id": "lead", "chat": "c-lead", "title": "Port billing", "agents": 0, "state": "idle", "sessions": ["lead"] }]);

const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

fn listing() -> Json {
    let docs: Vec<Json> = sample_docs().iter().map(|d| json!({ "id": d.id, "path": d.path, "version": d.version, "updatedAt": d.updated_at })).collect();
    json!({ "documents": docs, "truncated": true })
}

/// The plugin in `fixture`, its host's store and Droid asks played here.
fn page_in(fixture: &str, play: Rc<Play>) -> (TestApp, Told) {
    let entry = crate::ui_dir().join(fixture);
    let item = builtin("droid");
    let told: Told = Told::default();
    let heard = told.clone();
    let app = TestApp::new(move |runtime| {
        let host = lend_design_system(ScriptHost::new(runtime, &entry), &entry);
        serve_surface(&host);
        serve_own(&host, "droid");
        locales::publish(&host, "droid", &builtin_dir().join("droid"));
        for name in ["result", "ack", "menus", "toast", "problem", "add_page", "droid_watch", "droid_watch_progress", "droid_watch_session", "open_tab", "close_tab", "cost", "palette_source", "open_url"] {
            let (heard, key) = (heard.clone(), name.to_string());
            host.action(format!("plugin.droid.{name}"), move |v: Value| heard.borrow_mut().push((key.clone(), v.to_json())));
        }
        {
            let (heard, play) = (heard.clone(), play.clone());
            host.action("plugin.droid.droid_watch_files", move |v: Value| {
                heard.borrow_mut().push(("droid_watch_files".into(), v.to_json()));
                play.watches.borrow_mut().push(value_json(&v));
            });
        }
        {
            let (heard, play) = (heard.clone(), play.clone());
            host.action("plugin.droid.droid_watch_tasks", move |v: Value| {
                heard.borrow_mut().push(("droid_watch_tasks".into(), v.to_json()));
                play.task_watches.borrow_mut().push(value_json(&v));
            });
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
        let (asks, play, may) = (heard.clone(), play.clone(), item.clone());
        host.async_action("plugin.droid.droid_call", move |v: Value| {
            let v = value_json(&v);
            asks.borrow_mut().push(("droid_call".into(), v.to_string()));
            let answer = match super::call(&v, |p| may.may(p)) {
                Ok(super::Asked::Files(op)) => {
                    play.ops.borrow_mut().push(op);
                    Ok(Json::Null)
                }
                Ok(super::Asked::Transfer(ask)) => {
                    play.transfers.borrow_mut().push(ask);
                    Ok(Json::Null)
                }
                // (As automations_bridge.rs: the view set, then published in `pump`.)
                Ok(super::Asked::TasksView { workstream, view }) => play.proxy.borrow_mut().tasks.set(&workstream, &view).map(|()| Json::Null),
                Ok(_) => Ok(Json::Null),
                Err(e) => Err(e),
            };
            async move { answer.map(|a| json_value(&a)) }
        });
        host.set_plugins(item.plugin().into_iter().collect());
        host
    });
    app.ui.scene.borrow_mut().resize(1100., 800.);
    app.frames(10);
    (app, told)
}

/// The proxy publishing, the lead's row listed with its chat, spawning any
/// newly-needed off-thread picture decodes on `executor`.
fn publish_now(host: &ScriptHost, executor: &Rc<RefCell<zgx::task::LocalExecutor>>, play: &Rc<Play>) {
    let (out, to_load) = {
        let mut proxy = play.proxy.borrow_mut();
        let mut out = proxy.published();
        out["workstreams"] = LEAD_ROWS();
        let to_load = super::bridge::host_pictures(host, &mut proxy.lent_images, &mut out);
        (out, to_load)
    };
    for (key, file) in to_load {
        let (host, exec, play) = (host.clone(), executor.clone(), play.clone());
        executor.borrow_mut().spawn(async move {
            let outcome = super::bridge::load_picture(file.clone()).await;
            let republish = super::bridge::picture_loaded(&host, &mut play.proxy.borrow_mut().lent_images, &key, &file, outcome);
            if republish {
                publish_now(&host, &exec, &play);
            }
        });
    }
    host.shared("plugin.droid.droid", Value::Nil).set(json_value(&out));
}

/// The proxy publishing, the lead's row listed with its chat.
fn publish(app: &TestApp, play: &Rc<Play>) {
    publish_now(&app.host, &app.executor, play);
}

/// The folder listed now, if the test lets it land.
fn land(play: &Play, space: &str) {
    if !*play.deliver.borrow() {
        return;
    }
    let mut proxy = play.proxy.borrow_mut();
    let Some(ticket) = proxy.folders.list_wanted(space) else { return };
    let tasks = play.tasks.borrow();
    let Some(tasks) = tasks.as_ref() else {
        proxy.folders.listed(space, ticket, Some(&listing()));
        return;
    };
    // (Each task's version its body, so a changed task is read again; the
    // file's time the task's own `updated_at`.)
    let docs: Vec<Json> = tasks
        .iter()
        .map(|(id, path, body)| {
            let updated = serde_json::from_str::<Json>(body).unwrap()["updated_at"].clone();
            json!({ "id": id, "path": path, "version": format!("v{}", body.len()), "updatedAt": updated })
        })
        .collect();
    let super::shared_folder::Listed::Done { reads, .. } = proxy.folders.listed(space, ticket, Some(&json!({ "documents": docs }))) else { return };
    for r in reads {
        let body = tasks.iter().find(|(id, ..)| *id == r.id).map(|(.., b)| b.clone()).unwrap();
        proxy.folders.read_landed(space, &r.id, &r.version, r.ticket, Some(&json!({ "text": body })));
    }
}

/// What the plugin asked, done as the bridge does it, then published; a few
/// rounds, so what a change asks next is done too.
fn pump(app: &mut TestApp, play: &Rc<Play>) {
    for _ in 0..4 {
        app.frames(3);
        let watches: Vec<Json> = play.watches.borrow_mut().drain(..).collect();
        for w in &watches {
            play.proxy.borrow_mut().files.show("droid", w["workstream"].as_str().unwrap(), w["on"] == true);
        }
        let watches: Vec<Json> = play.task_watches.borrow_mut().drain(..).collect();
        for w in &watches {
            let starts = play.proxy.borrow_mut().show_tasks("droid", w["workstream"].as_str().unwrap(), w["on"] == true);
            for s in starts.iter().filter(|s| s.list_now) {
                land(play, &s.space);
            }
        }
        let starts = play.proxy.borrow_mut().read_files();
        for s in starts.iter().filter(|s| s.list_now) {
            land(play, &s.space);
        }
        let ops: Vec<super::files::Op> = play.ops.borrow_mut().drain(..).collect();
        for op in ops {
            let list = play.proxy.borrow_mut().files_act(op);
            if let Some(space) = list {
                land(play, &space);
            }
        }
        // (A transfer's answers as the bridge takes them; what runs, the
        // test sets.)
        let asks: Vec<super::files_transfers::Ask> = play.transfers.borrow().clone();
        for ask in asks {
            use super::files_transfers::Ask;
            let mut proxy = play.proxy.borrow_mut();
            match ask {
                Ask::Answer { workstream, answer } => proxy.transfers.answer(&workstream, answer),
                Ask::Cancel { workstream } => proxy.transfers.cancel(&workstream),
                Ask::Dismiss { workstream, download } => proxy.transfers.dismiss(&workstream, download),
                _ => {}
            }
        }
        play.transfers.borrow_mut().clear();
        let (reads, _) = play.proxy.borrow_mut().files_due(false, false);
        for (space, r) in &reads {
            // (A picture's bytes for an image: a 1×1 PNG.)
            let answer = if r.id.ends_with(".png") { json!({ "contentType": "image/png", "base64": PNG }) } else { json!({ "text": "# Read me" }) };
            play.proxy.borrow_mut().folders.read_landed(space, &r.id, &r.version, r.ticket, Some(&answer));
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

/// The explorer as the proxy publishes it now.
fn explorer(play: &Play) -> Json {
    play.proxy.borrow().published()["files"]["lead"]["explorer"].clone()
}

/// The rows' names as the proxy orders them.
fn names(play: &Play) -> Vec<String> {
    explorer(play)["rows"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap().to_string()).collect()
}

/// The id of the proxy's row named `name`.
fn row_id(play: &Play, name: &str) -> Json {
    explorer(play)["rows"].as_array().unwrap().iter().find(|r| r["name"] == name).unwrap_or_else(|| panic!("{name}"))["id"].clone()
}

/// Where row `name`'s file icon sits, across, as the tree says (the row's
/// last glyph before its words: a chevron comes first).
fn icon_x(tree: &str, name: &str) -> f32 {
    let lines: Vec<&str> = tree.lines().collect();
    let at = lines.iter().position(|l| l.contains(&format!("button \"{name}\""))).unwrap_or_else(|| panic!("{name}: {tree}"));
    let depth = lines[at].len() - lines[at].trim_start().len();
    let x = |l: &str| -> f32 { l.rsplit(' ').nth(1).unwrap().split(',').next().unwrap().parse().unwrap() };
    lines[at + 1..]
        .iter()
        .take_while(|l| l.len() - l.trim_start().len() > depth)
        .filter(|l| l.contains(" img ") && !l.ends_with("hidden"))
        .map(|l| x(l))
        .fold(f32::MIN, f32::max)
}

fn ok(app: &TestApp, told: &Told, at: &str) {
    assert_eq!(app.error(), None, "{at}");
    assert!(said(told, "problem").is_empty() && said(told, "toast").is_empty(), "{at}: {:?}", told.borrow());
}

/// The rows drawn in the order the proxy gives them.
fn drawn_in_order(app: &mut TestApp, play: &Play, at: &str) {
    let tree = app.tree();
    let names = names(play);
    let mut last = 0;
    for n in &names {
        let found = tree[last..].find(&format!("button \"{n}\"")).unwrap_or_else(|| panic!("{at}: {n} after the one before, of {names:?}: {tree}"));
        last += found + 1;
    }
}

/// The tab, in the proxy's hands: its folder listed while it's drawn, its
/// states, rows, headers, folders opened in place, keys, clicks, crumbs, a
/// file opened and left, a search, the grid and its keys, the 500 footer,
/// and the watch let go as it closes. Each as Factory's explorer (`Ooc`,
/// `boc`, `goc`, `ooc`, `XAo`, `oe`, `ne`, `tvo`; files_tab.luau names
/// the lines).
#[test]
fn the_shared_files_tab_draws_the_proxys_explorer_and_asks_for_each_change() {
    let play = Rc::new(Play::default());
    {
        // The workstreams' listing: the lead's shared folder.
        let mut proxy = play.proxy.borrow_mut();
        let ticket = proxy.read_wanted().unwrap();
        proxy.read_answered(ticket, Some(json!([{ "sessionId": "lead", "spaceId": "sp", "agents": [] }])));
    }
    let (mut app, told) = page_in("droid_files_fixture.luau", play.clone());
    ok(&app, &told, "mounted");

    // The highlighter's extensions, sent once (5.25 Q7).
    pump(&mut app, &play);
    let languages = asked(&told, "files_languages");
    assert_eq!(languages.len(), 1, "{:?}", told.borrow());
    let extensions: Vec<&str> = languages[0]["extensions"].as_array().unwrap().iter().filter_map(Json::as_str).collect();
    for e in ["rs", "luau", "makefile"] {
        assert!(extensions.contains(&e), "{e}: {extensions:?}");
    }

    // Listed, the folder's listing not landed: watched, and loading.
    publish(&app, &play);
    pump(&mut app, &play);
    assert_eq!(said(&told, "droid_watch_files"), [json!({ "workstream": "lead", "on": true })]);
    assert!(app.wait_until(|a| a.tree().contains("\"Loading shared files…\"")), "{}", app.tree());
    ok(&app, &told, "loading");

    // Landed (its first 500): the rows in the proxy's order, the footer.
    *play.deliver.borrow_mut() = true;
    play.proxy.borrow_mut().files.show("droid", "lead", false);
    play.proxy.borrow_mut().read_files();
    play.proxy.borrow_mut().files.show("droid", "lead", true);
    pump(&mut app, &play);
    assert_eq!(names(&play), ["data", "notes", "shots", "README.md"]);
    assert!(app.wait_until(|a| a.find("role:button \"README.md\"").is_some()), "{}", app.tree());
    drawn_in_order(&mut app, &play, "landed");
    let tree = app.tree();
    for text in ["Name", "Modified", "Kind", "Shared files", "Showing the first 500 files", "Folder", "Markdown"] {
        assert!(tree.contains(&format!("\"{text}\"")), "{text}: {tree}");
    }
    let header = |app: &mut TestApp, name: &str| app.bounds(&format!("role:button \"{name}\"")).height;
    assert_eq!(header(&mut app, "Modified"), header(&mut app, "Name"), "the headers on one line");
    ok(&app, &told, "landed");

    // A header sorts its column (`Qic`), the order the proxy's.
    app.click("role:button \"Kind\"");
    pump(&mut app, &play);
    assert_eq!(asked(&told, "files_set").last().unwrap()["column"], "kind", "{:?}", told.borrow());
    drawn_in_order(&mut app, &play, "by kind");
    app.click("role:button \"Name\"");
    pump(&mut app, &play);
    assert_eq!(names(&play), ["data", "notes", "shots", "README.md"], "by name again");
    drawn_in_order(&mut app, &play, "by name");

    // A folder opened in place, its rows a level in.
    app.click("role:button \"Expand notes\"");
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("role:button \"plan.md\"").is_some()), "{}", app.tree());
    drawn_in_order(&mut app, &play, "notes open");
    let tree = app.tree();
    let (folder, child) = (icon_x(&tree, "notes"), icon_x(&tree, "plan.md"));
    assert!(child > folder + 8., "indented: {folder} {child}: {tree}");
    ok(&app, &told, "expanded");

    // Keys (`oe`): a click selects a folder; Down moves; Left goes to the
    // row it's in, then shuts it; Enter enters; Alt+Up goes up again.
    app.click("role:button \"notes\"");
    pump(&mut app, &play);
    assert_eq!(explorer(&play)["active"], row_id(&play, "notes"), "a click selects a folder");
    assert!(explorer(&play)["crumbs"].as_array().unwrap().is_empty(), "not entered");
    app.keys("ArrowDown");
    pump(&mut app, &play);
    let below = names(&play)[names(&play).iter().position(|n| n == "notes").unwrap() + 1].clone();
    assert_eq!(explorer(&play)["active"], row_id(&play, &below), "Down");
    app.keys("ArrowLeft");
    pump(&mut app, &play);
    assert_eq!(explorer(&play)["active"], row_id(&play, "notes"), "Left to the row it's in");
    app.keys("ArrowLeft");
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("role:button \"plan.md\"").is_none()), "Left shuts it: {}", app.tree());
    app.keys("Enter");
    pump(&mut app, &play);
    assert_eq!(explorer(&play)["folder"], "notes", "Enter enters");
    assert!(app.wait_until(|a| a.find("role:button \"Go to parent folder\"").is_some()), "{}", app.tree());
    drawn_in_order(&mut app, &play, "in notes");
    app.keys("alt+ArrowUp");
    pump(&mut app, &play);
    assert_eq!(explorer(&play)["folder"], "", "Alt+Up");
    assert_eq!(explorer(&play)["active"], row_id(&play, "notes"), "the folder left is active");
    // The row's menu, from the keys (`tvo`): a folder downloads whole.
    app.keys("shift+F10");
    assert!(app.wait_until(|a| a.tree().contains("\"Download folder\"")), "{}", app.tree());
    app.keys("Escape");
    app.frames(5);
    ok(&app, &told, "keys");

    // A double click enters; a crumb goes back.
    app.double_click("role:button \"data\"");
    pump(&mut app, &play);
    assert_eq!(explorer(&play)["folder"], "data", "{:?}", told.borrow());
    assert!(app.wait_until(|a| a.find("role:button \"rows.csv\"").is_some()), "{}", app.tree());
    app.click("role:button \"Shared files\"");
    pump(&mut app, &play);
    assert_eq!(explorer(&play)["folder"], "");
    assert!(app.wait_until(|a| a.find("role:button \"README.md\"").is_some()), "{}", app.tree());

    // A file's click opens it; Back returns to the files.
    app.click("role:button \"README.md\"");
    pump(&mut app, &play);
    assert_eq!(asked(&told, "files_open").last().unwrap()["id"], "id-README.md");
    assert!(app.wait_until(|a| a.find("droid-files-back").is_some()), "{}", app.tree());
    assert!(app.find("droid-files-explorer").is_none() || !app.shown("droid-files-explorer"), "the file in the explorer's place");
    app.click("droid-files-back");
    pump(&mut app, &play);
    assert_eq!(asked(&told, "files_back").last().unwrap()["view"], "list");
    assert!(app.wait_until(|a| a.find("role:button \"README.md\"").is_some()), "{}", app.tree());
    ok(&app, &told, "opened");

    // A search: flat, counted.
    app.type_text("role:textbox \"Search\"", "day");
    pump(&mut app, &play);
    assert_eq!(explorer(&play)["query"], "day");
    assert!(app.wait_until(|a| a.tree().contains("\"2 results\"")), "{}", app.tree());
    app.fill("role:textbox \"Search\"", "");
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("role:button \"README.md\"").is_some()), "{}", app.tree());
    ok(&app, &told, "searched");

    // The grid, 300 wide: two tiles a line (`ioc`); Down, Right, Ctrl+Home
    // (`ne`). The view kept in the plugin's store (5.25 Q11).
    app.host.set_state("droid_files_fixture.w", Value::from(300.)).unwrap();
    app.click("droid-files-view-grid");
    pump(&mut app, &play);
    assert_eq!(said(&told, "store_set").last().unwrap(), &json!({ "key": "files_view", "value": "grid" }));
    assert!(app.wait_until(|a| a.find("role:button \"data, folder, 1 item\"").is_some()), "{}", app.tree());
    let (first, second, third) = (app.bounds("role:button \"data, folder, 1 item\""), app.bounds("role:button \"notes, folder, 3 items\""), app.bounds("role:button \"shots, folder, 1 item\""));
    assert!(first.y == second.y && third.y > first.y, "two a line: {first:?} {second:?} {third:?}");
    let tiles = ["data", "notes", "shots", "README.md"];
    app.click("role:button \"data, folder, 1 item\"");
    pump(&mut app, &play);
    assert_eq!(explorer(&play)["active"], row_id(&play, tiles[0]));
    app.keys("ArrowDown");
    pump(&mut app, &play);
    assert_eq!(explorer(&play)["active"], row_id(&play, tiles[2]), "Down a line of two");
    app.keys("ArrowRight");
    pump(&mut app, &play);
    assert_eq!(explorer(&play)["active"], row_id(&play, tiles[3]), "Right");
    app.keys("ctrl+Home");
    pump(&mut app, &play);
    assert_eq!(explorer(&play)["active"], row_id(&play, tiles[0]), "Ctrl+Home");
    ok(&app, &told, "grid");

    // Closed: no longer watched.
    app.host.set_state("droid_files_fixture.shown", Value::from(false)).unwrap();
    pump(&mut app, &play);
    assert_eq!(said(&told, "droid_watch_files").last().unwrap(), &json!({ "workstream": "lead", "on": false }));
    assert!(play.proxy.borrow().published()["files"].as_object().unwrap().is_empty(), "nothing published for a tab not drawn");
    ok(&app, &told, "closed");
}

/// The panel's empty page offers Shared files on a lead's chat, between
/// Migration and Automations (`nMd`, R:784876), letter D (5.25 Q2); and
/// Migration's document chips open it on that file (`onOpenFile`,
/// R:906817).
#[test]
fn shared_files_is_offered_on_a_leads_panel_and_opened_from_migrations_chips() {
    let play = Rc::new(Play::default());
    let (mut app, told) = page_in("droid_migration_fixture.luau", play.clone());
    let ledger = |ledger: bool| json!([{ "id": "lead", "chat": "c-lead", "title": "Port billing", "agents": 0, "state": "idle", "sessions": ["lead"], "ledger": ledger }]);
    let chip = |kind: &str, path: &str| json!({ "kind": kind, "path": path, "name": kind, "extension": ".md" });
    let shown = json!({
        "workstreams": ledger(true),
        "progress": { "lead": { "state": "missing", "key": "m", "working": false, "documents": [chip("promise", "ledger/promise.md")], "file": null } },
    });
    app.host.shared("plugin.droid.droid", Value::Nil).set(json_value(&shown));
    app.frames(10);

    // A chip opens the file in Shared files.
    assert!(app.wait_until(|a| a.find("role:button \"promise.md\"").is_some()), "{}", app.tree());
    app.click("role:button \"promise.md\"");
    assert!(app.wait_until(|_| !said(&told, "open_tab").is_empty()), "{:?}", told.borrow());
    assert_eq!(asked(&told, "files_open_path").last().map(|a| (a["workstream"].clone(), a["path"].clone())), Some((json!("lead"), json!("ledger/promise.md"))));
    assert_eq!(said(&told, "open_tab")[0]["kind"], "droid-files");
    ok(&app, &told, "chip");

    // The empty page: M, D, A in that order; D's click and its letter.
    app.host.set_state("droid_migration_fixture.mode", Value::from("empty")).unwrap();
    assert!(app.wait_until(|a| a.find("#droid-open-files").is_some()), "{}", app.tree());
    let tree = app.tree();
    let at = |id: &str| tree.find(id).unwrap_or_else(|| panic!("{id}: {tree}"));
    assert!(at("droid-open-migration") < at("droid-open-files") && at("droid-open-files") < at("droid-open-automations"), "{tree}");
    assert!(tree.contains("\"D\""), "its letter: {tree}");
    let before = said(&told, "open_tab").len();
    app.click("#droid-open-files");
    assert!(app.wait_until(|_| said(&told, "open_tab").len() == before + 1), "{:?}", told.borrow());
    let tab = said(&told, "open_tab").pop().unwrap();
    assert_eq!(
        (tab["kind"].as_str(), tab["title"].as_str(), tab["icon"].as_str(), tab["data"]["chat"].as_str(), tab["data"]["key"].as_str()),
        (Some("droid-files"), Some("Shared files"), Some("folder"), Some("c-lead"), Some("droid-files:c-lead")),
        "{tab}"
    );
    assert!(super::super::surfaces::tab(&tab).is_ok(), "the host refuses it: {tab}");
    app.host.set_state("droid_migration_fixture.panel_key", json_value(&json!({ "key": "d", "n": 1 }))).unwrap();
    assert!(app.wait_until(|_| said(&told, "open_tab").len() == before + 2), "{:?}", told.borrow());
    ok(&app, &told, "offered");

    // Not a lead's chat: no row, and D opens nothing.
    app.host.shared("plugin.droid.droid", Value::Nil).set(json_value(&json!({ "workstreams": [] })));
    assert!(app.wait_until(|a| a.find("#droid-open-files").is_none()), "{}", app.tree());
    app.host.set_state("droid_migration_fixture.panel_key", json_value(&json!({ "key": "D", "n": 2 }))).unwrap();
    app.frames(10);
    assert_eq!(said(&told, "open_tab").len(), before + 2, "not offered: {:?}", told.borrow());
    ok(&app, &told, "not a lead");
    let _ = play;
}

/// What a Droid chat's session touched, as the Factory desktop app's
/// (1.28.0) Artifacts tool (artifacts_tab.luau, artifacts.rs): offered on
/// the panel's empty page only once there is one (`Nh`, R:910484), letter
/// L; groups in `LBi`'s order (GitHub, Linear, local files by group, Web),
/// pull requests before issues in a group (`Q4d`) whatever their age, a
/// title cleaned of its restated "GitHub PR #12: ", an untitled one named
/// as `L4d` names it, "Linked" for what the person linked (`o5d`), a file
/// under its group with its folder; what the app doesn't draw (a Web
/// document, an action Droid's schema doesn't know) isn't drawn; a group
/// folds under its heading (`AJe`); a row opens its link, a file its app.
#[test]
fn a_chats_artifacts_are_offered_and_grouped_as_factorys_panel() {
    use zeron_proto::droid_session::SessionArtifact;
    let play = Rc::new(Play::default());
    let (mut app, told) = page_in("droid_migration_fixture.luau", play.clone());
    let artifact = |id: &str, url: &str, title: Option<&str>, external: Option<&str>, provider: &str, kind: &str, action: &str, source: &str, at: &str| SessionArtifact {
        id: id.into(),
        url: url.into(),
        title: title.map(Into::into),
        external_id: external.map(Into::into),
        provider: provider.into(),
        kind: kind.into(),
        action: action.into(),
        source: source.into(),
        created_at: at.into(),
        ..Default::default()
    };
    // (As Droid writes them, oldest first.)
    let list = vec![
        artifact("gh:o/r#12", "https://github.com/o/r/pull/12", Some("GitHub PR #12:  Fix the  parser (Public)"), Some("o/r#12"), "github", "pull_request", "merge", "tool", "2026-12-05T10:00:00Z"),
        artifact("lin:FAC-7", "https://linear.app/f/issue/FAC-7", None, Some("FAC-7"), "linear", "issue", "create", "tool", "2026-12-05T11:00:00Z"),
        artifact("web:docs", "https://docs.rs/serde/latest/serde/", None, None, "web", "link", "view", "user_message", "2026-12-05T11:30:00Z"),
        artifact("gh:o/r#3", "https://github.com/o/r/issues/3", Some("GitHub Issue #3: Crash on start"), Some("o/r#3"), "github", "issue", "update", "tool", "2026-12-05T12:00:00Z"),
        artifact("local:report", "file:///home/u/report.pdf", Some("report.pdf"), None, "local", "file", "create", "tool", "2026-12-05T12:10:00Z"),
        artifact("web:doc", "https://example.com/doc", Some("A web document"), None, "web", "document", "create", "tool", "2026-12-05T12:20:00Z"),
        artifact("gh:o/r#9", "https://github.com/o/r/pull/9", Some("Archived one"), Some("o/r#9"), "github", "pull_request", "archive", "tool", "2026-12-05T12:30:00Z"),
    ];
    let published = super::artifacts::published(&list).expect("something to draw");
    let with = |artifacts: Option<&serde_json::Value>| {
        let mut session = json!({});
        if let Some(a) = artifacts {
            session["artifacts"] = a.clone();
        }
        json!({ "workstreams": [], "sessions": { "c-lead": session } })
    };

    // None yet: no row, and L opens nothing.
    app.host.shared("plugin.droid.droid", Value::Nil).set(json_value(&with(None)));
    app.host.set_state("droid_migration_fixture.mode", Value::from("empty")).unwrap();
    assert!(app.wait_until(|a| a.find("#panel-open-browser").is_some()), "{}", app.tree());
    app.frames(10);
    assert!(app.find("#droid-open-artifacts").is_none(), "{}", app.tree());
    app.host.set_state("droid_migration_fixture.panel_key", json_value(&json!({ "key": "l", "n": 1 }))).unwrap();
    app.frames(10);
    assert!(said(&told, "open_tab").is_empty(), "not offered: {:?}", told.borrow());

    // Some: the row, its letter, its click and its key.
    app.host.shared("plugin.droid.droid", Value::Nil).set(json_value(&with(Some(&published))));
    assert!(app.wait_until(|a| a.find("#droid-open-artifacts").is_some()), "{}", app.tree());
    assert!(app.tree().contains("\"L\""), "its letter: {}", app.tree());
    app.click("#droid-open-artifacts");
    assert!(app.wait_until(|_| said(&told, "open_tab").len() == 1), "{:?}", told.borrow());
    let tab = said(&told, "open_tab").pop().unwrap();
    assert_eq!(
        (tab["kind"].as_str(), tab["title"].as_str(), tab["icon"].as_str(), tab["data"]["chat"].as_str(), tab["data"]["key"].as_str()),
        (Some("droid-artifacts"), Some("Artifacts"), Some("link"), Some("c-lead"), Some("droid-artifacts:c-lead")),
        "{tab}"
    );
    assert!(super::super::surfaces::tab(&tab).is_ok(), "the host refuses it: {tab}");
    app.host.set_state("droid_migration_fixture.panel_key", json_value(&json!({ "key": "L", "n": 2 }))).unwrap();
    assert!(app.wait_until(|_| said(&told, "open_tab").len() == 2), "{:?}", told.borrow());
    ok(&app, &told, "offered");

    // The tab: Factory's groups, order, labels and words.
    app.host.set_state("droid_migration_fixture.mode", Value::from("artifacts")).unwrap();
    assert!(app.wait_until(|a| a.find("#droid-artifacts-github").is_some()), "{}", app.tree());
    let tree = app.tree();
    let at = |what: &str| tree.find(what).unwrap_or_else(|| panic!("{what}: {tree}"));
    assert!(
        at("droid-artifacts-github") < at("droid-artifacts-linear")
            && at("droid-artifacts-linear") < at("droid-artifacts-local-documents")
            && at("droid-artifacts-local-documents") < at("droid-artifacts-web"),
        "{tree}"
    );
    assert!(at("\"Fix the parser\"") < at("\"Crash on start\""), "a pull request before a newer issue: {tree}");
    assert!(tree.contains("\"r#12 · Merged "), "{tree}");
    assert!(tree.contains("\"r#3 · Updated "), "{tree}");
    assert!(tree.contains("\"FAC-7\"") && tree.contains("\"Created "), "an untitled issue by its id: {tree}");
    assert!(tree.contains("\"docs.rs/serde/latest/serde/\"") && tree.contains("\"Linked "), "{tree}");
    assert!(tree.contains("\"report.pdf\"") && tree.contains("\"u · Created "), "a file under Documents, by its folder: {tree}");
    for gone in ["A web document", "Archived one"] {
        assert!(!tree.contains(gone), "{gone} isn't drawn: {tree}");
    }
    app.click("role:button \"Fix the parser\"");
    assert!(app.wait_until(|_| !said(&told, "open_url").is_empty()), "{:?}", told.borrow());
    assert_eq!(said(&told, "open_url").pop().unwrap(), json!("https://github.com/o/r/pull/12"));
    app.click("role:button \"report.pdf\"");
    assert!(app.wait_until(|_| !asked(&told, "review_file").is_empty()), "{:?}", told.borrow());
    let file = asked(&told, "review_file").pop().unwrap();
    assert_eq!((file["path"].as_str(), file["how"].as_str()), (Some("/home/u/report.pdf"), Some("open")), "{file}");
    // A group folds under its heading, and opens again.
    app.click("#droid-artifacts-fold-github");
    assert!(app.wait_until(|a| !a.tree().contains("\"Fix the parser\"")), "{}", app.tree());
    assert!(app.tree().contains("\"FAC-7\"") && app.tree().contains("\"report.pdf\""), "only that group folds: {}", app.tree());
    app.click("#droid-artifacts-fold-github");
    assert!(app.wait_until(|a| a.tree().contains("\"Fix the parser\"")), "{}", app.tree());
    ok(&app, &told, "tab");

    // Emptied: Factory's empty words.
    app.host.shared("plugin.droid.droid", Value::Nil).set(json_value(&with(None)));
    assert!(app.wait_until(|a| a.tree().contains("No artifacts yet")), "{}", app.tree());
    ok(&app, &told, "empty");
    let _ = play;
}

/// A workstream's tasks, as the Factory desktop app's (1.28.0) Tasks tab
/// (tasks_tab.luau, tasks.rs), its folder read by the real proxy: offered
/// on the lead's empty page only once there is a task (`TR`, R28:408910),
/// letter T; the List's groups in `E8e`'s order, newest updated first in a
/// group (`q$l`), Done folded until opened (`x$l`), a status of its own under
/// Other with its words as the row's line (`Q$l`); a row opened to its notes
/// and links, a pull request labelled as `oBt` and opened in the browser; a
/// search that matches nothing in Factory's words; the Board's columns
/// (`k$l`, Other once a task has a status of its own) with an empty
/// column's words (`_eo`).
#[test]
fn a_workstreams_tasks_are_offered_and_laid_out_as_factorys_tasks_tab() {
    let play = Rc::new(Play::default());
    {
        let mut proxy = play.proxy.borrow_mut();
        let ticket = proxy.read_wanted().unwrap();
        proxy.read_answered(ticket, Some(json!([{ "sessionId": "lead", "spaceId": "sp", "agents": [] }])));
    }
    *play.deliver.borrow_mut() = true;
    *play.tasks.borrow_mut() = Some(Vec::new());
    let (mut app, told) = page_in("droid_migration_fixture.luau", play.clone());
    let task = |id: &str, title: &str, status: &str, updated: &str, more: Json| {
        let mut t = json!({ "id": id, "title": title, "status": status, "created_at": "2026-12-05T08:00:00Z", "updated_at": updated });
        t.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        (format!("doc-{id}"), format!("tasks/{id}/task.json"), t.to_string())
    };

    // None yet: no row, and T opens nothing.
    app.host.set_state("droid_migration_fixture.mode", Value::from("empty")).unwrap();
    publish(&app, &play);
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("#droid-open-files").is_some()), "{}", app.tree());
    assert_eq!(said(&told, "droid_watch_tasks"), [json!({ "workstream": "lead", "on": true })], "read to know whether to offer it");
    assert_eq!(play.proxy.borrow().published()["tasks"]["lead"]["state"], "ready");
    assert!(app.find("#droid-open-tasks").is_none(), "{}", app.tree());
    app.host.set_state("droid_migration_fixture.panel_key", json_value(&json!({ "key": "t", "n": 1 }))).unwrap();
    app.frames(10);
    assert!(said(&told, "open_tab").is_empty(), "not offered: {:?}", told.borrow());

    // Some: the row, its letter, its click and its key.
    *play.tasks.borrow_mut() = Some(vec![
        task("TASK-1", "Write the parser", "in_progress", "2026-12-05T10:00:00Z", json!({
            "created_at": "2026-12-05T09:00:00Z",
            "notes": "Parse the ledger's lines",
            "links": [{ "document": { "path": "notes/plan.md" } }, { "pr_url": "https://github.com/o/r/pull/12" }],
        })),
        task("TASK-2", "Ship the docs", "in_progress", "2026-12-05T11:00:00Z", json!({
            "created_at": "2026-12-05T07:00:00Z",
            "links": [{ "session_id": "agent-1" }],
        })),
        task("TASK-3", "Review the API", "in_review", "2026-12-05T09:00:00Z", json!({})),
        task("TASK-4", "Old cleanup", "done", "2026-12-05T08:30:00Z", json!({})),
        task("TASK-5", "Polish the UI", "Polish the UI: blocked on design", "2026-12-05T08:40:00Z", json!({})),
    ]);
    land(&play, "sp");
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("#droid-open-tasks").is_some()), "{}", app.tree());
    let tree = app.tree();
    let at = |id: &str| tree.find(id).unwrap_or_else(|| panic!("{id}: {tree}"));
    // (`Tbh`'s order: progress, tasks, then files; Agents first, deviation 169.)
    assert!(at("droid-open-agents") < at("droid-open-tasks") && at("droid-open-tasks") < at("droid-open-files"), "{tree}");
    assert!(tree.contains("\"T\""), "its letter: {tree}");
    app.click("#droid-open-tasks");
    assert!(app.wait_until(|_| said(&told, "open_tab").len() == 1), "{:?}", told.borrow());
    let tab = said(&told, "open_tab").pop().unwrap();
    assert_eq!(
        (tab["kind"].as_str(), tab["title"].as_str(), tab["icon"].as_str(), tab["data"]["chat"].as_str(), tab["data"]["key"].as_str()),
        (Some("droid-tasks"), Some("Tasks"), Some("clipboard"), Some("c-lead"), Some("droid-tasks:c-lead")),
        "{tab}"
    );
    assert!(super::super::surfaces::tab(&tab).is_ok(), "the host refuses it: {tab}");
    app.host.set_state("droid_migration_fixture.panel_key", json_value(&json!({ "key": "T", "n": 2 }))).unwrap();
    assert!(app.wait_until(|_| said(&told, "open_tab").len() == 2), "{:?}", told.borrow());
    ok(&app, &told, "offered");

    // The List: Factory's groups and order, Done folded, Other's line.
    app.host.set_state("droid_migration_fixture.mode", Value::from("tasks")).unwrap();
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("#droid-tasks-list").is_some()), "{}", app.tree());
    let tree = app.tree();
    let at = |what: &str| tree.find(what).unwrap_or_else(|| panic!("{what}: {tree}"));
    assert!(
        at("\"Review the API\"") < at("\"Ship the docs\"")
            && at("\"Ship the docs\"") < at("\"Write the parser\"")
            && at("\"Write the parser\"") < at("\"Polish the UI\"")
            && at("\"Polish the UI\"") < at("droid-tasks-head-done"),
        "{tree}"
    );
    assert!(tree.contains("\"blocked on design\""), "a status of its own, under its title: {tree}");
    assert!(tree.contains("\"TASK-1\""), "{tree}");
    assert!(!tree.contains("Old cleanup"), "Done starts folded: {tree}");
    app.click("#droid-tasks-head-done");
    pump(&mut app, &play);
    let views = asked(&told, "tasks_view");
    assert_eq!(views.last().unwrap()["open"].as_array().map(|o| o.iter().any(|g| g == "done")), Some(true), "{:?}", told.borrow());
    assert_eq!(views.iter().filter(|v| v.get("query").is_some()).count(), 1, "the search sent once a change, not once a publish: {views:?}");
    assert!(app.wait_until(|a| a.tree().contains("\"Old cleanup\"")), "{}", app.tree());
    ok(&app, &told, "list");

    // A row opened: its notes and links; the pull request opens its page.
    app.click("role:button \"Expand: Write the parser\"");
    assert!(app.wait_until(|a| a.tree().contains("\"Parse the ledger's lines\"")), "{}", app.tree());
    let tree = app.tree();
    assert!(tree.contains("\"notes/plan.md\"") && tree.contains("\"r #12\""), "{tree}");
    app.click("role:button \"r #12\"");
    assert!(app.wait_until(|_| !said(&told, "open_url").is_empty()), "{:?}", told.borrow());
    assert_eq!(said(&told, "open_url").pop().unwrap(), json!("https://github.com/o/r/pull/12"));
    ok(&app, &told, "row");

    // A search that matches nothing, in Factory's words; cleared, the rows.
    app.type_text("role:textbox \"Search tasks\"", "zzz");
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.tree().contains("No tasks match \u{201c}zzz\u{201d}")), "{}", app.tree());
    app.fill("role:textbox \"Search tasks\"", "");
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.tree().contains("\"Review the API\"")), "{}", app.tree());
    ok(&app, &told, "searched");

    // Filter menu: pick "Done", assert tasks_view payload and the List, then toggle it off.
    app.click("#droid-tasks-filter");
    assert!(app.wait_until(|a| a.find("role:menuitemcheckbox \"Done\"").is_some()), "{}", app.tree());
    app.click("role:menuitemcheckbox \"Done\"");
    pump(&mut app, &play);
    assert_eq!(asked(&told, "tasks_view").last().unwrap()["statuses"], json!(["done"]));
    assert!(app.wait_until(|a| a.tree().contains("\"Old cleanup\"") && !a.tree().contains("\"Review the API\"")), "{}", app.tree());
    app.click("role:menuitemcheckbox \"Done\"");
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.tree().contains("\"Review the API\"") && a.tree().contains("\"Ship the docs\"")), "{}", app.tree());
    app.keys("Escape");
    app.frames(3);
    ok(&app, &told, "filtered");

    // Display menu: pick Created and Oldest first, assert tasks_view payloads and order.
    // Updated desc: Ship the docs (11:00) before Write the parser (10:00).
    // Created desc: Write the parser (09:00) before Ship the docs (07:00).
    // Created asc (Oldest first): Ship the docs (07:00) before Write the parser (09:00).
    app.click("#droid-tasks-display");
    assert!(app.wait_until(|a| a.find("role:menuitemcheckbox \"Created\"").is_some()), "{}", app.tree());
    app.click("role:menuitemcheckbox \"Created\"");
    pump(&mut app, &play);
    assert_eq!(asked(&told, "tasks_view").last().unwrap()["sort"], json!("created"));
    assert!(app.wait_until(|a| {
        let t = a.tree();
        t.find("\"Write the parser\"").zip(t.find("\"Ship the docs\"")).is_some_and(|(w, s)| w < s)
    }), "{}", app.tree());
    app.click("role:menuitemcheckbox \"Oldest first\"");
    pump(&mut app, &play);
    assert_eq!(asked(&told, "tasks_view").last().unwrap()["descending"], json!(false));
    assert!(app.wait_until(|a| {
        let t = a.tree();
        t.find("\"Ship the docs\"").zip(t.find("\"Write the parser\"")).is_some_and(|(s, w)| s < w)
    }), "{}", app.tree());
    app.keys("Escape");
    app.frames(3);
    ok(&app, &told, "sorted");

    // The Board: its columns in order, Other among them, an empty one's words.
    app.click("role:radio \"Board\"");
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("#droid-tasks-board").is_some()), "{}", app.tree());
    let tree = app.tree();
    let columns = ["waiting_on_you", "in_review", "in_progress", "todo", "other", "done", "canceled"].map(|g| at_or(&tree, &format!("droid-tasks-column-{g}")));
    assert!(columns.windows(2).all(|w| w[0] < w[1]), "{columns:?}: {tree}");
    assert!(tree.contains("\"Nothing is waiting on you\"") && tree.contains("\"Old cleanup\""), "{tree}");
    ok(&app, &told, "board");

    // Reopening the tab keeps Board and does not send layout = "list" on mount.
    app.host.set_state("droid_migration_fixture.mode", Value::from("tab")).unwrap();
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("#droid-tasks").is_none()), "{}", app.tree());
    app.host.set_state("droid_migration_fixture.mode", Value::from("tasks")).unwrap();
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("#droid-tasks-board").is_some()), "{}", app.tree());
    let list_views: Vec<_> = asked(&told, "tasks_view")
        .into_iter()
        .filter(|v| v.get("layout").and_then(Json::as_str) == Some("list"))
        .collect();
    assert!(list_views.is_empty(), "reopening sent layout=list: {list_views:?}");
    ok(&app, &told, "reopened");

    // Failed listing with no cached tasks shows the failure copy instead of "No tasks yet".
    let mut failed = play.proxy.borrow().published();
    failed["workstreams"] = LEAD_ROWS();
    failed["tasks"]["lead"]["state"] = json!("failed");
    failed["tasks"]["lead"]["count"] = json!(0);
    app.host.shared("plugin.droid.droid", Value::Nil).set(json_value(&failed));
    assert!(app.wait_until(|a| a.tree().contains("Could not load tasks")), "{}", app.tree());
    assert!(!app.tree().contains("No tasks yet"), "{}", app.tree());
    ok(&app, &told, "failed");
}

fn at_or(tree: &str, what: &str) -> usize {
    tree.find(what).unwrap_or_else(|| panic!("{what}: {tree}"))
}

/// The open file (B16c), as Factory's `zoc` draws it: Zeron's files pane,
/// the folder's tree beside the file opened to it, the header's Back,
/// Reload and Copy, a file opened from the tree, an image from its bytes,
/// and Escape back to the files (`Hoc`).
#[test]
fn an_open_file_shows_beside_its_folders_tree_with_factorys_header() {
    let play = Rc::new(Play::default());
    {
        let mut proxy = play.proxy.borrow_mut();
        let ticket = proxy.read_wanted().unwrap();
        proxy.read_answered(ticket, Some(json!([{ "sessionId": "lead", "spaceId": "sp", "agents": [] }])));
    }
    *play.deliver.borrow_mut() = true;
    let (mut app, told) = page_in("droid_files_fixture.luau", play.clone());
    publish(&app, &play);
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("role:button \"README.md\"").is_some()), "{}", app.tree());
    // Nothing open: no open file's pane under the folder (R30: its empty
    // tree said "This folder is empty" below the rows).
    assert!(!app.tree().contains("This folder is empty"), "{}", app.tree());

    // Opened: the tree beside it, the file read, Factory's header.
    app.click("role:button \"README.md\"");
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("files-tree-beside").is_some() && a.tree().contains("Read me")), "{}", app.tree());
    let tree = app.tree();
    for want in ["\"Back to files\"", "\"Reload file\"", "\"Copy contents\"", "\"notes\"", "\"shots\""] {
        assert!(tree.contains(want), "{want}: {tree}");
    }
    ok(&app, &told, "opened");

    // Escape at once, nothing clicked since the row (R31: the row that had
    // the focus went with the list), then with the text clicked (R30: a
    // click on the body took the focus out of the open file): each time
    // back to the files.
    for (n, click) in [(1, false), (2, true)] {
        if click {
            app.click("role:button \"README.md\"");
            pump(&mut app, &play);
            assert!(app.wait_until(|a| a.tree().contains("Read me")), "{}", app.tree());
            app.click("\"Read me\"");
        }
        app.keys("Escape");
        pump(&mut app, &play);
        assert_eq!(asked(&told, "files_back").len(), n, "click {click}: {:?}", told.borrow());
        assert!(app.wait_until(|a| a.shown("role:button \"README.md\"")), "{}", app.tree());
    }
    app.click("role:button \"README.md\"");
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.tree().contains("Read me")), "{}", app.tree());

    // Reload asks the proxy.
    app.click("droid-files-reload");
    pump(&mut app, &play);
    assert_eq!(asked(&told, "files_reload").len(), 1, "{:?}", told.borrow());

    // A file chosen in the tree opens from it (the pane narrow here: the
    // tree brought over the file); an image shows its bytes.
    app.click("role:button \"Toggle File Tree\"");
    app.frames(20);
    app.click("role:treeitem \"shots\"");
    assert!(app.wait_until(|a| a.find("role:treeitem \"home.png\"").is_some_and(|_| a.shown("role:treeitem \"home.png\""))), "{}", app.tree());
    app.frames(5);
    app.click("role:treeitem \"home.png\"");
    pump(&mut app, &play);
    let opened = asked(&told, "files_open");
    assert_eq!((opened.last().unwrap()["id"].as_str(), opened.last().unwrap()["from_tree"].as_bool()), (Some("id-shots/home.png"), Some(true)));
    let doc = play.proxy.borrow().published()["files"]["lead"]["open"]["doc"].clone();
    let file = doc["file"].as_str().unwrap_or_default().to_string();
    assert!(std::path::Path::new(&file).is_file(), "the bytes in a file of their own: {doc}");
    assert_eq!(play.proxy.borrow().published()["files"]["lead"]["open"]["doc"]["content_type"], "image/png");
    assert!(app.wait_until(|a| a.tree().contains("\"Image home.png\"") || a.tree().contains("img \"home.png\"")), "{}", app.tree());
    let while_open = app.host.image_cache_stats().0;
    assert!(!app.tree().contains("Copy contents"), "no Copy for a picture: {}", app.tree());
    ok(&app, &told, "image");

    // host_pictures: off-thread decode + eviction. A missing file is retried
    // once it appears; a bad file stays Failed even if later replaced with a
    // PNG; a second window's ScriptHost receives host.image for the same key;
    // closing the picture's tab evicts it.
    {
        use base64::Engine as _;
        let png = base64::engine::general_purpose::STANDARD.decode(PNG).unwrap();
        let pump_pictures = |app: &mut TestApp, host: &ScriptHost, lent: &Rc<RefCell<std::collections::HashMap<String, super::PictureState>>>, out: &mut Json| {
            let to_load = super::bridge::host_pictures(host, &mut lent.borrow_mut(), out);
            for (key, file) in to_load {
                let (host, lent) = (host.clone(), lent.clone());
                app.executor.borrow_mut().spawn(async move {
                    let outcome = super::bridge::load_picture(file.clone()).await;
                    super::bridge::picture_loaded(&host, &mut lent.borrow_mut(), &key, &file, outcome);
                });
            }
            assert!(app.wait_until(|_| !lent.borrow().values().any(|s| *s == super::PictureState::Loading)), "picture load did not settle");
        };

        let host1 = app.host.clone();
        let lent = Rc::new(RefCell::new(std::collections::HashMap::new()));
        let before_app = host1.image_cache_stats().0;
        let missing_stem = format!("droid-missing-{}", std::process::id());
        let missing_path = std::env::temp_dir().join(format!("{missing_stem}.png"));
        let _ = std::fs::remove_file(&missing_path);
        let mut out = json!({ "files": { "lead": { "open": { "doc": { "content_type": "image/png", "file": missing_path.to_string_lossy() } } } } });
        pump_pictures(&mut app, &host1, &lent, &mut out);
        assert!(out["files"]["lead"]["open"]["doc"].get("image").is_none(), "missing file must not set image");
        assert!(lent.borrow().is_empty(), "read failure must not be cached");
        std::fs::write(&missing_path, &png).unwrap();
        pump_pictures(&mut app, &host1, &lent, &mut out);
        assert!(super::bridge::host_pictures(&host1, &mut lent.borrow_mut(), &mut out).is_empty());
        assert_eq!(out["files"]["lead"]["open"]["doc"]["image"], json!(format!("host:droid-file-{missing_stem}")));
        assert_eq!(host1.image_cache_stats().0, before_app + 1);

        // A second window's ScriptHost on the same thread must also receive host.image for the same key.
        let host2 = ScriptHost::new(&zgx::reactive::Runtime::new(), &crate::ui_dir().join("droid_files_fixture.luau"));
        let lent2 = Rc::new(RefCell::new(std::collections::HashMap::new()));
        let before2 = host2.image_cache_stats().0;
        let mut out2 = json!({ "files": { "lead": { "open": { "doc": { "content_type": "image/png", "file": missing_path.to_string_lossy() } } } } });
        pump_pictures(&mut app, &host2, &lent2, &mut out2);
        let _ = std::fs::remove_file(&missing_path);
        assert!(super::bridge::host_pictures(&host2, &mut lent2.borrow_mut(), &mut out2).is_empty());
        assert_eq!(out2["files"]["lead"]["open"]["doc"]["image"], json!(format!("host:droid-file-{missing_stem}")));
        assert_eq!(host2.image_cache_stats().0, before2 + 1, "second ScriptHost on same thread must receive host.image");

        // Closing the picture's tab evicts it from the host cache.
        let mut closed = json!({ "files": { "lead": {} } });
        assert!(super::bridge::host_pictures(&host2, &mut lent2.borrow_mut(), &mut closed).is_empty());
        assert_eq!(host2.image_cache_stats().0, before2, "closing the picture's tab must evict it");
        assert!(lent2.borrow().is_empty());

        let bad_stem = format!("droid-bad-{}", std::process::id());
        let bad_path = std::env::temp_dir().join(format!("{bad_stem}.svg"));
        std::fs::write(&bad_path, b"<svg/>").unwrap();
        let mut bad = json!({ "files": { "lead": { "open": { "doc": { "content_type": "image/svg+xml", "file": bad_path.to_string_lossy() } } } } });
        pump_pictures(&mut app, &host1, &lent, &mut bad);
        assert!(bad["files"]["lead"]["open"]["doc"].get("image").is_none(), "undecodable image must not set image");
        assert_eq!(lent.borrow().get(&format!("droid-file-{bad_stem}")), Some(&super::PictureState::Failed));
        assert_eq!(host1.image_cache_stats().0, before_app, "replacing open picture must evict the previous one");
        std::fs::write(&bad_path, &png).unwrap();
        pump_pictures(&mut app, &host1, &lent, &mut bad);
        let _ = std::fs::remove_file(&bad_path);
        assert!(bad["files"]["lead"]["open"]["doc"].get("image").is_none(), "decode failure must stay cached");
    }

    // Escape: back to the files (and evicts home.png from app.host).
    app.keys("Escape");
    pump(&mut app, &play);
    assert_eq!(asked(&told, "files_back").len(), 3, "{:?}", told.borrow());
    assert!(app.wait_until(|a| a.shown("role:button \"home.png\"")), "the explorer, the file's row: {}", app.tree());
    assert_eq!(app.host.image_cache_stats().0, while_open - 1, "closing home.png tab must evict it");
    ok(&app, &told, "back");
}

/// Additions and downloads (B16d), as the tab draws the proxy's states
/// (`Doc`, `evo`) and asks for each step: the + menu's picker into the
/// folder shown, the Replace question and its answer, Adding with Cancel,
/// the summary with Details and Dismiss, the open file's Download, and the
/// download's bar with its Cancel. The states are set here as the bridge
/// sets them (files_transfers_bridge.rs).
#[test]
fn additions_and_downloads_show_factorys_bars_and_ask_for_each_step() {
    use super::files_transfers::{AddStatus, Confirm, DownloadStatus};
    use super::shared_upload::{SkipReason, Skipped};
    let play = Rc::new(Play::default());
    {
        let mut proxy = play.proxy.borrow_mut();
        let ticket = proxy.read_wanted().unwrap();
        proxy.read_answered(ticket, Some(json!([{ "sessionId": "lead", "spaceId": "sp", "agents": [] }])));
    }
    *play.deliver.borrow_mut() = true;
    let (mut app, told) = page_in("droid_files_fixture.luau", play.clone());
    publish(&app, &play);
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("role:button \"README.md\"").is_some()), "{}", app.tree());
    let transfer = |op: &str| asked(&told, op);

    // The + menu's Upload files…, into the folder shown.
    app.click("droid-files-add");
    assert!(app.wait_until(|a| a.tree().contains("Upload files…")), "{}", app.tree());
    app.click("role:menuitem \"Upload files…\"");
    pump(&mut app, &play);
    assert_eq!(transfer("files_add").last().unwrap(), &json!({ "op": "files_add", "workstream": "lead", "pick": "files", "folder": "" }));

    // The Replace question: its paths, and Replace answers it.
    let answered = play.proxy.borrow_mut().transfers.confirm("lead", vec!["README.md".into()]);
    publish(&app, &play);
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.tree().contains("Replace existing files?") && a.tree().contains("1 file already exists in the shared folder.")), "{}", app.tree());
    app.click("droid-files-replace-replace");
    pump(&mut app, &play);
    let mut answered = answered;
    assert_eq!(answered.try_recv().ok(), Some(Confirm::Replace));

    // Adding, with Cancel; nothing more added meanwhile.
    play.proxy.borrow_mut().transfers.set_add("lead", Some(AddStatus::Running { done: 1, total: 3 }));
    publish(&app, &play);
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.tree().contains("Adding 1 of 3 files…")), "{}", app.tree());
    assert_eq!(play.proxy.borrow().published()["files"]["lead"]["can_add"], false, "`Ye`");
    app.click("droid-files-add-cancel");
    pump(&mut app, &play);
    assert_eq!(transfer("files_cancel").len(), 1, "{:?}", told.borrow());

    // The summary: Details shows why each was skipped; Dismiss lets it go.
    let skipped = vec![Skipped { path: "id_rsa".into(), reason: SkipReason::Secret }];
    play.proxy.borrow_mut().transfers.set_add("lead", Some(AddStatus::Finished { added: 2, skipped }));
    publish(&app, &play);
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.tree().contains("2 files added, 1 skipped")), "{}", app.tree());
    app.click("droid-files-add-details");
    assert!(app.wait_until(|a| a.tree().contains("id_rsa: looks like a secret, not added")), "{}", app.tree());
    app.click("droid-files-add-dismiss");
    pump(&mut app, &play);
    assert_eq!(transfer("files_dismiss").last().unwrap()["which"], "add");
    assert!(app.wait_until(|a| a.find("droid-files-added").is_none_or(|_| !a.shown("droid-files-added"))), "{}", app.tree());
    ok(&app, &told, "added");

    // The open file's Download, by its id.
    app.click("role:button \"README.md\"");
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.find("droid-files-download").is_some()), "{}", app.tree());
    app.click("droid-files-download");
    pump(&mut app, &play);
    assert_eq!(transfer("files_download").last().unwrap(), &json!({ "op": "files_download", "workstream": "lead", "id": "id-README.md" }));

    // A folder's download under way: its bar, and Cancel abandons it.
    let run = play.proxy.borrow_mut().transfers.start_download("lead", Some(DownloadStatus::Running { name: "notes".into(), done: 1, total: 3 }));
    publish(&app, &play);
    pump(&mut app, &play);
    assert!(app.wait_until(|a| a.tree().contains("Downloading notes: 1 of 3 files") && a.tree().contains("Switching tabs cancels the download.")), "{}", app.tree());
    app.click("droid-files-download-cancel");
    pump(&mut app, &play);
    assert!(!play.proxy.borrow().transfers.download_current("lead", run), "abandoned");
    assert_eq!(play.proxy.borrow().published()["files"]["lead"]["transfer"]["download"], Json::Null);
    ok(&app, &told, "downloaded");
}
