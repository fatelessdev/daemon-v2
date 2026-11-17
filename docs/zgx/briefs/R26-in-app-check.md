# Round check (session 26): B12's gaps, B14, B15 and the look notes in a running test zgx

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`. Written from `B6-in-app-check.md` and `R19-in-app-check.md` (read both whole first: their rules, helpers, launch and evidence rules stand unless this file says otherwise).

The round's one in-app check (memory `in-app-check-by-haiku`): a Haiku 5.5 subagent at high effort drives the app; the planning session checks every claim against the evidence before anything counts. The engine and zgx were built from the worktree at `f9533441` (B15 done, the child-chat fix) by the preparing session; the checker builds nothing. It starts only on the user's word, with the installed Daemon closed.

## Rules

`B6-in-app-check.md` rules 1 to 5, word for word. In short: never touch port 37643 or the user's Daemon; change no code; no PASS without the inspector lines and a screenshot you opened yourself; stuck → `SendMessage` to `main` and end your turn with the question; keep output short.

**Launch only with the skill's script:** `pwsh -NoProfile -File .claude\skills\verify-droid-harness\scripts\zgx-test.ps1 -Port <port> -DroidHome <home> -DryRun`, then the same without `-DryRun`, then **`-Check` at once** (it reads the test engine's log for two minutes). If `-Check` fails, stop everything (it stops the test zgx and engine itself) and report: do not launch again. Run `-Check` once more at the end.

**Where an item says "capture only; the user judges",** record what you see in plain words and give the screenshot; don't grade the look.

## Paths

- Worktree: `C:\Users\dashi\Documents\daemon-v2\.claude\worktrees\zgx-upstream-merge-349f10` (all commands from here). `W` below is serve.ts's work folder, `P` its port.
- Builds (made by the preparing session, from `f9533441`): engine `target\debug\zeron-engine.exe`, zgx `apps\zgx\target\debug\zeron-zgx.exe` (both under the worktree; `zgx-test.ps1` finds them itself). Droid: `C:\Users\dashi\Documents\daemon-v2\droid\dist\droid.exe`.
- B6's helpers `S` = `C:\Users\dashi\AppData\Local\Temp\claude\f749b0e42f62f65d\91c5b8db-6828-4fdc-aa45-a96bcdafa2f3\scratchpad\` (checked present on 2026-11-17): `zi.ts` (`bun S/zi.ts <cmd> '<json>'`, needs `ZGX_INSPECT_PID`), `shot.ps1` (PrintWindow; misses popovers and tooltips), **`shot-screen.ps1`** (`pwsh -NoProfile -File S/shot-screen.ps1 <pid> <out.png>`, an on-screen capture with popups: use it for every capture in this check, the window in front and uncovered), `front.ps1`. Not its `b5_seed.ts`, `b5_wake_lead.ts` or `zgx-test.ps1`.
- Inspector commands used here (zgx-script `inspect.rs`): `tree {target?, depth?, budget?}` (lines carry each node's box), `find`, `click {target}`, `type {target, text}`, `key {keys}` (`"Enter"`, `"Escape"`, `"ctrl+k"`), `hover {target | "x,y"}`, `drag {target | "x,y", to: target | "x,y"}`, `scroll {target, dy}`, `frames`. Targets: `#id`, `role:button "Name"`, `"Text"` (exact), `~"text"` (contains), `.class`, `>>` to narrow.
- The seed and helpers (this round's, in the skill so they last): `.claude/skills/verify-droid-harness/wider/r26_seed.ts` and `wider/r26_droid.ts` (header comments say what each does). If either throws, stop and ask (rule 4): don't edit it.
- Evidence: `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r26-in-app/` (`NN-<item>.png`, `checks.md`).
- What the pieces should do: B14 `docs/zgx/reference/zgx-droid-spec-review.md`; B15 `reference/zgx-droid-session-actions.md`; B12 `reference/zgx-droid-ledger.md`; B11 `reference/zgx-droid-listeners.md`.

## Start

0. **The installed Daemon must be closed** (only one of it and the test zgx may run: memory `test-zgx-apart-from-installed-daemon`). Check with a process list that no process runs from `C:\Users\dashi\AppData\Local\Programs\Daemon\zeron.exe`. If one does, stop and ask (rule 4); never close it yourself. Record the pid on 37643 (the user's Droid) before you start.
1. `DROID_EXECUTABLE=C:\Users\dashi\Documents\daemon-v2\droid\dist\droid.exe bun .claude/skills/verify-droid-harness/wider/serve.ts` in the background, **without** `SERVE_COMPACT_EVERY_TURN` (item 25 needs it off). Record its pid. Its first line reads `daemon pid <n> on port <P>, home <home>`; it also prints `VERIFY_WORK_DIR=<W>`. Record P, home and W.
2. `bun .claude/skills/verify-droid-harness/wider/r26_seed.ts <P> <W>` (about 5 s). It prints `space`, `lead`, `listener`, `worker`, `kestrel`, `desk` with ids, then `seeded: 19 automations`. Record every id.
3. `bun .claude/skills/verify-droid-harness/wider/r26_droid.ts <P> propose <W> Lighthouse rollout` (about 5 s): prints `proposal <id>`. Record it.
4. `bun .claude/skills/verify-droid-harness/wider/r26_droid.ts <P> trust <W>`: it must print `"isTrusted":false`. Record the line (item 2's "before").
5. Launch as above; `-Check`; set `ZGX_INSPECT_PID`; `zi frames`; `front.ps1`; screenshot.
6. First-run screens: don't sign in to anything; if an account is asked for, stop and ask.

## Items (PASS / FAIL / BLOCKED, with evidence)

Do them in this order: item 2 must come before anything else starts a new Droid session in W, and item 18 archives the Spec desk chat.

**Opening chats; B15c**

1. **Droid session search in ⌘K.** `key ctrl+k` (if nothing opens, `cmd+k`): the palette ("Search sessions, commands and settings…"). Type `kestrel`: a Sessions row "Kestrel notes" with "2 matches" (or "1 match": quote it) and up to two snippet lines holding "kestrel". Screenshot. Press it: a chat "Kestrel notes" opens with its two messages. Then `ctrl+k`, type `spec desk`, open "Spec desk": the chat for items 2 to 18.
2. **Silent folder trust (row 156).** In Spec desk's side panel home press `#panel-open-side-chat` ("Side chat", key S): a side chat opens (placeholder "Ask the side chat…"). Type `hello side`, Enter. The reply ("echo …hello side") arrives; no question or dialog about trusting the folder shows (quote `find "trust"`). Then `bun …/r26_droid.ts <P> trust <W>`: now `"isTrusted":true`. PASS needs both lines (before from Start 4, after).
3. **`/rewind-conversation`: in a top chat, not in a child chat** (`f9533441`). In the side chat's composer type `/rew`: the command menu lists no `rewind-conversation` (quote it). Clear the text. In Spec desk's own composer type `/`: the menu lists `compress`, `handoff`, `create-skill` and `rewind-conversation` (quote). Clear the text; send nothing. Close the side chat's tab.

**B14, spec review end to end (all in Spec desk)**

4. **A spec in Spec mode: the card and the Plan tab.** Open the composer's access chip (the chip reading "… Autonomy"; `find "Autonomy"`). At its menu's foot the row "Plan mode" ("Explore and propose a plan before changing anything.") with `role:switch "Plan mode"`: turn it on; the chip then also shows "Plan". `key Escape` to close the menu. Send `SPEC_REVIEW now`. Within 15 s: in the transcript a card `role:button "Review Release checklist"` (id starting `review-card-`) reading "Release checklist" and "Awaiting review"; the Plan tab opens by itself (`#droid-plan`, tab "Plan") with `#droid-plan-header` "Release checklist", `#droid-plan-body` with the heading "Checks" and three paragraphs, and the foot `#droid-plan-approval`: `#droid-plan-autonomy` ("Autonomy" and a level), `#droid-plan-reject` "Keep iterating", `#droid-plan-approve` "Approve Spec". Screenshot; quote the tree.
5. **Escape doesn't cancel a waiting review** (row 159, H5). Settings → General: "Stop agent with Escape" must be on (quote the line; if off, turn it on and say so). Back in Spec desk, click the composer and `key Escape` twice. The card still reads "Awaiting review" and `#droid-plan-approval` is still there; nothing reads "Interrupted". Screenshot.
6. **A comment on the spec.** `tree {target:"#droid-plan-body"}`: the paragraph "Run the unit and integration suites on the release branch. …" is a text node with id `droid-plan-<n>:<block>.<run>`; take its box. `drag` from a point 10 px inside its left end to a point about 150 px to the right on the same line (`"x,y"` both). The bar `#droid-plan-add-comment` ("Add comment") shows over it: click it. A draft `role:textbox "Comment"` ("Leave a comment...") opens under the paragraph: `type` `Also run the smoke tests.`, then `#droid-plan-draft-save` ("Save comment", or `key Enter`). A card `#droid-plan-comment-c1` sits under that paragraph with "You" and the words; the selected words are washed and underlined. Screenshot (zoom it). The mark's look: capture only; the user judges.
7. **Keep iterating.** Press `#droid-plan-reject`. The Plan tab closes; the first card reads "Changes requested"; your message holding `(@line:` and "Also run the smoke tests." appears; within 20 s a second card "Review Release checklist (revised)" reads "Awaiting review" and the Plan tab opens again with a "Rollback" heading. Quote each.
8. **Approve in this chat.** Press `#droid-plan-approve`: a menu with "This chat" ("Keep the current conversation") and "New chat" ("Start fresh with only the approved spec"); press `"This chat"`. The tab closes; the revised card shows the badge "Approved" and three small buttons "Download", "Default App", "File Explorer" (quote them; **press none**: they open windows of other apps); the model's reply starting `DONE {"approved":true` appears. Screenshot.
9. **An answered card reopens read-only.** Press the "Approved" card: the Plan tab opens with the revised plan ("Rollback" heading) and **no** `#droid-plan-approval` (quote the empty `find`). Close it with `#droid-plan-close`.
10. **Approve in a new chat.** Check the access chip still shows "Plan"; if not, turn "Plan mode" on again (say which). Send `SPEC_REVIEW again`. A new card and the Plan tab come. Press `#droid-plan-approve` → `"New chat"`: the button reads "Starting new chat…" for a moment, then a new chat opens whose first message starts "Implement the following plan:" and holds "# Release checklist"; its access chip shows no "Plan". Quote its sidebar title; screenshot. Go back to Spec desk.
11. **A mission proposal** (ProposeMission; Droid offers it only to a Mission 1.0 orchestrator, which the seed made in Start 3). `ctrl+k`, type `lighthouse`, open "Lighthouse rollout". Send `show the proposal` (the first send loads the session; Droid's waiting proposal then comes back). Within 30 s: a transcript row `role:button "Propose Mission"` (id starting `review-row-`) reading "Lighthouse rollout" and "awaiting approval"; the Plan tab opens, Mission kind: no `#droid-plan-autonomy`; `#droid-plan-reject` "Request changes", disabled, tooltip "Add an inline comment to request changes"; `#droid-plan-approve` "Approve Mission" (no menu). Press Approve Mission: the tab closes; the row reads "accepted"; a reply starting `DONE {"accepted":true` appears. Press the row: the Plan tab opens read-only with "Lighthouse rollout" and "Features"; close it. If no row shows within 60 s of the send: BLOCKED, quote what the chat shows (this route is proven headlessly only up to the load; the send while a proposal waits is not).

**B15, session actions (in Spec desk)**

12. **`/compress`.** Type `/compress`, Enter. Within 2 s the line under the turn reads "Compressing history..." for about 8 s (capture it with `shot-screen.ps1`), then a toast "Compressed N messages into a summary" (N above 0). Quote both. Say whether `/compress` stays in the transcript as your message (row 151, built that way).
13. **The context breakdown.** Click the composer's context ring (`role:button "Context used"`, or `find "Context used"`): a dialog `#droid-context-breakdown` titled "CONTEXT USAGE", with `#droid-context-usage` ("… tokens (…) · compaction at …"), the bar `#droid-context-bar`, and tabs "Skills", "MCP servers", "Custom agents". Screenshot; `key Escape`. If the ring isn't drawn, BLOCKED with the composer's tree.
14. **`/handoff <instructions>`.** Type `/handoff Continue with the rollback section`, Enter. "Compressing history..." shows for about 8 s; then a new chat opens with the note `#droid-continues` "This session is a continuation from a compressed session:" at its top. Quote the new chat's sidebar title (Droid's own) and what its transcript and composer show. Screenshot. Go back to Spec desk (it is still there).
15. **`/create-skill`.** Type `/create-skill`, Enter: the dialog `#droid-create-skill` "Create Skill" with "Workflow to capture" (`#droid-create-skill-description`), "Examples" with four "Use" buttons, "Cancel" and "Start skill creation". Press "Start skill creation" with the field empty: "Describe the workflow you want to capture (one sentence is enough)." Then type `Draft release notes from merged pull requests. Use when cutting a release.` into the field and press "Start skill creation": "Starting..." then a new chat opens, its access chip showing "Plan", its first message sent. Quote; screenshot. Go back to Spec desk.
16. **Copy as Markdown.** Right-click Spec desk's row in the sidebar (or its row menu): "Copy as Markdown"; press it: toast "Copied session as Markdown". Then `pwsh -NoProfile -Command "Get-Clipboard | Select-Object -First 15"`: Markdown holding "spec desk: this chat reviews the release checklist" and "SPEC_REVIEW now". Quote.
17. **Rewind's hover button and modal.** Spec desk idle (no reply coming). `hover` your first message (`.message-user`, or `~"spec desk: this chat reviews"`), wait 1 s: a button "Rewind conversation to this message" (class `droid-rewind-button`) shows in the message's hover strip beside Copy. On-screen capture. Press it: the dialog `#droid-rewind` "Rewind Conversation" with "Are you sure you want to rewind to this message? Changed files will not be reverted.", "Cancel" and "Rewind". Press "Cancel": it closes, the chat unchanged.
18. **`/rewind-conversation` and a rewind done** (rows 154, 155). Pin Spec desk first (its row menu, "Pin"); quote the sidebar. Type `/rewind-conversation`, Enter: the dialog at its pick step, "Pick a message to rewind to. The conversation is restored to just before it.", numbered rows (newest highest) with chevrons. Press the row of `SPEC_REVIEW again`: the confirm step, "Back" and "Rewind". Press "Rewind" ("Rewinding…"): a new chat opens with `SPEC_REVIEW again` in its composer, unsent; Spec desk leaves the sidebar's chats (archived) and the new chat holds the pin in its place. Quote the sidebar before and after; screenshot. Send nothing.

**B12's gaps (the Migration tab, `6cfb738b`)**

19. **The view held on the newest History entry until a scroll or a click** (`qsc`; HANDOFF calls it "Now pinned at the top"). Sidebar → Workstreams (`#droid-workstreams`) → `role:button "Release train"` (listed within about 30 s of the seed) → the lead's chat; side panel home → `#droid-open-migration` (Migration, key M). Within 20 s the tab draws. (a) `tree {target:"#droid-ledger-scroll"}` with boxes: the newest entry "Checks started" (`#droid-ledger-history-h8`) at (or as near as the report's end allows to) the scroll view's top, "Branch cut" (`#droid-ledger-history-h1`) above the view, out of sight. Screenshot. (b) `scroll {target:"#droid-ledger-scroll", dy:-400}` (if nothing moves, `dy:400`; say which moved it): "Branch cut" now in view. Wait 35 s (the report republishes every 30 s): still in view, no jump back. (c) Close the tab, reopen it: held on "Checks started" again. Press `role:button "Details for Fix merged"`: its description opens; wait 35 s: the view stays where it was. Quote the boxes each time.
20. **PR links as pills.** In "Fix merged"'s description and in Now's summary, the pull request links read "acme/web#41" and "acme/web#42", each a pill with a pull-request glyph before the words (zoomed capture). "the plan" stays plain words. Quote the tree lines.
21. **The assignment tooltip in Markdown.** Active → `role:button "Details for Run the checks"`: agents "Builder" and "Agent unavailable". `hover` Builder's row (`~"Open agent session: Builder"`), wait 1.5 s, on-screen capture: a tooltip to the row's **left** reading "Run the unit suite" with "unit" in bold and no asterisks. Hover the "Agent unavailable" row: "Run the integration suite". Quote what you can find in the tree.
22. **The chips' glyphs.** `#droid-ledger-documents`: the "promise" chip with a shield-check glyph, the "plan" chip with a map-arrow-right glyph (zoomed capture; quote the tree lines, icon names if it shows them). Capture only; the user judges.

**The listener (B11) and the look notes**

23. **The flow's face colours** (`f9f694ef`). In the lead's chat: side panel home → `#droid-open-automations` → "Sentry sweep" → its Dashboard (`#droid-pane-dashboard`): on-screen capture of `#droid-pane-flow` (zoomed). Capture only; the user judges.
24. **The TRIAGE tooltip's position.** `hover` the Triage stage in `#droid-pane-flow` (`find "Triage"` inside it; R19 run 2 reached it), wait 1.5 s, on-screen capture. Say where the tooltip draws: beside the stage, or at the pane's top left (run 2's note). Quote its words ("Polls connected integrations and generates signals.").
25. **"Open listener agent", compaction off.** Sentry sweep → Overview: the Listener card; press `#droid-pane-open-listener-agent`. A chat opens: quote its title and the sidebar. In it send `LISTENER_PROBE one`; after the reply run `bun …/r26_droid.ts <P> which LISTENER_PROBE`: it prints the session holding those words. PASS when that id is the seed's `listener` id; else FAIL with both ids.
26. **The retry line's faintness on the wallpaper.** The wallpaper art must show behind chats (Settings → Appearance, as R19 item 1). In the lead's chat send `MODEL_RETRY now`. While "Retrying the model request (attempt 1)..." shows under the prompt, on-screen capture; again at attempt 2 (each about 8 s); then "answered after the retries" arrives. Capture only; the user judges the faintness.

## End

Stop zgx (its pid), its engine (only the one whose exe is the worktree's `target\debug\zeron-engine.exe`), and `serve.ts` (its pid, with its Droid child: `taskkill /PID <serve pid> /T /F`). Run `zgx-test.ps1 -Check` once more. Check with a process list that nothing you started is left, that you stopped nothing else, and that the pid on 37643 is the one you recorded. Report: the table (item, result, one line of proof, screenshot names), every bug and how to reproduce it, what you were unsure of, processes started and stopped.

## Result

Run of 2026-11-17 (session 26, Haiku), on `f9533441` in the zgx-upstream-merge-349f10 worktree. Evidence (git-ignored): `.claude/skills/verify-droid-harness/evidence/20261117T035103Z-r26-in-app/` (`checks.md` and screenshots 01 to 50). PASS 11, FAIL 4, BLOCKED 11. The planning session looked at screenshots 07, 10 and 15. After the End section it checked, read-only, that droid.exe 24384 still holds 37643 (a listener entry with no state, remote port 0) and that no test zgx, test engine or serve.ts was left running.

| # | Result | Proof / why |
|---|---|---|
| 1 | PASS | ⌘K shows "Kestrel notes" with "3 matches" (the brief expected 2 or 1); the session listed twice; the placeholder reads "files", not "settings" |
| 2 | PASS | trust before `isTrusted:false`, after `true`; no dialog |
| 3 | **FAIL** | in the child chat, `/rew` gives "No matching commands" (right); in the top chat, the `/` menu lists only Zeron's commands; compress, handoff, create-skill and rewind-conversation are missing |
| 4 | PASS, bug | card "Awaiting review", Plan tab; **two stacked "Approve Spec" buttons** (both `#droid-plan-approve`, screenshot 10) |
| 5 | PASS | Escape twice leaves the review waiting |
| 6 | PASS | comment card with the words; the quote in the sent message is cut ("un the unit and integr", screenshot 15) |
| 7 | **FAIL** | after Keep iterating the first card reads "Failed", not "Changes requested". The revised ExitSpecMode serve.ts sent ("Release checklist (revised)", with `## Rollback`) draws as "Untitled specification · Failed"; no Plan tab opens. Droid's tool result: "Error: Plan not approved - remaining in Spec Mode. Provide feedback to refine the spec." |
| 8, 9 | BLOCKED | need item 7's revised card |
| 10 | BLOCKED | SPEC_REVIEW again gave an error reply, no new card (carries over from item 7) |
| 11 | BLOCKED | no Propose Mission row within 60 s |
| 12 | BLOCKED | "Compressing history..." seen; the toast wasn't caught |
| 13 | PASS, note | the context breakdown opens; no Skills tab |
| 14 | PASS, note | /handoff opens a new chat with the note; its sidebar title reads "New chat" |
| 15 | BLOCKED | Start is disabled while the box is empty (right); the new chat ended before its first message. The plugins unloaded here (below) |
| 16 | BLOCKED | the inspector has no right-click; the row menu was never reached |
| 17 | BLOCKED | Spec desk never went idle |
| 18 | BLOCKED | row Pin menu not reachable |
| 19 | **FAIL** | (after relaunch) the Migration view stays at the top; scrolling doesn't move it |
| 20 | PASS | acme/web#41 and #42 drawn as pills with glyphs |
| 21 | **FAIL** | agent rows read "Agent unavailable"; no Builder name; no tooltip |
| 22 | PASS (the user judges) | promise and plan chips draw glyphs, screenshot 37 |
| 23, 24 | BLOCKED | Sentry sweep's Dashboard draws no flow |
| 25 | PASS | "Open listener agent" opens the seeded listener session, where LISTENER_PROBE was found |
| 26 | PASS (the user judges how faint) | attempt 1 and 2 lines drawn faint on the wallpaper; "answered after the retries"; no error toast |

**Plugins unloaded mid-run.** At item 15, just after "Start skill creation" (about 04:10:47Z, 3 s after an engine start), zgx logged "The system cannot find the path specified. (os error 3)" for the droid, git and github plugins' `init.luau` under `.daemon-zgx-test\plugins\.loaded\<plugin>\<hash>\`, and the file was there on disk (written 2026-11-16 22:20). From then on, Workstreams and Automations showed "Its plugin isn't on right now." Relaunching the test zgx fixed it. Items 19 to 26 ran after the relaunch. Cause not found yet.

Other notes: the "zgx lint: 24 findings" banner is always up (`session_commands.luau:70:16: lint[update-copy]`); after the relaunch there were "Session not found" watch errors; before the relaunch, more than one of this worktree's zeron-engine processes was alive.

Open: item 3 (top chat menu missing Droid's commands), item 7 (the revised ExitSpecMode draws as failed; blocks 8 to 10), the two Approve Spec buttons, items 19, 21 and 23, the plugin unload, and items 11, 12 and 15 to 18 (rerun once the fixes are in).
