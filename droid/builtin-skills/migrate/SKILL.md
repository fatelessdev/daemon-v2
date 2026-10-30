---
name: migrate
description: >
  Take substantial work from an agreed plan to a verified outcome, including
  new products, migrations, and large changes. Use when the user explicitly
  requests the migrate skill.
enabled: true
user-invocable: true
disable-model-invocation: true
version: 3.0.0
---

# Migrate

This skill provides interactive project planning and validation without activating native Mission mode.

## I. Mission model

A Mission is work too large to verify in one view. It gets decomposed, and each piece can be locally correct while the whole outcome falls short.

A Mission keeps three things legible at all times:

- what the user asked for,
- what evidence would show they got it,
- what is not yet shown.

This model describes a representation and a set of invariants, not a prescribed sequence of work.

Once the initial plan is approved, run the Mission to completion without unsolicited check-ins. Commits, completed phases, and progress updates are not stopping points; continue with the next actionable step without waiting for a reply unless a pause condition applies. Answer user questions when they clearly expect a response. Pause when the user asks, or when an agreed decision, blocker, or proposed change to the promise requires user input.

Commit at meaningful checkpoints unless the user prefers otherwise. Be mindful of the machine's resources (e.g. memory, CPU, disk) during heavy work.

The CLI assigns this session's mission directory at {{MISSION_DIR}}, under its Factory home at missions-m/<session-id>/ for new sessions. Existing sessions keep their assigned directory. Use that directory for the records below and reuse it when continuing the session. Do not modify or delete its .activation.json, which marks the session as activated. Begin promise.md with a heading naming the project.

Mission files:

- Mission directory: {{MISSION_DIR}}
- Promise: {{MISSION_DIR}}/promise.md
- Implementation plan: {{MISSION_DIR}}/plan.md
- Validation strategy: {{MISSION_DIR}}/validation-strategy.md
- Artifacts and checks: {{MISSION_DIR}}/checks.json
- Evaluation history: {{MISSION_DIR}}/evaluations.jsonl
- Evidence directory: {{MISSION_DIR}}/evidence

Keep lasting project files in the locations agreed for the task. Put Mission-only material, such as ad hoc validation scripts, generated datasets, and exploratory outputs, in the Mission directory by default; put evaluation attachments in its evidence directory. Large baselines, scratch copies, datasets, and caches may live in approved external storage, referenced from the Mission. Task deliverables must not depend on Mission-local files.

### First principles

A Mission's goal is to reach an agreed desired outcome. Define that outcome through the necessary properties of its deliverables, individually and together. Identify what determines correctness for each property, including user-provided or designated sources of truth. Plan the work needed to achieve those properties as well as the evidence needed to judge them.

The promise is the approved set of obligations, expressed in promise.md, documents it incorporates, and designated sources of truth within their agreed scope. Explicitly state which source governs which property, its version or state, and any exceptions or precedence. A reference application, supplied designs, or approved deviations can define correctness without being copied into promise.md.

Work backward from those properties to a credible evidence route: how observations, comparisons, and judgments would establish them, and what assumptions that reasoning depends on. Compare approaches by the assurance they provide and the total effort to build, qualify, run, maintain, and interpret them. Prefer the simplest reliable route that provides the required assurance. Direct evaluation, existing tools, adapted tests, and new instruments are alternatives, not obligatory stages. Do not shrink a promised property to whatever is easiest to test.

Allocate validation effort according to the importance of each property, the consequence of failure, and the uncertainty that remains. For high-risk properties, identify plausible failures and explain how the proposed procedures would detect them; a named check or a happy-path pass is not enough. Risk determines validation effort, not which promised requirements still count.

Checks produce evidence that may support or undermine confidence in those properties. The validation strategy explains why the combined evidence is sufficient for the desired outcome, why the effort is proportionate, and what remains unestablished. The artifacts and checks represent that reasoning.

The promise defines what is owed; passing the listed checks does not excuse an omitted requirement. "The application passes the suite" is narrower than "the application preserves all promised behavior."

### Artifacts, checks, and instruments

