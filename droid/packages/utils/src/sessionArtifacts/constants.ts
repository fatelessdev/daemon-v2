import { GitProvider } from '@factory/droid-sdk-core/protocol/daemon';
import { SessionArtifactProvider } from '@factory/droid-sdk-core/protocol/session';

export const CONNECTOR_SLUG_MAX_LENGTH = 64;

/** The artifact provider a request on each git provider is recorded under. */
export const GIT_PROVIDER_TO_OUTPUT_PROVIDER = {
  [GitProvider.GitHub]: SessionArtifactProvider.GitHub,
  [GitProvider.GitLab]: SessionArtifactProvider.GitLab,
} as const satisfies Record<GitProvider, SessionArtifactProvider>;

/**
 * The git provider of each artifact provider whose requests are also
 * recognized on a self-hosted instance. Nothing in a host's name says it runs
 * GitLab, so a request off gitlab.com is read under this provider only when a
 * caller vouches for its instance.
 */
export const SELF_HOSTED_PULL_REQUEST_GIT_PROVIDERS: ReadonlyMap<
  SessionArtifactProvider,
  GitProvider
> = new Map([[SessionArtifactProvider.GitLab, GitProvider.GitLab]]);

/**
 * How much later a write to a recorded file must be to move the file's time.
 * Each move saves, syncs, and broadcasts the session's artifacts, so writes
 * closer together than this keep the earlier time.
 */
export const SESSION_FILE_TIME_STEP_MS = 60_000;

/**
 * The documents and images a session's written files are recorded and
 * previewed as, with their lower-case extensions (no leading dot). The spec
 * types (`.pdf.json`, `.pptx.html`, `.docx.json`, `.xlsx.json`) are what the
 * agent writes for a document rendered to its real format on the fly.
 */
export const SESSION_FILE_TYPES = [
  { id: 'pdf-doc', extensions: ['pdf.json'] },
  { id: 'pdf', extensions: ['pdf'] },
  { id: 'pptx-deck', extensions: ['pptx.html'] },
  { id: 'word-doc', extensions: ['docx.json'] },
  { id: 'word', extensions: ['docx'] },
  { id: 'xlsx-doc', extensions: ['xlsx.json'] },
  { id: 'xlsx', extensions: ['xlsx'] },
  { id: 'markdown', extensions: ['md'] },
  {
    id: 'image',
    extensions: [
      'png',
      'jpg',
      'jpeg',
      'gif',
      'webp',
      'avif',
      'svg',
      'bmp',
      'ico',
    ],
  },
] as const;
