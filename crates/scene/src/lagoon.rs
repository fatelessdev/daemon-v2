//! A top-down Hawaiian lagoon in ASCII cells: three green turtles, a manta,
//! two dolphins, a school of yellow tangs, a humpback below them, and
//! hibiscus and plumeria drifting across, under caustics and sun bands.
//!
//! Every motion has an integer number of cycles per [`LOOP`], so the scene
//! loops seamlessly. Creatures are rasterized at 4×4 samples per cell and
//! averaged into cell coverage, then each covered cell becomes a tile and a
//! glyph picked from its brightness.

use std::f32::consts::{PI, TAU};

use tiny_skia::{
    Color, FillRule, GradientStop, Paint, PathBuilder, Pixmap, Point, RadialGradient, Rect,
    SpreadMode, Stroke, Transform,
};

use crate::{
    CELL_HEIGHT as CH, CELL_WIDTH as CW, COLS, Frame, Glow, Op, Palette, ROWS, Rgba,
    STAGE_HEIGHT as H, STAGE_WIDTH as W,
};

/// Loop length in seconds.
pub const LOOP: f32 = 24.5;
const W_LOOP: f32 = TAU / LOOP;
/// Samples per cell edge.
const SS: usize = 4;

type Rgb = [f32; 3];

const DAY: [(f32, Rgb); 4] = [
    (0.0, [178.0, 244.0, 232.0]),
    (0.42, [74.0, 214.0, 214.0]),
    (0.78, [26.0, 168.0, 202.0]),
    (1.0, [14.0, 128.0, 182.0]),
];
const NIGHT: [(f32, Rgb); 4] = [
    (0.0, [44.0, 126.0, 132.0]),
    (0.42, [20.0, 92.0, 108.0]),
    (0.78, [10.0, 62.0, 84.0]),
    (1.0, [6.0, 38.0, 60.0]),
];

const RAMP: &[char] = &['8', '%', 'X', 'S', 'S', 't', '%', 't', ';', ':'];
const EDGE: &[char] = &['\'', ',', '.', 'o', ':', ';'];
const WAKE: &[char] = &['.', '\u{b7}', 'o', '\u{b0}'];
const SPRINKLES: [Rgb; 4] = [
    [255.0, 95.0, 162.0],
    [22.0, 199.0, 154.0],
    [139.0, 108.0, 255.0],
    [255.0, 176.0, 0.0],
];

/// The sin-based float hash the scene's flicker and placement are tuned to.
fn hash(a: f32, b: f32, c: f32) -> f32 {
    let h = ((a as f64) * 127.1 + (b as f64) * 311.7 + (c as f64) * 74.7).sin() * 43758.5453;
    (h - h.floor()) as f32
}

fn mix(a: Rgb, b: Rgb, k: f32) -> Rgb {
    [
        a[0] + (b[0] - a[0]) * k,
        a[1] + (b[1] - a[1]) * k,
        a[2] + (b[2] - a[2]) * k,
    ]
}

fn lum(c: Rgb) -> f32 {
    (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255.0
}

fn rgba(c: Rgb, a: f32) -> Rgba {
    [
        c[0].clamp(0.0, 255.0) as u8,
        c[1].clamp(0.0, 255.0) as u8,
        c[2].clamp(0.0, 255.0) as u8,
        (a.clamp(0.0, 1.0) * 255.0).round() as u8,
    ]
}

fn ramp(stops: &[(f32, Rgb); 4], k: f32) -> Rgb {
    let k = k.clamp(0.0, 1.0);
    for pair in stops.windows(2) {
        let ((k0, c0), (k1, c1)) = (pair[0], pair[1]);
        if k <= k1 {
            return mix(c0, c1, (k - k0) / (k1 - k0));
        }
    }
    stops[3].1
}

// ---------- paths: closed curves with integer harmonics of the loop ----------

type PathFn = fn(f32) -> (f32, f32);

fn turtle_a(t: f32) -> (f32, f32) {
    let w = W_LOOP;
    (
        972.0 + 1080.0 * (w * t + 0.3).cos(),
        860.0 + 640.0 * (w * t + 0.3).sin() + 140.0 * (2.0 * w * t).sin(),
    )
}
fn turtle_b(t: f32) -> (f32, f32) {
    let w = W_LOOP;
    (
        900.0 + 700.0 * (-w * t + 1.0).sin(),
        880.0 - 1080.0 * (-w * t + 1.0).cos(),
    )
}
fn turtle_c(t: f32) -> (f32, f32) {
    let w = W_LOOP;
    (
        972.0 + 1150.0 * (w * t + 4.0).sin(),
        900.0 + 560.0 * (2.0 * w * t + 4.6).sin(),
    )
}
fn manta_path(t: f32) -> (f32, f32) {
    let w = W_LOOP;
    (
        972.0 + 1380.0 * (-w * t + 3.6).cos(),
        820.0 + 900.0 * (-w * t + 3.6).sin(),
    )
}
fn dolphin_path(t: f32) -> (f32, f32) {
    let w = W_LOOP;
    (
        972.0 + 1350.0 * (2.0 * w * t + 0.8).cos(),
        900.0 + 950.0 * (2.0 * w * t + 0.8).sin() + 160.0 * (4.0 * w * t).sin(),
    )
}
fn school_path(t: f32) -> (f32, f32) {
    let w = W_LOOP;
    (
        972.0 + 1150.0 * (2.0 * w * t + 5.0).sin(),
        880.0 + 800.0 * (3.0 * w * t + 1.0).sin(),
    )
}
fn whale_path(t: f32) -> (f32, f32) {
    let w = W_LOOP;
    (
        972.0 + 1900.0 * (w * t + 2.4).cos(),
        1350.0 + 380.0 * (w * t + 2.4).sin(),
    )
}

/// Position and heading along a path.
fn pose(path: PathFn, t: f32) -> (f32, f32, f32) {
    let (x, y) = path(t);
    let (x2, y2) = path(t + 0.02);
    (x, y, (y2 - y).atan2(x2 - x))
}

const FISH: [(f32, f32); 11] = [
    (0.0, 0.0),
    (-120.0, -70.0),
    (-120.0, 75.0),
    (-240.0, -10.0),
    (-230.0, -140.0),
    (-235.0, 130.0),
    (-360.0, -75.0),
    (-355.0, 70.0),
    (-470.0, 5.0),
    (-480.0, -150.0),
    (-470.0, 150.0),
];

#[derive(Clone, Copy)]
enum Flower {
    Hibiscus,
    Plumeria,
}

/// Kind, loop phase, entry height, size, spin direction.
const FLOWERS: [(Flower, f32, f32, f32, f32); 5] = [
    (Flower::Hibiscus, 0.0, 260.0, 1.0, 1.0),
    (Flower::Plumeria, 0.22, 1240.0, 0.9, -1.0),
    (Flower::Hibiscus, 0.47, 640.0, 0.8, -1.0),
    (Flower::Plumeria, 0.63, 1560.0, 1.1, 1.0),
    (Flower::Plumeria, 0.86, 120.0, 0.8, 1.0),
];

// ---------- a canvas-like painter over a tiny-skia pixmap ----------

fn solid(hex: u32) -> Paint<'static> {
    let mut paint = Paint::default();
    paint.set_color_rgba8((hex >> 16) as u8, (hex >> 8) as u8, hex as u8, 255);
    paint.anti_alias = true;
    paint
}

