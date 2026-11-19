//! The geometry of a listener's data-flow diagram, the Factory desktop app's
//! diagonal layout (`Jlc`, `UKe`, `occ`, R:564415-564960): a source slab, two
//! towers and two cabinets on an isometric floor. Every length is Factory's.
//! Carried from the GPUI app's `crates/ui/src/harness/listener_flow.rs`
//! (frozen) with its tests, for the Droid proxy (droid.rs): `shapes` lays it
//! out at the fixed fit (deviation 85) and the plugin draws what it's given
//! on `ui.canvas` (auto_flow.luau), as the GPUI app's
//! `automations/data_flow.rs` painted it. The GPUI file's `dashes` isn't
//! here: the canvas strokes Factory's `9px 6px` dash itself.
use serde_json::{Value as Json, json};

use super::listeners::{Source, Stage};

const UNIT: f32 = 27.0; // `Ilt`
const SLOPE: f32 = UNIT / 48.0; // `uRe`
const NODE_WIDTH: f32 = 96.0; // `bue.width`
const NODE_DEPTH: f32 = UNIT * 2.0; // `bue.depth`
const ACCENT_EXTRUSION: f32 = UNIT / 2.0; // `rQ.accent`
const TOWER_EXTRUSION: f32 = UNIT / 2.0 * 9.0; // `rQ.tower`
const CABINET_WALL: f32 = 24.0; // `jP`
const GAP: f32 = 40.0; // `Mlc`
const GAP_AFTER_CABINET: f32 = 64.0; // `Olc`
const SOURCE_PITCH: f32 = 34.0; // `pUe`
const SOURCE_MARK: f32 = 26.0; // `yue`
const LABEL_HEIGHT: f32 = 28.0; // `v6`
const LABEL_GAP: f32 = 12.0; // `wrn`
const LABEL_PADDING: f32 = 10.0; // `jKe`
/// The most source marks drawn, and how many to a row (`klc`, `Rlc`).
pub const MAX_SOURCES: usize = 4;
const SOURCES_PER_ROW: usize = 2;
/// The grid floor's repeat (`FKe`, `wvo`).
pub const GRID_HEIGHT: f32 = UNIT * 2.0;
pub const GRID_SLOPE: f32 = SLOPE;
/// How high the diagram sits (`Mcc`), and its padding (`Ivo`).
pub const DIAGRAM_HEIGHT: f32 = 320.0;
const FIT_PADDING: f32 = 8.0;
/// `tOt`.
const MAX_ZOOM: f32 = 2.5;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Point {
    pub x: f32,
    pub y: f32,
}

const fn pt(x: f32, y: f32) -> Point {
    Point { x, y }
}

/// `Hlc`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shape {
    Source,
    Tower,
    Cabinet,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Node {
    pub stage: Stage,
    pub shape: Shape,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub depth: f32,
    pub extrusion: f32,
    pub label_width: f32,
}

impl Node {
    fn half_width(&self) -> f32 {
        self.width / 2.0
    }

    fn half_depth(&self) -> f32 {
        self.depth / 2.0
    }

    fn at(&self, x: f32, y: f32) -> Point {
        pt(self.x + x, self.y + y)
    }

    /// `topPoints`.
    pub fn top(&self) -> Vec<Point> {
        let (w, d, hw, hd) = (self.width, self.depth, self.half_width(), self.half_depth());
        vec![self.at(hw, 0.0), self.at(w, hd), self.at(hw, d), self.at(0.0, hd)]
    }

    /// `leftPoints`.
    pub fn left(&self) -> Vec<Point> {
        let (d, hw, hd, e) = (self.depth, self.half_width(), self.half_depth(), self.extrusion);
        vec![self.at(0.0, hd), self.at(hw, d), self.at(hw, d + e), self.at(0.0, hd + e)]
    }

    /// `rightPoints`.
    pub fn right(&self) -> Vec<Point> {
        let (w, d, hw, hd, e) = (self.width, self.depth, self.half_width(), self.half_depth(), self.extrusion);
        vec![self.at(hw, d), self.at(w, hd), self.at(w, hd + e), self.at(hw, d + e)]
    }

