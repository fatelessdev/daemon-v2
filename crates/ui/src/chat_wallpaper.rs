//! Wallpaper in chats: keeps the new-chat wallpaper behind open
//! conversations, plain or treated so the transcript stays readable. Like the
//! new-chat hero, it covers the chat column only, never the sidebar, in the
//! hero's exact frame, so switching chats never moves or rescales it.
//!
//! Daemon's own setting, kept in `daemon-ui.json` beside Zeron's settings so
//! upstream's settings schema stays untouched. The image is the one the
//! new-chat hero already prepared (effects included), so showing it costs one
//! textured quad per frame; Blur adds a one-time, downscaled blur made off
//! the main thread.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use gpui::{
    AnyElement, App, Bounds, Global, ImageAlphaMask, InteractiveElement as _, IntoElement,
    ParentElement as _, Pixels, SharedString, StatefulInteractiveElement as _, Styled as _, Task,
    canvas, div, point, px, size,
};
use serde::{Deserialize, Serialize};

use crate::new_thread_background_mask::SurfaceBounds;
use crate::settings::NewThreadBackgroundAdjustment;
use crate::settings::search::{SearchAnchor as _, SettingId};
use crate::settings::widgets;
use crate::theme::Theme;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Mode {
    /// Stock Zeron: the wallpaper shows on new chats only.
    #[default]
    Off,
    /// The plain wallpaper behind chats, no treatment.
    None,
    /// The whole image under a theme-colored overlay.
    Dim,
    /// A soft blur of the image under a light overlay.
    Blur,
    /// The image only beside the conversation column, fading out behind it.
    Edges,
}

impl Mode {
    const ALL: [Self; 5] = [Self::Off, Self::None, Self::Dim, Self::Blur, Self::Edges];

    fn label(self) -> &'static str {
        match self {
            Self::Off => "Off",
            Self::None => "None",
            Self::Dim => "Dim",
            Self::Blur => "Blur",
            Self::Edges => "Edges",
        }
    }

    fn description(self) -> &'static str {
        match self {
            Self::Off => "The wallpaper shows on new chats only.",
            Self::None => "The plain wallpaper behind chats, with no treatment.",
            Self::Dim => "The full wallpaper behind chats, darkened toward the theme.",
            Self::Blur => "A soft blur of the wallpaper behind chats.",
            Self::Edges => "The wallpaper beside the conversation, fading out behind it.",
        }
    }
}

/// Overlay strength over the image, in theme background color.
const DIM_OVERLAY: f32 = 0.62;
const BLUR_OVERLAY: f32 = 0.28;
/// How far the Edges image fades into the conversation column.
const EDGE_FEATHER: f32 = 160.0;
/// Blur works on a small copy; the GPU's filtering stretches it smoothly.
const BLUR_WIDTH: u32 = 640;
const BLUR_SIGMA: f32 = 7.0;

#[derive(Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Stored {
    chat_wallpaper: Mode,
}

#[derive(Default)]
struct State {
    mode: Mode,
    file: Option<PathBuf>,
    blur: Option<(PathBuf, Option<Arc<gpui::RenderImage>>)>,
    blurring: Option<Task<()>>,
}

impl Global for State {}

fn global(cx: &mut App) -> &mut State {
    if !cx.has_global::<State>() {
        let file = cx
            .try_global::<crate::theme_library::ThemeLibraryState>()
            .map(|library| library.data_dir.join("daemon-ui.json"));
        let mode = file
            .as_deref()
            .and_then(|file| std::fs::read(file).ok())
            .and_then(|bytes| serde_json::from_slice::<Stored>(&bytes).ok())
            .unwrap_or_default()
            .chat_wallpaper;
        cx.set_global(State {
            mode,
            file,
            ..State::default()
        });
    }
    cx.global_mut::<State>()
}

fn set_mode(mode: Mode, cx: &mut App) {
    let state = global(cx);
    state.mode = mode;
    if let Some(file) = &state.file {
        let stored = Stored {
            chat_wallpaper: mode,
        };
        if let Ok(json) = serde_json::to_vec_pretty(&stored)
            && let Err(error) = std::fs::write(file, json)
        {
            tracing::warn!(%error, "could not save the chat wallpaper setting");
        }
    }
    cx.refresh_windows();
}

/// The chat-wallpaper layer, under the transcript. `visible` is how far the
/// transcript has faded in, so it arrives and leaves with the conversation.
pub(crate) fn layer(
    artwork: Option<Arc<gpui::RenderImage>>,
    path: Option<&Path>,
    adjustment: NewThreadBackgroundAdjustment,
    theme: &Theme,
    composer: SurfaceBounds,
    visible: f32,
    cx: &mut App,
) -> Option<AnyElement> {
    let mode = global(cx).mode;
    if mode == Mode::Off || visible <= 0.0 {
        return None;
    }
    let image = match mode {
        Mode::Blur => blurred(path?, cx)?,
        _ => artwork?,
    };
    let overlay = match mode {
        Mode::Dim => Some(theme.bg.opacity(DIM_OVERLAY)),
        Mode::Blur => Some(theme.bg.opacity(BLUR_OVERLAY)),
        _ => None,
    };
    Some(
        div()
            .absolute()
            .inset_0()
            .opacity(visible)
            .child(
                canvas(
                    |_, _, _| {},
                    move |bounds, (), window, _cx| {
                        // The new-chat hero's own frame: the chat column's
                        // width, the hero's height, fading out downward. The
                        // image sits exactly where the new-chat screen put it.
                        let viewport = f32::from(window.viewport_size().height);
                        let hero = Bounds::new(
                            bounds.origin,
                            size(
                                bounds.size.width,
                                px(crate::shell::new_thread_background_height(viewport)),
                            ),
                        );
                        let column = (mode == Mode::Edges).then(|| composer.get()).flatten();
                        if let Some(fitted) = cover(&image, hero, adjustment) {
                            let _ = window.paint_image_fitted_masked(
                                hero,
                                fitted,
                                Default::default(),
                                image.clone(),
                                0,
                                false,
                                Some(mask(hero, column)),
                            );
                        }
                        if let Some(overlay) = overlay {
                            window.paint_quad(gpui::fill(hero, overlay));
                        }
                    },
                )
                .size_full(),
            )
            .into_any_element(),
    )
}