fn color(hex: u32, alpha: f32) -> Color {
    Color::from_rgba8(
        (hex >> 16) as u8,
        (hex >> 8) as u8,
        hex as u8,
        (alpha * 255.0) as u8,
    )
}

struct Painter<'a> {
    pixmap: &'a mut Pixmap,
    ts: Transform,
    stack: Vec<Transform>,
}

impl Painter<'_> {
    fn save(&mut self) {
        self.stack.push(self.ts);
    }
    fn restore(&mut self) {
        if let Some(ts) = self.stack.pop() {
            self.ts = ts;
        }
    }
    fn translate(&mut self, x: f32, y: f32) {
        self.ts = self.ts.pre_translate(x, y);
    }
    fn rotate(&mut self, radians: f32) {
        let (s, c) = radians.sin_cos();
        self.ts = self
            .ts
            .pre_concat(Transform::from_row(c, s, -s, c, 0.0, 0.0));
    }
    fn scale(&mut self, s: f32) {
        self.ts = self.ts.pre_scale(s, s);
    }

    fn fill(&mut self, path: PathBuilder, paint: &Paint<'_>) {
        if let Some(path) = path.finish() {
            self.pixmap
                .fill_path(&path, paint, FillRule::Winding, self.ts, None);
        }
    }

    /// `ctx.ellipse(x, y, rx, ry, rot)` filled.
    fn ell(&mut self, x: f32, y: f32, rx: f32, ry: f32, rot: f32, paint: &Paint<'_>) {
        let Some(rect) = Rect::from_xywh(-rx, -ry, rx * 2.0, ry * 2.0) else {
            return;
        };
        let Some(path) = PathBuilder::from_oval(rect) else {
            return;
        };
        self.save();
        self.translate(x, y);
        self.rotate(rot);
        self.pixmap
            .fill_path(&path, paint, FillRule::Winding, self.ts, None);
        self.restore();
    }

    fn put(&mut self, x: f32, y: f32, angle: f32, scale: f32, draw: impl FnOnce(&mut Self)) {
        self.save();
        self.translate(x, y);
        self.rotate(angle);
        if scale != 1.0 {
            self.scale(scale);
        }
        draw(self);
        self.restore();
    }
}

fn radial(x0: f32, y0: f32, x1: f32, y1: f32, r: f32, stops: Vec<GradientStop>) -> Paint<'static> {
    let mut paint = Paint::default();
    paint.anti_alias = true;
    if let Some(shader) = RadialGradient::new(
        Point::from_xy(x0, y0),
        Point::from_xy(x1, y1),
        r,
        stops,
        SpreadMode::Pad,
        Transform::identity(),
    ) {
        paint.shader = shader;
    }
    paint
}

// ---------- creatures, drawn in local px facing +x ----------