    /// `edgePath`, one polyline each.
    pub fn edges(&self) -> Vec<Vec<Point>> {
        let (w, d, hw, hd, e) = (self.width, self.depth, self.half_width(), self.half_depth(), self.extrusion);
        vec![
            vec![
                self.at(hw, 0.0),
                self.at(w, hd),
                self.at(w, hd + e),
                self.at(hw, d + e),
                self.at(0.0, hd + e),
                self.at(0.0, hd),
                self.at(hw, 0.0),
            ],
            vec![self.at(0.0, hd), self.at(hw, d), self.at(w, hd)],
            vec![self.at(hw, d), self.at(hw, d + e)],
        ]
    }

    /// `towerLevelPoints`: the rings up a tower.
    pub fn levels(&self) -> Vec<Vec<Point>> {
        if self.shape != Shape::Tower {
            return Vec::new();
        }
        let (w, d, hw, hd) = (self.width, self.depth, self.half_width(), self.half_depth());
        [0.25, 0.5, 0.75]
            .into_iter()
            .map(|level| {
                let f = self.extrusion * level;
                vec![self.at(0.0, hd + f), self.at(hw, d + f), self.at(w, hd + f)]
            })
            .collect()
    }

    /// The cabinet's back rim (`data-cabinet-rim`).
    pub fn rim(&self) -> Vec<Vec<Point>> {
        let (w, hw, hd) = (self.width, self.half_width(), self.half_depth());
        vec![
            vec![self.at(0.0, hd - CABINET_WALL), self.at(hw, -CABINET_WALL), self.at(w, hd - CABINET_WALL)],
            vec![self.at(hw, -CABINET_WALL), self.at(hw, 0.0)],
        ]
    }

    /// The cabinet's five empty slots (`data-cabinet-slot`, `Wqn`).
    pub fn slots(&self) -> Vec<(Point, Point)> {
        (0..5)
            .map(|ix| {
                let offset = ix as f32 - 2.0;
                let x = self.half_width() - 8.0 * offset;
                let y = self.half_depth() - 7.0 + 4.5 * offset;
                (self.at(x - 17.0, y - 9.56), self.at(x + 17.0, y + 9.56))
            })
            .collect()
    }

    /// The cabinet's two near walls (`data-cabinet-wall`).
    pub fn walls(&self) -> [Vec<Point>; 2] {
        let (w, d, hw, hd) = (self.width, self.depth, self.half_width(), self.half_depth());
        [
            vec![self.at(0.0, hd - CABINET_WALL), self.at(hw, d - CABINET_WALL), self.at(hw, d), self.at(0.0, hd)],
            vec![self.at(hw, d - CABINET_WALL), self.at(w, hd - CABINET_WALL), self.at(w, hd), self.at(hw, d)],
        ]
    }

    /// Where its label's middle sits, none on the source (`Ke`, `We`, `nt`,
    /// R:565610-565638): a cabinet's clears its walls.
    pub fn label_center(&self) -> Option<Point> {
        let lift = LABEL_HEIGHT / 2.0 + LABEL_GAP;
        match self.shape {
            Shape::Source => None,
            Shape::Tower => Some(self.at(self.half_width(), -lift)),
            Shape::Cabinet => Some(self.at(self.half_width(), -lift - 30.0)),
        }
    }

    /// The middle of its top face, where the source marks go.
    pub fn top_center(&self) -> Point {
        self.at(self.half_width(), self.half_depth())
    }

    /// `iOt`.
    fn reach(&self, exit: bool) -> f32 {
        match self.shape {
            Shape::Source => self.half_width(),
            _ if exit => self.half_width() / 2.0,
            Shape::Cabinet => {
                let n = self.half_depth() - CABINET_WALL;
                self.half_width() - n * self.half_width() / (2.0 * self.half_depth())
            }
            Shape::Tower => self.half_width(),
        }
    }

    /// Where a connector meets it (`a`, `occ`).
    fn port(&self, exit: bool) -> Point {
        let u = if exit { 1.0 } else { -1.0 } * self.reach(exit);
        pt(self.x + self.half_width() + u, self.y + self.extrusion + self.half_depth() + u * SLOPE)
    }
}

/// How wide the source slab is for its marks (`j`, `wcc`).
fn source_width(sources: usize) -> f32 {
    let count = sources.clamp(1, MAX_SOURCES);
    let columns = count.min(SOURCES_PER_ROW);
    let rows = count.div_ceil(columns);
    let across = (columns + rows - 2) as f32 * SOURCE_PITCH / 2.0 + SOURCE_MARK;
    across * 2.0 / (1.0 + SLOPE * SLOPE).sqrt()
}

