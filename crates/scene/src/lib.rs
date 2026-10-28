//! Animated scenes that ship with theme packs.
//!
//! A theme pack is a built-in theme family plus a scene that plays behind the
//! blank new-chat composer. Scenes are pure functions of time: each frame is
//! simulated off the UI thread into a tiny backdrop image (one pixel per
//! cell) and a list of cell tiles and glyphs in stage coordinates. The host
//! scales the stage to cover its bounds and paints the ops with native quads
//! and glyph sprites, so nothing large is uploaded per frame.

mod lagoon;

pub use lagoon::{LOOP as LAGOON_LOOP, Lagoon};

/// Which scene a pack plays.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Scene {
    Lagoon,
}

/// Day for light variants, night for dark ones: the same motion over a
/// darker sea.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Palette {
    Day,
    Night,
}

/// A built-in theme family paired with a scene.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Pack {
    pub family_id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub light_variant_id: &'static str,
    pub dark_variant_id: &'static str,
    pub scene: Scene,
}

pub const PACKS: &[Pack] = &[Pack {
    family_id: "lagoon",
    name: "Lagoon",
    description: "A Hawaiian lagoon in ASCII cells: turtles, a manta, dolphins, \
                  yellow tangs, a humpback and drifting flowers.",
    light_variant_id: "lagoon-day",
    dark_variant_id: "lagoon-night",
    scene: Scene::Lagoon,
}];

pub fn pack_for_family(family_id: &str) -> Option<&'static Pack> {
    PACKS.iter().find(|pack| pack.family_id == family_id)
}

/// The stage every scene is authored on; hosts scale it to cover.
pub const STAGE_WIDTH: f32 = 1944.0;
pub const STAGE_HEIGHT: f32 = 1760.0;
pub const CELL_WIDTH: f32 = 16.0;
pub const CELL_HEIGHT: f32 = 22.0;
pub const COLS: usize = 122; // ceil(STAGE_WIDTH / CELL_WIDTH)
pub const ROWS: usize = 80; // ceil(STAGE_HEIGHT / CELL_HEIGHT)
/// Glyph size on the stage, in the interface's monospace face.
pub const FONT_SIZE: f32 = 15.0;

/// Straight-alpha RGBA.
pub type Rgba = [u8; 4];

/// One paint operation, in stage pixels, painted in order.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Op {
    /// A filled cell. `inset` leaves the 1 px gutter that makes creatures
    /// read as tiles; shadows fill the whole cell.
    Tile {
        col: u16,
        row: u16,
        inset: bool,
        color: Rgba,
    },
    /// A glyph centered on (`x`, `y`).
    Glyph {
        x: f32,
        y: f32,
        ch: char,
        color: Rgba,
    },
}

/// Every glyph a scene can emit, so hosts can resolve them once.
pub const GLYPHS: &str = "8%XSt;:',.o~-\u{b7}*+\u{b0}";

/// The frosted light pooled under the composer, as an ellipse in stage
/// pixels; it brightens the water and every cell inside it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Glow {
    pub x: f32,
    pub y: f32,
    pub radius_x: f32,
    pub radius_y: f32,
}

impl Glow {
    /// The glow for a composer surface at these stage bounds: centered on
    /// its top edge, so the light also pools behind the heading above it.
    pub fn under(left: f32, top: f32, width: f32, _height: f32) -> Self {
        let radius_x = width * 0.66;
        Self {
            x: left + width / 2.0,
            y: top,
            radius_x,
            radius_y: radius_x * 0.46,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Frame {
    /// `COLS`×`ROWS` straight-alpha BGRA, top row first: the water with its
    /// light, one pixel per cell, meant to be stretched with filtering.
    pub backdrop: Vec<u8>,
    /// Faint cell grid over the backdrop.
    pub grid: Rgba,
    pub ops: Vec<Op>,
}