fn turtle(g: &mut Painter<'_>, t: f32, ph: f32) {
    let f = (TAU * 14.0 * t / LOOP + ph).sin();
    let (flipper, flipper_light) = (solid(0x9c8a5c), solid(0xc2b183));
    for m in [-1.0f32, 1.0] {
        g.save();
        g.translate(62.0, 58.0 * m);
        g.rotate(m * (1.15 + 0.55 * f));
        g.ell(0.0, 78.0 * m, 26.0, 92.0, 0.0, &flipper);
        g.ell(0.0, 70.0 * m, 14.0, 70.0, 0.0, &flipper_light);
        g.restore();
        g.save();
        g.translate(-92.0, 40.0 * m);
        g.rotate(m * (2.2 - 0.3 * f));
        g.ell(0.0, 26.0 * m, 15.0, 34.0, 0.0, &flipper);
        g.restore();
    }
    g.ell(118.0, 0.0, 30.0, 24.0, 0.0, &solid(0xa39060));
    g.ell(150.0, 0.0, 34.0, 27.0, 0.0, &solid(0xb8a573));
    let eye = solid(0x4b3f22);
    g.ell(146.0, -10.0, 7.0, 5.0, 0.0, &eye);
    g.ell(146.0, 10.0, 7.0, 5.0, 0.0, &eye);
    g.ell(0.0, 0.0, 132.0, 100.0, 0.0, &solid(0xc9b067)); // marginal rim
    let shell = radial(
        -10.0,
        0.0,
        0.0,
        0.0,
        125.0,
        vec![
            GradientStop::new(0.0, color(0x7d6a2e, 1.0)),
            GradientStop::new(0.7, color(0x5e5022, 1.0)),
            GradientStop::new(1.0, color(0x3f3616, 1.0)),
        ],
    );
    g.ell(0.0, 0.0, 120.0, 90.0, 0.0, &shell);
    let scute = solid(0xb39a4a); // amber scutes
    for (x, y, r) in [
        (60.0, 0.0, 26.0),
        (12.0, 0.0, 30.0),
        (-38.0, 0.0, 28.0),
        (-80.0, 0.0, 20.0),
        (40.0, -50.0, 22.0),
        (-8.0, -56.0, 24.0),
        (-56.0, -46.0, 20.0),
        (40.0, 50.0, 22.0),
        (-8.0, 56.0, 24.0),
        (-56.0, 46.0, 20.0),
    ] {
        let mut pb = PathBuilder::new();
        for k in 0..6 {
            let a = k as f32 * TAU / 6.0;
            let (px, py) = (x + r * a.cos(), y + r * 0.8 * a.sin());
            if k == 0 {
                pb.move_to(px, py);
            } else {
                pb.line_to(px, py);
            }
        }
        pb.close();
        g.fill(pb, &scute);
    }
    let spot = solid(0xe0c56a);
    for (x, y) in [
        (60.0, 0.0),
        (12.0, 0.0),
        (-38.0, 0.0),
        (-8.0, -56.0),
        (-8.0, 56.0),
    ] {
        g.ell(x, y, 8.0, 8.0, 0.0, &spot);
    }
}

fn manta(g: &mut Painter<'_>, t: f32) {
    let f = (TAU * 10.0 * t / LOOP).sin();
    let (span, back) = (300.0 + 22.0 * f, -40.0 - 30.0 * f);
    let mut tail = PathBuilder::new();
    tail.move_to(-110.0, 0.0);
    tail.line_to(-330.0, 4.0 * f);
    if let Some(path) = tail.finish() {
        let stroke = Stroke {
            width: 7.0,
            ..Stroke::default()
        };
        g.pixmap
            .stroke_path(&path, &solid(0x1c2733), &stroke, g.ts, None);
    }
    let mut body = PathBuilder::new();
    body.move_to(96.0, -42.0);
    body.quad_to(40.0, -span * 0.75, back, -span);
    body.quad_to(-60.0, -110.0, -118.0, -26.0);
    body.line_to(-118.0, 26.0);
    body.quad_to(-60.0, 110.0, back, span);
    body.quad_to(40.0, span * 0.75, 96.0, 42.0);
    body.close();
    g.fill(body, &solid(0x1e2b3a));
    let (cephalic, shoulder, belly) = (solid(0x26364a), solid(0xe9eef0), solid(0x8fa3b0));
    for m in [-1.0f32, 1.0] {
        g.ell(120.0, 40.0 * m, 34.0, 12.0, 0.35 * m, &cephalic);
        g.ell(18.0, 82.0 * m, 70.0, 30.0, -0.5 * m, &shoulder);
        g.ell(-10.0, 150.0 * m, 40.0, 18.0, -0.6 * m, &belly);
    }
}

