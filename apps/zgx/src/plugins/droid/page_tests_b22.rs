//! Daemon: New Workstream and its launch (B22a, B22b; findings 5.26), asked
//! as the sidebar's Workstreams "+" asks (B28b), mounted by the title bar's
//! actions beside a lead's chat (ui/droid_new_workstream_fixture.
//! luau): the plugin's asks answered as the proxy's ops would be, the
//! launches published as the proxy publishes them.

use std::{cell::RefCell, rc::Rc};

use serde_json::{Value as Json, json};
use zgx_script::{ScriptHost, Value, testing::TestApp};

use super::super::{builtin_dir, examples_tests::builtin, expose_own, expose_surface, json_value, lend_design_system, locales, value_json};
use super::new_workstream::{Form, Launches, Op, Step};

type Told = Rc<RefCell<Vec<(String, Json)>>>;

thread_local! {
    /// The platform of the daemon's host, as `ws_host` answers it.
    static HOST: RefCell<&'static str> = const { RefCell::new("windows") };
}

fn page(told: Told) -> TestApp {
    page_in("droid_new_workstream_fixture.luau", told)
}

fn page_in(fixture: &str, told: Told) -> TestApp {
    let entry = crate::ui_dir().join(fixture);
    let item = builtin("droid");
    let mut app = TestApp::new(move |runtime| {
        let host = lend_design_system(ScriptHost::new(runtime, &entry), &entry);
        expose_surface(&host);
        expose_own(&host, "droid");
        locales::publish(&host, "droid", &builtin_dir().join("droid"));
        for name in ["result", "ack", "menus", "toast", "problem", "add_page", "droid_watch", "droid_watch_session", "droid_watch_reviews", "droid_watch_automations", "droid_watch_progress", "droid_watch_files", "open_tab", "close_tab", "store_set", "cost", "palette_source"] {
            let (heard, key) = (told.clone(), name.to_string());
            host.action(format!("plugin.droid.{name}"), move |v: Value| heard.borrow_mut().push((key.clone(), value_json(&v))));
        }
        for name in ["zeron.open", "fixture.sent"] {
            let (heard, key) = (told.clone(), name.to_string());
            host.action(name, move |v: Value| heard.borrow_mut().push((key.clone(), value_json(&v))));
        }
        let heard = told.clone();
        // The Custom Models editor, kept as the bridge keeps it.
        let editor: std::rc::Rc<std::cell::RefCell<Option<super::custom_model_editor::Editor>>> = Default::default();
        // "Set defaults for {mode} Mode", kept as the bridge keeps it.
        let panel: std::rc::Rc<std::cell::RefCell<Option<super::mode_defaults::Panel>>> = Default::default();
        // Daemon's chats for the managed worktrees' sessions (B27e).
        let worktree_chats = json!([
            { "id": "c-fix", "harnessSessionId": "s-fix", "cwd": "C:/wt/shop-fix" },
            { "id": "c-other", "harnessSessionId": "s-other", "cwd": "C:/wt/elsewhere" },
        ]);
        // The shop's checkout, as its switches leave it (B27c).
        let checkout: Rc<RefCell<String>> = Rc::new(RefCell::new("main".into()));
        host.async_action("plugin.droid.droid_call", move |v: Value| {
            let v = value_json(&v);
            heard.borrow_mut().push(("droid_call".into(), v.clone()));
            let answer = match super::call(&v, |p| p == "droid") {
                Ok(super::Asked::NewWorkstream(Op::Folders { .. })) => Ok(json!({ "folders": [
                    { "space": "sp1", "name": "billing", "path": r"C:\work/billing" },
                    { "space": "sp2", "name": "shop", "path": "C:/work/shop" },
                ], "start": 0 })),
                // (The shop is a git repository; billing a plain folder.)
                Ok(super::Asked::NewWorkstream(Op::Check { path })) => Ok(json!({ "error": null, "git": path.ends_with("shop") })),
                // B27b: the proxy's own answer from Droid's three reads, and
                // its rules; Start's launch recorded as the engine gets it.
                Ok(super::Asked::NewWorkstream(Op::Branches { path, .. })) => super::new_workstream::branches(
                    &path,
                    Ok(json!({ "isGitRepository": true, "branches": ["main", "dev", "feature/tags"], "currentBranch": checkout.borrow().clone(), "defaultBranch": "main", "checkedOutBranches": [] })),
                    Ok(json!({ "profiles": [
                        { "id": "p1", "name": "Node install", "script": "npm ci", "source": "local" },
                        { "id": "p2", "name": "Docs only", "initialPrompt": "Read the docs", "source": "repository" },
                    ], "repoRoot": "C:/work/shop" })),
                    Ok(json!({ "worktrees": [] })),
                ),
                Ok(super::Asked::NewWorkstream(Op::BranchRule { path, title, query, mode, choice, listing })) => {
                    Ok(super::branch_switch::with_go_there(choice.rule(&listing, &path, &title, &query, mode), &json!([])))
                }
                // B27c: the proxy's own switch rules, two chats running in
                // the shop, and a Droid whose checkout first finds
                // uncommitted changes, then switches with a resolution.
                Ok(super::Asked::NewWorkstream(Op::Checkout(switch))) => Ok(match switch.ask_first(2) {
                    Some(ask) => ask,
                    None => {
                        heard.borrow_mut().push((super::branch_switch::CHECKOUT.into(), switch.params()));
                        let reply = match &switch.resolution {
                            None => json!({ "result": { "status": "needs_resolution", "message": "uncommitted", "changedFiles": 3, "additions": 12, "deletions": 4, "untrackedFiles": 1 } }),
                            Some(_) => {
                                *checkout.borrow_mut() = switch.branch.clone();
                                json!({ "result": { "status": "checked_out", "currentBranch": switch.branch } })
                            }
                        };
                        switch.answer(Ok(reply), &json!([]))
                    }
                }),
                Ok(super::Asked::NewWorkstream(Op::Start(form))) => {
                    heard.borrow_mut().push((super::new_workstream::LAUNCH_DROID_WORKSTREAM.into(), super::new_workstream::launch_params(&form)));
                    Ok(json!({ "chat": "c-new" }))
                }
                Ok(super::Asked::NewWorkstream(Op::Discard { .. })) => Ok(json!({ "title": "Port billing", "symbol": "bug", "path": "C:/work/billing", "space": "sp1" })),
                // Daemon (Hackbot HQ): the daemon's host as the test sets it.
                Ok(super::Asked::NewWorkstream(Op::Host)) => Ok(super::new_workstream::host(&json!({ "platform": HOST.with(|h| *h.borrow()) }))),
                // Workstream settings: the proxy's own rules over a lead's config.
                Ok(super::Asked::WorkstreamSettings(super::workstream_settings::Op::List)) => {
                    let models: Vec<zeron_proto::Model> = serde_json::from_value(json!([
                        { "id": "opus", "label": "Opus", "reasoningLevels": ["low", "high"] },
                        { "id": "haiku", "label": "Haiku", "reasoningLevels": ["low"] },
                    ])).unwrap();
                    let config = json!({ "harness": "droid", "model": "opus", "reasoning": "high", "modelOptions": { "missionMode": "v2" } });
                    Ok(json!({ "workstreams": [{ "chat": "c-lead", "title": "Port billing", "fields": super::workstream_settings::fields(&config, &models) }] }))
                }
                Ok(super::Asked::WorkstreamSettings(_)) => Ok(Json::Null),
                // Session Defaults, Missions, Workstream Defaults (B26b-d):
                // the proxy's rows from a Droid answer, the same after a
                // save. Nobody saved the validator's model: Droid answers
                // the orchestrator's (row 199).
                Ok(super::Asked::SessionDefaults(_)) => Ok(super::session_defaults::page(&json!({
                    "modelId": "opus",
                    "reasoningEffort": "high",
                    "availableModels": [
                        { "id": "opus", "displayName": "Opus", "supportedReasoningEfforts": ["low", "high"] },
                        { "id": "haiku", "displayName": "Haiku", "supportedReasoningEfforts": ["low"] },
                        { "id": "old", "displayName": "Old", "disabled": true },
                    ],
                    "compactionTokenLimitPerModel": { "haiku": 300000 },
                    "missionOrchestratorModel": "haiku",
                    "missionSettings": { "workerModel": "opus", "validationWorkerModel": "haiku", "skipScrutiny": true },
                    "orchestratorCompactionTokenLimit": 300000,
                    "management": {
                        "interactionMode": { "disabled": true, "source": "project" },
                        "mission": { "validationWorkerModel": { "disabled": false, "source": null } },
                    },
                }))),
                // Custom Models (B26e, B26f): the proxy's rows from Droid's
                // list of two, one invalid; a removal answers with the first
                // alone; the editor is the proxy's own, a save adding its
                // model to the list.
                Ok(super::Asked::CustomModels(op)) => {
                    use super::custom_model_editor::Editor;
                    use super::custom_models::Op as Cm;
                    let first = json!({ "rawIndex": 0, "model": "kimi-k3", "displayName": "Kimi", "provider": "generic-chat-completion-api", "baseUrl": "https://api.example.com/v1", "apiKeyMask": "••••abcd", "isValid": true,
                        "editableConfig": { "model": "kimi-k3", "displayName": "Kimi", "provider": "generic-chat-completion-api", "baseUrl": "https://api.example.com/v1" }, "redactedSecrets": [["apiKey"]] });
                    // (Its key an environment reference, as Droid shows one.)
                    let second = json!({ "rawIndex": 1, "model": "glm-5", "provider": "anthropic", "apiKeyMask": "${OPENCODE_API_KEY}", "isValid": false });
                    // (With the OpenCode Go allowance as the engine answers it,
                    // the week 85% used once a Go key is kept: B26g.)
                    let list = |models: Json| {
                        let listing = json!({ "models": models, "revision": "r1" });
                        let go = listing["models"].as_array().unwrap().iter().any(|m| m["baseUrl"].as_str().is_some_and(super::custom_model_editor::is_go_base_url));
                        let usage = json!({ "configured": go, "usage": if go { json!({ "meters": [
                            { "label": "5 hours", "percent": 12.0, "limited": false },
                            { "label": "Weekly", "percent": 85.0, "limited": false },
                            { "label": "Monthly", "percent": 40.0, "limited": false },
                        ] }) } else { Json::Null } });
                        let mut page = super::custom_models::page(&listing);
                        page["go"] = super::go_usage::section(&listing, &Ok(usage));
                        // (Claude Code signed in with a Max plan: deviation 223.)
                        let login = super::claude_plan::Login::Plan { plan: "Max".into() };
                        page["claude"] = super::claude_plan::section(&listing, &login);
                        page
                    };
                    // The Claude plan's rows, as a connect leaves Droid's list.
                    let plan_rows = || -> Vec<Json> {
                        let catalog = super::claude_plan::REGISTRY.map(|(m, n, _)| json!({ "id": m, "label": n }));
                        super::claude_plan::models(&catalog)
                            .iter()
                            .enumerate()
                            .map(|(i, m)| {
                                let config = super::claude_plan::configuration(m);
                                json!({ "rawIndex": 2 + i, "model": m.model, "provider": "anthropic", "displayName": config["displayName"], "baseUrl": config["baseUrl"], "isValid": true, "editableConfig": config })
                            })
                            .collect()
                    };
                    let view = |e: &Option<Editor>| e.as_ref().map_or(Json::Null, |e| json!({ "editor": e.view() }));
                    let mut open = editor.borrow_mut();
                    match op {
                        Cm::List => Ok(list(json!([first, second]))),
                        Cm::Remove { .. } => Ok(list(json!([first]))),
                        Cm::Open { index } => {
                            let row = index.and_then(|i| super::custom_model_form::Summary::from_value(&[&first, &second][i as usize]));
                            *open = Editor::open(row.as_ref(), "r1");
                            Ok(view(&open))
                        }
                        Cm::Edit { change } => {
                            if let Some(e) = open.as_mut() {
                                e.edit(&change);
                            }
                            Ok(view(&open))
                        }
                        Cm::Save => match open.as_mut().and_then(Editor::save) {
                            Some(params) => {
                                *open = None;
                                heard.borrow_mut().push(("upsert".into(), params.clone()));
                                let added = json!({ "rawIndex": 2, "model": params["model"], "provider": params["provider"], "displayName": params["configuration"]["displayName"], "baseUrl": params["configuration"]["baseUrl"], "isValid": true, "editableConfig": {} });
                                Ok(json!({ "list": list(json!([first, second, added])) }))
                            }
                            None => Ok(view(&open)),
                        },
                        Cm::Close => {
                            *open = None;
                            Ok(Json::Null)
                        }
                        Cm::ClaudePlan(want) => {
                            heard.borrow_mut().push(("claude_plan".into(), json!(want)));
                            let mut models = vec![first.clone(), second.clone()];
                            if want {
                                models.extend(plan_rows());
                            }
                            Ok(list(Json::Array(models)))
                        }
                    }
                }
                // Worktrees (B27d): the proxy's answers over Droid's limit
                // (saved ones recorded) and the shop's profiles, one local
                // and one shared, a save adding its profile.
                Ok(super::Asked::Worktrees(op)) => {
                    use super::worktrees::{self as wt, Op as Wt};
                    let settings = |limit: u64| wt::settings(&json!({ "effectiveDirectory": "C:/Users/me/.zeron/worktrees" }), &json!({ "worktreeAutoDeleteLimit": limit }));
                    let listed = |extra: &[Json]| {
                        let mut all = vec![
                            json!({ "id": "p1", "name": "Node install", "script": "npm ci", "source": "local" }),
                            json!({ "id": "p2", "name": "Repo setup", "script": "make", "initialPrompt": "Read AGENTS.md", "source": "repository" }),
                        ];
                        all.extend_from_slice(extra);
                        wt::profiles(&json!({ "profiles": all }))
                    };
                    let added = || -> Vec<Json> { heard.borrow().iter().filter(|(k, _)| k == "wt_profile_saved").map(|(_, v)| json!({ "id": "p3", "name": v["name"], "cleanupScript": v["cleanupScript"], "source": "local" })).collect() };
                    match op {
                        Wt::Settings => Ok(settings(15)),
                        Wt::Limit(None) => Ok(json!({ "limit": null })),
                        Wt::Limit(Some(n)) => {
                            heard.borrow_mut().push(("wt_limit_saved".into(), json!(n)));
                            Ok(settings(n))
                        }
                        Wt::Profiles { .. } => Ok(listed(&added())),
                        Wt::Rule(draft) => Ok(json!({ "blocker": draft.blocker().map(|b| if b == super::worktree_rules::NAME_REQUIRED { "name" } else { "content" }) })),
                        Wt::Save { path, draft } => {
                            heard.borrow_mut().push(("wt_profile_saved".into(), draft.params(&path)));
                            Ok(listed(&added()))
                        }
                        Wt::Delete { .. } => Ok(listed(&[])),
                        Wt::Copy(draft) => Ok(json!({ "text": wt::copy_text(&draft) })),
                        // Managed worktrees (B27e): the shop's two, its
                        // ephemeral one gone once cleaned up; its session
                        // has a chat here, as has another worktree's.
                        Wt::Managed => {
                            let gone = heard.borrow().iter().any(|(k, _)| k == "cleanup");
                            let mut worktrees = vec![json!({ "path": "C:/wt/shop-feature", "repoRoot": "C:/work/shop", "lifecycle": "persistent", "branch": "feature", "sessions": [] })];
                            if !gone {
                                worktrees.push(json!({ "path": "C:/wt/shop-fix", "repoRoot": "C:/work/shop", "lifecycle": "ephemeral", "branch": "fix-login", "sessions": [{ "sessionId": "s-fix", "title": "Fix login" }] }));
                            }
                            Ok(super::worktree_rules::managed_repos(&json!({ "worktrees": worktrees }), &worktree_chats))
                        }
                        Wt::Inspect { .. } => Ok(super::worktree_rules::inspection(&json!({
                            "branch": "fix-login", "changedFiles": 3, "additions": 12, "deletions": 4, "untrackedFiles": 1, "pullRequest": { "state": "open" }, "hasRemoteBranch": true,
                        }))),
                        Wt::Cleanup { path, local, remote, force } => {
                            heard.borrow_mut().push(("cleanup".into(), super::worktree_rules::cleanup_params(&path, local, remote, force)));
                            let result = json!({ "worktreePath": path, "worktreeRemoved": true, "archivedSessionIds": ["s-fix"], "warnings": ["Branch fix-login was not deleted."] });
                            let (answer, archive) = wt::after_cleanup(&result, &worktree_chats);
                            for params in archive {
                                heard.borrow_mut().push(("mutate".into(), params));
                            }
                            Ok(answer)
                        }
                        // The archive guard (B27f): the fix chat's session
                        // is its worktree's only one; the notes chat's
                        // folder is no managed worktree.
                        Wt::ArchiveCheck { chat } => {
                            let session = if chat == "c-fix" { "s-fix" } else { "s-plain" };
                            let list = json!({ "worktrees": [{ "path": "C:/wt/shop-fix", "repoRoot": "C:/work/shop", "lifecycle": "ephemeral", "branch": "fix-login", "sessions": [{ "sessionId": "s-fix", "title": "Fix login" }] }] });
                            let (answer, archive) = wt::archive_answer(super::worktree_rules::archive_guard(&list, session), &chat);
                            if let Some(params) = archive {
                                heard.borrow_mut().push(("mutate".into(), params));
                            }
                            Ok(answer)
                        }
                    }
                }
                // Set defaults (B26h): the proxy's own panel over Droid's
                // defaults; a Confirm records its saves and its chat, and
                // answers what a new chat takes.
                Ok(super::Asked::ModeDefaults(op)) => {
                    use super::mode_defaults::{Op as Md, Panel};
                    let defaults = json!({
                        "modelId": "opus",
                        "reasoningEffort": "xhigh",
                        "autonomyLevel": "medium",
                        "availableModels": [
                            { "id": "opus", "displayName": "Opus 5.5", "supportedReasoningEfforts": ["medium", "high", "xhigh"] },
                            { "id": "haiku", "displayName": "Haiku 5", "supportedReasoningEfforts": ["low", "medium"], "defaultReasoningEffort": "medium" },
                        ],
                    });
                    let mut open = panel.borrow_mut();
                    let view = |p: &Option<Panel>| p.as_ref().map_or(Json::Null, |p| json!({ "panel": p.view() }));
                    match op {
                        Md::Open { mode } => {
                            *open = Some(Panel::open(mode, defaults));
                            Ok(view(&open))
                        }
                        Md::Pick { key, value } => {
                            if let Some(p) = open.as_mut() {
                                p.pick(&key, &value);
                            }
                            Ok(view(&open))
                        }
                        Md::Confirm { chat } => {
                            let p = open.take().expect("open");
                            heard.borrow_mut().push(("md_saved".into(), json!(p.changes())));
                            heard.borrow_mut().push(("md_chat".into(), json!(chat)));
                            // (The open chat's config as the bridge sets it.)
                            let mut config = json!({ "harness": "acp.daemon-droid", "model": "opus", "reasoning": "xhigh", "access": "supervised", "modelOptions": {} });
                            if let (Some(apply), Some(_)) = (p.applied(), &chat) {
                                super::mode_defaults::onto_config(&mut config, &apply);
                                heard.borrow_mut().push(("md_config".into(), config));
                            }
                            Ok(json!({ "done": true, "apply": p.applied().as_ref().map(super::mode_defaults::for_new_chat) }))
                        }
                        Md::Close => {
                            *open = None;
                            Ok(Json::Null)
                        }
                    }
                }
                Ok(_) => Ok(Json::Null),
                Err(e) => Err(e),
            };
            async move { answer.map(|a| json_value(&a)) }
        });
        host.set_plugins(item.plugin().into_iter().collect());
        host
    });
    app.ui.scene.borrow_mut().resize(1300., 800.);
    app.frames(10);
    app
}

