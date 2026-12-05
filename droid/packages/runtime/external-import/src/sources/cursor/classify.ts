import {
  ExternalImportSessionClass,
  ExternalImportSource,
} from '@factory/droid-sdk-core/protocol/daemon';

import { SessionLinkRelation } from '../../enums';
import { sessionKeyOf } from '../../ids';
import {
  CURSOR_NO_FOLDER_PROJECT_NAMES,
  CURSOR_TASK_STEM_PREFIX,
} from './constants';
import {
  CursorFileKind,
  CursorGroupRole,
  CursorSubagentEvidence,
} from './enums';
import { metaFor } from './scan';

import type { LedgerView, SessionKey } from '../../types';
import type {
  CursorClassification,
  CursorFileDigest,
  CursorGroupDecision,
  CursorListedFile,
  CursorPrefixOf,
  CursorScan,
} from './types';

const KIND_RANK: Partial<Record<CursorFileKind, number>> = {
  [CursorFileKind.Nested]: 0,
  [CursorFileKind.Flat]: 1,
  [CursorFileKind.Subagent]: 2,
};

function bytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function cursorKey(sourceSessionId: string): SessionKey {
  return sessionKeyOf(ExternalImportSource.Cursor, sourceSessionId);
}

function rootRank(scan: CursorScan, file: CursorListedFile): number {
  return scan.rootOrder.get(file.root.realPath) ?? Number.MAX_SAFE_INTEGER;
}

function lineCount(scan: CursorScan, file: CursorListedFile): number {
  return scan.entries.get(file.path)?.digest.messageLineCount ?? 0;
}

/** The primary order of a stem group: not `empty-window`, longer, folder name, then root and layout. */
function primaryOrder(scan: CursorScan) {
  return (a: CursorListedFile, b: CursorListedFile): number => {
    const emptyA = CURSOR_NO_FOLDER_PROJECT_NAMES.has(a.projectFolder) ? 1 : 0;
    const emptyB = CURSOR_NO_FOLDER_PROJECT_NAMES.has(b.projectFolder) ? 1 : 0;
    return (
      emptyA - emptyB ||
      lineCount(scan, b) - lineCount(scan, a) ||
      bytes(a.projectFolder, b.projectFolder) ||
      rootRank(scan, a) - rootRank(scan, b) ||
      (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9) ||
      bytes(a.path, b.path)
    );
  };
}

/** Within one folder name: the data folder in use first, then the current layout. */
function collisionOrder(scan: CursorScan) {
  return (a: CursorListedFile, b: CursorListedFile): number =>
    rootRank(scan, a) - rootRank(scan, b) ||
    (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9) ||
    bytes(a.path, b.path);
}

function isPrefixOf(short: CursorFileDigest, long: CursorFileDigest): boolean {
  const a = short.lineSha256s;
  const b = long.lineSha256s;
  if (!a || !b) return short.linesSha256 === long.linesSha256;
  return a.length <= b.length && a.every((line, index) => line === b[index]);
}

/**
 * Splits one stem group into sessions. Files whose message lines equal or
 * begin another's are one session, read from the longest; files that
 * diverge are sessions of their own, the primary keeping `<id>` and the
 * others `<id>@<project folder name>`. A session already imported under
 * its `@` id keeps it, so deleting the primary does not rename it.
 */