fn dolphin(g: &mut Painter<'_>, t: f32, ph: f32) {
    let b = 0.22 * (TAU * 60.0 * t / LOOP + ph).sin();
    g.save();
    g.translate(-30.0, 0.0);
    g.rotate(b);
    let mut peduncle = PathBuilder::new();
    peduncle.move_to(10.0, -44.0);
    peduncle.quad_to(-90.0, -24.0, -150.0, -9.0);
    peduncle.line_to(-150.0, 9.0);
    peduncle.quad_to(-90.0, 24.0, 10.0, 44.0);
    peduncle.close();
    g.fill(peduncle, &solid(0x5c6d7c));
    g.translate(-150.0, 0.0);
    g.rotate(b * 1.4);
    let mut flukes = PathBuilder::new();
    flukes.move_to(0.0, 0.0);
    flukes.quad_to(-20.0, -60.0, -52.0, -66.0);
    flukes.quad_to(-30.0, -20.0, -40.0, 0.0);
    flukes.quad_to(-30.0, 20.0, -52.0, 66.0);
    flukes.quad_to(-20.0, 60.0, 0.0, 0.0);
    flukes.close();
    g.fill(flukes, &solid(0x4b5a68));
    g.restore();
    let flipper = solid(0x6f8190);
    for m in [-1.0f32, 1.0] {
        g.ell(40.0, 48.0 * m, 44.0, 13.0, -0.75 * m, &flipper);
    }
    let mut body = PathBuilder::new();
    body.move_to(-40.0, -44.0);
    body.quad_to(40.0, -58.0, 150.0, -18.0);
    body.line_to(200.0, -4.0);
    body.line_to(200.0, 4.0);
    body.line_to(150.0, 18.0);
    body.quad_to(40.0, 58.0, -40.0, 44.0);
    body.close();
    g.fill(body, &solid(0x8a9cab));
    g.ell(20.0, 0.0, 120.0, 22.0, 0.0, &solid(0x43515e)); // dark cape along the back
}

fn tang(g: &mut Painter<'_>, t: f32, ph: f32) {
    let b = 0.35 * (TAU * 110.0 * t / LOOP + ph).sin();
    g.save();
    g.translate(-30.0, 0.0);
    g.rotate(b);
    let mut tail = PathBuilder::new();
    tail.move_to(0.0, 0.0);
    tail.line_to(-34.0, -20.0);
    tail.line_to(-28.0, 0.0);
    tail.line_to(-34.0, 20.0);
    tail.close();
    g.fill(tail, &solid(0xf2c200));
    g.restore();
    g.ell(8.0, 0.0, 46.0, 15.0, 0.0, &solid(0xffd61f));
    g.ell(40.0, 0.0, 12.0, 9.0, 0.0, &solid(0xffe46a));
}

fn whale(g: &mut Painter<'_>, t: f32) {
    let b = 0.16 * (TAU * 8.0 * t / LOOP).sin();
    g.save();
    g.translate(-260.0, 0.0);
    g.rotate(b);
    let mut peduncle = PathBuilder::new();
    peduncle.move_to(40.0, -70.0);
    peduncle.quad_to(-120.0, -30.0, -260.0, -14.0);
    peduncle.line_to(-260.0, 14.0);
    peduncle.quad_to(-120.0, 30.0, 40.0, 70.0);
    peduncle.close();
    g.fill(peduncle, &solid(0x2b3d52));
    g.translate(-260.0, 0.0);
    g.rotate(b * 1.5);
    let mut flukes = PathBuilder::new();
    flukes.move_to(0.0, 0.0);
    flukes.quad_to(-30.0, -110.0, -90.0, -130.0);
    flukes.quad_to(-60.0, -40.0, -70.0, 0.0);
    flukes.quad_to(-60.0, 40.0, -90.0, 130.0);
    flukes.quad_to(-30.0, 110.0, 0.0, 0.0);
    flukes.close();
    g.fill(flukes, &solid(0xdfe7ea));
    g.restore();
    let fl = 0.15 * (TAU * 8.0 * t / LOOP + 1.0).sin();
    let pectoral = solid(0xe6eef0); // the long white pectoral fins
    for m in [-1.0f32, 1.0] {
        g.save();
        g.translate(150.0, 95.0 * m);
        g.rotate(if m > 0.0 { 0.6 + fl } else { PI - 0.6 - fl });
        g.ell(0.0, 120.0, 30.0, 125.0, 0.0, &pectoral);
        g.restore();
    }
    let mut body = PathBuilder::new();
    body.move_to(330.0, 0.0);
    body.quad_to(300.0, -110.0, 100.0, -130.0);
    body.quad_to(-120.0, -110.0, -260.0, -70.0);
    body.line_to(-260.0, 70.0);
    body.quad_to(-120.0, 110.0, 100.0, 130.0);
    body.quad_to(300.0, 110.0, 330.0, 0.0);
    body.close();
    g.fill(body, &solid(0x33475e));
    let tubercle = solid(0x596f86);
    for k in 0..7 {
        g.ell(300.0 - k as f32 * 30.0, 0.0, 7.0, 7.0, 0.0, &tubercle);
    }
    let mut blowhole = PathBuilder::new();
    blowhole.move_to(-60.0, -10.0);
    blowhole.quad_to(-90.0, 0.0, -60.0, 10.0);
    blowhole.close();
    g.fill(blowhole, &solid(0x1e2d3e));
}

fn hibiscus(g: &mut Painter<'_>, s: f32) {
    let (petal, throat) = (solid(0xef3b5a), solid(0xd42448));
    for k in 0..5 {
        g.save();
        g.rotate(k as f32 * TAU / 5.0);
        g.ell(52.0 * s, 0.0, 52.0 * s, 40.0 * s, 0.0, &petal);
        g.ell(40.0 * s, 0.0, 30.0 * s, 22.0 * s, 0.0, &throat);
        g.restore();
    }
    g.ell(0.0, 0.0, 22.0 * s, 22.0 * s, 0.0, &solid(0x8a0f2e));
    g.save();
    g.rotate(0.6);
    g.ell(44.0 * s, 0.0, 40.0 * s, 5.0 * s, 0.0, &solid(0xffd84a));
    g.ell(84.0 * s, 0.0, 10.0 * s, 10.0 * s, 0.0, &solid(0xffe27a));
    g.restore();
}

