/**
 * Factory's Vercel preview URL shapes. Imports nothing, so the desktop's Vite
 * config can load it through Node, as it loads `@factory/utils/initial-loader`;
 * the deployment-urls module's `@factory/common` imports do not load there.
 */

/** The preview origin of a Factory Vercel project slug, such as `prem-eu`, on a branch. */
export function getFactoryVercelPreviewOrigin(
  projectSlug: string,
  branch: string
): string {
  // Vercel's branch alias turns the first slash into a dash and drops the
  // rest: michael/fp/base-1-contract is served at *-git-michael-fpbase-1-contract.
  const branchSlug = branch.replace('/', '-').replaceAll('/', '');
  return `https://${projectSlug}-git-${branchSlug}-factory-ai.vercel.app`;
}

const BACKEND_PREVIEW_HOSTNAME =
  /^backend(?:-eu)?-git-([a-z0-9-]+)-factory-ai\.vercel\.app$/;

/**
 * The branch's Prem preview origins when `backendBaseUrl` is a Factory backend
 * preview, otherwise none. A backend preview routes each organization to its
 * region's Prem preview of the same branch (`resolvePremTransportBaseUrl`),
 * and clients call that Prem directly, so a client pinned to the backend
 * preview must also be allowed to reach both regional Prem previews.
 */
export function getFactoryVercelPreviewPremOrigins(
  backendBaseUrl: string
): string[] {
  if (!URL.canParse(backendBaseUrl)) return [];
  const { protocol, hostname } = new URL(backendBaseUrl);
  const branch =
    protocol === 'https:'
      ? BACKEND_PREVIEW_HOSTNAME.exec(hostname)?.[1]
      : undefined;
  if (!branch) return [];
  return ['prem', 'prem-eu'].map((projectSlug) =>
    getFactoryVercelPreviewOrigin(projectSlug, branch)
  );
}
