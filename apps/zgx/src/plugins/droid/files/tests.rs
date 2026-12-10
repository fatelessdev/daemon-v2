use super::super::shared_files::tests::{doc, languages, sample_docs};
use super::super::shared_folder::Start;
use super::*;

const WS: &str = "lead";
const SP: &str = "sp";

fn workstreams() -> Json {
    json!([{ "sessionId": WS, "spaceId": SP }, { "sessionId": "other" }])
}

fn listing_of(docs: &[Document]) -> Json {
    let docs: Vec<Json> = docs
        .iter()
        .map(|d| json!({ "id": d.id, "path": d.path, "version": d.version, "updatedAt": d.updated_at, "retiredAt": d.retired.then_some("2026-11-01T00:00:00Z") }))
        .collect();
    json!({ "documents": docs, "truncated": false })
}

/// A drawn tab over a folder listed with `docs`.
fn shown(docs: &[Document]) -> (Files, Folders) {
    let mut files = Files::default();
    files.set_languages(languages());
    let mut folders = Folders::default();
    files.show("droid", WS, true);
    let starts = folders.read_only(READER, &files.wanted(Some(&workstreams())), Files::picks());
    assert_eq!(starts, [Start { space: SP.into(), list_now: true, start_loop: true }], "listed at once when drawn");
    land(&mut folders, Some(listing_of(docs)));
    (files, folders)
}

fn land(folders: &mut Folders, answer: Option<Json>) {
    let ticket = folders.list_wanted(SP).expect("a listing");
    folders.listed(SP, ticket, answer.as_ref());
}

fn view(files: &Files, folders: &Folders) -> Json {
    files.published(Some(&workstreams()), folders).remove(WS).expect("drawn")
}

fn act(files: &mut Files, folders: &Folders, act: Act) -> bool {
    files.act(WS, act, Some(&workstreams()), folders)
}

fn names(view: &Json) -> Vec<String> {
    view["explorer"]["rows"].as_array().unwrap().iter().map(|r| format!("{}{}", "  ".repeat(r["depth"].as_u64().unwrap() as usize), r["name"].as_str().unwrap())).collect()
}

fn set(query: Option<&str>, kind: Option<Option<FileKind>>) -> Act {
    Act::Set { query: query.map(str::to_string), kind, sort: None, column: None, active: None, scroll: None }
}

/// Reads demanded now, landed with `answer` (text, or none: failed).
fn read(files: &Files, folders: &mut Folders, retry: bool, answer: Option<Json>) -> usize {
    let demands = files.demands(Some(&workstreams()), folders);
    let keys = demands.get(SP).cloned().unwrap_or_default();
    let tries = folders.want(READER, SP, &keys, retry);
    for t in &tries {
        folders.read_landed(SP, &t.id, &t.version, t.ticket, answer.as_ref());
    }
    tries.len()
}

#[test]
fn only_a_drawn_tab_reads_its_folder_and_drawn_again_it_lists_at_once() {
    let (mut files, mut folders) = shown(&sample_docs());
    assert_eq!(folders.tick(SP), Some(std::time::Duration::from_secs(15)), "15 s while drawn (Factory's Active)");
    files.show("droid", WS, false);
    assert!(files.wanted(Some(&workstreams())).is_empty());
    folders.read_only(READER, &files.wanted(Some(&workstreams())), Files::picks());
    assert_eq!(folders.tick(SP), None, "none while not drawn (5.25 Q8: no 60 s background pace)");
    assert!(files.published(Some(&workstreams()), &folders).is_empty(), "nothing published for a tab not drawn");
    files.show("droid", WS, true);
    let starts = folders.read_only(READER, &files.wanted(Some(&workstreams())), Files::picks());
    assert_eq!(starts, [Start { space: SP.into(), list_now: true, start_loop: true }]);
    // What it last listed is kept meanwhile: nothing flashes.
    assert_eq!(view(&files, &folders)["state"], "ready");
    // A workstream without a folder: nothing to read, the empty state.
    files.show("droid", "other", true);
    assert_eq!(files.wanted(Some(&workstreams())).len(), 1);
    let other = files.published(Some(&workstreams()), &folders).remove("other").unwrap();
    assert_eq!((other["state"].as_str(), other["can_add"].as_bool()), (Some("empty"), Some(false)));
}

