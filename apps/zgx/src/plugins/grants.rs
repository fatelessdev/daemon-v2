use zgx_script::Capability;

pub const UI_ADD: &str = "zeron.ui.add";

pub const UI_ADD_FILES: &str = "zeron.ui.add.files";

pub const FILES_SLOTS: &[&str] = &["git.branch", "git.commit", "git.commit.face", "git.commit.head"];

pub const SHARED_READ: &[(&str, Option<&str>)] = &[
    ("zeron.route", None),
    ("zeron.appearance", None),
    ("zeron.locale", None),
    ("zeron.page_session", None),
    // Daemon (H3, findings 5.22): the panel on show, `{ key, open, tab }`
    // (ui/screens/panel/panel_shown): no more than the route says.
    ("zeron.panel_shown", None),
    // Daemon (B16e): a file link into a Droid workstream's shared folder,
    // claimed by the chat (ui/screens/chat/droid_links), for the Droid
    // plugin to open: `{ n, at, lead, workstream, path }`.
    ("chat.droid_link", Some(SELECTION)),
    // Daemon (hook M1, B26h): the model picker's gear asking the Droid
    // plugin for "Set defaults for {mode} Mode": `{ seq, session, mode }`
    // (ui/screens/chat/chat_modes).
    ("chat.mode_defaults_asked", Some(SELECTION)),
    // Daemon (hook A1, B27f): a Droid chat's archive handed to the Droid
    // plugin, which asks the delete dialog first when it is its managed
    // worktree's last live session: `{ n, chat }`
    // (ui/screens/shell/droid_archive).
    ("chat.droid_archive", Some(SELECTION)),
    // Daemon (hook W1, B28b): the sidebar's Workstreams section's "+" (and
    // its empty state's New Workstream) asking the Droid plugin for its
    // dialog: `{ n }` (ui/screens/shell/droid_workstreams).
    ("sidebar.droid_new_workstream", Some(SELECTION)),
    ("zeron.profile_id", Some("zeron.profile")),
    ("zeron.session", Some("zeron.sessions")),
    ("zeron.project", Some("zeron.sessions")),
    ("zeron.device", Some("zeron.devices")),
    ("zeron.devices", Some("zeron.devices")),
    ("zeron.draft", Some("zeron.draft")),
    ("zgx.window.shown", None),
    ("zgx.window.active", None),
    ("system.reduced_transparency", None),
    ("system.popups_blur", None),
    ("window.corner_radius", None),
    ("window.blur", None),
    ("platform", None),
];

pub const SHARED_WRITE: &[(&str, &str)] = &[
    ("sidebar.filter", "zeron.sidebar.filter"),
    // Daemon: a mode asked of a new chat (screens/chat/chat_modes: Droid's
    // Mission, HM1), "compose"'s.
    ("chat.mode_asked", "zeron.compose"),
    // Daemon: the words a person's message shows as (ds/transcript: Droid's
    // `/readiness-report`), "ui.add"'s.
    ("chat.prompt_lines", UI_ADD),
    // Daemon (hook W1, B28b): the sidebar's Workstreams section as the Droid
    // plugin fills it (`{ title, add, empty, rows = { { chat, symbol?, team } } }`,
    // ui/screens/shell/droid_workstreams), the "droid" permission's.
    ("sidebar.droid_workstreams", SELECTION),
];

const SIDEBAR: &[&str] = &["#sidebar", "#shell-sidebar", ".session-row", "hook:sidebar.sessions"];

/// Daemon (H3): the capability lending the selection, the "droid"
/// permission's (and, W1, the sidebar's Workstreams section to fill).
pub const SELECTION: &str = "daemon.selection";

pub const ACTIONS: &[(&str, &str)] = &[
    ("zeron.open", "zeron.navigate"),
    ("zeron.compose.insert", "zeron.compose"),
    // Daemon (142): the composer given the keys (`Plu` R:900984-900987).
    ("zeron.compose.focus", "zeron.compose"),
    // Daemon (H3): the selection with its ends, and ending it
    // (src/selection_ends.rs), for the Plan tab's comments.
    ("daemon.selection", SELECTION),
    ("clear_selection", SELECTION),
];

pub const NEVER_REPLACED: &[&str] = &["@app/screens/plugins", "@app/screens/shell/settings"];

