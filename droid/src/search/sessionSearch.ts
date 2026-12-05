/**
 * Session search - CLI-specific formatting utilities.
 * Both engines, the session index and the legacy `runDroidSearch`, answer in
 * the daemon's `SEARCH_SESSIONS` result shape.
 */
import chalk from 'chalk';

import {
  SessionSearchDocKind,
  type DaemonSearchSessionsResult,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  sessionSearchSnippetSegments,
  sessionSearchSnippetText,
  type FederatedSessionSearchResult,
} from '@factory/utils/session-search';

import { COLORS } from '@/components/chat/themedColors';
import { getI18n } from '@/i18n';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

/**
 * Format search results for human-readable CLI output.
 */
function formatLegacyDroidSearchResultsHuman(
  results: DaemonSearchSessionsResult
): string {
  const lines: string[] = [];

  const mica4 = chalk.hex(COLORS.primary);

  const renderMarked = (snippet: string) =>
    snippet.replaceAll(/<mark>([\s\S]*?)<\/mark>/g, (_, inner: string) =>
      chalk.bgHex(COLORS.primary).white(inner)
    );

  const t = getI18n().t;

  // The session index reports the matches it shows, not their total.
  if (results.sessions.every((s) => s.totals)) {
    const totalMatches = results.sessions.reduce(
      (acc, s) =>
        acc + Object.values(s.totals?.byKind ?? {}).reduce((a, v) => a + v, 0),
      0
    );
    lines.push(
      chalk.bold(
        t('common:sessionSearch.totalDocumentMatches', { count: totalMatches })
      )
    );
  }
  lines.push(
    chalk.bold(
      t('common:sessionSearch.sessionMatches', {
        count: results.sessions.length,
      })
    )
  );
  lines.push('');

  const kindOrder: SessionSearchDocKind[] = [
    SessionSearchDocKind.MessageText,
    SessionSearchDocKind.Document,
    SessionSearchDocKind.ToolUse,
    SessionSearchDocKind.ToolResult,
  ];

  const kindHeading = (kind: SessionSearchDocKind) => {
    if (kind === SessionSearchDocKind.ToolUse)
      return `[${t('common:sessionSearch.toolCall')}]`;
    if (kind === SessionSearchDocKind.ToolResult)
      return `[${t('common:sessionSearch.toolResult')}]`;
    return `[${t('common:sessionSearch.document')}]`;
  };

  const writeSnippetNumbered = (idx: number, snippet: string) => {
    lines.push(`  ${idx + 1}.`);
    lines.push(renderMarked(snippet));
  };

  for (let i = 0; i < results.sessions.length; i++) {
    const session = results.sessions[i];
    const title = session.title ? `: ${session.title}` : '';
    lines.push(chalk.cyan(`${i + 1}. Session ${session.sessionId}${title}`));
    lines.push('');

    const hitsByKind = new Map<SessionSearchDocKind, string[]>();
    const messageSnippetsByRole = new Map<'user' | 'assistant', string[]>();
    const toolHitsByKind = new Map<
      SessionSearchDocKind,
      Map<string, string[]>
    >();
    for (const hit of session.hits) {
      if (hit.kind === SessionSearchDocKind.MessageText && hit.messageRole) {
        const arr = messageSnippetsByRole.get(hit.messageRole) ?? [];
        arr.push(...hit.snippets);
        messageSnippetsByRole.set(hit.messageRole, arr);
        continue;
      }
      if (
        hit.kind === SessionSearchDocKind.ToolUse ||
        hit.kind === SessionSearchDocKind.ToolResult
      ) {
        const toolName = hit.toolName || 'unknown';
        const byName =
          toolHitsByKind.get(hit.kind) ?? new Map<string, string[]>();
        const arr = byName.get(toolName) ?? [];
        arr.push(...hit.snippets);
        byName.set(toolName, arr);
        toolHitsByKind.set(hit.kind, byName);
      } else {
        // Message text nobody is credited with, a harness notice (marked in
        // the transcript), shows as a document, as in the compact output.
        const kind =
          hit.kind === SessionSearchDocKind.MessageText
            ? SessionSearchDocKind.Document
            : hit.kind;
        const arr = hitsByKind.get(kind) ?? [];
        arr.push(...hit.snippets);
        hitsByKind.set(kind, arr);
      }
    }

    for (const kind of kindOrder) {
      if (kind === SessionSearchDocKind.MessageText) {
        const userSnips = messageSnippetsByRole.get('user') ?? [];
        const assistantSnips = messageSnippetsByRole.get('assistant') ?? [];

        const writeRoleSection = (sectionTitle: string, snips: string[]) => {
          if (snips.length === 0) return;
          lines.push(`${mica4(sectionTitle)} (${snips.length} matches)`);
          for (let sIdx = 0; sIdx < snips.length; sIdx++) {
            writeSnippetNumbered(sIdx, snips[sIdx]);
          }
          lines.push('');
        };

        writeRoleSection(t('common:sessionSearch.userQuery'), userSnips);
        writeRoleSection(
          t('common:sessionSearch.droidResponse'),
          assistantSnips
        );
        continue;
      }

      if (
        kind === SessionSearchDocKind.ToolUse ||
        kind === SessionSearchDocKind.ToolResult
      ) {
        const byName = toolHitsByKind.get(kind);
        if (!byName || byName.size === 0) continue;

        const prefix =
          kind === SessionSearchDocKind.ToolUse ? 'tool_call' : 'tool_result';
        for (const [toolName, snippets] of byName.entries()) {
          const totals =
            kind === SessionSearchDocKind.ToolUse
              ? session.totals?.toolUse?.[toolName]
              : session.totals?.toolResult?.[toolName];

          const total = totals ?? snippets.length;
          const showing = snippets.length;
          const shouldShowShowing = showing === 3 && total > showing;
          const suffix = shouldShowShowing
            ? t('common:sessionSearch.showingMatches', { showing, total })
            : t('common:sessionSearch.matchCount', { count: total });

          const heading = `[${prefix}: ${toolName}]`;
          lines.push(`${mica4(heading)} ${suffix}`);
          for (let sIdx = 0; sIdx < snippets.length; sIdx++) {
            writeSnippetNumbered(sIdx, snippets[sIdx]);
          }
          lines.push('');
        }
        continue;
      }

      const snippets = hitsByKind.get(kind) ?? [];
      if (snippets.length === 0) continue;

      const heading = kindHeading(kind);
      lines.push(`${mica4(heading)} (${snippets.length} matches)`);
      for (let sIdx = 0; sIdx < snippets.length; sIdx++) {
        writeSnippetNumbered(sIdx, snippets[sIdx]);
      }
      lines.push('');
    }

    if (i < results.sessions.length - 1) {
      lines.push('----------------------------------------');
    }
  }

  if (results.sessions.length === 0)
    lines.push(chalk.gray(t('common:sessionSearch.noMatches')));
  if (results.complete === false)
    lines.push(chalk.yellow(t('common:sessionSearch.incomplete')));

  return lines.join('\n');
}