#[test]
fn the_listing_states_follow_bgn_and_ooc() {
    let mut files = Files::default();
    let mut folders = Folders::default();
    files.show("droid", WS, true);
    folders.read_only(READER, &files.wanted(Some(&workstreams())), Files::picks());
    assert_eq!(view(&files, &folders)["state"], "loading");
    land(&mut folders, None);
    assert_eq!(view(&files, &folders)["state"], "error", "failed with nothing listed");
    land(&mut folders, Some(listing_of(&[])));
    assert_eq!(view(&files, &folders)["state"], "empty");
    // Only the Ledger's report: hidden here (`VNo`), so still empty.
    land(&mut folders, Some(listing_of(&[doc(PROGRESS_PATH, "2026-11-01T10:00:00Z")])));
    assert_eq!(view(&files, &folders)["state"], "empty");
    land(&mut folders, Some(listing_of(&sample_docs())));
    // A failed listing after one keeps it.
    land(&mut folders, None);
    let v = view(&files, &folders);
    assert_eq!((v["state"].as_str(), v["truncated"].as_bool(), v["can_add"].as_bool()), (Some("ready"), Some(false), Some(true)));
    let mut more = listing_of(&sample_docs());
    more["truncated"] = json!(true);
    land(&mut folders, Some(more));
    assert_eq!(view(&files, &folders)["truncated"], true, "Showing the first 500");
    // A retired document counts as absent (5.25 Q10).
    let mut retired = sample_docs();
    retired[3].retired = true;
    land(&mut folders, Some(listing_of(&retired)));
    assert!(!names(&view(&files, &folders)).contains(&"README.md".to_string()));
}

#[test]
fn the_explorer_moves_as_factorys_does() {
    let (mut files, folders) = shown(&sample_docs());
    let v = view(&files, &folders);
    assert_eq!(names(&v), ["data", "notes", "shots", "README.md"]);
    assert_eq!((v["explorer"]["parent"].clone(), v["explorer"]["add_folder"].clone()), (Json::Null, json!("")));
    assert_eq!(v["explorer"]["kinds"], json!(["markdown", "text", "data", "image"]));
    assert_eq!(v["explorer"]["sorts"].as_array().unwrap().len(), 6);
    // Expanding a folder makes it active and shows its rows under it.
    act(&mut files, &folders, Act::Toggle { folder: "notes".into() });
    let v = view(&files, &folders);
    assert_eq!(names(&v), ["data", "notes", "  day9.txt", "  day10.txt", "  plan.md", "shots", "README.md"]);
    assert_eq!(v["explorer"]["active"], "folder:notes");
    let day9 = &v["explorer"]["rows"][2];
    assert_eq!((day9["kind"].as_str(), day9["folder_path"].as_str(), day9["document"].as_str()), (Some("text"), Some("notes"), Some("id-notes/day9.txt")));
    assert_eq!(v["explorer"]["rows"][1]["items"], 3);
    // Entering a folder: crumbs, a parent, adds go there.
    act(&mut files, &folders, Act::Folder { folder: "notes".into() });
    let v = view(&files, &folders);
    assert_eq!(v["explorer"]["crumbs"], json!([{ "name": "notes", "path": "notes" }]));
    assert_eq!((v["explorer"]["parent"].as_str(), v["explorer"]["add_folder"].as_str(), v["explorer"]["folder_name"].as_str()), (Some(""), Some("notes"), Some("notes")));
    assert_eq!(v["explorer"]["active"], Json::Null, "entering a child: no row active");
    // Up: the folder left is active.
    act(&mut files, &folders, Act::Parent);
    let v = view(&files, &folders);
    assert_eq!((v["explorer"]["folder"].as_str(), v["explorer"]["active"].as_str()), (Some(""), Some("folder:notes")));
    // A column header flips; the type filter narrows and is cleared.
    act(&mut files, &folders, Act::Set { query: None, kind: None, sort: None, column: Some(SortKey::Modified), active: None, scroll: None });
    assert_eq!(view(&files, &folders)["explorer"]["sort"], json!({ "key": "modified", "direction": "desc" }));
    act(&mut files, &folders, set(None, Some(Some(FileKind::Pdf))));
    let v = view(&files, &folders);
    assert_eq!((v["explorer"]["empty"].as_str(), v["explorer"]["clear_filters"].as_bool()), (Some("no_kind"), Some(true)));
    assert!(v["explorer"]["kinds"].as_array().unwrap().contains(&json!("pdf")), "the chosen kind stays offered");
    act(&mut files, &folders, set(None, Some(None)));
    assert_eq!(view(&files, &folders)["explorer"]["kind"], Json::Null);
}

