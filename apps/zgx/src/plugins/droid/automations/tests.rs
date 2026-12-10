use super::*;

#[test]
fn droid_s_placeholder_page_is_no_page_yet() {
    // As Droid writes it (automation-loader.ts 446-457), any title.
    let placeholder = "<!DOCTYPE html>\n<html>\n<head>\n  <meta charset=\"utf-8\">\n  <title>Nightly</title>\n</head>\n<body>\n  <p>No visual output yet. Run the automation to generate output.</p>\n</body>\n</html>";
    assert_eq!(visual(json!({ "exists": true, "content": placeholder })), json!({ "exists": false, "content": null }));
    // A page a run drew, even one that says the same and more, comes as it is.
    let drawn = "<html><body><p>No visual output yet. Run the automation to generate output.</p><table></table></body></html>";
    assert_eq!(visual(json!({ "exists": true, "content": drawn })), json!({ "exists": true, "content": drawn }));
    assert_eq!(visual(json!({ "exists": true, "content": "<html><body><h1>PRs</h1></body></html>" }))["exists"], true);
    assert_eq!(visual(json!({ "exists": false })), json!({ "exists": false }));
}

#[test]
fn a_run_s_session_opens_as_the_gpui_shell_opens_it() {
    let calls = session_calls(Bound::Run, "s-1", Some("[Automation] Nightly"), "C:/work", "chat-1", "dev-1", None);
    let methods: Vec<&str> = calls.iter().map(|(m, _)| *m).collect();
    assert_eq!(methods, [MUTATE, BIND_DROID_SESSION, MUTATE]);
    let create = &calls[0].1;
    assert_eq!((&create["op"], &create["chatId"], &create["deviceId"], &create["cwd"]), (&json!("createChat"), &json!("chat-1"), &json!("dev-1"), &json!("C:/work")));
    assert_eq!((&create["config"]["harness"], &create["config"]["model"]), (&json!("acp.daemon-droid"), &Json::Null));
    assert_eq!(calls[1].1, json!({ "chatId": "chat-1", "sessionId": "s-1", "cwd": "C:/work" }));
    assert_eq!(calls[2].1, json!({ "op": "renameChat", "chatId": "chat-1", "title": "[Automation] Nightly" }));
    // In the project whose space is that folder; no title, no rename.
    let placed = session_calls(Bound::Run, "s-1", None, "C:/work", "chat-1", "dev-1", Some("space-9"));
    assert_eq!((placed.len(), &placed[0].1["spaceId"], &placed[0].1["deviceId"]), (2, &json!("space-9"), &Json::Null));
    assert_eq!(create["config"]["modelOptions"], json!({}), "a run's chat is no lead");
}

#[test]
fn a_lead_with_no_chat_resumes_as_the_gpui_shell_resumes_it() {
    let calls = session_calls(Bound::Lead, "lead-1", Some("Ship the parser"), "C:/work", "chat-1", "dev-1", Some("space-9"));
    let methods: Vec<&str> = calls.iter().map(|(m, _)| *m).collect();
    assert_eq!(methods, [MUTATE, RESUME_MISSION, MUTATE], "made, resumed (not bound), renamed");
    let create = &calls[0].1;
    assert_eq!((&create["op"], &create["spaceId"], &create["deviceId"], &create["cwd"]), (&json!("createChat"), &json!("space-9"), &Json::Null, &json!("C:/work")));
    // A Missions 2.0 lead comes back as one; Droid's own model; full access.
    let config = &create["config"];
    assert_eq!((&config["harness"], &config["modelOptions"], &config["model"]), (&json!("acp.daemon-droid"), &json!({ "missionMode": "v2" }), &Json::Null));
    // (Full access is left off the wire: absent reads as full, entities.rs `ChatConfig.access`.)
    assert_eq!(config["access"], Json::Null);
    assert_eq!(calls[1].1, json!({ "chatId": "chat-1", "sessionId": "lead-1", "cwd": "C:/work" }));
    assert_eq!(calls[2].1, json!({ "op": "renameChat", "chatId": "chat-1", "title": "Ship the parser" }));
    // No space at that folder: on the device; no title: no rename.
    let bare = session_calls(Bound::Lead, "lead-1", None, "C:/work", "chat-1", "dev-1", None);
    assert_eq!((bare.len(), &bare[0].1["deviceId"], &bare[0].1["spaceId"]), (2, &json!("dev-1"), &Json::Null));
}

