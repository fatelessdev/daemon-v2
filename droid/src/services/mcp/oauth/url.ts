export function getUrlOrigin(value: string | URL): string {
  try {
    return new URL(value).origin;
  } catch {
    return 'invalid-url';
  }
}

/**
 * A `URL` that serializes back to the exact string it was built from.
 *
 * The MCP SDK emits the RFC 8707 resource indicator as `resource.href`, and
 * WHATWG normalization appends a path-less `/` to bare origins. Entra compares
 * `resource` against the scope's App ID URI verbatim and rejects identifier
 * URIs ending in `/`, so a normalized bare origin can never match. Keeping the
 * operator's string intact preserves the audience they configured, while the
 * inherited `origin` and `pathname` keep resource-matching checks working.
 */
export class VerbatimResourceUrl extends URL {
  readonly #raw: string;

  constructor(raw: string) {
    super(raw);
    this.#raw = raw;
  }

  override get href(): string {
    return this.#raw;
  }

  override toString(): string {
    return this.#raw;
  }

  override toJSON(): string {
    return this.#raw;
  }
}
