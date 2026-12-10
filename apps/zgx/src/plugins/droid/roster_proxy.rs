//! The proxy's side of a workstream's roster (roster.rs, lead_cards.rs):
//! what it reads for each shown roster from what the window already holds
//! (the listing, the chats, the broadcast, the chats on show), and what it
//! publishes, as `roster = { [workstream] = { state, chat?, rows, waiting,
//! card?, line? } }` (the keep-file B17a-keep.md says what each holds).
//! Pure: roster_bridge.rs spawns and publishes.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Duration;

use serde_json::{Map, Value as Json, json};
use zeron_proto::droid_session::AttentionRequest;
use zeron_proto::mission::{MissionV2Agent, MissionV2AgentStatus};

use super::session_watch::Target;
use super::{Chat, Proxy, REFRESH, agent_requests, lead_cards, roster};

impl<S, W, E> Proxy<S, W, E> {
    /// Whether the broadcast watch, the chats and the listing's re-read are
    /// held: a page shows the workstreams, or a roster shows.
    pub fn held(&self) -> bool {
        !self.watching.is_empty() || self.roster.wanted()
    }

    /// How long until the listing is read again while held: `PACE` while a
    /// roster shows (Factory's agents query, `M4e`), else `REFRESH`.
    pub fn pace(&self) -> Duration {
        if self.roster.wanted() { roster::PACE } else { REFRESH }
    }

    /// Workstream `workstream`'s lead chat: the one on this device that
    /// holds its session, else any lead chat that does, else the lead chat
    /// whose id it is (a lead whose session hasn't started: its row's id is
    /// its chat's). Prefers unarchived chats across all three tiers, falling
    /// back to archived matches only when no active chat exists.
    fn lead_chat(&self, workstream: &str) -> Option<&Chat> {
        let here = self.here.as_deref();
        let pick = |archived: bool| {
            let holds = |c: &&Chat| c.archived == archived && c.session.as_deref() == Some(workstream);
            self.chats
                .iter()
                .filter(holds)
                .find(|c| Some(c.device.as_str()) == here)
                .or_else(|| self.chats.iter().filter(holds).find(|c| c.lead))
                .or_else(|| self.chats.iter().find(|c| c.archived == archived && c.lead && c.id == workstream))
        };
        pick(false).or_else(|| pick(true))
    }

    fn workstream_device(&self, workstream: &str) -> Option<String> {
        self.lead_chat(workstream).map(|c| c.device.clone()).filter(|d| self.here.as_deref() != Some(d.as_str()))
    }

    /// Plugin `plugin` showing workstream `workstream`'s roster, or no
    /// longer: the lead's chat watched or let go.
    pub fn roster_show(&mut self, plugin: &str, workstream: &str, on: bool) -> roster::Watches<W> {
        let chat = self.lead_chat(workstream).map(|c| c.id.clone());
        self.roster.show(plugin, workstream, on, chat.as_deref())
    }

    /// The window's chats read again: each shown roster's lead chat, as it
    /// is now.
    pub fn roster_chats_read(&mut self) -> roster::Watches<W> {
        let chats: HashMap<String, String> =
            self.roster.workstreams().filter_map(|w| Some((w.clone(), self.lead_chat(w)?.id.clone()))).collect();
        self.roster.chats_read(|w| chats.get(w).cloned())
    }

    /// A frame of a lead's `WatchMission`.
    pub fn roster_heard(&mut self, workstream: &str, ticket: u64, frame: &Json, now_ms: i64) -> roster::Heard {
        self.roster.heard(workstream, ticket, frame, &self.listed, now_ms)
    }

    /// Whether `session` is a shown roster's lead or one of its listed
    /// agents: its broadcast moves what's published.
    pub(super) fn rostered(&self, session: &str) -> bool {
        self.roster.workstreams().any(|w| w == session || self.listed_agents(w).iter().any(|a| a.session_id == session))
    }

