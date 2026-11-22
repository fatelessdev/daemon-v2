# Claude on the user's plan, inside Droid

Build plan, written 2026-11-22. Deviation row 220 in `references/factory-deviations.md`. Background and earlier findings are in the `claude-plan-in-droid` entry in `MEMORY.md`.

## Goal

Run Claude models in Droid using the user's Claude Pro/Max plan, not an API key. Droid keeps everything it does today: its agent loop, tools, prompt, thinking, caching and compaction. The user's own logged-in `claude` CLI only carries Droid's request to Anthropic. It never runs a tool and never holds the conversation.

**Done when** a Claude chat in Daemon behaves as it does over the API: the same prompt and tool names, parallel tool calls, signed thinking kept across turns, and prompt-cache hits turn after turn. The only allowed difference is a little local overhead.

The user's conditions:
- "just make sure caching isnt fucked".
- Droid's own tools stay, with their own names.
- A few downsides are fine.
- Anthropic has approved this use, so don't argue the terms.

## Design

A loopback relay stands in for Anthropic's address when Claude Code makes its request. One request from Droid becomes one fresh `claude` process and exactly one request upstream.

```
Droid (Anthropic SDK client, baseUrl = relay)
  │ POST /v1/messages: Droid's whole request body
  ▼
Relay (inside droid daemon, 127.0.0.1, random secret path)
  │ writes the text of Droid's first user message into a pre-started claude process
  ▼
claude -p … (ANTHROPIC_BASE_URL = relay/t/<turn>)
  │ POST /t/<turn>/v1/messages: Claude Code's request, with the plan's login headers
  ▼
Relay merges the two requests:
  headers   Claude Code's (login untouched), with anthropic-beta = Claude Code's ∪ Droid's
  system    [Claude Code's billing block, Claude Code's identity line, ...Droid's system]
  metadata  Claude Code's
  the rest  Droid's: model, messages, tools, tool_choice, thinking, output_config, max_tokens, stream …
  │
  ├──► api.anthropic.com ──► real SSE stream ──► straight back to Droid
  └──► to claude: a 200 with the real headers and a made-up end_turn stream, then it exits
```

Rules, and where each comes from:

