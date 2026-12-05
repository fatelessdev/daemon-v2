---
name: word-document
description: Create or change Word documents (.docx), such as reports, letters, proposals or printable docs. Use when the user asks for a Word document, or to change or fill in an existing .docx.
---

# Authoring Word documents

When the user wants a Word document, author it as a **JSON Word document
spec**, then convert the finished spec into a real `.docx`. Do not leave the
user with only the internal JSON source.

The spec is pure data (no scripts, no remote resources), which keeps generation
safe. Factory validates it and shows it inline as a Word preview while you
iterate.

## Changing an existing file

When the user asks to change or fill in an existing `.docx`, skip the spec
and conversion steps below and work on the user's file.

{{EDIT_EXISTING_FILE}}

For a document:

- Edit it with python-docx, which keeps the formatting and styles of the
  parts it does not change.
- After saving, reopen it and check that the text you changed is there and
  the rest of the document is unchanged.

## How to produce the document

1. Write **one** file under `tmp/` in the user's current working directory
   (`$PWD`) whose name ends in `.docx.json`, for example
   `tmp/report.docx.json` or `tmp/proposal.docx.json`. The user only ever sees
   it as a Word file (for example, `report.docx`); the `.json` is an internal
   detail.
2. Use a relative path under `$PWD` and create the `tmp/` directory if needed.
   Do not write it to absolute `/tmp`, `/repo`, a delegated worktree, or any
   path outside the current working directory unless the user explicitly asks
   for that path.
3. The file is a single JSON document matching the schema below.
4. Iterate on and validate the JSON source under `tmp/`.
5. When the document is complete, create a temporary conversion script under
   `tmp/` that reads the spec and writes the real Word file to `outputs/` using
   the `docx` library (for example, `tmp/report.docx.json` becomes
   `outputs/report.docx`). If the library is unavailable, install it under
   `tmp/` rather than changing the user's project dependencies.
6. Run the script and verify that the `.docx` is non-empty, is a valid Office
   ZIP package, and contains the expected document content. Fix the source or
   script and rerun it if needed.
7. Remove the temporary conversion script after successful verification.

## What to tell the user

Talk about it as a **Word document**. For a new document, link the finished
`outputs/*.docx` path; for a changed one, link the path you saved it to. Never
mention JSON, the conversion script, or the spec format.

## Document schema

The top level is:

```jsonc
{
  "title": "Quarterly Report",
  "metadata": {
    "title": "Quarterly Report",
    "subject": "Q3 performance",
    "creator": "Factory Droid",
    "description": "Executive report",
    "keywords": "quarterly,report",
  },
  "page": {
    "orientation": "portrait", // "portrait" | "landscape"
    "margins": { "top": 1, "right": 1, "bottom": 1, "left": 1 }, // inches
  },
  "sections": [
    {
      "children": [
        { "type": "heading", "level": 1, "text": "Quarterly Report" },
        { "type": "paragraph", "text": "Executive summary..." },
      ],
    },
  ],
}
```

Each section can override `page` and must contain 1 or more blocks. Supported
blocks are `heading`, `paragraph`, `table`, `image`, and `pageBreak`.

### Page breaks

For multi-page documents, insert explicit page breaks between intended pages.
The browser preview honors manual page breaks, but it does not infer page breaks
from rendered height like Word or Pages does.

```json
{ "type": "pageBreak" }
```

### Paragraphs and headings

Use `text` for simple content or `runs` for rich inline content:

```jsonc
{
  "type": "paragraph",
  "alignment": "left", // "left" | "center" | "right" | "justified"
  "runs": [
    { "text": "Bold lead: ", "bold": true },
    { "text": "supporting text" },
    { "text": "Factory", "hyperlink": "https://factory.ai", "underline": true },
  ],
}
```

Rich text runs support `text`, `bold`, `italic`, `underline`, `color`
(`#RRGGBB`), `size` (points), `break`, and `hyperlink` (`http`, `https`, or
`mailto`).

Use `heading` levels 1 through 6:

```json
{ "type": "heading", "level": 2, "text": "Findings" }
```

### Lists

Use paragraph `list` for bullets and numbered lists:

```json
{ "type": "paragraph", "text": "First action", "list": { "type": "numbered" } }
{ "type": "paragraph", "text": "Nested bullet", "list": { "type": "bullet", "level": 1 } }
```

### Tables

Tables must be rectangular (every row has the same number of cells).

```jsonc
{
  "type": "table",
  "widthPercent": 100,
  "rows": [
    [
      { "text": "Metric", "shading": "#EEF2FF" },
      { "text": "Value", "shading": "#EEF2FF" },
    ],
    [{ "text": "Revenue" }, { "text": "$1.2M" }],
  ],
}
```

Cells support either `text` or `paragraphs`, plus optional `shading`.

### Images

Images must be embedded base64 data URIs. Never reference remote URLs or local
file paths for images.

```jsonc
{
  "type": "image",
  "data": "data:image/png;base64,...",
  "width": 480,
  "height": 240,
  "altText": "Chart showing revenue growth",
}
```

Supported image types are PNG, JPEG, GIF, and BMP.

## Limits

- Up to 20 sections.
- Up to 1,000 blocks per section.
- Up to 200 runs per paragraph.
- Up to 200 table rows and 20 table columns.
- Up to 10 MB per embedded image.
- Unknown keys are rejected.

## Minimal example (`report.docx.json`)

```json
{
  "title": "Project Update",
  "metadata": { "creator": "Factory Droid" },
  "sections": [
    {
      "children": [
        { "type": "heading", "level": 1, "text": "Project Update" },
        {
          "type": "paragraph",
          "runs": [
            { "text": "Status: ", "bold": true },
            { "text": "On track", "color": "#0F7B0F" }
          ]
        },
        { "type": "heading", "level": 2, "text": "Next steps" },
        {
          "type": "paragraph",
          "text": "Finalize stakeholder review",
          "list": { "type": "numbered" }
        }
      ]
    }
  ]
}
```
