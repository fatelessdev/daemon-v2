/**
 * Mermaid diagram type detection.
 *
 * Used by the markdown renderer to decide whether `beautiful-mermaid` can
 * render a diagram in the terminal (ASCII) or whether we must route to the
 * external/self-hosted mermaid viewer.
 *
 * `beautiful-mermaid` v1.1.3 supports: flowchart, state diagrams, sequence,
 * class, ER, and xychart-beta. Everything else (gantt, pie, gitGraph,
 * mindmap, timeline, journey, etc.) is unsupported and must fall back.
 */

import { DetectedMermaidType } from '@/utils/mermaid/enums';

const TERMINAL_SUPPORTED: ReadonlySet<DetectedMermaidType> = new Set([
  DetectedMermaidType.Flowchart,
  DetectedMermaidType.StateDiagram,
  DetectedMermaidType.SequenceDiagram,
  DetectedMermaidType.ClassDiagram,
  DetectedMermaidType.ErDiagram,
  DetectedMermaidType.XyChart,
]);

// Checked in order; the first matching prefix wins.
const DIAGRAM_TYPE_PREFIXES: ReadonlyArray<
  readonly [DetectedMermaidType, readonly string[]]
> = [
  [DetectedMermaidType.Flowchart, ['flowchart', 'graph']],
  [DetectedMermaidType.StateDiagram, ['statediagram']],
  [DetectedMermaidType.SequenceDiagram, ['sequencediagram']],
  [DetectedMermaidType.ClassDiagram, ['classdiagram']],
  [DetectedMermaidType.ErDiagram, ['erdiagram']],
  [DetectedMermaidType.XyChart, ['xychart']],
  [DetectedMermaidType.Gantt, ['gantt']],
  [DetectedMermaidType.Pie, ['pie']],
  [DetectedMermaidType.GitGraph, ['gitgraph']],
  [DetectedMermaidType.Mindmap, ['mindmap']],
  [DetectedMermaidType.Timeline, ['timeline']],
  [DetectedMermaidType.Journey, ['journey']],
  [DetectedMermaidType.RequirementDiagram, ['requirementdiagram']],
  [DetectedMermaidType.C4, ['c4context', 'c4container']],
  [DetectedMermaidType.QuadrantChart, ['quadrantchart']],
  [DetectedMermaidType.Sankey, ['sankey']],
  [DetectedMermaidType.Block, ['block-beta', 'block']],
];

const YAML_FRONTMATTER_REGEX = /^---\s*\n([\s\S]*?)\n---\s*\n?/;

/**
 * Returns the first non-empty, non-YAML-frontmatter, non-directive line of
 * the mermaid source, trimmed.
 */
function firstMeaningfulLine(source: string): string {
  let code = source;
  const yamlMatch = code.match(YAML_FRONTMATTER_REGEX);
  if (yamlMatch) {
    code = code.slice(yamlMatch[0].length);
  }
  const lines = code.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    // Skip mermaid directives like `%%{init: ...}%%`
    if (line.startsWith('%%')) continue;
    return line;
  }
  return '';
}

/**
 * Detect the mermaid diagram type from its source code.
 * Returns `DetectedMermaidType.Unknown` when nothing matches.
 */
export function detectMermaidDiagramType(source: string): DetectedMermaidType {
  const line = firstMeaningfulLine(source);
  if (!line) return DetectedMermaidType.Unknown;

  const head = line.toLowerCase();
  const match = DIAGRAM_TYPE_PREFIXES.find(([, prefixes]) =>
    prefixes.some((prefix) => head.startsWith(prefix))
  );
  return match?.[0] ?? DetectedMermaidType.Unknown;
}

/**
 * Does `beautiful-mermaid` (our in-terminal ASCII renderer) support the
 * given diagram type?
 */
export function isTerminalSupportedMermaidType(
  type: DetectedMermaidType
): boolean {
  return TERMINAL_SUPPORTED.has(type);
}
