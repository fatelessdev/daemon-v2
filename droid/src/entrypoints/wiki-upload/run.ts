import { sanitizeGitRemoteUrl } from '@factory/utils/agentReadiness';

interface WikiUploadOptions {
  sessionId?: string;
  repoUrl?: string;
  wikiDir?: string;
  cleanup?: boolean;
  check?: boolean;
  uploadTo?: string;
  copyFromWikiRunId?: string;
}

function writeStderr(message: string): void {
  process.stderr.write(`${message}\n`);
}

export async function run(options: WikiUploadOptions): Promise<void> {
  // CI remotes can embed tokens (e.g. `https://gitlab-ci-token:<token>@...`).
  // Strip them once so the preflight and the upload send the same URL and
  // neither leaks the credential into request logs or the wiki run record.
  const repoUrl = options.repoUrl
    ? sanitizeGitRemoteUrl(options.repoUrl)
    : undefined;

  if (options.check) {
    const { runWikiUploadCheck } = await import('./handler.js');
    await runWikiUploadCheck(repoUrl);
    return;
  }

  // Validate required options when not using --check
  if (!repoUrl) {
    writeStderr("error: required option '--repo-url <url>' not specified");
    process.exitCode = 1;
    return;
  }

  if (!options.wikiDir) {
    writeStderr("error: required option '--wiki-dir <path>' not specified");
    process.exitCode = 1;
    return;
  }

  const { runWikiUpload } = await import('./handler.js');
  await runWikiUpload({
    sessionId: options.sessionId,
    repoUrl,
    wikiDir: options.wikiDir,
    cleanup: options.cleanup,
    uploadTo: options.uploadTo,
    copyFromWikiRunId: options.copyFromWikiRunId,
  });
}
