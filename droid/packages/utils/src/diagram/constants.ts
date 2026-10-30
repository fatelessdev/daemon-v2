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
const INK = `color-mix(in srgb,var(--pele-fg) ${INK_SHARE * 100}%,var(--pele-bg))`;

// Rules restyle only Pele's default presentation attributes; inline
// diagram-authored `style`/`classDef` colors still win. Subgraphs are the
// exception: they are structural containers, and generated sources often
// hardcode light fills that break dark mode, so the palette always wins.
// Text weight and size stay untouched because Pele sized every box for them,
// and glyphs scale geometrically so labels still fit their boxes when a
// lightbox shrinks the diagram (hinted text grows wider at small scales).
export const DIAGRAM_STYLESHEET = [
  `.pele{display:block;margin:0 auto;background:var(--pele-bg);text-rendering:geometricPrecision;--pele-radius:6px;--pele-title-weight:600;--pele-heading-weight:600;--diagram-annotation-bg:color-mix(in srgb,var(--pele-accent) 9%,var(--pele-bg));--diagram-annotation-border:color-mix(in srgb,var(--pele-accent) 35%,var(--pele-bg))}`,
  `.pele-edge>path:not(.pele-marker){stroke-width:1.25px}`,
  // Edge labels read as tinted chips instead of floating text.
  `.pele-edge-label>rect{fill:${ANNOTATION_BG};rx:9px}`,
  // Decisions are where a flow branches, so they carry the accent.
  `.pele-shape-diam>polygon{fill:${ANNOTATION_BG};stroke:var(--pele-accent)}`,
  // Terminals and sequence participants are inverted ink pills that anchor
  // the eye at the start and end of a flow.
  `.pele-shape-stadium>rect,.pele-actor-participant>rect{fill:${INK};stroke:${INK}}`,
  `.pele-shape-stadium>.pele-label,.pele-actor-participant>.pele-label{fill:var(--pele-bg)}`,
  `.pele-lifeline{stroke-dasharray:2 4}`,
  `.pele-message>path:not(.pele-marker){stroke:var(--pele-accent)}`,
  `.pele-message>.pele-marker{fill:var(--pele-accent)}`,
  `.pele-note>rect,.pele-note>path{fill:${ANNOTATION_BG};stroke:${ANNOTATION_BORDER}}`,
  `.pele-note>.pele-label{fill:var(--pele-fg)}`,
  `.pele-note-edge path{stroke:${ANNOTATION_BORDER}}`,
  `.pele-cluster>rect{fill:var(--pele-surface-alt)!important;fill-opacity:1!important;stroke:var(--pele-border)!important;stroke-dasharray:4 3}`,
  `.pele-cluster-label{fill:var(--pele-muted)!important}`,
  `.pele-section-0{fill:var(--pele-surface-alt)}`,
].join('');
