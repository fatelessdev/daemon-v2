//! Daemon: what plugins find as the command palette is typed in
//! (`zeron.palette_search`): the Droid plugin's search over Droid's sessions
//! (B15c), as the Factory desktop app's palette lists them beside its own.
//!
//! A plugin offers a search (`plugin.<id>.palette_source`); the palette asks
//! `plugins.palette_search(query)`, each offering plugin gets the query on
//! its calls queue (kind `palette_search`) and answers rows as plain data,
//! and the palette gets them all, each tagged with its plugin. A row chosen
//! goes back to its plugin (`plugins.palette_open { plugin, row }`, kind
//! `palette_open`), which does what the row does. The palette draws them
//! (ui/screens/shell/palette_finds.luau).
//!
//! A row: `{ id, label, section?, hint?, chat?, time?, mark?, snippets? }`:
//! `chat` a window chat it stands for (drawn as the palette draws that
//! chat), else `time` when it last moved and `mark` its agent's; `snippets`
//! lines under it, each `{ text, at? }` (`at` the bytes matched).

use std::cell::{Cell, RefCell};
use std::collections::{BTreeSet, HashMap};
use std::rc::Weak;

use serde_json::{Value as Json, json};
use tokio::sync::oneshot;
use zgx_script::Value;

use super::{Bridge, json_value, value_json};

/// The rows one plugin may give a search, the snippets one row may show,
/// and the longest text kept.
const ROWS: usize = 50;
const SNIPPETS: usize = 3;
const TEXT: usize = 400;

/// The plugins offering a search, and the searches waiting for them.
#[derive(Default)]
pub struct PaletteSources {
    offered: RefCell<BTreeSet<String>>,
    /// By call id: its plugin, and where its answer goes.
    waiting: RefCell<HashMap<String, (String, oneshot::Sender<Json>)>>,
    seq: Cell<u64>,
}

impl PaletteSources {
    /// Plugin `plugin` offers a search, or no longer does; either way what
    /// it was asked before is let go (its plugin reloaded: unanswered).
    fn offer(&self, plugin: &str, on: bool) -> Vec<String> {
        if on {
            self.offered.borrow_mut().insert(plugin.to_string());
        } else {
            self.offered.borrow_mut().remove(plugin);
        }
        let mut waiting = self.waiting.borrow_mut();
        let stale: Vec<String> = waiting.iter().filter(|(_, (p, _))| p == plugin).map(|(id, _)| id.clone()).collect();
        for id in &stale {
            waiting.remove(id);
        }
        stale
    }

    /// A search for `plugin`: its call id, and its answer to come.
    fn ask(&self, plugin: &str) -> (String, oneshot::Receiver<Json>) {
        let n = self.seq.get() + 1;
        self.seq.set(n);
        let id = format!("palette-{n}");
        let (tx, rx) = oneshot::channel();
        self.waiting.borrow_mut().insert(id.clone(), (plugin.to_string(), tx));
        (id, rx)
    }

    fn answer(&self, id: &str, rows: Json) {
        if let Some((_, tx)) = self.waiting.borrow_mut().remove(id) {
            let _ = tx.send(rows);
        }
    }
}

/// Plugin `plugin`'s answer as the rows the palette may draw: those with an
/// id and a label, each field its kind or left out, tagged with `plugin`.
pub fn rows(plugin: &str, answer: &Json) -> Vec<Json> {
    let text = |v: &Json| v.as_str().map(|s| s.chars().take(TEXT).collect::<String>());
    answer
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let id = text(&row["id"]).filter(|s| !s.is_empty())?;
            let label = text(&row["label"])?;
            let mut out = json!({ "plugin": plugin, "id": id, "label": label });
            for key in ["section", "hint", "chat", "mark"] {
                if let Some(v) = text(&row[key]).filter(|s| !s.is_empty()) {
                    out[key] = json!(v);
                }
            }
            if let Some(time) = row["time"].as_f64() {
                out["time"] = json!(time);
            }
            let snippets: Vec<Json> = row["snippets"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|s| {
                    let line = text(&s["text"])?;
                    let len = line.len();
                    let at: Vec<u64> = s["at"].as_array().into_iter().flatten().filter_map(Json::as_u64).filter(|&i| i >= 1 && i as usize <= len).collect();
                    Some(json!({ "text": line, "at": at }))
                })
                .take(SNIPPETS)
                .collect();
            if !snippets.is_empty() {
                out["snippets"] = json!(snippets);
            }
            Some(out)
        })
        .take(ROWS)
        .collect()
}

