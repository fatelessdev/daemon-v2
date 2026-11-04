//! A Droid session's Subagents panel, decided as the Factory desktop app's
//! (`renderer-index.js` R:900520-900800, words `sessionSubagentsPanel`,
//! I:988714): each subagent's group (`vlu`), the groups in order with Done
//! newest first (`Ilu`), its name (`xlu`), its activity line (`wlu`) and its
//! time.
use zeron_proto::droid_session::Subagent;

pub const TITLE: &str = "Subagents";
pub const EMPTY_TITLE: &str = "No subagents yet";
pub const EMPTY_DESCRIPTION: &str = "Subagents this session starts show up here.";

/// The panel's groups, in its order (`Slu`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Group {
    WaitingOnYou,
    Working,
    Done,
}

impl Group {
    pub const ORDER: [Group; 3] = [Group::WaitingOnYou, Group::Working, Group::Done];

    /// `sessionSubagentsPanel.group.*`.
    pub fn label(self) -> &'static str {
        match self {
            Group::WaitingOnYou => "Waiting on you",
            Group::Working => "Working",
            Group::Done => "Done",
        }
    }
}

/// `vlu`: a finished invocation is done; one whose session waits on a tool
/// confirmation waits on you; a live invocation, or a session that isn't
/// idle, works.
pub fn group(subagent: &Subagent) -> Group {
    let finished = matches!(subagent.status.as_str(), "completed" | "failed" | "cancelled");
    let working_state = subagent.working_state.as_deref();
    if finished {
        Group::Done
    } else if working_state == Some("waiting_for_tool_confirmation") {
        Group::WaitingOnYou
    } else if !subagent.status.is_empty() || working_state.is_some_and(|w| w != "idle") {
        Group::Working
    } else {
        Group::Done
    }
}

/// `Ilu`: the groups that have subagents, in order; Done by its latest
/// change, newest first, then the later spawn first. Each subagent keeps its
/// spawn index (its place in the session's list).
pub fn groups(subagents: &[Subagent]) -> Vec<(Group, Vec<(usize, &Subagent)>)> {
    Group::ORDER
        .into_iter()
        .filter_map(|group_of| {
            let mut members: Vec<(usize, &Subagent)> =
                subagents.iter().enumerate().filter(|(_, s)| group(s) == group_of).collect();
            if group_of == Group::Done {
                members.sort_by(|(ia, a), (ib, b)| b.changed_at_ms.cmp(&a.changed_at_ms).then(ib.cmp(ia)));
            }
            (!members.is_empty()).then_some((group_of, members))
        })
        .collect()
}

/// `xlu`: its description, else `Subagent {id}` (`fallbackName`).
pub fn name(subagent: &Subagent) -> String {
    let description = subagent.description.trim();
    if description.is_empty() {
        format!("Subagent {}", subagent.session_id.chars().take(8).collect::<String>())
    } else {
        description.to_owned()
    }
}

/// A subagent's session as its header names it: "Explorer: <its task>"
/// (shot `27`), else its name alone.
pub fn session_title(subagent: &Subagent) -> String {
    let kind = subagent.subagent_type.trim();
    if kind.is_empty() {
        name(subagent)
    } else {
        format!("{}: {}", type_label(kind), name(subagent))
    }
}

/// `zit`: the subagent type with its first letter capitalized.
fn type_label(kind: &str) -> String {
    let mut chars = kind.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

/// `wlu` within `typeActivity` ("{type} · {activity}"): what it's doing.
pub fn activity(subagent: &Subagent) -> Option<String> {
    let activity = match group(subagent) {
        Group::WaitingOnYou => Some("Waiting on you"),
        Group::Working => Some("Working"),
        Group::Done => match subagent.status.as_str() {
            "failed" => Some("Failed"),
            "cancelled" => Some("Cancelled"),
            _ => None,
        },
    };
    let kind = type_label(&subagent.subagent_type);
    match (kind.is_empty(), activity) {
        (false, Some(activity)) => Some(format!("{kind} · {activity}")),
        (true, Some(activity)) => Some(activity.to_owned()),
        (false, None) => Some(kind),
        (true, None) => None,
    }
}

/// Its time: how long it has worked so far while it works, else how long it
/// took (`h` in `_lu`).
pub fn time(subagent: &Subagent, now_ms: i64) -> Option<String> {
    let ms = if group(subagent) == Group::Done {
        subagent.duration_ms? as i64
    } else {
        (now_ms - subagent.started_at_ms?).max(0)
    };
    let seconds = ms / 1000;
    Some(if seconds < 60 {
        format!("{seconds}s")
    } else if seconds < 3600 {
        format!("{}m {}s", seconds / 60, seconds % 60)
    } else {
        format!("{}h {}m", seconds / 3600, (seconds % 3600) / 60)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn subagent(id: &str, status: &str, working: Option<&str>, changed: i64) -> Subagent {
        Subagent {
            session_id: id.into(),
            status: status.into(),
            working_state: working.map(str::to_owned),
            subagent_type: "worker".into(),
            changed_at_ms: changed,
            ..Default::default()
        }
    }

    #[test]
    fn subagents_group_as_the_panel_groups_them() {
        let list = [
            subagent("a", "completed", None, 1),
            subagent("b", "running", Some("waiting_for_tool_confirmation"), 2),
            subagent("c", "running", Some("streaming_assistant_message"), 3),
            subagent("d", "failed", None, 5),
            subagent("e", "", Some("idle"), 4),
        ];
        let shape: Vec<(Group, Vec<&str>)> = groups(&list)
            .into_iter()
            .map(|(g, members)| (g, members.into_iter().map(|(_, s)| s.session_id.as_str()).collect()))
            .collect();
        assert_eq!(
            shape,
            [
                (Group::WaitingOnYou, vec!["b"]),
                (Group::Working, vec!["c"]),
                (Group::Done, vec!["d", "e", "a"]),
            ]
        );
    }

    #[test]
    fn a_row_says_what_it_is_and_does() {
        let mut working = subagent("12345678abcd", "running", Some("executing_tool"), 0);
        assert_eq!(name(&working), "Subagent 12345678");
        assert_eq!(activity(&working).as_deref(), Some("Worker · Working"));
        working.started_at_ms = Some(1_000);
        assert_eq!(time(&working, 66_000).as_deref(), Some("1m 5s"));
        let mut failed = subagent("x", "failed", None, 0);
        failed.description = "Fix the build".into();
        failed.duration_ms = Some(4_200);
        assert_eq!(name(&failed), "Fix the build");
        assert_eq!(activity(&failed).as_deref(), Some("Worker · Failed"));
        assert_eq!(time(&failed, 0).as_deref(), Some("4s"));
        assert_eq!(activity(&subagent("y", "completed", None, 0)).as_deref(), Some("Worker"));
    }
}
