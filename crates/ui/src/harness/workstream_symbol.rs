//! A workstream's symbol, as Factory's: its 24 choices and words (`dfo`, `ufo`
//! R:464004-464056; `missionSymbols`, I:16270), Flag when none was chosen
//! (`Gge`). The value on the lead's tag is Factory's Lucide name; the glyph is
//! its counterpart in Zeron's line style (deviation 78).
use crate::icons;

/// `Gge`, R:464030.
pub const DEFAULT: &str = "flag";
/// `missionSymbolPicker.label`.
pub const LABEL: &str = "Workstream symbol";

/// A choice: Factory's name for it, its word and its glyph.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Symbol {
    pub value: &'static str,
    pub label: &'static str,
    pub glyph: &'static str,
}

const fn symbol(value: &'static str, label: &'static str, glyph: &'static str) -> Symbol {
    Symbol { value, label, glyph }
}

/// Every choice, in Factory's order.
pub const SYMBOLS: [Symbol; 24] = [
    symbol("target", "Target", icons::SYMBOL_TARGET),
    symbol("flag", "Flag", icons::SYMBOL_FLAG),
    symbol("sparkles", "Sparkles", icons::SYMBOL_SPARKLES),
    symbol("bug", "Bug", icons::SYMBOL_BUG),
    symbol("code", "Code", icons::SYMBOL_CODE),
    symbol("terminal", "Terminal", icons::TERMINAL),
    symbol("git-branch", "Branch", icons::GIT_BRANCH),
    symbol("git-pull-request", "Pull request", icons::PULL_REQUEST),
    symbol("workflow", "Workflow", icons::SYMBOL_WORKFLOW),
    symbol("layers", "Layers", icons::SYMBOL_LAYERS),
    symbol("shield", "Shield", icons::SYMBOL_SHIELD),
    symbol("lock-keyhole", "Lock", icons::SYMBOL_LOCK),
    symbol("flask-conical", "Experiment", icons::SYMBOL_FLASK),
    symbol("activity", "Activity", icons::SYMBOL_ACTIVITY),
    symbol("wrench", "Wrench", icons::SYMBOL_WRENCH),
    symbol("server", "Server", icons::REMOTE_SERVER),
    symbol("cloud", "Cloud", icons::CLOUD),
    symbol("chart-column", "Chart", icons::SYMBOL_CHART),
    symbol("book-open", "Book", icons::SYMBOL_BOOK),
    symbol("file-text", "Document", icons::DOCUMENT),
    symbol("palette", "Palette", icons::SYMBOL_PALETTE),
    symbol("bot", "Bot", icons::BOT),
    symbol("factory", "Factory", icons::SYMBOL_FACTORY),
    symbol("monitor", "Monitor", icons::MONITOR),
];

/// The choice a tag names; Flag for none or a name this build doesn't know.
pub fn of(value: Option<&str>) -> Symbol {
    let find = |name: &str| SYMBOLS.iter().find(|s| s.value == name).copied();
    value.and_then(find).or_else(|| find(DEFAULT)).unwrap_or(SYMBOLS[1])
}

/// `missionSymbolPicker.triggerLabel`.
pub fn trigger_label(value: Option<&str>) -> String {
    format!("{LABEL}: {}", of(value).label)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tag_names_a_choice_and_flag_stands_in_for_the_rest() {
        assert_eq!(of(Some("bug")).label, "Bug");
        assert_eq!(of(Some("lock-keyhole")).label, "Lock");
        assert_eq!(of(None).value, "flag");
        assert_eq!(of(Some("not-a-symbol")).value, "flag");
        assert_eq!(trigger_label(Some("flask-conical")), "Workstream symbol: Experiment");
    }

    #[test]
    fn every_choice_is_distinct() {
        let mut values: Vec<_> = SYMBOLS.iter().map(|s| s.value).collect();
        values.sort_unstable();
        values.dedup();
        assert_eq!(values.len(), SYMBOLS.len());
    }
}
