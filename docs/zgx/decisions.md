Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`. Section numbers (4.4, 5.6, 6a, R8, Q11) are kept from when this was one file, and `HANDOFF.md` says which file holds each.

## 8. Questions and answers

### Answered 2026-11-14

- **Q1 Vehicle.** Not settled; the user proposed a third shape instead of a template: **Droid as an ordinary harness in Zeron's own interface**, the way Claude Code and Codex are, taking the best of upstream's Factory client and Daemon's, with **missions, automations and workstreams as plugins if that is possible**. Facts bearing on it:
  - Droid already *is* an ordinary harness at the engine level (`HarnessId::Droid`); "harness mode" is only the GPUI interface. In zgx a Droid chat should open in the stock chat screen with little work (phase 1 tests this).
  - Upstream's "Factory client" is the generic ACP adapter, not a Droid driver (R10).
  - Plugins as documented cannot read mission or workstream state or full transcript parts. Making them able needs a small host API for plugins (R11). If R11 says yes, the shape is: stock Zeron v3 + Droid harness + a host module + Daemon's built-in plugins, and a template only if some screen cannot be done otherwise.
  - Correction recorded for the user: a template is not a plugin. A plugin is a sandboxed add-on; a template is Zeron's own interface files replaced one by one, with full powers.
- **Q2 Layout.** AGENTS.md's "Factory layout" rule is treated as possibly stale. New rule from the user: **where Zeron v3 already does what Daemon/Factory does, use Zeron's. Where it doesn't but the feature can be expressed with Zeron's primitives, make a mockup artifact and the user decides.** Per screen, to save cost (R13). AGENTS.md is not yet edited for this; ask before changing it.
- **Q3 GPUI code.** Freeze it now, keep it compiling as the reference and daily app, delete at parity.
- **Q4 Extras.** List them first; the user decides per item (R12).

### Answered 2026-11-14 (second round)

- **Q5 Vehicle: decided.** Plugins first, extended where needed; template for layout and chat rendering; in-place edits last (4.1). This supersedes section 4's "official Daemon template" recommendation and ledger row 1.
- **Q4 Extras: decided.** Drop the lagoon scene (`crates/scene/lagoon.rs`, `ui/theme_scene.rs`). Keep the chat wallpaper option: zgx has its own (`settings/wallpaper.luau`, `#new-chat-background`, the `wallpaper` plugin setting), so check whether zgx's already covers Daemon's before porting anything. Extra themes: the user isn't sure Daemon added any; R12 shrinks to checking `crates/theme/src/builtins` and `browser/inline_page.rs`.
- **Q6 Sign-in: confirmed.** No Zeron account; Daemon goes straight to the local profile, no intro or sign-in screen.

### Answered 2026-11-14 (session 5)

- **Archiving a working Droid chat: keep Zeron's** (Archive is disabled until the chat is stopped). The user: when the behaviour is almost the same, change Zeron as little as possible. Needs a row in `references/factory-deviations.md` when the zgx sidebar work lands (Factory asks and offers "Stop and archive").
- **Autonomy: Droid's levels go in Zeron's own access chip** ("can't we show our droid's permissions level the same way"), not in the model menu. Fact for the builder: in zgx the chip's three choices are fixed for every agent (`ui/ds/composer.luau:369`, `src/chat.rs:5746`, `:3315`); it was the GPUI app whose chip followed the agent (`access_modes()`). So this is the small hook of 5.8's way (2): the host sends a Droid chat's four levels and the chip draws what it is given.
- **Queue: keep Zeron's** ("yes keep zeron's"), after seeing both set side by side. A Droid chat's queue in zgx is Zeron's one list with Steer and reorder; Factory's two headings and Clear all are not built. Needs a row in `references/factory-deviations.md`; closes the handoff prompt's step 1b.

### Answered 2026-11-15 (session 11)