type Plain = Automations<()>;

/// One read of `list`, started and landed with `answer`.
fn read(list: &mut Plain, answer: Result<Json, String>) -> Landed {
    let ticket = list.read_wanted().expect("no read on its way");
    list.read_answered(ticket, answer)
}

fn asked(op: &str, extra: Json) -> Json {
    let mut a = json!({ "op": op });
    for (k, v) in extra.as_object().cloned().unwrap_or_default() {
        a[k] = v;
    }
    a
}

fn engine(op: &str, extra: Json) -> (&'static str, Json, Answer) {
    match call(op, &asked(op, extra)).expect("an automation op").expect("allowed") {
        Asked::Engine { method, params, answer } => (method, params, answer),
        other => panic!("{op}: {other:?}"),
    }
}

fn local(op: &str, extra: Json) -> Json {
    match call(op, &asked(op, extra)).expect("an automation op").expect("answered") {
        Asked::Local(v) => v,
        other => panic!("{op}: {other:?}"),
    }
}

#[test]
fn each_op_asks_the_method_and_params_the_gpui_app_does() {
    let id = json!({ "id": "nightly" });
    assert_eq!(engine("automation_history", id.clone()), (HISTORY, json!({ "id": "nightly", "limit": 200, "offset": 0 }), Answer::History("nightly".into())));
    assert_eq!(engine("automation_events", json!({ "id": "nightly", "page": 2 })), (HISTORY, json!({ "id": "nightly", "limit": 10, "offset": 20 }), Answer::Events(2)));
    assert_eq!(engine("automation_visual", id.clone()), (VISUAL, json!({ "id": "nightly" }), Answer::Visual));
    assert_eq!(engine("automation_visual", json!({ "id": "nightly", "session": "s-1" })).1, json!({ "id": "nightly", "sessionId": "s-1" }));
    for (op, action) in [("automation_pause", "pause"), ("automation_resume", "resume"), ("automation_delete", "delete")] {
        assert_eq!(engine(op, id.clone()), (ACTION, json!({ "id": "nightly", "action": action }), Answer::Done { failed: None }), "{op}");
    }
    // Run now, Create with session, Review & Improve: a chat opened from
    // what the engine prepares.
    let open = |op: &str, extra: Json| match call(op, &asked(op, extra)).unwrap().unwrap() {
        Asked::Open { method, params, failed } => (method, params, failed),
        other => panic!("{other:?}"),
    };
    assert_eq!(open("automation_run", id.clone()), (PREPARE_RUN, json!({ "id": "nightly" }), "Failed to run automation"));
    assert_eq!(open("automation_review", id.clone()).1, json!({ "id": "nightly" }));
    assert_eq!(open("automation_review", json!({ "id": "nightly", "focus": "  fewer false positives " })).1, json!({ "id": "nightly", "focus": "fewer false positives" }));
    // An op needing an automation, without one.
    assert_eq!(call("automation_pause", &asked("automation_pause", json!({}))).unwrap(), Err("Which automation?".into()));
    assert!(call("missions", &json!({})).is_none(), "not an automation op");
}

