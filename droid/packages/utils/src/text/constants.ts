/**
 * Containers one line may open. Nested lists need at least two leading
 * columns per level, so capping list-marker indentation at four columns per
 * level bounds cross-line nesting too. Together they bound how many
 * containers micromark keeps open per line (its per-line cost) and how deep
 * the tree gets, which every consumer walks recursively.
 */
export const MAX_MARKDOWN_NESTING = 16;

/**
 * Emphasis, strikethrough, and bracket delimiter runs one inline run (a
 * paragraph, heading, or table cell) may hold outside code. micromark pairs
 * these runs after tokenizing the run, and nested pairings cost quadratic
 * time in the run count (a 2000-deep emphasis chain takes seconds; 10000
 * never finishes). Two thousand runs keep the worst paragraph under half a
 * second while leaving room for far more emphasis than any prose paragraph
 * carries.
 */
export const MAX_MARKDOWN_DELIMITER_RUNS = 2000;

/**
 * Deepest parsed tree a renderer will walk. The pre-parse budgets bound the
 * parser's work, not the tree's shape, so this caps the tree itself after
 * parsing; it leaves room for the container limit above plus lists, tables,
 * and inline structure while staying far from any recursion limit.
 */
export const MAX_MARKDOWN_DEPTH = 128;

export const MATH_FENCE_LANGUAGES: readonly string[] = ['latex', 'math', 'tex'];

/** KaTeX settings every renderer must keep for untrusted formulas. */
export const KATEX_SAFETY_OPTIONS = {
  maxExpand: 1000,
  maxSize: 20,
  strict: 'ignore',
  trust: false,
} as const;

/**
 * Prefixes a local shared folder file's path before it is hashed into its
 * comment document id. Changing it moves every local thread off its doc.
 */
export const LOCAL_DOC_COMMENT_DOCUMENT_ID_NAMESPACE =
  'factory:doc-comments:local-folder:v1:';
