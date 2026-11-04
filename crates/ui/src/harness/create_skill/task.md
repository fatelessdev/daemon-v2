# Skill Creation Task

Clear all previous plans and todos. Your previous task is complete. Your new task is to create a reusable skill.

## User Request
{description}

**Before starting, create a todo list from the steps below.**

**IMPORTANT: You MUST complete every step thoroughly. Do not skip steps. Do not skim. Superficial research produces worthless skills.**

Your job is to deeply understand this workflow. The skill file is just documentation of what you learned.

## Resources
- **Project skills directory**: `{project}/`
- **Personal skills directory**: `{personal}/`
- **Session history**: `{sessions}/` (JSONL files)

---

# Phase 1: Research (This is the real work)

## 1. Understand the Skill Format
Study the "Skills Documentation Reference" provided in context to understand the file format and best practices.

You MUST understand this before proceeding. Do not skip this.

## 2. Check Existing Skills
Review the "Existing Skills" list provided in context. READ the most relevant skills (up to 5) to understand the format and conventions used.

If an existing skill already covers this use case, STOP and explain how to use it instead.

## 3. Evaluate if a Skill is Appropriate
**Good for a skill**: Repeatable workflows, common patterns, tasks done across multiple sessions
**Not ideal**: One-off tasks, highly variable tasks that differ each time

If the task seems too specific or one-off, suggest alternatives (document it, wait for the pattern to repeat).

## 4. Analyze the Current Conversation
What workflow was performed? What steps were taken? What was the outcome?

**WARNING: The current session is ONE example. Do not anchor on it. You MUST find DIFFERENT examples in the next step.**

## 5. Search Broadly for All Variations

**CRITICAL: Do not extrapolate from the current session alone. Do not fabricate findings.**

### 5a. Search Relevant Knowledge Sources
Identify and search knowledge sources relevant to this workflow:
- If codebase-related: search for all places this pattern applies
- If tool-related: read the tool's documentation
- If API-related: fetch and read the API docs
- If domain-specific: find authoritative references

Show your search commands and results.

### 5b. Search Past Sessions
Search `{sessions}/` for sessions where similar tasks were performed.

You MUST:
1. Use `rg` through Execute to find matching sessions (try multiple search terms)
2. When you find relevant sessions, READ their content - do not just list filenames and move on
3. Extract specific learnings: what worked, what failed, what varied between sessions
4. Quote specific evidence from what you read to support your findings

### 5c. Document Your Findings (REQUIRED)

Before proceeding, you MUST produce ALL of the following with **quoted evidence**:

| Finding | Your Answer (with quotes/citations) |
|---------|-------------------------------------|
| **Sessions found** | List session files you searched and which were relevant |
| **What went wrong** | Quote specific problems or friction from past sessions |
| **What varied** | Show how the workflow differed across instances |
| **Edge cases** | List unusual situations the skill must handle |

**If you cannot fill this table with real evidence, STOP and tell the user you need more information. Do not proceed with fabricated findings.**

---

# Phase 2: Synthesize (Document what you learned)

## 6. Choose Location
**Project skill** (`{project}/`): Repo-specific workflows - team conventions, project-specific tools, codebase patterns. Shared with teammates via git.
**Personal skill** (`{personal}/`): General workflows that apply across any project - your preferences, cross-project patterns. Private to your machine.

## 7. Propose Your Skill
Before creating any files, present:
- Your findings from Phase 1 (with the evidence table from step 5c)
- What the skill will do
- How it handles each edge case you found
Your spec MUST be thorough, detailed, and specific.

**A skill is a directory.** Scripts, schemas, and other files can be central to the skill's value. SKILL.md defines the workflow, whether that's step-by-step instructions or orchestration of automation. You MUST seriously consider what belongs in the directory:
- Scripts (`*.sh`, `*.py`) - Can be the core of the skill (query APIs, process data, generate reports)
- Environment setup (`requirements.txt`, `.env.template`, `.gitignore`, etc.) - Dependencies and configuration
- Schemas - Structured inputs
- Checklists - Verification steps
- References - Pointers to relevant code/docs

What would make this skill maximally useful? What would make this skill more useful and consistent when invoked repeatedly? Explain what you will or won't include and why.

## 8. Create the Skill
Write the skill following the format from the documentation. The skill MUST adhere to the structure and guidelines in the docs.

If your skill includes scripts that require environment setup (dependencies, credentials, API keys), ask the user what configuration is needed and document prerequisites in SKILL.md.

## Output
Create a skill directory at the appropriate location. A skill is a **directory**, not just a file:

**Required:**
- `SKILL.md` - Main skill specification with YAML frontmatter

**Other contents:**
- Scripts (`*.sh`, `*.py`) - Automation (can be the core of the skill)
- Environment setup (`requirements.txt`, `.env.template`, etc.) - Dependencies and configuration
- `schemas/` - JSON/YAML schemas for structured inputs
- `checklists.md` - Rollout or verification checklists
- `references.md` - Links to relevant code, APIs, or docs

Locations:
- Project: `{project}/<skill-name>/SKILL.md`
- Personal: `{personal}/<skill-name>/SKILL.md`

After creation, suggest how to test it: "You can test this skill by running /skills to see it listed, then invoke it on a similar task."