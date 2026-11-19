//! Daemon: a Droid chat's context breakdown, shaped for the Droid plugin's
//! dialog (context_breakdown.luau), opened by a click on Zeron's context
//! ring (the user, 2026-11-16, Q8: "a click on Zeron's context ring opens
//! Factory's breakdown"; `/context` is gone, deviation 33). The rules are
//! the Factory desktop app's modal `pkl` (R:479612-479728) and its parts,
//! here so the plugin draws rows it is handed:
//!
//! - the summary (`usageSummary`): `fd(used)`, `fd(budget)`, `n6t(used,
//!   budget)`;
//! - the bar and legend (`V6l`, R:479109-479277): a segment per category
//!   with tokens (`q6l`), each its share of `max(contextBudget,
//!   usedTokens)`, then free space only when there is some; the legend a row
//!   per category with tokens, `n6t` of the budget, then "Free Space"
//!   always;
//! - the tabs (`ukl`, R:479512-479600), each only when its list has rows:
//!   Skills grouped User / Project / Automation (`W6l`), MCP servers (`nkl`),
//!   Custom agents grouped User / Project (`skl`), every list largest first;
//!   a list shows `FOLD` rows across its groups, then "Show {n} more"
//!   (`Rho`, `Q6l`, `VZ` R:478912).
//!
//! No credits line (deviation 33: Factory's own billing).

use serde_json::{Value as Json, json};

/// How many rows a list shows before "Show {n} more" (`VZ`).
pub const FOLD: usize = 5;

/// The breakdown `get_context_breakdown` answered (`h4i` R:81101), shaped:
/// `{ model, summary = { used, budget, percent }, bar = [{ key, share }],
/// free_share?, legend = [{ name, key, tokens, percent }], free = { tokens,
/// percent }, tabs = [{ id, more, groups = [{ group?, rows = [{ name,
/// tokens, tools?, index }] }] }] }`. Shares are fractions of the bar; the
/// numbers are already worded (`fd`, `n6t`).
pub fn shaped(b: &Json) -> Json {
    let used = number(&b["usedTokens"]);
    let budget = number(&b["contextBudget"]);
    let free = number(&b["freeTokens"]);
    let total = budget.max(used);
    let share = |tokens: f64| if total > 0.0 { tokens / total } else { 0.0 };
    let categories: Vec<&Json> = list(&b["categories"]).filter(|c| number(&c["tokens"]) > 0.0).collect();
    let bar: Vec<Json> = categories
        .iter()
        .map(|c| json!({ "key": c["colorKey"], "share": share(number(&c["tokens"])) }))
        .collect();
    let legend: Vec<Json> = categories
        .iter()
        .map(|c| {
            let tokens = number(&c["tokens"]);
            json!({ "name": c["name"], "key": c["colorKey"], "tokens": fd(tokens), "percent": n6t(tokens, budget) })
        })
        .collect();
    let mut out = json!({
        "model": b["modelDisplayName"],
        "summary": { "used": fd(used), "budget": fd(budget), "percent": n6t(used, budget) },
        "bar": bar,
        "legend": legend,
        "free": { "tokens": fd(free), "percent": n6t(free, budget) },
        "tabs": tabs(b),
    });
    if free > 0.0 {
        out["free_share"] = json!(share(free));
    }
    out
}

/// The tabs with rows, in Factory's order.
fn tabs(b: &Json) -> Vec<Json> {
    let by_location = |items: &Json, groups: &[(&str, &str)], tools: bool| -> Vec<(Option<&'static str>, Vec<Json>)> {
        groups
            .iter()
            .map(|(location, group)| {
                let rows = sorted(list(items).filter(|i| i["location"].as_str() == Some(location)), tools);
                (Some(static_group(group)), rows)
            })
            .collect()
    };
    let mut out = Vec::new();
    let skills = by_location(&b["skills"], &[("personal", "user"), ("project", "project"), ("automation", "automation")], false);
    out.extend(tab("skills", skills));
    out.extend(tab("mcp_servers", vec![(None, sorted(list(&b["mcpServers"]), true))]));
    let agents = by_location(&b["droids"], &[("personal", "user"), ("project", "project")], false);
    out.extend(tab("custom_agents", agents));
    out
}