type CompactSession = FederatedSessionSearchResult['sessions'][number];
type CompactHit = CompactSession['hits'][number];

const oneLine = (text: string) =>
  sanitizeTerminalDisplayText(text, { stripSgr: true })
    .replace(/\s+/g, ' ')
    .trim();

function compactSessionHeader(
  session: CompactSession,
  modelOutput: boolean
): string {
  const title = oneLine(session.title ?? '');
  const shortTitle = title.length > 60 ? `${title.slice(0, 59)}…` : title;
  const total =
    session.matchCount ??
    (session.totals?.byKind === undefined
      ? undefined
      : Object.values(session.totals.byKind).reduce(
          (sum, value) => sum + value,
          0
        ));
  const date = modelOutput
    ? new Date(session.updatedAt ?? Number.NaN)
    : undefined;
  const separator = modelOutput ? ';' : ' · ';
  const details = [
    ...(date && Number.isFinite(date.getTime())
      ? [date.toISOString().slice(0, 10)]
      : []),
    ...(total === undefined ? (modelOutput ? [] : ['?']) : [total]),
  ].join(separator);
  return `${oneLine(session.sessionId)}${shortTitle ? ` ${shortTitle}` : ''}${details ? `${separator}${details}` : ''}`;
}

function compactHitKind(
  hit: CompactHit,
  modelOutput: boolean,
  t: ReturnType<typeof getI18n>['t']
): string {
  if (hit.kind === SessionSearchDocKind.ToolUse) {
    return modelOutput ? 'call' : t('common:sessionSearch.compactCall');
  }
  if (hit.kind === SessionSearchDocKind.ToolResult) {
    return modelOutput ? 'result' : t('common:sessionSearch.compactResult');
  }
  const isDocument =
    hit.kind === SessionSearchDocKind.Document ||
    hit.docId.startsWith('session:');
  if (!isDocument && hit.messageRole === 'user') {
    return modelOutput ? 'user' : t('common:sessionSearch.compactUser');
  }
  if (!isDocument && hit.messageRole === 'assistant') {
    return modelOutput ? 'assistant' : t('common:sessionSearch.compactDroid');
  }
  return modelOutput ? 'document' : t('common:sessionSearch.compactDocument');
}

