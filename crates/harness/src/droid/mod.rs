//! Factory's Droid, driven natively over its stream-jsonrpc protocol:
//! `droid exec --input-format stream-jsonrpc --output-format stream-jsonrpc`,
//! the wire Factory's own Droid SDK speaks, with no adapter in between.
//!
//! - One process per Zeron runtime, one session in it ([`session`]). The
//!   session is resumed by id on the next runtime; one Droid no longer has
//!   starts fresh with a visible notice.
//! - Turns end on Droid's `agent_turn_completed`, including the turns Droid
//!   starts itself when background work finishes, so the turn end is
//!   deterministic. Steers are queued prompts Droid folds into the running
//!   turn at its next response boundary; a stop is `droid.interrupt_session`
//!   and leaves the process (and its background work) running.
//! - Access modes are Droid autonomy levels: supervised is `off`, auto-accept
//!   edits `low`, full access `high`; plan mode is Droid's spec mode. Model,
//!   effort, access and plan change on the live session.
//! - Subagents (`Task`) stream into their own docs from the child session's
//!   transcript ([`subagent`]).
//! - The model catalog comes from a short-lived process (`droid.list_models`,
//!   which needs no session); titles from a session with no tools.
//! - Droid's own settings (`~/.factory`, or `FACTORY_HOME_OVERRIDE`) decide
//!   its models and providers, so a BYOK or airgapped build works unchanged.
//! - Custom models served by a local CLIProxyAPI get it started and signed in
//!   to on demand ([`proxy`]).
//! - Droid's background service, which runs automations on schedule, is
//!   kept running and told what the Automations page asks ([`daemon`]).
mod automations;
mod catalog;
mod daemon;
mod host;
mod listing;
mod mission;
mod mission_v2;
pub mod readiness;
mod normalize;
mod permission;
mod proxy;
mod rpc;
mod session;
mod subagent;

pub use daemon::{AutomationAction, automation_action, keep_running as keep_daemon_running};
pub use proxy::prewarm as prewarm_model_proxy;

/// What entering Mission mode in `cwd` shows first on this device.
pub fn mission_entry(cwd: &Path) -> readiness::MissionEntry {
    readiness::mission_entry_at(&factory_home(&Default::default()), cwd)
}

/// The person went ahead with Mission mode in `cwd`.
pub fn acknowledge_mission_entry(cwd: &Path) -> std::io::Result<()> {
    readiness::acknowledge_mission_entry_at(&factory_home(&Default::default()), cwd)
}

/// The missions on this device's disk, newest first (Droid's `/missions`).
pub fn list_missions() -> Vec<zeron_proto::mission::MissionListing> {
    listing::list_missions(&factory_home(&Default::default()).join("missions"))
}

/// The Missions 2.0 missions on this device's disk, most recently active
/// first.
pub fn list_missions_v2() -> Vec<zeron_proto::mission::MissionV2Listing> {
    mission_v2::list(&factory_home(&Default::default()).join("sessions"))
}

/// A Missions 2.0 session's transcript (lead or agent), oldest first.
pub fn mission_v2_transcript(session: &str) -> Vec<zeron_proto::mission::MissionV2TranscriptEntry> {
    mission_v2::transcript(&factory_home(&Default::default()).join("sessions"), session)
}

/// The automations on this device's disk, by name.
pub fn list_automations() -> Vec<zeron_proto::automation::AutomationListing> {
    automations::list_automations(&factory_home(&Default::default()).join("automations"))
}

/// A mission's state read from its directory (see `listing::read_snapshot`).
pub fn mission_snapshot(session: &str) -> Option<zeron_proto::mission::MissionSnapshot> {
    let dir = factory_home(&Default::default()).join("missions").join(session);
    listing::read_snapshot(&dir, session)
}

/// A Droid session's transcript as events, from its session file.
pub fn session_history(session: &str) -> Option<Vec<AgentEvent>> {
    subagent::history(&factory_home(&Default::default()).join("sessions"), session)
}

use std::path::{Path, PathBuf};
use std::time::Duration;

use async_trait::async_trait;
use futures::{StreamExt, stream::BoxStream};
use serde_json::json;
use tokio::sync::mpsc;
use zeron_proto::{
    AccessMode, AgentEvent, HarnessId, Model, ReasoningLevel, RunRequest, SteeringMode,
};

use crate::{Harness, HarnessError, RunControls};
use host::Host;

/// The Droid harness. Construct with [`DroidHarness::new`]; tests point it
/// at a fake CLI with [`DroidHarness::with_executable`].
pub struct DroidHarness {
    executable: Option<PathBuf>,
    models_cache: crate::catalog::Catalog,
    interrupt_grace: Duration,
    kill_grace: Duration,
}

