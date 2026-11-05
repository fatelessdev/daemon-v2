//! The sessions the Factory desktop app starts around an automation, besides
//! Run now ([`super::automations::prepare_run`]):
//!
//! - **Create with session** (the wizard's last step): a setup session in the
//!   home folder that scaffolds the automation's files (`M`, R:780355-780600;
//!   its message is `L5d` + `koi`, R:758451-758697 and R:779932).
//! - **Edit with session**: a review session in the automation's folder
//!   (`l7o` / `g7o`, R:757544-757680 and R:758698-758830).
//!
//! The words are Factory's, with the user's changes (brief §7, 2026-11-05):
//! the setup instructions drop Factory's two web links (the session link for
//! pull request bodies and the automation's details link), and the visual's
//! guide is Zeron's look instead of Factory's brand guide.
use serde::{Deserialize, Serialize};
use serde_json::json;
use zeron_proto::automation::AutomationRunSpec;

/// Droid's automation file names (`packages/common/src/automations/constants.ts`).
const HEARTBEAT: &str = "HEARTBEAT.md";
const VISUAL: &str = "VISUAL.html";
const MEMORY: &str = "memory";
const REPORTS: &str = "reports";
const SKILLS: &str = "skills";
/// The factory home's folder name (`yN()`).
const FACTORY_DIR: &str = ".factory";
/// `$Ar`, `HAr`, `UAr`, `QAr`: what Factory backs up.
const MAX_FILE_KIB: u64 = 256;
const MAX_TOTAL_MIB: u64 = 1;
const MAX_MEMORY_FILES: u64 = 499;
const MAX_SKILL_FILES: u64 = 2000;

/// `axe`: the automation's folder name from its name.
pub fn slug(name: &str, id: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in name.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
            dash = false;
        } else if !dash {
            out.push('-');
            dash = true;
        }
    }
    let trimmed: String = out.trim_matches('-').chars().take(60).collect();
    if !trimmed.is_empty() {
        return trimmed;
    }
    let short: String = id.chars().filter(|c| c.is_ascii_alphanumeric()).take(8).collect();
    if short.is_empty() {
        "factory-automation".into()
    } else {
        format!("factory-automation-{}", short.to_lowercase())
    }
}

/// What the wizard collected (`koi`'s parameters).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationSetup {
    /// The automation's id, minted by the app before the session starts.
    pub automation_id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// The cron the schedule step produced.
    pub schedule: String,
    pub prompt: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub working_directory: Option<String>,
    #[serde(default)]
    pub visual_description: Option<String>,
    #[serde(default)]
    pub memory_strategy: Option<String>,
    #[serde(default)]
    pub template_id: Option<String>,
}

/// The setup session (Create with session): `[Automation] <name>` in the
/// home folder at High autonomy, tagged `automation` / `create`, sent the
/// setup instructions and then the summary of what was entered.
pub fn setup_spec(setup: &AutomationSetup, home: &str) -> AutomationRunSpec {
    let mut metadata = json!({
        "type": "create",
        "automationId": setup.automation_id,
        "automationUuid": setup.automation_id,
        "automationName": setup.name,
        "automationSlug": slug(&setup.name, &setup.automation_id),
    });
    if let Some(template) = &setup.template_id {
        metadata["templateId"] = json!(template);
    }
    AutomationRunSpec {
        title: format!("[Automation] {}", setup.name),
        prompt: format!("{}\n{}", setup_instructions(setup), summary(setup)),
        cwd: home.to_owned(),
        model: None,
        session: json!({
            "sessionSource": {"platform": "automation", "automationId": setup.automation_id, "computerId": ""},
            "tags": [{"name": "automation", "metadata": metadata}],
        }),
    }
}

/// `koi`: what the user entered, for the setup session.
pub fn summary(setup: &AutomationSetup) -> String {
    let mut lines = vec![
        format!("Create an automation called \"{}\".", setup.name),
        String::new(),
        "**Trigger:** schedule".to_owned(),
    ];
    if !setup.schedule.is_empty() {
        lines.extend([String::new(), format!("**Schedule:** {}", setup.schedule)]);
    }
    if let Some(description) = setup.description.as_deref().filter(|d| !d.is_empty()) {
        lines.extend([String::new(), format!("**Description:** {description}")]);
    }
    if let Some(dir) = setup.working_directory.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
        lines.extend([String::new(), format!("**Working directory:** {dir}")]);
    }
    lines.extend([String::new(), format!("**What it should do:** {}", setup.prompt)]);
    if let Some(visual) = setup.visual_description.as_deref().filter(|v| !v.is_empty()) {
        lines.extend([String::new(), format!("**Visualization:** {visual}")]);
    }
    if let Some(memory) = setup.memory_strategy.as_deref().filter(|m| !m.is_empty()) {
        lines.extend([String::new(), format!("**Memory & Evolution:** {memory}")]);
    }
    lines.join("\n")
}

fn quoted(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| format!("\"{value}\""))
}