pub const OWN_ACTIONS: &[&str] = &["result", "ack", "send", "menus", "toast", "problem", "open_tab", "close_tab", "add_page", "github_watch", "github_call", "droid_call", "droid_watch", "droid_watch_automations", "droid_watch_session", "droid_watch_progress", "droid_watch_reviews", "droid_watch_files", "droid_watch_tasks", "droid_watch_roster", "droid_watch_mission", "droid_watch_missions", "droid_turn_word", "droid_rule", "store_set", "setting_status", "open_url", "notify", "cost", "run", "db", "service_call", "agents", "menu_run", "compose_comment", "file", "block", "palette_source", "draft", "draft_of"];
pub const OWN_SHARED: &[&str] = &["calls", "inbox", "records", "github", "droid", "store", "settings", "locales", "menu_items", "composed", "drafts"];

pub fn own(id: &str) -> Capability {
    Capability::Named(format!("plugin:{id}"))
}

pub fn tab_selector(id: &str) -> String {
    format!(".plugin-tab.plugin-{id}")
}

pub fn page_selector(id: &str) -> String {
    format!(".plugin-page.plugin-{id}")
}

pub fn replaceable(module: &str) -> bool {
    module.starts_with("@app/screens/")
        && !NEVER_REPLACED
            .iter()
            .any(|never| module == *never || module.starts_with(&format!("{never}/")))
}

pub fn change_target(target: &str) -> bool {
    let trimmed = target.trim();
    if trimmed.is_empty()
        || target.len() > 200
        || target.chars().any(char::is_control)
        || unquoted(target).any(|c| matches!(c, '@' | '*' | '[' | ']' | '~'))
        || zgx_script::driver::parse(target).is_err()
    {
        return false;
    }
    !classes(target).any(|class| class.starts_with("plugin-"))
        && last_id(target).is_none_or(|id| !UNTIL_ZGX_KEEPS_PRIVATE.contains(&id))
}

pub const UNTIL_ZGX_KEEPS_PRIVATE: &[&str] = &[
    "shell",
    "shell-chats",
    "shell-page",
    "shell-settings",
    "settings",
    "settings-nav",
    "settings-page",
    "chat-home",
    "chat-session",
    "chat-composer-dock",
    "chat-composer",
];

fn last_id(target: &str) -> Option<&str> {
    let last = target.rsplit(">>").next()?.trim();
    if let Some(rest) = last.strip_prefix('#') {
        return rest.split(|c: char| c.is_whitespace() || c == '[').next();
    }
    let word = last.split(|c: char| c.is_whitespace() || c == '[').next()?;
    let bare = !word.is_empty() && !word.starts_with(['.', '"']) && !word.starts_with("hook:") && !word.starts_with("role:");
    bare.then_some(word)
}

fn unquoted(target: &str) -> impl Iterator<Item = char> + '_ {
    let mut quoted = false;
    target.chars().filter(move |c| {
        if *c == '"' {
            quoted = !quoted;
            return false;
        }
        !quoted
    })
}

fn classes(target: &str) -> impl Iterator<Item = &str> {
    let mut quoted = false;
    let mut starts = Vec::new();
    for (at, c) in target.char_indices() {
        match c {
            '"' => quoted = !quoted,
            '.' if !quoted => starts.push(at + 1),
            _ => {}
        }
    }
    starts.into_iter().map(move |start| {
        let rest = &target[start..];
        let end = rest
            .find(|c: char| c.is_whitespace() || c == '[' || c == '.')
            .unwrap_or(rest.len());
        &rest[..end]
    })
}