    /// Workstream `workstream`'s agents as listed, in the listing's order.
    fn listed_agents(&self, workstream: &str) -> Vec<MissionV2Agent> {
        self.listing
            .as_ref()
            .and_then(Json::as_array)
            .into_iter()
            .flatten()
            .find(|w| w["sessionId"].as_str() == Some(workstream))
            .map(|w| w["agents"].as_array().into_iter().flatten().filter_map(|a| serde_json::from_value(a.clone()).ok()).collect())
            .unwrap_or_default()
    }

    /// The active chats on this device bound to a session that isn't a lead's
    /// (an agent's child chat), by session.
    fn agent_chats(&self) -> HashMap<&str, &Chat> {
        let here = self.here.as_deref();
        self.chats
            .iter()
            .filter(|c| !c.lead && !c.archived && Some(c.device.as_str()) == here)
            .filter_map(|c| Some((c.session.as_deref()?, c)))
            .collect()
    }

    /// The lead's Droid working state as last broadcast; idle when none was
    /// heard (`wcu`'s `?? Ai.Idle`).
    fn lead_state(&self, workstream: &str) -> &str {
        self.roster.broadcast.get(workstream).map_or("idle", |l| l.state.as_str())
    }

    /// Workstream `workstream`'s roster as it reads now.
    fn team(&self, workstream: &str, now_ms: i64) -> Vec<roster::Agent> {
        let listed = self.listed_agents(workstream);
        let (snapshot, spawns) = self.roster.lead(workstream);
        // (`pF`: the title the app last heard; an agent's is its chat's,
        // which a rename changes, Q3.)
        let titles: HashMap<String, String> =
            self.agent_chats().into_iter().filter_map(|(s, c)| Some((s.to_string(), c.title.clone()?))).collect();
        let mut requests = self.agent_requests.all();
        let device = self.workstream_device(workstream);
        for a in &listed {
            if a.status == MissionV2AgentStatus::Archived {
                continue;
            }
            let target = Target { session: a.session_id.clone(), device: device.clone() };
            if self.sessions.watches(&target) {
                let open = self.sessions.attention_for(&target);
                if open.is_empty() {
                    requests.remove(&a.session_id);
                } else {
                    requests.insert(a.session_id.clone(), open.to_vec());
                }
            }
        }
        roster::agents(&roster::Inputs {
            listed: &listed,
            snapshot,
            broadcast: &self.roster.broadcast,
            spawns,
            lead_working: self.lead_state(workstream) != "idle",
            titles: &titles,
            unread: self.roster.unread(),
            returned: self.roster.returned(),
            requests: &requests,
            now_ms,
        })
    }

    /// What a Tasks tab says of the sessions its tasks link (`J4h`'s
    /// `sessions`): the lead (its chat's title; waiting on you while it
    /// asks, working while Droid works) and each roster agent, by name and
    /// status.
    pub fn task_sessions(&self, workstream: &str, now_ms: i64) -> super::tasks::Sessions {
        let mut out: super::tasks::Sessions = self
            .team(workstream, now_ms)
            .into_iter()
            .filter(|a| a.pending.is_none())
            .map(|a| (a.session, (Some(a.name), Some(a.status.key()))))
            .collect();
        let lead = self.lead_chat(workstream);
        let status = if lead.is_some_and(|c| self.roster.asking.contains(&c.id)) {
            Some("waiting_on_you")
        } else if self.lead_state(workstream) != "idle" {
            Some("working")
        } else {
            None
        };
        out.insert(workstream.to_string(), (lead.and_then(|c| c.title.clone()), status));
        out
    }