| Rule | Why | Source |
|---|---|---|
| Droid writes the whole body. The relay keeps only Claude Code's two leading system blocks, its headers and `metadata`. | Droid's prompt, tool names, schemas, signed thinking and cache marks reach the model untouched. Claude Code's account-email reminder and its date `role: "system"` message are dropped automatically. | Our own design. pi rebuilds Claude Code's request and has open fixes for each drift: #27 #32 #33 #35 #41 #44 #51. |
| Claude Code gets a made-up `end_turn` reply. The real stream goes only to Droid. | Claude Code never sees Droid's tool calls. No dummy tool server, no "No such tool available", a clean exit under `--max-turns 1`, nothing to retry. | Second-agent review, 2026-11-22. pi instead serves an inert MCP server (`src/inert-mcp.mjs`) and feeds the real stream back. |
| Exactly one upstream request per turn; any other request from Claude Code gets a local refusal. | Claude Code's retries and side calls never reach Anthropic. | pi `src/turn-relay.ts` (`PI_CLAUDE_CODE_TURN_RELAY_CONSUMED`). |
| A fresh process for every request, started ahead of time, one kept warm per model. | No hidden state carries over between turns. Claude Code's betas depend on the model. | pi (fresh process after every tool round). Caching across processes was checked live on 2026-11-22. |
| On every request, Claude Code gets the text of that request's own first user message. | The billing block carries a 3-hex code taken from a few characters of the first user message. It must match the messages actually sent, including after Droid compacts. | Our capture on 2.1.329. |
| Remove the `cache_control` marks Claude Code puts on its two blocks. Leave at most 4 marks in the request, longer TTLs first. | Droid's marks then cover the prefix. Too many marks is a 400. | pi #33 #41. Anthropic's TTL-ordering rule. |
| `anthropic-beta` is Claude Code's set plus Droid's, with no duplicates. | Claude Code's set carries what the plan login needs. Droid's set carries its features (pi #66 is a missing effort beta). | Our capture: Claude Code already sends `mid-conversation-tool-changes`, `effort` and `extended-cache-ttl`. |
| Rate-limit status is read from the `anthropic-ratelimit-unified-*` response headers. If `isUsingOverage === true`, the next turn is refused. `overageStatus: "rejected"` alone stops nothing. | The status arrives after the request was accepted, so the guard can only stop the next turn. The real protection is keeping usage credits off at claude.ai/settings/usage. | pi `src/billing.ts`. Review §2D. |
| Honest label `CLAUDE_CODE_ENTRYPOINT=daemon`. | It labels the traffic truthfully. | anthropics/claude-code#97074 also measured headless `sdk-cli` draining the 5-hour window about 1.8x faster, so measure the drain (step 6). |
| The relay never reads, logs or stores the login headers. Its evidence files hold usage numbers only. | The user's account is private. Claude Code's request body also holds the account email. | AGENTS.md, the user. |

Claude Code's command line, built from pi's `src/claude-cli.ts`, minus the MCP server, which nothing needs once Claude Code gets a made-up reply:

```
claude -p --model <M> --input-format stream-json --output-format stream-json --verbose
  --tools "" --system-prompt-file <1-line stub> --settings <empty> --setting-sources ""
  --strict-mcp-config --disable-slash-commands --max-turns 1
  --permission-mode dontAsk --no-session-persistence
```

- **Working folder:** an empty temporary folder.
- **Environment:** set
  - `CLAUDE_CODE_ENTRYPOINT=daemon`
  - `ENABLE_TOOL_SEARCH=false`
  - `CLAUDE_CODE_MAX_RETRIES=0`
  - `DISABLE_AUTO_COMPACT=1`, `DISABLE_COMPACT=1`
  - `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`
  - `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`
  - `DISABLE_TELEMETRY=1`, `DISABLE_AUTOUPDATER=1`
- **Removed:** `ANTHROPIC_API_KEY`.
- **Refused with a clear error:** `ANTHROPIC_AUTH_TOKEN`, a base-URL override, Bedrock, Vertex and Foundry. All of this is pi's `src/env.ts`.

## Where it plugs into Droid: Factory's ChatGPT-plan pattern

Factory already runs models on a user's own subscription: the **ChatGPT plan**. A Claude plan copies that shape and adds no new mechanism:

- **Credential source.** Plan models are custom models with `credentialSource: "chatgpt-plan"` (`droid-sdk-core/src/protocol/settings/enums.ts:44`).
- **Credential provider.** A "leased-credential provider" is looked up per custom model (`droid-core/src/llms/provider/leased-credentials.ts:9-31`). Its `resolveCustomModel` runs before every send (`llms/client/llmClients.ts:104-114`) and fills in where the request goes and with what key. The ChatGPT one is `provider/openai/chatgpt-plan/provider.ts`, which also marks the plan's refusals as not worth retrying (`isRefusal`).
- **Model rows.** A connected provider's rows come from the model registry: one per model its route serves, with id `custom:<provider>/<model>` and name `<model name> · <provider>` (`runtime/settings/src/ModelProviders.ts:459` `deriveProviderConfigurations`; `utils/src/models/connectedProviders.ts:141-179`).

The Claude plan:

- `CustomModelCredentialSource.ClaudePlan = "claude-plan"`, with its entry in `CREDENTIAL_SOURCE_BASE_URLS`.
- `claudePlanCredentialProvider` in `droid-core/src/llms/provider/anthropic/claude-plan/`. Its `resolveCustomModel` starts the relay if it isn't running and returns the model with `baseUrl` set to the relay and `apiKey` set to the relay's secret. `isRefusal` covers:
  - the overage stop;
  - `claude` not installed or not logged in;
  - Anthropic's "third-party apps draw from extra usage" refusal (pi's regex).
- **Rows, as built:** not a `ByokProviderType` provider. Factory's derived rows (`modelProviders`) sit behind the `byok_providers` flag, so Daemon writes the same rows as explicit custom models instead, one per registry model Anthropic's API serves, shaped as `deriveProviderConfigurations` shapes them (Decisions 20, 21; `apps/zgx/src/plugins/droid/claude_plan.rs`).
- Left out: Factory's account sign-in for connected providers (`MODEL_PROVIDER_CONNECTIONS`, `daemon.sync_connected_model_providers`). It runs on Factory's servers, which this setup doesn't use (memory `no-factory-account-concepts`). Being "connected" here means the plan's rows are in Droid's custom models and Zeron's Claude Code login is a plan login.

`sendMessage.ts` builds the Anthropic client from the resolved custom model's `baseUrl` and key as it already did (`resolveSdkClientTarget`, `redirectGuard.ts:337`). It changes only for decision 1 (deviation 221).

