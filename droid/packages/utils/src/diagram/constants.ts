/**
 * Model-written diagram source is untrusted, so diagrams never navigate or
 * load remote resources. Diagram-authored config still overrides the
 * spacing.
 */
export const DIAGRAM_RENDER_OPTIONS = {
  links: false,
  images: false,
  config: { sequence: { actorMargin: 120, messageMargin: 56 } },
} as const;

const ANNOTATION_BG = 'var(--diagram-annotation-bg)';
const ANNOTATION_BORDER = 'var(--diagram-annotation-border)';
/**
 * Share of ink in the pill behind terminals and participants, mixed with the
 * paper in sRGB; pure ink glares as a filled block on dark paper.
 */
export const INK_SHARE = 0.86;
const INK = 'var(--diagram-ink)';

/** Corner radius of the tinted chips behind edge labels. */
export const EDGE_LABEL_RADIUS = 9;

// Rules restyle only Pele's default presentation attributes; inline
// diagram-authored `style`/`classDef` colors still win. Subgraphs are the
// exception: they are structural containers, and generated sources often
// hardcode light fills that break dark mode, so the palette always wins
// (the theme strips their authored paints).
// Text weight and size stay untouched because Pele sized every box for them,
// and glyphs scale geometrically so labels still fit their boxes when a
// lightbox shrinks the diagram (hinted text grows wider at small scales).
// The themed SVG must draw the same in resvg, which has no `:not()` and no
// `!important`, and reads no CSS geometry or background: the theme resolves
// the variables and paints the background and chip radius as markup. The
// rules only read variables; the theme declares them all.
export const DIAGRAM_STYLESHEET = [
  `.pele{display:block;margin:0 auto;text-rendering:geometricPrecision}`,
  // Markers keep the width and stroke they inherit: Pele gives a marker no
  // stroke-width of its own, and no stroke but `none`.
  `.pele-edge>path{stroke-width:1.25px}`,
  `.pele-edge>path.pele-marker{stroke-width:inherit}`,
  // Edge labels read as tinted chips instead of floating text.
  `.pele-edge-label>rect{fill:${ANNOTATION_BG}}`,
  // Decisions are where a flow branches, so they carry the accent.
  `.pele-shape-diam>polygon{fill:${ANNOTATION_BG};stroke:var(--pele-accent)}`,
  // Terminals and sequence participants are inverted ink pills that anchor
  // the eye at the start and end of a flow.
  `.pele-shape-stadium>rect,.pele-actor-participant>rect{fill:${INK};stroke:${INK}}`,
  `.pele-shape-stadium>.pele-label,.pele-actor-participant>.pele-label{fill:var(--pele-bg)}`,
  `.pele-lifeline{stroke-dasharray:2 4}`,
  `.pele-message>path{stroke:var(--pele-accent)}`,
  `.pele-message>path.pele-marker{stroke:inherit}`,
  `.pele-message>path.pele-marker[stroke=none]{stroke:none}`,
  `.pele-message>.pele-marker{fill:var(--pele-accent)}`,
  `.pele-note>rect,.pele-note>path{fill:${ANNOTATION_BG};stroke:${ANNOTATION_BORDER}}`,
  `.pele-note>.pele-label{fill:var(--pele-fg)}`,
  `.pele-note-edge path{stroke:${ANNOTATION_BORDER}}`,
  `.pele-cluster>rect{fill:var(--pele-surface-alt);fill-opacity:1;stroke:var(--pele-border);stroke-dasharray:4 3}`,
  `.pele-cluster-label{fill:var(--pele-muted)}`,
  // Mindmap branches carry section classes too; only Gantt's bands repaint.
  `rect.pele-section-0{fill:var(--pele-surface-alt)}`,
].join('');
