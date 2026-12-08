#!/bin/bash
# judge.sh <task> <blind-diff>: one blinded judgement, JSON on stdout.
E=$HOME/Projects/daemon-eval; d=$(mktemp -d)
{ cat <<P
You are grading one developer's change against a specification. You see only the diff. Grade strictly and independently.

## Specification
$(cat $E/spec-$1.md)

## Score three criteria, each 0, 0.5 or 1
- j1 fidelity: does the change do what the request and Factory's behaviour ask, including the parts a quick test would miss (e.g. both record kinds, robust parsing, every default named)?
- j2 cleanliness: no collateral edits beyond the request, nothing broken, no debug leftovers, code fits the surrounding style.
- j3 deviation record: a correct, complete row in references/factory-deviations.md for the difference from Factory (0 if missing).

Reply with one JSON object and nothing else: {"j1": n, "j2": n, "j3": n, "notes": "<two sentences>"}

## The diff
\`\`\`diff
$(head -c 120000 $2)
\`\`\`
P
} > $d/prompt.txt
cd $d && claude -p --model sonnet --effort high --output-format text --disallowedTools Bash Read Edit Write Glob Grep WebFetch WebSearch Task < prompt.txt
