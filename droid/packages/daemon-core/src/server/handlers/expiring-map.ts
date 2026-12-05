/**
 * A `Map` that forgets an entry once it expires and never grows past a fixed
 * size, so a cache in front of a subprocess cannot outlive its answer or be
 * grown without bound by whatever keys happen to arrive.
 *
 * Expiry is per entry rather than per map: some answers stand until something
 * invalidates them, and those are written with no expiry at all.
 */
export class BoundedExpiringMap<V> {
  private readonly entries = new Map<string, { value: V; expiresAt: number }>();

  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.entries.size;
  }

  /** The value, dropping it first when it has expired. */
  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;

    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }

    return entry.value;
  }

  /**
   * Writes an entry, first dropping everything that has expired and then, if
   * the map is still full, its oldest write.
   */
  set(key: string, value: V, expiresAt = Number.POSITIVE_INFINITY): void {
    const now = Date.now();
    for (const [existingKey, existing] of this.entries) {
      if (existing.expiresAt <= now) this.entries.delete(existingKey);
    }
    // A `Map` iterates in insertion order, so the first key is the oldest write.
    while (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;

      this.entries.delete(oldest);
    }

    this.entries.set(key, { value, expiresAt });
  }

  /**
   * Whether writing `key` would keep every unexpired entry, for a map whose
   * entries must not be evicted to make room.
   */
  hasRoomFor(key: string): boolean {
    const now = Date.now();
    for (const [existingKey, existing] of this.entries) {
      if (existing.expiresAt <= now) this.entries.delete(existingKey);
    }
    return this.entries.has(key) || this.entries.size < this.maxEntries;
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  keys(): IterableIterator<string> {
    return this.entries.keys();
  }
}