    /// The agents whose sessions are watched for their doc requests: every
    /// non-archived agent the shown rosters list, on its lead's device (another
    /// device's named, as `roster_opening` names it), skipping agents whose
    /// target is already watched by an open chat in `self.sessions`.
    pub fn agent_requests_wanted(&self) -> BTreeMap<String, Target> {
        let mut wanted = BTreeMap::new();
        for w in self.roster.workstreams() {
            let device = self.workstream_device(w);
            for a in self.listed_agents(w) {
                if a.status == MissionV2AgentStatus::Archived {
                    continue;
                }
                let target = Target { session: a.session_id.clone(), device: device.clone() };
                if self.sessions.watches(&target) {
                    continue;
                }
                wanted.insert(a.session_id, target);
            }
        }
        wanted
    }

    /// What Open file or Dismiss on workstream `workstream`'s card clears:
    /// `DroidSessionAction` params, one per request, over the lead's session
    /// and its listed agents' (`Fas`). The lead's requests (and any open agent
    /// chat's requests) are read from `self.sessions` (session_watch.rs).
    pub fn attention_clears(&self, workstream: &str, clear: &agent_requests::Clear) -> Vec<Json> {
        let lead = self.lead_chat(workstream);
        let device = self.workstream_device(workstream);
        let lead_target = lead.map(|_| Target { session: workstream.to_string(), device: device.clone() });
        let lead_requests = lead.map_or(&[][..], |c| self.sessions.attention(&c.id));
        let agents = self.listed_agents(workstream);
        let mut sessions: Vec<(&str, &[AttentionRequest])> = vec![(workstream, lead_requests)];
        let mut targets: HashMap<&str, Target> = HashMap::new();
        for a in &agents {
            let target = Target { session: a.session_id.clone(), device: device.clone() };
            let reqs = if self.sessions.watches(&target) {
                targets.insert(a.session_id.as_str(), target.clone());
                self.sessions.attention_for(&target)
            } else {
                if let Some(t) = self.agent_requests.target(&a.session_id) {
                    targets.insert(a.session_id.as_str(), t.clone());
                }
                self.agent_requests.of(&a.session_id)
            };
            sessions.push((a.session_id.as_str(), reqs));
        }
        agent_requests::clears(clear, &sessions)
            .into_iter()
            .filter_map(|(session, request)| {
                let target = if session == workstream { lead_target.as_ref() } else { targets.get(session.as_str()) }?;
                Some(agent_requests::clear_params(target, &request))
            })
            .collect()
    }

    /// The unread marks brought up to date with what each shown roster
    /// reads and which chats are on show: whether one moved.
    pub fn roster_settle(&mut self, now_ms: i64) -> bool {
        let visible: HashSet<String> =
            self.agent_chats().into_iter().filter(|(_, c)| self.sessions.shown(&c.id)).map(|(s, _)| s.to_string()).collect();
        let teams: Vec<Vec<roster::Agent>> = self.roster.workstreams().map(|w| self.team(w, now_ms)).collect();
        let mut moved = false;
        for team in teams {
            moved |= self.roster.settle(&team, |s| visible.contains(s));
        }
        moved
    }

    /// `roster`: each shown workstream's `{ state ("loading" until a read
    /// has answered, "failed" when none ever listed, else "ready"), chat (the
    /// lead's), rows (in the groups' order, each sorted, roster.rs `row`),
    /// waiting (the agents with a live request, `xYd`: the Agents button's
    /// badge, R:785182), card?, line? (lead_cards.rs) }`.
    pub fn roster_published(&self, now_ms: i64) -> Json {
        let mut out = Map::new();
        for w in self.roster.workstreams() {
            let team = self.team(w, now_ms);
            let lead = self.lead_chat(w);
            let state = match (self.answered, &self.listing) {
                (false, _) => "loading",
                (true, None) => "failed",
                (true, Some(_)) => "ready",
            };
            let line = lead_cards::line(
                &team,
                lead_cards::Lead {
                    state: self.lead_state(w),
                    asks: lead.is_some_and(|c| self.roster.asking.contains(&c.id)),
                    archived: lead.is_some_and(|c| c.archived),
                },
            );
            out.insert(
                w.clone(),
                json!({
                    "state": state,
                    "chat": lead.map(|c| c.id.as_str()),
                    "waiting": team.iter().filter(|a| a.attention.is_some()).count(),
                    "card": lead_cards::card(&team),
                    "line": line,
                    "rows": roster::sorted(team).iter().map(roster::row).collect::<Vec<_>>(),
                }),
            );
        }
        Json::Object(out)
    }

