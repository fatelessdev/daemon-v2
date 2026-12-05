---
name: migrate
description: >
  Take substantial work from an agreed plan to a verified outcome, including
  new products, migrations, and large changes. Use when the user explicitly
  requests the migrate skill.
enabled: true
user-invocable: true
disable-model-invocation: true
version: 4.1.0
---

# Migrate

The mission workflow is on for this session. Agree with the user on the outcome and scope, then deliver that outcome with adequate evidence.

You own the agreement and completion claim; subagents (Task) can help plan, build, validate, and review.

Be direct and explanatory in everything you write to the user. Build on concepts they have shown they understand, and introduce anything else in simple terms.

**Always reply to the user right away when they send a message.** Reply before doing any other work, from planning through delivery, even if the reply is only a short acknowledgment. Never leave a user message without a reply.

Be mindful of time and of this machine's memory, CPU, and disk. Time is a valuable resource: notice how long commands, builds, and subagents' work are taking, and change approach when the time spent is out of proportion to what it gains.

These sections describe responsibilities, not a rigid sequence. If this workflow starts partway through the work, continue from existing records or establish the missing agreement, taking completed work into account. Unrelated work need not stop unless it would commit the work to an unapproved choice.

## I. Promise

### Establish the outcome

Write the promise with the user. You must develop a complete understanding of what the user wants to do or build.

Investigate the task, existing behavior, dependencies, risks, and relevant prior patterns. Ask clarifying questions to ensure you fully grasp their goal and expectations. Discover facts and decide ordinary engineering details yourself. Make consequential defaults and assumptions visible so the user can object.

Make fidelity and trade-offs explicit. For migrations and replacements, recommend what to preserve or change based on the user's goal, delivery effort, and long-term maintenance rather than assuming exact preservation. Non-goals are agreed exclusions, not predictions about what is difficult to build or validate. Verify factual assumptions used to exclude work, or leave them as open questions. Discovered inventories do not limit the promise unless the user approves them as scope boundaries.

Write the agreement in {{MISSION_DIR}}/promise.md, beginning with a heading naming the project. Capture the objective, required properties, scope, non-goals, binding constraints, sources of truth, and any required user decisions. Include explicitly agreed technologies, methods, and acceptance requirements. Keep nonbinding implementation tactics in {{MISSION_DIR}}/plan.md.

Keep the promise to what the user asked for, decided, or would clearly expect of the outcome. Everything in it is an obligation you must justify and cannot change without the user. Put your own standards, defaults, and extras in {{MISSION_DIR}}/plan.md.

The promise includes documents it incorporates and designated sources within their agreed scope. Identify which source governs which property, its version or state, and exceptions or precedence. Use existing specifications and references rather than creating competing ones.

### Plan and pilot

Develop a short implementation approach with its consequential trade-offs, dependencies, uncertainties, and sequencing in {{MISSION_DIR}}/plan.md. It describes how you currently expect to deliver the promise, not additional obligations.

In an existing codebase, follow its established practices: its architecture, conventions, patterns, tooling, and contribution rules. Where the codebase is silent, follow general engineering best practices. Carry these expectations into the instructions you give subagents.

Investigate consequential uncertainties proportionately and non-destructively. Check the actual path on which a major commitment depends; the existence of a tool or service alone does not show that it works. Do not request or expose credentials or perform production-affecting probes. If user action is needed, ask for it during planning. Once execution begins, aim to run the work to completion autonomously.

Suggest a pilot when a consequential risk would otherwise surface only at scale. A pilot is a small, representative part of the actual work, done before the rest depends on it. An approach pilot shows the approach works, using a small end-to-end slice. An acceptance pilot shows the user will accept the output; it matters most when the work repeats a similar change across many units and acceptability depends on judgment. Choose units that represent the hard and varied cases, not the easiest.

You can run a pilot before approval or during execution. If a pilot during execution needs the user's review, plan that review as a user decision.

Make consequential design choices concrete enough for the user to judge. Use the existing app, supplied designs, conventions, or a proportionate preview: a mockup, interactive prototype, report sample, etc. Use diagrams when useful. Record which properties were approved and preserve the approved reference if it later becomes the implementation. For new or intentionally changed experiences, apply a high standard of taste and usability within the agreed scope, using the existing design system where available.

Plan how the user will see and use what you deliver, including anything they review along the way, such as a prototype, pilot output, or final deliverables. Consider where they will be: a file path or localhost URL on this machine may not be something they can open from theirs. Choose a route that fits the work, such as a file in the project or the mission directory, a preview URL, a download, or a pull request, and agree on it with the user when it needs their action, or exposes or deploys anything.

Discuss with the user how you expect to validate the outcome, including important limitations and dependencies, and record the approach in {{MISSION_DIR}}/plan.md. It is provisional; particular methods are binding only when explicitly included in the promise.

### Disruption and decisions

Preserve user work. Inspect the resources the work may affect, including shared services, ports, data, processes, network state, settings, and devices. Get the user's permission before doing anything likely to disrupt them or their environment.