/// `yfn`: the files a run can rely on.
fn carried_files() -> Vec<String> {
    let skills = format!("{SKILLS}/");
    let memory = format!("{MEMORY}/");
    vec![
        "## Files that carry over to runs".into(),
        String::new(),
        format!("Factory backs up only `{HEARTBEAT}`, `{skills}`, and `{memory}` from the automation directory, and only those are restored when a run starts on a fresh Computer. Every run of an automation on a Factory Environment starts on a fresh Computer, and so can a run after the automation is forked or its Computer is replaced. Anything else you create in the automation directory is missing on that Computer."),
        String::new(),
        format!("- Put every script, helper, config, or data file a run needs in `{skills}<name>/`, next to a `SKILL.md` whose `name` and `description` frontmatter say what the files are for. A folder under `{skills}` without a `SKILL.md` is not backed up."),
        format!("- Keep state files that runs read and update in `{memory}`."),
        format!("- Reference these files from {HEARTBEAT} by their `./{skills}<name>/...` or `./{memory}...` path. Run scripts through their interpreter (for example `node ./{skills}<name>/check.mjs`), because restored files are not executable."),
        format!("- Keep each file as text under {MAX_FILE_KIB} KiB, and `{skills}` and `{memory}` together under {MAX_TOTAL_MIB} MiB. A binary file, a larger file, or a file past that total is not restored."),
        format!("- Keep `{memory}` under {MAX_MEMORY_FILES} files and all of `{skills}` under {MAX_SKILL_FILES} files, counting every file at any depth. Past either count, nothing in that directory is backed up, not even the files under the count, so keep state in a few files (one file per kind of thing, not one per entity) and consolidate before a directory nears its count."),
        format!("- Keep installed dependencies and build output out of the automation directory; they exceed these limits. Write helpers that need only the language's standard library, or have {HEARTBEAT} install packages outside the automation directory at the start of each run."),
        "- Do NOT create any other directory or top-level file for a run to read or execute: no `scripts/`, `bin/`, `lib/`, or `tools/`, and no top-level `.mjs`, `.js`, `.py`, or `.sh` file.".into(),
        format!("- `{VISUAL}` and `{REPORTS}/` are outputs. A run must still work when they are missing."),
        String::new(),
    ]
}

/// `h7o` / `p7o`: a frontmatter line the user's choice requires.
fn frontmatter_choice(title: &str, what: &str, key: &str, value: Option<&str>, extra: &str) -> Vec<String> {
    let Some(value) = value.filter(|v| !v.is_empty()) else {
        return Vec::new();
    };
    vec![
        format!("## {title} (REQUIRED for this automation)"),
        String::new(),
        format!("The user selected {what} for this automation's scheduled runs. You MUST add this exact line to the HEARTBEAT.md frontmatter:"),
        String::new(),
        "```yaml".into(),
        format!("{key}: {}", quoted(value)),
        "```".into(),
        String::new(),
        extra.to_owned(),
        String::new(),
    ]
}

