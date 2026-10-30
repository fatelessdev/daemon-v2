const KNOWN_SAFE_PATTERNS: RegExp[] = [
  // Numeric literals: 250_000_000, -1000, 0x7F000000UL. Hex stops at 64 bits;
  // longer 0x-prefixed hex is key material (wallet private keys).
  /^[-+]?(?:0x[\da-f]{1,16}|\d[\d_]*)[lu]*$/i,
  /^v?\d+\.\d+[\d.a-zA-Z+-]*$/, // Semver / version strings: v1.2.3-beta.4, 2.0.0-rc.1
  /^\d{4}-\d{2}-\d{2}(?:[T_ -]|$)/, // ISO dates: 2025-03-01, 2025-03-01T10
  /^ssh-(ed25519|rsa|dss|ecdsa)/i, // SSH key type identifiers
  /^[a-z]+-\d+[a-z-]*[a-z]$/i, // Product/image tags: node-18-alpine, gpt-4o-mini (must end with letter)
  /^(true|false|null|undefined|none)$/i, // Language literals
  /^(?:[A-Z][a-z]+\d?)+$/, // PascalCase type names: Uint8Array, ReadableStream
  /^[a-z]{3,}([_-][a-z]{2,})+[_-]\d{1,5}$/i, // Slug identifiers: session-init-123, callback-key-42
];

export function isKnownSafeValue(str: string): boolean {
  return KNOWN_SAFE_PATTERNS.some((re) => re.test(str));
}
