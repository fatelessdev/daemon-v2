---
name: software-factory-write-spec
description: Use after completing a Software Factory investigation and before drafting its review specification. Returns exactly an outcome title, zero to two chips, What happened, Proposal, and Full Specification.
user-invocable: false
---

# Software Factory Write Spec

Write one complete, grounded specification for a single Software Factory change, from what this session already holds: the change description, investigation findings, reproduction results or the machine evidence that made one unnecessary, any prior specification, and reviewer feedback.

## Who reads it

Two readers, with opposite needs:

1. **The reviewer** decides from the title, chips, `What happened`, and `Proposal` alone, in about five seconds. They need to know what is happening now, why it matters, and what changes if they approve. Every word that does not serve that decision costs them attention.
2. **The implementation worker** builds from `Full Specification` without repeating the investigation. Anything it would have to rediscover is a gap.

Most of what follows is one of these two needs applied to a specific choice.

## Output contract

Return Markdown in exactly this order, and nothing else: no worksheet, analysis, scores, JSON, commentary, or routine `Your decision` section.

```md
# <outcome-focused proposal title>

`<optional chip>` `<optional second chip>`

## What happened

<one cohesive paragraph>

## Proposal

<one cohesive paragraph>

## Full Specification

<implementation-ready technical specification>
```

| Field              | Limit                                                                       |
| ------------------ | --------------------------------------------------------------------------- |
| Title              | Outcome-focused plain text, 4 to 10 words                                   |
| Chips              | Zero to two factual labels, 1 to 3 words each; omit the line when none help |
| What happened      | One paragraph, 2 to 3 sentences                                             |
| Proposal           | One paragraph, 2 to 3 sentences                                             |
| Full Specification | Focused, implementation-ready detail for one concrete proposal              |

The combined `What happened` and `Proposal` copy must contain 60 to 90 words, and each sentence in them no more than 30 words. These limits exist because the review card has room for a glance, not a read. Count after your final rewrite, and when over, cut implementation detail and secondary evidence before context or consequence.

If required grounding is still missing after a genuine investigation, do not write a specification. Tell the investigation worker which facts are missing so it reports the activity as failed or canceled instead of requesting review. Its failure reason is shown on the task, so it should say in one or two plain sentences what is missing and what a person must supply, without the list, commit SHAs, branch names, or paths.

## Principles

### Claim only what the investigation established

A reviewer approves on trust, and the worker implements whatever the spec says, so an invented detail becomes shipped behavior. State observed behavior, verified causes, exact product labels, and the investigation's recommended change, restated simply if that preserves the meaning. Do not add scope, safeguards, UI names, user intent, or consequences the evidence does not show. Keep uncertainty visible: `The investigation suggests...` is honest; turning an inference into a fact is not.

Use visible UI copy with its exact capitalization only when the evidence shows it; a code component name is not a product label.

### Give a new reader the context first

The reviewer may never have seen this feature. The first sentence of `What happened` says where or when the behavior occurs.

> Weak: "Run as" displays None.
>
> Strong: When you create an automation and choose **Run as me**, the setup screen incorrectly shows **Run as: None**.

For workflow, race, retry, and cancellation problems, tell events in the order they happen: initial state, later event, wrong behavior, consequence. When two similar things are involved, name them (the first run, the failed check) so no `it` or `this` can point at either.

### Make the proposal answer the problem

`Proposal` mirrors `What happened`: if the problem is "a second empty run cancels the active investigation", the proposal is "let the second run exit without changing the first investigation", not an internal mechanism. Use the investigation's recommended approach, in words a product reviewer would recognize; include code terms only when scope, risk, or compatibility depends on them. For dependency or security changes, name the package, current and patched versions, and the risk.

Name every condition and response explicitly. "Show role-appropriate guidance" leaves the reviewer guessing what they are approving; say what each audience sees:

> Add a **Connect Slack** button for Managers and Owners. For Members, replace the button with "Ask a Manager or Owner to connect Slack." If the integration has no channels, show "Invite `@Factory` in Slack."

### Write paragraphs, not fragments or run-ons

Each short section is a paragraph of 2 to 3 complete sentences, each carrying one idea: context, behavior, consequence for `What happened`; primary change, then any distinct fallback or compatibility rule, for `Proposal`. Sentence-per-line fragments read as a list; one sentence chained with `and`, `while`, and `so` reads as a wall.

> When a pull request check fails, CI Medic starts an investigation. If a later check passes, CI Medic starts a second run with nothing to investigate. The empty second run then cancels the active investigation.

### Spend the short sections on the decision

A number, version, or warning belongs in the short sections only when it changes whether to approve ("a sound hook fired 22 times instead of once", "4.1.1 is vulnerable; 4.3.0 fixes it"). Identifiers, file paths, timestamps, module lists, and commands go in `Full Specification`.

The title names the approved outcome, not the ticket: "Keep the second CI Medic run from canceling the first", not "CI Medic cancellation". No ticket or activity ids, no unexplained acronyms. A chip earns its place only if it helps the reviewer classify the change at a glance (`CLI`, `BEHAVIOR CHANGE`, `DEPENDENCY`, `HIGH SEVERITY`).

### Give the worker a buildable spec and a way to prove it

`Full Specification` presents one concrete proposal, with no unresolved alternatives; if a decision genuinely needs the reviewer, state one concise open question. Include minimal code only where it clarifies. For a bug fix, include the reproduction and its output, or the machine evidence that made reproduction unnecessary.

Say how the implementation will show the change works, at the layer where the behavior lives: the reproduction rerun and passing, the CLI command or UI flow exercised, the API call made. Name the repository's own testing guidance or harness when the investigation found it. A plan whose only proof is unit tests, for behavior that crosses a process, network, or UI boundary, tells the worker to prove the wrong thing.

The full specification must never contradict the short sections.

## Before returning

Reread the draft as the reviewer, then as the worker. Rewrite anything that fails either reading: an unsupported claim or term, lost or strengthened uncertainty, missing context or consequence, an ambiguous reference, a proposal that does not answer the problem, more than one proposal, a limit from the output contract broken, or a full specification that disagrees with the summary.