/// The hero's downward fade; for Edges also clear the conversation column
/// (the composer's width) and feather the image back in beside it.
fn mask(hero: Bounds<Pixels>, column: Option<Bounds<Pixels>>) -> ImageAlphaMask {
    let height = f32::from(hero.size.height).max(1.0);
    let (bounds, feather) = match column {
        Some(column) => (
            Bounds::new(
                point(column.left(), hero.top() - px(EDGE_FEATHER * 2.0)),
                size(column.size.width, hero.size.height + px(EDGE_FEATHER * 4.0)),
            ),
            EDGE_FEATHER,
        ),
        // No exclusion: park it below the image, as the hero's reveal pass does.
        None => (
            Bounds::new(point(hero.left(), hero.bottom() + px(1.0)), hero.size),
            1.0,
        ),
    };
    ImageAlphaMask {
        bounds,
        radius: px(0.0),
        feather: px(feather),
        clearance: px(0.0),
        bottom_fade: Some((hero.bottom(), px(height))),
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

/// The blurred copy for `path`, made once off the main thread. `None` while
/// it is being made; windows refresh when it lands.
fn blurred(path: &Path, cx: &mut App) -> Option<Arc<gpui::RenderImage>> {
    let state = global(cx);
    if let Some((cached, image)) = &state.blur
        && cached == path
    {
        return image.clone();
    }
    let old = state.blur.replace((path.to_path_buf(), None));
    let path = path.to_path_buf();
    let task = cx.spawn(async move |cx| {
        let source = path.clone();
        let image = cx
            .background_executor()
            .spawn(async move { blur(&source) })
            .await;
        let _ = cx.update(|cx| {
            let state = global(cx);
            if let Some((cached, slot)) = &mut state.blur
                && *cached == path
            {
                *slot = image;
                state.blurring = None;
            }
            cx.refresh_windows();
        });
    });
    global(cx).blurring = Some(task);
    if let Some((_, Some(image))) = old {
        cx.defer(move |cx| cx.drop_image(image, None));
    }
    None
}

fn blur(path: &Path) -> Option<Arc<gpui::RenderImage>> {
    let bytes = std::fs::read(path).ok()?;
    let image = crate::new_thread_background_image::decode(&bytes).ok()?;
    let height = (BLUR_WIDTH as f32 * image.height() as f32 / image.width().max(1) as f32)
        .round()
        .max(1.0) as u32;
    let small = image::imageops::resize(
        &image.to_rgba8(),
        BLUR_WIDTH,
        height,
        image::imageops::FilterType::Triangle,
    );
    let mut soft = image::imageops::blur(&small, BLUR_SIGMA);
    // GPUI images are BGRA.
    for pixel in soft.pixels_mut() {
        pixel.0.swap(0, 2);
    }
    Some(Arc::new(gpui::RenderImage::new([image::Frame::new(soft)])))
}

/// Settings → Appearance: the "Wallpaper in chats" choice.
pub(crate) fn settings_section(theme: &Theme, cx: &mut App) -> AnyElement {
    let current = global(cx).mode;
    let options = Mode::ALL.map(|mode| {
        let tone = if mode == current {
            widgets::ActionTone::Solid
        } else {
            widgets::ActionTone::Filled
        };
        widgets::text_action(theme, tone, mode.label())
            .id(SharedString::from(format!(
                "chat-wallpaper-{}",
                mode.label().to_lowercase()
            )))
            .tab_index(0)
            .role(gpui::Role::Button)
            .focus_visible(|s| s.border_2().border_color(theme.accent).opacity(1.0))
            .on_click(move |_, _, cx| set_mode(mode, cx))
    });
    let row = widgets::card_row(theme, true)
        .child(
            div()
                .flex_1()
                .min_w(px(160.0))
                .child(widgets::row_title(theme, "Wallpaper in chats"))
                .child(widgets::meta_line(
                    theme,
                    vec![div().child(current.description()).into_any_element()],
                )),
        )
        .child(div().flex().gap(px(6.0)).children(options))
        .search_anchor(SettingId::ChatWallpaper);
    widgets::section(
        theme,
        "Wallpaper in chats",
        widgets::section_card(theme).mt_0().child(row),
    )
    .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_setting_round_trips_and_defaults_to_stock() {
        let stored: Stored = serde_json::from_str("{}").unwrap();
        assert_eq!(stored.chat_wallpaper, Mode::Off);
        let json = serde_json::to_string(&Stored {
            chat_wallpaper: Mode::Edges,
        })
        .unwrap();
        assert_eq!(json, r#"{"chatWallpaper":"edges"}"#);
    }
}