fn plumeria(g: &mut Painter<'_>, s: f32) {
    let petal = solid(0xfffaf0);
    for k in 0..5 {
        g.save();
        g.rotate(k as f32 * TAU / 5.0);
        g.ell(36.0 * s, 12.0 * s, 40.0 * s, 24.0 * s, 0.35, &petal);
        g.restore();
    }
    let heart = radial(
        0.0,
        0.0,
        0.0,
        0.0,
        34.0 * s,
        vec![
            GradientStop::new(0.0, color(0xffb800, 1.0)),
            GradientStop::new(1.0, color(0xffd65a, 0.0)),
        ],
    );
    g.ell(0.0, 0.0, 34.0 * s, 34.0 * s, 0.0, &heart);
}

fn reef(g: &mut Painter<'_>) {
    fn blob(g: &mut Painter<'_>, x: f32, y: f32, r: f32, c1: u32, c2: u32, n: usize) {
        let (p1, p2) = (solid(c1), solid(c2));
        for k in 0..n {
            let kf = k as f32;
            let a = hash(x, y, kf) * TAU;
            let d = hash(y, x, kf) * r * 0.7;
            g.ell(
                x + a.cos() * d,
                y + a.sin() * d * 0.9,
                r * (0.35 + 0.3 * hash(kf, x, y)),
                r * (0.3 + 0.3 * hash(kf, y, x)),
                a,
                if k % 2 == 1 { &p1 } else { &p2 },
            );
        }
    }
    blob(g, 140.0, 1600.0, 110.0, 0xd98a6a, 0xc46a5a, 10);
    blob(g, 1800.0, 220.0, 100.0, 0xd8b86a, 0xc49c4c, 9);
    blob(g, 80.0, 380.0, 80.0, 0xc9a0d8, 0xe2a0b8, 7);
    blob(g, 1700.0, 1650.0, 110.0, 0xd6b870, 0xe8907a, 10);
    for (x, y, r, c) in [
        (300.0, 1460.0, 46.0, 0xff6a3d),
        (1520.0, 1560.0, 40.0, 0xff8a2a),
        (1900.0, 420.0, 36.0, 0xe8483c),
        (220.0, 300.0, 34.0, 0xff7a3a),
    ] {
        let arm = solid(c);
        g.save();
        g.translate(x, y);
        g.rotate(hash(x, y, 1.0) * TAU);
        for k in 0..5 {
            g.save();
            g.rotate(k as f32 * TAU / 5.0);
            g.ell(r * 0.6, 0.0, r * 0.65, r * 0.2, 0.0, &arm);
            g.restore();
        }
        g.ell(0.0, 0.0, r * 0.3, r * 0.3, 0.0, &arm);
        g.restore();
    }
    let (spine, core) = (solid(0x3a1f4a), solid(0x2a1438));
    for (x, y) in [
        (560.0, 1580.0),
        (1740.0, 1480.0),
        (1960.0, 980.0),
        (40.0, 900.0),
    ] {
        g.save();
        g.translate(x, y);
        for _ in 0..12 {
            g.rotate(TAU / 12.0);
            g.ell(22.0, 0.0, 22.0, 3.0, 0.0, &spine);
        }
        g.ell(0.0, 0.0, 14.0, 14.0, 0.0, &core);
        g.restore();
    }
}

// ---------- per-cell sampling ----------

/// Per cell: straight color and coverage.
type Layer = Vec<[f32; 4]>;

