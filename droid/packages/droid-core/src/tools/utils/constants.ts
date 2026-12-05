import {
  APPLY_PATCH_ADD_FILE_MARKER,
  APPLY_PATCH_BEGIN_MARKER,
  APPLY_PATCH_DELETE_FILE_MARKER,
  APPLY_PATCH_END_MARKER,
  APPLY_PATCH_MOVE_TO_MARKER,
  APPLY_PATCH_UPDATE_FILE_MARKER,
} from '@factory/droid-sdk-core/protocol/tools';

export const PATCH_START_MARKER = `${APPLY_PATCH_BEGIN_MARKER}\n`;
export const PATCH_END_MARKER = `\n${APPLY_PATCH_END_MARKER}`;
/** File-operation header: patch an existing file in place (or move it). */
export const UPDATE_FILE_MARKER = APPLY_PATCH_UPDATE_FILE_MARKER;
/** File-operation header: create a new file from the `+` lines that follow. */
export const ADD_FILE_MARKER = APPLY_PATCH_ADD_FILE_MARKER;
/** File-operation header: remove an existing file; nothing follows. */
export const DELETE_FILE_MARKER = APPLY_PATCH_DELETE_FILE_MARKER;
/**
 * Sub-header valid only on the line directly after an update header,
 * carrying the rename destination. Anywhere else it is hunk content.
 */
export const MOVE_TO_MARKER = APPLY_PATCH_MOVE_TO_MARKER;
export const END_OF_FILE_MARKER = '*** End of File';
export const LINE_ADDITION_PREFIX = '+';
export const LINE_DELETION_PREFIX = '-';
export const CONTEXT_LINE_PREFIX = ' ';

export const MAX_OLD_STR_MATCH_ERRORS = 50;

/**
 * Typographic lookalikes models swap for the ASCII characters a file holds
 * (or the reverse), each mapped to its ASCII form. Every key and value is a
 * single UTF-16 code unit, so replacing them keeps string offsets aligned.
 */
export const TYPOGRAPHIC_EQUIVALENTS: Readonly<Record<string, string>> = {
  '\u2010': '-',
  '\u2011': '-',
  '\u2012': '-',
  '\u2013': '-',
  '\u2014': '-',
  '\u2212': '-',
  '\u201C': '"',
  '\u201D': '"',
  '\u201E': '"',
  '\u00AB': '"',
  '\u00BB': '"',
  '\u2018': "'",
  '\u2019': "'",
  '\u201B': "'",
  '\u00A0': ' ',
  '\u202F': ' ',
};

/** Script namespace of every MCP tool: `tools.mcp.<server>.<tool>`. */
export const MCP_SCRIPT_PATH_ROOT = 'mcp';
/** Script namespace of every connector tool: `tools.app.<app>.<tool>`. */
export const CONNECTOR_SCRIPT_PATH_ROOT = 'app';
/** Script namespace of every editor tool: `tools.ide.<tool>`. */
export const IDE_SCRIPT_PATH_ROOT = 'ide';

/** How a tool input schema is applied: unknown keys stripped, defaults filled. */
export const TOOL_INPUT_SCHEMA_POLICY = {
  removeAdditional: true,
  useDefaults: true,
} as const;

/**
 * Model-facing byte budget for a tool result, direct or echoed by a Script's
 * text(), unless the tool declares a wider tier. Over budget, the result
 * keeps its head and tail around one notice (large-output.ts).
 */
export const MODEL_RESULT_BUDGET_BYTES = 32 * 1024;

/**
 * Model-facing byte budget for content the model asked for by name: text(),
 * Read, Task and TaskOutput, FetchUrl, and Skill. Tighter caps fragment
 * legitimate reads into many calls.
 */
export const MODEL_TEXT_BUDGET_BYTES = 64 * 1024;

/**
 * Bytes read past a cut, on either side, so secret scrubbing sees the whole
 * of a secret the cut lands in: a tail that starts right after
 * `DB_PASSWORD=` holds a bare value no scrubber pattern can match on its own,
 * and a head that ends twenty characters into a token holds a prefix none
 * matches either.
 */
export const SCRUB_CONTEXT_BYTES = 4 * 1024;

/**
 * The envelope a failed tool's message is stored under in the transcript; a
 * bounded error leaves room for it to stay within the tool's budget. An error
 * is identified by the result block's `isError` flag, never by this text.
 */
export const TOOL_ERROR_PREFIX = 'Error: ';

/** A `cutNotice` where `boundText` placed it, between the kept head and tail. */
export const CUT_NOTICE_PATTERN =
  /\n\n\[\.\.\. \d+ bytes cut from the middle of \d+; whole output: [^\n]*\]/u;

/**
 * Comprehensive mapping of file extensions to programming languages.
 * Used for language detection in file tools and telemetry.
 */
export const LANGUAGE_EXTENSIONS: Record<string, string> = {
  // JavaScript/TypeScript
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  // Python
  py: 'python',
  pyx: 'python',
  pyi: 'python',
  // Systems
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  hpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  rs: 'rust',
  go: 'go',
  // JVM
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  scala: 'scala',
  // .NET
  cs: 'csharp',
  fs: 'fsharp',
  vb: 'vb',
  // Web
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'scss',
  sass: 'sass',
  less: 'less',
  vue: 'vue',
  svelte: 'svelte',
  // Data/Config
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  xml: 'xml',
  // Shell
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  fish: 'shell',
  ps1: 'powershell',
  // Legacy
  cob: 'cobol',
  cbl: 'cobol',
  cpy: 'cobol',
  f: 'fortran',
  f90: 'fortran',
  f95: 'fortran',
  for: 'fortran',
  // Other
  rb: 'ruby',
  php: 'php',
  swift: 'swift',
  m: 'objective-c',
  mm: 'objective-c',
  pl: 'perl',
  pm: 'perl',
  r: 'r',
  R: 'r',
  dart: 'dart',
  lua: 'lua',
  ex: 'elixir',
  exs: 'elixir',
  erl: 'erlang',
  hrl: 'erlang',
  hs: 'haskell',
  ml: 'ocaml',
  mli: 'ocaml',
  clj: 'clojure',
  cljs: 'clojure',
  tf: 'terraform',
  hcl: 'terraform',
  sol: 'solidity',
  sql: 'sql',
  md: 'markdown',
  proto: 'protobuf',
  graphql: 'graphql',
  gql: 'graphql',
  // Assembly/Mainframe
  asm: 'assembly',
  s: 'assembly',
  // Legacy
  pas: 'pascal',
  ada: 'ada',
  adb: 'ada',
  ads: 'ada',
  // JVM ecosystem
  groovy: 'groovy',
  gradle: 'groovy',
  // Mainframe
  jcl: 'jcl',
};