/// The proxy's launches published, to the plugin and the window.
fn publish(app: &mut TestApp, launches: &Launches) {
    let out = json!({ "workstreams": [], "launches": launches.published() });
    app.host.shared("plugin.droid.droid", Value::Nil).set(json_value(&out));
    app.host.shared("chat.droid_launches", Value::Nil).set(json_value(&launches.published()));
    app.frames(5);
}

fn asked(told: &Told, op: &str) -> Vec<Json> {
    told.borrow().iter().filter(|(k, v)| k == "droid_call" && v["op"] == op).map(|(_, v)| v.clone()).collect()
}

/// Factory's Start (`dKd` R:861225): the dialog closes and the lead's chat
/// opens at once, the launch shown in it: the step over the transcript,
/// Send held with "Available once your workstream is ready." and the
/// placeholder "Setting up your workstream…" (`Cve`, R:880236). A failure
/// says "This workstream could not start." with Discard, which reopens the
/// dialog with what was typed (`mKd` R:861726).
#[test]
fn new_workstream_opens_the_lead_at_once_and_its_chat_shows_the_launch() {
    let told = Told::default();
    let mut app = page(told.clone());
    let mut launches = Launches::default();
    publish(&mut app, &launches);

    app.click("#droid-new-workstream-open");
    assert!(app.wait_until(|a| a.shown("#droid-new-workstream")), "{}", app.tree());
    // (The project's path as Windows writes it, whatever slashes it was kept with.)
    assert!(app.wait_until(|a| a.texts().iter().any(|t| t.starts_with(r"The orchestrator starts in C:\work\billing."))), "{:?}", app.texts());
    assert!(app.tree().contains("0/120"), "the count: {}", app.tree());
    app.type_text("role:textbox \"Workstream name\"", "  Port billing ");
    app.frames(5);
    app.click("role:button \"Start\"");
    assert!(app.wait_until(|a| !a.shown("#droid-new-workstream")), "the dialog closes: {}", app.tree());
    let start = asked(&told, "ws_start");
    assert_eq!(start, vec![json!({ "op": "ws_start", "title": "Port billing", "symbol": "flag", "path": r"C:\work/billing", "space": "sp1" })]);
    assert!(told.borrow().iter().any(|(k, v)| k == "zeron.open" && v == &json!({ "session": "c-new" })), "{:?}", told.borrow());

    // The launch, as the proxy keeps it.
    launches.begin("c-new", Form { title: "Port billing".into(), symbol: Some("flag".into()), path: "C:/work/billing".into(), space: Some("sp1".into()), choice: Default::default(), listing: Default::default(), hackbot: false });
    launches.step("c-new", Step::Start);
    publish(&mut app, &launches);
    let tree = app.tree();
    for text in ["Welcome to your workstream!", "Starting your workstream", "Setting up your workstream…"] {
        assert!(tree.contains(text), "{text}: {tree}");
    }
    app.type_text("role:textbox \"Message\"", "go");
    app.key(zgx::input::Key::Enter);
    app.frames(5);
    assert!(!told.borrow().iter().any(|(k, _)| k == "fixture.sent"), "nothing is sent while it sets up");

    // It failed: said, with Discard.
    launches.fail("c-new", "");
    publish(&mut app, &launches);
    let tree = app.tree();
    for text in ["This workstream could not start.", "The workstream could not start."] {
        assert!(tree.contains(text), "{text}: {tree}");
    }
    assert!(!tree.contains("Starting your workstream"), "{tree}");
    app.click("role:button \"Discard\"");
    assert!(app.wait_until(|a| a.shown("#droid-new-workstream")), "the dialog again: {}", app.tree());
    assert_eq!(asked(&told, "ws_discard"), vec![json!({ "op": "ws_discard", "chat": "c-new" })]);
    // (Its chat gone, the window goes home, as Factory's to its sessions list:
    // the Workstreams page is retired, B28b.)
    assert!(told.borrow().iter().any(|(k, v)| k == "zeron.open" && v == &json!("home")), "{:?}", told.borrow());
    assert!(app.wait_until(|a| a.tree().contains("\"Port billing\"")), "filled in again: {}", app.tree());
    assert_eq!(app.error(), None);
    assert!(!told.borrow().iter().any(|(k, _)| k == "problem"), "{:?}", told.borrow());
}