    /// Agent `session` of workstream `workstream` opened from its roster
    /// (a click, `$ru`): `OpenDroidChild`'s params, its lead's chat the
    /// parent (another device's names it, as the GPUI shell's
    /// `open_droid_child`), its name the roster's; its unread mark cleared
    /// (R:904482). A row that isn't a listed agent (a pending spawn's, whose
    /// click Factory drops) opens nothing.
    pub fn roster_opening(&mut self, workstream: &str, session: &str) -> Result<Json, String> {
        if !self.listed_agents(workstream).iter().any(|a| a.session_id == session) {
            return Err("not listed".into());
        }
        let lead = self.lead_chat(workstream).ok_or("The workstream's lead has no chat")?;
        let mut params = json!({
            "parentChatId": lead.id,
            "sessionId": session,
            "kind": "agent",
            "title": self.agent_name(session),
        });
        if self.here.as_deref() != Some(lead.device.as_str()) {
            params["targetDeviceId"] = json!(lead.device);
        }
        // (Published by the bridge as it answers.)
        self.roster.open(session);
        Ok(params)
    }

    /// Any listed agent's name, as the roster names it (R:902240): for the
    /// lead's agent tool rows in the transcript (findings 5.11's hook 4),
    /// which can't read a plugin's shared.
    pub fn agent_name(&self, session: &str) -> Option<String> {
        let listed = self
            .listing
            .as_ref()
            .and_then(Json::as_array)
            .into_iter()
            .flatten()
            .flat_map(|w| w["agents"].as_array().into_iter().flatten())
            .find(|a| a["sessionId"].as_str() == Some(session))?;
        let heard = self.agent_chats().get(session).and_then(|c| c.title.clone());
        Some(roster::name(heard.as_deref(), listed["title"].as_str(), session))
    }

    /// Every listed workstream's agents by name, and each lead by its
    /// chat's title (or none: "orchestrator"), as Factory's chat names them
    /// (`missionPeerNames`, R:875031): for the transcript's agent tool rows
    /// (src/droid_agent_group.rs).
    /// The workstream leads' chats (Missions 2.0, not archived), for the
    /// message box's words in them (ui/screens/chat/droid_words, H4).
    pub fn lead_chats(&self) -> Vec<String> {
        self.chats.iter().filter(|c| c.lead && !c.archived).map(|c| c.id.clone()).collect()
    }

    /// The window's lead chats with their workstream and its shared folder's
    /// space, `{ chat: { workstream, space } }`: what a file link in one of
    /// them is checked against (B16e, ui/screens/chat/droid_links.luau).
    pub fn lead_spaces(&self) -> Json {
        let mut out = serde_json::Map::new();
        for w in self.listing.as_ref().and_then(Json::as_array).into_iter().flatten() {
            let (Some(lead), Some(space)) = (w["sessionId"].as_str(), w["spaceId"].as_str()) else { continue };
            if let Some(chat) = self.lead_chat(lead).filter(|c| !c.archived) {
                out.insert(chat.id.clone(), serde_json::json!({ "workstream": lead, "space": space }));
            }
        }
        Json::Object(out)
    }

    pub fn peers(&self) -> crate::droid_agent_group::Peers {
        let mut peers = crate::droid_agent_group::Peers::default();
        for w in self.listing.as_ref().and_then(Json::as_array).into_iter().flatten() {
            let Some(lead) = w["sessionId"].as_str() else { continue };
            peers.leads.insert(lead.to_owned(), self.lead_chat(lead).and_then(|c| c.title.clone()));
            for a in w["agents"].as_array().into_iter().flatten() {
                if let Some(session) = a["sessionId"].as_str()
                    && let Some(name) = self.agent_name(session)
                {
                    peers.names.insert(session.to_owned(), name);
                }
            }
        }
        peers
    }
}

