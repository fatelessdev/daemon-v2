//! Theme packs: a built-in theme family plus an animated scene behind the
//! blank new-chat composer (`zeron_scene`).
//!
//! The scene repaints from its own cached view, so the chrome around it stays
//! still between its frames. Each frame is simulated on the background
//! executor at [`FPS`]; the UI thread only paints the result: one tiny
//! backdrop image (one pixel per cell, stretched), the cell grid, and a few
//! thousand tiles and glyph sprites. Cells move in whole steps, so a higher
//! rate would repaint the same picture. Reduced motion (including the
//! background-window pause) rests the scene on one frame.

use std::cell::Cell;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use gpui::prelude::FluentBuilder as _;
use gpui::{
    AnyElement, App, AppContext as _, Bounds, Context, Entity, FontWeight, Hsla,
    InteractiveElement as _, IntoElement, ParentElement as _, Pixels, Render, RenderOnce,
    SharedString, StatefulInteractiveElement as _, Styled as _, Task, TextRun, Window, canvas, div,
    point, px, size,
};
use zeron_scene::{
    CELL_HEIGHT, CELL_WIDTH, COLS, FONT_SIZE, Frame, GLYPHS, Glow, Lagoon, Op, Pack, Palette, ROWS,
    Rgba, STAGE_HEIGHT, STAGE_WIDTH, Scene,
};

use crate::new_thread_background_mask::SurfaceBounds;
use crate::settings::search::{SearchAnchor as _, SettingId};
use crate::settings::widgets;
use crate::theme::{Appearance, Theme};

/// Scene frames per second.
const FPS: f32 = 30.0;
/// Where a scene rests under reduced motion: everyone in view.
const REST_T: f32 = 3.0;

/// The pack this theme belongs to, if any.
pub(crate) fn pack(theme: &Theme) -> Option<&'static Pack> {
    zeron_scene::pack_for_family(&theme.family_id)
}

/// The scene layer for the new-chat background, when the active theme is a
/// pack and no wallpaper image overrides it.
pub(crate) fn layer(
    theme: &Theme,
    wallpaper: bool,
    composer: SurfaceBounds,
    opacity: f32,
) -> Option<AnyElement> {
    let pack = pack(theme).filter(|_| !wallpaper && opacity > 0.0)?;
    let palette = if theme.appearance.is_dark() {
        Palette::Night
    } else {
        Palette::Day
    };
    Some(
        div()
            .absolute()
            .inset_0()
            .opacity(opacity)
            .child(SceneLayer {
                props: Props {
                    scene: pack.scene,
                    palette,
                    opacity,
                },
                composer,
            })
            .into_any_element(),
    )
}

/// What the view paints with. A change repaints it; the parent's opacity is
/// baked into a cached view's primitives, so it counts as a change too.
#[derive(Clone, Copy, PartialEq)]
struct Props {
    scene: Scene,
    palette: Palette,
    opacity: f32,
}

#[derive(IntoElement)]
struct SceneLayer {
    props: Props,
    composer: SurfaceBounds,
}

impl RenderOnce for SceneLayer {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let Self { props, composer } = self;
        let view = window.with_global_id("theme-scene".into(), |id, window| {
            window.with_element_state(id, |previous: Option<Entity<SceneView>>, _| {
                let view = previous.unwrap_or_else(|| {
                    cx.new(|cx| {
                        cx.on_release(|view: &mut SceneView, cx| view.release(cx))
                            .detach();
                        SceneView::new(props, composer.clone())
                    })
                });
                view.update(cx, |view, cx| {
                    view.composer = composer;
                    if view.props != props {
                        view.props = props;
                        cx.notify();
                    }
                });
                (view.clone(), view)
            })
        });
        view.cached(gpui::StyleRefinement::default().size_full())
    }
}

/// The simulation, handed to the background executor and back.
struct Engine {
    palette: Palette,
    lagoon: Lagoon,
}