/** Compact terminal output. Counts come from the search, never from displayed snippets. */
/** Model output folds duplicate-only rows, keeps first anchors, and caps display, not candidates. */
export function formatDroidSearchResultsHuman(
  results: FederatedSessionSearchResult,
  {
    legacy = false,
    modelOutput = false,
    maxSessions = Number.MAX_SAFE_INTEGER,
  }: {
    legacy?: boolean;
    modelOutput?: boolean;
    maxSessions?: number;
  } = {}
): string {
  if (legacy) return formatLegacyDroidSearchResultsHuman(results);
  const t = getI18n().t;
  const snippet = (text: string) => {
    let shown = '';
    let remaining = 120;
    for (const segment of sessionSearchSnippetSegments(oneLine(text))) {
      const clipped = segment.text.slice(0, remaining);
      shown += segment.highlighted
        ? chalk.bgHex(COLORS.primary).white(clipped)
        : clipped;
      remaining -= clipped.length;
      if (clipped.length < segment.text.length) return `${shown}…`;
    }
    return shown;
  };
  const shown = results.sessions.length;
  const count = Math.max(shown, results.sessionCount?.count ?? shown);
  const exact = results.sessionCount?.exact === true;
  const header = modelOutput
    ? `${count}${exact ? '' : '+'}`
    : t(
        exact && count === shown
          ? 'common:sessionSearch.compactSessions'
          : 'common:sessionSearch.compactShowing',
        { count, shown, bound: exact ? '' : '+' }
      );
  const lines = [
    `${header}${results.complete === false ? (modelOutput ? ' partial' : `, ${t('common:sessionSearch.compactPartial')}`) : ''}`,
  ];
  const folded = modelOutput
    ? new Map<string, { line: number; text: string; count: number }>()
    : undefined;
  let displayed = 0;
  for (const session of results.sessions) {
    const atLimit = displayed >= maxSessions;
    const headerIndex = lines.length;
    lines.push(compactSessionHeader(session, modelOutput));
    const seenSnippets = modelOutput ? new Set<string>() : undefined;
    for (const hit of session.hits) {
      const anchor = hit.docId.startsWith('line:')
        ? `L${oneLine(hit.docId.slice(5))}`
        : `@${oneLine(hit.docId.replace(/^event:/, ''))}`;
      const kind = compactHitKind(hit, modelOutput, t);
      const toolName = oneLine(hit.toolName ?? '');
      const tool =
        (hit.kind === SessionSearchDocKind.ToolUse ||
          hit.kind === SessionSearchDocKind.ToolResult) &&
        toolName &&
        toolName.toLowerCase() !== 'unknown'
          ? ` ${toolName}`
          : '';
      for (const text of hit.snippets) {
        const line = `${modelOutput ? '' : '  '}${anchor} ${kind}${tool}${modelOutput && !tool ? ' ' : ': '}${snippet(text)}`;
        if (seenSnippets) {
          const key = oneLine(sessionSearchSnippetText(oneLine(text)));
          if (seenSnippets.has(key)) continue;
          seenSnippets.add(key);
          if (folded && key) {
            const prior = folded.get(key);
            if (prior) {
              lines[prior.line] = `${prior.text} (+${++prior.count})`;
              continue;
            }
            if (!atLimit)
              folded.set(key, { line: lines.length, text: line, count: 0 });
          }
        }
        if (!atLimit) lines.push(line);
      }
    }
    if (
      atLimit ||
      (folded &&
        lines.length === headerIndex + 1 &&
        session.hits.some((hit) => hit.snippets.length > 0))
    )
      lines.pop();
    else displayed++;
  }
  return lines.join('\n');
}