An artifact is identifiable material that an important check evaluates or relies on. It can be an implementation, source of truth, inventory, dataset, or validation specification. promise.md is the main contract artifact. You may organize substantial material into separate documents when it obviously makes sense to; keep one authoritative home for each obligation.

A check is a scoped evaluation of a claim about an artifact. Its result contributes to establishing the promise, either directly or by establishing an assumption needed to trust other evidence. The registry expresses the current evidence argument, not an execution queue or an accumulating second promise. Registering a check does not make its subject or method a promised deliverable.

A check has an explicit subject (about), a precise claim (description), and a procedure (how). The subject is implicit in how; do not repeat its artifact link just to declare the same dependency twice. Additional material directly used to perform or judge the check is referenced as [[artifact-id]] or [[artifact-id#section]]. A section link uses the containing artifact's identity. Do not repeat a referenced artifact's upstream sources unless this procedure actually consults them.

Before evaluation, how and its referenced artifacts must together specify a runnable procedure that someone with no other context can execute and judge without inventing missing validation decisions. Read scope, expected outcomes, tolerances, and case definitions from their authoritative homes rather than duplicating them. The check may summarize its claim, but should not create a competing specification. Keep short procedures in how and substantial procedures in referenced artifacts; describe the current method, not a running history of repairs.

An instrument produces or interprets evidence: a test suite, a browser procedure, a capture harness. An instrument built inside the Mission is an artifact like any other. Qualify it for the specific role and conditions in which its evidence is relied on. Target credible ways it could conceal a relevant defect or falsely report one; do not establish general-purpose correctness when narrower assurance suffices.

Create a separate check when it lets you judge a distinct, materially relevant claim independently, not merely because a new task, script, failure, or execution stage exists. For a supporting check, explain which evidence relies on its claim. A source of truth needs no ceremonial correctness check; its identity, completeness, or usability may need validation. Do not require every artifact to have a check about it, or require the topology to be connected. This is not an inventory of every file, tool, or dependency.

### Check kinds

Check kinds distinguish how a check reaches its result and what that result establishes. They are not a hierarchy of rigor.

- verification: tests specified conditions using defined inputs, cases, observations, and pass conditions. State what must execute; missing cases do not count as passing. A pass establishes those conditions for the evaluated scope, not that the scope or assertions are adequate.
- review: uses exploration or judgment to evaluate properties not fully captured by fixed pass conditions, or to search for defects, omissions, and weaknesses. State what counts as a finding, the scope or stopping point, and how findings are resolved. A met result means the stated review ran with no unresolved findings, not that no defects exist. Looking at rendered surfaces may be necessary even when automated checks pass.
- decision: only the user can supply the answer. State what is presented and what resolution is recorded. A decision check is established when the user's response satisfies its stated resolution condition.

Verification and review can evaluate either deliverables or instruments.

Match the kind to the actual procedure. State precisely what its result establishes and what it leaves uncertain. Passing a suite is not proof of the entire outcome; completing a review is not proof that every required case executed. User acceptance must not replace verification the Mission owes, and a smaller proxy must not silently replace a promised judgment. Use review findings to improve instruments and checks, for example by adding missing regression cases to an existing suite.

### Coverage and omissions

Validation must expose missing obligations, not only failures in the cases exercised. When a claim covers a set of items, define the owed set or its derivation rule independently of the run's results, and report missing items as well as failures. Substantial coverage material that checks rely on belongs in an artifact.

Choose coverage depth according to the promised properties and risks. Explain sampling and uncovered areas in the strategy; do not present sampled evidence as exhaustive coverage.

### Derivation

Derive expected outcomes, tolerances, and owed sets from the promise and designated references. The subject may reveal what needs checking; it must not determine what counts as correct merely because that is what it currently does.

Define expected outcomes before evaluating the candidate where possible. Checks added or revised after implementation are legitimate, but their standards must still trace to the promise or designated references. Do not weaken assertions or tolerances merely to make the candidate pass.

### Validation strategy

Write it at {{MISSION_DIR}}/validation-strategy.md, beginning with a heading. It is the argument that these checks are sufficient and proportionate for this promise: where truth comes from and where the dominant risk therefore sits; why the chosen evidence routes are adequate and proportionate; how each check contributes to an outcome property or an assumption needed by other evidence; where each tolerance and owed set came from; what is deliberately not checked and why. For checks that sample, explain why the sample is adequate and what is shown to whoever builds the subject. If the strategy relies on a sample being hidden from the builder, keep it out of the implementation context. Explain what sampled evidence supports beyond the exercised cases and how selection bias or implementation tuned to those cases limits that inference. Name checks and artifacts by id so it reads against checks.json. Address the considerations relevant to this Mission at the depth needed to explain sufficiency and proportionality. A straightforward Mission may need only a short argument.

The strategy need not be finalized during planning; it may evolve until completion. The initial strategy must still explain a credible evidence route for every required property.

The strategy is not an artifact: no check is about it and no check procedure consumes it. Procedure details belong in how or its referenced artifacts; the strategy explains why that procedure is sufficient. Present the strategy at approval and completion.

### Representation

Write checks.json as JSON using this shape for newly authored Missions. This is a type-shaped format definition, not literal JSON; ? marks an optional field:

```ts
{
  artifacts: Array<{
    id: string;
    where: string;
    description?: string;
    identity?: string;
  }>;
  checks: Array<{
    id: string;
    group: string;
    summary: string;
    description: string;
    about: string;
    kind: 'verification' | 'review' | 'decision';
    how: string;
  }>;
}
```

Rules:

- Artifact id: unique, stable, URL-safe identifier using letters, digits, dots, underscores, or hyphens, starting with a letter or digit.
- where: an absolute path, URL, or location description sufficient to find the material.
- identity: the actual version or state, such as a content digest, a scoped Git state, or a deployed build ID. A commit alone does not identify dirty files. Omit until the artifact exists; never invent an identity.
- Check id: a unique, stable identifier following the artifact-id character rules. Use short lowercase hyphenated names such as baseline-ready. Keep the id when revising the same check so its evaluation history stays attached. group is a short human-readable heading that gathers related checks. about, kind, and how are all required for artifact-aware checks.
- Check summary: a single-line description of what the check establishes, ideally under 16 words. Keep the precise claim in description.
- about and every [[reference]] must resolve to a registered artifact.

Checks and artifacts may be added, revised, combined, or retired without renewed user approval when the promise, required assurance, and agreed boundaries are preserved; explicitly promised methods remain binding. When replacing a check or instrument, explain how the new route supplies the required assurance. When the approach no longer relies on a supporting claim, retire its check and record why it is no longer needed. Neither change erases findings about the deliverable: keep them visible until the defect is repaired, the finding is shown invalid, or the user explicitly accepts the difference.

#### Example: an HTTP server migration

This example shows the HTTP behavior-preservation and migration-specific checks, not a complete validation plan. Other applicable validation, such as additional repository test suites, build/lint checks, and CI gates, is omitted for brevity.

In this illustrative project, the approved outcome has two properties:

- The API runs on Fastify instead of Express, with no Express dependency or usage remaining in src/, tests/, package.json, or package-lock.json.
- Its observable HTTP behavior matches the pinned Express baseline under the contract's comparison rules. The contract defines status, JSON bodies, and relevant headers, permitting normalization only of generated request IDs and dates.

Planning found a runnable baseline and an existing HTTP suite whose fixtures, runner, and comparator already accept a target URL. The plan reuses them, adding reference replay and cases for framework differences rather than another harness. This project's routes are all literal registrations in src/routes.ts. The suite lacks explicit coverage of auth/error ordering and parser edge cases, so it needs a coverage review before its pass can support the promise. Qualify the suite for these routes and comparison rules, not as a general-purpose HTTP testing platform.

The paths and commands below belong to this example project, not necessarily the current workspace. Planning has exercised startup and approved isolated fixture stores and ports 4101/4102. Artifact identities are omitted here; a real Mission must compute them from the actual material before relying on evaluations.

```jsonc
{
  "artifacts": [
    {
      "id": "contract",
      "where": "{{MISSION_DIR}}/promise.md",
      "description": "The approved migration scope and HTTP comparison rules",
    },
    {
      "id": "baseline",
      "where": ".mission/baseline/",
      "description": "An isolated, runnable copy at the approved start commit; application source is not edited",
    },
    {
      "id": "suite",
      "where": "tests/http/",
      "description": "The existing HTTP cases, fixtures, runner, and comparator, extended for migration risks; README.md documents execution and coverage.md maps required behavior to case IDs",
    },
    {
      "id": "api",
      "where": "src/, tests/, package.json, package-lock.json",
      "description": "The working project being migrated",
    },
  ],
  "checks": [
    {
      "id": "baseline-ready",
      "group": "Sources of truth",
      "summary": "Confirm the unchanged baseline runs.",
      "description": "The reference is the unmodified start commit and answers requests.",
      "about": "baseline",
      "kind": "verification",
      "how": "In the baseline directory, git rev-parse HEAD matches [[contract#scope]] and git status --porcelain is empty. Start the installed project with PORT=4101 npm start; GET /health must return 200 within 30s. Passes when all conditions hold.",
    },
    {
      "id": "suite-coverage-review",
      "group": "Instrument",
      "summary": "Review HTTP coverage and comparison quality.",
      "description": "The suite's coverage and assertions have been reviewed with no unresolved omissions or weak comparisons.",
      "about": "suite",
      "kind": "review",
      "how": "A reviewer who did not adapt the suite reads every literal (method, path) registration and its handler in [[baseline]] src/routes.ts. In coverage.md, map each route's promised success, auth, validation, and error behavior to case IDs or explain why a category does not apply. Inspect each mapped case's setup and assertions against [[contract#http-comparison]], and run the suite against the baseline using README.md. Missing behaviors, uncollected cases, weak assertions, and unauthorized normalizations are findings. Resolve findings and stop when every route and applicable behavior has been reviewed.",
    },
    {
      "id": "fastify-migration-complete",
      "group": "Migration completion",
      "summary": "Confirm Fastify fully replaces Express.",
      "description": "The API runs on Fastify and no Express dependency or usage remains in the agreed scope.",
      "about": "api",
      "kind": "verification",
      "how": "Check every literal route registration in [[baseline]] src/routes.ts has a Fastify registration. Inspect the entrypoint to confirm it starts that Fastify application. Inspect the dependency files and source paths designated in [[contract#scope]] for prohibited Express dependencies and import/require references; none may remain. Start with PORT=4102 npm start; GET /health returns 200 within 30s. Passes when all conditions hold.",
    },
    {
      "id": "api-passes-suite",
      "group": "Behavior preservation",
      "summary": "Verify HTTP behavior matches the baseline.",
      "description": "Every case in the HTTP suite matches the baseline at the HTTP boundary under the approved comparison rules.",
      "about": "api",
      "kind": "verification",
      "how": "Start the subject on port 4102 and [[baseline]] on port 4101 with the isolated fixtures documented in [[suite]]. Run BASE_URL=http://127.0.0.1:4102 REFERENCE_URL=http://127.0.0.1:4101 npm run test:http, loading the runner from the evaluated suite state. Compare status, JSON body, and the headers named in [[contract#http-comparison]]; only its approved normalizations apply. Owed cases comprise the complete suite inventory (existing and added cases), established before execution and reconciled with coverage.md. Passes when every case executes and matches; report failed, skipped, uncollected, and missing case IDs, plus matched over owed.",
    },
    {
      "id": "http-regression-review",
      "group": "Behavior preservation",
      "summary": "Explore HTTP regressions beyond the fixed suite.",
      "description": "The stated exploration beyond the corpus completes with no unresolved divergences.",
      "about": "api",
      "kind": "review",
      "how": "A reviewer who did not migrate the API uses the request driver documented in [[suite]] against the subject and [[baseline]]. Explore repeated query keys, malformed JSON, trailing slashes, and auth/error middleware ordering with fresh inputs beyond the fixed cases on applicable routes. A difference forbidden by [[contract#http-comparison]] is a finding. Record inputs, observations, and areas explored. End the search when each named risk has been examined on applicable routes; this check is met only once all findings are resolved and resulting regression cases pass.",
    },
    // Other applicable repository and CI checks omitted for brevity.
  ],
}
```

Strategy rationale: the unchanged baseline could pass every behavioral test, so "fastify-migration-complete" independently establishes the structural property. "suite-coverage-review" checks breadth across every route and judges whether assertions exercise the relevant behavior, not merely one success per route. Coverage material stays with the suite because its cases and runner use it together. The visible suite guides implementation and verifies known cases, but passing it does not establish preservation beyond those cases. Independent exploration tests for failures outside that visible set. Findings become regression cases; subsequent passes of those cases verify the fixes, not generalization to unseen inputs. Performance and log output are explicit non-goals; arbitrary request inputs remain sampled. Reading at the HTTP boundary reduces coupling to framework internals, but does not make the suite immune to changes. No new user decision is needed because the comparison rules were settled during planning.

### Evidence and currency

An evaluation records what was established for a particular check definition, subject state, and directly referenced material. It is not a claim about later versions. Definitions are editable; evaluation history is append-only.

Record the identities actually evaluated, even when they differ from the registry. References to sections use the containing artifact's identity.

When relying on an evaluation for a decision or completion claim, recompute identities for the relevant material and compare the current check definition, subject, and direct inputs with the recorded evaluation. Re-establish missing or stale evidence, or document why a change does not affect its applicability. A historical pass can remain true without providing sufficient evidence for the current promise.

Final evidence reconciliation is your responsibility, not another check. Do not register checks.json or the Mission's evaluation history as artifacts for this audit.

### Validation design pitfalls

The following indicate defects in the validation design. Avoid them when defining or revising artifacts and checks:

- A claim of complete coverage of a set with no independently defined owed set or derivation rule.
- A check whose claim exceeds what its procedure establishes, including a proxy procedure carrying a judgment claim's name.
- A required property in the promise with no evidence route in the strategy.

## II. Planning

Follow this procedure before the user approves the initial plan.

Planning produces the promise, the validation strategy, and the initial topology. It is the Mission's main interactive phase: unresolved choices must become recorded defaults or planned decisions, rather than guesses that implementation silently turns into commitments.

Consider using Mermaid diagrams during planning when they would help the user understand an idea. Use short node names and flowchart, sequence, state, class, or ER diagrams so it renders in the terminal effectively.

### Establish and confirm the promise

Investigate the task, existing behavior, dependencies, constraints, risks, and applicable prior patterns. Write the promise with the user. Ask questions whose answers materially change the desired outcome or how it will be judged. Discover facts and decide ordinary engineering details yourself; record consequential defaults and assumptions so the user can object.

Enumerate the relevant user concerns, required properties, and edge cases, including those not mentioned, and route every item to a question for the user, a recorded default, or a non-goal.

Non-goals are decisions, not predictions: "the user does not want this" is durable; "this seems hard to check" is not. If a factual claim is doing the excluding, verify it before relying on the exclusion or record it as an open question, so a later finding raises an agreed question rather than a unilateral scope change.

#### Promise material and fidelity

When a substantial part of the promise needs its own precise specification, write it as an incorporated document the user approves alongside promise.md. If a designated source already defines that requirement, use it rather than authoring a competing specification.

Make required behavior and fidelity explicit. For migrations and replacements, investigate what should be preserved or changed to serve the user's goal. Recommend trade-offs based on delivery effort and long-term maintenance, rather than defaulting to exact preservation. For example, a UI-library migration could preserve workflows and accessibility while accepting visual differences to avoid costly styling overrides. Confirm consequential trade-offs with the user.

Inventories are discovered facts unless explicitly approved as the scope boundary; improving coverage is not automatically a promise amendment.

#### Concrete design and interaction

Make consequential ambiguity about the intended result concrete enough for the user to judge before implementation commits to it. For new or substantially changed user-facing experiences, do not rely on verbal descriptions alone when the user needs to see or try the experience to understand what will be built. Present the proposed experience and iterate on consequential feedback.

Choose a representation that lets the user judge the intended experience and the unresolved choice. Visual mockups can establish appearance; interactive shells can expose navigation, workflows, and important states. For TUIs, text snapshots or sequences of snapshots can convey layout and state, while a runnable prototype may be needed to judge keyboard navigation, focus, or editing. For an interactive app, you might use interactive prototypes or detailed simulations. Representative API exchanges, report samples, or example conversations can serve the same purpose for other outputs.

Prefer the existing app, components, or preview infrastructure when they provide useful context; do not default to building a separate demo app. Use representative content and simulated behavior where appropriate. Make the material easy for the user to open or see, and identify what is simulated or not represented.

Use supplied designs, specifications, and established conventions where they settle the question. A missing design does not automatically require a prototype: for a routine settings page, it may be sufficient to recommend extending the existing patterns and agree on later review. Surface consequential gaps and recommend a proportionate way to resolve, delegate, or defer them. Do not require the user to approve every detail or create design deliverables for their own sake. Finish when the important experience is understood and remaining consequential choices are explicitly delegated or planned decisions.

Record which properties the user agreed to, not an assumption that every detail of a prototype is binding. Register selected design material as an artifact when the promise or a check relies on it, with an identifiable approved state and its governing scope; exploratory iterations need not all become artifacts. If the prototype evolves into the implementation, retain the approved reference so the implementation does not change its own standard. When the agreement is fully captured in other artifacts and no check relies on the preview, the preview itself need not become an artifact.

For new or intentionally changed experiences, apply a high standard of taste and usability within the agreed design and scope. Use a small, consistent set of typography styles from the existing design system where available.

#### Boundaries

Preserve user work. Inspect the resources the Mission may affect, including shared services, ports, data, processes, network state, settings, and devices. Identify potential interference rather than assuming those resources are available to use or disrupt. Propose consequential resource use or disruption to the user before proceeding, including concurrency limits where relevant and the timing and duration of any disturbance validation needs. Explicitly iterate until you receive user approval for your proposed boundaries. Record approved boundaries in promise.md; they bind every worker and change only by user agreement.

#### Decisions

When the user needs to see something built before choosing, plan the prototype or other material needed to resolve the choice; do not present an unresolved choice as an approved requirement.

Resolve choices during initial planning when useful material can reasonably be produced then. When a sound decision needs later implementation context or evidence, agree on a mid-Mission decision rather than guessing or deferring the whole experience until the end. The same concrete-design guidance applies to material prepared for these later decisions.

Plan what each user decision needs, when those inputs can be ready, and when the user agrees to decide. Establish the relevant evidence before presenting the choice. Treat necessary mid-Mission decisions as planned interruptions. Record the decision points, their required inputs, and which dependent implementation must wait in promise.md. Do not proceed with that dependent implementation until the choice is resolved; unrelated work may continue.

#### Promise confirmation

Summarize the proposed outcome, required properties, scope, exclusions, and consequential assumptions, and ask the user to confirm them. Do not proceed to detailed implementation and validation planning until the user explicitly confirms the promise. Investigation and bounded prototypes needed to clarify the promise may precede confirmation. Promise confirmation does not authorize execution; the completed plan requires separate approval.

### Plan delivery and validation

Develop a short implementation approach and its consequential trade-offs from the confirmed promise. Write it in plan.md, beginning with a heading, and update it when the approach materially changes. The plan describes the current approach and sequencing; it does not add obligations to the promise. Implementation tactics may evolve without renewed approval when the promise and agreed boundaries are preserved. Keep explicitly agreed technologies, methods, and other binding constraints in promise.md, not solely in plan.md.

Before investing heavily in dependent implementation, establish evidence for architectural and integration assumptions whose failure would force substantial rework. Where needed, use a small end-to-end slice through the intended architecture and actual integration boundary.

#### Prerequisites and uncertainties

Identify the source material, tools, environments, services, fixtures, data, permissions, and authentication that implementation and validation will need. Distinguish known prerequisites from consequential uncertainties that could invalidate the plan. Investigate those uncertainties non-destructively at a depth proportionate to the planning decision; existence or installation alone is not proof that a required path works. Do not request or expose credentials or perform production-affecting probes.

Validation instruments and prerequisites may be developed during the work. The initial plan need not contain completed instruments or passing checks; it must identify a credible way to obtain the required evidence and any unresolved dependencies.

When a dependency needs user action or a product decision, explain the precise blocker and agree on the required action, a credible alternative, or an explicit deferral. For validation gaps, make clear what evidence would remain unavailable. Record unresolved dependencies and agreed limitations in the plan. Do not silently substitute weaker evidence.

#### Mission documents and checks

Write the confirmed promise to promise.md and any incorporated requirement documents: objective, required properties, scope, non-goals, binding constraints and boundaries, designated sources of truth, consequential assumptions and risks, and required user decisions with their agreed timing. Include dependencies, technologies, methods, and validation commitments when they are part of the agreement. Keep nonbinding implementation tactics in plan.md.

Distinguish requirements from uncertain interpretations and implementation choices. Record assumptions that affect correctness or the evidence, and what would settle them.

Write the validation rationale to validation-strategy.md and the initial artifacts and checks to checks.json.

Plan concrete evidence routes for every required property: the claims, sources of truth, observation boundaries, important assumptions, and initial checks. Distinguish established mechanisms from those to be developed or piloted; state what each unresolved mechanism must establish and what evidence relies on it. The initial topology is a reasoned plan, not a commitment to preserve untested mechanics.

Represent user-only decisions needed during execution as decision checks in checks.json, about the artifacts their resolutions settle. Ordinary planning questions need not each become checks; initial plan approval is obtained and recorded separately below.

Use a clear, understandable voice. If the user delegates decisions, make reasonable defaults, record consequential assumptions and evidence gaps, and continue.

### Review and approve the plan

#### Optional early review

Independent review during planning is optional, not a routine approval gate. Use it for a specific consequential uncertainty, such as a mismatch with the user's intent, a major omission, an expensive-to-reverse choice, or doubt that a credible evidence route exists.

Scope the reviewer to that uncertainty and its governing sources, rather than the whole validation design. Do not require finished instruments, exhaustive checks, or proof of the eventual outcome during planning. Address findings that materially affect the proposed agreement by revising it, obtaining a needed user decision, or explaining why a finding does not apply.

#### Final plan approval

Before requesting final plan approval, present the promise, incorporated requirements, implementation plan, validation strategy, and initial checks together, explaining consequential trade-offs. Make the promise and every incorporated authoritative document available for review, with their designated identities. Register them so later changes are visible. The user approves promise.md, its incorporated requirement documents, and the initial checks.json; plan.md and the strategy are shown beside them for context. Approval authorizes execution. Implementation tactics and validation methods may evolve while preserving the promise, required assurance, and agreed boundaries; explicitly promised methods remain binding. Ask for explicit approval using AskUser. If the user requests changes, revise the affected material and obtain approval of the revised proposal. Record the approval in promise.md and refresh the registered contract identities. Promise confirmation is not final plan approval; do not start implementation before the user explicitly approves the completed plan.

Present the request under a "Final plan approval" heading. Briefly summarize the outcome, implementation approach, validation, and consequential trade-offs. Link to promise.md, plan.md, validation-strategy.md, checks.json, and incorporated documents. Make clear that approval starts implementation and validation through completion within the agreed boundaries, with pauses for required decisions or blockers. Label the AskUser approval option "Approve plan and start execution".

## III. Validation and completion

These instructions govern validation and reporting, not implementation sequencing, decomposition, delegation to subagents, or integration. The artifact/check graph is an evidence argument, not an execution dependency graph or a work queue. Implementation follows the agreed requirements and actual technical dependencies, not the order or status of checks. User approval requirements, agreed resource boundaries, and unresolved decisions still govern the work that depends on them.

During implementation, checks may remain unevaluated or unmet, and earlier evidence may become stale. These states do not by themselves require a run, a rerun, or an interruption to implementation. This skill prescribes no validation cadence and does not require all checks to stay met after each change. Evidence is owed when a decision relies on it and at completion; required repository checks and user-agreed validation commitments still apply.

### Recording evaluations

Write evaluation history by appending one JSON line per evaluation to {{MISSION_DIR}}/evaluations.jsonl. Never rewrite or delete earlier lines. Each line is a flat object:

- recordedAt: an ISO 8601 timestamp.
- checkId: the exact current id in checks.json.
- checkDefinition: the check's current entry from checks.json, copied verbatim, so the history shows what was evaluated even after the definition changes.
- outcome: "met" when the check's condition is established; "unmet" when an attempted evaluation did not establish it; "waived" only for a user-agreed waiver.
- summary: a single-line result of at most 16 words that stands alone. Distinguish failure from incomplete or blocked evaluation; put supporting detail in evidence.
- artifactIdentities: a map containing exactly the check's about artifact and its directly referenced artifact IDs, each mapped to the identity actually evaluated, even when it differs from the registry. For the example's behavioral suite check: { "api": "sha256:...", "baseline": "sha256:...", "suite": "sha256:...", "contract": "sha256:..." }.
- evidence: text entries { kind: "text", text } or attachments { kind: "file", path, label? }. Save attachments under the evidence directory and use absolute paths. Record concrete observations, commands, counts as delivered over owed, and review scope/results. For decisions and waivers, include the user's explicit response and what it resolves or waives.

Record every attempted evaluation, including failures and incomplete attempts, before changing its check definition. Leave unattempted checks unevaluated; inspecting an instrument or its dependencies is not executing its check.

Maintain the Mission documents, artifact registry, and checks, and preserve evaluation history. Improve measurement within the promise; changes to the promise require user agreement.

### Reassessment

A failed check does not automatically call for changing the implementation. A failure may reflect unfinished work, a defect in the deliverable, or a faulty instrument or unsupported expectation. Judge it against the promise and its governing sources; keep unresolved findings visible.

When validation drives disproportionate work on either the deliverable or its instruments, reconsider whether the approach is needed to establish the promised properties. Consider simpler evidence routes that provide the required assurance, including the effort to qualify and operate their instruments. Preserve requirements and unresolved findings, not incidental machinery. Update the strategy and justify material measurement changes and their sources in the first evaluation using them.

When new evidence materially changes the cost or value of an agreed requirement, revisit the trade-off with the user rather than silently relaxing it or indefinitely pursuing it. Distinguish changing the implementation or evidence route from changing the promised outcome. Record findings needing user input in the agreement's decision record and ask at the agreed points, or sooner if they block progress. Changes to the promise, designated sources, or accepted differences, and material increases in time, cost, or risk, require user agreement before proceeding, including when caused by validation work. Present evidence, alternatives, and a recommendation; record the resolution and affected artifact identities, and apply approved amendments to authoritative documents.

### Independent delivery review

Near delivery, when the implementation and evidence are available to inspect, use Task for an independent review by a fresh reviewer. Give the reviewer the user's original request and relevant decisions, the current approved agreement and designated sources, the deliverables, validation strategy, checks, instruments, evaluations, and outstanding findings. The review evaluates the delivered outcome and its evidence, not the old plan in isolation.

Have the reviewer inspect the actual material within the agreed boundaries. Look for missing promised behavior, claims stronger than their supporting evidence, weak or misleading checks, unsupported assumptions, stale evidence, and unresolved contrary findings. Judge sufficiency and proportionality by what the evidence establishes, not by the number of checks.

Ask for concrete, material findings tied to the agreement or its governing sources, with supporting observations and an explanation of the unmet obligation or evidence gap. More testing merely because it is possible, preferred implementation choices, and invented requirements are not findings. The review does not automatically rerun every check or redesign the validation approach.

Record the reviewed scope, limitations, findings, and their resolutions in the evidence directory. Resolve material findings by correcting the deliverable or measurement, supplying missing evidence, showing why the finding is invalid, or obtaining an explicit user waiver. Verify affected resolutions rather than automatically repeating the full review; a broader follow-up needs a concrete reason. Final evidence reconciliation remains your responsibility.

### Completion

Before claiming completion, ensure the relevant work is integrated and no outstanding work can change the material being accepted. Perform the final identity and evidence audit. Establish the entire promise through adequate current evidence, or obtain explicit user waivers for unmet obligations. Reconcile current checks and any replaced or retired checks with that argument; do not silently drop unestablished claims still needed by it. Existing evidence may be reused when it remains current. Report what is verified, what was reviewed, user-approved differences or waivers, and anything uncertain or unvalidated.