/// Daemon (Hackbot HQ, deviation 237): the switch under the folder picks
/// the shield (until a symbol is chosen by hand) and shows the team's
/// capabilities; with the daemon's host not Linux it says so and Start
/// stays off; on Linux, Start asks for the team. Its launch's welcome
/// describes the audit team, with no shared folder.
#[test]
fn hackbot_hq_starts_only_on_a_linux_daemon_host_and_welcomes_its_team() {
    let told = Told::default();
    let mut app = page(told.clone());
    let mut launches = Launches::default();
    publish(&mut app, &launches);
    let caps = ["bwrap --unshare-all · /run/hackbot/hb.sock · bb-* skills only", "high autonomy · live WebSearch · optional steering"];
    let open = |app: &mut TestApp| {
        app.click("#droid-new-workstream-open");
        assert!(app.wait_until(|a| a.texts().iter().any(|t| t.starts_with("The orchestrator starts in"))), "{}", app.tree());
        app.type_text("role:textbox \"Workstream name\"", "Audit arc-node");
        app.frames(3);
        assert!(caps.iter().all(|c| !app.texts().iter().any(|t| t == c)), "off: no capabilities shown");
        app.click("role:switch \"Hackbot HQ\"");
        app.frames(5);
    };

    HOST.with(|h| *h.borrow_mut() = "windows");
    open(&mut app);
    let refused = |a: &mut TestApp| a.texts().iter().any(|t| t == super::new_workstream::HACKBOT_NEEDS_LINUX);
    assert!(app.wait_until(refused), "{}", app.tree());
    for c in caps {
        assert!(app.texts().iter().any(|t| t == c), "{c}: {:?}", app.texts());
    }
    assert!(app.find("role:button \"Workstream symbol: Shield\"").is_some(), "the shield: {}", app.tree());
    app.click("role:button \"Start\"");
    app.frames(5);
    assert!(asked(&told, "ws_start").is_empty(), "Start held off a Linux host: {:?}", told.borrow());
    app.click("role:button \"Cancel\"");
    assert!(app.wait_until(|a| !a.shown("#droid-new-workstream")), "closed: {}", app.tree());

    HOST.with(|h| *h.borrow_mut() = "linux");
    open(&mut app);
    assert!(!refused(&mut app), "{}", app.tree());
    app.click("role:button \"Start\"");
    assert!(app.wait_until(|_| !asked(&told, "ws_start").is_empty()), "{:?}", told.borrow());
    let start = &asked(&told, "ws_start")[0];
    assert_eq!((&start["hackbot"], &start["symbol"]), (&json!(true), &json!("shield")), "{start}");

    launches.begin("c-new", Form { title: "Audit arc-node".into(), symbol: Some("shield".into()), path: "C:/work/billing".into(), space: Some("sp1".into()), choice: Default::default(), listing: Default::default(), hackbot: true });
    publish(&mut app, &launches);
    let tree = app.tree();
    for text in ["Agents audit bounded slices", "Findings go through the gateway", "Steer from the composer"] {
        assert!(tree.contains(text), "{text}: {tree}");
    }
    assert!(!tree.contains("Shared notes and plans"), "no shared folder: {tree}");
    assert_eq!(app.error(), None);
    assert!(!told.borrow().iter().any(|(k, _)| k == "problem"), "{:?}", told.borrow());
}

/// The dialog as Zeron draws its own (ds/dialog.luau, Edit project's
/// `project_editor.luau`), Factory's options in it: the symbol button and
/// the name's box on one line at a control's height; it starts only when
/// asked (Start, or Enter: leaving the name changed is a commit too,
/// node.rs, and must not start it); the title bar built again doesn't reopen it;
/// the name stops at 120 as Droid counts it (UTF-16, new_workstream.rs).
#[test]
fn new_workstream_lines_up_as_zerons_dialogs_and_starts_only_when_asked() {
    let told = Told::default();
    let mut app = page(told.clone());
    publish(&mut app, &Launches::default());
    app.click("#droid-new-workstream-open");
    assert!(app.wait_until(|a| a.texts().iter().any(|t| t.starts_with("The orchestrator starts in"))), "{}", app.tree());

    let sym = app.bounds("role:button \"Workstream symbol: Flag\"");
    let field = app.bounds("role:textbox \"Workstream name\"");
    let (sym_mid, field_mid) = (sym.y + sym.height / 2., field.y + field.height / 2.);
    assert!((sym.height - 32.).abs() < 0.5 && (sym.width - 32.).abs() < 0.5, "the symbol button is a control's square: {sym:?}");
    assert!((sym_mid - field_mid).abs() <= 1., "on the name's line: {sym:?} {field:?}");

    // Typed, then the folder picker pressed: the name left changed starts nothing.
    app.type_text("role:textbox \"Workstream name\"", "Port billing");
    app.frames(3);
    app.click("#droid-new-workstream-folder");
    app.frames(5);
    assert!(asked(&told, "ws_start").is_empty(), "nothing starts on leaving the name: {:?}", told.borrow());
    app.key(zgx::input::Key::Escape);
    app.frames(5);
    app.click("role:button \"Cancel\"");
    assert!(app.wait_until(|a| !a.shown("#droid-new-workstream")), "closed: {}", app.tree());

    // The title bar built again (another route, then back): the dialog
    // stays closed.
    app.host.set_state("droid_new_workstream_fixture.page", Value::from("0")).unwrap();
    app.frames(5);
    app.host.set_state("droid_new_workstream_fixture.page", Value::from("1")).unwrap();
    app.frames(10);
    assert!(app.find("#droid-new-workstream").is_none(), "it doesn't reopen by itself: {}", app.tree());

    // 119 letters and an emoji are 121 of Droid's units: the emoji is cut.
    app.click("#droid-new-workstream-open");
    assert!(app.wait_until(|a| a.find("role:textbox \"Workstream name\"").is_some()), "{}", app.tree());
    let long = format!("{}\u{1F600}", "a".repeat(119));
    app.type_text("role:textbox \"Workstream name\"", &long);
    app.frames(5);
    app.click("role:button \"Start\"");
    assert!(app.wait_until(|a| !asked(&told, "ws_start").is_empty()), "{:?}", told.borrow());
    assert_eq!(asked(&told, "ws_start")[0]["title"], json!("a".repeat(119)));
    assert_eq!(app.error(), None);
    assert!(!told.borrow().iter().any(|(k, _)| k == "problem"), "{:?}", told.borrow());
}