#[cfg(test)]
mod tests {
    use super::super::Heard as Broadcast;
    use super::*;
    use zeron_proto::mission::{AgentAttention, MissionSnapshot, WorkerActivity};

    type Plain = Proxy<(), (), ()>;

    fn chat(id: &str, device: &str, session: &str, extra: Json) -> Json {
        let mut c = json!({ "id": id, "deviceId": device, "title": null, "archived": false, "createdAt": "2026-11-01T00:00:00Z", "harnessSessionId": session, "parentChatId": null, "config": null });
        for (k, v) in extra.as_object().cloned().unwrap_or_default() {
            c[k] = v;
        }
        c
    }

    fn names(roster: &Json) -> Vec<&str> {
        roster["rows"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap()).collect()
    }

    /// A shown roster as a person meets it: the lead's watch on its chat
    /// (another device's here), its frames and the broadcast moving the
    /// rows, an agent not listed read once (Q7), the unread mark lit and
    /// cleared by opening (Q4), the open under the lead's chat, the listing
    /// at `PACE` only while shown.
    #[test]
    fn a_shown_roster_follows_its_lead_and_opens_an_agent_under_it() {
        let mut p = Plain::default();
        let v2 = json!({ "harness": "droid", "modelOptions": { "missionMode": "v2" } });
        p.chats_read(
            Some("d"),
            &json!([
                chat("c-lead", "far", "lead", json!({ "config": v2 })),
                chat("c-a1", "d", "a1", json!({ "parentChatId": "c-lead", "title": " Renamed " })),
            ]),
        );
        assert!(!p.held());
        let w = p.roster_show("plug", "lead", true);
        assert_eq!(w.tries, vec![roster::Try { workstream: "lead".into(), chat: "c-lead".into(), ticket: 1 }]);
        assert!(p.held() && p.pace() == roster::PACE);
        assert!(p.roster.started("lead", 1, ()).is_none());
        assert_eq!(p.roster_published(0)["lead"]["state"], "loading");
        let read = p.read_wanted().unwrap();
        p.read_answered(
            read,
            Some(json!([{ "sessionId": "lead", "agents": [
                { "sessionId": "a1", "status": "idle", "title": "Parser" },
                { "sessionId": "a2", "status": "waiting_on_you", "title": "Tests", "pendingPermissions": 1 },
            ] }])),
        );
        // The lead at work and a spawn in flight: a "New agent" row.
        assert_eq!(p.heard(&json!({ "sessionId": "lead", "state": "executing_tool", "changedAtMs": 5 })), Broadcast::Moved);
        let mut mission = MissionSnapshot::default();
        mission.worker_activity.insert("a1".into(), WorkerActivity { state: "executing_tool".into(), changed_at_ms: 9 });
        let frame = json!({ "mission": mission, "spawns": [{ "toolUseId": "t1", "title": "Docs", "calledAtMs": 0, "settled": false, "failed": false }] });
        assert_eq!(p.roster_heard("lead", 1, &frame, 10), roster::Heard { moved: true, read: false });
        assert!(p.roster_settle(10), "a2 came to wait unseen");
        let r = &p.roster_published(10)["lead"];
        assert_eq!((&r["state"], &r["chat"], &r["waiting"]), (&json!("ready"), &json!("c-lead"), &json!(0)));
        assert_eq!(names(r), ["Tests", "Docs", "Renamed"], "waiting, working (by name), the frame's a1 live");
        assert_eq!((&r["rows"][0]["unread"], &r["rows"][0]["line"]), (&json!(true), &json!("Needs your approval")));
        // A shown agent's broadcast moves its row when only its time moved.
        let a2 = |at: i64| json!({ "sessionId": "a2", "state": "waiting_for_tool_confirmation", "changedAtMs": at });
        assert_eq!(p.heard(&a2(20)), Broadcast::Moved);
        assert_eq!(p.heard(&a2(30)), Broadcast::Moved, "its since moved");
        assert_eq!(p.heard(&a2(30)), Broadcast::Same);
        // An agent the frame names that isn't listed: read once (Q7).
        mission.agent_attention.insert("a9".into(), AgentAttention::Question);
        let frame = json!({ "mission": mission, "spawns": [] });
        assert_eq!(p.roster_heard("lead", 1, &frame, 11), roster::Heard { moved: true, read: true });
        assert_eq!(p.roster_heard("lead", 1, &frame, 12), roster::Heard { moved: false, read: false });
        // Opened: under the lead's chat, on its device, named as the row; the mark gone.
        assert_eq!(
            p.roster_opening("lead", "a2"),
            Ok(json!({ "parentChatId": "c-lead", "sessionId": "a2", "kind": "agent", "title": "Tests", "targetDeviceId": "far" }))
        );
        assert_eq!(p.roster_published(12)["lead"]["rows"][0]["unread"], false);
        assert_eq!(p.roster_opening("lead", "a9"), Err("not listed".into()), "only a listed agent opens");
        assert_eq!(p.agent_name("a1").as_deref(), Some("Renamed"));
        let w = p.roster_show("plug", "lead", false);
        assert_eq!((w.let_go.len(), p.held(), p.pace()), (1, false, REFRESH));
        assert_eq!(p.heard(&a2(40)), Broadcast::Same, "no roster shows it");
    }

