import z from 'zod';

import { ToolConfirmationOutcome } from '../enums';

/**
 * Schema for a selectable list item in CLI UI
 *
 * Used for tool confirmation prompts to provide structured options
 * that can be rendered with visual feedback (colors, prefixes, etc.)
 */
export const ToolConfirmationListItemSchema = z.object({
  label: z.string(),
  value: z.nativeEnum(ToolConfirmationOutcome),
});

/**
 * Whether `selectedOption` is one of the answers a permission prompt offered.
 * The daemon does not check this, so every surface that answers on someone
 * else's behalf (SDK handlers, the Sessions API) must.
 */
export function isOfferedPermissionOutcome(
  options: ReadonlyArray<{ value: ToolConfirmationOutcome }>,
  selectedOption: ToolConfirmationOutcome
): boolean {
  return options.some((option) => option.value === selectedOption);
}
