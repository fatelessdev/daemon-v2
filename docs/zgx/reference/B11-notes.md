# B11 notes

Keep-file target: docs/zgx/reference/B11-keep.md (coordinator moved it; handover/ deleted). B7 keep now docs/zgx/reference/zgx-droid-session-watch.md.

WT = .claude/worktrees/zgx-upstream-merge-349f10 (d87a3508)

## Proxy (droid.rs)
- Proxy<S,W,E>: listing (ListMissionsV2 JSON array), chats, live, shared, watching, automations: Automations<E>, sessions: Sessions<W,E>.
- published() = {workstreams, automations, sessions}; showing() = watching ∪ automations.watching ∪ sessions.showing().
- workstreams rows: {id (lead session), chat, title, agents, state, sessions[lead+agents]}.
- listing entry: sessionId, title, updatedAt, agents[{sessionId,title,status,listenerId?,listenerItem?,pullRequests}], spaceId?, cwd, archived.
- automations.rs: Read {want,on_way,finish} pub(super); Landed {Stale,Retry,Done}; READ_BOUND 60s; row_json at ~437 has target_session_id. model_rows(listed) private fn. Row in automations/model.rs 37 {id,name,description,device,listing,pending}. schedule::label(cron)->(String,bool) schedule.rs 1124.

## GPUI listeners.rs (crates/ui/src/harness/listeners.rs, 520 lines) -> carry whole minus agent_of_pull_request? (brief list excludes it; carry anyway? brief list: config_slug, parse_config, badges, automations_by_session, mark, distinct_sources, next_run_label, schedule_line, short_title, Stage)
- Uses roster::Source (roster.rs 80-122, test at 1107-1109), MissionV2Agent/ListenerItem (zeron_proto::mission).
- automations_by_session line 127: next_run_at = listing.next_run_at.filter(!paused)  [item 7: Fru/jru check]
## listener_flow.rs (398 lines) pure, uses listeners::Stage. Carry whole w/ tests.
## GPUI painter crates/ui/src/automations/data_flow.rs: grid lines 0.75 grid colour; dashed connectors 1.5; Source/Tower: fill top/left/right, stroke edges+levels; Cabinet: rim strokes, top fill, slots strokes, walls fill+outline. Source marks size = SOURCE_MARK*scale*0.72 at place(top_center)+offset*scale; empty sources -> one generic mark. Hit footprint per node (x,y,w*scale,(depth+extrusion)*scale) with tooltip; label boxes at label_center, width label_width*scale, h LABEL_BOX_HEIGHT*scale, text uppercase 10pt medium, text colour full if opens else muted; border, raised surface.
- Tooltip: Integrations w/ sources: "{detail}\n\nConnected integrations:\n• A\n• B" (sources = distinct labels); else stage.detail().
- colours: top surface_raised, left surface_card, right surface, outline border, slot border, wall surface, connector text_muted@.72, grid border@.14.
## GPUI pane.rs 123-272: card = card p12 gap12: row [ "Listener" | name tertiary truncate ]; description; "Data sources" label + list (glyph, label, data.label faint) or "No data sources configured"; buttons ghost w/ icon BOT "Open listener agent", FOLDER "Open skills". Dashboard tab: flow (in card) above stats when listener_of.

## Factory
- gMu (i18n-en.js 11102): title "Listener", dataSources "Data sources", noDataSources "No data sources configured", openSkills "Open skills", openListenerAgent "Open listener agent". pMu: listener "Triage", agents "Agents". aFu workstreamDataFlow (15781): nodes integrations/signals/worker/prs label+detail; stages.intake.description "Polls connected integrations and generates signals."
- Occ R:566129: selectableNodeIds = stages whose handler defined (intake->onOpenListener, worker->onOpenAgents, prs->onOpenPullRequests). Handlers optional (R:883887-883893: onShowAgents/onShowPullRequests undefined when parent lacks them). => leaving Agents/PRs out = Factory's own unselectable state.
- Ncc R:566276: [title row: "Listener" ButtonLabel | name Tertiary truncate], description Secondary pre-line, [Xo "Data sources", sources (Lcc: glyph n1o slug, label, data.label tertiary truncate) or noDataSources Tertiary], buttons (Secondary Sm, Bot icon / Folder icon) only if any handler. testid mission-automation-listener-setup.
- Overview: children [card, sections, events] gap 24 (R:883650). Dashboard: column gap16 [Occ, stats] (R:883700-883716).
- Pane listener lookup R:883881-883900: automation.targetSessionId -> badges.get.