#[test]
fn a_search_is_flat_counts_its_results_and_adds_go_to_the_root() {
    let (mut files, folders) = shown(&sample_docs());
    act(&mut files, &folders, Act::Folder { folder: "notes".into() });
    act(&mut files, &folders, set(Some("DAY"), None));
    let v = view(&files, &folders);
    assert_eq!(names(&v), ["day9.txt", "day10.txt"]);
    let e = &v["explorer"];
    assert_eq!((e["searching"].as_bool(), e["results"].as_u64(), e["add_folder"].as_str()), (Some(true), Some(2), Some("")), "Q9: adds while searching go to the root");
    assert_eq!((e["crumbs"].clone(), e["parent"].clone()), (json!([]), Json::Null), "no path row while searching");
    assert_eq!(e["rows"][0]["folder_path"], "notes", "a search row says its folder");
    // Up does nothing while searching.
    act(&mut files, &folders, Act::Parent);
    assert_eq!(view(&files, &folders)["explorer"]["folder"], "notes");
    act(&mut files, &folders, set(Some("nothing"), None));
    assert_eq!(view(&files, &folders)["explorer"]["empty"], "no_matching");
}

#[test]
fn a_file_opened_from_a_row_is_read_on_demand_and_back_returns_to_it() {
    let (mut files, mut folders) = shown(&sample_docs());
    act(&mut files, &folders, Act::Open { id: "id-notes/plan.md".into(), from_tree: false });
    let open = view(&files, &folders)["open"].clone();
    assert_eq!((open["file_state"].as_str(), open["doc"]["state"].as_str(), open["by"].as_str()), (Some("present"), Some("loading"), Some("id")));
    assert_eq!(open["crumbs"], json!([{ "name": "notes", "path": "notes" }]));
    assert_eq!(read(&files, &mut folders, false, Some(json!({ "text": "# Plan" }))), 1);
    let open = view(&files, &folders)["open"].clone();
    assert_eq!((open["doc"]["state"].as_str(), open["doc"]["text"].as_str(), open["kind"].as_str()), (Some("ready"), Some("# Plan"), Some("markdown")));
    assert_eq!(read(&files, &mut folders, false, None), 0, "read once a version");
    // Back: the explorer didn't show it, so its folder, the row active.
    act(&mut files, &folders, Act::Back { grid: false });
    let v = view(&files, &folders);
    assert_eq!((v["open"].clone(), v["explorer"]["folder"].as_str(), v["explorer"]["active"].as_str()), (Json::Null, Some("notes"), Some("file:notes/plan.md")));
    // The file's crumbs: that folder on show, the way back active.
    act(&mut files, &folders, Act::Folder { folder: "".into() });
    act(&mut files, &folders, Act::Open { id: "id-notes/plan.md".into(), from_tree: true });
    assert_eq!(view(&files, &folders)["open"]["from_tree"], true);
    act(&mut files, &folders, Act::OpenFolder { folder: "".into() });
    let v = view(&files, &folders);
    assert_eq!((v["open"].clone(), v["explorer"]["active"].as_str()), (Json::Null, Some("folder:notes")));
}

#[test]
fn a_failed_read_says_so_and_is_tried_again_with_each_listing() {
    let (mut files, mut folders) = shown(&sample_docs());
    act(&mut files, &folders, Act::Open { id: "id-README.md".into(), from_tree: false });
    read(&files, &mut folders, false, None);
    assert_eq!(view(&files, &folders)["open"]["doc"]["state"], "error");
    assert_eq!(read(&files, &mut folders, false, None), 0, "not again on an action");
    // The next listing (every 15 s while drawn) tries it again.
    land(&mut folders, Some(listing_of(&sample_docs())));
    assert_eq!(read(&files, &mut folders, true, Some(json!({ "text": "" }))), 1);
    let doc = view(&files, &folders)["open"]["doc"].clone();
    assert_eq!((doc["state"].as_str(), doc["text"].as_str()), (Some("ready"), Some("")), "empty: Zeron's viewer says so");
    // A binary upload: its bytes kept, its type and size published.
    let mut docs = sample_docs();
    docs[4].file = true;
    let (mut files, mut folders) = shown(&docs);
    act(&mut files, &folders, Act::Open { id: "id-shots/home.png".into(), from_tree: false });
    read(&files, &mut folders, false, Some(json!({ "contentType": "image/png", "base64": "iVBORw==" })));
    let doc = view(&files, &folders)["open"]["doc"].clone();
    assert_eq!((doc["state"].as_str(), doc["content_type"].as_str(), doc["size"].as_u64()), (Some("binary"), Some("image/png"), Some(4)));
}

