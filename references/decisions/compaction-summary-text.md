# Decision: show the compaction summary's text in a Droid chat?

Status: **open, left for last**. On 2026-11-04 the user said it isn't needed for now and that they're still not sure, and that they'll decide once everything else is done. Don't build either option or raise this again before then.

## What's there today

While `/compress`, `/handoff` or an automatic compaction runs, the transcript's working line reads "Compressing history". When `/compress` ends, a toast says "Compressed N messages into a summary" (deviation 43). The summary Droid now works from isn't shown anywhere.

## What Factory does

A manual compression shows nothing, and a whole-conversation summary leaves no boundary to prune (deviation 43 has the sources). Leaving the text out matches Factory.

## Why it isn't simple

Droid's daemon doesn't give clients the summary text. `compact_session` answers only with the new session id and the number of messages removed, and the text exists only in Droid's session file.

## Options

1. **Don't show it.** Keep things as they are. No further work.
2. **Patch Droid** (our build in `droid/`) so `compact_session` also returns the summary. A small change, but it adds to Droid's client interface, which `AGENTS.md` says not to do.
3. **Read Droid's session file.** `AGENTS.md` rules this out more firmly.

The session that raised this picked option 2 if the summary is wanted at all. Options 2 and 3 would extend deviation 43.

## Decision

_(yours, once everything else is done)_
