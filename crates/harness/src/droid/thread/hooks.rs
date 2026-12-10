//! Hook runs as transcript rows, worded as the TUI words them.
use super::*;

/// A saved hook run (`isPersistedHookMessage`: it names its event, commands
/// and status).
pub(super) fn hook_of(id: &str, message: &Value) -> Option<HookExecution> {
    let event = message["hookEventName"].as_str()?;
    message["hookCommands"].as_array()?;
    let status = message["hookStatus"].as_str()?;
    Some(HookExecution {
        hook_id: optional(message, "hookId").unwrap_or_else(|| id.to_owned()),
        event_name: event.to_owned(),
        matcher: optional(message, "hookMatcher"),
        commands: hook_commands(&message["hookCommands"]),
        tool_call_id: optional(message, "hookToolCallId"),
        parent_id: optional(message, "hookParentId"),
        status: status.to_owned(),
        prevented_action: message["hookPreventedAction"] == true,
        results: message["hookResults"].as_array().cloned().unwrap_or_default(),
    })
}

/// A hook's configured commands.
pub(in crate::droid) fn hook_commands(commands: &Value) -> Vec<String> {
    commands
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| c["command"].as_str().or(c.as_str()).map(str::to_owned))
        .collect()
}

pub(super) fn place_hook(pieces: &mut Vec<Piece>, hook: &HookExecution) {
    let part = hook_part(hook);
    // A run that's also saved shows once.
    if pieces.iter().any(|p| p.parts.iter().any(|x| x.id() == part.id())) {
        return;
    }
    if let Some(tool) = &hook.tool_call_id
        && let Some((piece, at)) = pieces
            .iter_mut()
            .find_map(|p| p.parts.iter().position(|x| x.id() == tool).map(|at| (p, at)))
    {
        // After the call and the hooks already placed after it.
        let mut at = at + 1;
        while piece.parts.get(at).is_some_and(|p| p.id().starts_with(HOOK_PREFIX)) {
            at += 1;
        }
        piece.parts.insert(at, part);
        return;
    }
    match pieces.last_mut() {
        Some(last) if !last.user => last.parts.push(part),
        last => {
            let at = last.map(|p| p.updated_at).unwrap_or_else(now_ms);
            pieces.push(Piece {
                id: format!("droid-hook-{}", hook.hook_id),
                user: false,
                created_at: at,
                updated_at: at,
                parts: vec![part],
            });
        }
    }
}

/// A hook run as a "Hooks" row, as Droid's TUI draws it
/// (`components/HookDisplay.tsx`; the desktop app keeps runs but draws none):
/// its header (`getHookContextLabel`, `common:hooks.hookCount`,
/// `common:parallelHooks.*Count`) and what its commands printed (only the
/// failures when any failed, `getCompactOutput`).
pub(super) fn hook_part(hook: &HookExecution) -> MessagePart {
    let commands = hook.commands.len().max(1);
    let exit = |r: &Value| r["exitCode"].as_i64().unwrap_or(0);
    let (executing, completed, failed) = if hook.status == "executing" {
        (commands, 0, 0)
    } else if !hook.results.is_empty() {
        let failed = hook.results.iter().filter(|r| exit(r) != 0).count();
        (0, hook.results.len() - failed, failed)
    } else if hook.status == "error" {
        (0, 0, commands)
    } else {
        (0, commands, 0)
    };
    let mut label = hook.event_name.clone();
    if let Some(matcher) = hook.matcher.as_deref().filter(|m| !m.is_empty() && *m != "*") {
        label.push_str(&format!(" → {matcher}"));
    }
    let noun = if commands == 1 { "hook" } else { "hooks" };
    label.push_str(&format!(" · {commands} {noun}"));
    let counts: Vec<String> = [(executing, "executing"), (completed, "completed"), (failed, "failed")]
        .into_iter()
        .filter(|(n, _)| *n > 0)
        .map(|(n, word)| format!("{n} {word}"))
        .collect();
    if !counts.is_empty() {
        label.push_str(&format!(" · {}", counts.join(", ")));
    }
    let shown: Vec<&Value> = if failed > 0 {
        hook.results.iter().filter(|r| exit(r) != 0).collect()
    } else {
        hook.results.iter().collect()
    };
    let lines: Vec<String> = shown
        .iter()
        .filter_map(|r| {
            let out = r["stdout"].as_str().unwrap_or("");
            let err = r["stderr"].as_str().unwrap_or("");
            let (preferred, fallback) = if exit(r) == 0 { (out, err) } else { (err, out) };
            let text = if preferred.trim().is_empty() { fallback.trim() } else { preferred.trim() };
            (!text.is_empty()).then(|| text.to_owned())
        })
        .collect();
    let output = (!lines.is_empty()).then(|| lines.join("\n"));
    MessagePart::Tool {
        id: format!("{HOOK_PREFIX}{}", hook.hook_id),
        call: ToolCall::Unknown {
            name: "Hooks".into(),
            input: Some(Value::String(label)),
        },
        is_error: failed > 0 || hook.prevented_action,
        resolved: executing == 0,
        output_bytes: None,
        output_lines: None,
        output,
        diff: None,
        preview_paths: Vec::new(),
        output_ref: None,
        diff_ref: None,
        diff_stats: None,
        subagent_ref: None,
        subagent_status: None,
        subagent_tail: None,
        exit_code: None,
        output_truncated: false,
        review: None,
        chats: Vec::new(),
        privacy_suppressed: false,
        execution_key: None,
    }
}