#[test]
fn save_sends_the_edit_form_s_update_and_refuses_one_that_doesn_t_read() {
    let update = json!({
        "name": "  Nightly ", "schedule": "every weekday at 6am UTC", "prompt": " Go ",
        "description": "", "model": "custom:m", "reasoning_effort": null, "working_directory": " ~/code ",
    });
    let (method, params, answer) = engine("automation_edit", json!({ "id": "nightly", "update": update }));
    assert_eq!((method, answer), (UPDATE, Answer::Done { failed: Some("Failed to save automation") }));
    assert_eq!(params, json!({ "id": "nightly", "update": {
        "name": "Nightly", "schedule": "0 6 * * 1-5", "model": "custom:m", "prompt": "Go", "workingDirectory": "~/code",
    } }));
    let refused = |update: Json| call("automation_edit", &json!({ "op": "automation_edit", "id": "n", "update": update })).unwrap().unwrap_err();
    assert_eq!(refused(json!({ "name": " ", "schedule": "daily", "prompt": "Go" })), "Enter a name");
    assert_eq!(refused(json!({ "name": "N", "schedule": "whenever", "prompt": "Go" })), schedule::INPUT_ERROR);
    assert_eq!(refused(json!({ "name": "N", "schedule": "", "prompt": "Go" })), schedule::INPUT_ERROR);
    assert_eq!(refused(json!({ "name": "N", "schedule": "daily", "prompt": "" })), "Describe what Droid should do");
    // As it's typed.
    let check = local("automation_check_edit", json!({ "update": { "name": "", "schedule": "every monday at 9am", "prompt": "Go" } }));
    assert_eq!(check["errors"], json!({ "name": "Enter a name", "schedule": null, "description": null }));
    assert!(check["preview"].as_str().is_some_and(|p| p.starts_with("Runs every Monday")), "{check}");
    assert_eq!(check["ready"], false);
    assert_eq!(check["changed"], false, "no initial: nothing to differ from");
    // Save stays off until a field differs from what the form opened with.
    let initial = json!({ "name": "Nightly", "schedule": "0 6 * * 1-5", "prompt": "Go", "description": null, "model": null });
    let same = json!({ "name": " Nightly ", "schedule": "0 6 * * 1-5", "prompt": "Go", "description": "", "model": "" });
    assert_eq!(local("automation_check_edit", json!({ "update": same, "initial": initial }))["changed"], false);
    let moved = json!({ "name": "Nightly", "schedule": "0 7 * * 1-5", "prompt": "Go" });
    assert_eq!(local("automation_check_edit", json!({ "update": moved, "initial": initial }))["changed"], true);
    let model = json!({ "name": "Nightly", "schedule": "0 6 * * 1-5", "prompt": "Go", "model": "custom:m" });
    assert_eq!(local("automation_check_edit", json!({ "update": model, "initial": initial }))["changed"], true);
}

#[test]
fn create_with_session_sends_the_wizard_s_setup_once_every_step_reads() {
    let errors = local("automation_check_setup", json!({ "setup": { "name": "", "schedule": "nonsense" } }))["errors"].clone();
    assert_eq!(errors, json!({
        "name": "Add a name",
        "schedule": "Set a valid schedule or remove the schedule trigger",
        "where": null,
        "instructions": "Describe what Droid should do",
        "additional": null,
    }));
    assert_eq!(call("automation_setup", &json!({ "op": "automation_setup", "setup": { "name": "N" } })).unwrap().unwrap_err(), "Set a valid schedule or remove the schedule trigger");
    let fields = json!({ "name": "Code Health", "schedule": "0 6 * * 1-5", "prompt": "Fix one thing", "template": "code-health", "memory": "Keep notes", "visualization": "" });
    let Asked::Open { method, params, failed } = call("automation_setup", &json!({ "op": "automation_setup", "setup": fields })).unwrap().unwrap() else { panic!() };
    assert_eq!((method, failed), (PREPARE_SETUP, "Failed to create automation"));
    let setup = &params["setup"];
    assert_eq!(setup["automationId"].as_str().map(str::len), Some(36), "a new id: {setup}");
    assert_eq!((&setup["name"], &setup["schedule"], &setup["templateId"]), (&json!("Code Health"), &json!("0 6 * * 1-5"), &json!("code-health")));
    assert_eq!((&setup["memoryStrategy"], &setup["visualDescription"]), (&json!("Keep notes"), &Json::Null));
    // The custom template is no template.
    assert_eq!(super::setup(&json!({ "template": "scheduled" }), "x")["templateId"], Json::Null);
}