/// New Workstream's branch field (B27b; findings 5.30 W1, the user's
/// layout D): shown for a git folder only, its panel the branches then
/// "Run in a worktree" with the worktree's rows under it. Turned on, with
/// Persistent, a setup profile and a base picked, Start launches with
/// Factory's fields (`KOo` prepareSubmit R:849253): the lifecycle, the
/// base, the profile, and no branch mode for a branch copy.
#[test]
fn new_workstream_launches_in_the_worktree_its_branch_field_chose() {
    let told = Told::default();
    let mut app = page(told.clone());
    publish(&mut app, &Launches::default());
    app.click("#droid-new-workstream-open");
    assert!(app.wait_until(|a| a.texts().iter().any(|t| t.starts_with("The orchestrator starts in"))), "{}", app.tree());
    assert!(app.find("#droid-new-workstream-branch").is_none(), "no branch field for a plain folder: {}", app.tree());

    app.click("#droid-new-workstream-folder");
    assert!(app.wait_until(|a| a.find("role:option ~\"shop\"").is_some()), "{}", app.tree());
    app.click("role:option ~\"shop\"");
    assert!(app.wait_until(|a| a.shown("#droid-new-workstream-branch")), "the branch field for a git folder: {}", app.tree());
    assert!(app.wait_until(|a| a.texts().iter().any(|t| t == r"The orchestrator starts in C:\work\shop on main. Agents on this machine share that checkout.")), "{:?}", app.texts());

    app.click("#droid-new-workstream-branch");
    app.frames(5);
    app.click("role:switch \"Run in a worktree\"");
    assert!(app.wait_until(|a| a.find("role:menuitem \"Lifecycle\"").is_some()), "the worktree's rows unfold: {}", app.tree());
    // (Each row's choices open beside it; each pick waits for its row.)
    let pick = |app: &mut TestApp, what: &str| {
        assert!(app.wait_until(|a| a.find(what).is_some()), "{what}: {}", app.tree());
        app.click(what);
        app.frames(5);
    };
    pick(&mut app, "role:menuitem \"Lifecycle\"");
    pick(&mut app, "role:option ~\"Persistent\"");
    pick(&mut app, "role:menuitem \"Setup profile\"");
    pick(&mut app, "role:option \"Node install\"");
    pick(&mut app, "role:option \"dev\"");
    let note = r"The orchestrator starts in a new worktree of C:\work\shop, cut from dev on a branch named after the workstream. Agents on this machine share it.";
    assert!(app.wait_until(|a| a.texts().iter().any(|t| t == note)), "{:?}", app.texts());

    app.type_text("role:textbox \"Workstream name\"", "Ship tags");
    let named = r"The orchestrator starts in a new worktree of C:\work\shop on droid/ship-tags-task, cut from dev. Agents on this machine share it.";
    assert!(app.wait_until(|a| a.texts().iter().any(|t| t == named)), "{:?}", app.texts());
    app.click("role:button \"Start\"");
    assert!(app.wait_until(|a| !a.shown("#droid-new-workstream")), "{}", app.tree());
    let launch = told.borrow().iter().find(|(k, _)| k == super::new_workstream::LAUNCH_DROID_WORKSTREAM).map(|(_, v)| v.clone()).expect("launched");
    assert_eq!(launch["cwd"], "C:/work/shop");
    assert_eq!(
        launch["worktree"],
        json!({ "lifecycle": "persistent", "baseBranch": "dev", "promptSlug": "ship-tags-task", "setupProfileId": "p1", "setupScript": true }),
        "{launch}"
    );
    assert!(launch.get("pullFromOrigin").is_none(), "{launch}");
    assert_eq!(app.error(), None);
    assert!(!told.borrow().iter().any(|(k, _)| k == "problem"), "{:?}", told.borrow());
}

/// New Workstream's branch switch (B27c; findings 5.30 W1, `fpn`
/// R:844420): outside a worktree a branch picked checks the folder out on
/// it. With chats running there the warning asks first (`mYe`) and nothing
/// is sent until Continue; Droid's answer that changes are uncommitted asks
/// how (`AYe`, "{n} files changed +a −d"); Commit as WIP sends the checkout
/// again with `resolution: "commit"`, and the field then names the new
/// branch.
#[test]
fn new_workstream_switches_the_folders_branch_as_factory_asks() {
    let told = Told::default();
    let mut app = page(told.clone());
    publish(&mut app, &Launches::default());
    app.click("#droid-new-workstream-open");
    app.click("#droid-new-workstream-folder");
    assert!(app.wait_until(|a| a.find("role:option ~\"shop\"").is_some()), "{}", app.tree());
    app.click("role:option ~\"shop\"");
    let on = |b: &str| format!(r"The orchestrator starts in C:\work\shop on {b}. Agents on this machine share that checkout.");
    assert!(app.wait_until(|a| a.texts().iter().any(|t| *t == on("main"))), "{:?}", app.texts());

    app.click("#droid-new-workstream-branch");
    assert!(app.wait_until(|a| a.find("role:option \"dev\"").is_some()), "{}", app.tree());
    app.click("role:option \"dev\"");
    let warning = "Warning: there are 2 sessions currently running that would be affected by switching branches. Switching to dev will change the working directory's branch for those sessions.";
    assert!(app.wait_until(|a| a.texts().iter().any(|t| t == warning)), "{:?}", app.texts());
    assert!(app.texts().iter().any(|t| t == "Active sessions in this project"), "{:?}", app.texts());
    let sent = |told: &Told| told.borrow().iter().filter(|(k, _)| k == super::branch_switch::CHECKOUT).map(|(_, v)| v.clone()).collect::<Vec<_>>();
    assert!(sent(&told).is_empty(), "nothing switched before Continue: {:?}", sent(&told));

    app.click("role:button \"Continue\"");
    assert!(app.wait_until(|a| a.texts().iter().any(|t| t == "Uncommitted changes on current branch")), "{:?}", app.texts());
    for line in ["Please choose how to handle them before switching to dev.", "3 files changed", "+12", "−4", "1 untracked file"] {
        assert!(app.texts().iter().any(|t| t == line), "{line}: {:?}", app.texts());
    }
    app.click("role:button \"Commit as WIP\"");
    assert!(app.wait_until(|a| a.texts().iter().any(|t| *t == on("dev"))), "the field on the new branch: {:?}", app.texts());
    assert_eq!(
        sent(&told),
        vec![json!({ "cwd": "C:/work/shop", "branch": "dev" }), json!({ "cwd": "C:/work/shop", "branch": "dev", "resolution": "commit" })]
    );
    assert_eq!(app.error(), None);
    assert!(!told.borrow().iter().any(|(k, _)| k == "problem"), "{:?}", told.borrow());
}

/// Workstream settings (B22d; Factory's `lrc` R:559484 as a page in
/// Settings under "Daemon"): a row per workstream, its General's Name and
/// four model fields as Factory words them, agents inheriting the lead's
/// model and effort ("Inherit (Opus)", "Inherit (High)"); a pick is asked
/// as the proxy's `ws_pick`, a rename as `ws_rename`.
#[test]
fn workstream_settings_lists_each_workstream_and_saves_its_fields() {
    let told = Told::default();
    let mut app = page_in("droid_workstream_settings_fixture.luau", told.clone());
    // The leads' "Settings" offered with no chat open (Settings at launch).
    app.host.shared("plugin.droid.droid", Value::Nil).set(json_value(&json!({ "workstreams": [{ "id": "w1", "chat": "c-lead", "title": "Port billing", "agents": 0, "state": "idle" }], "launches": {} })));
    app.frames(5);
    let offered = told.borrow().iter().any(|(k, v)| k == "menus" && v.to_string().contains("\"workstream_settings\"") && v.to_string().contains("c-lead"));
    assert!(offered, "Settings on the lead's row: {:?}", told.borrow());
    assert!(app.wait_until(|a| a.find("role:button \"Port billing\"").is_some()), "{}", app.tree());
    // On the page area's middle, as every Settings page (add_agent.luau
    // `sub_page`), not at its start.
    let row = app.bounds("role:button \"Port billing\"");
    assert!((row.x + row.width / 2. - 650.).abs() <= 2., "centred in the 1300 window: {row:?}");
    app.click("role:button \"Port billing\"");
    assert!(app.wait_until(|a| a.tree().contains("Orchestrator reasoning")), "{}", app.tree());
    let tree = app.tree();
    for text in ["Shown in the sidebar and above the workstream.", "Orchestrator model", "Agent model", "Agent reasoning", "Opus", "Inherit (Opus)", "Inherit (High)"] {
        assert!(tree.contains(text), "{text}: {tree}");
    }
    // Zeron's Select, named by its row (settings/general.luau).
    app.click("role:button \"Agent model\"");
    app.frames(5);
    app.click("role:menuitem \"Haiku\"");
    app.frames(5);
    assert_eq!(asked(&told, "ws_pick"), vec![json!({ "op": "ws_pick", "chat": "c-lead", "field": "agent_model", "value": "haiku" })], "{:?}", told.borrow());
    // Enter saves the name; leaving the field after it saves nothing more.
    app.type_text("role:textbox \"Name\"", " now");
    app.key(zgx::input::Key::Enter);
    app.frames(5);
    app.click("role:button \"Agent reasoning\"");
    app.frames(5);
    app.key(zgx::input::Key::Escape);
    app.frames(5);
    assert_eq!(asked(&told, "ws_rename"), vec![json!({ "op": "ws_rename", "chat": "c-lead", "title": "Port billing now" })], "{:?}", told.borrow());
    assert_eq!(app.error(), None);
    assert!(!told.borrow().iter().any(|(k, _)| k == "problem"), "{:?}", told.borrow());
}

/// Settings › Session Defaults (B26b, B26c; Factory's `Fzu`): its four
/// sections with Factory's words, a locked row naming who manages it, an
/// unavailable model marked, an override listed, a tier inheriting, and a
/// pick saved by Droid's request field. Its siblings (B26d): Missions with
/// `zQo`'s rows; Workstream Defaults' budget a draft, saved only with Save.
#[test]
fn session_defaults_shows_droids_defaults_and_saves_a_pick() {
    let told = Told::default();
    let mut app = page_in("droid_session_defaults_fixture.luau", told.clone());
    assert!(app.wait_until(|a| a.tree().contains("Default model")), "{}", app.tree());
    let tree = app.tree();
    for text in [
        "General", "Model and behavior defaults for new sessions.", "Default reasoning level", "Managed by project settings",
        "Promote Anthropic conversation caches to 1hr", "Spec Mode", "Spec save directory", "Compaction", "Default compaction token limit",
        "Haiku", "Add override", "Enable threshold compaction", "Subagent Task Models", "Light task model", "Inherit (Low)",
        "Mission Defaults", "Orchestrator model", "Worker reasoning level", "Validator model", "Skip scrutiny", "Skip user testing",
        "Orchestrator compaction budget", "300K",
    ] {
        assert!(tree.contains(text), "{text}: {tree}");
    }
    assert!(!tree.contains("Discard"), "no draft yet: {tree}");
    app.click("role:button \"Default model\"");
    app.frames(5);
    assert!(app.tree().contains("Old (unavailable)"), "{}", app.tree());
    app.click("role:menuitem \"Haiku\"");
    app.frames(5);
    assert_eq!(asked(&told, "sd_set"), vec![json!({ "op": "sd_set", "key": "modelId", "value": "haiku" })], "{:?}", told.borrow());

    // (The three pages one under the other: all of them on screen.)
    app.ui.scene.borrow_mut().resize(1300., 4000.);
    app.frames(5);
    app.click("role:button \"Orchestrator compaction budget\"");
    app.frames(5);
    app.click("role:menuitem \"500K\"");
    app.frames(5);
    assert!(app.tree().contains("Discard"), "{}", app.tree());
    assert_eq!(asked(&told, "sd_set").len(), 1, "a draft isn't saved: {:?}", told.borrow());
    app.click("role:button \"Save\"");
    app.frames(5);
    assert_eq!(asked(&told, "sd_set")[1], json!({ "op": "sd_set", "key": "orchestratorCompactionTokenLimit", "value": "500000" }), "{:?}", told.borrow());
    assert_eq!(app.error(), None);
    assert!(!told.borrow().iter().any(|(k, _)| k == "problem"), "{:?}", told.borrow());
}