pub fn capabilities(id: &str, permissions: &[String], change: &[String], replace: &[String]) -> Vec<Capability> {
    let mut out = vec![own(id)];
    let named = |name: &str| Capability::Named(name.into());
    for permission in permissions {
        match permission.as_str() {
            "ui.add" => {
                out.push(named(UI_ADD));
                if permissions.iter().any(|p| p == "files.read") {
                    out.push(named(UI_ADD_FILES));
                }
            }
            "ui.change" => {
                out.extend(
                    change
                        .iter()
                        .filter(|t| change_target(t))
                        .map(|t| Capability::OverrideElement(t.clone())),
                );
                if change.iter().any(|t| SIDEBAR.contains(&t.as_str())) {
                    out.push(named("zeron.sidebar.filter"));
                }
            }
            "ui.replace" => out.extend(
                replace
                    .iter()
                    .filter(|m| replaceable(m))
                    .map(|m| Capability::OverrideModule(m.clone())),
            ),
            "profile.read" => out.push(named("zeron.profile")),
            "sessions.read" => out.push(named("zeron.sessions")),
            "messages.read" | "account.email" | "files.read" => {}
            "github" | "github.write" => {}
            // Daemon's Droid, lent by proxy: the host checks it on each ask
            // (plugins/droid.rs).
            "droid" => out.push(named(SELECTION)),
            "links.open" => {}
            "commands" => {}
            "notifications" => {}
            "usage.read" | "accounts.read" | "accounts.switch" | "accounts.pin" | "models.read" | "models.set" | "messages.send" => {}
            "panel.tabs" => out.push(Capability::OverrideElement(tab_selector(id))),
            "pages.add" => out.push(Capability::OverrideElement(page_selector(id))),
            "navigate" => out.push(named("zeron.navigate")),
            "compose" => out.push(named("zeron.compose")),
            "draft" => out.push(named("zeron.draft")),
            "devices" => out.push(named("zeron.devices")),
            "network" => out.push(Capability::Fetch),
            "clipboard" => out.push(Capability::Clipboard),
            "files" => out.push(Capability::Files),
            "web" => out.push(Capability::Web),
            "windows" => out.push(Capability::Windows),
            "scene3d" => out.push(Capability::Scene3d),
            "tools" | "native" => {}
            _ => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn a_plugin_with_nothing_allowed_reaches_only_its_own() {
        assert_eq!(capabilities("focus", &[], &[], &[]), vec![own("focus")]);
    }

    #[test]
    fn permissions_map_onto_zgx_grants() {
        let got = capabilities(
            "focus",
            &s(&["ui.add", "ui.change", "sessions.read", "messages.read", "network", "tools"]),
            &s(&[".session-row", "*"]),
            &[],
        );
        assert_eq!(
            got,
            vec![
                own("focus"),
                Capability::Named("zeron.ui.add".into()),
                Capability::OverrideElement(".session-row".into()),
                Capability::Named("zeron.sidebar.filter".into()),
                Capability::Named("zeron.sessions".into()),
                Capability::Fetch,
            ]
        );
    }

    #[test]
    fn a_plugin_draws_3d_only_with_its_permission() {
        assert!(capabilities("x", &s(&["scene3d"]), &[], &[]).contains(&Capability::Scene3d));
        assert!(!capabilities("x", &s(&["windows"]), &[], &[]).contains(&Capability::Scene3d));
    }

    #[test]
    fn replacing_never_reaches_plugins_or_settings_and_never_everything() {
        let got = capabilities(
            "x",
            &s(&["ui.replace"]),
            &[],
            &s(&[
                "@app/screens/shell/sidebar",
                "@app/screens/plugins",
                "@app/screens/plugins/page",
                "@app/screens/shell/settings",
                "*",
                "@ds/button",
            ]),
        );
        assert_eq!(got, vec![own("x"), Capability::OverrideModule("@app/screens/shell/sidebar".into())]);
    }

    #[test]
    fn tabs_and_pages_fill_only_the_plugin_s_own_placeholders() {
        let got = capabilities("prs", &s(&["panel.tabs", "pages.add"]), &[], &[]);
        assert_eq!(
            got,
            vec![
                own("prs"),
                Capability::OverrideElement(".plugin-tab.plugin-prs".into()),
                Capability::OverrideElement(".plugin-page.plugin-prs".into()),
            ]
        );
    }

    #[test]
    fn change_grants_elements_never_modules_or_placeholders() {
        let got = capabilities(
            "x",
            &s(&["ui.change"]),
            &s(&[
                "@app/screens/plugins/state",
                " @app/screens/chat",
                "@app/ds/button",
                "*",
                "",
                "@3",
                ".row[2]",
                ".plugin-tab.plugin-github",
                ".plugin-page",
                "#panel >> .plugin-unverified",
                "#chat-composer",
                "#shell >> #settings-page",
                "shell",
                "#chat-session[0]",
                "#composer-toolbar",
                "hook:sidebar.sessions",
                "\"Send @ once\"",
            ]),
            &[],
        );
        assert_eq!(
            got,
            vec![
                own("x"),
                Capability::OverrideElement("#composer-toolbar".into()),
                Capability::OverrideElement("hook:sidebar.sessions".into()),
                Capability::OverrideElement("\"Send @ once\"".into()),
                Capability::Named("zeron.sidebar.filter".into()),
            ]
        );
    }

    #[test]
    fn change_and_replace_grant_apart() {
        let got = capabilities(
            "x",
            &s(&["ui.change", "ui.replace", "panel.tabs", "pages.add"]),
            &s(&["#composer-toolbar", "@app/screens/chat"]),
            &s(&["@app/screens/chat", "#composer-toolbar"]),
        );
        assert!(got.contains(&Capability::OverrideElement("#composer-toolbar".into())));
        assert!(got.contains(&Capability::OverrideModule("@app/screens/chat".into())));
        assert!(!got.contains(&Capability::OverrideElement("@app/screens/chat".into())));
        assert!(!got.contains(&Capability::OverrideModule("#composer-toolbar".into())));
        assert!(!got.iter().any(|c| matches!(c, Capability::Override(_))));
    }

    #[test]
    fn only_draft_reads_the_draft() {
        let draft = Capability::Named("zeron.draft".into());
        assert_eq!(capabilities("stash", &s(&["draft"]), &[], &[]), vec![own("stash"), draft.clone()]);
        assert!(!capabilities("x", &s(&["compose"]), &[], &[]).contains(&draft));
        assert!(SHARED_READ.contains(&("zeron.draft", Some("zeron.draft"))));
    }

    #[test]
    fn droid_shared_keys_require_droid_permission() {
        const KEYS: [&str; 4] = [
            "chat.droid_link",
            "chat.mode_defaults_asked",
            "chat.droid_archive",
            "sidebar.droid_new_workstream",
        ];
        for key in KEYS {
            assert!(SHARED_READ.contains(&(key, Some(SELECTION))), "{key} must require SELECTION");
        }

        let dir = tempfile::tempdir().unwrap();
        let app_luau = dir.path().join("app.luau");
        std::fs::write(&app_luau, "return ui.column { id = \"root\" }\n").unwrap();

        let run = |id: &str, permissions: &[&str], key: &str| -> Option<String> {
            let pdir = dir.path().join(format!("{id}-{key}"));
            std::fs::create_dir_all(&pdir).unwrap();
            std::fs::write(
                pdir.join("init.luau"),
                format!("local v = ui.shared(\"{key}\", nil :: any)\nui.effect(function() local _ = v:get() end)\n"),
            )
            .unwrap();
            let item = super::super::Item {
                json: serde_json::json!({
                    "id": id,
                    "name": id,
                    "status": "on",
                    "entry": "init.luau",
                    "snapshot": pdir,
                    "permissions": permissions,
                    "ui": {},
                }),
            };
            let entry = app_luau.clone();
            let app = zgx_script::testing::TestApp::new(move |runtime| {
                let host = zgx_script::ScriptHost::new(runtime, &entry);
                super::super::expose_surface(&host);
                super::super::expose_own(&host, item.id());
                host.set_plugins(item.plugin().into_iter().collect());
                host
            });
            app.frames(2);
            app.error()
        };

        for key in KEYS {
            let denied = run("unpriv", &[], key);
            assert!(denied.as_deref().unwrap_or_default().contains(key), "zero-permission plugin must not read {key}: {denied:?}");
            let allowed = run("droid_ok", &["droid"], key);
            assert_eq!(allowed, None, "plugin with droid permission should read {key}: {allowed:?}");
        }
    }

    #[test]
    fn listed_targets_without_the_permission_give_nothing() {
        let got = capabilities("x", &[], &s(&["#titlebar-actions"]), &s(&["@app/screens/chat"]));
        assert_eq!(got, vec![own("x")]);
    }

    #[test]
    fn only_the_consent_window_decides_or_signs() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut found = Vec::new();
        let mut stack = vec![root.join("src"), root.join("ui")];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    if path.file_name().is_some_and(|n| n != ".zgx") {
                        stack.push(path);
                    }
                    continue;
                }
                let name = path.file_name().unwrap().to_string_lossy().to_string();
                let allowed = matches!(
                    name.as_str(),
                    "consent.rs"
                        | "consent.luau"
                        | "consent_fixture.luau"
                        | "plugins_consent.test.luau"
                        | "grants.rs"
                        | "template_consent.rs"
                        | "template_consent.luau"
                        | "template_consent_fixture.luau"
                        | "templates_consent.test.luau"
                );
                if allowed || !(name.ends_with(".rs") || name.ends_with(".luau")) {
                    continue;
                }
                let text = std::fs::read_to_string(&path).unwrap();
                for word in ["DecidePlugin", "SignPlugin", "ReviewPlugin", "ReviewTemplate", "plugins.decide", "plugins.sign", "DecideTemplate", "templates.decide"] {
                    if text.contains(word) {
                        found.push(format!("{word} in {}", path.display()));
                    }
                }
            }
        }
        assert!(found.is_empty(), "only the consent window may decide or sign: {found:?}");
    }
}
