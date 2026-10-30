import { getPermissionToolInputForDisplay as getPermissionToolInputForDisplayImpl } from '@factory/daemon-sdk';

interface PermissionToolInputSource {
  confirmationType: string;
  details?: Record<string, unknown>;
  toolInput: Record<string, unknown>;
}

export function getPermissionToolInputForDisplay(
  tool: PermissionToolInputSource
): Record<string, unknown> {
  return getPermissionToolInputForDisplayImpl(tool);
}
