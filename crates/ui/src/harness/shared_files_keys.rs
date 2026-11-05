//! The Files tab's keys, as the Factory desktop app decides them: the list's
//! `oe` (R:553946) and the grid's `ne` (R:553546). No drawing here.
use super::shared_files::{Row, RowItem};

/// The keys that matter.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Pressed<'a> {
    pub key: &'a str,
    pub alt: bool,
    pub ctrl: bool,
    pub meta: bool,
    pub shift: bool,
}

/// What a key does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyAction {
    /// Make this row active.
    Move(usize),
    /// Fold or unfold this folder.
    Toggle(String),
    /// Open this row.
    Open(usize),
    /// Up a folder.
    Parent,
    /// This row's menu (`ase`).
    Menu(usize),
    /// Not a key for us.
    None,
}

fn is_menu_key(pressed: Pressed) -> bool {
    pressed.key == "menu" || (pressed.key == "f10" && pressed.shift)
}

fn goes_up_a_folder(pressed: Pressed) -> bool {
    (pressed.alt || pressed.meta) && pressed.key == "up"
}

/// `poc`: the closest row above that is less deep.
fn parent_row(rows: &[Row], at: usize) -> Option<usize> {
    let depth = rows[at].depth;
    (0..at).rev().find(|ix| rows[*ix].depth < depth)
}

/// `oe`: the list. No active row yet: any move lands on the first.
pub fn list_key(rows: &[Row], active: Option<usize>, has_parent: bool, pressed: Pressed) -> KeyAction {
    if rows.is_empty() {
        return KeyAction::None;
    }
    let at = active.filter(|at| *at < rows.len());
    if is_menu_key(pressed) {
        return KeyAction::Menu(at.unwrap_or(0));
    }
    if goes_up_a_folder(pressed) {
        return if has_parent { KeyAction::Parent } else { KeyAction::None };
    }
    if pressed.alt || pressed.ctrl || pressed.meta {
        return KeyAction::None;
    }
    let Some(at) = at else {
        return match pressed.key {
            "down" | "up" | "home" | "end" | "left" | "right" => KeyAction::Move(0),
            "enter" => KeyAction::Open(0),
            "backspace" if has_parent => KeyAction::Parent,
            _ => KeyAction::None,
        };
    };
    let folder = match rows[at].item {
        RowItem::Folder { expanded, .. } => Some(expanded),
        RowItem::File { .. } => None,
    };
    match pressed.key {
        "down" => KeyAction::Move((at + 1).min(rows.len() - 1)),
        "up" => KeyAction::Move(at.saturating_sub(1)),
        "home" => KeyAction::Move(0),
        "end" => KeyAction::Move(rows.len() - 1),
        "right" => match folder {
            None => KeyAction::None,
            Some(true) => KeyAction::Move((at + 1).min(rows.len() - 1)),
            Some(false) => KeyAction::Toggle(rows[at].path.clone()),
        },
        "left" => match folder {
            Some(true) => KeyAction::Toggle(rows[at].path.clone()),
            _ => parent_row(rows, at).map_or(KeyAction::None, KeyAction::Move),
        },
        "enter" => KeyAction::Open(at),
        "backspace" if has_parent => KeyAction::Parent,
        _ => KeyAction::None,
    }
}

/// `ne`: the grid, `columns` wide.
pub fn grid_key(count: usize, columns: usize, active: Option<usize>, has_parent: bool, pressed: Pressed) -> KeyAction {
    if count == 0 {
        return KeyAction::None;
    }
    let columns = columns.max(1);
    let last = count - 1;
    let at = active.filter(|at| *at < count);
    if is_menu_key(pressed) {
        return KeyAction::Menu(at.unwrap_or(0));
    }
    if goes_up_a_folder(pressed) {
        return if has_parent { KeyAction::Parent } else { KeyAction::None };
    }
    if pressed.ctrl && pressed.key == "home" {
        return KeyAction::Move(0);
    }
    if pressed.ctrl && pressed.key == "end" {
        return KeyAction::Move(last);
    }
    if pressed.alt || pressed.ctrl || pressed.meta {
        return KeyAction::None;
    }
    let Some(at) = at else {
        return match pressed.key {
            "down" | "up" | "home" | "end" | "left" | "right" => KeyAction::Move(0),
            "enter" => KeyAction::Open(0),
            "backspace" if has_parent => KeyAction::Parent,
            _ => KeyAction::None,
        };
    };
    let row_start = at / columns * columns;
    match pressed.key {
        "right" => KeyAction::Move((at + 1).min(last)),
        "left" => KeyAction::Move(at.saturating_sub(1)),
        "down" if row_start + columns <= last => KeyAction::Move((at + columns).min(last)),
        "up" if at >= columns => KeyAction::Move(at - columns),
        "home" => KeyAction::Move(row_start),
        "end" => KeyAction::Move((row_start + columns - 1).min(last)),
        "enter" => KeyAction::Open(at),
        "backspace" if has_parent => KeyAction::Parent,
        _ => KeyAction::None,
    }
}