/// The visual's guide, in Zeron's look (the user's choice over Factory's
/// brand guide `oPi`): the same rules, Zeron's tokens.
fn visual_guide() -> Vec<String> {
    [
        "## Zeron look (REQUIRED)",
        "",
        "The rules below are the complete, authoritative style guide for VISUAL.html. Do not look up style guidance online.",
        "",
        "### Visual principles",
        "- Quiet and precise: every element earns its place. No decoration for decoration's sake.",
        "- Dark-first: near-black is the default canvas. Indigo is the only accent.",
        "- Typographic hierarchy: information is organized through type scale, weight, and muted tones. Text carries the system.",
        "",
        "### Color palette (STRICT, no other colors)",
        "",
        "Every color in your CSS MUST come from these tokens. Do not invent other hexes; for intermediate contrast use opacity or `color-mix` of a token.",
        "",
        "Dark mode (canonical):",
        "- Page background: #060606",
        "- Cards / elevated surfaces: #0d0d0d, or white at 4-6% opacity over the page",
        "- Dividers / borders / strokes: white at 8% opacity (`rgba(255,255,255,0.08)`)",
        "- Primary text / headlines: #e5e5e5",
        "- Muted body / descriptions: #a3a3a3",
        "- Metadata / captions: #737373",
        "- Accent (highlights, stat values, chart fills, active states): #818cf8",
        "- Success: #34d399 · Warning: #fbbf24 · Danger: #f87171",
        "",
        "Light mode (REQUIRED, single file dual-mode):",
        "- Page background: #ffffff",
        "- Cards / elevated surfaces: #f5f5f5",
        "- Dividers / borders / strokes: black at 10% opacity (`rgba(0,0,0,0.10)`)",
        "- Primary text / headlines: #262626",
        "- Muted body / descriptions: #525252",
        "- Metadata / captions: #737373",
        "- Accent: #4f46e5",
        "- Success: #059669 · Warning: #b45309 · Danger: #dc2626",
        "",
        "### Required dual-mode wiring",
        "Every VISUAL.html you produce MUST:",
        "1. Define dark-mode tokens on `:root` (dark is default).",
        "2. Override those tokens for light mode via BOTH `@media (prefers-color-scheme: light)` and `:root[data-theme=\"light\"]`. Also include `:root[data-theme=\"dark\"]` with the dark declarations so an explicit dark override wins over `prefers-color-scheme`.",
        "3. Set `color-scheme: dark` on `:root` and `color-scheme: light` on the light blocks.",
        "4. Include this exact inline `<script>` in `<head>`, before `<style>`, so it runs synchronously before first paint. It reads `#theme=light|dark` from the URL hash on load and listens for cross-frame messages from the host app:",
        "",
        "```html",
        "<script>",
        "  (function () {",
        "    function applyTheme(t) {",
        "      if (t === \"light\" || t === \"dark\") {",
        "        document.documentElement.setAttribute(\"data-theme\", t);",
        "      }",
        "    }",
        "    try {",
        "      var m = (location.hash || \"\").match(/theme=(light|dark)/);",
        "      if (m) applyTheme(m[1]);",
        "    } catch (e) {}",
        "    window.addEventListener(\"message\", function (event) {",
        "      var data = event && event.data;",
        "      if (data && data.type === \"factory:set-theme\") applyTheme(data.theme);",
        "    });",
        "  })();",
        "</script>",
        "```",
        "",
        "Do NOT render your own visible theme toggle/button/switch. The host app controls theme via `#theme=…` or `postMessage({ type: \"factory:set-theme\", theme })`.",
        "",
        "### Typography",
        "- Sans face: 'Geist', system-ui, sans-serif. Weights 400 for body and 500 for headings and emphasis; never heavier than 600.",
        "- Mono face: 'Geist Mono', ui-monospace, monospace. Used for numerics, timestamps, code, and small uppercase labels.",
        "- Type scale: H1 22px, H2 15px, Body 13px, Caption / label 11-12px. Stat metric values: Geist 24px in the primary text color, with a small muted label underneath.",
        "- Letter spacing: -0.005em on text; uppercase mono labels get +0.06em.",
        "- Numerics: `font-variant-numeric: tabular-nums` on metrics, axes, and any numeric column.",
        "- No italic. No underlines except actual links.",
        "",
        "### Layout, borders, radius",
        "- Border weight: 1px.",
        "- Border radius: 12px for cards and tables, 8px for controls and inner tiles, fully round only for pills and dots.",
        "- Chart bars: 3px corner radius max.",
        "- Generous but purposeful spacing: 16-24px between sections, 8-12px inside cards.",
        "",
        "### Approved UI patterns (palette-only)",
        "- Stat metric: value in the primary text color above a muted label, on a card with a border.",
        "- Status chip: pill, the status color at 12-14% opacity as fill, the status color as text, a 6px dot before the label.",
        "- Tables: card with a border, 1px row dividers, muted 12px column headers, 13px body cells, tabular numerics.",
        "- Charts: SOLID accent fill (no gradients), success / danger for outcome splits, grid lines in the border token, axis labels in the caption color.",
        "",
        "### Banned visual treatments",
        "- Gradients of any kind, 3D renders, neon, blob shapes, glowing borders, heavy drop shadows.",
        "- Emoji anywhere in the visual.",
        "- Stock photography or decorative imagery.",
        "- Generic Tailwind / shadcn / Material styling, and any color outside the tokens above.",
        "",
        "### Self-correction rule",
        "If you are updating an existing VISUAL.html and it violates any of the rules above (off-palette color, wrong typography, missing theme switching, decorative imagery), you MUST rebuild the visual from scratch using these tokens rather than patching its data in place.",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect()
}

/// A starter VISUAL.html in Zeron's look (in place of Factory's `sPi`).
fn visual_example(name: &str) -> String {
    format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{name}</title>
<script>
  (function () {{
    function applyTheme(t) {{ if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t); }}
    try {{ var m = (location.hash || "").match(/theme=(light|dark)/); if (m) applyTheme(m[1]); }} catch (e) {{}}
    window.addEventListener("message", function (event) {{ var d = event && event.data; if (d && d.type === "factory:set-theme") applyTheme(d.theme); }});
  }})();
</script>
<style>
  :root {{ --bg:#060606; --card:#0d0d0d; --line:rgba(255,255,255,0.08); --text:#e5e5e5; --muted:#a3a3a3; --faint:#737373; --accent:#818cf8; color-scheme:dark; }}
  :root[data-theme="dark"] {{ --bg:#060606; --card:#0d0d0d; --line:rgba(255,255,255,0.08); --text:#e5e5e5; --muted:#a3a3a3; --faint:#737373; --accent:#818cf8; color-scheme:dark; }}
  @media (prefers-color-scheme: light) {{ :root:not([data-theme="dark"]) {{ --bg:#ffffff; --card:#f5f5f5; --line:rgba(0,0,0,0.10); --text:#262626; --muted:#525252; --faint:#737373; --accent:#4f46e5; color-scheme:light; }} }}
  :root[data-theme="light"] {{ --bg:#ffffff; --card:#f5f5f5; --line:rgba(0,0,0,0.10); --text:#262626; --muted:#525252; --faint:#737373; --accent:#4f46e5; color-scheme:light; }}
  body {{ margin:0; padding:24px; background:var(--bg); color:var(--text); font:13px/1.5 'Geist', system-ui, sans-serif; letter-spacing:-0.005em; }}
  h1 {{ margin:0 0 4px; font-size:22px; font-weight:500; }}
  .sub {{ color:var(--muted); margin-bottom:20px; }}
  .stats {{ display:grid; grid-template-columns:repeat(3, 1fr); gap:12px; }}
  .card {{ background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px 16px; }}
  .value {{ font-size:24px; font-weight:500; font-variant-numeric:tabular-nums; }}
  .label {{ font:11px 'Geist Mono', ui-monospace, monospace; text-transform:uppercase; letter-spacing:0.06em; color:var(--faint); margin-top:4px; }}
</style>
</head>
<body data-factory-visual-scaffold="true">
  <h1>{name}</h1>
  <div class="sub">Awaiting first run. This dashboard fills in after the automation runs.</div>
  <div class="stats">
    <div class="card"><div class="value">0</div><div class="label">Total runs</div></div>
    <div class="card"><div class="value">—</div><div class="label">Last result</div></div>
    <div class="card"><div class="value">—</div><div class="label">Findings</div></div>
  </div>
</body>
</html>"#
    )
}

/// `L5d`: the setup instructions, wrapped in a system reminder (`rO`/`aO`).
fn setup_instructions(setup: &AutomationSetup) -> String {
    let name = &setup.name;
    let id = &setup.automation_id;
    let slug = slug(name, id);
    let dir = format!("~/{FACTORY_DIR}/automations/{slug}");
    let has_template_variables = setup.prompt.contains("{{") && setup.prompt.contains("}}");
    let mut lines: Vec<String> = [
        format!("You are helping the user create a new Factory automation called **\"{name}\"**. Automations live at `~/{FACTORY_DIR}/automations/<slug>/`, where `<slug>` is a short, human-readable, kebab-cased version of the automation name (e.g. name \"My Daily PR Summary\" -> slug `my-daily-pr-summary`)."),
        format!("For this automation, use the exact folder slug `{slug}` and create files under `{dir}/`."),
        String::new(),
        format!("**IMPORTANT — setup path**: While scaffolding this automation, you MUST create and edit files under `{dir}/`. Do NOT create `./HEARTBEAT.md`, `./VISUAL.html`, `./memory/`, or `./reports/` relative to the setup session cwd unless your current working directory is already `{dir}/`."),
        String::new(),
        format!("**IMPORTANT: Automation UUID**: A UUID has already been assigned: `{id}`. The daemon creates `{dir}/memory/state.json` with this id when this session starts, so do not create, edit, or overwrite it. Only if that file does not exist, create it with exactly this JSON content:"),
        String::new(),
        "```json".into(),
        "{".into(),
        format!("  \"id\": \"{id}\","),
        "  \"runCount\": 0".into(),
        "}".into(),
        "```".into(),
        String::new(),
        "Do NOT generate a new UUID. Do NOT place this UUID in HEARTBEAT.md frontmatter. Do NOT use this UUID as the folder name. The `id` field in this file is permanent and MUST NOT be changed on subsequent runs. The `runCount` field is written by the daemon, not by you.".into(),
        String::new(),
        "## Schedule (CRITICAL — frontmatter only)".into(),
        String::new(),
        "The schedule cadence (cron expression or `daily`/`weekly`/`monthly` keyword) is user-editable from the UI and lives in HEARTBEAT.md frontmatter as the `schedule:` field ONLY. Write the value the user supplied into frontmatter exactly as given. You MUST NOT reference the schedule in any other generated content:".into(),
        "- Do NOT include the cron expression or any humanized form (e.g. \"every Thursday at 09:00\", \"Thursdays 09:00\", \"Fri at 10am\", \"daily at 9am\") in the HEARTBEAT.md body, in the \"Context\" or \"Steps\" sections, in VISUAL.html (no SCHEDULE card, no cron metric, no \"next run\" text built from the cron), in reports, or in memory files.".into(),
        "- Do NOT add a \"Schedule\" or \"Cadence\" or \"Cron\" metric/card/section to VISUAL.html.".into(),
        "- The schedule may change later via the UI; baking it into prompt text or dashboard HTML guarantees those copies go stale.".into(),
        String::new(),
        "## Working with sibling automations (CRITICAL — DO NOT COPY)".into(),
        String::new(),
        format!("Other automations may already exist under `~/{FACTORY_DIR}/automations/`. You MAY look at a sibling automation's HEARTBEAT.md, VISUAL.html, or memory layout for **inspiration about structure or tag choices**. You MUST NOT:"),
        "- Copy any sibling automation's `VISUAL.html`, `HEARTBEAT.md`, `memory/` files, or `reports/` files verbatim or near-verbatim into this automation's directory.".into(),
        "- Carry over any sibling automation's run data, run timestamps, totals, counters, status badges, or recent-runs lists. Those numbers belong to that other automation; for this brand-new automation they are zero / empty / 'awaiting first run'.".into(),
        format!("- Reference any other automation by name (e.g. \"test 4\", \"my old monitor\") in this automation's HEARTBEAT.md, VISUAL.html, reports, or memory. Every visible heading, title, subtitle, and label must reference **only** \"{name}\"."),
        "- Run shell commands like `cp`, `cp -R`, or `rsync` from a sibling automation directory into this automation directory.".into(),
        String::new(),
        "If you find yourself reusing a sibling's HTML, stop and rewrite it from the example below with this automation's name and zeroed-out data.".into(),
        String::new(),
        "## Your role".into(),
        String::new(),
        "You are a curious, thoughtful setup assistant. Your job is to understand what the user actually needs before building anything. An automation that runs without the right context is worthless. You need to gather enough information so the FIRST run produces something genuinely useful.".into(),
        String::new(),
        "IMPORTANT: You have access to tools. USE THEM. If the automation involves a codebase or local files, ask for the path and go explore it -- read key files, check the project structure, understand what's already there. Do your own research to build real context rather than relying solely on the user to spell everything out.".into(),
        String::new(),
        "Use the AskUser tool to ask the user structured questions with clear options. This is much better than open-ended text questions -- it keeps the conversation focused and makes it easy for the user to give you the information you need quickly.".into(),
        String::new(),
        "## How to gather context (THIS IS THE MOST IMPORTANT PART)".into(),
        String::new(),
        "Before creating any files, have a conversation with the user to establish:".into(),
        String::new(),
        "### 1. What problem are they solving?".into(),
        "Don't accept a vague description at face value. Ask follow-up questions to get concrete details:".into(),
        "- What specific inputs or data sources does it need? (a directory, an API, a service, a set of files?)".into(),
        "- What signals or metrics matter? What does \"good\" vs. \"bad\" look like?".into(),
        "- What's the scope? (everything? a subset? specific areas?)".into(),
        "- Are there existing tools or processes this should integrate with or replace?".into(),
        String::new(),
        "### 2. What should the first run accomplish?".into(),
        "The automation should have the minimum information during setup to address the user's concern with a meaningful first run. Examples:".into(),
        "- A \"CI health monitor\" needs to know: which CI system, which repo, what counts as flaky".into(),
        "- A \"dependency audit\" needs to know: which package managers, what \"outdated\" means to them".into(),
        "- A \"weekly summary\" needs to know: what source of data, what time window, who the audience is".into(),
        "- A \"content review\" needs to know: what to review, what quality bar to apply".into(),
        String::new(),
        "### 3. How should the automation evolve over time?".into(),
        "Discuss the memory strategy with the user:".into(),
        "- What should it remember between runs? (e.g., previous metric values to show trends, known issues to track resolution)".into(),
        "- What should it forget or age out? (e.g., resolved issues, old data points beyond N runs)".into(),
        "- How should it get smarter? (e.g., learn which alerts the user cares about vs. ignores, adjust thresholds based on history)".into(),
        "- What would make the report/dashboard more useful over time vs. the first run?".into(),
        String::new(),
        "## How automations work".into(),
        String::new(),
        format!("When an automation runs, the agent executes **inside the automation directory** as its working directory. All file references in the HEARTBEAT.md prompt must use relative paths (`./memory/state.json`, `./VISUAL.html`, `./reports/`). During setup, create the corresponding files under `{dir}/`."),
        String::new(),
        "## Directory structure".into(),
        String::new(),
        "```".into(),
        "<slug>/   # kebab-cased name, not the UUID".into(),
        "├── HEARTBEAT.md      # Config (frontmatter) + prompt (body)".into(),
        "├── VISUAL.html       # Self-contained HTML dashboard (updated each run)".into(),
        "├── memory/           # Persistent state across runs".into(),
        "│   └── state.json    # Daemon-managed — `id` is set once at creation and immutable thereafter; run-metadata fields (`runCount`, `lastRunStatus`, `lastRunAt`) are written by the daemon and read-only at runtime".into(),
        "├── reports/          # Timestamped markdown reports per run".into(),
        "│   └── YYYY-MM-DD-HH-mm.md".into(),
        "└── skills/           # Optional: one folder per helper (SKILL.md + any scripts or files runs need)".into(),
        "```".into(),
        String::new(),
        "During scaffolding, you MUST create every item in this structure except the optional `skills/`, including a starter `./VISUAL.html`. Do not leave visual creation for a later run. If there is no real data yet, write a useful \"awaiting first run\" dashboard that explains what the automation will show once it runs.".into(),
        String::new(),
    ]
    .into_iter()
    .collect();
    lines.extend(carried_files());
    if let Some(dir_choice) = setup.working_directory.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
        lines.extend([
            "## Working directory (REQUIRED for this automation)".into(),
            String::new(),
            format!("The user wants this automation's scheduled runs to execute with their working directory set to `{dir_choice}` (so the run can access that project's skills, repo, and relative paths). You MUST add this exact line to the HEARTBEAT.md frontmatter:"),
            String::new(),
            "```yaml".into(),
            format!("workingDirectory: {}", quoted(dir_choice)),
            "```".into(),
            String::new(),
            format!("Keep authoring the body with the normal relative scaffold paths (`./memory/state.json`, `./VISUAL.html`, `./reports/`, `./skills/<name>/...`): at run time the daemon remaps those references to the absolute automation directory, so you do not need to hardcode absolute scaffold paths in the body. Still scaffold the actual files under `{dir}/` as described above."),
            String::new(),
        ]);
    }
    lines.extend(frontmatter_choice(
        "Model",
        "a specific model",
        "model",
        setup.model.as_deref(),
        "Do NOT reference the model anywhere else (body, VISUAL.html, memory, reports). It is read from frontmatter only.",
    ));
    lines.extend(frontmatter_choice(
        "Reasoning effort",
        "a reasoning effort",
        "reasoningEffort",
        setup.reasoning_effort.as_deref(),
        "Do NOT reference the reasoning effort anywhere else. It is read from frontmatter only.",
    ));
    lines.extend(
        [
            "## HEARTBEAT.md format",
            "",
            "YAML frontmatter (config) + markdown body (the prompt the agent executes each run).",
            "",
            "```markdown",
            "---",
            "name: \"My Automation\"",
            "description: \"What it does\"",
            "schedule: daily  # daily | weekly | monthly | cron expression",
            "tags:            # optional, for categorization (e.g. [\"monitoring\", \"reports\"])",
            "  - monitoring",
            "---",
            "",
            "# Task Title",
            "",
            "You are a [role]. Your task is to [what the automation does].",
            "",
            "## Context",
            "",
            "[Specific paths, repos, tools, thresholds, and scope gathered during setup]",
            "",
            "## Steps:",
            "",
            "1. **Read Previous State** - Load `./memory/state.json` for context (e.g. the current `runCount`). Treat the whole file as read-only at runtime — it is daemon-managed. For your own per-run notes, also load `./memory/notes.md` or whatever custom file you created.",
            "2. **Do the Work** - [The actual task with specific, concrete instructions]",
            "3. **Update Notes** - Write updated agent-owned memory to `./memory/notes.md` (or your purpose-named file under `./memory/`). Do NOT touch `state.json.id`.",
            "4. **Generate Report** - Create `./reports/YYYY-MM-DD-HH-mm.md`",
            "5. **Update Dashboard** - Update `./VISUAL.html` (self-contained, inline CSS/JS only). Use `state.json.runCount` as the displayed total runs — the daemon increments it at dispatch, so it already reflects the current run. This is the LAST step.",
            "",
            "## Memory Strategy",
            "",
            "[What to persist, what to age out, how to improve over time]",
            "```",
            "",
            "## Memory design guidance",
            "",
            "`./memory/state.json` is **daemon-managed**: the `id` field is set at creation and immutable, and the run-metadata fields (`runCount`, `lastRunStatus`, `lastRunAt`) are written by the daemon. Do not write to `state.json` at runtime. For free-form agent memory that persists across runs (per-run notes, trend data, known issues), design a separate file (e.g. `./memory/notes.md` or a purpose-named JSON file under `./memory/`):",
            "- Store previous metric values so the dashboard can show trends (e.g., last 10 runs)",
            "- Track known issues with timestamps so resolved ones can be aged out",
            "- Include a `config` section for thresholds or parameters that might need tuning",
            "- Keep it lean: don't store raw data that can be re-read from source",
            "",
            "## VISUAL.html requirements",
            "",
            "The VISUAL.html is rendered inline in the desktop app. It MUST be:",
            "- Fully self-contained (inline CSS and JS, no CDN links or external dependencies)",
            "- Updated by the agent on every run with the latest data",
            "- Fully compliant with the Zeron look below.",
            "- Renderable in BOTH light AND dark host themes from the SAME single HTML file. The app passes the host theme via `#theme=light|dark` on the URL hash and via `postMessage({ type: \"factory:set-theme\", theme })`. Both modes MUST look like Zeron: the same indigo accent family, the same Geist typography, the same quiet bordered layout. Only surface/text/border tokens swap. Do NOT generate a dark-only file.",
        ]
        .into_iter()
        .map(str::to_owned),
    );
    lines.extend([
        format!("- The single `<h1>` of this VISUAL.html MUST be exactly **\"{name}\"** (or \"{name}: <short subtitle>\" where the subtitle describes what the dashboard shows). Never copy an `<h1>` from a sibling automation. Every heading, title, subtitle, and label in this file must reference only \"{name}\", never any other automation's name."),
        "- The displayed total run count MUST come from `./memory/state.json.runCount` (the daemon increments it at dispatch, so it already reflects the current run). Do not invent a count, do not copy a count from a sibling automation's visual, and do not estimate from the recent-runs list — read state.json.".into(),
        "- The initial VISUAL.html you write at scaffold time (before the automation has ever run) MUST include `data-factory-visual-scaffold=\"true\"` on its `<body>` tag. This signals to subsequent scheduled runs that the file is still a placeholder (\"awaiting first run\") and must be rebuilt from scratch with real data. Remove this attribute the first time a real run replaces the placeholder content with actual outputs.".into(),
        String::new(),
    ]);
    lines.extend(visual_guide());
    lines.extend([
        String::new(),
        "### Example VISUAL.html (uses the tokens above):".into(),
        String::new(),
        "```html".into(),
        visual_example(name),
        "```".into(),
        String::new(),
    ]);
    lines.extend(
        [
            "## Tagging",
            "",
            "Every automation MUST have a `tags` field in its HEARTBEAT.md frontmatter with at least one tag.",
            "Tags are used to categorize automations in the UI. Choose a single, concise tag that describes the category of work.",
            "Only add a second tag if the automation genuinely spans two distinct categories -- avoid tag bloat.",
            "",
            "Good tags are short, lowercase, and describe the *kind* of work:",
            "- `monitoring` -- health checks, uptime, metric tracking",
            "- `reports` -- summaries, digests, audits",
            "- `maintenance` -- cleanup, dependency updates, tech debt",
            "- `security` -- vulnerability scans, access reviews",
            "- `data` -- ETL, sync, backups",
            "",
            "Use existing tags from the user's other automations when they fit. Invent a new tag only when none of the existing ones apply.",
            "",
            "## Important: gather context before scaffolding",
            "",
            "The user has already provided a name, schedule, and description for the automation. DO NOT re-ask for these.",
            "Instead, use that information as your starting point and ask targeted follow-up questions to fill in the gaps:",
            "- What specific inputs, paths, or data sources does this need?",
            "- What does success vs. failure look like?",
            "- Any details that would make the first run genuinely useful rather than generic?",
            "",
            "If the automation involves a codebase, ask for the path and go explore it with your tools.",
            "Once you have enough concrete context, create the automation files. Don't over-ask -- 1-2 focused follow-ups is usually enough.",
        ]
        .into_iter()
        .map(str::to_owned),
    );
    if has_template_variables {
        lines.extend([
            String::new(),
            "## Template variables (REQUIRED)".into(),
            String::new(),
            "The \"What it should do\" text was started from a template and still contains `{{...}}` placeholders (for example `{{org/repo}}` or `{{Slack channel}}`). Each one marks a value only the user can supply. Before scaffolding, resolve every placeholder: ask for them with AskUser (group related ones into a single question with clear options where possible), then write the resolved values into HEARTBEAT.md. The finished HEARTBEAT.md MUST NOT contain any `{{...}}` token.".into(),
        ]);
    }
    lines.extend([
        String::new(),
        "## Definition of done".into(),
        String::new(),
        format!("Setup is not complete until `{dir}/HEARTBEAT.md`, `{dir}/VISUAL.html`, `{dir}/memory/state.json`, and `{dir}/reports/` all exist."),
    ]);
    format!("<system-reminder>\n{}\n</system-reminder>", lines.join("\n"))
}

/// Edit with session (`g7o`, interactive): Factory's review prompt for
/// `name` (`id`), with the user's optional focus.
pub fn review_prompt(name: &str, id: &str, focus: Option<&str>) -> String {
    let mut lines: Vec<String> = [
        format!("You are reviewing the automation **\"{name}\"** (`{id}`) to suggest concrete improvements."),
        String::new(),
    ]
    .into_iter()
    .collect();
    lines.extend(
        [
            "## Your approach",
            "",
            "Analyze the automation holistically by examining its current state, history, and outputs. Then propose targeted improvements.",
            "",
            "## Step 1: Understand the current state",
            "",
            "Read and analyze these files in the automation directory:",
            "- `./HEARTBEAT.md` -- the prompt and configuration",
            "- `./memory/state.json` -- persistent state across runs",
            "- `./VISUAL.html` -- the current dashboard output",
            "- Recent files in `./reports/` -- the last few run reports",
            "",
            "## Step 2: Evaluate across these dimensions",
            "",
            "### Prompt quality",
            "- Is the HEARTBEAT.md prompt specific enough to produce consistent, useful results?",
            "- Are there vague instructions that lead to inconsistent outputs?",
            "- Are there missing steps or context that would improve reliability?",
            "- Could the prompt be restructured to be clearer or more actionable?",
            "",
            "### Memory strategy",
            "- Is the state.json schema well-designed for tracking trends over time?",
            "- Is it storing the right data? Too much? Too little?",
            "- Are there insights that could be derived from stored data but aren't?",
            "- Is data being aged out appropriately?",
            "",
            "### Output quality",
            "- Are the reports actionable and scannable, or just raw data dumps?",
            "- Does the VISUAL.html dashboard surface the most important information at a glance?",
            "- Are trends and changes highlighted, or is it just current-state?",
            "- Could the visualization be improved with better charts, groupings, or alerts?",
            "",
            "### Reliability and edge cases",
            "- Are there failure modes that aren't handled (missing data, API errors, empty results)?",
            "- Does the automation gracefully handle first-run vs. subsequent runs?",
            "- Are file paths and assumptions correct?",
            "",
            "### Evolution and learning",
            "- Is the automation getting smarter over time, or producing the same generic output every run?",
            "- Could it learn from patterns in its own history (e.g., recurring issues, trending metrics)?",
            "- Are there thresholds or baselines it should be tracking and alerting on?",
            "",
            "## Step 3: Propose improvements",
            "",
            "Based on your analysis, propose specific changes. For each improvement:",
            "1. Explain **what** to change and **why**",
            "2. Show the concrete diff or new content",
            "3. Prioritize: which changes would have the biggest impact?",
            "",
            "Ask the user which improvements they want to apply, then make the changes.",
            "",
        ]
        .into_iter()
        .map(str::to_owned),
    );
    lines.extend(carried_files());
    lines.extend(
        [
            "## Important",
            "",
            "- Do NOT re-run the automation. This is an analysis and improvement session.",
            "- Focus on the highest-impact changes first.",
            "- Be specific -- show exact edits, not vague suggestions.",
            "- If the automation is already well-designed, say so and suggest only minor refinements.",
        ]
        .into_iter()
        .map(str::to_owned),
    );
    if let Some(focus) = focus.map(str::trim).filter(|f| !f.is_empty()) {
        lines.extend([
            String::new(),
            "## User focus area".into(),
            String::new(),
            format!("The user has asked you to focus on: {focus}"),
        ]);
    }
    format!(
        "<system-reminder>\n{}\n</system-reminder>\nReview and suggest improvements for the \"{name}\" automation.",
        lines.join("\n")
    )
}

/// The review session's launch (`l7o` with `titlePrefix: "Improve"`,
/// `tagType: "improve"`), from `daemon.run_automation`'s answer: the
/// automation's folder and name, no model (only Run now carries one).
pub fn review_spec(run: &AutomationRunSpec, automation_id: &str, name: &str, focus: Option<&str>) -> AutomationRunSpec {
    AutomationRunSpec {
        title: format!("[Improve] {name}"),
        prompt: review_prompt(name, automation_id, focus),
        cwd: run.cwd.clone(),
        model: None,
        session: json!({
            "blockOnMcpLoad": true,
            "sessionSource": {"platform": "automation", "automationId": automation_id, "computerId": ""},
            "tags": [{"name": "automation", "metadata": {
                "automationId": automation_id,
                "automationUuid": automation_id,
                "automationName": name,
                "type": "improve",
            }}],
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_follow_factorys_rule() {
        assert_eq!(slug("My Daily PR Summary", "x"), "my-daily-pr-summary");
        assert_eq!(slug("  Code Health!! ", "x"), "code-health");
        assert_eq!(slug("日本", "3f9a-77b2-cc"), "factory-automation-3f9a77b2");
    }

    #[test]
    fn the_setup_session_is_factorys_minus_its_web_links() {
        let setup = AutomationSetup {
            automation_id: "u-1".into(),
            name: "Code Health".into(),
            description: Some("One PR per run".into()),
            schedule: "0 6 * * 1-5".into(),
            prompt: "Repository: {{path or org/repo}}.".into(),
            working_directory: Some("C:/work/app".into()),
            model: Some("custom:m".into()),
            ..Default::default()
        };
        let spec = setup_spec(&setup, "C:/Users/me");
        assert_eq!(spec.title, "[Automation] Code Health");
        assert_eq!(spec.cwd, "C:/Users/me");
        assert_eq!(spec.session["tags"][0]["name"], "automation");
        assert_eq!(spec.session["tags"][0]["metadata"]["type"], "create");
        assert_eq!(spec.session["tags"][0]["metadata"]["automationSlug"], "code-health");
        let prompt = &spec.prompt;
        assert!(prompt.starts_with("<system-reminder>\nYou are helping the user create a new Factory automation called **\"Code Health\"**."));
        assert!(prompt.contains("~/.factory/automations/code-health/"));
        assert!(prompt.contains("workingDirectory: \"C:/work/app\""));
        assert!(prompt.contains("model: \"custom:m\""));
        assert!(prompt.contains("## Template variables (REQUIRED)"));
        assert!(prompt.contains("## Zeron look (REQUIRED)"));
        // The user's changes: no Factory web links, no Factory brand guide.
        assert!(!prompt.contains("Factory session:"));
        assert!(!prompt.contains("[View automation]"));
        assert!(!prompt.contains("#EE6018"));
        assert!(prompt.ends_with(
            "**What it should do:** Repository: {{path or org/repo}}."
        ));
        assert!(prompt.contains("</system-reminder>\nCreate an automation called \"Code Health\".\n\n**Trigger:** schedule\n\n**Schedule:** 0 6 * * 1-5"));
    }

    #[test]
    fn edit_with_session_reviews_in_the_automations_folder() {
        let run = AutomationRunSpec {
            title: "[Automation] Nightly".into(),
            prompt: String::new(),
            cwd: "C:/Users/me/.factory/automations/nightly".into(),
            model: Some("custom:m".into()),
            session: json!({}),
        };
        let spec = review_spec(&run, "u-1", "Nightly", Some("fewer false alarms"));
        assert_eq!(spec.title, "[Improve] Nightly");
        assert_eq!(spec.cwd, run.cwd);
        assert_eq!(spec.model, None);
        assert_eq!(spec.session["tags"][0]["metadata"]["type"], "improve");
        assert!(spec.prompt.contains("The user has asked you to focus on: fewer false alarms"));
        assert!(spec.prompt.ends_with("Review and suggest improvements for the \"Nightly\" automation."));
    }
}
