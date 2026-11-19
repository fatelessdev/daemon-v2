//! A listener's data-flow diagram in the Automations tab, painted from
//! [`crate::harness::listener_flow`] in Zeron's colours (`Occ`, `wcc`,
//! R:565264). Each stage keeps Factory's tooltip and opens what it opens.
//! Factory's pan, zoom and entrance motion aren't here (deviation 85).
use gpui::{
    AnyElement, Hsla, InteractiveElement, IntoElement, ParentElement, PathBuilder, SharedString,
    StatefulInteractiveElement, Styled, canvas, div, point, prelude::FluentBuilder, px,
};

use crate::harness::listener_flow::{self as flow, Bounds, Node, Point, Shape};
use crate::harness::listener_mark::source_glyph;
use crate::harness::listeners::Stage;
use crate::settings::widgets;
use crate::theme::Theme;

#[derive(Clone, Copy)]
struct Colors {
    top: Hsla,
    left: Hsla,
    right: Hsla,
    outline: Hsla,
    slot: Hsla,
    wall: Hsla,
    connector: Hsla,
    grid: Hsla,
}

/// `--flow-node-*`, `--flow-connector` and the grid's in Zeron's surfaces.
fn colors(theme: &Theme) -> Colors {
    Colors {
        top: theme.surface_raised,
        left: theme.surface_card,
        right: theme.surface,
        outline: theme.border,
        slot: theme.border,
        wall: theme.surface,
        connector: theme.text_muted.opacity(0.72),
        grid: theme.border.opacity(0.14),
    }
}

/// One stage's hit area: its tooltip and, if it opens something, its click.
pub(super) struct StageHit {
    pub tooltip: String,
    pub on_click: Option<Box<dyn Fn(&mut gpui::Window, &mut gpui::App) + 'static>>,
}

fn screen(origin: gpui::Point<gpui::Pixels>, p: Point) -> gpui::Point<gpui::Pixels> {
    point(origin.x + px(p.x), origin.y + px(p.y))
}

fn fill(window: &mut gpui::Window, origin: gpui::Point<gpui::Pixels>, points: &[Point], color: Hsla) {
    let mut path = PathBuilder::fill();
    for (ix, p) in points.iter().enumerate() {
        if ix == 0 {
            path.move_to(screen(origin, *p));
        } else {
            path.line_to(screen(origin, *p));
        }
    }
    path.close();
    if let Ok(path) = path.build() {
        window.paint_path(path, color);
    }
}

fn stroke(window: &mut gpui::Window, origin: gpui::Point<gpui::Pixels>, points: &[Point], width: f32, color: Hsla) {
    let mut path = PathBuilder::stroke(px(width));
    for (ix, p) in points.iter().enumerate() {
        if ix == 0 {
            path.move_to(screen(origin, *p));
        } else {
            path.line_to(screen(origin, *p));
        }
    }
    if let Ok(path) = path.build() {
        window.paint_path(path, color);
    }
}

fn paint_node(window: &mut gpui::Window, origin: gpui::Point<gpui::Pixels>, node: &Node, area: Bounds, scale: f32, c: Colors) {
    let at = |points: Vec<Point>| -> Vec<Point> { points.into_iter().map(|p| flow::place(p, area, scale)).collect() };
    match node.shape {
        Shape::Source | Shape::Tower => {
            fill(window, origin, &at(node.top()), c.top);
            fill(window, origin, &at(node.left()), c.left);
            fill(window, origin, &at(node.right()), c.right);
            for edge in node.edges() {
                stroke(window, origin, &at(edge), 1.0, c.outline);
            }
            for level in node.levels() {
                stroke(window, origin, &at(level), 1.0, c.outline);
            }
        }
        Shape::Cabinet => {
            for rim in node.rim() {
                stroke(window, origin, &at(rim), 1.0, c.outline);
            }
            fill(window, origin, &at(node.top()), c.top);
            for (from, to) in node.slots() {
                stroke(window, origin, &at(vec![from, to]), 1.0, c.slot);
            }
            for wall in node.walls() {
                let wall = at(wall);
                fill(window, origin, &wall, c.wall);
                let mut outline = wall.clone();
                outline.push(wall[0]);
                stroke(window, origin, &outline, 1.0, c.slot);
            }
        }
    }
}