/// `Hoc`: the keys that leave a file.
pub fn leaves_file(pressed: Pressed) -> bool {
    pressed.key == "escape" || (pressed.alt && pressed.key == "left") || (pressed.meta && pressed.key == "[")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::shared_files::{FileKind, Row, RowItem};
    use zeron_harness::droid::SharedDocument;

    fn folder(path: &str, depth: usize, expanded: bool) -> Row {
        Row {
            depth,
            name: path.to_owned(),
            path: path.to_owned(),
            updated_ms: 0,
            item: RowItem::Folder { expanded, item_count: 1 },
        }
    }

    fn file(path: &str, depth: usize) -> Row {
        let document = SharedDocument {
            id: path.to_owned(),
            path: path.to_owned(),
            version: "1".into(),
            updated_at: None,
            retired_at: None,
            file: None,
        };
        Row {
            depth,
            name: path.to_owned(),
            path: path.to_owned(),
            updated_ms: 0,
            item: RowItem::File { document, kind: FileKind::Markdown },
        }
    }

    fn key(key: &str) -> Pressed<'_> {
        Pressed { key, ..Default::default() }
    }

    #[test]
    fn the_list_moves_folds_and_climbs() {
        let rows = [folder("a", 0, true), file("a/x.md", 1), folder("b", 0, false), file("y.md", 0)];
        assert_eq!(list_key(&rows, Some(0), false, key("down")), KeyAction::Move(1));
        assert_eq!(list_key(&rows, Some(3), false, key("down")), KeyAction::Move(3));
        assert_eq!(list_key(&rows, Some(0), false, key("up")), KeyAction::Move(0));
        assert_eq!(list_key(&rows, Some(2), false, key("home")), KeyAction::Move(0));
        assert_eq!(list_key(&rows, Some(0), false, key("end")), KeyAction::Move(3));
        // Right: an open folder steps in, a shut one opens, a file does nothing.
        assert_eq!(list_key(&rows, Some(0), false, key("right")), KeyAction::Move(1));
        assert_eq!(list_key(&rows, Some(2), false, key("right")), KeyAction::Toggle("b".into()));
        assert_eq!(list_key(&rows, Some(3), false, key("right")), KeyAction::None);
        // Left: an open folder shuts, anything else goes to its parent row.
        assert_eq!(list_key(&rows, Some(0), false, key("left")), KeyAction::Toggle("a".into()));
        assert_eq!(list_key(&rows, Some(1), false, key("left")), KeyAction::Move(0));
        assert_eq!(list_key(&rows, Some(3), false, key("left")), KeyAction::None);
        assert_eq!(list_key(&rows, Some(1), false, key("enter")), KeyAction::Open(1));
    }

    #[test]
    fn going_up_needs_a_parent() {
        let rows = [file("x.md", 0)];
        assert_eq!(list_key(&rows, Some(0), false, key("backspace")), KeyAction::None);
        assert_eq!(list_key(&rows, Some(0), true, key("backspace")), KeyAction::Parent);
        let alt_up = Pressed { key: "up", alt: true, ..Default::default() };
        assert_eq!(list_key(&rows, Some(0), true, alt_up), KeyAction::Parent);
        assert_eq!(list_key(&rows, Some(0), false, alt_up), KeyAction::None);
        let ctrl_down = Pressed { key: "down", ctrl: true, ..Default::default() };
        assert_eq!(list_key(&rows, Some(0), true, ctrl_down), KeyAction::None);
    }

    #[test]
    fn the_menu_key_opens_the_rows_menu() {
        let rows = [file("x.md", 0), file("y.md", 0)];
        let shift_f10 = Pressed { key: "f10", shift: true, ..Default::default() };
        assert_eq!(list_key(&rows, Some(1), false, shift_f10), KeyAction::Menu(1));
        assert_eq!(grid_key(2, 2, None, false, key("menu")), KeyAction::Menu(0));
        assert_eq!(list_key(&rows, Some(1), false, key("f10")), KeyAction::None);
    }

    #[test]
    fn with_nothing_active_a_move_lands_on_the_first() {
        let rows = [file("x.md", 0), file("y.md", 0)];
        assert_eq!(list_key(&rows, None, false, key("down")), KeyAction::Move(0));
        assert_eq!(grid_key(2, 2, None, false, key("right")), KeyAction::Move(0));
        assert_eq!(list_key(&[], None, false, key("down")), KeyAction::None);
    }

    #[test]
    fn the_grid_moves_by_cell_row_and_column() {
        // Seven tiles, three wide.
        assert_eq!(grid_key(7, 3, Some(1), false, key("right")), KeyAction::Move(2));
        assert_eq!(grid_key(7, 3, Some(6), false, key("right")), KeyAction::Move(6));
        assert_eq!(grid_key(7, 3, Some(0), false, key("left")), KeyAction::Move(0));
        assert_eq!(grid_key(7, 3, Some(1), false, key("down")), KeyAction::Move(4));
        // A row below that is short lands on its last tile; none below stays put.
        assert_eq!(grid_key(7, 3, Some(5), false, key("down")), KeyAction::Move(6));
        assert_eq!(grid_key(7, 3, Some(6), false, key("down")), KeyAction::None);
        assert_eq!(grid_key(7, 3, Some(4), false, key("up")), KeyAction::Move(1));
        assert_eq!(grid_key(7, 3, Some(2), false, key("up")), KeyAction::None);
        assert_eq!(grid_key(7, 3, Some(4), false, key("home")), KeyAction::Move(3));
        assert_eq!(grid_key(7, 3, Some(4), false, key("end")), KeyAction::Move(5));
        assert_eq!(grid_key(7, 3, Some(6), false, key("end")), KeyAction::Move(6));
        let ctrl_end = Pressed { key: "end", ctrl: true, ..Default::default() };
        assert_eq!(grid_key(7, 3, Some(0), false, ctrl_end), KeyAction::Move(6));
    }

    #[test]
    fn these_keys_leave_a_file() {
        assert!(leaves_file(key("escape")));
        assert!(leaves_file(Pressed { key: "left", alt: true, ..Default::default() }));
        assert!(leaves_file(Pressed { key: "[", meta: true, ..Default::default() }));
        assert!(!leaves_file(key("left")));
    }
}
