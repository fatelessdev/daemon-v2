//! The automations every device's Droid lists, read once for the whole app.
//!
//! The desktop app keeps one automations list (`Rh.list()`, R:727249) that
//! every surface reads: the Automations page, a workstream's Automations tab,
//! and an action anywhere refreshes it for all of them (`ZY`, R:729815). Here
//! that is one entity: the page shows every device's automations, the
//! workstream tab this device's, and a [`AutomationsStore::refresh`] from
//! either (a poll, an action, the window coming back) is seen by both.
use std::collections::HashMap;

use gpui::{App, AppContext as _, Context, Entity, Global, Task};
use zeron_proto::automation::{AutomationListing, AutomationPendingSetup, AutomationsListing};
use zeron_rpc::methods;

use crate::state::AppState;

/// One device's automations and the setups Droid is still scaffolding.
pub type Listed = (Vec<AutomationListing>, Vec<AutomationPendingSetup>);

pub struct AutomationsStore {
    state: Entity<AppState>,
    /// Per device: its automations, or why they couldn't be read.
    listed: HashMap<String, Result<Listed, String>>,
    /// A read is on its way.
    loading: bool,
    _load: Option<Task<()>>,
}

struct GlobalStore(Entity<AutomationsStore>);

impl Global for GlobalStore {}

impl AutomationsStore {
    /// The app's store, made empty on first use. Each surface reads it as it
    /// opens, as a query with no `staleTime` refetches on mount.
    pub fn global(state: &Entity<AppState>, cx: &mut App) -> Entity<Self> {
        if let Some(store) = cx.try_global::<GlobalStore>() {
            return store.0.clone();
        }
        let state = state.clone();
        let store = cx.new(|_| Self { state, listed: HashMap::new(), loading: false, _load: None });
        cx.set_global(GlobalStore(store.clone()));
        store
    }

    /// Every device's automations, as last read.
    pub fn listed(&self) -> &HashMap<String, Result<Listed, String>> {
        &self.listed
    }

    pub fn loading(&self) -> bool {
        self.loading
    }

    /// Read every device's automations again: this one and each device with
    /// a project. A read already on its way gives way to this one.
    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        let state = self.state.read(cx);
        let Some(engine) = state.engine().cloned() else {
            return;
        };
        let local = state.local_device_id.clone();
        let mut devices: Vec<String> = local.iter().cloned().collect();
        for space in &state.spaces {
            if !devices.contains(&space.device_id) {
                devices.push(space.device_id.clone());
            }
        }
        self.loading = true;
        self._load = Some(cx.spawn(async move |this, cx| {
            let reads = devices.into_iter().map(|device| {
                let engine = engine.clone();
                let local = local.clone();
                async move {
                    let mut params = serde_json::json!({});
                    if local.as_deref() != Some(device.as_str()) {
                        params["targetDeviceId"] = serde_json::Value::String(device.clone());
                    }
                    let result = engine
                        .client()
                        .call(methods::LIST_AUTOMATIONS, params)
                        .await
                        .map_err(|err| err.to_string())
                        .and_then(|value| {
                            serde_json::from_value::<AutomationsListing>(value).map_err(|err| err.to_string())
                        })
                        .map(|listed| (listed.automations, listed.pending_setups));
                    (device, result)
                }
            });
            let results = futures::future::join_all(reads).await;
            this.update(cx, |store, cx| {
                store.listed = results.into_iter().collect();
                store.loading = false;
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }
}
