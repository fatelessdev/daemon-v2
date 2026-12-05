/** File name of a release target's update manifest, beside its raw binary. */
export const UPDATE_MANIFEST_FILE_NAME = 'manifest.json';

/**
 * Window log of the full artifact, `zstd --long=<n>`: the encoder writes it
 * and the decoder rejects a full artifact declaring more. 27 is zstd's
 * default windowLogMax, so the full decodes without a raised limit.
 */
export const UPDATE_FULL_WINDOW_LOG = 27;

/**
 * userData subdirectory where the desktop app prepares an update on macOS and
 * Windows; the CLI perf harness reads the prepared record from it.
 */
export const DESKTOP_UPDATE_PREPARE_DIRECTORY = 'update-prepare';

/**
 * Release subdirectory holding the update tree Squirrel and Linux desktop
 * installs prepare from.
 */
export const DESKTOP_UPDATE_DIRECTORY = 'update';

/** Release subdirectory holding the update tree of the desktop MSIX package. */
export const DESKTOP_UPDATE_MSIX_DIRECTORY = 'update-msix';

/** Written last, once a prepared desktop update is complete. */
export const PREPARED_UPDATE_RECORD_FILE_NAME = 'prepared.json';
