/** Wire-protocol version emitted and accepted by secure-channel handshakes. */
export const SECURE_CHANNEL_VERSION = 2;
/** Domain separator bound into handshake and encrypted records. */
export const SECURE_CHANNEL_CONTEXT = 'factory-secure-channel-v2';
export const NOISE_PROTOCOL_NAME = 'Noise_NK_25519_ChaChaPoly_SHA256';
/** Frames above 64 KiB are always recorded in size histograms; smaller frames are sampled. */
export const SECURE_CHANNEL_SMALL_FRAME_THRESHOLD_BYTES = 64 * 1024;
/** Deterministic 1-in-N stride for sampling size histograms on small frames (<= 64 KiB). */
export const SECURE_CHANNEL_SMALL_FRAME_SAMPLE_STRIDE = 100;