struct SceneView {
    props: Props,
    composer: SurfaceBounds,
    /// `None` while a frame is being simulated.
    engine: Option<Engine>,
    frame: Option<Arc<Frame>>,
    backdrop: Option<Arc<gpui::RenderImage>>,
    /// Where the composer sat on the stage at the last paint.
    glow: Rc<Cell<Option<Glow>>>,
    started: Instant,
    next_due: Instant,
    simulating: Option<Task<()>>,
}

impl SceneView {
    fn new(props: Props, composer: SurfaceBounds) -> Self {
        let now = Instant::now();
        Self {
            props,
            composer,
            engine: None,
            frame: None,
            backdrop: None,
            glow: Rc::new(Cell::new(None)),
            started: now,
            next_due: now,
            simulating: None,
        }
    }

    fn release(&mut self, cx: &mut App) {
        self.simulating = None;
        if let Some(image) = self.backdrop.take() {
            cx.drop_image(image, None);
        }
    }

    /// Simulate the next frame off the main thread, no sooner than the frame
    /// period after the last one.
    fn simulate(&mut self, animating: bool, cx: &mut Context<Self>) {
        if self.simulating.is_some() {
            return;
        }
        let palette = self.props.palette;
        let engine = self
            .engine
            .take()
            .filter(|engine| engine.palette == palette);
        let glow = self.glow.get();
        let t = if animating {
            self.started.elapsed().as_secs_f32()
        } else {
            REST_T
        };
        let delay = self.next_due.saturating_duration_since(Instant::now());
        self.simulating = Some(cx.spawn(async move |this, cx| {
            if !delay.is_zero() {
                cx.background_executor().timer(delay).await;
            }
            let (engine, frame, backdrop) = cx
                .background_executor()
                .spawn(async move {
                    let mut engine = engine.unwrap_or_else(|| Engine {
                        palette,
                        lagoon: Lagoon::new(palette),
                    });
                    let frame = engine.lagoon.frame(t, glow);
                    let backdrop = backdrop_image(&frame);
                    (engine, frame, backdrop)
                })
                .await;
            let _ = this.update(cx, |view, cx| {
                view.simulating = None;
                view.engine = Some(engine);
                view.next_due = Instant::now() + Duration::from_secs_f32(1.0 / FPS);
                view.frame = Some(Arc::new(frame));
                if let Some(old) = std::mem::replace(&mut view.backdrop, backdrop) {
                    cx.defer(move |cx| cx.drop_image(old, None));
                }
                cx.notify();
            });
        }));
    }
}

/// The backdrop as an image GPUI can paint (built off the main thread).
fn backdrop_image(frame: &Frame) -> Option<Arc<gpui::RenderImage>> {
    let buffer = image::RgbaImage::from_raw(COLS as u32, ROWS as u32, frame.backdrop.clone())?;
    Some(Arc::new(gpui::RenderImage::new([image::Frame::new(
        buffer,
    )])))
}

impl Render for SceneView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let animating = !cx.reduce_motion();
        // A resting scene needs one frame; a moving one always wants the next.
        if animating || self.frame.is_none() {
            self.simulate(animating, cx);
        }
        let frame = self.frame.clone();
        let backdrop = self.backdrop.clone();
        let composer = self.composer.clone();
        let glow = self.glow.clone();
        canvas(
            |_, _, _| {},
            move |bounds, (), window, _cx| {
                let (Some(frame), Some(backdrop)) = (frame.as_deref(), backdrop.clone()) else {
                    return;
                };
                let stage = Stage::cover(bounds);
                glow.set(composer.get().map(|surface| stage.glow_under(surface)));
                window.with_content_mask(Some(gpui::ContentMask { bounds }), |window| {
                    paint(frame, backdrop, stage, window);
                });
            },
        )
        .size_full()
    }
}

/// The stage scaled to cover the layer and centered on it.
#[derive(Clone, Copy)]
struct Stage {
    origin: gpui::Point<Pixels>,
    scale: f32,
}

impl Stage {
    fn cover(bounds: Bounds<Pixels>) -> Self {
        let (width, height) = (f32::from(bounds.size.width), f32::from(bounds.size.height));
        let scale = (width / STAGE_WIDTH).max(height / STAGE_HEIGHT).max(0.01);
        let center = bounds.center();
        Self {
            origin: point(
                center.x - px(STAGE_WIDTH * scale / 2.0),
                center.y - px(STAGE_HEIGHT * scale / 2.0),
            ),
            scale,
        }
    }