/// A label's width (`labelWidth`): towers keep room for a state dot.
fn label_width(stage: Stage, shape: Shape) -> f32 {
    let text = stage.label().chars().count() as f32 * 7.4;
    text.ceil()
        + match shape {
            Shape::Tower => LABEL_PADDING + 30.0 + 8.0,
            _ => LABEL_PADDING * 2.0,
        }
}

/// The five stages laid out down the diagonal (`Jlc`).
pub fn layout(sources: usize) -> Vec<Node> {
    let width = source_width(sources);
    let mut nodes: Vec<Node> = Stage::ALL
        .into_iter()
        .map(|stage| {
            let (shape, width, extrusion) = match stage {
                Stage::Integrations => (Shape::Source, width, ACCENT_EXTRUSION),
                Stage::Intake | Stage::Worker => (Shape::Tower, NODE_WIDTH, TOWER_EXTRUSION),
                Stage::Signals | Stage::Prs => (Shape::Cabinet, NODE_WIDTH, 0.0),
            };
            Node { stage, shape, x: 0.0, y: 0.0, width, depth: NODE_DEPTH, extrusion, label_width: label_width(stage, shape) }
        })
        .collect();
    let start = nodes[0].half_width().max(nodes[0].label_width / 2.0);
    let mut center = start;
    for ix in 0..nodes.len() {
        if ix > 0 {
            let previous = &nodes[ix - 1];
            let gap = if previous.shape == Shape::Cabinet { GAP_AFTER_CABINET } else { GAP };
            center += previous.reach(true) + gap + nodes[ix].reach(false);
        }
        let node = &mut nodes[ix];
        node.x = center - node.half_width();
        node.y = (center - start) * SLOPE - node.extrusion - node.half_depth();
    }
    nodes
}

/// The dashed lines between stages (`occ`).
pub fn connectors(nodes: &[Node]) -> Vec<(Point, Point)> {
    nodes.windows(2).map(|pair| (pair[0].port(true), pair[1].port(false))).collect()
}

/// What the diagram covers (`ee`, `wcc`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Bounds {
    pub x0: f32,
    pub y0: f32,
    pub x1: f32,
    pub y1: f32,
}

pub fn bounds(nodes: &[Node]) -> Bounds {
    let mut out = Bounds { x0: f32::MAX, y0: f32::MAX, x1: f32::MIN, y1: f32::MIN };
    for node in nodes {
        let reach = match node.shape {
            Shape::Source => node.half_width(),
            _ => node.width.max(node.label_width) / 2.0,
        };
        let middle = node.x + node.half_width();
        out.x0 = out.x0.min(middle - reach);
        out.x1 = out.x1.max(middle + reach);
        out.y1 = out.y1.max(node.y + node.depth + node.extrusion);
        let top = match node.label_center() {
            Some(label) => label.y - LABEL_HEIGHT / 2.0,
            None => node.y,
        };
        out.y0 = out.y0.min(top);
    }
    out
}

/// Fitted to the diagram's height (`Ilc`'s fit, `fitPadding`, `maxZoom`).
pub fn fit_scale(bounds: Bounds) -> f32 {
    ((DIAGRAM_HEIGHT - FIT_PADDING * 2.0) / (bounds.y1 - bounds.y0)).min(MAX_ZOOM)
}

/// The diagram's width at that scale.
pub fn fitted_width(bounds: Bounds, scale: f32) -> f32 {
    (bounds.x1 - bounds.x0) * scale + FIT_PADDING * 2.0
}

/// A point's place in the diagram at that scale.
pub fn place(point: Point, bounds: Bounds, scale: f32) -> Point {
    pt((point.x - bounds.x0) * scale + FIT_PADDING, (point.y - bounds.y0) * scale + FIT_PADDING)
}

/// Where each source mark's middle goes, from the slab's middle (`Vlc`): one
/// row or two, along the floor's axes.
pub fn source_marks(count: usize) -> Vec<Point> {
    let count = count.clamp(1, MAX_SOURCES);
    let columns = count.min(SOURCES_PER_ROW);
    let rows = count.div_ceil(columns);
    (0..count)
        .map(|ix| {
            let column = (ix % columns) as f32 - (columns as f32 - 1.0) / 2.0;
            let row = (ix / columns) as f32 - (rows as f32 - 1.0) / 2.0;
            let unit = SOURCE_PITCH / 2.0;
            pt((column - row) * unit, (column + row) * unit * SLOPE)
        })
        .collect()
}

