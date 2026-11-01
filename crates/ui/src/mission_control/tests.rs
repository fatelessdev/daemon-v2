use gpui::{AppContext as _, TestAppContext, WindowHandle};
use zeron_proto::mission::{MissionSnapshot, MissionState};

use super::*;

const COMPLETED: &str = include_str!("../../../proto/src/mission/completed_snapshot.json");

fn open(cx: &mut TestAppContext) -> WindowHandle<MissionControl> {
    cx.update(|cx| {
        gpui_base::init(cx);
        crate::composer::init(cx, Default::default());
        cx.set_global(crate::theme::Theme::default());
    });
    let state = cx.new(|_| AppState::new());
    let window = cx.add_window(|window, cx| {
        let mc = MissionControl::new(state, "chat-1".into(), cx);
        window.focus(&mc.focus, cx);
        mc
    });
    let snapshot: MissionSnapshot = serde_json::from_str(COMPLETED).unwrap();
    window
        .update(cx, |mc, _, cx| mc.set_snapshot(Some(snapshot), cx))
        .unwrap();
    window
}

fn view(cx: &mut TestAppContext, window: WindowHandle<MissionControl>) -> View {
    window.update(cx, |mc, _, _| mc.view().clone()).unwrap()
}

/// Droid's navigation: F/W/M jump over Main, Tab cycles the top-level views,
/// Esc pops, Main is the root; Enter opens a row's detail.
#[gpui::test]
fn keys_navigate_like_droid(cx: &mut TestAppContext) {
    let window = open(cx);
    assert_eq!(view(cx, window), View::Main);
    cx.simulate_keystrokes(window.into(), "f");
    assert_eq!(view(cx, window), View::Features);
    cx.simulate_keystrokes(window.into(), "w");
    assert_eq!(view(cx, window), View::Workers);
    cx.simulate_keystrokes(window.into(), "tab");
    assert_eq!(view(cx, window), View::MissionModels);
    cx.simulate_keystrokes(window.into(), "tab");
    assert_eq!(view(cx, window), View::Main);
    cx.simulate_keystrokes(window.into(), "shift-tab");
    assert_eq!(view(cx, window), View::MissionModels);
    cx.simulate_keystrokes(window.into(), "escape");
    assert_eq!(view(cx, window), View::Main);
    cx.simulate_keystrokes(window.into(), "escape");
    assert_eq!(view(cx, window), View::Main, "Esc at Main stays");

    // Features → a feature's detail → its worker's session → its handoff.
    cx.simulate_keystrokes(window.into(), "f enter");
    let View::FeatureDetail { feature_id } = view(cx, window) else {
        panic!("Enter opens the feature: {:?}", view(cx, window));
    };
    assert_eq!(feature_id, "tally-cli-implementation");
    cx.simulate_keystrokes(window.into(), "enter");
    assert!(matches!(view(cx, window), View::SessionViewer { .. }));
    // Single-letter navigation is the session viewer's own there.
    cx.simulate_keystrokes(window.into(), "f");
    assert!(matches!(view(cx, window), View::SessionViewer { .. }));
    cx.simulate_keystrokes(window.into(), "h");
    assert!(matches!(view(cx, window), View::HandoffViewer { .. }));
    cx.simulate_keystrokes(window.into(), "escape escape escape");
    assert_eq!(view(cx, window), View::Features);
}

/// T cycles the filters; the session viewer's density stays within 1–5.
#[gpui::test]
fn filters_and_density(cx: &mut TestAppContext) {
    let window = open(cx);
    cx.simulate_keystrokes(window.into(), "f t t");
    let filter = window.update(cx, |mc, _, _| mc.feature_filter).unwrap();
    assert_eq!(filter, FeatureFilter::InProgress);
    cx.simulate_keystrokes(window.into(), "w t");
    let filter = window.update(cx, |mc, _, _| mc.worker_filter).unwrap();
    assert_eq!(filter, WorkerFilter::Active);
    cx.simulate_keystrokes(window.into(), "t t t enter");
    assert!(matches!(view(cx, window), View::SessionViewer { .. }));
    cx.simulate_keystrokes(window.into(), "] ] ] ]");
    assert_eq!(
        window.update(cx, |mc, _, _| mc.session_lines).unwrap(),
        MAX_LINES
    );
    cx.simulate_keystrokes(window.into(), "[ [ [ [ [ [");
    assert_eq!(
        window.update(cx, |mc, _, _| mc.session_lines).unwrap(),
        MIN_LINES
    );
}

/// A completed mission offers no pause or resume; Ctrl+T asks to close.
#[gpui::test]
fn controls_follow_the_state(cx: &mut TestAppContext) {
    let window = open(cx);
    window
        .update(cx, |mc, _, _| {
            assert_eq!(mc.state(), Some(MissionState::Completed));
            assert!(!mc.can_pause() && !mc.can_resume());
        })
        .unwrap();
    let closed = std::rc::Rc::new(std::cell::Cell::new(false));
    let seen = closed.clone();
    window
        .update(cx, |_, _, cx| {
            cx.subscribe_self(move |_, event: &MissionControlEvent, _| {
                if matches!(event, MissionControlEvent::Close) {
                    seen.set(true);
                }
            })
            .detach();
        })
        .unwrap();
    cx.simulate_keystrokes(window.into(), "ctrl-t");
    assert!(closed.get());
}

#[test]
fn custom_model_ids_drop_their_list_index() {
    assert_eq!(
        fallback_model_name("custom:Gemini-3.8-Flash-2"),
        "Gemini 3.8 Flash"
    );
    assert_eq!(
        fallback_model_name("custom:GPT-6.1-Sol-(local-proxy)-0"),
        "GPT 6.1 Sol (local proxy)"
    );
    assert_eq!(fallback_model_name("gpt-6-luna"), "gpt 6 luna");
}
