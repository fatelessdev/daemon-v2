/** Folder in a mission's shared space that holds one subfolder per listener. */
export const LISTENERS_DIRECTORY = 'listeners';

/** Configuration file inside each `listeners/<slug>/` folder. */
export const LISTENER_CONFIG_FILE = 'listener.json';

/**
 * Longest values `SpawnAgent` accepts for the source item it stamps on an
 * agent's tag. Tag metadata travels with every session listing, so the
 * details are an excerpt, not the full item.
 */
export const LISTENER_ITEM_MAX_LENGTH = {
  source: 100,
  label: 200,
  id: 500,
  title: 300,
  url: 2000,
  details: 500,
} as const;