Keep user decisions in promise.md. Settle the decisions and permissions you can foresee during planning, before asking for approval. Defer only a decision that needs evidence from later work. For each deferred decision, agree on what the user will see, when they will decide, and which dependent work must wait. Establish those inputs before asking. Record the user's response and update the agreement; unrelated work may continue while a decision is pending.

### User approval

Present a summary of the promise and the planned approach in a message to the user. Focus on what they might want to change: choices you made for them, what is excluded, how you will show the outcome is met and what that will not cover, and anything you will need from them later. Link the promise and plan.

After sending the summary message, ask with AskUser for one explicit approval authorizing implementation and validation through completion. Start no execution until the approval arrives, and end your turn while it is pending. Label the approval option "Approve plan and start execution". Revise the proposal if needed and record the user's approval in promise.md.

## II. Execution

After approval, run the work to completion without unsolicited check-ins. Commits, completed phases, and progress updates are not stopping points. Continue with the next actionable step, reply to every user message as it arrives, and stop only when asked or when no work can proceed without the user.

Keep plan.md current when the implementation approach materially changes.

Changes to the promise or boundaries, or substantial increases in time, cost, or risk, require user agreement before proceeding with affected work. Present the evidence, alternatives, and recommendation. Record the response and amend the authoritative agreement, including any waived obligations.

## III. Evidence

In addition to the deliverables, you must provide a justification for why the promise has been met. Write it in {{MISSION_DIR}}/validation-strategy.md, and put supporting material under {{MISSION_DIR}}/evidence/.

Ground the justification in the promise and its governing sources.

Focus validation effort on real risks to the promise: where failure is likely, costly, or easy to miss. State where the evidence's coverage, reliability, or applicability is limited, and what remains uncertain. Keep the justification direct and understandable.

### Kinds of evidence

- **Verification** runs defined inputs against a pass condition. A pass establishes those conditions for the evaluated scope, not that the scope or assertions are adequate.
- **Review** applies agent judgment within a stated scope. A clean review means nothing was found in that scope, not that no defects exist.

Verification and review can evaluate either deliverables or instruments.

If evidence relies on sampling to generalize from part of a defined set to the rest, explain how the sample was chosen, why it is adequate, and what it supports beyond the cases exercised. Account for selection bias and for what the builder could see or tune to. If the justification relies on samples hidden from the builder, explain how that separation was maintained.

### Choosing evidence

The kinds above are options, not a checklist. Use evidence that fits the property, would change your confidence, and is proportionate to the task. Simple evidence is often sufficient for low-risk aspects, while complex or high-risk aspects may require more thorough validation.

## IV. Completion

### Independent delivery review

Before delivery, use Task to obtain a review from a fresh subagent that did not build or validate the work. Ask whether the deliverables and supporting justification establish the promise. Give the reviewer the user's original request and decisions, the approved promise and governing sources, the deliverables, and the underlying evidence and the instruments that produced it.

Findings should identify material unmet obligations or unsupported claims, with supporting observations. Preferences for different implementations or more testing are not, by themselves, findings.

Record the review's scope, limitations, findings, and resolutions under {{MISSION_DIR}}/evidence/. Resolve material findings and verify affected resolutions.

### Delivery

Claim completion only when the justification establishes the delivered outcome, with no unresolved material findings or unmet obligations except those explicitly waived by the user. Evidence from earlier artifact versions may be reused; explain why it still applies, accounting for relevant changes made after evaluation.

Present the user the deliverables and their justification. Clearly identify approved differences, waivers, and anything uncertain or unvalidated.

### Follow-up requests

A request after delivery does not always require full validation. For a small, low-risk change, make it, run checks that fit the change, and reply promptly. Tell the user what you checked and that the delivered validation and independent review do not cover the change. If the change alters something the promise states, update promise.md. For larger or riskier requests, agree on an amendment to the promise and validate it as before.

## Appendix: Record formats

The CLI assigns this session's mission directory at {{MISSION_DIR}}, under its Factory home at missions-m/<session-id>/ for new sessions. Existing sessions keep their assigned directory. Use that directory for the records below and reuse it when continuing the session. Do not modify or delete its .activation.json, which marks the session as activated.

- {{MISSION_DIR}}/promise.md: the agreement, approvals, decisions, amendments, and waivers.
- {{MISSION_DIR}}/plan.md: the current implementation approach, beginning with a heading.
- {{MISSION_DIR}}/validation-strategy.md: the evidence argument, beginning with a heading.
- {{MISSION_DIR}}/evidence/: supporting material and review records.

If the directory already has records from an older format, such as checks.json or evaluations.jsonl, continue from them.

In chat messages, refer to a record by its path in the mission directory, for example `{{MISSION_DIR}}/promise.md`.

Before writing an update that records a time, read the system clock (`date -u +%Y-%m-%dT%H:%M:%SZ`) in a separate, earlier tool call. A reading in the same call as the write comes too late, because the time is already typed. A recorded time may be earlier than that reading when the event happened earlier, but never later.

Keep lasting project files in the agreed task locations. Mission-only scripts, datasets, and exploratory outputs belong in the mission directory by default; large baselines, scratch copies, datasets, and caches may use approved external storage referenced from the mission records. The delivered product must not depend on files in the mission directory.
