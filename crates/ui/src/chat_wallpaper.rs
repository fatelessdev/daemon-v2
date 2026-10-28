//! Wallpaper in chats: keeps the new-chat wallpaper behind open
//! conversations. On by default; a switch in Appearance → Material and
//! background turns it off (stock Zeron: new chats only).
//!
//! It shows the image the new-chat hero already prepared, so it inherits the
//! chosen background effect, in the hero's exact frame (the chat column's
//! width, fading out downward): never under the sidebar, and switching chats
//! never moves or rescales it. One textured quad per frame.
//!
//! Daemon's own setting, kept in `daemon-ui.json` beside Zeron's settings so
//! upstream's settings schema stays untouched.

use std::path::PathBuf;
use std::sync::Arc;

use gpui::{
    AnyElement, App, Bounds, Global, ImageAlphaMask, InteractiveElement as _, IntoElement,
    ParentElement as _, Pixels, StatefulInteractiveElement as _, Styled as _, canvas, div, point,
    px, size,
};
use serde::{Deserialize, Serialize};

use crate::settings::NewThreadBackgroundAdjustment;
use crate::settings::search::{SearchAnchor as _, SettingId};
use crate::settings::widgets;
use crate::theme::Theme;

#[derive(Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Stored {
    wallpaper_in_chats: bool,
}

impl Default for Stored {
    fn default() -> Self {
        Self {
            wallpaper_in_chats: true,
        }
    }
}

struct State {
    enabled: bool,
    file: Option<PathBuf>,
}

impl Global for State {}

fn global(cx: &mut App) -> &mut State {
    if !cx.has_global::<State>() {
        let file = cx
            .try_global::<crate::theme_library::ThemeLibraryState>()
            .map(|library| library.data_dir.join("daemon-ui.json"));
        let enabled = file
            .as_deref()
            .and_then(|file| std::fs::read(file).ok())
            .and_then(|bytes| serde_json::from_slice::<Stored>(&bytes).ok())
            .unwrap_or_default()
            .wallpaper_in_chats;
        cx.set_global(State { enabled, file });
    }
    cx.global_mut::<State>()
}

fn set_enabled(enabled: bool, cx: &mut App) {
    let state = global(cx);
    state.enabled = enabled;
    if let Some(file) = &state.file {
        let stored = Stored {
            wallpaper_in_chats: enabled,
        };
        if let Ok(json) = serde_json::to_vec_pretty(&stored)
            && let Err(error) = std::fs::write(file, json)
        {
            tracing::warn!(%error, "could not save the wallpaper-in-chats setting");
        }
    }
    cx.refresh_windows();
}

/// The wallpaper layer under the transcript. `visible` is how far the
/// transcript has faded in, so it arrives and leaves with the conversation.
pub(crate) fn layer(
    artwork: Option<Arc<gpui::RenderImage>>,
    adjustment: NewThreadBackgroundAdjustment,
    visible: f32,
    cx: &mut App,
) -> Option<AnyElement> {
    if !global(cx).enabled || visible <= 0.0 {
        return None;
    }
    let image = artwork?;
    Some(
        div()
            .absolute()
            .inset_0()
            .opacity(visible)
            .child(
                canvas(
                    |_, _, _| {},
                    move |bounds, (), window, _cx| {
                        let viewport = f32::from(window.viewport_size().height);
                        let hero = Bounds::new(
                            bounds.origin,
                            size(
                                bounds.size.width,
                                px(crate::shell::new_thread_background_height(viewport)),
                            ),
                        );
                        if let Some(fitted) = cover(&image, hero, adjustment) {
                            let _ = window.paint_image_fitted_masked(
                                hero,
                                fitted,
                                Default::default(),
                                image.clone(),
                                0,
                                false,
                                Some(fade(hero)),
                            );
                        }
                    },
                )
                .size_full(),
            )
            .into_any_element(),
    )
}

/// The hero's downward fade, with its exclusion parked below the image as
/// the hero's own reveal pass does.
fn fade(hero: Bounds<Pixels>) -> ImageAlphaMask {
    ImageAlphaMask {
        bounds: Bounds::new(point(hero.left(), hero.bottom() + px(1.0)), hero.size),
        radius: px(0.0),
        feather: px(1.0),
        clearance: px(0.0),
        bottom_fade: Some((hero.bottom(), px(f32::from(hero.size.height).max(1.0)))),
    }
}

/// Cover-fit the image in the hero frame with the user's framing (focal
/// point and zoom), as the new-chat screen does.
fn cover(
    image: &gpui::RenderImage,
    bounds: Bounds<Pixels>,
    adjustment: NewThreadBackgroundAdjustment,
) -> Option<Bounds<Pixels>> {
    let source = image.size(0);
    let (source_w, source_h) = (source.width.0 as f32, source.height.0 as f32);
    let (width, height) = (f32::from(bounds.size.width), f32::from(bounds.size.height));
    if source_w <= 0.0 || source_h <= 0.0 || width <= 0.0 || height <= 0.0 {
        return None;
    }
    let adjustment = adjustment.normalized();
    let scale = (width / source_w).max(height / source_h) * adjustment.zoom;
    let (fitted_w, fitted_h) = (
        (source_w * scale).max(width),
        (source_h * scale).max(height),
    );
    Some(Bounds::new(
        point(
            bounds.left() - px((fitted_w - width) * adjustment.focal_x),
            bounds.top() - px((fitted_h - height) * adjustment.focal_y),
        ),
        size(px(fitted_w), px(fitted_h)),
    ))
}

/// The switch row for Appearance → Material and background, matching
/// "Match wallpaper colors".
pub(crate) fn settings_row(theme: &Theme, cx: &mut App) -> AnyElement {
    let enabled = global(cx).enabled;
    widgets::card_row(theme, false)
        .child(
            div()
                .flex_1()
                .min_w_0()
                .child(widgets::row_title(theme, "Wallpaper in chats"))
                .child(widgets::meta_line(
                    theme,
                    vec![
                        div()
                            .child("Keep the new-chat wallpaper behind conversations too.")
                            .into_any_element(),
                    ],
                )),
        )
        .child(
            widgets::toggle_switch(theme, enabled, "wallpaper-in-chats")
                .id("wallpaper-in-chats-toggle")
                .tab_index(0)
                .role(gpui::Role::Switch)
                .aria_label("Wallpaper in chats")
                .focus_visible(|s| s.border_2().border_color(theme.accent))
                .cursor_pointer()
                .aria_toggled(if enabled {
                    gpui::Toggled::True
                } else {
                    gpui::Toggled::False
                })
                .on_click(move |_, _, cx| set_enabled(!enabled, cx)),
        )
        .search_anchor(SettingId::ChatWallpaper)
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn on_by_default_and_round_trips() {
        let stored: Stored = serde_json::from_str("{}").unwrap();
        assert!(stored.wallpaper_in_chats);
        let json = serde_json::to_string(&Stored {
            wallpaper_in_chats: false,
        })
        .unwrap();
        assert_eq!(json, r#"{"wallpaperInChats":false}"#);
    }
}
