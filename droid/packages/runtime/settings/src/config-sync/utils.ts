import { createHash } from 'node:crypto';
import { join } from 'node:path';

import {
  ConfigFilePathSchema,
  ConfigItemIdSchema,
  ConfigReadResponseSchema,
  ConfigRevisionManifestSchema,
  ConfigRevisionSchema,
  ConfigSnapshotSchema,
} from '@factory/common/api/config-sync';
import { DaemonConfigSyncFailureReason as ConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { FetchError } from '@factory/logging/errors';
import { isTimeoutError, isTransientFetchError } from '@factory/utils/function';
import { canonicalJsonStringify } from '@factory/utils/json';

import {
  ConfigSyncApiError,
  ConfigSyncError,
  ConfigSyncValidationError,
} from './errors';

import type {
  ConfigIdentityLocation,
  ConfigItemState,
  ConfigMergeBase,
  ConfigSyncInput,
  ConfigSyncFailure,
} from './types';
import type {
  ConfigPayloadFile,
  ConfigReadResponse,
  ConfigSnapshot,
} from '@factory/common/api/config-sync';

/** Directory items use the directory itself; loose items use their relative identity binding. */
export function configLocationPath(location: ConfigIdentityLocation): string {
  return join(location.directory, location.bindingPath ?? '');
}

/** Keep discovery and portable plugin references on the same opaque identity binding. */
export function configPluginBindingPath(pluginId: string): string {
  return `plugins/${createHash('sha256').update(pluginId).digest('hex')}`;
}

/** Classify trusted errors for local recovery; logs use reason/status, never the display message. */
export function getConfigSyncFailure(error: unknown): ConfigSyncFailure {
  let reason = ConfigSyncFailureReason.OperationFailed;
  let statusCode: number | undefined;
  if (error instanceof ConfigSyncError) {
    reason = error.reason;
  } else if (
    error instanceof ConfigSyncApiError ||
    error instanceof FetchError
  ) {
    statusCode =
      error instanceof ConfigSyncApiError
        ? error.status
        : error.response.status;
    switch (statusCode) {
      case 401:
        reason = ConfigSyncFailureReason.AuthenticationRequired;
        break;
      case 403:
        reason = ConfigSyncFailureReason.PolicyDenied;
        break;
      case 404:
      case 410:
        reason = ConfigSyncFailureReason.RemoteUnavailable;
        break;
      case 409:
        reason = ConfigSyncFailureReason.RemoteChanged;
        break;
      default:
        reason = ConfigSyncFailureReason.RequestFailed;
    }
  } else if (isTimeoutError(error) || isTransientFetchError(error)) {
    reason = ConfigSyncFailureReason.RequestFailed;
  }
  const messages: Record<ConfigSyncFailureReason, string> = {
    [ConfigSyncFailureReason.InvalidInput]:
      'The configuration selection is invalid. Refresh and select it again.',
    [ConfigSyncFailureReason.InvalidPayload]:
      'Configuration contents are invalid. Check the files and resolve conflict markers before retrying.',
    [ConfigSyncFailureReason.UnsafePath]:
      'The configuration contains an unsafe file path. Check for links or unsupported files.',
    [ConfigSyncFailureReason.LocalChanged]:
      'Local configuration changed. Refresh the preview before continuing.',
    [ConfigSyncFailureReason.InvalidRecord]:
      'Saved configuration state is invalid. Check the local files before retrying.',
    [ConfigSyncFailureReason.UpgradeRequired]:
      'This configuration sync state requires a newer Droid version. Update Droid before syncing this item; its saved checkpoint was not overwritten.',
    [ConfigSyncFailureReason.ServerUpgradeRequired]:
      'Configuration batches are unavailable on this server. Ask your administrator to check that configuration sync is enabled and Prem is up to date, then refresh and review again.',
    [ConfigSyncFailureReason.StorageUnavailable]:
      'Local configuration storage is unavailable. Check file permissions and free space.',
    [ConfigSyncFailureReason.PolicyDenied]:
      'Configuration access is restricted. Check organization policy and network access.',
    [ConfigSyncFailureReason.SettingsUnavailable]:
      'Policy settings are unavailable. Wait for settings to load, then retry.',
    [ConfigSyncFailureReason.SettingsChanged]:
      'Settings changed during configuration Pull. Retry with current settings and permissions.',
    [ConfigSyncFailureReason.PluginUnavailable]:
      'The pinned plugin could not be prepared. Check plugin policy and installation, then Pull again.',
    [ConfigSyncFailureReason.Disabled]:
      'Configuration sync is unavailable on this connection.',
    [ConfigSyncFailureReason.ConsentRequired]:
      'Enable configuration Pull on this device before applying cloud changes.',
    [ConfigSyncFailureReason.AuthenticationRequired]:
      'Sign in to the intended organization and reconnect before retrying.',
    [ConfigSyncFailureReason.ScopeChanged]:
      'The active account or configuration scope changed. Reconnect and review again.',
    [ConfigSyncFailureReason.Expired]:
      'The configuration operation expired or was canceled. Refresh before retrying.',
    [ConfigSyncFailureReason.RemoteChanged]:
      'The cloud revision changed. Refresh and review the new revision.',
    [ConfigSyncFailureReason.RemoteUnavailable]:
      'The selected cloud revision is unavailable. Refresh history and select a retained revision.',
    [ConfigSyncFailureReason.RequestFailed]:
      'The cloud request failed. Check your connection, then refresh before retrying.',
    [ConfigSyncFailureReason.OperationFailed]:
      'The configuration operation failed. Refresh and try again.',
  };
  const filePath =
    error instanceof ConfigSyncValidationError
      ? ConfigFilePathSchema.safeParse(error.filePath)
      : undefined;
  return {
    reason,
    message: filePath?.success
      ? `Configuration file ${JSON.stringify(filePath.data)} is invalid. Check its contents and unresolved conflict markers.`
      : messages[reason],
    ...(statusCode ? { statusCode } : {}),
  };
}

/** Validate untrusted snapshots without retaining parser diagnostics or content in errors. */
export function parseConfigSnapshot(input: unknown): ConfigSnapshot {
  const result = ConfigSnapshotSchema.safeParse(input);
  if (!result.success) {
    throw new ConfigSyncError(
      'Invalid configuration snapshot',
      ConfigSyncFailureReason.InvalidPayload
    );
  }
  for (const file of result.data.files) {
    const bytes = Buffer.from(file.contentBase64, 'base64');
    if (
      bytes.byteLength !== file.byteLength ||
      bytes.toString('base64') !== file.contentBase64 ||
      createHash('sha256').update(bytes).digest('hex') !== file.contentHash
    ) {
      throw new ConfigSyncError(
        'Configuration payload integrity check failed',
        ConfigSyncFailureReason.InvalidPayload
      );
    }
  }
  return { ...result.data, metadata: structuredClone(result.data.metadata) };
}

/** Clone a complete state, validating live payloads without retaining parser diagnostics. */
export function copyConfigState(state: ConfigItemState): ConfigItemState {
  return state.isDeleted
    ? { isDeleted: true }
    : { isDeleted: false, snapshot: parseConfigSnapshot(state.snapshot) };
}

/** Preserve caller inputs across asynchronous reads and stale-head recomputations. */
export function copyConfigSyncInput(input: ConfigSyncInput): ConfigSyncInput {
  const itemId = ConfigItemIdSchema.safeParse(input.itemId);
  if (
    !itemId.success ||
    (input.base && !ConfigRevisionSchema.safeParse(input.base.revision).success)
  ) {
    throw new ConfigSyncError(
      'Invalid configuration sync identity or base',
      ConfigSyncFailureReason.InvalidInput
    );
  }
  return {
    itemId: itemId.data,
    category: input.category,
    local: copyConfigState(input.local),
    ...(input.base
      ? {
          base: {
            revision: input.base.revision,
            state: copyConfigState(input.base.state),
          },
        }
      : {}),
  };
}

/** Check response identity, revision, and payload integrity before reconciliation. */
export function readConfigRevision(
  response: ConfigReadResponse,
  input: Pick<ConfigSyncInput, 'itemId' | 'category'>,
  revision?: string
): ConfigMergeBase {
  const parsed = ConfigReadResponseSchema.safeParse(response);
  if (
    !parsed.success ||
    parsed.data.item.itemId !== input.itemId ||
    parsed.data.item.category !== input.category ||
    parsed.data.snapshot.revision !== (revision ?? parsed.data.item.revision) ||
    (revision === undefined &&
      parsed.data.item.isDeleted !== parsed.data.snapshot.isDeleted)
  ) {
    throw new ConfigSyncApiError(502);
  }
  const { item, snapshot } = parsed.data;
  const manifest = new Map(snapshot.manifest.map((file) => [file.path, file]));
  if (
    !ConfigRevisionSchema.safeParse(item.revision).success ||
    !ConfigRevisionSchema.safeParse(snapshot.revision).success ||
    !ConfigRevisionManifestSchema.safeParse(snapshot.manifest).success ||
    BigInt(snapshot.revision) > BigInt(item.revision) ||
    snapshot.files.length !== manifest.size ||
    (snapshot.isDeleted && snapshot.files.length > 0) ||
    snapshot.files.some((file) => {
      const entry = manifest.get(file.path);
      return (
        !entry ||
        entry.contentHash !== file.contentHash ||
        entry.byteLength !== file.byteLength ||
        entry.isExecutable !== file.isExecutable
      );
    })
  )
    throw new ConfigSyncApiError(502);
  return {
    revision: snapshot.revision,
    state: snapshot.isDeleted
      ? { isDeleted: true }
      : {
          isDeleted: false,
          snapshot: parseConfigSnapshot({
            metadata: snapshot.metadata,
            files: snapshot.files,
          }),
        },
  };
}

/** Hash exact bytes; callers must not normalize newlines or decode binary payloads. */
export function configPayload(
  path: string,
  bytes: Uint8Array,
  isExecutable = false
): ConfigPayloadFile {
  return {
    path,
    contentHash: createHash('sha256').update(bytes).digest('hex'),
    byteLength: bytes.byteLength,
    isExecutable,
    contentBase64: Buffer.from(bytes).toString('base64'),
  };
}

/** A deterministic whole-item hash for convergence and merge provenance. */
export function hashConfigState(state: ConfigItemState): string {
  const value = state.isDeleted
    ? { isDeleted: true }
    : {
        isDeleted: false,
        metadata: state.snapshot.metadata,
        files: state.snapshot.files
          .map(({ contentBase64: _bytes, ...file }) => file)
          .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      };
  return createHash('sha256')
    .update(canonicalJsonStringify(value))
    .digest('hex');
}

export function equalConfigStates(
  left: ConfigItemState,
  right: ConfigItemState
): boolean {
  return hashConfigState(left) === hashConfigState(right);
}

export function equalConfigFiles(
  left: ConfigPayloadFile | undefined,
  right: ConfigPayloadFile | undefined
): boolean {
  if (!left || !right) return left === right;
  return (
    left.contentHash === right.contentHash &&
    left.byteLength === right.byteLength &&
    left.isExecutable === right.isExecutable
  );
}

/** Invalid UTF-8 and NUL-containing data remain binary, even with a text extension. */
export function configFileText(file: ConfigPayloadFile): string | undefined {
  const bytes = Buffer.from(file.contentBase64, 'base64');
  const text = bytes.toString('utf8');
  return text.includes('\0') || !Buffer.from(text, 'utf8').equals(bytes)
    ? undefined
    : text;
}