/// The diagram: `sources` are the marks' keys, and `hit` says what each stage
/// does.
pub(super) fn diagram(
    id: impl Into<SharedString>,
    sources: Vec<String>,
    hit: impl Fn(Stage) -> StageHit,
    theme: &Theme,
) -> AnyElement {
    let nodes = flow::layout(sources.len());
    let area = flow::bounds(&nodes);
    let scale = flow::fit_scale(area);
    let width = flow::fitted_width(area, scale);
    let palette = colors(theme);
    let painted = nodes.clone();
    let art = canvas(
        |_, _, _| (),
        move |bounds, _, window, _| {
            let origin = bounds.origin;
            // The floor (`data-grid-line`): one family of lines each way.
            let spread = flow::DIAGRAM_HEIGHT + width * flow::GRID_SLOPE;
            let step = flow::GRID_HEIGHT * scale;
            let mut offset = -spread;
            while offset < spread {
                let rise = width * flow::GRID_SLOPE;
                stroke(window, origin, &[Point { x: 0.0, y: offset }, Point { x: width, y: offset + rise }], 0.75, palette.grid);
                stroke(window, origin, &[Point { x: 0.0, y: offset + rise }, Point { x: width, y: offset }], 0.75, palette.grid);
                offset += step;
            }
            for (from, to) in flow::connectors(&painted) {
                let from = flow::place(from, area, scale);
                let to = flow::place(to, area, scale);
                for (a, b) in flow::dashes(from, to) {
                    stroke(window, origin, &[a, b], 1.5, palette.connector);
                }
            }
            for node in &painted {
                paint_node(window, origin, node, area, scale, palette);
            }
        },
    )
    .absolute()
    .size_full();

    let mut stage = div().relative().flex_none().w(px(width)).h(px(flow::DIAGRAM_HEIGHT)).overflow_hidden().child(art);
    // The marks on the source's slab (`data-source-mark`).
    if let Some(source) = nodes.iter().find(|n| n.shape == Shape::Source) {
        let middle = flow::place(source.top_center(), area, scale);
        let size = flow::SOURCE_MARK_SIZE * scale * 0.72;
        let keys: Vec<String> = if sources.is_empty() { vec![String::new()] } else { sources };
        for (key, offset) in keys.iter().zip(flow::source_marks(keys.len())) {
            stage = stage.child(
                div()
                    .absolute()
                    .left(px(middle.x + offset.x * scale - size / 2.0))
                    .top(px(middle.y + offset.y * scale - size / 2.0))
                    .child(source_glyph(key).size(px(size)).text_color(theme.text_muted)),
            );
        }
    }
    for node in &nodes {
        let action = hit(node.stage);
        let tooltip = action.tooltip;
        let on_click = action.on_click;
        let opens = on_click.is_some();
        let top_left = flow::place(Point { x: node.x, y: node.y }, area, scale);
        let footprint = div()
            .id(SharedString::from(format!("data-flow-{}", node.stage.label())))
            .absolute()
            .left(px(top_left.x))
            .top(px(top_left.y))
            .w(px(node.width * scale))
            .h(px((node.depth + node.extrusion) * scale))
            .tooltip(widgets::text_tooltip(tooltip.clone()))
            .when_some(on_click, |el, on_click| {
                el.cursor_pointer().on_click(move |_, window, cx| on_click(window, cx))
            });
        stage = stage.child(footprint);
        if let Some(label) = node.label_center() {
            let middle = flow::place(label, area, scale);
            let label_width = node.label_width * scale;
            let height = flow::LABEL_BOX_HEIGHT * scale;
            let left = (middle.x - label_width / 2.0).max(0.0);
            stage = stage.child(
                div()
                    .id(SharedString::from(format!("data-flow-label-{}", node.stage.label())))
                    .absolute()
                    .left(px(left))
                    .top(px(middle.y - height / 2.0))
                    .w(px(label_width))
                    .h(px(height))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(2.0))
                    .border_1()
                    .border_color(theme.border)
                    .bg(theme.surface_raised)
                    .text_size(crate::typography::ui_rems(10.0))
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .text_color(if opens { theme.text } else { theme.text_muted })
                    .tooltip(widgets::text_tooltip(tooltip))
                    .when(opens, |el| el.hover(|style| style.bg(theme.glass_hover())))
                    .child(SharedString::from(node.stage.label().to_uppercase())),
            );
        }
    }
    div()
        .id(id.into())
        .flex()
        .justify_center()
        .overflow_x_scroll()
        .child(stage)
        .into_any_element()
}
