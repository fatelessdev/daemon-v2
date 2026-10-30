export const SEGMENT_TYPE = {
  TEXT: 'text',
  JSON_RENDER: 'json-render',
  JSON_RENDER_ERROR: 'json-render-error',
  VISUALIZATION: 'visualization',
  /** An opened visualization tag whose closing tag has not arrived. */
  VISUALIZATION_PENDING: 'visualization-pending',
} as const;

export const VISUALIZATION_TAG_OPEN = '<droid-visualization>';
export const VISUALIZATION_TAG_CLOSE = '</droid-visualization>';
