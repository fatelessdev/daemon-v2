---
name: excel
description: Create or change Excel workbooks (.xlsx), such as reports, budgets or any "export to Excel" deliverable. Use when the user asks for a spreadsheet, or to change or fill in an existing .xlsx.
---

# Authoring Excel spreadsheets

When the user wants an Excel file, author it as a **JSON workbook spec**, then
convert the finished spec into a real `.xlsx`. Do not leave the user with only
the internal JSON source.

The spec is pure data (no scripts, no remote resources), which keeps
generation safe. Factory validates it and shows it inline as a spreadsheet
grid with sheet tabs while you iterate.

## Changing an existing file

When the user asks to change or fill in an existing `.xlsx`, skip the spec
and conversion steps below and work on the user's file.

{{EDIT_EXISTING_FILE}}

For a workbook:

- Edit it with openpyxl or ExcelJS. Both drop parts they do not model. A
  `.xlsx` is a zip, so list its entries first. If it has `xl/drawings/`,
  `xl/charts/` or `xl/pivotTables/`, save the result next to the original as
  `<name>-edited.xlsx` instead, and tell the user what the library would drop.
- Set the workbook to recalculate when it is opened (openpyxl:
  `wb.calculation.fullCalcOnLoad = True`; ExcelJS:
  `workbook.calcProperties.fullCalcOnLoad = true`).
- After saving, reopen the file and check the cells and formulas you changed:
  each formula refers to the right cells. Neither library computes formulas
  (openpyxl saves them without results, and ExcelJS keeps the old ones), so
  tell the user the values recompute when the file is opened.

## How to produce the workbook

1. Write **one** file under `tmp/` in the user's current working directory
   (`$PWD`) whose name ends in `.xlsx.json`, for example
   `tmp/budget.xlsx.json` or `tmp/q3-report.xlsx.json`. The user only ever
   sees it as an Excel file (e.g. `budget.xlsx`); the `.json` is an internal
   detail.
2. Use a relative path under `$PWD` and create the `tmp/` directory if needed.
   Do not write it to absolute `/tmp`, `/repo`, a delegated worktree, or any
   path outside the current working directory unless the user explicitly asks
   for that path.
3. The file is a single JSON document matching the schema below.
4. Iterate on and validate the JSON source under `tmp/`.
5. When the workbook is complete, create a temporary conversion script under
   `tmp/` that reads the spec and writes the real workbook to `outputs/` using
   ExcelJS (for example, `tmp/budget.xlsx.json` becomes
   `outputs/budget.xlsx`). If ExcelJS is unavailable, install the pinned
   version under `tmp/` rather than changing the user's project dependencies:
   `npm install --prefix tmp --ignore-scripts exceljs@4.4.0`.
6. Run the script and verify that the `.xlsx` is non-empty and can be reopened
   with a workbook parser. Fix the source or script and rerun it if needed.
7. Remove the temporary conversion script after successful verification.

## What to tell the user

Talk about it as an **Excel file**. For a new workbook, link the finished
`outputs/*.xlsx` path; for a changed one, link the path you saved it to. Never
mention JSON, the conversion script, or the spec format.

## Workbook schema (these rules are enforced — stay within them)

The top level is `{ "sheets": [...] }` with 1–20 sheets. Each sheet:

```jsonc
{
  "name": "Budget",          // required; unique, ≤31 chars, no : \ / ? * [ ]
  "rows": [[...], [...]],    // required; array of rows, each an array of cells
  "columns": [{ "width": 18 }, {}], // optional; widths in Excel character units (1–255)
  "merges": ["A1:C1"],       // optional; A1-style ranges, must not overlap
  "freezeRows": 1,           // optional; header rows kept frozen when scrolling
  "conditionalFormats": [...] // optional; live formatting rules, see below
}
```

Each cell is either a plain value (`"text"`, `123.45`, `true`, or `null` for
an empty cell) or an object:

```jsonc
{
  "value": 1250.5, // string | number | boolean (null = empty cell, styling kept)
  "type": "date", // only with a string ISO value ("2026-06-10" or "2026-06-10T14:30", treated as UTC)
  "formula": "SUM(B2:B9)", // Excel formula WITHOUT the leading "=" (do not combine with "value")
  "result": 10040, // precomputed formula result, shown in the preview
  "numFmt": "$#,##0.00", // Excel number format ("0.0%", "#,##0", "$#,##0.00", ...)
  "bold": true,
  "italic": false,
  "color": "#1A1A2E", // font color, #RRGGBB
  "fill": "#EEF2FF", // background fill, #RRGGBB
  "align": "center", // "left" | "center" | "right"
}
```

