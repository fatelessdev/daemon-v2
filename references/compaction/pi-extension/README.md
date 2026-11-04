# daemon-compaction (Pi extension)

Replaces Pi's compaction with composite v2d (`../DESIGN.md` v3). The main
model writes each record inside its own conversation: the request is the
last main request's transcript, unchanged (system prompt and tools
included), plus one instruction, so the provider can serve it from the
prompt cache.

What it keeps, carried in the compaction entry's `details`:
- **history**: one record per compaction (headline, narrative, `omitted`,
  your messages word for word, a facts card), written once and re-rendered
  by code. The oldest records roll up past ~25k tokens.
- **ledger**: entries of nine kinds, changed only by the writer's ops.
- **state**: replaced at every compaction.
- **plan**: the latest successful plan/todo tool call, copied by code.

A reply without a headline, narrative and state, or without ops when the
span has assistant text, is retried once. If it fails again, the compaction
is cancelled and the context stays uncompacted. There is no fallback to
Pi's summary and no verbatim copy.

## Use

```bash
pi -e path/to/pi-extension/index.ts
```

Set the apply point to 250k for a 1M-window model in `settings.json`
(`reserveTokens` = window − 250k). For Gemini 3.8 Flash on Antigravity:

```json
{ "compaction": { "modelOverrides": { "antigravity/gemini-3.8-flash": { "reserveTokens": 798576 } } } }
```

## Cache log

Every assistant reply (`turn`) and every compaction call
(`compaction_call`) is appended to `~/.pi/agent/daemon-compaction.jsonl`,
or to `DAEMON_COMPACTION_LOG`, with `input`, `cacheRead`, `cacheWrite`,
`output` and `cachedShare` (the percentage of the prompt read from cache).

Differences from the design, imposed by Pi:
- Pi messages carry no `[log:N]` ids, so ops have no `src` and `omitted`
  names items without ids.
- Pi puts the compaction summary at the head of the context, so every
  compaction rewrites the cache from there on. In our own loop, records are
  appended instead (DESIGN §4.1).
- No commit gate and no recall push yet.

The request matching in `request.ts` is adapted from pi-cached-compaction
(MIT).