    fn at(self, x: f32, y: f32) -> gpui::Point<Pixels> {
        point(
            self.origin.x + px(x * self.scale),
            self.origin.y + px(y * self.scale),
        )
    }

    fn glow_under(self, surface: Bounds<Pixels>) -> Glow {
        let to_stage = |value: Pixels, origin: Pixels| f32::from(value - origin) / self.scale;
        Glow::under(
            to_stage(surface.left(), self.origin.x),
            to_stage(surface.top(), self.origin.y),
            f32::from(surface.size.width) / self.scale,
            f32::from(surface.size.height) / self.scale,
        )
    }
}

fn hsla([r, g, b, a]: Rgba) -> Hsla {
    gpui::Rgba {
        r: r as f32 / 255.0,
        g: g as f32 / 255.0,
        b: b as f32 / 255.0,
        a: a as f32 / 255.0,
    }
    .into()
}

/// Every scene glyph, shaped once per size: (char, font, glyph, advance).
struct Glyphs {
    table: Vec<(char, gpui::FontId, gpui::GlyphId)>,
    advance: Pixels,
    /// Baseline below a glyph's vertical center.
    drop: Pixels,
}

impl Glyphs {
    fn shape(font_size: Pixels, window: &mut Window) -> Self {
        let mut font = gpui::font("Geist Mono");
        font.weight = FontWeight::MEDIUM;
        // GPUI's line cache keeps this shaping warm across frames.
        let line = window.text_system().shape_line(
            SharedString::from(GLYPHS),
            font_size,
            &[TextRun {
                len: GLYPHS.len(),
                font,
                color: gpui::white(),
                background_color: None,
                underline: None,
                strikethrough: None,
            }],
            None,
        );
        let mut table = Vec::with_capacity(GLYPHS.len());
        for run in &line.runs {
            for glyph in &run.glyphs {
                if let Some(ch) = GLYPHS[glyph.index..].chars().next() {
                    table.push((ch, run.font_id, glyph.id));
                }
            }
        }
        let count = GLYPHS.chars().count().max(1) as f32;
        Self {
            table,
            advance: line.width / count,
            drop: (line.ascent - line.descent.abs()) / 2.0,
        }
    }

    fn get(&self, ch: char) -> Option<(gpui::FontId, gpui::GlyphId)> {
        self.table
            .iter()
            .find(|(c, ..)| *c == ch)
            .map(|&(_, font, glyph)| (font, glyph))
    }
}

fn paint(frame: &Frame, backdrop: Arc<gpui::RenderImage>, stage: Stage, window: &mut Window) {
    let s = stage.scale;
    let stage_bounds = Bounds::new(
        stage.origin,
        size(
            px(COLS as f32 * CELL_WIDTH * s),
            px(ROWS as f32 * CELL_HEIGHT * s),
        ),
    );
    let _ = window.paint_image(stage_bounds, Default::default(), backdrop, 0, false);

    let grid = hsla(frame.grid);
    let line = px(s.max(0.5));
    for i in 0..COLS {
        let x = stage.origin.x + px(i as f32 * CELL_WIDTH * s);
        window.paint_quad(gpui::fill(
            Bounds::new(
                point(x, stage.origin.y),
                size(line, stage_bounds.size.height),
            ),
            grid,
        ));
    }
    for j in 0..ROWS {
        let y = stage.origin.y + px(j as f32 * CELL_HEIGHT * s);
        window.paint_quad(gpui::fill(
            Bounds::new(
                point(stage.origin.x, y),
                size(stage_bounds.size.width, line),
            ),
            grid,
        ));
    }

    let font_size = px((FONT_SIZE * s * 2.0).round() / 2.0);
    let glyphs = Glyphs::shape(font_size, window);
    let (tile_w, tile_h) = (CELL_WIDTH * s, CELL_HEIGHT * s);
    for op in &frame.ops {
        match *op {
            Op::Tile {
                col,
                row,
                inset,
                color,
            } => {
                let at = stage.at(col as f32 * CELL_WIDTH, row as f32 * CELL_HEIGHT);
                let bounds = if inset {
                    Bounds::new(
                        point(at.x + px(s), at.y + px(s)),
                        size(px(tile_w - 2.0 * s), px(tile_h - 2.0 * s)),
                    )
                } else {
                    Bounds::new(at, size(px(tile_w), px(tile_h)))
                };
                window.paint_quad(gpui::fill(bounds, hsla(color)));
            }
            Op::Glyph { x, y, ch, color } => {
                if let Some((font, glyph)) = glyphs.get(ch) {
                    let center = stage.at(x, y);
                    let origin = point(center.x - glyphs.advance / 2.0, center.y + glyphs.drop);
                    let _ = window.paint_glyph(origin, font, glyph, font_size, hsla(color));
                }
            }
        }
    }
}

