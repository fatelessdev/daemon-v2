import { ConfigSnapshotSchema } from '@factory/common/api/config-sync';
import { canonicalJsonStringify } from '@factory/utils/json';
import { mergeText } from '@factory/utils/text';

import {
  CONFIG_SYNC_MAX_MERGE_LINE_PAIRS,
  CONFIG_SYNC_MAX_MERGE_LINES,
} from './constants';
import { ConfigConflictReason } from './enums';
import {
  configFileText,
  configPayload,
  copyConfigState,
  equalConfigFiles,
  equalConfigStates,
} from './utils';
import { validateConfigItem } from './validation';

import type {
  ConfigFileMergeInputs,
  ConfigItemState,
  ConfigMergeConflict,
  ConfigMergeInputs,
  ConfigMergeResult,
} from './types';
import type {
  ConfigPayloadFile,
  ConfigSnapshot,
} from '@factory/common/api/config-sync';

type FileMerge =
  | { kind: 'clean'; file: ConfigPayloadFile | undefined; work: number }
  | { kind: 'conflict'; reason: ConfigMergeConflict['reason']; work: number };

function mergeFile(
  inputs: ConfigFileMergeInputs,
  remainingWork: number
): FileMerge {
  const { base, local, remote } = inputs;
  const keepLocal =
    equalConfigFiles(local, remote) || equalConfigFiles(remote, base);
  if (keepLocal || equalConfigFiles(local, base)) {
    return { kind: 'clean', file: keepLocal ? local : remote, work: 0 };
  }
  if (!local || !remote)
    return {
      kind: 'conflict',
      reason: ConfigConflictReason.DeleteEdit,
      work: 0,
    };
  if (!base)
    return { kind: 'conflict', reason: ConfigConflictReason.AddAdd, work: 0 };

  const isExecutable =
    local.isExecutable === base.isExecutable
      ? remote.isExecutable
      : local.isExecutable;
  const keepLocalContent =
    local.contentHash === remote.contentHash ||
    remote.contentHash === base.contentHash;
  if (keepLocalContent || local.contentHash === base.contentHash) {
    return {
      kind: 'clean',
      file: { ...(keepLocalContent ? local : remote), isExecutable },
      work: 0,
    };
  }
  const baseText = configFileText(base);
  const localText = configFileText(local);
  const remoteText = configFileText(remote);
  if (
    baseText === undefined ||
    localText === undefined ||
    remoteText === undefined
  ) {
    return { kind: 'conflict', reason: ConfigConflictReason.Binary, work: 0 };
  }
  const result = mergeText({
    base: baseText,
    local: localText,
    remote: remoteText,
    maxLines: CONFIG_SYNC_MAX_MERGE_LINES,
    maxLinePairs: remainingWork,
  });
  switch (result.kind) {
    case 'conflict':
      return {
        kind: 'conflict',
        reason: ConfigConflictReason.Text,
        work: result.work,
      };
    case 'limit':
      return {
        kind: 'conflict',
        reason: ConfigConflictReason.MergeLimit,
        work: result.work,
      };
    case 'clean':
      return {
        kind: 'clean',
        file: configPayload(
          local.path,
          Buffer.from(result.text, 'utf8'),
          isExecutable
        ),
        work: result.work,
      };
    // no default
  }
}

function hasUntrackedRename(
  base: ConfigSnapshot,
  side: ConfigSnapshot
): boolean {
  const basePaths = new Set(base.files.map((file) => file.path));
  const sidePaths = new Set(side.files.map((file) => file.path));
  return (
    base.files.some((file) => !sidePaths.has(file.path)) &&
    side.files.some((file) => !basePaths.has(file.path))
  );
}

/** Merge complete items; never insert conflict markers or return a partial candidate. */
export function mergeConfigItem(input: ConfigMergeInputs): ConfigMergeResult {
  const inputs = {
    category: input.category,
    base: copyConfigState(input.base),
    local: copyConfigState(input.local),
    remote: copyConfigState(input.remote),
  };
  const { category, base, local, remote } = inputs;
  const conflict = (conflicts: ConfigMergeConflict[]): ConfigMergeResult => ({
    kind: 'conflict',
    conflicts,
    inputs,
  });
  const complete = (state: ConfigItemState): ConfigMergeResult => {
    const issues = state.isDeleted
      ? []
      : validateConfigItem(category, state.snapshot);
    return issues.length ? conflict(issues) : { kind: 'clean', state };
  };
  if (equalConfigStates(local, remote) || equalConfigStates(remote, base)) {
    return complete(local);
  }
  if (equalConfigStates(local, base)) return complete(remote);
  if (base.isDeleted || local.isDeleted || remote.isDeleted) {
    return conflict([{ reason: ConfigConflictReason.DeleteEdit }]);
  }
  // Without explicit file-rename provenance, delete+add can also mean a copy
  // or a renamed-and-edited file. Do not guess in a concurrently edited item.
  if (
    hasUntrackedRename(base.snapshot, local.snapshot) ||
    hasUntrackedRename(base.snapshot, remote.snapshot)
  ) {
    return conflict([{ reason: ConfigConflictReason.Rename }]);
  }
  const baseMetadata = canonicalJsonStringify(base.snapshot.metadata);
  const localMetadata = canonicalJsonStringify(local.snapshot.metadata);
  const remoteMetadata = canonicalJsonStringify(remote.snapshot.metadata);
  if (
    localMetadata !== remoteMetadata &&
    localMetadata !== baseMetadata &&
    remoteMetadata !== baseMetadata
  ) {
    return conflict([{ reason: ConfigConflictReason.Metadata }]);
  }
  const metadata =
    localMetadata === baseMetadata
      ? remote.snapshot.metadata
      : local.snapshot.metadata;
  const baseFiles = new Map(
    base.snapshot.files.map((file) => [file.path, file])
  );
  const localFiles = new Map(
    local.snapshot.files.map((file) => [file.path, file])
  );
  const remoteFiles = new Map(
    remote.snapshot.files.map((file) => [file.path, file])
  );
  const paths = new Set([
    ...baseFiles.keys(),
    ...localFiles.keys(),
    ...remoteFiles.keys(),
  ]);
  const files: ConfigPayloadFile[] = [];
  const conflicts: ConfigMergeConflict[] = [];
  let remainingWork = CONFIG_SYNC_MAX_MERGE_LINE_PAIRS;
  for (const path of [...paths].sort()) {
    const result = mergeFile(
      {
        base: baseFiles.get(path),
        local: localFiles.get(path),
        remote: remoteFiles.get(path),
      },
      remainingWork
    );
    remainingWork -= result.work;
    if (result.kind === 'conflict') {
      conflicts.push({ reason: result.reason, path });
    } else if (result.file) {
      files.push(result.file);
    }
  }
  if (conflicts.length > 0) return conflict(conflicts);
  const snapshot = ConfigSnapshotSchema.safeParse({ metadata, files });
  if (!snapshot.success)
    return conflict([{ reason: ConfigConflictReason.InvalidItem }]);
  return complete({ isDeleted: false, snapshot: snapshot.data });
}