- **Ctrl+L stays Zeron's.** Asked: Factory cycles Droid's autonomy level with Ctrl+L, zgx binds Ctrl+L on Windows to "Open Location" (`apps/zgx/ui/screens/shell/keys.luau:50`). The user picked "Zeron keeps Ctrl+L": the level is picked from the access chip only, and the missing key is a deviation row (B3).
- **Research on Fable, building on Opus.** "im running multiple acounts multiple sessions and doing research only with fable and implementing with opus ... cease all research (complete the ongoain one) and only focus on building and implementing". Findings an Opus session wrote are marked so; the user let 5.14 stand without a Fable check, since B4 was already built on it. Memory `research-on-fable-build-on-opus`.
- **Build only on ticked-off research.** The user: "work shall be only started on the ticked off research ... or first do research then build it". A piece is briefed and built only when its R8 row (or research step) is ticked; otherwise it is researched first (on a Fable session). Memory `build-only-on-ticked-research`.
- **Deviation 117 (the autonomy chip's icon is the nearest Zeron mode's):** "all good".
- **Droid's features on the phone:** "record it as backlog/future work" (`references/backlog.md`, last item). The server would carry them unchanged; the phone apps need native screens.
- **The mockups (R13): this session makes them** ("for the mockups you make them"), in place of the Sonnet 5.5 subagent R13 named. Automations first (its research is ticked, 5.14).
- **Deviation 120 (Shift+Tab for Spec):** "leave it out for now but keep as a known deviation".
- **B4's commit waits for the Automations page** (asked "Commit B4 now on its tests?", answered "Wait for the page"); B4 and B5 are committed after the page is seen in zgx.
- **The Automations mockup is approved** ("the automations on zgx pages look good"), with: "make sure they're heavily inspired / use the same design language as the overall zeron v3 app on zgx and use the same primitives where possible". The page opens from a sidebar row under Workstreams, as drawn.
- **Fullscreen on the run page: build it** (deviation 68's gap closes on zgx).
- **Create with Droid's draft drops "with Factory"** ('Create an automation named "…"'), airgap.
- **Build in parallel where pieces are isolated** ("can you work on isolated build/implemetation items parallelly to speed up??"): subagents on files that don't overlap, in the one worktree; cargo's lock queues their builds; only one of them runs a test zgx at a time.
- **In-app checks on Sonnet, not Opus** (the user: "cant we do it using a cheaper model like haiku or sonnet to save on usage??", after B5 used 26% to 69% of the 5-hour window in 50 minutes). The builder (Opus) writes the code, its tests and notes for the checker; a Sonnet subagent then runs the in-app check through the inspector and writes the repeatable check script, from the builder's notes and the verify skill; bugs it finds go back to the builder. Sonnet rather than Haiku: the test-port safety rule and judging screenshots against the mockup need care. First used for B5. The user added: a check the builder has already driven is not run again on Sonnet; the rule applies from the next build on ("if its done with the driving tests dont ask sonnet to do it but remember from next time").

### Still open

- Q8. Answered 2026-11-14: one sidebar for every harness, no Droid-only filter ("nah im cool").
- Q9. Answered 2026-11-14: "due to lacking zeron primitives reverse that". Done: `docs/adr/0005-droid-lives-in-zerons-zgx-interface.md` supersedes ADR 0003; AGENTS.md's "Native, not a wrapper" section now states the zgx direction, the layout rule and the placement rule; the GPUI harness mode is marked frozen there. Uncommitted, for the user to read.
- Q10. Answered 2026-11-14: **Droid is a delegation target** ("keep it as a delegation target"). The `delegable` filter in `crates/mcp/src/tools.rs`, which hides Droid from other agents' delegation lists because of the old app mode, comes out when the modes do (B1, not inside the B0 merge). Add the row to `references/factory-deviations.md` in that change if Factory differs.
- Q11. 2026-11-14, reverses Q6: **the user wants to sign in to a Zeron account** ("no i want to sign in now"), after learning what the account is for (sync, other devices, Cloud). So Daemon keeps Zeron's sign-in instead of skipping to the local profile. A development build signs in to staging unless `ZERON_ZGX_ENV=production` (`apps/zgx/src/auth.rs:33`: edge.zeron.sh, callback port 27641). Open, to settle before a signed-in Daemon is the daily app: what a fork's engine sends to Zeron's servers (Daemon's extra doc fields, the Droid harness id their other clients don't know, mission docs), and whether Droid chats should sync at all (seam 2 keeps Droid transcripts out of the doc).
- Q12. 2026-11-14, the user's condition on Q11: sign-in is wanted **only if** it costs nothing, needs no self-hosting, and lets the phone drive this machine with **Droid transcripts working remotely too**, "like t3code" (host runs the agents, phone is a client). Known: zeron.sh says "every device you own can pilot them", iOS and Android apps exist (`apps/ios`, `apps/android`, both on `crates/mobile`), no price is published anywhere found. A Droid chat's transcript is served by the engine through the same `WatchDocMessages` as any chat (`crates/engine/src/droid_transcript.rs`, `rpc.rs:3936`), and control calls forward to the host over the relay (`rpc.rs:53`), so a remote viewer that asks the host gets Droid's messages; one that reads only the synced doc does not (seam 2 keeps them out of the doc). **To verify before promising it:** which of the two the phone does; whether the stock phone apps, built without `HarnessId::Droid`, show or choke on a Droid chat (else Daemon builds its own Android app from `apps/android`); whether an account and relay use are free.
- Q7. Moot: upstream was merged first (`eca9a70f`, session 2).
- Q13. Answered 2026-11-14 (session 7): **a run parked between turns does not hold the mirror; only a run in a turn does** (the user chose the lean). Built by session 7's subagent.
- Q14. Answered 2026-11-14 (session 7): **yes, the real-Droid test run stands in for the user's in-app try** for the mirror work, so it was committed (`81f3f812`). Memory `test-it-yourself` updated.

- **Q15 (2026-11-15, session 10): what "Worked for" measures on a Droid turn.** Asked because the chat's own device timed a turn from Droid's first message (1s for a 21-second turn) and the mirror from the person's message. The user: "Yes, from the send". Built as `62f47c39`; `briefs/mirror.md`, "Session 10".
- **2026-11-15, session 10: the installed Daemon must not be disturbed by test runs** (the user: "is there a way to not ufck the existing daemon that is running???"). The test zgx is never launched without a `serve.ts` Droid's port, its own data folder and Droid home; the rule is in `HANDOFF.md`, "Where it stands", and the skill's check refuses without the port.
