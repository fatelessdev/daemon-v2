---
name: handoff-to-droid-computer
description: Use before continuing this session's task on a remote droid computer (launching a subagent with the Task tool's machine_name, or moving work to another machine). Produces a self-contained prompt that lets a fresh droid resume exactly where you left off.
---

# Handoff to Droid Computer

Produce one self-contained handoff prompt that lets a fresh droid on a remote
machine resume this task exactly. That droid has none of this session's context,
so the prompt must carry everything it needs.

## What to Collect

Run the commands and record real values, not descriptions.

First, locate the repository the task is about.

{{LOCATE_REPOSITORY}}

Run the git commands below from that repository and record its path as the working directory. If none is found, ask the user for the repository path, or record that the task has no repository.

1. **Repo and git state**: repo name + remote URL (`git remote -v`; redact any credentials embedded in the URL, e.g. `https://<token>@...`), current branch (`git branch --show-current`), latest commit with full SHA (`git rev-parse HEAD`, `git log -1 --oneline`), and push/dirty state (`git status -sb`).
2. **Uncommitted and untracked content**: staged/unstaged diffs (`git diff`, `git diff --staged`) plus any untracked or git-ignored files the task depends on that a clean clone would NOT have (config, fixtures, scratch files). Inline small text files verbatim; for large ones, give the path and how to regenerate them. Never inline credential-bearing files (`.env*`, key/token files) even if untracked or ignored; name them and note the user must recreate them on the remote machine.
3. **Environment variables**: vars the task relies on (build/test config, feature flags, service endpoints, `FACTORY_*`, tool-specific). List names and safe values. Never paste secrets, tokens, or keys; name them and note the user must supply them on the remote machine.
4. **Setup steps (only if non-standard)**: if reaching the same state needs more than clone + checkout + install (bootstrap, specific tool/runtime versions, local services, symlinks, non-default working dir), give exact steps. Otherwise say setup is standard.
5. **Full summary**: everything that has happened so far, including the user's intent, the flow of messages, and what the assistant has done (files changed, decisions made, approaches tried and rejected, current blockers). If a compaction summary exists, copy it near-verbatim as the backbone and add what came after it. If none exists, write one yourself covering the same ground as a compaction summary (see the structure under "Full Summary" below).

## The Handoff Prompt

This is the subagent's prompt: pass it directly when you launch the subagent on
the cloud computer; do not write it to a file. Favor completeness over brevity.
Use this structure:

```markdown
# Task Handoff

## Repository & Git State

- Repo: <name> (<remote url>)
- Branch: <branch>
- Latest commit: <full sha> "<subject>"
- Working tree: <clean | uncommitted/untracked changes that matter>
- Push state: <pushed | N commits ahead of origin/branch | needs push>

## Uncommitted & Untracked Content

<Diffs and any files a clean clone lacks. Inline small text files; for large
ones, give paths and how to regenerate them. Never inline credential-bearing
files (`.env*`, key/token files); name them instead.>

## Environment Variables

<Names and safe values. Flag secrets the user must supply; never paste them.>

## Setup Steps

<"Standard: clone + checkout + install" if standard. Otherwise exact steps:
runtime/tool versions, bootstrap, local services, .env files.>

## Full Summary

<Near-verbatim compaction summary if present, plus everything after it. If there
is no compaction summary, write one covering the same ground, using bulleted
lists where helpful:

1. Chronological play-by-play: every significant turn in order (user messages,
   assistant replies, tool/actions), using arrows to show flow.
2. Primary request and intent: what this session was created for.
3. Approach: how the assistant approached the problem.
4. Key technical work done so far.
5. Questions and clarifications exchanged with the user.
6. Files and code sections: important created/updated files, each with its full
   path and a short description of what changed.
7. Error resolution: errors hit and how they were (or will be) resolved.
8. Pending tasks: outstanding to-dos.
9. Current work: the active task, including the user's latest message.>

## Next Steps

<The precise next action(s) the remote droid should take.>
```

## Rules

- Never invent git state. If a command fails or the tree is dirty in a way that affects continuation, say so.
- Do not omit context to save space; the remote droid cannot ask you to clarify later.
- Never include secrets, tokens, or credentials. Redact credentials embedded in remote URLs (e.g. `https://<token>@...`) and never inline credential-bearing files (`.env*`, key/token files), even when untracked or ignored.
