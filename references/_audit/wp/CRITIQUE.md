You are the second senior reviewer of a finished audit. Opus 5.5 wrote `_audit/SYNTHESIS.md` from the explorer reports (`_audit/reports/WPn-*.md`), reviews (`_audit/reports/R-WPn-*.md`) and follow-ups (`_audit/reports/FU-WPn-*.md`). Context and evidence rules are in `_audit/brief.md`. This is read-only.

Critique the synthesis. Specifically:

1. **Dropped items.** Anything a review marked adopt/adapt with high or medium value that the synthesis omits or buries. Cite the report and row.
2. **Wrong or overstated claims.** Any synthesis row whose evidence, size or decision disagrees with the reviews or with the code. Open the cited `zeron/` lines for the rows in sections 1 and 2.
3. **Ranking.** Is the High/Medium split right for a Windows user running coding agents? Name moves with reasons.
4. **Thin-fork fit.** The user maintains a thin fork that merges zeron upstream often. Flag recommendations whose fork cost is understated, and any that should be upstream PRs but are not marked so.
5. **The proposed order of work** (section 6, item 5): agree or propose a better order, with reasons.

Report on stdout, nothing else:

```markdown
## Critique of SYNTHESIS — <your model name>

### Must fix
1. <issue> — <evidence> — <proposed edit>

### Should consider
1. …

### Order of work
<agree/disagree and your order>

### What the synthesis gets right
<brief>
```
