import { z } from 'zod';

export const SEGMENT_TYPE = {
  TEXT: 'text',
  JSON_RENDER: 'json-render',
  JSON_RENDER_ERROR: 'json-render-error',
  VISUALIZATION: 'visualization',
  /** An opened visualization tag whose closing tag has not arrived. */
  VISUALIZATION_PENDING: 'visualization-pending',
} as const;

export const JSON_RENDER_TAG_OPEN = '<json-render>';
export const JSON_RENDER_TAG_CLOSE = '</json-render>';

export const VISUALIZATION_TAG_OPEN = '<droid-visualization>';
export const VISUALIZATION_TAG_CLOSE = '</droid-visualization>';

/**
 * Bounds on a rich card any chat surface accepts. Surfaces with tighter
 * limits enforce their own on top.
 */
export const RICH_CARD_LIMITS = {
  maxElements: 100,
  maxDepth: 8,
  maxTextLength: 2000,
  /** List, timeline, and chart data entries. */
  maxItems: 100,
  maxTableRows: 200,
  maxTableColumns: 20,
} as const;

const textValue = z
  .union([z.string(), z.number(), z.boolean()])
  .transform(String)
  .pipe(z.string().max(RICH_CARD_LIMITS.maxTextLength));
const optionalText = textValue.nullish();
const items = <T extends z.ZodTypeAny>(item: T) =>
  z.array(item).max(RICH_CARD_LIMITS.maxItems);
const noProps = z.object({}).passthrough();

/**
 * The json-render components the chat renderers implement, with the props
 * each needs to render. Styling props pass through unchecked because chat
 * surfaces ignore them.
 */
export const richCardPropSchemas = {
  Box: noProps,
  Card: z.object({ title: optionalText }).passthrough(),
  Text: z
    .object({ text: textValue, bold: z.boolean().nullish() })
    .passthrough(),
  Heading: z
    .object({
      text: textValue,
      level: z.union([z.string(), z.number()]).nullish(),
    })
    .passthrough(),
  Divider: z.object({ title: optionalText }).passthrough(),
  Newline: noProps,
  Spacer: noProps,
  List: z
    .object({ items: items(textValue), ordered: z.boolean().nullish() })
    .passthrough(),
  ListItem: z
    .object({
      title: textValue,
      subtitle: optionalText,
      leading: optionalText,
      trailing: optionalText,
    })
    .passthrough(),
  Table: z
    .object({
      columns: z
        .array(z.object({ header: textValue, key: z.string() }).passthrough())
        .min(1)
        .max(RICH_CARD_LIMITS.maxTableColumns),
      rows: z.array(z.record(optionalText)).max(RICH_CARD_LIMITS.maxTableRows),
    })
    .passthrough(),
  KeyValue: z
    .object({
      label: textValue,
      value: z.union([textValue, items(textValue)]).nullish(),
    })
    .passthrough(),
  StatusLine: z.object({ text: textValue, status: optionalText }).passthrough(),
  Badge: z.object({ label: textValue, variant: optionalText }).passthrough(),
  ProgressBar: z
    .object({ progress: z.number(), label: optionalText })
    .passthrough(),
  Metric: z
    .object({
      label: textValue,
      value: textValue,
      trend: optionalText,
      detail: optionalText,
    })
    .passthrough(),
  Callout: z
    .object({ type: optionalText, title: optionalText, content: textValue })
    .passthrough(),
  Timeline: z
    .object({
      items: items(
        z
          .object({
            title: textValue,
            description: optionalText,
            date: optionalText,
            status: optionalText,
          })
          .passthrough()
      ),
    })
    .passthrough(),
  BarChart: z
    .object({
      data: items(
        z.object({ label: textValue, value: z.number() }).passthrough()
      ),
    })
    .passthrough(),
  Sparkline: z
    .object({ data: items(z.number()), label: optionalText })
    .passthrough(),
  Link: z.object({ url: z.string(), label: optionalText }).passthrough(),
  Markdown: z.object({ text: textValue }).passthrough(),
  Spinner: z.object({ label: optionalText }).passthrough(),
} as const;
