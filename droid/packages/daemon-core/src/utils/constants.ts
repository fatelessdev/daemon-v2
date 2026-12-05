// File-listing exclusions shared by ripgrep, native search, and the
// breadth-first fallback. Directory paths can contain multiple segments.
export const FILE_LISTING_EXCLUDED_DIRS = [
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  '.turbo',
  'coverage',
  '.cache',
  'out',
  'Library',
  'go/pkg/mod',
  'google-cloud-sdk',
  '.venv',
  'venv',
  '__pycache__',
];

export const FILE_LISTING_EXCLUDED_FILE = '.DS_Store';

/** Classifies legacy model URL validation without relying on message text. */
export const CUSTOM_MODEL_BASE_URL_INVALID_REASON =
  'invalid_custom_model_base_url';

export const INVALID_SSH_PUBLIC_KEY_MESSAGE = 'Invalid SSH public key';
