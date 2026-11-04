## Skills Documentation Reference

### What is a Skill?
A skill is a **directory** (e.g. `.factory/skills/my-skill/`) containing:
- `SKILL.md` or `skill.mdx` with YAML frontmatter and markdown instructions
- Optional supporting files (scripts, schemas, checklists)

### Skill File Format
Skills are defined in Markdown with YAML frontmatter:

```markdown
---
name: summarize-diff
description: Summarize the staged git diff in 3-5 bullets. Use when the user asks for a summary of pending changes.
---

# Summarize Diff

## Instructions

1. Run `git diff --staged`.
2. Summarize the changes in 3-5 bullets, focusing on user-visible behavior.
3. Call out any migrations, risky areas, or tests that should be run.
```

Key frontmatter fields: `name` and `description` help Droids discover and use the skill.

### Writing effective `description` values
The frontmatter `description` is used for Skill discovery/selection. Keep it concise and focused on **what the Skill does** and **when to use it**.

- Write in **third person**.
- Include **triggers/contexts** (keywords a user might say).
- Keep it to **1–2 sentences**.
- Do **not** put step-by-step procedures, checklists, or arrow sequences in `description`. Put those in the SKILL.md body under **Instructions**.

Good:
`description: Investigate production errors from logs and stack traces. Use when the user reports incidents, exceptions, or elevated error rates.`

Bad:
`description: Debug prod error → minimal fix → verification.`

### Where Skills Live
| Scope | Location | Purpose |
|-------|----------|---------|
| **Project** | `<repo>/.factory/skills/<skill-name>/SKILL.md` | Repo-specific, shared with teammates via git |
| **Personal** | `~/.factory/skills/<skill-name>/SKILL.md` | Private skills that follow you across projects |

### Skill Directory Contents
A skill directory can contain:
- `SKILL.md` - Workflow instructions (required)
- Scripts (`*.sh`, `*.py`) - Automation (can be the core of the skill)
- Environment setup (`requirements.txt`, `.env.template`, etc.) - Dependencies and configuration
- `schemas/` - JSON/YAML schemas for structured inputs
- `checklists.md` - Validation or rollout checklists
- `references.md` - Links to types, APIs, modules in your codebase

### Best Practices

**Keep each skill narrow and outcome-focused**
Design skills around a single responsibility (e.g., "implement a typed React UI for an existing endpoint"), not "build the whole feature". Define a crisp success criterion: what artifacts should exist when the skill finishes. Prefer several small skills composed by a Droid over one giant "do everything" skill.

**Make inputs explicit and structured**
Document required inputs: repo path, services involved, APIs, schemas, feature flag names, etc. Use structured fields (JSON snippets, bullet lists, tables) instead of long prose. For security-sensitive workflows, include explicit "never do" constraints.

**Encode team conventions and guardrails**
Bake in your testing, observability, and rollout requirements so the skill always follows them. Reference your existing AGENTS.md, runbooks, and design docs instead of inlining everything. Require proof artifacts: tests, screenshots, log queries, or links to dashboards.

**Design for enterprise constraints**
Assume large monorepos, multiple services, and layered approvals. Be explicit about which directories Droids may touch, which languages/frameworks are in-bounds. Include guidance for cross-team dependencies.

**Make skills composable**
Prefer idempotent skills: safe to rerun on the same branch/PR. Design skills to produce machine-parseable output where possible. Keep skills stateless beyond the current branch.

**Operate with verification and safety**
Always include a "Verification" section that lists commands Droids must run before completing. Call out fallbacks when verification fails. For production-adjacent skills, require that Droids open PRs but never merge without human review.