export async function decideGroup(
  stem: string,
  scan: CursorScan,
  ledger: LedgerView,
  prefixOf: CursorPrefixOf
): Promise<Map<string, CursorGroupDecision>> {
  const decisions = new Map<string, CursorGroupDecision>();
  const files = (scan.groups.get(stem) ?? []).filter(
    (file) => scan.entries.get(file.path)?.digest.skip === undefined
  );
  // Longest first, so each file meets the longest file it begins before
  // it can become a head of its own.
  const order = primaryOrder(scan);
  const sorted = [...files].sort(
    (a, b) => lineCount(scan, b) - lineCount(scan, a) || order(a, b)
  );
  const heads: { head: CursorListedFile; members: CursorListedFile[] }[] = [];
  for (const file of sorted) {
    const digest = scan.entries.get(file.path)?.digest;
    const cluster =
      digest &&
      heads.find(({ head }) => {
        const headDigest = scan.entries.get(head.path)?.digest;
        return headDigest !== undefined && isPrefixOf(digest, headDigest);
      });
    if (cluster) cluster.members.push(file);
    else heads.push({ head: file, members: [file] });
  }

  // Two diverging files with one folder name would get one source id.
  const byFolder = new Map<string, typeof heads>();
  for (const cluster of heads) {
    const list = byFolder.get(cluster.head.projectFolder) ?? [];
    list.push(cluster);
    byFolder.set(cluster.head.projectFolder, list);
  }
  const kept: typeof heads = [];
  for (const list of byFolder.values()) {
    list.sort((a, b) => collisionOrder(scan)(a.head, b.head));
    const [winner, ...losers] = list;
    if (winner) kept.push(winner);
    for (const loser of losers) {
      for (const member of loser.members) {
        decisions.set(member.path, {
          role: CursorGroupRole.Conflict,
          sourceSessionId: stem,
          readFile: loser.head,
        });
      }
    }
  }
  kept.sort((a, b) => primaryOrder(scan)(a.head, b.head));
  const copyId = (cluster: (typeof heads)[number]) =>
    `${stem}@${cluster.head.projectFolder}`;
  const unpinned = kept.filter(
    (cluster) => ledger.get(cursorKey(copyId(cluster))) === undefined
  );

  const recorded = ledger.get(cursorKey(stem));
  let primary = recorded?.readPath
    ? unpinned.find(({ members }) =>
        members.some((file) => file.path === recorded.readPath)
      )
    : undefined;
  const fingerprint = recorded?.sourceFingerprint;
  if (!primary && unpinned.length > 1 && recorded?.readPath && fingerprint) {
    // The imported file is gone: follow the file that continues it.
    for (const cluster of unpinned) {
      if (
        (await prefixOf(cluster.head, fingerprint.messageCount)) ===
        fingerprint.value
      ) {
        primary = cluster;
        break;
      }
    }
  }
  primary ??= unpinned[0];
  for (const cluster of kept) {
    const isPrimary = cluster === primary;
    const sourceSessionId = isPrimary ? stem : copyId(cluster);
    const headRole = isPrimary
      ? CursorGroupRole.Primary
      : CursorGroupRole.SecondCopy;
    for (const member of cluster.members) {
      decisions.set(member.path, {
        role: member === cluster.head ? headRole : CursorGroupRole.Merged,
        sourceSessionId,
        readFile: cluster.head,
        ...(isPrimary ? {} : { primaryKey: cursorKey(stem) }),
      });
    }
  }
  return decisions;
}

function isPlainSubagent(scan: CursorScan, file: CursorListedFile): boolean {
  return (
    file.kind === CursorFileKind.Subagent ||
    file.stem.startsWith(CURSOR_TASK_STEM_PREFIX) ||
    metaFor(scan.chats, file)?.isSubagent === true
  );
}

/** The first candidate in the same project folder, else in any folder of the same root. */
function pickParent(
  file: CursorListedFile,
  candidates: readonly CursorListedFile[] | undefined
): CursorListedFile | undefined {
  const others = (candidates ?? []).filter(
    (other) =>
      other.stem !== file.stem && other.root.realPath === file.root.realPath
  );
  return (
    others.find((other) => other.projectFolder === file.projectFolder) ??
    others[0]
  );
}

/**
 * The side-chat test first, because current builds write side chats into
 * `subagents/` too; then the five subagent tests. Only a match by a
 * delegated prompt (test d) stays selectable: it is strong evidence, not proof.
 */