fn sample(pixmap: &mut Pixmap, draw: impl FnOnce(&mut Painter<'_>)) -> Layer {
    pixmap.fill(Color::TRANSPARENT);
    let base = Transform::from_scale(
        (COLS * SS) as f32 / (COLS as f32 * CW),
        (ROWS * SS) as f32 / (ROWS as f32 * CH),
    );
    draw(&mut Painter {
        pixmap: &mut *pixmap,
        ts: base,
        stack: Vec::new(),
    });
    let data = pixmap.data();
    let row_bytes = COLS * SS * 4;
    let mut out = vec![[0.0f32; 4]; COLS * ROWS];
    for j in 0..ROWS {
        for i in 0..COLS {
            // Premultiplied samples: Σ(premultiplied) / Σ(alpha) is the
            // alpha-weighted mean of the straight colors.
            let (mut r, mut g, mut b, mut a) = (0u32, 0u32, 0u32, 0u32);
            for v in 0..SS {
                let row = (j * SS + v) * row_bytes + i * SS * 4;
                for px in data[row..row + SS * 4].chunks_exact(4) {
                    r += px[0] as u32;
                    g += px[1] as u32;
                    b += px[2] as u32;
                    a += px[3] as u32;
                }
            }
            if a > 0 {
                let a_f = a as f32;
                out[j * COLS + i] = [
                    255.0 * r as f32 / a_f,
                    255.0 * g as f32 / a_f,
                    255.0 * b as f32 / a_f,
                    a_f / (255.0 * (SS * SS) as f32),
                ];
            }
        }
    }
    out
}

/// The lagoon, ready to simulate frames. Holds the static reef and a scratch
/// raster; [`Lagoon::frame`] is the only per-frame work.
pub struct Lagoon {
    stops: &'static [(f32, Rgb); 4],
    reef: Layer,
    pixmap: Pixmap,
}

impl Lagoon {
    pub fn new(palette: Palette) -> Self {
        let mut pixmap = Pixmap::new((COLS * SS) as u32, (ROWS * SS) as u32)
            .expect("the lagoon's sampling raster has a fixed nonzero size");
        let reef = sample(&mut pixmap, reef);
        Self {
            stops: match palette {
                Palette::Day => &DAY,
                Palette::Night => &NIGHT,
            },
            reef,
            pixmap,
        }
    }

    /// Water used to sink a layer into depth.
    fn water(&self, x: f32, y: f32) -> Rgb {
        ramp(self.stops, (x * 0.45 + y * 0.9) / (W * 0.45 + H * 0.9))
    }

    /// The frame at `t` seconds; any `t` maps into the loop.
    pub fn frame(&mut self, t: f32, glow: Option<Glow>) -> Frame {
        let mut frame = self.simulate(t);
        if let Some(glow) = glow {
            apply_glow(&mut frame, glow);
        }
        frame
    }

    fn simulate(&mut self, t: f32) -> Frame {
        let t = t.rem_euclid(LOOP);
        let mut ops = Vec::with_capacity(8192);

        let backdrop = self.backdrop(t);

        // caustic net + surface glints
        let w = W_LOOP;
        for j in 0..ROWS {
            for i in 0..COLS {
                let (x, y) = (i as f32 * CW, j as f32 * CH);
                let v = (x * 0.011
                    + y * 0.004
                    + w * 2.0 * t
                    + 1.6 * (y * 0.007 - w * 3.0 * t).sin())
                .sin()
                    + (-x * 0.006 + y * 0.012 - w * 3.0 * t
                        + 1.6 * (x * 0.008 + w * 2.0 * t).sin())
                    .sin()
                    + (x * 0.009 - y * 0.009 + w * 4.0 * t + 1.2 * ((x + y) * 0.005 + w * t).sin())
                        .sin();
                let (cx, cy) = (x + CW / 2.0, y + CH / 2.0);
                if v > 1.55 {
                    let k = ((v - 1.55) / 1.2).min(1.0);
                    let ch = if k > 0.6 {
                        '~'
                    } else if k > 0.3 {
                        '-'
                    } else {
                        '\u{b7}'
                    };
                    ops.push(Op::Glyph {
                        x: cx,
                        y: cy,
                        ch,
                        color: rgba([255.0; 3], 0.16 + 0.42 * k),
                    });
                }
                let glint = hash(i as f32, j as f32, ((t * 6.0).floor() % 147.0) as f32);
                if glint > 0.9988 {
                    let f = ((t * 6.0).fract() * PI).sin();
                    ops.push(Op::Glyph {
                        x: cx,
                        y: cy,
                        ch: if glint > 0.9995 { '*' } else { '+' },
                        color: rgba([255.0; 3], 0.95 * f),
                    });
                }
            }
        }

        let reef = std::mem::take(&mut self.reef);
        self.cells(&mut ops, &reef, 0.62, t);
        self.reef = reef;

        let deep = sample(&mut self.pixmap, |g| {
            let (x, y, a) = pose(whale_path, t);
            g.put(x, y, a, 1.0, |g| whale(g, t));
        });
        self.cells(&mut ops, &deep, 0.4, t);

        let main = sample(&mut self.pixmap, |g| {
            let (x, y, a) = pose(manta_path, t);
            g.put(x, y, a, 1.2, |g| manta(g, t));
            for (dx, ph) in [(0.0f32, 0.0f32), (1.0, 1.3)] {
                let (x, y, a) = pose(dolphin_path, t - dx * 0.18);
                g.put(
                    x + dx * 120.0 * a.sin(),
                    y - dx * 120.0 * a.cos(),
                    a,
                    1.25,
                    |g| dolphin(g, t, ph),
                );
            }
            for (path, scale, ph) in [
                (turtle_a as PathFn, 1.55, 0.0),
                (turtle_b, 1.3, 2.0),
                (turtle_c, 1.1, 4.0),
            ] {
                let (x, y, a) = pose(path, t);
                g.put(x, y, a, scale, |g| turtle(g, t, ph));
            }
            let (x, y, a) = pose(school_path, t);
            let (sa, ca) = a.sin_cos();
            for (k, (fx, fy)) in FISH.iter().enumerate() {
                let kf = k as f32;
                let wob = 14.0 * (w * 7.0 * t + kf).sin();
                g.put(
                    x + fx * ca - (fy + wob) * sa,
                    y + fx * sa + (fy + wob) * ca,
                    a + 0.15 * (w * 9.0 * t + kf).sin(),
                    1.35,
                    |g| tang(g, t, kf),
                );
            }
            for (kind, p0, y0, s, dir) in FLOWERS {
                let u = (p0 + t / LOOP) % 1.0;
                let fx = -220.0 + u * (W + 440.0);
                let fy = y0 + u * 420.0 + 30.0 * (w * 3.0 * t + p0 * 9.0).sin();
                g.put(fx, fy, dir * w * t + p0 * 6.0, 1.0, |g| match kind {
                    Flower::Hibiscus => hibiscus(g, s),
                    Flower::Plumeria => plumeria(g, s),
                });
            }
        });

        // shadows on the sand, offset down-right from the sun
        for j in 0..ROWS - 2 {
            for i in 0..COLS - 2 {
                if main[j * COLS + i][3] > 0.3 {
                    ops.push(Op::Tile {
                        col: (i + 2) as u16,
                        row: (j + 2) as u16,
                        inset: false,
                        color: rgba([4.0, 60.0, 84.0], 0.16),
                    });
                }
            }
        }

        // foam wakes behind the swimmers
        for (path, len) in [
            (turtle_a as PathFn, 1.5f32),
            (turtle_b, 1.3),
            (turtle_c, 1.1),
            (manta_path, 1.6),
            (dolphin_path, 1.4),
        ] {
            for k in 1..=16 {
                let kf = k as f32;
                let (x, y, a) = pose(path, t - kf * 0.09 - 0.35 * len);
                let side = (hash(kf, len, 3.0) - 0.5) * kf * 9.0;
                let (px, py) = (x + side * -a.sin(), y + side * a.cos());
                let ch = WAKE[((hash(kf, len, (t * 5.0).floor()) * 4.0) as usize).min(3)];
                ops.push(Op::Glyph {
                    x: (px / CW).floor() * CW + CW / 2.0,
                    y: (py / CH).floor() * CH + CH / 2.0,
                    ch,
                    color: rgba([255.0; 3], 0.55 * (1.0 - kf / 17.0)),
                });
            }
        }

        self.cells(&mut ops, &main, 0.0, t);

        Frame {
            backdrop,
            grid: [255, 255, 255, 18],
            ops,
        }
    }

    /// Water gradient with drifting sun bands, sampled at cell centers.
    fn backdrop(&self, t: f32) -> Vec<u8> {
        let (gx, gy) = (W * 0.45, H * 0.9);
        let norm = gx * gx + gy * gy;
        let (bx, by) = (260.0f32, 160.0f32);
        let band_norm = bx * bx + by * by;
        let offsets: [f32; 4] =
            std::array::from_fn(|k| ((t / LOOP + k as f32 / 4.0) % 1.0) * (W + H) * 1.2 - H * 0.6);
        let mut out = Vec::with_capacity(COLS * ROWS * 4);
        for j in 0..ROWS {
            for i in 0..COLS {
                let (x, y) = (i as f32 * CW + CW / 2.0, j as f32 * CH + CH / 2.0);
                let mut c = ramp(self.stops, (x * gx + y * gy) / norm);
                for off in offsets {
                    let u = ((x - off) * bx + y * by) / band_norm;
                    if (0.0..=1.0).contains(&u) {
                        // "screen" with a faint warm white
                        let a = 0.10 * (1.0 - (2.0 * u - 1.0).abs());
                        let light = [255.0, 255.0, 240.0];
                        for ch in 0..3 {
                            let dst = c[ch] / 255.0;
                            c[ch] = 255.0 * (dst + a * (light[ch] / 255.0) * (1.0 - dst));
                        }
                    }
                }
                let [r, g, b, _] = rgba(c, 1.0);
                out.extend_from_slice(&[b, g, r, 255]);
            }
        }
        out
    }

    /// Covered cells become tiles with a brightness glyph; edges become a
    /// faint punctuation mark. `depth` sinks a layer toward the water.
    fn cells(&self, ops: &mut Vec<Op>, layer: &Layer, depth: f32, t: f32) {
        let sunk = depth > 0.0;
        let flicker_step = (t * 7.0).floor();
        for j in 0..ROWS {
            for i in 0..COLS {
                let [r, g, b, a] = layer[j * COLS + i];
                if a < 0.12 {
                    continue;
                }
                let (x, y) = (i as f32 * CW, j as f32 * CH);
                let mut c = [r, g, b];
                if sunk {
                    c = mix(c, self.water(x, y), depth);
                }
                let flick = hash(i as f32, j as f32, flicker_step);
                let (gx, gy) = (x + CW / 2.0, y + CH / 2.0 + 1.0);
                if a > 0.5 {
                    ops.push(Op::Tile {
                        col: i as u16,
                        row: j as u16,
                        inset: true,
                        color: rgba(c, if sunk { 0.9 } else { 1.0 }),
                    });
                    let l = lum(c);
                    let index = (1.0 + l * 5.0 + flick * 4.0).floor().clamp(0.0, 9.0) as usize;
                    let ink = if flick < 0.04 {
                        rgba(SPRINKLES[((flick * 100.0) as usize).min(3)], 1.0)
                    } else if l < 0.42 {
                        rgba(mix(c, [255.0; 3], 0.62), if sunk { 0.6 } else { 1.0 })
                    } else {
                        rgba(mix(c, [0.0; 3], 0.58), if sunk { 0.6 } else { 1.0 })
                    };
                    ops.push(Op::Glyph {
                        x: gx,
                        y: gy,
                        ch: RAMP[index],
                        color: ink,
                    });
                } else {
                    let ch = EDGE[((flick * EDGE.len() as f32) as usize).min(EDGE.len() - 1)];
                    ops.push(Op::Glyph {
                        x: gx,
                        y: gy,
                        ch,
                        color: rgba(c, (a * 1.6).min(1.0) * if sunk { 0.6 } else { 1.0 }),
                    });
                }
            }
        }
    }
}

/// Glow strength at `(x, y)`: 0.62 at the center, 0.38 at 55 %, clear at
/// the rim.
fn glow_alpha(glow: Glow, x: f32, y: f32) -> f32 {
    let dx = (x - glow.x) / glow.radius_x.max(1.0);
    let dy = (y - glow.y) / glow.radius_y.max(1.0);
    let d = (dx * dx + dy * dy).sqrt();
    if d <= 0.55 {
        0.62 + (0.38 - 0.62) * d / 0.55
    } else if d < 1.0 {
        0.38 * (1.0 - (d - 0.55) / 0.45)
    } else {
        0.0
    }
}

/// Composite the glow over everything. Glow over (op over water) equals the
/// glow applied to the op and to the water separately, so it folds into the
/// colors here instead of costing a paint pass.
fn apply_glow(frame: &mut Frame, glow: Glow) {
    const LIGHT: Rgb = [234.0, 253.0, 251.0];
    let tint = |color: &mut Rgba, a: f32| {
        if a > 0.0 {
            for ch in 0..3 {
                color[ch] = (color[ch] as f32 * (1.0 - a) + LIGHT[ch] * a) as u8;
            }
        }
    };
    for j in 0..ROWS {
        for i in 0..COLS {
            let a = glow_alpha(glow, i as f32 * CW + CW / 2.0, j as f32 * CH + CH / 2.0);
            let px = (j * COLS + i) * 4;
            // Backdrop is BGRA; tint by swapping into RGBA and back.
            let mut rgba = [
                frame.backdrop[px + 2],
                frame.backdrop[px + 1],
                frame.backdrop[px],
                255,
            ];
            tint(&mut rgba, a);
            frame.backdrop[px] = rgba[2];
            frame.backdrop[px + 1] = rgba[1];
            frame.backdrop[px + 2] = rgba[0];
        }
    }
    for op in &mut frame.ops {
        match op {
            Op::Tile {
                col, row, color, ..
            } => {
                let (x, y) = (*col as f32 * CW + CW / 2.0, *row as f32 * CH + CH / 2.0);
                tint(color, glow_alpha(glow, x, y));
            }
            Op::Glyph { x, y, color, .. } => tint(color, glow_alpha(glow, *x, *y)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::GLYPHS;

    #[test]
    fn glow_brightens_only_inside_its_ellipse() {
        let mut lagoon = Lagoon::new(Palette::Night);
        let glow = Glow::under(336.0, 856.0, 1244.0, 176.0);
        let plain = lagoon.frame(2.0, None);
        let lit = lagoon.frame(2.0, Some(glow));
        let at = |frame: &Frame, x: f32, y: f32| {
            let px = ((y / CH) as usize * COLS + (x / CW) as usize) * 4;
            frame.backdrop[px + 1]
        };
        assert!(at(&lit, 958.0, 944.0) > at(&plain, 958.0, 944.0));
        assert_eq!(at(&lit, 40.0, 40.0), at(&plain, 40.0, 40.0));
    }

    #[test]
    fn the_loop_is_seamless() {
        let mut lagoon = Lagoon::new(Palette::Day);
        assert_eq!(lagoon.frame(0.25, None), lagoon.frame(0.25 + LOOP, None));
    }

    #[test]
    fn a_frame_shows_creatures_and_water() {
        let mut lagoon = Lagoon::new(Palette::Day);
        let frame = lagoon.frame(3.0, None);
        assert_eq!(frame.backdrop.len(), COLS * ROWS * 4);
        let tiles = frame
            .ops
            .iter()
            .filter(|op| matches!(op, Op::Tile { inset: true, .. }))
            .count();
        assert!(tiles > 500, "only {tiles} creature tiles");
    }

    #[test]
    fn every_emitted_glyph_is_declared() {
        let mut lagoon = Lagoon::new(Palette::Night);
        for step in 0..8 {
            for op in lagoon.frame(step as f32 * 3.1, None).ops {
                if let Op::Glyph { ch, .. } = op {
                    assert!(GLYPHS.contains(ch), "undeclared glyph {ch:?}");
                }
            }
        }
    }

    /// `cargo test -p zeron-scene --release -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn frame_cost() {
        let mut lagoon = Lagoon::new(Palette::Day);
        let glow = Some(Glow::under(336.0, 856.0, 1244.0, 176.0));
        let start = std::time::Instant::now();
        let mut ops = 0;
        for step in 0..120 {
            ops += lagoon.frame(step as f32 / 30.0, glow).ops.len();
        }
        let each = start.elapsed() / 120;
        println!("{each:?} per frame, {} ops on average", ops / 120);
    }

    #[test]
    fn night_water_is_darker_than_day() {
        let day = Lagoon::new(Palette::Day).frame(1.0, None).backdrop;
        let night = Lagoon::new(Palette::Night).frame(1.0, None).backdrop;
        let sum = |b: &[u8]| b.iter().map(|&v| v as u64).sum::<u64>();
        assert!(sum(&night) < sum(&day));
    }
}