/// Settings › Custom Models (B26e; Factory's `ZFo`, `Fyu`, `Nyu`): Droid's
/// custom models listed with Factory's words (the count, a row's provider,
/// its `model · baseUrl · key` line, "Invalid"); Remove asks first in a
/// dialog naming the model, and only its confirm sends the removal by the
/// row's index and model and the list's revision; the list is then drawn
/// from Droid's answer. Add Model (B26f) opens the editor as a sub page:
/// OpenCode Go picked, a model and key typed, Save sends the proxy's
/// configuration and lands back on the list. Droid's words are shown as
/// they are: a key kept as `${OPENCODE_API_KEY}` is not a template.
#[test]
fn custom_models_lists_droids_and_removes_one_after_asking() {
    let told = Told::default();
    let mut app = page_in("droid_custom_models_fixture.luau", told.clone());
    assert!(app.wait_until(|a| a.tree().contains("Custom Models · 2")), "{}", app.tree());
    let tree = app.tree();
    for text in ["Kimi", "OpenAI-compatible", "kimi-k3 · https://api.example.com/v1 · ••••abcd", "glm-5 · ${OPENCODE_API_KEY}", "Anthropic", "Invalid", "Use models with your own API keys (BYOK)."] {
        assert!(tree.contains(text), "{text}: {tree}");
    }
    // The Claude plan (deviation 223) as Factory's Model Provider Accounts
    // offer a plan: Continue with Claude adds its models, which the list
    // leaves to the account; Disconnect asks first, with Factory's words.
    for text in ["Model Provider Accounts", "Use your Claude plan models in your Droid sessions."] {
        assert!(tree.contains(text), "{text}: {tree}");
    }
    app.click("#droid-cm-claude-connect");
    assert!(app.wait_until(|a| a.tree().contains("Connected · Max plan")), "{}", app.tree());
    assert_eq!(asked(&told, "cm_claude_connect").len(), 1, "{:?}", told.borrow());
    assert!(app.tree().contains("Custom Models · 2") && !app.tree().contains("Opus 5.5 · Claude"), "{}", app.tree());
    app.click("#droid-cm-claude-disconnect");
    app.frames(10);
    assert!(app.tree().contains("This will remove your personal connection to Claude."), "{}", app.tree());
    assert!(asked(&told, "cm_claude_disconnect").is_empty(), "asked first: {:?}", told.borrow());
    app.click("role:dialog \"Disconnect Claude?\" >> role:button \"Disconnect\"");
    assert!(app.wait_until(|a| a.shown("#droid-cm-claude-connect")), "{}", app.tree());
    assert_eq!(asked(&told, "cm_claude_disconnect").len(), 1, "{:?}", told.borrow());
    // (Its dialog's closing motion over before the next click.)
    app.frames(30);
    app.click("role:button \"Remove glm-5\"");
    app.frames(10);
    assert!(app.tree().contains("Remove glm-5 from this computer?"), "{}", app.tree());
    assert!(asked(&told, "cm_remove").is_empty(), "asked first: {:?}", told.borrow());
    app.click("role:button \"Remove Model\"");
    app.frames(10);
    assert_eq!(asked(&told, "cm_remove"), vec![json!({ "op": "cm_remove", "index": 1, "model": "glm-5", "revision": "r1" })], "{:?}", told.borrow());
    assert!(app.wait_until(|a| a.tree().contains("Custom Models · 1")), "{}", app.tree());
    assert!(!app.tree().contains("button \"Remove glm-5\""), "{}", app.tree());
    assert!(!app.tree().contains("OpenCode Go usage"), "no Go model, no key: {}", app.tree());

    app.click("#droid-cm-add");
    assert!(app.wait_until(|a| a.tree().contains("Add Custom Model")), "{}", app.tree());
    assert!(app.tree().contains("Configure a provider and model on this computer."), "{}", app.tree());
    app.click("role:button \"Provider\"");
    app.frames(5);
    app.click("role:menuitem \"OpenCode Go\"");
    assert!(app.wait_until(|a| a.tree().contains("Endpoint: https://opencode.ai/inference/go/openai/v1")), "{}", app.tree());
    app.type_text("role:textbox \"Model\"", "deepseek-v4.1-flash");
    app.frames(5);
    app.type_text("role:textbox \"API key\"", "oc_sk_test");
    app.frames(10);
    app.click("#droid-cm-save");
    assert!(app.wait_until(|a| a.tree().contains("Custom Models · 3")), "{}", app.tree());
    let upsert: Vec<Json> = told.borrow().iter().filter(|(k, _)| k == "upsert").map(|(_, v)| v.clone()).collect();
    assert_eq!(upsert.len(), 1, "{:?}", told.borrow());
    let config = &upsert[0]["configuration"];
    assert_eq!((config["model"].as_str(), config["apiKey"].as_str(), config["baseUrl"].as_str()), (Some("deepseek-v4.1-flash"), Some("oc_sk_test"), Some("https://opencode.ai/inference/go/openai/v1")), "{upsert:?}");
    assert_eq!(upsert[0]["expectedRevision"], "r1");
    // The Go model saved: its allowance under the list (deviation 109).
    let tree = app.tree();
    assert!(tree.contains("OpenCode Go usage"), "{tree}");
    for (window, used) in [("5 hours", "12%"), ("Weekly", "85%"), ("Monthly", "40%")] {
        assert!(tree.contains(window) && tree.contains(used), "{window} {used}: {tree}");
    }
    assert_eq!(app.error(), None);
    assert!(!told.borrow().iter().any(|(k, _)| k == "problem"), "{:?}", told.borrow());
}

/// "Set defaults for {mode} Mode" (B26h, findings 5.29 section 4): the
/// model picker's gear on the Droid tab (hook M1) opens the composer's
/// mode's dialog, a model picked moves its reasoning to one it supports
/// (`V2e`), and Confirm saves each changed row in order and applies each
/// to the chat as Factory's `onApplyCurrentValue` does (Q6): an open chat's
/// config takes the model, reasoning and autonomy level; a new chat's
/// composer takes them, and Spec's rows as its model options. Another
/// agent's tab has no gear.
#[test]
fn set_defaults_saves_the_modes_rows_and_applies_them_to_the_chat() {
    let told = Told::default();
    let mut app = page_in("droid_mode_defaults_fixture.luau", told.clone());
    app.frames(10);
    // (The picker opens folded onto the chosen model; a click on it opens
    // it out, with the tabs and the search row the gear sits in.)
    let open_out = |app: &mut TestApp, chosen: &str| {
        app.click("#chat-composer >> role:button \"Model\"");
        app.frames(5);
        app.click(&format!("role:option \"{chosen}\""));
        app.frames(10);
    };
    let gear = |app: &mut TestApp| {
        open_out(app, "Opus 5.5");
        assert!(app.wait_until(|a| a.shown("#model-picker-defaults")), "the gear on Droid's tab: {}", app.tree());
        app.click("#model-picker-defaults");
    };
    gear(&mut app);
    assert!(app.wait_until(|_| !asked(&told, "md_open").is_empty()), "asked: {:?}", told.borrow());
    assert!(app.wait_until(|a| a.shown("role:dialog \"Set defaults for Normal Mode\"")), "{}", app.tree());
    assert_eq!(asked(&told, "md_open"), vec![json!({ "op": "md_open", "mode": "normal" })]);
    for text in ["Reasoning", "Autonomy", "Extra High"] {
        assert!(app.tree().contains(text), "{text}: {}", app.tree());
    }
    app.click("#droid-md-modelId");
    app.frames(5);
    app.click("role:menuitem \"Haiku 5\"");
    // (Haiku has no Extra High: its own default.)
    assert!(app.wait_until(|a| !a.tree().contains("Extra High")), "{}", app.tree());
    let autonomy = |app: &mut TestApp, level: &str| {
        app.click("#droid-md-autonomyLevel");
        app.frames(5);
        app.click(&format!("#droid-md-autonomyLevel >> role:menuitem \"{level}\""));
        app.frames(10);
    };
    autonomy(&mut app, "High");
    app.click("role:button \"Confirm\"");
    assert!(app.wait_until(|a| !a.shown("role:dialog \"Set defaults for Normal Mode\"")), "{}", app.tree());
    let heard = |key: &str| -> Vec<Json> { told.borrow().iter().filter(|(k, _)| k == key).map(|(_, v)| v.clone()).collect() };
    assert_eq!(heard("md_saved"), vec![json!([["modelId", "haiku"], ["reasoningEffort", "medium"], ["autonomyLevel", "high"]])], "{:?}", told.borrow());
    assert_eq!(heard("md_chat"), vec![json!("c-open")]);
    // (The level with its nearest access mode, as the chip writes them:
    // full access is no `access` at all.)
    assert_eq!(
        heard("md_config"),
        vec![json!({ "harness": "acp.daemon-droid", "model": "haiku", "reasoning": "medium", "modelOptions": { "droidAutonomy": "high" } })]
    );

    // A new chat in Plan: Spec's rows.
    app.host.shared("droid_mode_defaults_fixture.session", Value::Nil).set(Value::from(""));
    app.host.shared("droid_mode_defaults_fixture.plan", Value::Nil).set(Value::Bool(true));
    app.frames(10);
    gear(&mut app);
    assert!(app.wait_until(|a| a.shown("role:dialog \"Set defaults for Spec Mode\"")), "{}", app.tree());
    assert!(app.tree().contains("Default spec mode model") && app.tree().contains("Same as main"), "{}", app.tree());
    app.click("role:button \"Back\"");
    assert!(app.wait_until(|a| !a.shown("role:dialog \"Set defaults for Spec Mode\"")), "{}", app.tree());
    assert!(!asked(&told, "md_close").is_empty(), "{:?}", told.borrow());
    // Confirmed, Spec's model and reasoning are the new chat's options.
    gear(&mut app);
    assert!(app.wait_until(|a| a.shown("role:dialog \"Set defaults for Spec Mode\"")), "{}", app.tree());
    app.frames(10);
    app.click("role:button \"Default spec mode model\"");
    app.frames(5);
    app.click("#droid-md-specModeModelId >> role:menuitem \"Haiku 5\"");
    app.frames(10);
    app.click("role:button \"Confirm\"");
    let shared = |app: &TestApp, key: &str| value_json(&app.host.shared(key, Value::Nil).signal().get());
    assert!(app.wait_until(|a| shared(a, "droid_mode_defaults_fixture.options")["droidSpecModel"] == "haiku"), "{}", app.tree());
    let spec_effort = shared(&app, "droid_mode_defaults_fixture.options")["droidSpecReasoning"].clone();
    assert!(spec_effort == "low" || spec_effort == "medium", "Haiku's: {spec_effort}");
    assert_eq!(shared(&app, "droid_mode_defaults_fixture.model"), json!("acp.daemon-droid/opus"), "the main model stays");

    // A new chat in Normal: Confirm's model, reasoning and level are the
    // composer's.
    app.host.shared("droid_mode_defaults_fixture.plan", Value::Nil).set(Value::Bool(false));
    app.frames(10);
    gear(&mut app);
    assert!(app.wait_until(|a| a.shown("role:dialog \"Set defaults for Normal Mode\"")), "{}", app.tree());
    app.frames(10);
    app.click("#droid-md-modelId");
    app.frames(5);
    app.click("#droid-md-modelId >> role:menuitem \"Haiku 5\"");
    app.frames(10);
    autonomy(&mut app, "Low");
    app.click("role:button \"Confirm\"");
    assert!(app.wait_until(|a| shared(a, "droid_mode_defaults_fixture.model") == json!("acp.daemon-droid/haiku")), "{}", app.tree());
    assert_eq!(shared(&app, "droid_mode_defaults_fixture.effort"), json!("medium"));
    assert_eq!(shared(&app, "droid_mode_defaults_fixture.access"), json!("low"));
    assert_eq!(heard("md_chat").last(), Some(&Json::Null));

    // Another agent's tab: no gear.
    app.host.shared("droid_mode_defaults_fixture.model", Value::Nil).set(Value::from("acp.codex/gpt"));
    app.frames(10);
    open_out(&mut app, "GPT");
    assert!(app.shown("role:tab \"Codex\""), "opened out: {}", app.tree());
    assert!(app.find("#model-picker-defaults").is_none(), "{}", app.tree());
    assert_eq!(app.error(), None);
}