impl Default for DroidHarness {
    fn default() -> Self {
        Self {
            executable: None,
            models_cache: Default::default(),
            interrupt_grace: Duration::from_secs(5),
            kill_grace: Duration::from_secs(3),
        }
    }
}

impl DroidHarness {
    pub fn new() -> Self {
        Self::default()
    }

    /// Use a fixed CLI binary instead of PATH/known-location resolution.
    pub fn with_executable(mut self, path: impl Into<PathBuf>) -> Self {
        self.executable = Some(path.into());
        self
    }

    /// Tune how long a teardown waits for Droid to confirm the stop, and the
    /// SIGTERM→SIGKILL grace after it.
    pub fn with_graces(mut self, interrupt: Duration, kill: Duration) -> Self {
        self.interrupt_grace = interrupt;
        self.kill_grace = kill;
        self
    }

    /// `DROID_EXECUTABLE` names a build to use (one built from source, say);
    /// otherwise `droid` on PATH or where Factory's installers put it.
    pub fn resolve_executable(&self) -> Result<PathBuf, HarnessError> {
        if let Some(path) = self
            .executable
            .clone()
            .or_else(|| std::env::var_os("DROID_EXECUTABLE").map(PathBuf::from))
        {
            return crate::executable::validate_native_override(&path);
        }
        let home = crate::executable::home_or_current_dir();
        crate::executable::find_on_paths(
            "droid",
            vec![
                home.join(".local/bin/droid"),
                home.join("bin/droid"),
                PathBuf::from("/opt/homebrew/bin/droid"),
                PathBuf::from("/usr/local/bin/droid"),
            ],
        )
        .ok_or_else(|| {
            HarnessError::NotInstalled(
                "Droid CLI: install it (curl -fsSL https://app.factory.ai/cli | sh) or set \
                 DROID_EXECUTABLE"
                    .into(),
            )
        })
    }

    /// `droid.list_models` from a short-lived process.
    async fn discover_models(&self) -> Result<Vec<Model>, HarnessError> {
        let exe = self.resolve_executable()?;
        proxy::ensure_running(factory_home(&Default::default())).await?;
        let cwd = std::env::current_dir()?;
        let mut host = Host::spawn(&exe, &cwd, &Default::default())?;
        let grace = self.kill_grace;
        let result = tokio::time::timeout(Duration::from_secs(30), async {
            host.call("droid.list_models", json!({}), &mut Vec::new())
                .await?
                .map_err(|failure| host::failed("list_models", &failure))
        })
        .await
        .unwrap_or_else(|_| {
            Err(HarnessError::Protocol(
                "Droid model discovery timed out".into(),
            ))
        });
        host.shutdown(grace).await;
        let models = catalog::models(&result?);
        if models.is_empty() {
            return Err(HarnessError::Protocol(
                "Droid returned no models; sign in with `droid` or add customModels to \
                 ~/.factory/settings.json"
                    .into(),
            ));
        }
        Ok(models)
    }

    fn start(
        &self,
        request: RunRequest,
        controls: RunControls,
        title: bool,
    ) -> Result<BoxStream<'static, Result<AgentEvent, HarnessError>>, HarnessError> {
        let exe = self.resolve_executable()?;
        let host = Host::spawn(&exe, Path::new(&request.cwd), &request.env)?;
        let (tx, rx) = mpsc::channel(256);
        let kill_grace = self.kill_grace;
        let interrupt_grace = self.interrupt_grace;
        tokio::spawn(async move {
            // A title is never worth a browser window.
            let sign_in = if title {
                None
            } else {
                let model = request.model.as_deref().map(str::trim);
                let model = model.filter(|m| !m.is_empty() && *m != "default");
                proxy::sign_in_needed(&factory_home(&request.env), model).await
            };
            let mut runner = session::Runner::new(host, tx, request, title);
            runner.sign_in = sign_in;
            // The lease lives through shutdown even if the consumer drops its stream.
            let RunControls {
                realtime: _,
                execution_lease: _lease,
                request_input,
                mut steering,
                interrupt,
                turn,
            } = controls;
            runner.input = Some(std::sync::Arc::from(request_input));
            runner.turn = turn;
            let consumer = runner.tx.clone();
            let result = tokio::select! {
                result = runner.run(&mut steering) => result,
                _ = interrupt.cancelled() => { runner.interrupt(interrupt_grace).await; Ok(()) },
                _ = consumer.closed() => Ok(()),
            };
            if let Err(error) = result {
                let status = runner.host.child.try_wait().ok().flatten();
                runner.error = Some(if status.is_some() {
                    runner.host.tail.wait_closed().await;
                    crate::crash_message("Droid", status, &runner.host.tail)
                } else {
                    error.to_string()
                });
            }
            runner.host.shutdown(kill_grace).await;
            let _ = runner.finish().await;
        });
        Ok(
            futures::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|v| (v, rx)) })
                .boxed(),
        )
    }
}