/// The size a source mark draws at (`yue`).
pub const SOURCE_MARK_SIZE: f32 = SOURCE_MARK;
pub const LABEL_BOX_HEIGHT: f32 = LABEL_HEIGHT;

/// A length as published: to a hundredth of a point.
fn n(v: f32) -> Json {
    json!(((v as f64) * 100.0).round() / 100.0)
}

fn points(list: &[Point]) -> Json {
    Json::Array(list.iter().map(|p| json!([n(p.x), n(p.y)])).collect())
}

/// The diagram for a listener whose config names `sources`, laid out at the
/// fixed fit as the GPUI app's `automations/data_flow.rs` painted it
/// (`diagram`, `paint_node`), every point in the diagram's own points from
/// its top left:
/// - `width`, `height` (`Mcc`, 320);
/// - `grid`: the floor's lines (`data-grid-line`), 0.75 wide, in the grid's
///   colour; `connectors`: the dashed lines between stages (`occ`), 1.5 wide;
/// - `nodes`, in Factory's order, each `{ stage (`Xqn`'s id), opens, draw =
///   [{ op ("fill" | "stroke"), tone ("top" | "left" | "right" | "wall" |
///   "outline" | "slot"), part, points }] (in painting order), hit = { x, y, w, h }
///   (its footprint, its tooltip's and its click's), label? = { x, y, w, h }
///   (the towers' and cabinets' label boxes) }`. `part`: which of Factory's
///   marked parts the op is, as its hover look treats them (`vcc`,
///   R:564991-565033): "face" (`data-node-face`, brightened), "edge" and
///   "level" (`data-node-edge`, `data-node-level`: stroked brighter, 1.5
///   wide), "wall_edge" (a cabinet wall's own stroke, brightened with it),
///   "rim" and "slot" (`data-cabinet-rim`, `-slot`: unchanged). `opens`: the stage takes a
///   click on zgx: Triage alone, the listener agent opened; Factory's
///   Agents and PRs filter tabs zgx doesn't have yet, so they're left
///   unselectable, as Factory leaves a stage whose handler isn't given
///   (`selectableNodeIds`, R:566156-566160; deviation 126);
/// - `marks`: the source marks on the slab (`data-source-mark`), `{ x, y,
///   size, glyph }` (top left; one generic mark with no sources);
/// - `integrations`: each source's label once, for Integrations' tooltip
///   ("Connected integrations:", `Tcc`, R:565745).
pub fn shapes(sources: &[super::listeners::DataSource]) -> Json {
    let mut integrations: Vec<String> = Vec::new();
    let mut keys: Vec<Source> = Vec::new();
    for s in sources {
        let source = Source::of(&s.kind);
        if !integrations.contains(&source.label) {
            integrations.push(source.label.clone());
        }
        if keys.len() < MAX_SOURCES && !keys.iter().any(|k| k.key == source.key) {
            keys.push(source);
        }
    }
    let nodes = layout(keys.len());
    let area = bounds(&nodes);
    let scale = fit_scale(area);
    let width = fitted_width(area, scale);
    let at = |list: Vec<Point>| -> Vec<Point> { list.into_iter().map(|p| place(p, area, scale)).collect() };

    // The floor: one family of lines each way.
    let mut grid = Vec::new();
    let (spread, step, rise) = (DIAGRAM_HEIGHT + width * GRID_SLOPE, GRID_HEIGHT * scale, width * GRID_SLOPE);
    let mut offset = -spread;
    while offset < spread {
        grid.push(points(&[pt(0.0, offset), pt(width, offset + rise)]));
        grid.push(points(&[pt(0.0, offset + rise), pt(width, offset)]));
        offset += step;
    }
    let connectors: Vec<Json> = connectors(&nodes).into_iter().map(|(a, b)| points(&at(vec![a, b]))).collect();

    let drawn: Vec<Json> = nodes
        .iter()
        .map(|node| {
            let mut draw: Vec<Json> = Vec::new();
            let mut op = |op: &str, tone: &str, part: &str, list: Vec<Point>| {
                draw.push(json!({ "op": op, "tone": tone, "part": part, "points": points(&list) }))
            };
            match node.shape {
                Shape::Source | Shape::Tower => {
                    op("fill", "top", "face", at(node.top()));
                    op("fill", "left", "face", at(node.left()));
                    op("fill", "right", "face", at(node.right()));
                    for edge in node.edges() {
                        op("stroke", "outline", "edge", at(edge));
                    }
                    for level in node.levels() {
                        op("stroke", "outline", "level", at(level));
                    }
                }
                Shape::Cabinet => {
                    for rim in node.rim() {
                        op("stroke", "outline", "rim", at(rim));
                    }
                    op("fill", "top", "face", at(node.top()));
                    for (from, to) in node.slots() {
                        op("stroke", "slot", "slot", at(vec![from, to]));
                    }
                    for wall in node.walls() {
                        let wall = at(wall);
                        let mut outline = wall.clone();
                        outline.push(wall[0]);
                        op("fill", "wall", "face", wall);
                        op("stroke", "slot", "wall_edge", outline);
                    }
                }
            }
            let corner = place(pt(node.x, node.y), area, scale);
            let label = node.label_center().map(|label| {
                let middle = place(label, area, scale);
                let (w, h) = (node.label_width * scale, LABEL_BOX_HEIGHT * scale);
                json!({ "x": n((middle.x - w / 2.0).max(0.0)), "y": n(middle.y - h / 2.0), "w": n(w), "h": n(h) })
            });
            json!({
                "stage": node.stage.key(),
                "opens": matches!(node.stage, Stage::Intake | Stage::Worker),
                "draw": draw,
                "hit": { "x": n(corner.x), "y": n(corner.y), "w": n(node.width * scale), "h": n((node.depth + node.extrusion) * scale) },
                "label": label,
            })
        })
        .collect();

    let mut marks = Vec::new();
    if let Some(source) = nodes.iter().find(|n| n.shape == Shape::Source) {
        let middle = place(source.top_center(), area, scale);
        let size = SOURCE_MARK_SIZE * scale * 0.72;
        let glyphs: Vec<&str> = if keys.is_empty() { vec!["bell"] } else { keys.iter().map(Source::glyph).collect() };
        for (glyph, offset) in glyphs.iter().zip(source_marks(glyphs.len())) {
            marks.push(json!({
                "x": n(middle.x + offset.x * scale - size / 2.0),
                "y": n(middle.y + offset.y * scale - size / 2.0),
                "size": n(size),
                "glyph": glyph,
            }));
        }
    }
    json!({
        "width": n(width),
        "height": n(DIAGRAM_HEIGHT),
        "grid": grid,
        "connectors": connectors,
        "nodes": drawn,
        "marks": marks,
        "integrations": integrations,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_published_shapes_are_the_gpui_painters_at_the_fixed_fit() {
        use super::super::listeners::DataSource;
        let s = |kind: &str| DataSource { kind: kind.into(), label: None };
        let flow = shapes(&[s("GitHub"), s("github"), s("slack"), s("Linear"), s("sentry"), s("jira")]);
        assert_eq!(flow["height"], json!(320.0));
        let nodes = flow["nodes"].as_array().unwrap();
        let stages: Vec<&str> = nodes.iter().map(|n| n["stage"].as_str().unwrap()).collect();
        assert_eq!(stages, ["integrations", "intake", "signals", "worker", "prs"]);
        // Triage and Agents open on zgx; PRs waits for its tab (deviation 126).
        let opens: Vec<bool> = nodes.iter().map(|n| n["opens"].as_bool().unwrap()).collect();
        assert_eq!(opens, [false, true, false, true, false]);
        // The slab has no label box; the rest have.
        assert!(nodes[0]["label"].is_null());
        assert!(nodes[1..].iter().all(|n| n["label"]["w"].as_f64().unwrap() > 0.0));
        // A tower: three faces, then its edges and levels; a cabinet: its rim first.
        assert_eq!(nodes[1]["draw"][0]["tone"], "top");
        assert_eq!(nodes[1]["draw"].as_array().unwrap().len(), 3 + 3 + 3);
        assert_eq!(nodes[2]["draw"][0]["op"], "stroke");
        // Each op says which of Factory's parts it is, for the hover look
        // (`data-node-face`, `-edge`, `-level`, `data-cabinet-rim`, `-slot`;
        // a wall's outline is its face's own stroke).
        let parts = |n: usize| -> Vec<&str> { nodes[n]["draw"].as_array().unwrap().iter().map(|d| d["part"].as_str().unwrap()).collect() };
        assert_eq!(parts(1), ["face", "face", "face", "edge", "edge", "edge", "level", "level", "level"]);
        assert_eq!(parts(0), ["face", "face", "face", "edge", "edge", "edge"]);
        assert_eq!(
            parts(2),
            ["rim", "rim", "face", "slot", "slot", "slot", "slot", "slot", "face", "wall_edge", "face", "wall_edge"]
        );
        assert_eq!(flow["connectors"].as_array().unwrap().len(), 4);
        // Marks: one a source key, at most four; GitHub's own glyph, a bell for the rest.
        let glyphs: Vec<&str> = flow["marks"].as_array().unwrap().iter().map(|m| m["glyph"].as_str().unwrap()).collect();
        assert_eq!(glyphs, ["github", "bell", "bell", "bell"]);
        // Integrations' tooltip lists each label once, all of them.
        assert_eq!(flow["integrations"], json!(["GitHub", "Slack", "Linear", "Sentry", "Jira"]));
        // Everything inside the diagram.
        let width = flow["width"].as_f64().unwrap();
        for node in nodes {
            for d in node["draw"].as_array().unwrap() {
                for p in d["points"].as_array().unwrap() {
                    let (x, y) = (p[0].as_f64().unwrap(), p[1].as_f64().unwrap());
                    assert!((-0.01..=width + 0.01).contains(&x) && (-0.01..=320.01).contains(&y), "{p}");
                }
            }
        }
        // No sources: one generic mark, nothing listed.
        let none = shapes(&[]);
        assert_eq!(none["marks"].as_array().unwrap().len(), 1);
        assert_eq!(none["marks"][0]["glyph"], "bell");
        assert_eq!(none["integrations"], json!([]));
    }

    #[test]
    fn stages_run_down_the_diagonal_in_order() {
        let nodes = layout(1);
        let stages: Vec<Stage> = nodes.iter().map(|n| n.stage).collect();
        assert_eq!(stages, Stage::ALL);
        let middles: Vec<f32> = nodes.iter().map(|n| n.x + n.width / 2.0).collect();
        assert!(middles.windows(2).all(|m| m[0] < m[1]));
        assert_eq!(nodes[1].shape, Shape::Tower);
        assert_eq!(nodes[1].extrusion, 121.5);
        assert_eq!(nodes[2].shape, Shape::Cabinet);
    }

    #[test]
    fn a_stage_keeps_its_middle_on_the_floors_slope() {
        let nodes = layout(1);
        let base = |n: &Node| n.y + n.extrusion + n.depth / 2.0;
        let (first, last) = (&nodes[1], &nodes[4]);
        let run = (last.x + last.width / 2.0) - (first.x + first.width / 2.0);
        assert!((base(last) - base(first) - run * SLOPE).abs() < 0.01);
    }

    #[test]
    fn connectors_join_neighbours_with_factorys_exit_and_entry() {
        let nodes = layout(1);
        let lines = connectors(&nodes);
        assert_eq!(lines.len(), 4);
        // A tower leaves halfway down its right edge.
        let tower = &nodes[1];
        assert!((lines[1].0.x - (tower.x + tower.width / 2.0 + 24.0)).abs() < 0.01);
        // A cabinet takes the line just inside its near corner.
        let cabinet = &nodes[2];
        let inset = 48.0 - 3.0 * 48.0 / 54.0;
        assert!((lines[1].1.x - (cabinet.x + cabinet.width / 2.0 - inset)).abs() < 0.01);
    }

    #[test]
    fn more_sources_widen_the_slab_and_stay_capped() {
        assert!(source_width(2) > source_width(1));
        assert_eq!(source_width(4), source_width(9));
        assert_eq!(source_marks(9).len(), MAX_SOURCES);
        assert_eq!(source_marks(0), vec![pt(0.0, 0.0)]);
    }

    #[test]
    fn the_fit_holds_everything_inside_the_diagrams_height() {
        let nodes = layout(1);
        let area = bounds(&nodes);
        let scale = fit_scale(area);
        assert!(scale <= MAX_ZOOM);
        for node in &nodes {
            for point in node.top().into_iter().chain(node.left()).chain(node.right()) {
                let placed = place(point, area, scale);
                assert!(placed.y >= 0.0 && placed.y <= DIAGRAM_HEIGHT, "{placed:?}");
                assert!(placed.x >= 0.0 && placed.x <= fitted_width(area, scale), "{placed:?}");
            }
        }
    }
}