### Conditional formatting

Each sheet may have a `conditionalFormats` array (≤50 entries, ≤10 rules
each). Every entry targets one A1-style cell or range and lists rules in
priority order — when rules conflict, earlier rules win. Rules stay **live**
in the downloaded file: Excel re-evaluates them as the user edits values.

```jsonc
"conditionalFormats": [
  { "ref": "B2:B13", "rules": [
    // numeric comparison; operator: "equal" | "greaterThan" | "lessThan" | "between"
    // (1 number in "values", or 2 for "between")
    { "type": "cellIs", "operator": "greaterThan", "values": [100], "style": { "fill": "#FFC7CE", "color": "#9C0006", "bold": true } },
    // 2- or 3-color heatmap across the range (min → mid → max)
    { "type": "colorScale", "colors": ["#F8696B", "#FFEB84", "#63BE7B"] },
    // in-cell bar sized to the value, like a mini bar chart
    { "type": "dataBar", "color": "#638EC6" },
    // text matching; operator: "containsText" | "containsBlanks" | "notContainsBlanks"
    // ("text" required for containsText, ≤256 chars, forbidden for the blank operators)
    { "type": "containsText", "operator": "containsText", "text": "OK", "style": { "fill": "#C6EFCE" } },
    // top/bottom N items, or N percent with "percent": true
    { "type": "top10", "rank": 10, "percent": false, "bottom": false, "style": { "bold": true } },
    // above (or below, with "aboveAverage": false) the range's average
    { "type": "aboveAverage", "aboveAverage": true, "style": { "fill": "#FFEB9C" } },
    // any Excel formula (no leading "="); evaluated by Excel in the download,
    // not shown in the inline preview — prefer the typed rules above
    { "type": "expression", "formula": "MOD(ROW(),2)=0", "style": { "fill": "#F2F2F2" } }
  ] }
]
```

`style` accepts `fill`, `color` (both `#RRGGBB`), `bold`, and `italic`.

Prefer conditional formatting over hand-baked static fills whenever the
formatting encodes the **data** — thresholds (`cellIs`), heatmaps
(`colorScale`), in-cell bars (`dataBar`), outliers (`top10`,
`aboveAverage`) — so the workbook updates itself when values change. Use
static `fill`/`bold` on cells only for fixed structure like header rows.

Limits: at most 10,000 rows per sheet, 256 columns per row, and 200,000 cells
total. Charts, pivot tables, and images are **not** supported — present such
analysis as additional sheets of data instead.

## How to design good spreadsheets

- Give every sheet a bold, filled header row and set `"freezeRows": 1`.
- Set `columns` widths so content is readable (text ~12–30, numbers ~10–14).
- Use `numFmt` for money, percentages, and large numbers — never bake
  formatting into strings (write `1250.5` with `"$#,##0.00"`, not `"$1,250.50"`).
- Use formulas for totals and derived values, and always include `result` so
  the preview shows the computed number.
- Use `conditionalFormats` to make key numbers stand out — flag values over
  budget with `cellIs`, heatmap a metric column with `colorScale`, add
  `dataBar` to magnitude columns.
- Split unrelated data across multiple sheets rather than one crowded sheet.

## Minimal example (`budget.xlsx.json`)

```json
{
  "sheets": [
    {
      "name": "Budget",
      "freezeRows": 1,
      "columns": [{ "width": 24 }, { "width": 14 }, { "width": 14 }],
      "rows": [
        [
          { "value": "Item", "bold": true, "fill": "#EEF2FF" },
          {
            "value": "Quantity",
            "bold": true,
            "fill": "#EEF2FF",
            "align": "right"
          },
          { "value": "Cost", "bold": true, "fill": "#EEF2FF", "align": "right" }
        ],
        ["Laptops", 4, { "value": 5196, "numFmt": "$#,##0.00" }],
        ["Monitors", 8, { "value": 2392, "numFmt": "$#,##0.00" }],
        [
          { "value": "Total", "bold": true },
          null,
          {
            "formula": "SUM(C2:C3)",
            "result": 7588,
            "numFmt": "$#,##0.00",
            "bold": true
          }
        ]
      ]
    }
  ]
}
```