#[test]
fn the_rules_are_answered_here() {
    let typed = local("schedule", json!({ "text": "every Monday at 9am PST" }));
    assert_eq!(typed["cron"], "0 17 * * 1");
    assert_eq!(typed["valid"], true);
    assert_eq!(typed["error"], Json::Null);
    assert!(typed["preview"].as_str().is_some_and(|p| p.contains("9:00 AM PST")), "{typed}");
    let bad = local("schedule", json!({ "text": "whenever" }));
    assert_eq!((&bad["cron"], &bad["valid"], &bad["error"]), (&Json::Null, &json!(false), &json!(schedule::INPUT_ERROR)));
    assert_eq!(local("schedule", json!({ "text": "" }))["valid"], true, "empty is valid input");
    assert_eq!(local("schedule_label", json!({ "cron": "0 6 * * 1-5" })), json!({ "label": "Weekdays at 6am UTC", "raw": false }));
    assert_eq!(local("schedule_label", json!({})), json!({ "label": "Not configured", "raw": false }));
    let all = local("automation_templates", json!({}));
    assert_eq!((all["use_cases"][0]["id"].as_str(), all["from_scratch"][0]["id"].as_str()), (Some("code-health"), Some("scheduled")));
    assert_eq!(all["use_cases"][0]["schedule_label"], "Weekdays at 6am UTC");
    let none = local("automation_templates", json!({ "query": "zzz" }));
    assert_eq!((none["use_cases"].as_array().map(Vec::len), none["from_scratch"].as_array().map(Vec::len)), (Some(0), Some(0)));
    let welcome = local("automation_welcome", json!({}));
    assert_eq!(welcome["cards"][1]["runs"][1], json!({ "text": "schedule", "term": true }));
    assert_eq!(welcome["cards"][2]["eyebrow"], "Automations · Welcome · 3 of 3");
    let draft = local("automation_draft", json!({ "name": "Digest", "description": "Summarize PRs" }));
    assert!(draft["draft"].as_str().is_some_and(|d| d.starts_with("Create an automation named \"Digest\".\n\nWhat it should do: Summarize PRs")), "{draft}");
    assert_eq!(local("automation_draft", json!({ "name": "Digest" }))["draft"], Json::Null);
    let unnamed = local("automation_draft", json!({ "description": "Summarize PRs" }));
    assert!(unnamed["draft"].as_str().is_some_and(|d| d.starts_with("Create an automation.\n\n")), "{unnamed}");
    assert_eq!(draft["suggestions"].as_array().map(Vec::len), Some(3));
}

fn listed() -> Json {
    json!({
        "automations": [
            { "id": "nightly", "name": "nightly", "path": "/a/nightly", "paused": true, "schedule": "0 6 * * 1-5" },
            { "id": "broken", "name": "Broken", "path": "/a/broken", "lastRunAt": "2026-11-04T04:06:00Z",
              "latestRun": { "runId": "r1", "status": "failure", "startedAt": "2026-11-05T04:06:00Z" } },
            { "id": "lead-poll", "name": "Lead poll", "path": "/a/p", "targetSessionId": "lead-1", "schedule": "nonsense here" },
        ],
        "pendingSetups": [{ "automationUuid": "u-2", "sessionId": "s-2", "state": "needs_input" }],
    })
}

