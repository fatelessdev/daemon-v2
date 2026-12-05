// Daemon (factory-deviations row 254): Daemon's Artifacts tab trusts a
// recorded artifact's id, provider, kind and connector. The Factory desktop
// app (1.28.0) instead parses each record's URL again (`aCo`, R28:213221,
// with the options below) and draws what the parse gives. The two agree
// exactly when parsing a URL that `createSessionArtifact` recorded gives the
// same identity back, which this checks for every URL shape it records.
import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';

import {
  SessionArtifactKind,
  SessionArtifactSource,
} from '@factory/droid-sdk-core/protocol/session';
import {
  createSessionArtifact,
  parseSessionArtifactUrl,
} from '@factory/utils/sessionArtifacts';

import type { SessionArtifact } from '@factory/droid-sdk-core/protocol/session';

const word = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,11}$/);
const number = fc.integer({ min: 1, max: 99_999 });
const segment = fc.oneof(
  word,
  fc.constantFrom('%20x', 'a b', 'ü', '-', '_', '.x', 'x.y', 'C:')
);
const path = fc.array(segment, { minLength: 1, maxLength: 4 });

const url = fc.oneof(
  fc
    .tuple(word, word, number, fc.constantFrom('pull', 'issues', 'pulls'))
    .map(([o, r, n, k]) => `https://github.com/${o}/${r}/${k}/${n}`),
  fc
    .tuple(path, number, fc.constantFrom('merge_requests', 'issues'))
    .map(([p, n, k]) => `https://gitlab.com/${p.join('/')}/-/${k}/${n}`),
  fc
    .tuple(fc.stringMatching(/^[A-Za-z]{1,5}$/), number, word)
    .map(([t, n, s]) => `https://linear.app/acme/issue/${t}-${n}/${s}`),
  fc
    .tuple(word, fc.stringMatching(/^[A-Za-z]{1,6}$/), number)
    .map(([h, k, n]) => `https://${h}.atlassian.net/browse/${k}-${n}`),
  fc
    .tuple(word, fc.stringMatching(/^[0-9a-f]{32}$/))
    .map(([s, id]) => `https://www.notion.so/${s}-${id}`),
  fc
    .tuple(
      fc.constantFrom('slack.com', 'acme.slack.com', 'sentry.io', 'vercel.com', 'example.org'),
      path,
      fc.constantFrom('', '?q=1', '#top', '/')
    )
    .map(([h, p, tail]) => `https://${h}/${p.join('/')}${tail}`),
  fc
    .tuple(
      path,
      fc.constantFrom('md', 'pdf', 'pdf.json', 'docx', 'png', 'SVG', 'pptx.html', 'txt', 'rs')
    )
    .map(([p, ext]) => `file:///${p.join('/')}.${ext}`),
  fc
    .tuple(path, fc.constantFrom('md', 'png'))
    .map(([p, ext]) => `file:///C:/${p.join('/')}.${ext}`)
);

/** The options the desktop app re-parses a record with (`aCo`). */
function desktopOptions(a: SessionArtifact) {
  return {
    connector: a.kind === SessionArtifactKind.Record ? a.connector : undefined,
    includeFiles: a.kind === SessionArtifactKind.File,
    includeWebLinks: a.kind === SessionArtifactKind.Link,
    pullRequestProvider:
      a.kind === SessionArtifactKind.PullRequest ? a.provider : undefined,
  };
}

describe('a recorded artifact keeps its identity when its URL is parsed again', () => {
  test('for every URL shape Droid records', () => {
    let recorded = 0;
    fc.assert(
      fc.property(
        url,
        fc.constantFrom(undefined, 'slack', 'sentry', 'vercel', 'notion'),
        fc.boolean(),
        fc.boolean(),
        (raw, connector, includeFiles, includeWebLinks) => {
          const a = createSessionArtifact({
            url: raw,
            connector,
            includeFiles,
            includeWebLinks,
            source: SessionArtifactSource.Tool,
          });
          if (!a) return;
          recorded += 1;
          const again = parseSessionArtifactUrl(a.url, desktopOptions(a));
          expect(again).not.toBeNull();
          expect({
            id: again?.id,
            url: again?.url,
            provider: again?.provider,
            kind: again?.kind,
            connector:
              again && 'connector' in again ? again.connector : undefined,
          }).toEqual({
            id: a.id,
            url: a.url,
            provider: a.provider,
            kind: a.kind,
            connector: a.connector,
          });
        }
      ),
      { numRuns: 5000 }
    );
    // (The generators must reach the recorder, or the property says nothing.)
    expect(recorded).toBeGreaterThan(2000);
  });
});