/// Settings › Daemon › Worktrees (B27d; Factory's `Z$o`, `ONd`, `akc`):
/// Factory's words over Zeron's folder and Droid's limit; a limit typed
/// outside 1-100 goes back and nothing is saved, one inside is saved as
/// `worktreeAutoDeleteLimit`. The shop's profiles Local then Shared, a
/// shared one viewed, not deleted; Add profile's Save stays off while
/// `akc`'s rule says why, and sends only the fields filled.
#[test]
fn worktrees_saves_a_limit_droid_takes_and_a_profile_akc_allows() {
    let told = Told::default();
    let mut app = page_in("droid_worktrees_fixture.luau", told.clone());
    assert!(app.wait_until(|a| a.tree().contains("Node install")), "{}", app.tree());
    let tree = app.tree();
    for text in [
        "Worktree Settings", "Worktree directory", "C:/Users/me/.zeron/worktrees", "Ephemeral worktrees limit", "worktrees", "Setup profiles",
        "Configure how new worktrees are set up for a project.", "Local", "Shared", "Setup script", "Repo setup", "Setup script · Droid prompt",
    ] {
        assert!(tree.contains(text), "{text}: {tree}");
    }
    assert!(app.find("role:button \"View Repo setup\"").is_some() && app.find("role:button \"Delete Repo setup\"").is_none(), "{tree}");
    let limit = "role:spinbutton \"Ephemeral worktrees limit\"";
    let saved = |told: &Told| -> Vec<Json> { told.borrow().iter().filter(|(k, _)| k == "wt_limit_saved").map(|(_, v)| v.clone()).collect() };
    app.fill(limit, "0");
    app.keys("Enter");
    app.frames(10);
    assert!(saved(&told).is_empty(), "nothing saved: {:?}", told.borrow());
    assert_eq!(app.text(limit), "15", "put back: {}", app.tree());
    app.fill(limit, "30");
    app.keys("Enter");
    assert!(app.wait_until(|_| !saved(&told).is_empty()), "{:?}", told.borrow());
    assert_eq!(saved(&told), vec![json!(30)]);
    assert_eq!(app.text(limit), "30");

    app.click("#droid-wt-add");
    assert!(app.wait_until(|a| a.shown("role:dialog \"Add worktree setup profile\"")), "{}", app.tree());
    assert!(app.wait_until(|a| a.text("#droid-wt-blocker") == "Profile name required"), "{}", app.tree());
    app.type_text("role:textbox \"Profile name (required)\"", "Docker");
    assert!(app.wait_until(|a| a.text("#droid-wt-blocker").starts_with("A setup script")), "{}", app.tree());
    app.click("role:button \"Save\"");
    app.frames(5);
    assert!(!told.borrow().iter().any(|(k, _)| k == "wt_profile_saved"), "Save is off: {:?}", told.borrow());
    app.type_text("role:textbox \"Cleanup script\"", "docker compose down");
    assert!(app.wait_until(|a| a.text("#droid-wt-blocker").is_empty()), "{}", app.tree());
    app.click("role:button \"Save\"");
    assert!(app.wait_until(|a| !a.shown("role:dialog \"Add worktree setup profile\"")), "{}", app.tree());
    let sent: Vec<Json> = told.borrow().iter().filter(|(k, _)| k == "wt_profile_saved").map(|(_, v)| v.clone()).collect();
    assert_eq!(sent, vec![json!({ "cwd": r"C:\work/billing", "name": "Docker", "cleanupScript": "docker compose down" })]);
    assert!(app.wait_until(|a| a.tree().contains("Docker")), "{}", app.tree());
    assert_eq!(app.error(), None);
    assert!(!told.borrow().iter().any(|(k, _)| k == "problem"), "{:?}", told.borrow());
}

/// Settings › Worktrees' "Managed worktrees" and the delete dialog (B27e;
/// Factory's `sWu`, `okc`, `fef`): the shop's worktrees, Ephemeral then
/// Persistent; Delete on a dirty one inspects it and shows what it holds,
/// its branch and its open PR; with "Delete local branch" checked, Delete
/// worktree sends `cleanup_worktree` forced and with the local branch,
/// archives Daemon's chat for the session Droid archived, says Factory's
/// "Worktree deleted with warnings: …" and lists the shop again.
#[test]
fn managed_worktrees_delete_a_dirty_one_and_archive_its_chat() {
    let told = Told::default();
    let mut app = page_in("droid_worktrees_fixture.luau", told.clone());
    app.ui.scene.borrow_mut().resize(1300., 2400.);
    assert!(app.wait_until(|a| a.tree().contains("C:/wt/shop-fix")), "{}", app.tree());
    let tree = app.tree();
    for text in ["Managed worktrees", "C:/work/shop", "Ephemeral · 1", "Persistent · 1", "shop (shop-feature)", "Fix login", "No active sessions"] {
        assert!(tree.contains(text), "{text}: {tree}");
    }
    app.click("role:button \"Delete C:/wt/shop-fix\"");
    assert!(app.wait_until(|a| a.shown("role:dialog \"Delete worktree\"") && a.tree().contains("PR open")), "{}", app.tree());
    // (Once it has arrived.)
    app.frames(15);
    let tree = app.tree();
    for text in [
        "Deleting this worktree will also archive 1 associated", "Warning: this worktree has", "+12", "uncommitted changes", "1 untracked file", "Path:",
        "Branch:", "fix-login", "Delete local branch", "Delete origin branch",
    ] {
        assert!(tree.contains(text), "{text}: {tree}");
    }
    assert!(!tree.contains("Deleting the origin branch closes"), "only once origin is checked: {tree}");
    app.click("role:checkbox \"Delete local branch\"");
    app.frames(5);
    app.click("role:dialog \"Delete worktree\" >> role:button \"Delete worktree\"");
    let heard = |told: &Told, key: &str| -> Vec<Json> { told.borrow().iter().filter(|(k, _)| k == key).map(|(_, v)| v.clone()).collect() };
    assert!(app.wait_until(|_| !heard(&told, "cleanup").is_empty()), "{:?}", told.borrow());
    assert_eq!(heard(&told, "cleanup"), vec![json!({ "worktreePath": "C:/wt/shop-fix", "deleteLocalBranch": true, "deleteRemoteBranch": false, "force": true })]);
    assert!(asked(&told, "wt_inspect").len() == 1, "inspected first: {:?}", told.borrow());
    assert_eq!(heard(&told, "mutate"), vec![json!({ "op": "setChatArchived", "chatId": "c-fix", "archived": true, "force": true })]);
    assert!(app.wait_until(|_| heard(&told, "toast").iter().any(|t| t.to_string().contains("Worktree deleted with warnings: Branch fix-login was not deleted."))), "{:?}", told.borrow());
    assert!(app.wait_until(|a| !a.tree().contains("Ephemeral · 1") && a.tree().contains("Persistent · 1")), "listed again: {}", app.tree());
    assert_eq!(app.error(), None);
    assert!(!told.borrow().iter().any(|(k, _)| k == "problem"), "{:?}", told.borrow());
}