impl Bridge {
    /// `plugin.<id>.palette_source`: plugin `plugin` offers a search, or
    /// no longer does. Only a plugin allowed "ui.add" may: it adds to the
    /// palette, and hears what's typed there.
    pub(super) fn palette_offer(&self, plugin: &str, on: bool) {
        let on = on && self.item(plugin).is_some_and(|i| i.may("ui.add"));
        for id in self.palette.offer(plugin, on) {
            self.take_call(plugin, &id);
        }
    }

    /// A plugin answered call `id` of kind `palette_search`.
    pub(super) fn palette_answered(&self, plugin: &str, id: &str, answer: &Value) {
        let ok = answer.field("ok").is_some_and(Value::truthy);
        let found = if ok { rows(plugin, &answer.field("value").map(value_json).unwrap_or(Json::Null)) } else { Vec::new() };
        if !ok {
            eprintln!("zeron-zgx: plugins: {plugin}'s palette search failed: {}", answer.field("error").map(super::text).unwrap_or_default());
        }
        self.palette.answer(id, Json::Array(found));
    }

    /// `plugins.palette_search(query)`: every offering plugin that's on
    /// asked, their rows together (in the plugins' order), once all answer.
    pub(super) async fn palette_search(me: Weak<Bridge>, query: String) -> Result<Value, String> {
        let asked: Vec<oneshot::Receiver<Json>> = {
            let b = me.upgrade().ok_or("The window closed")?;
            let offered: Vec<String> = b.palette.offered.borrow().iter().cloned().collect();
            let on: Vec<String> = offered.into_iter().filter(|p| b.loaded.borrow().iter().any(|l| &l.name == p)).collect();
            on.iter()
                .map(|plugin| {
                    let (id, rx) = b.palette.ask(plugin);
                    b.push_call(plugin, id, "palette_search", vec![("query", Value::from(query.as_str()))]);
                    rx
                })
                .collect()
        };
        let mut out = Vec::new();
        for rx in asked {
            // (Let go unanswered, a reloaded plugin's: nothing from it.)
            if let Ok(Json::Array(found)) = rx.await {
                out.extend(found);
            }
        }
        Ok(json_value(&Json::Array(out)))
    }

    /// `plugins.palette_open { plugin, row }`: a row chosen, to its plugin.
    pub(super) fn palette_open(&self, asked: &Json) {
        let (Some(plugin), Some(row)) = (asked["plugin"].as_str(), asked["row"].as_str()) else { return };
        if !self.palette.offered.borrow().contains(plugin) || !self.loaded.borrow().iter().any(|p| p.name == plugin) {
            return;
        }
        let n = self.palette.seq.get() + 1;
        self.palette.seq.set(n);
        self.push_call(plugin, format!("palette-open-{n}"), "palette_open", vec![("row", Value::from(row))]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plugins_rows_keep_what_the_palette_draws_and_name_their_plugin() {
        let answer = json!([
            {"id": "s-1", "label": "Fix it", "hint": "3 matches", "chat": "c-1", "time": 7, "run": "dropped",
             "snippets": [{"text": "a cat", "at": [3, 4, 5, 99, 0]}, {"text": 5}, {"text": "b"}, {"text": "c"}, {"text": "d"}]},
            {"id": "", "label": "no id"},
            {"id": "s-2"},
            {"id": "s-3", "label": "Bare", "section": ""},
        ]);
        let rows = rows("droid", &answer);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["plugin"], "droid");
        assert!(rows[0].get("run").is_none());
        assert_eq!(rows[0]["snippets"].as_array().unwrap().len(), SNIPPETS);
        assert_eq!(rows[0]["snippets"][0]["at"], json!([3, 4, 5]), "only bytes inside the text");
        assert_eq!(rows[1], json!({"plugin": "droid", "id": "s-3", "label": "Bare"}));
    }

    #[test]
    fn a_search_waits_for_its_answer_and_a_reload_lets_it_go() {
        let sources = PaletteSources::default();
        sources.offer("droid", true);
        let (first, mut rx) = sources.ask("droid");
        sources.answer(&first, json!([1]));
        assert_eq!(rx.try_recv().ok(), Some(json!([1])));
        let (second, mut rx) = sources.ask("droid");
        assert_eq!(sources.offer("droid", true), vec![second.clone()], "a reloaded plugin's ask is let go");
        assert!(rx.try_recv().is_err());
        sources.answer(&second, json!([2]));
        assert!(sources.offered.borrow().contains("droid"));
        let (third, mut rx) = sources.ask("droid");
        assert_eq!(sources.offer("droid", false), vec![third], "an unloaded plugin's ask is let go");
        assert_eq!(rx.try_recv(), Err(oneshot::error::TryRecvError::Closed));
        assert!(sources.offered.borrow().is_empty());
    }
}
