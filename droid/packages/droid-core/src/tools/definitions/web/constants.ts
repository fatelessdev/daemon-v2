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