#[test]
fn deleted_follows_factorys_rule_and_shows_the_last_version() {
    let (mut files, mut folders) = shown(&sample_docs());
    act(&mut files, &folders, Act::Open { id: "id-README.md".into(), from_tree: false });
    read(&files, &mut folders, false, Some(json!({ "text": "hello" })));
    let mut newer = sample_docs();
    newer[3].version = "2".into();
    land(&mut folders, Some(listing_of(&newer)));
    // A newer version: the last read stands in until it lands.
    let open = view(&files, &folders)["open"].clone();
    assert_eq!((open["doc"]["text"].as_str(), open["file_state"].as_str()), (Some("hello"), Some("present")));
    // Listed in full without it: deleted, its last version shown.
    let gone: Vec<Document> = sample_docs().into_iter().filter(|d| d.path != "README.md").collect();
    land(&mut folders, Some(listing_of(&gone)));
    let open = view(&files, &folders)["open"].clone();
    assert_eq!((open["file_state"].as_str(), open["last_version"].as_bool(), open["doc"]["text"].as_str()), (Some("deleted"), Some(true), Some("hello")));
    // A short listing without it isn't Deleted (and with nothing read,
    // can't be shown).
    let mut short = listing_of(&gone);
    short["truncated"] = json!(true);
    land(&mut folders, Some(short));
    assert_eq!(view(&files, &folders)["open"]["file_state"], "present");
    // Deleted with nothing ever read: the banner alone.
    let (mut files, mut folders) = shown(&sample_docs());
    act(&mut files, &folders, Act::Open { id: "id-README.md".into(), from_tree: false });
    land(&mut folders, Some(listing_of(&gone)));
    let open = view(&files, &folders)["open"].clone();
    assert_eq!((open["file_state"].as_str(), open["last_version"].as_bool(), open["doc"].clone()), (Some("deleted"), Some(false), Json::Null));
}

#[test]
fn a_path_opens_its_folder_or_the_file_found_there() {
    let (mut files, mut folders) = shown(&sample_docs());
    // A folder: shown, the search cleared.
    act(&mut files, &folders, set(Some("x"), None));
    assert!(act(&mut files, &folders, Act::OpenPath { path: "notes".into() }), "the folder is listed again");
    let v = view(&files, &folders);
    assert_eq!((v["explorer"]["folder"].as_str(), v["explorer"]["query"].as_str(), v["open"].clone()), (Some("notes"), Some(""), Json::Null));
    // A file: looked for by its path.
    act(&mut files, &folders, Act::OpenPath { path: "notes/plan.md".into() });
    let finds = files.finds_due(Some(&workstreams()), &folders, false);
    assert_eq!(finds.len(), 1);
    assert_eq!(view(&files, &folders)["open"]["doc"]["state"], "loading", "present while looked for");
    assert!(files.finds_due(Some(&workstreams()), &folders, true).is_empty(), "one on its way");
    let plan = json!({ "id": "id-notes/plan.md", "path": "notes/plan.md", "version": "1" });
    assert!(files.found(WS, finds[0].ticket, Some(&json!({ "document": plan }))));
    assert_eq!(read(&files, &mut folders, false, Some(json!({ "text": "plan" }))), 1, "then read at the version found");
    let open = view(&files, &folders)["open"].clone();
    assert_eq!((open["by"].as_str(), open["doc"]["text"].as_str()), (Some("path"), Some("plan")));
    // Found, not looked for again with each listing...
    assert!(files.finds_due(Some(&workstreams()), &folders, true).is_empty());
    // ...unless Reload asks.
    assert!(act(&mut files, &folders, Act::Reload));
    let again = files.finds_due(Some(&workstreams()), &folders, false);
    assert_eq!(again.len(), 1);
    // Gone now: deleted, the last version shown.
    files.found(WS, again[0].ticket, Some(&json!({ "document": null })));
    let open = view(&files, &folders)["open"].clone();
    assert_eq!((open["file_state"].as_str(), open["doc"]["text"].as_str()), (Some("deleted"), Some("plan")));
    // Never there: Missing, looked for again with each listing.
    act(&mut files, &folders, Act::OpenPath { path: "later.md".into() });
    let finds = files.finds_due(Some(&workstreams()), &folders, false);
    files.found(WS, finds[0].ticket, Some(&json!({ "document": null })));
    let open = view(&files, &folders)["open"].clone();
    assert_eq!((open["file_state"].as_str(), open["doc"].clone()), (Some("missing"), Json::Null));
    assert_eq!(files.finds_due(Some(&workstreams()), &folders, false).len(), 0);
    assert_eq!(files.finds_due(Some(&workstreams()), &folders, true).len(), 1, "every listing while not found");
    // A late answer of an older try is dropped.
    assert!(!files.found(WS, finds[0].ticket, Some(&json!({ "document": plan }))));
}

