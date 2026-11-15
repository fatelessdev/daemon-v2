Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`.

# Builder's references

What a builder learnt about code it had to call (zgx's `ds` components, the plugin SDK, the web view, how Zeron's own pages are laid out) and that the next builder will need again. **Builder's notes, not findings:** they say where things are and how to call them, never what Factory does or what Daemon should do. That is research, written by the Fable sessions in `findings/`.

## What a reference looks like

- **A map, not a copy.** Mostly where to look and what's there: "`ui/ds/data_table.luau:40-95`: the props; columns take `{key, label, width}`". Copy a signature only when it is short and it is the thing you call. Copied code goes stale; a pointer goes stale only when the file moves.
- **One file per topic.** Update the existing one; never add a second file beside it. Fragments from a build (a subagent's notes, scratch files) are merged into the topic's file, written for the next reader, not as a log.
- **Front matter, always:**

  ```
  ---
  title: zgx plugin UI reference
  kind: builder's notes (not a finding)
  checked: <full commit hash the file was last checked against>
  sources:
    - apps/zgx/ui/ds/
    - <every file or folder it describes>
  ---
  ```

## Keeping them fresh

`bun docs/zgx/reference/fresh.ts [--rev <branch>]` reads every Markdown file under `docs/zgx` that has this front matter, and lists the ones whose `sources` changed or disappeared since `checked`. The zgx code lives on the worktree branch, so check against it: `--rev claude/zgx-upstream-merge-349f10` (or whatever branch the code is on now).

Run it:

- **before a brief points at a reference** (fix what it lists first, or tell the subagent which parts to check);
- **after every upstream merge** (with AGENTS.md's overlap check);
- **at the end of each session.**

For each STALE file: read the changed sources, correct the reference in place, and set `checked` to the commit you checked against. If nothing in the reference was affected, just move `checked` forward. A builder who finds a reference wrong mid-build fixes it in the same change.

A reference nobody points at any more, or one whose topic was replaced, is deleted, not left to rot. Findings and other notes can take the same front matter, and then the same check covers them; add it to an old file when you next correct it.

## Who decides what's kept

A subagent proposes (its consolidated notes and what it deleted, in its report); the planning session decides on review and moves what's kept here.
