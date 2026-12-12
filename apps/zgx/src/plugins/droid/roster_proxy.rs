//! The proxy's side of a workstream's roster (roster.rs, lead_cards.rs):
//! what it reads for each shown roster from what the window already holds
//! (the listing, the chats, the broadcast, the chats on show), and what it
//! publishes, as `roster = { [workstream] = { state, chat?, rows, waiting,
//! card?, line? } }` (the keep-file B17a-keep.md says what each holds).
//! Pure: roster_bridge.rs spawns and publishes.

use std::collections::hash_map::Entry;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Duration;

use serde_json::{Map, Value as Json, json};
use zeron_proto::droid_session::AttentionRequest;
use zeron_proto::mission::MissionV2Agent;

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

    /// The chats on this device bound to a session that isn't a lead's (an
    /// agent's child chat), by session. Prefers unarchived chats, falling back
    /// to an archived chat if that is all there is.
    fn agent_chats(&self) -> HashMap<&str, &Chat> {
        let here = self.here.as_deref();
        let mut out: HashMap<&str, &Chat> = HashMap::new();
        for c in self.chats.iter().filter(|c| !c.lead && Some(c.device.as_str()) == here) {
            let Some(session) = c.session.as_deref() else { continue };
            match out.entry(session) {
                Entry::Vacant(e) => {
                    e.insert(c);
                }
                Entry::Occupied(mut e) if e.get().archived && !c.archived => {
                    e.insert(c);
                }
                Entry::Occupied(_) => {}
            }
        }
        out
    }

    /// The lead's Droid working state as last broadcast; idle when none was
    /// heard (`wcu`'s `?? Ai.Idle`) or when only awaiting background work
    /// (`isOrchestratorWorking` reads the turn state).
    fn lead_state(&self, workstream: &str) -> &str {
        match self.roster.broadcast.get(workstream).map(|l| l.state.as_str()) {
            None | Some("awaiting_background_work") => "idle",
            Some(state) => state,
        }
    }

    /// Workstream `workstream`'s roster as it reads now, reusing prebuilt
    /// `titles` and `requests` maps.
    fn team_with(
        &self,
        workstream: &str,
        titles: &HashMap<String, String>,
        requests: &HashMap<String, Vec<AttentionRequest>>,
        now_ms: i64,
    ) -> Vec<roster::Agent> {
        let listed = self.listed_agents(workstream);
        let (snapshot, spawns) = self.roster.lead(workstream);
        roster::agents(&roster::Inputs {
            listed: &listed,
            snapshot,
            broadcast: &self.roster.broadcast,
            spawns,
            lead_working: self.lead_state(workstream) != "idle",
            titles,
            unread: self.roster.unread(),
            returned: self.roster.returned(),
            requests,
            now_ms,
        })
    }

    /// Workstream `workstream`'s roster as it reads now.
    fn team(&self, workstream: &str, now_ms: i64) -> Vec<roster::Agent> {
        // (`pF`: the title the app last heard; an agent's is its chat's,
        // which a rename changes, Q3.)
        let titles: HashMap<String, String> =
            self.agent_chats().into_iter().filter_map(|(s, c)| Some((s.to_string(), c.title.clone()?))).collect();
        let requests = self.agent_requests.all();
        self.team_with(workstream, &titles, &requests, now_ms)
    }

    /// What a Tasks tab says of the sessions its tasks link (`J4h`'s
    /// `sessions`): the lead (its chat's title; waiting on you while it
    /// asks, working while Droid works) and each roster agent, by name and
    /// status.
    pub fn task_sessions_with(&self, workstream: &str, team: Option<&[roster::Agent]>, now_ms: i64) -> super::tasks::Sessions {
        let owned;
        let team = match team {
            Some(t) => t,
            None => {
                owned = self.team(workstream, now_ms);
                &owned
            }
        };
        let mut out: super::tasks::Sessions = team
            .iter()
            .filter(|a| a.pending.is_none())
            .map(|a| (a.session.clone(), (Some(a.name.clone()), Some(a.status.key()))))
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
    /// agent the shown rosters list, on its lead's device (another
    /// device's named, as `roster_opening` names it).
    pub fn agent_requests_wanted(&self) -> BTreeMap<String, Target> {
        let mut wanted = BTreeMap::new();
        for w in self.roster.workstreams() {
            let device = self.lead_chat(w).map(|c| c.device.clone()).filter(|d| self.here.as_deref() != Some(d.as_str()));
            for a in self.listed_agents(w) {
                wanted.insert(a.session_id.clone(), Target { session: a.session_id, device: device.clone() });
            }
        }
        wanted
    }

    /// What Open file or Dismiss on workstream `workstream`'s card clears:
    /// `DroidSessionAction` params, one per request, over the lead's session
    /// and its listed agents' (`Fas`). The lead's requests are its chat's
    /// session as watched (session_watch.rs).
    pub fn attention_clears(&self, workstream: &str, clear: &agent_requests::Clear) -> Vec<Json> {
        let lead = self.lead_chat(workstream);
        let lead_target = lead.and_then(|c| Some(Target {
            session: workstream.to_string(),
            device: Some(c.device.clone()).filter(|d| self.here.as_deref() != Some(d.as_str())),
        }));
        let lead_requests = lead.map_or(&[][..], |c| self.sessions.attention(&c.id));
        let agents = self.listed_agents(workstream);
        let mut sessions: Vec<(&str, &[AttentionRequest])> = vec![(workstream, lead_requests)];
        sessions.extend(agents.iter().map(|a| (a.session_id.as_str(), self.agent_requests.of(&a.session_id))));
        agent_requests::clears(clear, &sessions)
            .into_iter()
            .filter_map(|(session, request)| {
                let target = if session == workstream { lead_target.clone() } else { self.agent_requests.target(&session).cloned() }?;
                Some(agent_requests::clear_params(&target, &request))
            })
            .collect()
    }

    /// Settles unread marks for each shown roster and returns the settled
    /// teams (including any workstream whose Tasks tab is shown) so publish
    /// computes `team` once per workstream.
    pub fn roster_settle_teams(&mut self, now_ms: i64) -> (bool, HashMap<String, Vec<roster::Agent>>) {
        let agent_chats = self.agent_chats();
        let visible: HashSet<String> =
            agent_chats.iter().filter(|(_, c)| self.sessions.shown(&c.id)).map(|(s, _)| (*s).to_string()).collect();
        let titles: HashMap<String, String> =
            agent_chats.iter().filter_map(|(s, c)| Some(((*s).to_string(), c.title.clone()?))).collect();
        let requests = self.agent_requests.all();
        let roster_ws: Vec<String> = self.roster.workstreams().cloned().collect();
        let mut teams: HashMap<String, Vec<roster::Agent>> = HashMap::new();
        for w in &roster_ws {
            teams.insert(w.clone(), self.team_with(w, &titles, &requests, now_ms));
        }
        for w in self.tasks.showing.keys() {
            if !teams.contains_key(w) {
                teams.insert(w.clone(), self.team_with(w, &titles, &requests, now_ms));
            }
        }
        let mut moved = false;
        for w in &roster_ws {
            if let Some(team) = teams.get(w) {
                moved |= self.roster.settle(team, |s| visible.contains(s));
            }
        }
        if moved {
            let unread = self.roster.unread();
            for team in teams.values_mut() {
                for a in team.iter_mut().filter(|a| a.pending.is_none()) {
                    a.unread = unread.contains(&a.session);
                }
            }
        }
        (moved, teams)
    }

    /// The unread marks brought up to date with what each shown roster
    /// reads and which chats are on show: whether one moved.
    #[cfg(test)]
    pub fn roster_settle(&mut self, now_ms: i64) -> bool {
        self.roster_settle_teams(now_ms).0
    }

    /// `roster`: each shown workstream's `{ state ("loading" until a read
    /// has answered, "failed" when none ever listed, else "ready"), chat (the
    /// lead's), rows (in the groups' order, each sorted, roster.rs `row`),
    /// waiting (the agents with a live request, `xYd`: the Agents button's
    /// badge, R:785182), card?, line? (lead_cards.rs) }`.
    pub fn roster_published_with(&self, teams: Option<&HashMap<String, Vec<roster::Agent>>>, now_ms: i64) -> Json {
        let mut out = Map::new();
        for w in self.roster.workstreams() {
            let team = match teams.and_then(|t| t.get(w)) {
                Some(t) => t.clone(),
                None => self.team(w, now_ms),
            };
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

    #[cfg(test)]
    pub fn roster_published(&self, now_ms: i64) -> Json {
        self.roster_published_with(None, now_ms)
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
        let agent_chats = self.agent_chats();
        for w in self.listing.as_ref().and_then(Json::as_array).into_iter().flatten() {
            let Some(lead) = w["sessionId"].as_str() else { continue };
            peers.leads.insert(lead.to_owned(), self.lead_chat(lead).and_then(|c| c.title.clone()));
            for a in w["agents"].as_array().into_iter().flatten() {
                if let Some(session) = a["sessionId"].as_str() {
                    peers.names.entry(session.to_owned()).or_insert_with(|| {
                        let heard = agent_chats.get(session).and_then(|c| c.title.as_deref());
                        roster::name(heard, a["title"].as_str(), session)
                    });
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
                chat("c-a1-new", "d", "a1", json!({ "parentChatId": "c-lead-new", "archived": false, "title": "Active Agent" })),
                chat("c-a1-old", "d", "a1", json!({ "parentChatId": "c-lead-old", "archived": true, "title": "Old Agent" })),
                chat("c-only-archived", "d", "lead-arch", json!({ "config": v2, "archived": true, "title": "Archived Only" })),
                chat("c-a2-only-archived", "d", "a2", json!({ "parentChatId": "c-only-archived", "archived": true, "title": "Archived Worker" })),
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
        assert_eq!(p.agent_name("a2").as_deref(), Some("Archived Worker"));
        assert_eq!(p.lead_spaces(), json!({ "c-lead-new": { "workstream": "lead", "space": "sp-1" } }));

        let published = p.roster_published(10);
        assert_eq!(published["lead"]["chat"], "c-lead-new");
        assert_eq!(published["lead"]["line"], json!({ "working": 1, "live": false }));
        assert_eq!(names(&published["lead"]), ["Active Agent"]);
        assert_eq!(published["lead-arch"]["chat"], "c-only-archived");
        assert_eq!(published["lead-arch"]["line"], Json::Null, "archived-only lead suppresses activity line");
    }
}