#[async_trait]
impl Harness for DroidHarness {
    fn id(&self) -> HarnessId {
        HarnessId::Droid
    }
    fn display_name(&self) -> &str {
        "Droid"
    }
    fn supports_steering(&self) -> bool {
        true
    }
    /// Droid drains queued prompts into the running turn at each response
    /// boundary.
    fn steering_mode(&self) -> SteeringMode {
        SteeringMode::StepBoundary
    }
    /// Efforts are per model (`supportedReasoningEfforts`).
    fn reasoning_levels(&self) -> &[ReasoningLevel] {
        &[]
    }
    fn access_modes(&self) -> &[AccessMode] {
        &AccessMode::ALL
    }
    /// Droid's spec mode: it researches and proposes; approving the plan
    /// (`ExitSpecMode`) starts the work.
    fn supports_plan(&self) -> bool {
        true
    }
    fn installed(&self) -> bool {
        self.resolve_executable().is_ok()
    }
    fn executable_path(&self) -> Option<PathBuf> {
        self.resolve_executable().ok()
    }
    fn deterministic_turn_end(&self) -> bool {
        true
    }
    fn stops_turn_in_place(&self) -> bool {
        true
    }
    /// The launch reads only the directory, environment and MCP servers;
    /// everything else moves with `droid.update_session_settings`.
    fn same_runtime(&self, live: &RunRequest, next: &RunRequest) -> bool {
        live.model == next.model
            && live.reasoning == next.reasoning
            && crate::same_model_options(&live.model_options, &next.model_options)
            && live.access == next.access
            && live.auto_approve == next.auto_approve
            && live.plan == next.plan
            && launch_matches(live, next)
    }
    fn reconfigures_in_place(&self, live: &RunRequest, next: &RunRequest) -> bool {
        launch_matches(live, next)
    }
    async fn models(&self) -> Result<Vec<Model>, HarnessError> {
        Ok(self.model_catalog(false).await?.models)
    }
    /// Droid's settings decide its custom (BYOK) models: editing them
    /// refreshes the catalog.
    fn model_context(&self) -> Result<Option<crate::ModelContext>, HarnessError> {
        let home = factory_home(&Default::default());
        let settings = [home.join("settings.json"), home.join("settings.local.json")];
        crate::model_context::context(HarnessId::Droid, &self.resolve_executable()?, &settings)
            .map(Some)
    }
    async fn model_catalog(&self, force: bool) -> Result<crate::ModelCatalog, HarnessError> {
        self.models_cache
            .get_with_timeout(
                force,
                Duration::from_secs(35),
                || Ok(self.model_context()?.expect("Droid model context").key()),
                || self.discover_models(),
            )
            .await
    }
    /// A session with no tools, asked for the title as quoted data.
    async fn run_title(
        &self,
        request: RunRequest,
        controls: RunControls,
    ) -> Result<BoxStream<'static, Result<AgentEvent, HarnessError>>, HarnessError> {
        proxy::ensure_running(factory_home(&request.env)).await?;
        self.start(request, controls, true)
    }
    async fn run(
        &self,
        request: RunRequest,
        controls: RunControls,
    ) -> Result<BoxStream<'static, Result<AgentEvent, HarnessError>>, HarnessError> {
        proxy::ensure_running(factory_home(&request.env)).await?;
        self.start(request, controls, false)
    }
}

/// Droid's `.factory` directory, in the home `FACTORY_HOME_OVERRIDE` names
/// (the run's, then ours) or the user's.
fn factory_home(run_env: &std::collections::BTreeMap<String, String>) -> PathBuf {
    run_env
        .get("FACTORY_HOME_OVERRIDE")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("FACTORY_HOME_OVERRIDE").map(PathBuf::from))
        .filter(|home| !home.as_os_str().is_empty())
        .unwrap_or_else(crate::executable::home_or_current_dir)
        .join(".factory")
}

fn launch_matches(live: &RunRequest, next: &RunRequest) -> bool {
    live.cwd == next.cwd && live.env == next.env && live.mcp == next.mcp
}
