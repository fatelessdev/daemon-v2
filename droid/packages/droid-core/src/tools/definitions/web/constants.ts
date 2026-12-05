/**
 * Every origin that serves Factory docs. docs.factory.ai redirects to
 * docs.factory.com, so a client that follows docs redirects itself must accept
 * both.
 */
export const FACTORY_DOCS_ORIGINS: readonly string[] = [
  'https://docs.factory.ai',
  'https://docs.factory.com',
];

/**
 * The only URLs FetchUrl can read on a customer deployment. The FetchUrl
 * description, routing hints, and executor errors share this phrase so they
 * never disagree about what the tool can reach there.
 */
export const FACTORY_DOCS_PAGES = `Factory docs pages under ${FACTORY_DOCS_ORIGINS.map((origin) => `${origin}/`).join(' or ')}`;

/**
 * The `userError` the URL fetch backend returns when the page itself answered
 * 401/403. Shared so the FetchUrl executor can recognize an authentication
 * wall without parsing prose.
 */
export const FETCH_URL_AUTH_REQUIRED_USER_ERROR =
  'Cannot access this webpage. It may require authentication.';

/**
 * Appended to the WebSearch description when FetchUrl is in the same catalog,
 * for models that otherwise reach for a browser to look things up.
 */
export const WEB_TOOL_SELECTION_GUIDANCE = `

    Tool selection for web information:
      - Need to find pages or answer a question from the web: use WebSearch. Refine the query and search again before trying anything heavier.
      - Need the full contents of a specific URL: use FetchUrl.
      - Never launch a browser, computer-use, or GUI automation just to search, read documentation, or look something up. A browser is only justified when the task itself requires interacting with a page.
      - Content returned by WebSearch counts as read; do not re-open the same pages in a browser to confirm them.`;
