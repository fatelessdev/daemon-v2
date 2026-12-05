const SESSION_NAVIGATION_SEARCH_SESSIONS = {
  searchByContent:
    'Use the SearchSessions tool. It searches local and synced cloud sessions and returns ranked, short quotes with line anchors such as `L42`. Use distinctive words and join alternatives with `|`, for example `login|oauth`. To read more around a local hit, find its file with `ls ~/.factory/sessions/*/<uuid>.jsonl` and read from the anchored line. Cloud-only hits have no local file; read them with ReadSession and the session ID when you have that tool, and otherwise the quote is all you get.',
  loginSituation:
    'Use SearchSessions with `login|oauth`. Once you find it, read the conversation.',
};

/** Builds both variants from the unchanged canonical navigation body. */
export function buildSessionNavigationVariants(content: string) {
  return {
    original: content,
    searchSessions: content
      .replace(
        /(?<=### Search by content\n\n)[\s\S]*?(?=### Find which project)/,
        () => `${SESSION_NAVIGATION_SEARCH_SESSIONS.searchByContent}\n\n`
      )
      .replace(
        'Search for "login" or "auth" across sessions. Once you find it, read the conversation.',
        () => SESSION_NAVIGATION_SEARCH_SESSIONS.loginSituation
      )
      .replace(
        "Use `rg` (ripgrep) instead of grep. It's faster and handles nested folders better.\n\n",
        ''
      ),
  };
}
