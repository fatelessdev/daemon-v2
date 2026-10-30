/**
 * Reduce a daemon CLI version string to its `major.minor.patch` release
 * triple, dropping any `v` prefix, prerelease tag, or build metadata
 * (`v1.2.3-beta.1+build.7` -> `1.2.3`). Single owner for the reduction that
 * both the connection-status `droidCLIVersion` and the automation sync
 * `daemonVersion` report, so the two can never disagree on how a tag maps
 * to a release.
 *
 * @returns the release triple, or `undefined` when the string carries none
 */
export function releaseTripleOf(version: string): string | undefined {
  return version.match(/(\d+\.\d+\.\d+)/)?.[1];
}