/// The archive guard (B27f, hook A1; Factory's `Lft`, `ZLo`, `TOo`, 5.30
/// Q10): archiving the last chat of a managed worktree through Zeron's
/// archive opens "Delete worktree" with "Archiving this session will
/// delete its worktree." and Cancel leaves it unarchived; a chat in a plain
/// folder is archived at once, with no dialog.
#[test]
fn archiving_a_worktrees_last_chat_asks_to_delete_it_first() {
    let told = Told::default();
    let mut app = page_in("droid_archive_fixture.luau", told.clone());
    app.host.shared("plugins", Value::Nil).set(json_value(&json!({ "state": "ready", "list": [{ "id": "droid", "status": "on" }] })));
    let chat = |id: &str, title: &str, session: &str, cwd: &str| {
        json!({ "id": id, "title": title, "device": "d1", "harness": "acp.daemon-droid", "harness_session": session, "cwd": cwd, "updated": 1, "created": 1 })
    };
    app.host.shared("sessions", Value::Nil).set(json_value(&json!({
        "state": "ready", "devices": [], "projects": [], "archived": [], "places": { "pinned": [], "sections": [] }, "places_ready": true,
        "chats": [chat("c-fix", "Fix login", "s-fix", "C:/wt/shop-fix"), chat("c-plain", "Notes", "s-plain", "C:/work/notes")],
    })));
    app.frames(10);
    let heard = |told: &Told, key: &str| -> Vec<Json> { told.borrow().iter().filter(|(k, _)| k == key).map(|(_, v)| v.clone()).collect() };

    app.click("#archive-fix");
    assert!(app.wait_until(|a| a.shown("role:dialog \"Delete worktree\"")), "{}", app.tree());
    app.frames(15);
    assert!(app.tree().contains("Archiving this session will delete its worktree."), "{}", app.tree());
    assert_eq!(asked(&told, "wt_archive_check"), vec![json!({ "op": "wt_archive_check", "chat": "c-fix" })]);
    app.click("role:dialog \"Delete worktree\" >> role:button \"Cancel\"");
    assert!(app.wait_until(|a| !a.shown("role:dialog \"Delete worktree\"")), "{}", app.tree());
    app.frames(10);
    assert!(heard(&told, "mutate").is_empty() && heard(&told, "cleanup").is_empty(), "Cancel archives nothing: {:?}", told.borrow());

    app.click("#archive-plain");
    assert!(app.wait_until(|_| !heard(&told, "mutate").is_empty()), "{:?}", told.borrow());
    assert_eq!(heard(&told, "mutate"), vec![json!({ "op": "setChatArchived", "chatId": "c-plain", "archived": true })]);
    app.frames(10);
    assert!(!app.shown("role:dialog \"Delete worktree\""), "{}", app.tree());
    assert_eq!(app.error(), None);
    assert!(!told.borrow().iter().any(|(k, _)| k == "problem"), "{:?}", told.borrow());
}

/// The sidebar's Workstreams section (B28b, hook W1; findings 5.32 B;
/// Factory's `ksn` R:503820, `missionV2Sessions` R:1058135-1058146, `sGe`
/// R:200016): with the Droid plugin on and the list known, Zeron's sidebar
/// draws "Workstreams" after Pinned with each lead's chat in it, not under
/// its project, its symbol in its agent's place and its team's state in its
/// corner; the section's "+" opens New Workstream.
#[test]
fn a_workstreams_lead_is_listed_in_its_section_and_its_plus_opens_new_workstream() {
    let told = Told::default();
    let mut app = page_in("droid_workstreams_section_fixture.luau", told.clone());
    app.host.shared("plugins", Value::Nil).set(json_value(&json!({ "state": "ready", "list": [{ "id": "droid", "status": "on" }] })));
    let chat = |id: &str, title: &str| json!({ "id": id, "title": title, "project": "p1", "device": "d1", "updated": 1, "created": 1 });
    app.host.shared("sessions", Value::Nil).set(json_value(&json!({
        "state": "ready", "here": "d1", "devices": [{ "id": "d1", "name": "Laptop", "here": true, "online": true }],
        "projects": [{ "id": "p1", "name": "Shop", "device": "d1", "path": "C:/work/shop" }],
        "archived": [], "places": { "pinned": [], "sections": [] }, "places_ready": true,
        "chats": [chat("c-lead", "Port billing"), chat("c-plain", "Fix the login")],
    })));
    app.frames(10);
    assert!(told.borrow().iter().any(|(k, v)| k == "droid_watch" && v == &json!(true)), "the section keeps the workstreams: {:?}", told.borrow());
    app.host.shared("plugin.droid.droid", Value::Nil).set(json_value(&json!({ "workstreams": [
        { "id": "lead", "chat": "c-lead", "title": "Port billing", "agents": 1, "team": "working", "symbol": "bug", "sessions": ["lead", "a1"], "ledger": false },
    ] })));
    assert!(app.wait_until(|a| a.tree().contains("\"Workstreams\"")), "{}", app.tree());
    app.frames(10);
    let tree = app.tree();
    let at = |text: &str| tree.find(&format!("\"{text}\"")).unwrap_or_else(|| panic!("{text}: {tree}"));
    assert!(at("Workstreams") < at("Port billing") && at("Port billing") < at("Shop") && at("Shop") < at("Fix the login"), "{tree}");
    assert!(tree.rfind("\"Port billing\"").unwrap() < at("Shop"), "the lead is not under its project: {tree}");
    assert!(app.find(".session-symbol").is_some(), "the symbol in its agent's place: {tree}");
    // (Its own state idle, its agent at work: `sGe` gives the row its team's.)
    assert!(tree[at("Port billing")..at("Shop")].contains("\"Working\""), "its team at work, its corner says so: {tree}");

    // Zeron's Activity view (on by default) draws no sections, but Factory's
    // sidebar always has its Workstreams (`ksn` R:503820): the section stays,
    // after Pinned, and its lead leaves the one list.
    app.click("role:button \"Sidebar view options\"");
    assert!(app.wait_until(|a| a.find("role:checkbox \"Activity\"").is_some()), "{}", app.tree());
    app.click("role:checkbox \"Activity\"");
    app.key(zgx::input::Key::Escape);
    assert!(app.wait_until(|a| a.find("role:button \"Activity\"").is_some()), "the Activity view: {}", app.tree());
    app.frames(10);
    let tree = app.tree();
    let at = |text: &str| tree.find(&format!("\"{text}\"")).unwrap_or_else(|| panic!("{text}: {tree}"));
    assert!(at("Workstreams") < at("Port billing") && at("Port billing") < at("Activity") && at("Activity") < at("Fix the login"), "{tree}");
    assert_eq!(tree.matches("\"Port billing\"").count(), tree[..at("Activity")].matches("\"Port billing\"").count(), "the lead is not in the list too: {tree}");

    app.hover("\"Workstreams\"");
    assert!(app.wait_until(|a| a.find("role:button \"New Workstream\"").is_some()), "{}", app.tree());
    app.click("role:button \"New Workstream\"");
    assert!(app.wait_until(|a| a.shown("#droid-new-workstream")), "{}", app.tree());
    assert_eq!(app.error(), None);
    assert!(!told.borrow().iter().any(|(k, _)| k == "problem"), "{:?}", told.borrow());
}

