import { RiskLevel } from '@factory/droid-sdk-core/protocol/tools';
import { logError } from '@factory/logging';

import type { Base64ImageSource } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * Normalize a provider/user-supplied image mime type to the set the
 * ImageBlock schema (`Base64ImageSourceSchema`) accepts. Returns undefined
 * for unsupported types so callers can choose to skip or fall back.
 */
export function normalizeImageMediaType(
  mimeType: string | undefined
): Base64ImageSource['mediaType'] | undefined {
  const [mediaType = ''] = (mimeType ?? '').toLowerCase().split(';');
  switch (mediaType.trim()) {
    case 'image/jpeg':
    case 'image/jpg':
      return 'image/jpeg';
    case 'image/png':
      return 'image/png';
    case 'image/gif':
      return 'image/gif';
    case 'image/webp':
      return 'image/webp';
    default:
      return undefined;
  }
}

export function riskLevelToNumber(
  riskLevel: RiskLevel | null | undefined
): number {
  switch (riskLevel) {
    case undefined:
    case null:
      return 0;
    case RiskLevel.LOW:
      return 1;
    case RiskLevel.MEDIUM:
      return 2;
    case RiskLevel.HIGH:
      return 3;
    default: {
      logError(
        'Unhandled risk level. Please check the risk level value. Failing to default',
        { riskLevel }
      );
      return 3;
    }
  }
}