fn static_group(group: &str) -> &'static str {
    match group {
        "user" => "user",
        "project" => "project",
        _ => "automation",
    }
}

/// A tab, unless it has no rows: its groups with rows, each row numbered
/// across them (the plugin shows those under `FOLD` until it's opened),
/// and how many the fold hides.
fn tab(id: &str, groups: Vec<(Option<&'static str>, Vec<Json>)>) -> Option<Json> {
    let mut index: usize = 0;
    let mut shown = Vec::new();
    for (group, mut rows) in groups {
        if rows.is_empty() {
            continue;
        }
        for row in &mut rows {
            row["index"] = json!(index);
            index += 1;
        }
        let mut g = json!({ "rows": rows });
        if let Some(group) = group {
            g["group"] = json!(group);
        }
        shown.push(g);
    }
    (index > 0).then(|| json!({ "id": id, "more": index.saturating_sub(FOLD), "groups": shown }))
}

/// Rows largest first (`ekl`, `okl`: `b.tokens - a.tokens`; a stable sort,
/// as JavaScript's).
fn sorted<'a>(items: impl Iterator<Item = &'a Json>, tools: bool) -> Vec<Json> {
    let mut items: Vec<&Json> = items.collect();
    items.sort_by(|a, b| number(&b["tokens"]).partial_cmp(&number(&a["tokens"])).unwrap_or(std::cmp::Ordering::Equal));
    items
        .into_iter()
        .map(|i| {
            let mut row = json!({ "name": i["name"], "tokens": fd(number(&i["tokens"])) });
            if tools {
                row["tools"] = json!(i["toolCount"].as_u64().unwrap_or(0));
            }
            row
        })
        .collect()
}

fn list(value: &Json) -> impl Iterator<Item = &Json> {
    value.as_array().into_iter().flatten()
}

fn number(value: &Json) -> f64 {
    value.as_f64().unwrap_or(0.0)
}

/// A count as Factory's `fd` (R:130751) writes it: "-" for none, then "1.2B",
/// "3.4M", "12.3K" (one decimal, ".0" dropped), else the number as is.
pub fn fd(n: f64) -> String {
    if !n.is_finite() {
        return "-".into();
    }
    let short = |v: f64| {
        let s = fixed1(v);
        s.strip_suffix(".0").map(str::to_owned).unwrap_or(s)
    };
    let a = n.abs();
    if a >= 1e9 {
        format!("{}B", short(n / 1e9))
    } else if a >= 1e6 {
        format!("{}M", short(n / 1e6))
    } else if a >= 1e3 {
        format!("{}K", short(n / 1e3))
    } else if n.fract() == 0.0 {
        format!("{}", n as i64)
    } else {
        // (`Intl.NumberFormat("en")`: at most three decimals.)
        let s = format!("{n:.3}");
        s.trim_end_matches('0').trim_end_matches('.').to_owned()
    }
}

/// `t` as a percent of `e`, as Factory's `n6t` (R:130762): "0.0%" with no
/// budget, "<0.1%" for a sliver, else one decimal.
pub fn n6t(t: f64, e: f64) -> String {
    if e <= 0.0 {
        return "0.0%".into();
    }
    let p = t / e * 100.0;
    if p < 0.1 && t > 0.0 { "<0.1%".into() } else { format!("{}%", fixed1(p)) }
}