// ---------- Settings → Appearance: the pack manager ----------

/// Each pack row is a Settings search hit of its own.
fn search_anchor(pack: &Pack) -> Option<SettingId> {
    match pack.family_id {
        "lagoon" => Some(SettingId::ThemePackLagoon),
        _ => None,
    }
}

/// The "Theme packs" block: each pack with its colors, what it plays, and
/// one action that applies both its variants.
pub(crate) fn packs_section(theme: &Theme, cx: &mut App) -> AnyElement {
    let themes = crate::appearance::themes(cx);
    let rows = zeron_scene::PACKS.iter().enumerate().map(|(ix, pack)| {
        let in_use = themes.variant_id(zeron_theme::Appearance::Light) == pack.light_variant_id
            && themes.variant_id(zeron_theme::Appearance::Dark) == pack.dark_variant_id;
        let swatch = |appearance: Appearance, id: &str| {
            let sample = Theme::for_selection(
                appearance,
                id,
                zeron_theme::AccentSelection::ThemeDefault,
                theme.surface_preference,
            );
            div()
                .flex_none()
                .w(px(30.0))
                .h(px(18.0))
                .rounded(px(5.0))
                .overflow_hidden()
                .border_1()
                .border_color(theme.border)
                .flex()
                .child(div().w_1_3().h_full().bg(sample.surface))
                .child(div().w_1_3().h_full().bg(sample.bg))
                .child(div().w_1_3().h_full().bg(sample.accent))
        };
        let (light, dark) = (pack.light_variant_id, pack.dark_variant_id);
        let row = widgets::card_row(theme, ix == 0)
            .child(
                div()
                    .flex()
                    .gap(px(4.0))
                    .child(swatch(Appearance::Light, light))
                    .child(swatch(Appearance::Dark, dark)),
            )
            .child(
                div()
                    .flex_1()
                    .min_w(px(160.0))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(widgets::row_title(theme, pack.name))
                            .child(widgets::badge(theme, "Animated scene")),
                    )
                    .child(widgets::meta_line(
                        theme,
                        vec![div().child(pack.description).into_any_element()],
                    )),
            )
            .map(|row| {
                if in_use {
                    row.child(widgets::badge_active(theme, "In use"))
                } else {
                    row.child(
                        widgets::text_action(theme, widgets::ActionTone::Filled, "Use pack")
                            .id(SharedString::from(format!("theme-pack-{}", pack.family_id)))
                            .tab_index(0)
                            .role(gpui::Role::Button)
                            .focus_visible(|s| s.border_2().border_color(theme.accent).opacity(1.0))
                            .on_click(move |_, _, cx| {
                                crate::appearance::set_theme(Appearance::Light, light, cx);
                                crate::appearance::set_theme(Appearance::Dark, dark, cx);
                            }),
                    )
                }
            });
        match search_anchor(pack) {
            Some(id) => row.search_anchor(id).into_any_element(),
            None => row.into_any_element(),
        }
    });
    widgets::section(
        theme,
        "Theme packs",
        widgets::section_card(theme).mt_0().children(rows),
    )
    .into_any_element()
}