#[test]
fn the_list_publishes_rows_ready_to_draw() {
    let mut list = Plain::default();
    assert_eq!(list.published(), Json::Null, "nothing read yet");
    assert_eq!(read(&mut list, Ok(listed())), Landed::Done { again: false });
    let published = list.published();
    assert_eq!(published["failed"], Json::Null);
    let rows = published["rows"].as_array().unwrap();
    let ids: Vec<&str> = rows.iter().map(|r| r["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["u-2", "broken", "lead-poll", "nightly"], "the setup first, then by name");
    // A pending setup.
    let setup = &rows[0];
    assert_eq!((&setup["name"], &setup["status"], &setup["chip_label"], &setup["spinner"]), (&json!("Setting up…"), &json!("creating"), &json!("Creating"), &json!(true)));
    assert_eq!(setup["pending"], json!({ "session": "s-2", "waiting_for_input": true, "failed": false }));
    assert_eq!(setup["actions_unavailable"], SETUP_PENDING);
    assert_eq!(setup["description"], model::SETUP_IN_PROGRESS);
    // A failed last run.
    let broken = &rows[1];
    assert_eq!((&broken["status"], &broken["status_label"], &broken["tone"], &broken["chip_label"]), (&json!("failed"), &json!("Failed"), &json!("error"), &json!("Active")));
    assert_eq!(broken["last_run_label"], "Nov 5, 2026 · 04:06Z");
    assert_eq!(broken["schedule_label"], "Not configured");
    assert_eq!((&broken["trigger_label"], &broken["runs_on"], &broken["run_now_unavailable"]), (&json!("Scheduled"), &json!("This machine"), &Json::Null));
    // Delivered into a session: Run now off; a schedule that doesn't read, raw.
    let poll = &rows[2];
    assert_eq!(poll["run_now_unavailable"], "Manual runs can't be delivered into the workstream session yet");
    assert_eq!((&poll["schedule_label"], &poll["schedule_raw"]), (&json!("nonsense here (UTC)"), &json!(true)));
    // A paused one.
    let paused = &rows[3];
    assert_eq!((&paused["status"], &paused["tone"], &paused["chip"], &paused["pane_status_label"], &paused["paused"]), (&json!("paused"), &json!("neutral"), &json!("paused"), &json!("Paused"), &json!(true)));
    assert_eq!((&paused["schedule_label"], &paused["last_run_label"], &paused["tooltip"]), (&json!("Weekdays at 6am UTC"), &json!("Never"), &json!("Paused")));
    // Resuming: its dot spins, its tooltip says so.
    list.set_pausing("nightly", Some(false));
    let resuming = &list.published()["rows"][3];
    assert_eq!((&resuming["tooltip"], &resuming["spinner"], &resuming["pausing"]), (&json!("Resuming…"), &json!(true), &json!(false)));
    list.set_pausing("nightly", None);
    assert_eq!(list.published()["rows"][3]["spinner"], false);
    // A failed read (nothing showing the list: no tries again): the
    // rows as last listed stay, and why it failed (Factory's query keeps
    // its data); the next read that answers clears it.
    let rows_before = list.published()["rows"].clone();
    assert_eq!(read(&mut list, Err("offline".into())), Landed::Done { again: false });
    assert_eq!(list.published(), json!({ "rows": rows_before, "failed": "offline" }));
    read(&mut list, Ok(listed()));
    assert_eq!(list.published()["failed"], Json::Null);
    // Failed with nothing ever listed: no rows, and why.
    let mut empty = Plain::default();
    read(&mut empty, Err("offline".into()));
    assert_eq!(empty.published(), json!({ "rows": [], "failed": "offline" }));
}

#[test]
fn a_read_on_its_way_never_holds_the_list_back_for_good() {
    let mut list = Plain::default();
    list.watching.insert("droid".into());
    let first = list.read_wanted().unwrap();
    // Wanted meanwhile: one more after it, and only one.
    assert_eq!((list.read_wanted(), list.read_wanted()), (None, None));
    // It never answers: `READ_BOUND` lands it as failed, and it's tried
    // again as Factory's query is (1 s, 2 s, 4 s), nothing published meanwhile.
    let Landed::Retry { ticket: second, after } = list.read_answered(first, Err("no answer".into())) else { panic!("tried again") };
    assert_eq!((after, list.published()), (Duration::from_secs(1), Json::Null), "still the skeleton");
    // Its answer coming after all, too late: dropped.
    assert_eq!(list.read_answered(first, Ok(listed())), Landed::Stale);
    let Landed::Retry { ticket: third, after } = list.read_answered(second, Err("no answer".into())) else { panic!() };
    assert_eq!(after, Duration::from_secs(2));
    let Landed::Retry { ticket: fourth, after } = list.read_answered(third, Err("no answer".into())) else { panic!() };
    assert_eq!(after, Duration::from_secs(4));
    // Out of tries: the failure is published, and the next read goes.
    assert_eq!(list.read_answered(fourth, Err("no answer".into())), Landed::Done { again: false });
    assert_eq!(list.published(), json!({ "rows": [], "failed": "no answer" }));
    let fifth = list.read_wanted().expect("a later read isn't held back");
    assert_eq!(list.read_answered(fifth, Ok(listed())), Landed::Done { again: false });
    assert_eq!(list.published()["rows"].as_array().map(Vec::len), Some(4));
    // A read wanted while one is on its way is read after it.
    let sixth = list.read_wanted().unwrap();
    assert_eq!(list.read_wanted(), None);
    assert_eq!(list.read_answered(sixth, Ok(listed())), Landed::Done { again: true });
    // Factory's delays, capped at 30 s.
    assert_eq!([0, 1, 2, 4, 5, 9].map(retry_delay), [1, 2, 4, 16, 30, 30].map(Duration::from_secs));
}

#[test]
fn the_row_menu_s_guards_hold() {
    let mut list = Plain::default();
    let ask = |op: &str, id: &str| json!({ "op": op, "id": id });
    assert_eq!(list.guard(&ask("automation_run", "lead-poll")), Ok(()), "nothing listed: Droid answers");
    read(&mut list, Ok(listed()));
    assert_eq!(list.guard(&ask("automation_run", "lead-poll")), Err("Manual runs can't be delivered into the workstream session yet".into()));
    assert_eq!(list.guard(&ask("automation_pause", "lead-poll")), Ok(()));
    for op in ["automation_run", "automation_pause", "automation_edit", "automation_review"] {
        assert_eq!(list.guard(&ask(op, "u-2")), Err(SETUP_PENDING.into()), "{op}");
    }
    assert_eq!(list.guard(&ask("automation_delete", "u-2")), Ok(()), "Delete stays on");
    assert_eq!(list.guard(&ask("automation_run", "unknown")), Ok(()));
    assert_eq!(list.listing("broken").and_then(|l| l.last_run_at.as_deref()), Some("2026-11-04T04:06:00Z"));
    assert_eq!(pausing(&ask("automation_pause", "x")), Some(("x".into(), true)));
    assert_eq!(pausing(&ask("automation_resume", "x")), Some(("x".into(), false)));
    assert_eq!(pausing(&ask("automation_delete", "x")), None);
}

#[test]
fn a_list_shows_what_its_search_filters_and_page_leave() {
    let mut list = Plain::default();
    let shown = |list: &Plain, asked: Json| list.filtered(&asked);
    assert_eq!(shown(&list, json!({}))["ids"], json!([]), "nothing read yet");
    read(&mut list, Ok(listed()));
    let all = shown(&list, json!({ "trigger": "all" }));
    assert_eq!(all["ids"], json!(["u-2", "broken", "lead-poll", "nightly"]));
    assert_eq!((&all["summary"], &all["applied"], &all["page_count"]), (&json!("4 of 4"), &json!(0), &json!(1)));
    // Name, description, id, uuid and setup session, any case.
    assert_eq!(shown(&list, json!({ "query": " BROK" }))["ids"], json!(["broken"]));
    assert_eq!(shown(&list, json!({ "query": "s-2" }))["ids"], json!(["u-2"]));
    assert_eq!(shown(&list, json!({ "query": "zzz" }))["summary"], "0 of 0");
    // Scheduled admits every automation here; the filter counts as applied.
    let scheduled = shown(&list, json!({ "trigger": "scheduled" }));
    assert_eq!((scheduled["ids"].as_array().map(Vec::len), &scheduled["applied"]), (Some(4), &json!(1)));
    // A page at a time.
    let second = shown(&list, json!({ "page_size": 3, "page": 1 }));
    assert_eq!((&second["ids"], &second["summary"], &second["page_count"], &second["page"]), (&json!(["nightly"]), &json!("1 of 4"), &json!(2), &json!(1)));
    assert_eq!(shown(&list, json!({ "page_size": 3, "page": 9 }))["page"], 1, "past the end: the last page");
    // The Title sort: none is the list's own order; by name, any case,
    // either way; sorted before it's paged.
    assert_eq!(shown(&list, json!({ "sort": "none" }))["ids"], all["ids"]);
    assert_eq!(shown(&list, json!({ "sort": "asc" }))["ids"], json!(["broken", "lead-poll", "nightly", "u-2"]));
    assert_eq!(shown(&list, json!({ "sort": "desc" }))["ids"], json!(["u-2", "nightly", "lead-poll", "broken"]));
    assert_eq!(shown(&list, json!({ "sort": "asc", "page_size": 3, "page": 1 }))["ids"], json!(["u-2"]));
    let mut names = ["beta", "Alpha", "alpha", "9 runs", "10 runs", "Zed", "a b", "ab"];
    names.sort_by(|a, b| model::locale_compare(a, b));
    assert_eq!(names, ["10 runs", "9 runs", "a b", "ab", "alpha", "Alpha", "beta", "Zed"], "as `localeCompare` orders them");
    // The workstream tab: aimed at its sessions, Active / Paused.
    let mine = shown(&list, json!({ "sessions": ["lead-1", "agent-9"] }));
    assert_eq!((&mine["ids"], &mine["total"]), (&json!(["lead-poll"]), &json!(1)));
    assert_eq!(shown(&list, json!({ "sessions": ["lead-1"], "statuses": ["paused"] }))["ids"], json!([]));
    let paused = shown(&list, json!({ "statuses": ["paused"] }));
    assert_eq!((&paused["ids"], &paused["applied"]), (&json!(["nightly"]), &json!(1)));
    assert_eq!(shown(&list, json!({ "sessions": [] }))["total"], 0);
    // As an op: answered from the list, a session opened.
    assert_eq!(call("automation_filter", &asked("automation_filter", json!({ "query": "x" }))).unwrap(), Ok(Asked::Listed(asked("automation_filter", json!({ "query": "x" })))));
    assert_eq!(
        call("automation_open_session", &asked("automation_open_session", json!({ "session": " s-3 ", "title": "[Automation] Nightly" }))).unwrap(),
        Ok(Asked::Session { session: "s-3".into(), title: Some("[Automation] Nightly".into()) })
    );
    assert_eq!(call("automation_open_session", &asked("automation_open_session", json!({}))).unwrap(), Err("Which session?".into()));
    let refresh = call("automations_refresh", &asked("automations_refresh", json!({}))).unwrap().unwrap();
    assert!(refresh.acts(), "Refresh reads the list again");
}

#[test]
fn the_history_reads_as_the_overview_and_dashboard_show_it() {
    let now: DateTime<Utc> = "2026-11-05T10:00:00Z".parse().unwrap();
    let answer = json!({ "totalCount": 3, "runs": [
        { "runId": "r3", "kind": "run", "status": "success", "startedAt": "2026-11-05T04:06:00Z", "durationMs": 42000, "sessionId": "s3" },
        { "runId": "r2", "kind": "run", "status": "failure", "startedAt": "2026-11-02T04:06:00Z", "durationMs": 18000, "errorMessage": "boom" },
        { "runId": "r1", "kind": "create", "status": "success", "startedAt": "2026-11-01T09:00:00Z" },
    ] });
    let shown = history(answer.clone(), Some("2026-11-01T00:00:00Z"), now).unwrap();
    assert_eq!((&shown["last_run_label"], &shown["success_rate_label"], &shown["success_rate_7d"]), (&json!("Nov 5, 2026 · 04:06Z"), &json!("67%"), &json!(67)));
    assert_eq!(shown["runs"][0]["outcome_label"], "Success");
    assert_eq!((&shown["runs"][1]["event_label"], &shown["runs"][1]["duration_label"], &shown["runs"][1]["error"]), (&json!("Run failed"), &json!("18s"), &json!("boom")));
    assert_eq!((&shown["runs"][2]["started_label"], &shown["runs"][2]["duration_label"]), (&json!("2026-11-01 09:00 (create)"), &json!("—")));
    assert_eq!(shown["recent"].as_array().map(Vec::len), Some(3));
    let stats = &shown["stats"];
    assert_eq!(stats["days"].as_array().map(Vec::len), Some(14));
    assert_eq!((&stats["runs"], &stats["failed"], &stats["success_rate_label"], &stats["average_duration_label"]), (&json!(2), &json!(1), &json!("50%"), &json!("30s")));
    assert_eq!((&stats["sample_label"], &stats["runs_label"]), (&json!("Based on the latest 2 runs"), &json!("RUNS (14D)")));
    let empty = history(json!({ "runs": [], "totalCount": 0 }), None, now).unwrap();
    assert_eq!((&empty["last_run_label"], &empty["success_rate_label"], &empty["stats"]["average_duration_label"]), (&json!("Never"), &json!("—"), &json!("—")));
    assert!(history(json!({ "nonsense": 1 }), None, now).is_err());
    let page = events(json!({ "totalCount": 18, "runs": answer["runs"] }), 1).unwrap();
    assert_eq!((&page["summary"], &page["page_label"], &page["has_next"]), (&json!("11-13 of 18"), &json!("Page 2"), &json!(false)));
    assert_eq!(events(json!({ "totalCount": 18, "runs": answer["runs"] }), 0).unwrap()["has_next"], true);
}

#[test]
fn a_prepared_run_opens_as_the_gpui_app_opens_it() {
    let spec = AutomationRunSpec {
        title: "[Automation] Nightly".into(),
        prompt: "<system-reminder>…</system-reminder>\nGo".into(),
        cwd: "C:/work".into(),
        model: Some("custom:m".into()),
        session: json!({ "tags": [{ "name": "automation" }] }),
    };
    let [(m1, create), (m2, rename), (m3, run)] = open_calls(&spec, "dev-1", "chat-1", "msg-1");
    assert_eq!((m1, m2, m3), (MUTATE, MUTATE, QUEUE_COMMAND));
    assert_eq!((&create["op"], &create["chatId"], &create["deviceId"], &create["cwd"]), (&json!("createChat"), &json!("chat-1"), &json!("dev-1"), &json!("C:/work")));
    let config = &create["config"];
    assert_eq!((&config["harness"], &config["model"], &config["sandbox"]), (&json!("acp.daemon-droid"), &json!("custom:m"), &json!("workspace-write")));
    assert!(config.get("access").is_none(), "full access, the default on the wire: {config}");
    assert_eq!(config["modelOptions"]["droidSession"]["tags"][0]["name"], "automation");
    assert_eq!(rename, json!({ "op": "renameChat", "chatId": "chat-1", "title": "[Automation] Nightly" }));
    assert_eq!((&run["chatId"], &run["command"]["kind"], &run["command"]["messageId"]), (&json!("chat-1"), &json!("run"), &json!("msg-1")));
    let request = &run["command"]["request"];
    assert_eq!((&request["prompt"], &request["cwd"], &request["harness"]), (&json!(spec.prompt), &json!("C:/work"), &json!("acp.daemon-droid")));
    assert_eq!(request["modelOptions"]["droidSession"]["tags"][0]["name"], "automation");
}

#[test]
fn cancel_clears_pending_retry_and_reopen_reads_immediately() {
    let mut list = Plain::default();
    list.watching.insert("droid".into());
    let t1 = list.read_wanted().expect("initial read");
    let Landed::Retry { ticket: retry_ticket, .. } = list.read_answered(t1, Err("offline".into())) else {
        panic!("expected Retry");
    };
    assert!(list.on_way(retry_ticket));

    // Last watcher leaves and cancels pending retry timer.
    list.watching.remove("droid");
    list.cancel();
    assert!(!list.on_way(retry_ticket), "pending retry ticket is now stale");
    assert_eq!(list.reconnect(), None, "no watcher: reconnect does nothing");

    // Reopening immediately starts a fresh read instead of stalling behind the old timer.
    list.watching.insert("droid".into());
    let new_ticket = list.read_wanted().expect("immediate fresh read on reopen");
    assert!(new_ticket > retry_ticket);
    assert!(!list.on_way(retry_ticket));
    assert!(list.on_way(new_ticket));
}