The relay, as built, is a droid-core folder, `droid/packages/droid-core/src/llms/provider/anthropic/claude-plan/relay/` (Decision 1): `server`, `workers`, `cli` (finding `claude`, its environment), `compose`, `fingerprint`, `ratelimit`, `replies`. It runs inside `droid daemon`, starts on the first Claude-plan turn and dies with the process. Parts ported from pi-claude-code (MIT; keep its notice):
- the Windows `.cmd`/`.ps1` launch (#19);
- the environment rules;
- the refusal text.

## Two decisions for the user before step 4

1. **Mid-conversation tool and effort changes.** Factory turns these off for every custom model: `!customModel && …` (`sendMessage.ts:2597-2619`), and `providerRouting.ts:121` says "custom/unknown models … are always excluded". ChatGPT-plan models live without them too.
   - Without them, loading a deferred tool (usually an MCP tool) changes `tools`. That busts the whole cache, because tools sit at the start of the prefix.
   - The user's custom models on the Anthropic wire (Qwen, MiniMax) and on Chat Completions already work this way today. Custom models on OpenAI Responses get the OpenAI version instead (`clientToolSearch`, `sendMessage.ts:3777-3784`).
   - The seam would be a small check: a Claude-plan model uses its registry config (`baseModelId`) for both plans. That is a deviation, so it needs your yes.
   - The tool plan also needs the `mid_conversation_tool_changes` flag (default off, `llmStreamingClient.ts:316`). In airgap the user's flag snapshot isn't read (`FACTORY_FEATURE_FLAGS_SNAPSHOT_PATH` unset), so the flag would join `AIRGAP_PINNED_FLAGS` (`runtime/feature-flags/src/service.ts:75`), as on in Factory's production flags. Done in step 4, not before: no other model the user runs benefits.
   - My recommendation: yes. It is the difference between a cache hit and a full miss whenever a tool loads.
   - **Decided: yes** (user, 2026-11-22). Built in step 4, with its own row in `references/factory-deviations.md`.
2. **How Daemon offers it.** Factory connects ChatGPT from its account settings. Daemon has no Factory account, but it has Factory's Custom Models page with provider presets (deviation from 2026-11-07). The likely shape is a "Claude plan" entry there that adds the provider and shows whether `claude` is logged in.
   - First read how the desktop app presents its ChatGPT connection (factory-re strings).
   - Mirror it, and make a mockup only if there are real options to choose between.
   - **Decided** (Claude, under the user's /goal to pick the best option): Factory's "Model Provider Accounts" section (`qIu` R:978596, actions `VIu`) with one Claude row, on Daemon's Custom Models page. Decisions 22–28; deviation 223.

## Decisions

Made while building, under the user's /goal ("choose the best possible option that you think is correct"). Each can be revisited.

1. The relay is a droid-core folder (`provider/anthropic/claude-plan/relay/`), not a new package: no edits to tsconfig, package.json or bun.lock.
2. Billing code: Claude Code is fed the full first text block of Droid's first user message (`"."` when empty). The relay computes the code it expects from the body actually sent; if Claude Code's differs and the algorithm checks out against the text it was fed, the relay rewrites it, otherwise it keeps Claude Code's and logs a warning.
3. Mid-conversation plans: the claude-plan provider carries `nativeApiProvider: ApiProvider.ANTHROPIC`; the gates become `(!customModel || native)`; active checks use Anthropic's when native; eager input streaming is on for native. No global flag pin (the user: it must not touch GPT). Deviation 221.
4. The row's base URL is Anthropic's (`CREDENTIAL_SOURCE_BASE_URLS[ClaudePlan]`); the provider swaps in the relay's loopback URL and secret per request.
5. `CustomModelCredentialSource.ClaudePlan = "claude-plan"`, mapped to `ModelProvider.ANTHROPIC`, not in `MODEL_PROVIDER_CONNECTIONS`.
6. Warm workers: one per model, reaped after about 10 idle minutes, at most 3. The children die with the process; the server never keeps it alive.
7. Abort: when Droid's response closes, the upstream request is destroyed and the worker's process tree killed.
8. Overage guard: after a reply that says usage credits are in use, later turns are refused (`claude_plan_usage_credits`) until the window resets, unless `DAEMON_CLAUDE_PLAN_ALLOW_USAGE_CREDITS=1`. A 429 with unified status `rejected` maps to `claude_plan_usage_limit`; pi's regex on the error text maps to usage credits.
9. Finding `claude`: `DAEMON_CLAUDE_EXECUTABLE`, then PATH (`claude.exe`, then `claude.cmd`/`.ps1` through the shell), then `~/.local/bin/claude(.exe)`.
10. Conflicting environment variables (`ANTHROPIC_API_KEY`, base-URL overrides, Bedrock, Vertex, Foundry) are removed from `claude`'s environment, not refused.
11. The plan's refusals get their own error messages (deviation 222); `getCredentialSourceLabel` says "Claude".
12. A request with more than 4 cache marks is not thrown on; it is passed through for Anthropic to judge.
13. The tool catalog is forced through a `nativeToolChanges` argument to `resolveTurnTools`, not through the `mid_conversation_tool_changes` flag.
14. `configureAnthropicRequest` leaves `apiProvider` undefined for the plan, so no `fallbacks` and no fallback credit.
15. Non-English locales fall back to the English messages.
16. One info log per turn, usage numbers only.
17. The `compose` property test lives in `droid/src/utils` (`claudePlanRelay.test.ts`), where fast-check is.
18. Rows are explicit custom models, not Factory's flag-gated `modelProviders`.
19. All 14 registry Claude models get a row, shaped as Factory derives a connected provider's (id, model, `<name> · Claude`, `baseModelId`, `noImageSupport`, `maxContextLimit` at the default effort; no `maxOutputTokens`, as Factory sets none).
20. The page: a "Model Provider Accounts" section after Custom Models, Factory's wording (`qIu`, i18n-en 6520–6535). The plan's rows are hidden from the Custom Models list, as Factory's connected providers never join it. Disconnect is a direct button with Factory's dialog (`LUu`), not a Manage modal: there is no account to manage.
21. Whether it can connect comes from Zeron's Claude Code login (`ListHarnesses`, `ListAgentAccounts`), not from spawning `claude auth status`: the engine already keeps that login, and switching accounts there switches the relay's. Only whether it is installed, the login kind and the plan name are read.
22. Connected shows the plan ("Connected · Max plan"), never the account's email.
23. Row ids are `custom:claude-plan-<model without "claude-">`.
24. While connected, the rows are brought back to this Daemon's model list when the page opens and once at start, so a new Daemon with new Claude models adds them, as Factory's derived rows follow the registry.
25. The plan's usage windows go to `chat.model_accounts`, so the model chip's ring shows them; switching accounts is not offered there (`can_switch: false`), it happens in Claude Code's own account picker.
26. Connect is refused unless Claude Code is signed in with a plan; the button is only offered then (`VIu`'s None otherwise).
27. A connected row whose login has gone shows Factory's reconnect line, reworded for Claude Code ("Sign in to Claude Code again…").
28. Busy states use Zeron's button spinner, not Factory's "Connecting..."/"Disconnecting..." text (Daemon supplies the look).
29. The journey points Droid's log at its own file with `FACTORY_LOG_FILE`, and polls it for the relay's "turn sent" lines. Droid writes its log to disk only every 20 s (`NodeTelemetryClient.FLUSH_INTERVAL_MS`), so a single read after a turn finds nothing.
30. The journey's live part runs only with `DAEMON_LIVE_CLAUDE=1`. Every other run checks the rows without spending plan use. It stops early at 5-hour use of 0.9 or more, or weekly use of 0.97 or more.
31. The update check compares against a baseline file (`--accept` rewrites it), not against values written into the code. A new `claude` version is accepted by a person who has read the FAIL.
32. Any beta added or dropped is a FAIL. The output cannot tell which beta is required, so a person decides.
33. The update check's live request is on by default (one Haiku request with 16 output tokens at most); `--offline` skips it. The rate-limit headers can only be seen live.
34. The update check lives in `scripts/` beside the other checks the user runs by hand. It is not a test, because it depends on the installed `claude`.
35. The branch was fast-forwarded onto `daemon/droid` (f0baa574), the base the installed 0.3.15 is built from, before the release build. Otherwise the installed Daemon would lose 27 commits.
36. The A/B against interactive `claude` (step 6) is not run. Weekly use is at 0.91, and the A/B would spend a real share of what is left on numbers the journey already covers: caching, billing and the time per turn. The drain was later measured by the entrypoint A/B instead (Findings, Decision 38).
37. This session runs under the installed Daemon (`Daemon.exe` → `zeron.exe` → `claude.exe`). The installer closes everything that runs from `Programs\Daemon`, so it would end the session. The release is built here, and the install is left to the user.
38. The relay keeps `CLAUDE_CODE_ENTRYPOINT=daemon`. Measured against `claude -p`'s default `sdk-cli`, it used the 5-hour window 1.89x more slowly for the same tokens.
39. The rows keep the registry's context limits (867k–931k). Haiku 5.5 through the relay served 249k and 601k uncached input tokens on the plan, with no usage credits. Opus and Sonnet were not measured; they are assumed to behave the same.
40. The installer frees each file before replacing it (`daemon.iss` `FreeTarget`). A file still in use gets the install folder stopped again, and failing that it is renamed aside to `.old`, so a relaunch can no longer roll Setup back. Why: the 2026-11-22 install, run from a Claude session hosted in Daemon, stopped the engine, Daemon started it again 10 s later to bring the session back, and Setup rolled back on `engine\zeron.exe` (code 5). The user's install at 08:00 on 2026-11-22 succeeded (Findings). Nothing was held then, so the stop-again and rename-aside paths have still not run.
41. The installer sets `RedirectionGuard=no`. Inno Setup 6.7 turns Windows' RedirectionGuard on for Setup, and a non-elevated Setup passes it to everything it starts, the postinstall launch of Daemon included. That Daemon, and every session, bun and cargo under it, could not follow a symlink or junction (error 448, "untrusted mount point"): bun's `node_modules` links and mbx's `target` links failed. The guard protects an elevated installer from a user's junction. This installer runs as that same user in their own `%LOCALAPPDATA%`, so it protects nothing here. Checked that ISCC 6.7.3 accepts the directive. The full installer has not been rebuilt with it yet.
42. The relay takes `DAEMON_CLAUDE_PLAN_TEST_UPSTREAM_PORT`, for tests only: a port on 127.0.0.1 that stands in for Anthropic over plain HTTP. Only a port is accepted, never a host, so the login cannot be sent off the machine. It exists because the usage-limit refusal can't be provoked live without spending the plan to its limit.

## Steps

Every live request in steps 1, 2 and 6 uses Haiku 5.5 with short prompts. These requests draw from the same Claude plan as this session, so the 90% rule (memory `stop-at-95-percent`) applies. No evidence file holds an auth header, a token, `metadata.user_id` or the account email.

### 1. Cache prototype (scratch folder, no Droid)

A Bun script of about 250 lines: the relay plus `@anthropic-ai/sdk`, pointed at it as Droid would be.
- **Input:** a system prompt of 4k+ tokens with a 1h `cache_control`, the plain tools `Read` and `Edit`, and thinking turned on.
- **Conversation:** turn 1 asks for two files read at once; turn 2 sends both tool results; turn 3 is a follow-up. Each turn gets a fresh `claude`.

**Passes when:**
- Turn 1 writes 4k+ tokens to the cache and returns `stop_reason: "tool_use"` with two parallel `Read` calls.
- Turns 2 and 3 each read 4k+ tokens from the cache.
- Turn 2 accepts turn 1's signed thinking without a 400.
- Every `claude` exits 0.
- Exactly one upstream request goes out per turn.

**Evidence:** a JSON file of per-turn usage and exit codes.

### 2. What Claude Code does on the wire (same script, more cases)

Record each request's method and path only.
- Every request Claude Code makes during start-up and a turn: is any of it `count_tokens`, a token refresh, or a side call to a small model? Does the token refresh go through `ANTHROPIC_BASE_URL` at all?
- **Billing code.** Read a real Droid session's first user message (text blocks and any images). Feed its text to Claude Code. Check that the user text in Claude Code's request (minus its own reminder) is exactly Droid's, and that a single-string version gives the same code. Check `system[0]` for a `cch=` field (absent on 2.1.329).
- **Features over the relay:**
  - deferred tools plus `tool_reference` with Droid's `mid-conversation-tool-changes` plan;
  - an effort change mid-conversation;
  - a model switch from Haiku to Sonnet and back, with thinking kept.
- **Failures:** an abort mid-stream leaves no `claude` process and sends nothing more upstream; a 429 or 529 reaches Droid as it is, and Claude Code does not retry it upstream.

**Passes when** each item is answered and recorded in this file under "Findings".

### 3. The relay package (built)

`droid/packages/droid-core/src/llms/provider/anthropic/claude-plan/relay/` (Decision 1). Each part is its own module behind a small interface:

- `server`: loopback, random secret path, one turn slot per request.
- `workers`: starts and pre-starts `claude` per model, reaps idle workers, kills the whole process tree on abort (`taskkill /T /F` on Windows).
- `env`: pi's rules.
- `compose`: merges the two requests. A pure function.
- `betas`: the union.
- `ratelimit`: reads the headers, the overage guard.
- `replies`: the made-up `end_turn` stream.

**Test:** one fast-check property over `compose`. For any Droid body and Claude Code body, the result:
- starts with Claude Code's two system blocks, with no `cache_control` on them;
- has at most 4 cache marks, longer TTLs first;
- carries Droid's `messages`, `tools` and `thinking` byte for byte;
- contains nothing from Claude Code's `messages`;
- has a beta set that includes all of Droid's.

The property must fail on a `compose` that leaks Claude Code's messages.

### 4. The Droid seam (built)

The credential source, the credential provider and the plan gates (decision 1, deviation 221), as above.

**Check:** `droid exec` (or the daemon driven by `drive.ts`) runs a three-turn conversation on `custom:claude-plan-haiku-5-5`. Passed: see Findings.

### 5. Daemon: offer it (built)

Settings › Daemon › Custom Models gains "Model Provider Accounts" with a Claude row (Decisions 18–28, deviation 223): `apps/zgx/src/plugins/droid/claude_plan.rs` (the rows, the login, the section), `custom_models_bridge.rs` (connect, disconnect, keeping the rows current, the usage ring), `plugins-builtin/droid/custom_models.luau` (the section). Checked by the `claude_plan` property test (connect and disconnect from any list settle on exactly the plan's models, the user's own untouched) and the Custom Models page test (connect, the rows kept out of the list, disconnect asked first).

### 6. End to end (built) and A/B (not run)

- **Journey (built):** `claude-plan` in `.claude/skills/verify-droid-harness/journeys/`. Run it from the skill folder: `DAEMON_REPO=<checkout> DROID_EXECUTABLE=<checkout>/droid/dist/droid.exe bun drive.ts claude-plan`.
  - **Always (no plan use):** Daemon's 14 rows equal the registry's Anthropic models (id, name, context); each takes images; `droid daemon` takes every row as Daemon writes it; a row is stored with no key.
  - **Live, only with `DAEMON_LIVE_CLAUDE=1`** (Decision 30): two Haiku 5.5 turns, a switch to Haiku 4.5 and back, and a stop mid-reply.
  - It reads the relay's "turn sent" lines from Droid's log (Decision 29) and writes them to `relay.jsonl`, which holds usage numbers only.
  - It stops early when 5-hour use is at 0.9 or more, or weekly use at 0.97 or more.
  - Results: see Findings.
- **A/B (not run, Decision 36):** the same 5 tasks on Haiku 5.5, once through the relay and once in interactive `claude` (the user has no Claude API-key row to compare against). It would compare:
  - the body Droid hands the relay against the body the relay sends upstream. Only `system[0..1]`, `metadata` and the betas may differ.
  - cache-read ratio;
  - added time to first token (target under 100 ms with warm workers);
  - **5-hour drain**: unified 5-hour utilization before and after, per API-equivalent dollar. This tells us whether `daemon` drains at the headless rate from #97074.

### 7. Check after each Claude Code update (built)

`bun scripts/check-claude-plan.ts` (Decisions 31–34). Run it after every `claude` update.
- **Offline part:** starts `claude` exactly as the relay does (the relay's own `Worker`), against a local capture server that answers with the relay's made-up reply. Nothing reaches Anthropic. It checks, against `scripts/check-claude-plan.baseline.json`:
  - one request per turn, and it is `POST /v1/messages?beta=true`;
  - a bearer login with no API key (header names only);
  - `system[0]` is the billing block, its fields are unchanged, and `fingerprint.ts` reproduces Claude Code's code;
  - the identity block and the count of system blocks are unchanged;
  - the betas are unchanged, none added and none dropped;
  - `compose` takes the request with billing `match`;
  - `claude` exits 0.
- **Usage limit, also offline:** the real relay is pointed at a local stand-in for Anthropic (Decision 42) that answers 429 with the plan-limit headers. Droid must get `claude_plan_usage_limit` with the reset time, and only one request may reach the stand-in (no retry).
- **Live part** (skipped with `--offline`): one Haiku 5.5 request, 16 output tokens at most, through the real relay. It checks for a 200, billing `match` and the unified rate-limit headers, and prints the 5-hour and weekly use.
- **After a FAIL:** read what changed. If the relay still holds (compose, billing and caching), run it with `--accept` to make this version's shape the new baseline.

## Known risks

- **Quota drain.** Headless use drains the 5-hour window about 1.8x faster (#97074). Measured: that rate follows the entrypoint name. The relay's `daemon` cost 1.49M Haiku tokens per point, against 0.79M for `sdk-cli` (Findings). A Claude Code update could change which names get which rate. Rerun the A/B if the window starts filling faster.
- **Anthropic's pricing may change.** The plan to move `-p` and SDK use onto separate "Agent SDK credits" is on hold, not cancelled (pi README). The overage guard and keeping usage credits off limit the damage.
- **Claude Code changes its request.** Step 7 catches this, and the relay depends only on the two leading blocks and the headers.
- **Process start time.** Warm workers hide it. The first turn on a model nobody has used yet pays one cold start. In step 6 that switch turn took 4.2 s where the warm turns took 2.1 s, and the 2.1 s gap also includes writing the new model's cache.
- **Context past 200k.** The registry gives most of these models 867k–931k of context, and the rows say so (as Factory's derived rows would). Droid sends no `context-1m` beta. Measured on Haiku 5.5: the plan serves 249k and 601k without it (Findings, Decision 39). Opus and Sonnet were not tried, to spare the weekly window. If a model ever refuses, a long chat fails near the limit instead of compacting first; the fix would be to cap that model's `maxContextLimit` in `claude_plan.rs` `MODELS`.

## Findings

### Step 1: passed (2026-11-22, `claude` 2.1.329, `claude-haiku-5-5`)

The prototype is one Node script with no dependencies (`node:http`, `node:https`, `child_process`; raw `fetch` in place of the SDK). It ran from the session scratch folder. Droid's side sent a 26,000-character system prompt with a 1h mark, `Read` and `Edit`, `thinking {adaptive, summarized}`, effort `low`, and a 5m mark on the last message block.

| Turn | stop | cache write (1h / 5m) | cache read | input | output | `claude` exit | upstream / refused |
|---|---|---|---|---|---|---|---|
| 1: read a.txt and b.txt | `tool_use`, 2 parallel `Read` | 11,329 / 106 | 0 | 4 | 138 | 0 | 1 / 0 |
| 2: both tool results | `end_turn` | 0 / 223 | 11,435 | 2 | 318 | 0 | 1 / 0 |
| 3: follow-up | `end_turn` | 0 / 334 | 11,658 | 4 | 23 | 0 | 1 / 0 |

- **Caching holds.** Each turn reads everything earlier turns wrote and writes only its own new tail. Claude Code's two leading blocks, with their marks removed, sit before Droid's first mark and do not break the prefix: the billing code was the same every turn because `messages[0]` stayed the same.
- **Signed thinking survives.** Turn 2 sent turn 1's signed thinking back and got no 400.
- **Claude Code's request** (method, path and header names only; values never read except the betas):
  - `POST /v1/messages?beta=true`, `stream: true`, 3 system blocks.
  - `system[0]` is `x-anthropic-billing-header: cc_version=2.1.329.<3 hex>; cc_entrypoint=daemon;` with no `cch=`.
  - `system[1]` is `You are a Claude agent, built on Anthropic's Claude Agent SDK…`. This is the identity `--system-prompt-file` gives, not the interactive one. Step 7 checks that it stays the same.
  - `system[2]` is the stub; the relay drops it.
  - Claude Code made no other request during start-up or the turn with these env settings: nothing was refused, and nothing reached the relay outside a turn.
- **Betas.** Claude Code already sends `mid-conversation-tool-changes-2026-07-01`, `per-turn-control-2026-07-01`, `effort-2025-11-24`, `extended-cache-ttl-2025-04-11`, `interleaved-thinking-2025-05-14`, `context-management-2025-06-27`, `thinking-token-count-2026-05-13`, `thinking-display-updates-2026-08-18`, `oauth-2025-04-20` and `claude-code-20250219`. The plan therefore accepts the mid-conversation beta that decision 1 needs. Step 2 still has to run it.
- **Rate-limit headers** arrive on every reply: `anthropic-ratelimit-unified-{5h,7d}-{utilization,status,reset}`, `…-status`, `…-representative-claim`, `…-overage-status` and `…-fallback-percentage`. Five-hour use read 0.25 before and after the three turns (to two decimals). Weekly use read 0.83, status `allowed_warning`.
- **Time to first byte** from Droid's request, including the `claude` cold start: 2.5–3.2 s. Step 3's warm workers are needed.

### Steps 2 and 4: Droid over the relay (2026-11-22, `claude` 2.1.329, `claude-haiku-5-5`)

`droid exec` on a test home (never the user's daemon), the row `custom:claude-plan-haiku-5-5`:

| Turn | Cache created | Cache read | Notes |
|---|---|---|---|
| 1 (a `git log` tool call) | 13,179 | 13,045 | 2 requests, time to first token about 1.76 s, 9.4 s in all |
| 2 (a separate `droid exec`) | +313 | +26,430 | |
| 3 | +156 | +27,005 | |
| 4 (effort `-r low`; the effort plan is on, Haiku supports it) | +1,081 | +26,715 | cache held |

- Caching holds within a turn, across turns and across separate Droid processes.
- The plan accepted `midConversationToolChangesActive: true`.
- The relay's log said `billing: "match"` every turn.
- Killing Droid hard left no `claude` behind: a warm worker exits when its stdin closes.
- Step 6 below has since run a graceful abort and a model switch live. Still not run live: a 429 passed through (covered offline since, see "The usage limit"), and whether the plan enforces the thinking prefix.

### Step 6: the journey (2026-11-21, `claude` 2.1.329, evidence `2026-11-21T22-00-50-692Z-claude-plan`)

A real `droid daemon` on a test home and port, driven as Daemon drives it. Daemon wrote the 14 rows through `daemon.upsert_custom_model`. All 11 checks passed.

| Turn | Model | Result | Cache created | Cache read | Time |
|---|---|---|---|---|---|
| 1 | Haiku 5.5 | completed | 2,323 | 14,251 | 2.5 s |
| 2 | Haiku 5.5 | completed | 22 | 16,574 | 2.1 s |
| 3 (switched) | Haiku 4.5 | completed | 1,958 | 10,218 | 4.2 s |
| 4 (switched back) | Haiku 5.5 | completed | 110 | 16,596 | 2.1 s |
| 5 ("count to 3000", stopped) | Haiku 5.5 | cancelled | 26 | 16,706 | 5.6 s |

- **Caching holds across a model switch.** Back on Haiku 5.5, the turn read its cache again (16,596 tokens). Haiku 4.5 has its own cache, so its first turn wrote that model's prefix.
- **Billing.** All 5 upstream requests got a 200 with billing `match`. The relay's log names the real model on each (`claude-haiku-4-5-20251001` for turn 3).
- **Stop.** `daemon.interrupt_session` ended the turn `cancelled`, and only the 2 warm workers were left (one per model). The turn's own `claude` exits before any stop mid-stream: the relay sends it the made-up reply as soon as Anthropic's headers arrive (`endClaude` in `relayResponse`). So a stop mid-stream must leave only the warm workers that were already there.
- **Stop before the reply** (added in a rerun on 2026-11-22, evidence `2026-11-22T01-45-32-781Z-claude-plan`, all 13 checks passed): stopped right after the message was sent. The turn ended `cancelled`, 2 `claude` processes were left, and nothing went upstream (still 5 relay lines). This check was not seen failing on a broken relay. A broken relay would mean a rebuilt `droid.exe` during the release build, and every path ends that `claude` anyway: the kill on `close`, `endClaude` on an upstream error, and the refusal of a late request.
- **Plan use** read 0.84 (5-hour) and 0.91 (weekly) on every reply. Five Haiku turns do not move it at two decimals.

### The entrypoint name and the 5-hour drain (2026-11-22, `claude` 2.1.329, Haiku 5.5)

Asked by the user: does the name Claude Code reports as its entrypoint change how fast the plan's 5-hour window fills? There were two arms, each run through the real relay:
- **`daemon`:** the relay's `CLAUDE_CODE_ENTRYPOINT=daemon`.
- **`sdk-cli`:** the variable removed, so `claude -p` used its default. Checked offline first: the billing block then said `cc_entrypoint=sdk-cli`.

Every request was the same: about 88k tokens of random text, no cache marks, and 1 output token. No request was cached, and billing was `match` on all 66. The 5-hour meter moves only in whole points, so each arm was measured from one tick to the next.

| Arm | Requests | Tokens for 1 point | Bounds (± one request) |
|---|---|---|---|
| `daemon` (0.11 → 0.12) | 17 | 1,492,352 | 1.40M – 1.58M |
| `sdk-cli` (0.12 → 0.13) | 9 | 790,458 | 0.70M – 0.88M |

- **`sdk-cli` drains 1.89x faster** for the same tokens (1.6x to 2.3x within the bounds). That matches #97074's 1.8x for headless `claude -p`. Whatever made headless use cost more keys on the entrypoint name, and the relay's `daemon` is not charged that rate.
- **Decision 38:** keep `CLAUDE_CODE_ENTRYPOINT=daemon`.
- **Limits of this test.**
  - It measured one point per arm, in one order (daemon first).
  - Other use of the same plan during the run would add to whichever arm was running.
  - The run moved the 5-hour window from 0.10 to 0.13, and weekly use from 0.92 to 0.93.
- **Scripts:** the session scratchpad, `entrypoint-ab/` (`ab.ts`, plus `daemon.cmd` and `default.cmd`, the two wrappers that start `claude`).

### Context past 200k (2026-11-22, `claude` 2.1.329, Haiku 5.5)

One request each, through the real relay, uncached random text, 1 output token, no `context-1m` beta:

| Input tokens | Status | Time | 5-hour use after | Usage credits |
| ---: | :---: | ---: | :---: | :---: |
| 248,969 | 200 | 6.7 s | 0.21 | none |
| 600,612 | 200 | 23.4 s | 0.23 | none |

So the plan serves Haiku 5.5's listed context without the beta (Decision 39).

### Step 7: the update check (2026-11-22, `claude` 2.1.329)

- All 14 checks passed, live included. The baseline was accepted from this run.
- **The check can fail.** With the identity, the betas and the block count changed in a copy of the baseline, it gave those 3 FAILs, and then skipped the live request.

### The usage limit (2026-11-22, offline)

- `bun scripts/check-claude-plan.ts --offline`: all checks passed, the 3 usage-limit checks included. The stand-in answered 429 with `representative-claim: five_hour`, 5-hour use 1.0 and a reset 3 hours out. Droid got `claude_plan_usage_limit` with "This Claude plan's usage limit is reached until <reset>.", and the stand-in saw 1 request.
- **The check can fail.** With the relay's `rejected` test changed so the 429 mapping never matches, the refusal and the reset-time checks FAILed. The no-retry check still passed: retries are Droid's, and this check talks to the relay directly. `isRefusal` in `claude-plan/provider.ts` is what keeps Droid from retrying these codes.

### Installing (2026-11-22)

- The user's install of the 0.3.15 build, with Daemon fully closed, succeeded at 08:00:17 (`/LOG`). `check-daemon-install.ps1` passed everything: `~\bin\droid.exe` matches the package, the engine and Droid's daemon on 37643 run from the new install (evidence `2026-11-22T02-31-25Z-daemon-install`).
- **RedirectionGuard.** The Daemon started at the end of that install inherited Inno Setup's RedirectionGuard (policy flag 0x1 on `Daemon.exe`, `zeron.exe` and `claude.exe`; Explorer, Windows Terminal and Chrome had 0). Every link failed from its sessions, even links made a moment earlier, and so did processes started through WMI from them. A `.cmd` handed to Explorer ran without the guard. Fixed for the next install by Decision 41. Until then, starting Daemon from the Start menu instead of the installer's last page avoids it.