## More facts (read)
- Fru R:896520-896551: id uuid??id; isPaused status===Paused; nextRunAt = s.nextRunAt ?? (paused ? undef : jru(schedule, now)); sort name.localeCompare. GPUI listeners.rs:127 drops nextRunAt when paused + no schedule fallback => differs on both. jru: oyr(schedule,new Date(now)) >0 -> ISO(now+n). oyr = PPi(t)?.(e) ?? 0 (R:161239); PPi daily/weekly/monthly at bmt=9:00 UTC (Monday for weekly, 1st for monthly), cron: minute PB 0-59, hour 0-23, month 1-12 names ixe, dom 1-31, dow 0-7 %7 names nxe; start = now sec0 +1min; up to iyr=4*365+2 days; dom&dow both restricted => OR else AND. zgx schedule.rs has `expand`=PB, CRON_DAYS/CRON_MONTHS, fields()=lit.
- Factory pcu R:901964: listener configs polled with pollMode Background (60s, E8e R:738254 {Active 15s, Background 60s, Off}) only when enabled && some agent has listenerId (gcu); else Off and badges = empty map hcu. bgn R:899153 shared listing query, retry false. fcu R:901908: per doc query key (spaceId, id, version), staleTime inf, retry false, H7r(body) ?? null.
- GPUI shared_files_view.rs 505-690: LIST_SHARED_FILES {spaceId} -> {documents, truncated}; configs: docs with file none && config_slug; cache (id,version)->Option<Config>; failed call (Err) skipped, retried next listing. READ_SHARED_FILE {spaceId, documentId} -> {document, text?} | notFound.
- SharedDocument camelCase: id, path, version, updatedAt?, retiredAt?, file?.
- Engine methods: "ListSharedFiles", "ReadSharedFile" (crates/rpc/src/lib.rs 589,593).
- canvas API (zgx-script canvas.rs): c:fill(path, paint), c:stroke(path, paint, width, {dash={9,6}, join, cap}), c:line(x1,y1,x2,y2,paint,w,opts), c:text, ui.path():move():line():close(). Colours "$token" or "#rrggbbaa". ui.theme.get("border") -> hex string. absolute = true, left, top, w, h on nodes.
- Icons: zgx icon_svgs has no connector logos (bell, bot, folder exist); only assets/icons/github-mark.svg (ds/github_block.luau 75 ui.svg src tint currentColor). GPUI source_glyph: github -> GITHUB_MARK else BELL.
- Pane: auto_pane.luau Pane.View(props.chat); sessions_of(rows, chat); detail(row, back) has Tabs overview/dashboard; P.go_to_session(session, title) (auto_parts 65) -> droid.automation.open_session -> Asked::Session.
- grants.rs:80 OWN_ACTIONS (Zeron file; add droid_watch_listeners).
- Test: page_tests.rs page_in(fixture, more); tab mounts via `.plugin-tab.plugin-droid` with provide tab {kind="droid-automations", data={chat}} (zeron.luau 501).

## Progress (session after net errors)
DONE (worktree): schedule.rs until_next (+test); listeners.rs (zgx/src/plugins/droid); listener_flow.rs (+shapes, no dashes); shared_folder.rs (Folders, Pace, Listed, Start, ReadTry, on_way); automations.rs Automations::rows(); droid.rs (mods, fields listening/folders, published listeners + row.listener, showing, listen, read_listeners, listeners(now), configs, LISTENERS, listener_config, test a_shown_workstream_publishes...); listeners_bridge.rs; bridge.rs (droid_watch_listeners action, droid_listeners_listed after droid_listed); grants.rs OWN_ACTIONS += droid_watch_listeners.
Factory pcu enabled = Pf R:904545-904561 (agents|prs|automations tab active or O).
TODO: droid.luau listeners(ws|fn); auto_pane card + flow (auto_flow.luau new); locales en.json; fixture ui/droid_automations_pane_fixture.luau; page test; row 126; keep-file docs/zgx/reference/B11-keep.md.
