# Review brief: judge an explorer's difference report

Read `_audit/brief.md` first for context. A cheaper explorer model has already
inventoried your work package and written the report named in your prompt.
Your job is **judgment**, not re-exploration: spend your reading on the lines
that decide a verdict.

This is a read-only review. Read, search and use `git log`/`git show`; leave
every file as it is, and skip builds, tests and running the apps.

## Steps

1. **Verify.** For every finding valued high or medium, open the cited lines
   in both repositories and mark it:
   - `CONFIRMED`: the evidence says what the report says.
   - `CORRECTED`: partly right; give the corrected claim and its evidence.
   - `REFUTED`: wrong (e.g. zeron does have it); give the evidence.
   Done when every high and medium finding carries a mark.
2. **Gaps.** Using the report's Coverage table and the work package's starting
   modules (`_audit/wp/<WP>.md`), skim the modules the explorer read partially
   or not at all, and any mechanism the area obviously needs but the report
   never mentions. Add what it missed as `MISSED` findings with evidence.
   Done when every starting module is either covered by the explorer or
   skimmed by you.
3. **Judge.** For every confirmed, corrected or missed item where zeron lacks
   it or is weaker, decide what zeron should do:
   - `adopt`: take the donor's design largely as is.
   - `adapt`: take the idea, change the design (say how).
   - `skip`: not worth it for zeron (say why).
   Give a rough size (S: days, M: a week or two, L: more) and the zeron files
   it would touch. For architecture items, say which design is better and the
   concrete reason (latency, memory bound, correctness, failure handling).
4. **Follow-ups.** List precise questions an explorer should answer before a
   decision can be made (e.g. "Does waku's frame budget adapt to the display's
   refresh rate? Read `waku/src/app/streaming.rs` around the budget constant
   and its callers.").

## Report format (stdout, nothing else)

```markdown
## Review of <WP> — <your model name>

### Verified findings

| # | Title | Mark | Corrected claim / evidence | Decision | Size | Zeron files |
| --- | --- | --- | --- | --- | --- | --- |

### Missed by the explorer

#### M1. <title>
- **Donor does:** … Evidence: `path:line`
- **Zeron does:** … Evidence: `path:line` or the searches that found nothing
- **Decision:** adopt | adapt | skip — <why>; size; zeron files

### Architecture judgments

One paragraph per architecture item: both mechanisms in brief, which is
better and why, and what zeron should change.

### Follow-ups for an explorer

1. <question> — <where to look>

### Reviewer confidence

High | medium | low, and what limited it.
```