    #[test]
    fn active_chats_win_over_archived_duplicates_across_roster_and_space_lookups() {
        let mut p = Plain::default();
        let v2 = json!({ "harness": "droid", "modelOptions": { "missionMode": "v2" } });
        p.chats_read(
            Some("d"),
            &json!([
                chat("c-lead-old", "d", "lead", json!({ "config": v2, "archived": true, "title": "Old Lead" })),
                chat("c-lead-new", "d", "lead", json!({ "config": v2, "archived": false, "title": "Active Lead" })),
                chat("c-a1-old", "d", "a1", json!({ "parentChatId": "c-lead-old", "archived": true, "title": "Old Agent" })),
                chat("c-a1-new", "d", "a1", json!({ "parentChatId": "c-lead-new", "archived": false, "title": "Active Agent" })),
                chat("c-only-archived", "d", "lead-arch", json!({ "config": v2, "archived": true, "title": "Archived Only" })),
            ]),
        );
        p.roster_show("plug", "lead", true);
        p.roster_show("plug", "lead-arch", true);
        let read = p.read_wanted().unwrap();
        p.read_answered(
            read,
            Some(json!([
                { "sessionId": "lead", "spaceId": "sp-1", "agents": [{ "sessionId": "a1", "status": "working", "title": "Parser" }] },
                { "sessionId": "lead-arch", "spaceId": "sp-2", "agents": [{ "sessionId": "a2", "status": "working", "title": "Worker" }] },
            ])),
        );
        assert_eq!(p.lead_chat("lead").map(|c| c.id.as_str()), Some("c-lead-new"));
        assert_eq!(p.lead_chat("lead-arch").map(|c| c.id.as_str()), Some("c-only-archived"));
        assert_eq!(p.agent_name("a1").as_deref(), Some("Active Agent"));
        assert_eq!(p.lead_spaces(), json!({ "c-lead-new": { "workstream": "lead", "space": "sp-1" } }));

        let published = p.roster_published(10);
        assert_eq!(published["lead"]["chat"], "c-lead-new");
        assert_eq!(published["lead"]["line"], json!({ "working": 1, "live": false }));
        assert_eq!(names(&published["lead"]), ["Active Agent"]);
        assert_eq!(published["lead-arch"]["chat"], "c-only-archived");
        assert_eq!(published["lead-arch"]["line"], Json::Null, "archived-only lead suppresses activity line");
    }