/// JavaScript's `toFixed(1)`: a tie rounds away from zero.
fn fixed1(v: f64) -> String {
    format!("{:.1}", (v * 10.0).round() / 10.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_read_as_factorys_fd_and_n6t_write_them() {
        assert_eq!(fd(950.0), "950");
        assert_eq!(fd(12_345.0), "12.3K");
        assert_eq!(fd(200_000.0), "200K");
        assert_eq!(fd(1_250_000.0), "1.3M");
        assert_eq!(fd(3_000_000_000.0), "3B");
        assert_eq!(fd(f64::NAN), "-");
        assert_eq!(n6t(1.0, 0.0), "0.0%");
        assert_eq!(n6t(10.0, 200_000.0), "<0.1%");
        assert_eq!(n6t(0.0, 200_000.0), "0.0%");
        assert_eq!(n6t(50_000.0, 200_000.0), "25.0%");
    }

    fn breakdown() -> Json {
        json!({
            "modelId": "m", "modelDisplayName": "Opus", "contextBudget": 200_000, "usedTokens": 50_000, "freeTokens": 150_000,
            "categories": [
                { "name": "System prompt", "tokens": 10_000, "colorKey": "systemPrompt" },
                { "name": "MCP tools", "tokens": 0, "colorKey": "mcpTools" },
                { "name": "Messages", "tokens": 40_000, "colorKey": "messages" },
            ],
            "skills": [
                { "name": "small", "location": "project", "tokens": 10 },
                { "name": "mine", "location": "personal", "tokens": 300 },
                { "name": "big", "location": "project", "tokens": 900 },
                { "name": "a", "location": "personal", "tokens": 1 },
                { "name": "b", "location": "personal", "tokens": 2 },
                { "name": "c", "location": "personal", "tokens": 3 },
            ],
            "mcpServers": [],
            "droids": [{ "name": "reviewer", "location": "project", "tokens": 1_500 }],
        })
    }

    #[test]
    fn the_bar_and_legend_follow_v6l() {
        let s = shaped(&breakdown());
        assert_eq!(s["model"], "Opus");
        assert_eq!(s["summary"], json!({ "used": "50K", "budget": "200K", "percent": "25.0%" }));
        assert_eq!(s["bar"], json!([{ "key": "systemPrompt", "share": 0.05 }, { "key": "messages", "share": 0.2 }]), "no segment for a category with no tokens");
        assert_eq!(s["free_share"], json!(0.75));
        assert_eq!(s["legend"][1], json!({ "name": "Messages", "key": "messages", "tokens": "40K", "percent": "20.0%" }));
        assert_eq!(s["legend"].as_array().unwrap().len(), 2);
        assert_eq!(s["free"], json!({ "tokens": "150K", "percent": "75.0%" }));
        // Over budget: the bar is the used tokens', and no free segment.
        let mut over = breakdown();
        over["usedTokens"] = json!(250_000);
        over["freeTokens"] = json!(0);
        let s = shaped(&over);
        assert_eq!(s["bar"][1]["share"], json!(40_000.0 / 250_000.0));
        assert!(s.get("free_share").is_none());
        assert_eq!(s["free"]["tokens"], "0", "the Free Space row stays");
    }

    #[test]
    fn tabs_show_only_lists_with_rows_grouped_and_largest_first() {
        let s = shaped(&breakdown());
        let ids: Vec<&str> = s["tabs"].as_array().unwrap().iter().map(|t| t["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["skills", "custom_agents"], "no MCP servers, no tab");
        let skills = &s["tabs"][0];
        let groups: Vec<&str> = skills["groups"].as_array().unwrap().iter().map(|g| g["group"].as_str().unwrap()).collect();
        assert_eq!(groups, ["user", "project"], "an empty group is left out");
        let user: Vec<&str> = skills["groups"][0]["rows"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap()).collect();
        assert_eq!(user, ["mine", "c", "b", "a"]);
        assert_eq!(skills["groups"][1]["rows"][0], json!({ "name": "big", "tokens": "900", "index": 4 }), "numbered across the groups");
        assert_eq!(skills["more"], 1, "six rows: one under the fold");
        assert_eq!(s["tabs"][1]["groups"][0]["rows"][0]["tokens"], "1.5K");
        let mut mcp = breakdown();
        mcp["mcpServers"] = json!([{ "name": "git", "toolCount": 12, "tokens": 4_000 }, { "name": "web", "toolCount": 2, "tokens": 9_000 }]);
        let s = shaped(&mcp);
        assert_eq!(s["tabs"][1]["id"], "mcp_servers");
        assert_eq!(s["tabs"][1]["groups"][0], json!({ "rows": [{ "name": "web", "tokens": "9K", "tools": 2, "index": 0 }, { "name": "git", "tokens": "4K", "tools": 12, "index": 1 }] }));
        assert_eq!(s["tabs"][1]["more"], 0);
        assert_eq!(shaped(&json!({ "categories": [] }))["tabs"], json!([]), "no tabs at all");
    }
}
