---
name: recommend-software-factory-workstreams
description: Research the user's repositories and connected sources read-only, then recommend up to three ongoing Software Factory workstream goals and ask which to create. Use when the user asks for workstream suggestions or recommendations, or asks what workstreams are before choosing a goal.
---

# Recommend Software Factory Workstreams

Use this skill before a creation interview when the user has not brought a goal: they want suggestions, or they want to understand workstreams first. It ends with the user choosing a goal (or declining). It never creates anything.

## Explaining workstreams

When the user asks what workstreams are, use the `software-factory` skill's Overview diagram explanation, with the exact labels Integrations, Intake, Signals, Triage, Changes, Worker, PRs, and Steward. Do not assume a hypothetical example is the user's goal. Then ask the goal-choice question below, offering a small set of concrete goals such as monitoring Slack bug reports, implementing Linear tickets labelled `#factory`, or researching the codebase.

## Recommend ongoing goals, not individual changes

Each candidate must describe a recurring source or trigger, a bounded repository or product scope, a repeated action, and an intended outcome. Completing one issue, fix, or PR must not finish the recommended goal. A discovered bug or failing test is supporting evidence, not itself a workstream recommendation.

Research the available repositories, repository instructions, connected sources, and existing workstreams read-only before recommending. Also look at the user's recent work before choosing candidates: recent commits and recently updated branches in the checked-out repositories (`git log` over roughly the last month, `git for-each-ref --sort=-committerdate refs/heads refs/remotes`), and recent or open pull requests through the authenticated provider CLI where one is available. Attribute activity to the user only when their identity is known from the session or git author data; otherwise treat recent repository activity as the proxy and say so. Prefer candidates that cover the areas this activity touches, and keep them ongoing goals. Explain briefly what evidence supports each candidate and flag overlap (via `detect-overlapping-workstreams`) or missing access. Do not imply that an unverified source or connector is available. Do not turn one isolated finding into an invented pattern. Never create a channel, ticket, PR, or other external artifact to test whether a source exists.

Examples of the right level, only when supported by the research:

- Monitor new GitHub bug issues in the chosen repository, triage actionable reports, and implement fixes as reviewable PRs.
- Monitor Linear tickets labelled `#factory` for the chosen team and repositories, clarify actionable requests, and implement them as reviewable PRs.
- Monitor recurring CI failures in the chosen repository, investigate regressions and flaky tests, and propose reliability fixes.

"Fix the login bug", "repair this failing test", and "open a PR for this issue" are individual changes, not workstream goals. They can illustrate work a recurring goal would handle. Do not silently broaden a user's explicitly requested one-off task into an ongoing job.

## Ask for a choice

After a concise evidence summary, call AskUser in the same turn with **"Which workstream would you like to create?"** Offer at most three candidates with short, distinguishable goal labels, plus **Not now**; the user can supply a custom goal or ask for more research in their own answer. A prose question or candidate list is not a substitute for AskUser. If access or evidence is too thin to recommend anything, explain the limitation and use AskUser to choose which repository or source to inspect, rather than inventing candidates.

The choice selects the goal for the creation interview in `create-software-factory-workstream`. It does not approve a proposal, create a workstream, authorize a test run or PR, or activate anything. When the user picks a goal, acknowledge the research already done and continue with that skill's interview without repeating it.