export async function classifyTranscript(
  file: CursorListedFile,
  digest: CursorFileDigest,
  scan: CursorScan,
  prefixOf: CursorPrefixOf
): Promise<CursorClassification> {
  const subagentOf = (parent: string): CursorClassification['links'] => [
    { relation: SessionLinkRelation.SubagentOf, key: cursorKey(parent) },
  ];
  const { sideChat } = digest;
  if (sideChat) {
    let parent =
      file.kind === CursorFileKind.Subagent ? file.parentId : undefined;
    const inheritedFirst = sideChat.inheritedFirstUserMessageSha256;
    if (parent === undefined && inheritedFirst !== undefined) {
      const owners = (scan.firstMessageOwners.get(inheritedFirst) ?? []).filter(
        (other) =>
          other.stem !== file.stem &&
          other.root.realPath === file.root.realPath &&
          lineCount(scan, other) >= sideChat.inheritedLines
      );
      owners.sort(
        (a, b) =>
          Number(b.projectFolder === file.projectFolder) -
          Number(a.projectFolder === file.projectFolder)
      );
      for (const owner of owners) {
        if (
          (await prefixOf(owner, sideChat.inheritedLines)) ===
          sideChat.inheritedSha256
        ) {
          parent = owner.stem;
          break;
        }
      }
    }
    return {
      class: ExternalImportSessionClass.User,
      links:
        parent === undefined
          ? []
          : [
              {
                relation: SessionLinkRelation.ForkedFrom,
                key: cursorKey(parent),
              },
            ],
      sideChat: true,
      notSelectable: false,
    };
  }

  const named = pickParent(
    file,
    scan.namedBy
      .get(file.stem)
      ?.filter((other) => !isPlainSubagent(scan, other))
  );
  const delegated =
    digest.firstUserComparable && digest.firstUserMessageSha256 !== undefined
      ? pickParent(file, scan.promptOwners.get(digest.firstUserMessageSha256))
      : undefined;
  const plain = (
    evidence: CursorSubagentEvidence,
    parent: string | undefined
  ): CursorClassification => ({
    class: ExternalImportSessionClass.Subagent,
    evidence,
    links: parent === undefined ? [] : subagentOf(parent),
    sideChat: false,
    notSelectable: true,
  });
  const linked = (named ?? delegated)?.stem;
  if (file.kind === CursorFileKind.Subagent) {
    return plain(CursorSubagentEvidence.Path, file.parentId);
  }
  if (file.stem.startsWith(CURSOR_TASK_STEM_PREFIX)) {
    return plain(CursorSubagentEvidence.IdPrefix, linked);
  }
  if (metaFor(scan.chats, file)?.isSubagent === true) {
    return plain(CursorSubagentEvidence.CliMetadata, linked);
  }
  if (named) return plain(CursorSubagentEvidence.NamedByParent, named.stem);
  if (delegated) {
    return {
      class: ExternalImportSessionClass.Subagent,
      evidence: CursorSubagentEvidence.DelegatedPrompt,
      links: subagentOf(delegated.stem),
      sideChat: false,
      notSelectable: false,
    };
  }
  return {
    class: ExternalImportSessionClass.User,
    links: [],
    sideChat: false,
    notSelectable: false,
  };
}

/** Subagent transcripts of one parent, for its ledger entry. */
export function childrenOf(
  parent: CursorListedFile,
  delegationPromptSha256s: readonly string[],
  namedIds: readonly string[],
  scan: CursorScan
): { path: string; agentId: string }[] {
  const children = new Map<string, string>();
  const sameRoot = (file: CursorListedFile) =>
    file.root.realPath === parent.root.realPath && file.stem !== parent.stem;
  for (const files of scan.groups.values()) {
    for (const file of files) {
      if (
        sameRoot(file) &&
        file.kind === CursorFileKind.Subagent &&
        file.parentId === parent.stem &&
        file.projectFolder === parent.projectFolder
      ) {
        children.set(file.path, file.stem);
      }
    }
  }
  for (const sha of delegationPromptSha256s) {
    for (const file of scan.firstMessageOwners.get(sha) ?? []) {
      if (sameRoot(file) && !scan.entries.get(file.path)?.digest.sideChat) {
        children.set(file.path, file.stem);
      }
    }
  }
  for (const id of namedIds) {
    for (const file of scan.groups.get(id) ?? []) {
      if (sameRoot(file)) children.set(file.path, file.stem);
    }
  }
  return [...children].map(([path, agentId]) => ({ path, agentId }));
}