#[test]
fn custom_models_bridge_surfaces_account_and_go_key_errors_in_page() {
    use std::sync::{Arc, Mutex};
    use super::custom_model_editor::Editor;
    use super::custom_models::{self as cm, Op as Cm};
    use super::custom_models_bridge::droid_custom_models_with;

    let told = Told::default();
    let open_state: Arc<Mutex<Option<Editor>>> = Arc::new(Mutex::new(None));
    let upserts: Arc<Mutex<Vec<Json>>> = Arc::new(Mutex::new(Vec::new()));
    let go_key_fails: Arc<Mutex<bool>> = Arc::new(Mutex::new(true));

    let listing_r1 = json!({
        "revision": "r1",
        "models": [
            { "rawIndex": 0, "model": "kimi-k3", "displayName": "Kimi", "provider": "generic-chat-completion-api", "baseUrl": "https://api.example.com/v1", "apiKeyMask": "••••abcd", "isValid": true }
        ]
    });
    let listing_r2 = json!({
        "revision": "r2",
        "models": [
            { "rawIndex": 0, "model": "kimi-k3", "displayName": "Kimi", "provider": "generic-chat-completion-api", "baseUrl": "https://api.example.com/v1", "apiKeyMask": "••••abcd", "isValid": true },
            { "rawIndex": 1, "model": "deepseek-v4.1-flash", "provider": "generic-chat-completion-api", "baseUrl": "https://opencode.ai/inference/go/openai/v1", "isValid": true }
        ]
    });

    let rpc = {
        let upserts = upserts.clone();
        let go_key_fails = go_key_fails.clone();
        let listing_r1 = listing_r1.clone();
        let listing_r2 = listing_r2.clone();
        Arc::new(move |method: &'static str, params: Json| {
            let upserts = upserts.clone();
            let go_key_fails = go_key_fails.clone();
            let listing_r1 = listing_r1.clone();
            let listing_r2 = listing_r2.clone();
            async move {
                match method {
                    m if m == super::claude_plan::HARNESSES => Ok(json!([{ "id": "claude-code", "installed": true }])),
                    m if m == super::claude_plan::ACCOUNTS => Err("accounts unavailable".to_string()),
                    m if m == super::go_usage::USAGE => Ok(json!({ "configured": false, "usage": null })),
                    m if m == cm::SUGGEST => Err("suggest offline".to_string()),
                    m if m == cm::GO_KEY => {
                        if *go_key_fails.lock().unwrap() {
                            Err("keychain locked".to_string())
                        } else {
                            Ok(Json::Null)
                        }
                    }
                    m if m == cm::DAEMON_CALL => match params["method"].as_str() {
                        Some(cm::LIST) => Ok(listing_r1),
                        Some(cm::UPSERT) => {
                            upserts.lock().unwrap().push(params["params"].clone());
                            Ok(listing_r2)
                        }
                        other => Err(format!("unexpected daemon method: {other:?}")),
                    },
                    other => Err(format!("unexpected rpc: {other}")),
                }
            }
        })
    };

    // Direct bridge check: ListAgentAccounts RPC failure returns CLAUDE_FAILED (not CLAUDE_SIGNED_OUT).
    let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
    let connect_err = rt.block_on(droid_custom_models_with(Cm::ClaudePlan(true), &open_state, &*rpc)).unwrap_err();
    assert_eq!(connect_err, cm::CLAUDE_FAILED);

    // Mount Custom Models page wired to the real bridge helper.
    let entry = crate::ui_dir().join("droid_custom_models_fixture.luau");
    let item = builtin("droid");
    let mut app = {
        let told = told.clone();
        let open_state = open_state.clone();
        let rpc = rpc.clone();
        TestApp::new(move |runtime| {
            let host = lend_design_system(ScriptHost::new(runtime, &entry), &entry);
            expose_surface(&host);
            expose_own(&host, "droid");
            locales::publish(&host, "droid", &builtin_dir().join("droid"));
            for name in ["result", "ack", "menus", "toast", "problem", "add_page", "droid_watch", "droid_watch_session", "droid_watch_reviews", "droid_watch_automations", "droid_watch_progress", "droid_watch_files", "open_tab", "close_tab", "store_set", "cost", "palette_source"] {
                let (heard, key) = (told.clone(), name.to_string());
                host.action(format!("plugin.droid.{name}"), move |v: Value| heard.borrow_mut().push((key.clone(), value_json(&v))));
            }
            let (heard, open_state, rpc) = (told.clone(), open_state.clone(), rpc.clone());
            host.async_action("plugin.droid.droid_call", move |v: Value| {
                let v = value_json(&v);
                heard.borrow_mut().push(("droid_call".into(), v.clone()));
                let open_state = open_state.clone();
                let rpc = rpc.clone();
                async move {
                    match super::call(&v, |p| p == "droid") {
                        Ok(super::Asked::CustomModels(op)) => droid_custom_models_with(op, &open_state, &*rpc).await.map(|a| json_value(&a)),
                        Ok(_) => Ok(json_value(&Json::Null)),
                        Err(e) => Err(e),
                    }
                }
            });
            host.set_plugins(item.plugin().into_iter().collect());
            host
        })
    };
    app.ui.scene.borrow_mut().resize(1300., 900.);
    app.frames(10);

    // ListAgentAccounts failed: list renders, Claude section is omitted (not shown as signed out).
    assert!(app.wait_until(|a| a.tree().contains("Custom Models · 1")), "{}", app.tree());
    assert!(!app.tree().contains("Model Provider Accounts"), "{}", app.tree());
    assert!(!app.tree().contains("Sign in to Claude Code"), "{}", app.tree());

    // Open Add Custom Model, pick OpenCode Go, save when GO_KEY fails -> error toast + OPEN revision synced to r2.
    app.click("#droid-cm-add");
    assert!(app.wait_until(|a| a.tree().contains("Add Custom Model")), "{}", app.tree());
    app.click("role:button \"Provider\"");
    app.frames(5);
    app.click("role:menuitem \"OpenCode Go\"");
    assert!(app.wait_until(|a| a.tree().contains("Endpoint: https://opencode.ai/inference/go/openai/v1")), "{}", app.tree());
    app.type_text("role:textbox \"Model\"", "deepseek-v4.1-flash");
    app.frames(5);
    app.type_text("role:textbox \"API key\"", "oc_sk_test");
    app.frames(10);
    app.click("#droid-cm-save");
    assert!(
        app.wait_until(|_| told.borrow().iter().any(|(k, v)| k == "toast" && v.to_string().contains("keychain locked"))),
        "GO_KEY failure should show error toast: {:?}",
        told.borrow()
    );
    assert_eq!(open_state.lock().unwrap().as_ref().map(|e| e.revision.as_str()), Some("r2"), "OPEN revision must sync to answer revision");

    // Retrying save now sends expectedRevision r2 and succeeds once GO_KEY succeeds.
    *go_key_fails.lock().unwrap() = false;
    app.click("#droid-cm-save");
    assert!(app.wait_until(|a| a.tree().contains("Custom Models · 2")), "{}", app.tree());
    let recorded = upserts.lock().unwrap();
    assert_eq!(recorded.len(), 2);
    assert_eq!(recorded[0]["expectedRevision"], "r1");
    assert_eq!(recorded[1]["expectedRevision"], "r2");
    assert_eq!(app.error(), None);
}

#[test]
fn workstream_settings_bridge_propagates_list_models_errors_in_page() {
    use std::sync::{Arc, Mutex};
    use super::workstream_settings::{self as ws, Field, Op as WsOp};
    use super::workstream_settings_bridge::{list_with, pick_with};

    let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
    let leads = vec!["c-lead".to_string()];
    let chats = json!([{
        "id": "c-lead",
        "title": "Port billing",
        "config": { "harness": "droid", "model": "opus", "reasoning": "high", "modelOptions": { "missionMode": "v2" } }
    }]);

    // RPC error propagates from Op::List and Op::Pick (without calling Mutate).
    let mutated = Arc::new(Mutex::new(false));
    let rpc_err = {
        let mutated = mutated.clone();
        move |method: &'static str, _params: Json| {
            let mutated = mutated.clone();
            async move {
                if method == super::automations::MUTATE {
                    *mutated.lock().unwrap() = true;
                }
                Err("Factory daemon: model catalog offline".to_string())
            }
        }
    };
    assert_eq!(rt.block_on(list_with(&leads, &chats, &rpc_err)).unwrap_err(), "Factory daemon: model catalog offline");
    let pick_err = rt.block_on(pick_with("c-lead".into(), Field::AgentModel, Some("haiku".into()), Some(chats[0]["config"].clone()), |_| None, &rpc_err)).unwrap_err();
    assert_eq!(pick_err, "model catalog offline");
    assert!(!*mutated.lock().unwrap(), "Mutate must not be called when ListModels fails");

    // Invalid JSON decode error also propagates from Op::List and Op::Pick.
    let bad_json = |method: &'static str, _params: Json| async move {
        if method == ws::LIST_MODELS { Ok(json!({ "not": "a list" })) } else { Ok(Json::Null) }
    };
    assert!(rt.block_on(list_with(&leads, &chats, &bad_json)).is_err());
    let decode_pick_err = rt
        .block_on(pick_with("c-lead".into(), Field::AgentModel, Some("haiku".into()), Some(chats[0]["config"].clone()), |_| None, &bad_json))
        .unwrap_err();
    assert_eq!(decode_pick_err, ws::MODEL_SAVE_FAILED);

    // Headless TestApp helper wired to the real workstream_settings_bridge helpers.
    let mount = |fail_models: Arc<Mutex<bool>>, told: Told| {
        let entry = crate::ui_dir().join("droid_workstream_settings_fixture.luau");
        let item = builtin("droid");
        let leads = leads.clone();
        let chats = chats.clone();
        let app = TestApp::new(move |runtime| {
            let host = lend_design_system(ScriptHost::new(runtime, &entry), &entry);
            expose_surface(&host);
            expose_own(&host, "droid");
            locales::publish(&host, "droid", &builtin_dir().join("droid"));
            for name in ["result", "ack", "menus", "toast", "problem", "add_page", "droid_watch", "droid_watch_session", "droid_watch_reviews", "droid_watch_automations", "droid_watch_progress", "droid_watch_files", "open_tab", "close_tab", "store_set", "cost", "palette_source"] {
                let (heard, key) = (told.clone(), name.to_string());
                host.action(format!("plugin.droid.{name}"), move |v: Value| heard.borrow_mut().push((key.clone(), value_json(&v))));
            }
            let (heard, fail_models, leads, chats) = (told.clone(), fail_models.clone(), leads.clone(), chats.clone());
            host.async_action("plugin.droid.droid_call", move |v: Value| {
                let v = value_json(&v);
                heard.borrow_mut().push(("droid_call".into(), v.clone()));
                let fail_models = fail_models.clone();
                let leads = leads.clone();
                let chats = chats.clone();
                async move {
                    let rpc = move |method: &'static str, _params: Json| {
                        let should_fail = *fail_models.lock().unwrap();
                        async move {
                            match method {
                                m if m == ws::LIST_MODELS && should_fail => Err("Factory daemon: model catalog offline".to_string()),
                                m if m == ws::LIST_MODELS => Ok(json!([
                                    { "id": "opus", "label": "Opus", "reasoningLevels": ["low", "high"] },
                                    { "id": "haiku", "label": "Haiku", "reasoningLevels": ["low"] },
                                ])),
                                _ => Ok(Json::Null),
                            }
                        }
                    };
                    match super::call(&v, |p| p == "droid") {
                        Ok(super::Asked::WorkstreamSettings(WsOp::List)) => list_with(&leads, &chats, &rpc).await.map(|a| json_value(&a)),
                        Ok(super::Asked::WorkstreamSettings(WsOp::Pick { chat, field, value })) => {
                            pick_with(chat, field, value, Some(chats[0]["config"].clone()), |_| None, &rpc).await.map(|a| json_value(&a))
                        }
                        Ok(_) => Ok(json_value(&Json::Null)),
                        Err(e) => Err(e),
                    }
                }
            });
            host.set_plugins(item.plugin().into_iter().collect());
            host
        });
        app.ui.scene.borrow_mut().resize(1300., 900.);
        app.frames(10);
        app
    };

    // Initial list fails when ListModels fails: toast shown and failed EmptyState rendered (not empty pickers).
    let told = Told::default();
    let fail_models = Arc::new(Mutex::new(true));
    let mut app = mount(fail_models.clone(), told.clone());
    assert!(
        app.wait_until(|_| told.borrow().iter().any(|(k, v)| k == "toast" && v.to_string().contains("model catalog offline"))),
        "Op::List failure should toast: {:?}",
        told.borrow()
    );
    assert!(!app.tree().contains("Port billing"), "failed list should not render workstream rows: {}", app.tree());
    assert_eq!(app.error(), None);

    // Mount with ListModels succeeding, open detail view, then fail ListModels during Pick.
    let told = Told::default();
    *fail_models.lock().unwrap() = false;
    let mut app = mount(fail_models.clone(), told.clone());
    assert!(app.wait_until(|a| a.find("role:button \"Port billing\"").is_some()), "{}", app.tree());
    app.click("role:button \"Port billing\"");
    assert!(app.wait_until(|a| a.tree().contains("Agent model")), "{}", app.tree());

    told.borrow_mut().clear();
    *fail_models.lock().unwrap() = true;
    app.click("role:button \"Agent model\"");
    app.frames(5);
    app.click("role:menuitem \"Haiku\"");
    assert!(
        app.wait_until(|_| told.borrow().iter().any(|(k, v)| k == "toast" && v.to_string().contains("model catalog offline"))),
        "Op::Pick failure should toast: {:?}",
        told.borrow()
    );
    assert!(app.tree().contains("Inherit (Opus)"), "failed pick should revert field: {}", app.tree());
    assert_eq!(app.error(), None);
}
