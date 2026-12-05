//! The window's side of a workstream's Tasks tab (tasks.rs): a plugin
//! showing it or no longer (`droid_watch_tasks`), its folder read through
//! the shared-folder loop (shared_folder_bridge.rs `droid_folders_start`).
//! Only spawns and publishes, as progress_bridge.rs.

use std::rc::Rc;

use zgx_script::Value;

use super::super::{Bridge, value_json};

impl Bridge {
    /// Plugin `plugin` showing workstream `workstream`'s Tasks tab (`{
    /// workstream, on }`), or no longer.
    pub(super) fn droid_watch_tasks(self: &Rc<Self>, plugin: &str, asked: &Value) {
        let asked = value_json(asked);
        let (Some(workstream), on) = (asked["workstream"].as_str().filter(|w| !w.is_empty()), asked["on"].as_bool() == Some(true)) else {
            return;
        };
        if on && !self.item(plugin).is_some_and(|i| i.may("droid")) {
            return eprintln!("zeron-zgx: plugins: {plugin}: droid_watch_tasks without \"droid\"");
        }
        let starts = self.droid.borrow_mut().show_tasks(plugin, workstream, on);
        self.droid_folders_start(starts);
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            if let Some(b) = me.upgrade() {
                b.droid_publish();
            }
        });
    }
}