#[test]
fn reload_waits_for_a_listing_asked_after_it() {
    let (mut files, mut folders) = shown(&sample_docs());
    act(&mut files, &folders, Act::Open { id: "id-README.md".into(), from_tree: false });
    read(&files, &mut folders, false, Some(json!({ "text": "hi" })));
    // A listing already on its way: the reload waits past it.
    let on_way = folders.list_wanted(SP).unwrap();
    act(&mut files, &folders, Act::Reload);
    assert_eq!(folders.list_wanted(SP), None, "wanted once more after it");
    assert_eq!(view(&files, &folders)["open"]["reloading"], true);
    folders.listed(SP, on_way, Some(&listing_of(&sample_docs())));
    assert_eq!(view(&files, &folders)["open"]["reloading"], true, "that one left before the reload");
    land(&mut folders, Some(listing_of(&sample_docs())));
    assert_eq!(view(&files, &folders)["open"]["reloading"], false);
}

#[test]
fn a_reveal_with_a_file_open_shows_once_it_is_left() {
    let (mut files, folders) = shown(&sample_docs());
    act(&mut files, &folders, set(None, Some(Some(FileKind::Text))));
    act(&mut files, &folders, Act::Open { id: "id-README.md".into(), from_tree: false });
    files.reveal(WS, "shots", "shots/home.png");
    act(&mut files, &folders, Act::Back { grid: false });
    let e = view(&files, &folders)["explorer"].clone();
    assert_eq!((e["folder"].as_str(), e["active"].as_str(), e["kind"].clone()), (Some("shots"), Some("file:shots/home.png"), Json::Null));
}

#[test]
fn asks_read_as_the_tab_s_acts() {
    let asked = json!({ "op": "files_set", "workstream": WS, "kind": "all", "sort": { "key": "kind", "direction": "desc" }, "active": null });
    let Some(Ok(Op::Tab { act: Act::Set { kind, sort, active, query, .. }, .. })) = call("files_set", &asked) else { panic!() };
    assert_eq!((kind, sort.map(|s| s.key), active, query), (Some(None), Some(SortKey::Kind), Some(None), None));
    assert_eq!(call("files_back", &json!({ "workstream": WS, "view": "grid" })), Some(Ok(Op::Tab { workstream: WS.into(), act: Act::Back { grid: true } })));
    assert_eq!(call("files_open", &json!({ "workstream": WS })), Some(Err("Which file?".into())));
    assert_eq!(call("files_parent", &json!({})), Some(Err("Which workstream?".into())));
    let Some(Ok(Op::Languages(l))) = call("files_languages", &json!({ "extensions": [".RS", "luau"] })) else { panic!() };
    assert_eq!(l, Languages::from(["rs".to_string(), "luau".to_string()]));
    assert_eq!(call("automation_run", &json!({})), None);
}

#[test]
fn the_key_moves_only_with_what_is_drawn() {
    let (mut files, folders) = shown(&sample_docs());
    let a = view(&files, &folders)["key"].clone();
    assert_eq!(view(&files, &folders)["key"], a);
    act(&mut files, &folders, Act::Toggle { folder: "notes".into() });
    assert_ne!(view(&files, &folders)["key"], a);
}