    #[test]
    fn agent_requests_skips_archived_and_open_agents_while_preserving_attention_and_clears() {
        use zeron_proto::droid_session::{AttentionRequest, DroidSessionState};

        let mut p = Plain::default();
        let v2 = json!({ "harness": zeron_proto::DROID_SLUG, "modelOptions": { "missionMode": "v2" } });
        let droid_cfg = json!({ "harness": zeron_proto::DROID_SLUG });
        let chats = json!([
            chat("c-lead", "d", "lead", json!({ "config": v2 })),
            chat("c-open", "d", "a-open", json!({ "parentChatId": "c-lead", "config": droid_cfg })),
        ]);
        p.chats_read(Some("d"), &chats);
        p.roster_show("plug", "lead", true);
        let read = p.read_wanted().unwrap();
        p.read_answered(
            read,
            Some(json!([{ "sessionId": "lead", "agents": [
                { "sessionId": "a-active", "status": "idle", "title": "Closed Agent" },
                { "sessionId": "a-open", "status": "idle", "title": "Open Agent" },
                { "sessionId": "a-archived", "status": "archived", "title": "Historical Agent" },
            ] }])),
        );

        // Open a-open's chat in sessions: its watch should be deduplicated from agent_requests_wanted.
        let opened = p.sessions.show("plug", "c-open", true, Some("d"), &chats).tries;
        assert_eq!(opened.len(), 1);
        assert!(p.sessions.started("c-open", opened[0].ticket, ()).is_none());

        let wanted = p.agent_requests_wanted();
        assert_eq!(wanted.keys().cloned().collect::<Vec<_>>(), vec!["a-active"]);

        let tries = p.agent_requests.want(wanted).tries;
        assert_eq!(tries.len(), 1);
        assert!(p.agent_requests.started("a-active", tries[0].ticket, ()).is_none());

        let req = |id: &str, note: &str, at: i64| AttentionRequest {
            request_id: id.into(),
            path: "spec.md".into(),
            heading: None,
            note: note.into(),
            requested_at: at,
        };
        let frame = |reqs: Vec<AttentionRequest>| {
            serde_json::to_value(DroidSessionState { attention_requests: reqs, ..Default::default() }).unwrap()
        };
        assert!(p.agent_requests.heard("a-active", tries[0].ticket, &frame(vec![req("q-active", "Check closed", 2_000)])));
        assert!(p.sessions.heard("c-open", opened[0].ticket, &frame(vec![req("q-open", "Check open", 1_000)])));

        let r = &p.roster_published(3_000)["lead"];
        assert_eq!(r["waiting"], 2, "both open and closed agents keep their doc requests");
        assert_eq!(r["card"]["request"]["requestId"], "q-open");

        let dismiss = p.attention_clears("lead", &agent_requests::Clear::One { session: "a-open".into(), request: "q-open".into() });
        assert_eq!(dismiss, [json!({ "sessionId": "a-open", "action": { "kind": "clearAttention", "requestId": "q-open" } })]);

        let clear_path = p.attention_clears("lead", &agent_requests::Clear::Path("spec.md".into()));
        let cleared_ids: Vec<(&str, &str)> = clear_path
            .iter()
            .map(|c| (c["sessionId"].as_str().unwrap(), c["action"]["requestId"].as_str().unwrap()))
            .collect();
        assert_eq!(cleared_ids, [("a-active", "q-active"), ("a-open", "q-open")]);

        // Closing the open agent chat hands the watch back to agent_requests_wanted.
        p.sessions.show("plug", "c-open", false, Some("d"), &chats);
        let after_close = p.agent_requests_wanted();
        assert_eq!(after_close.keys().cloned().collect::<Vec<_>>(), vec!["a-active", "a-open"]);
    }
}
