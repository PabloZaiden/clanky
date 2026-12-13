/**
 * Mutable in-memory index for transcript collections.
 *
 * Unbounded collections use the supplied array directly. Bounded collections
 * use a ring buffer and a logical array view so ID updates and evictions stay
 * O(1) without retaining evicted entries.
 */
export class TranscriptMemoryIndex<T extends { id: string }> {
  private readonly indexes = new Map<string, number>();
  private readonly entries: T[];
  private readonly capacity: number | null;
  private readonly storage: T[] | null;
  private readonly valuesView: T[] | null;
  private start = 0;
  private size = 0;
  private _truncated: boolean;

  constructor(
    entries: T[],
    maxEntries = Number.POSITIVE_INFINITY,
    private readonly onChange?: () => void,
    initialTruncated = false,
  ) {
    this._truncated = initialTruncated;
    if (!Number.isFinite(maxEntries)) {
      this.entries = entries;
      this.capacity = null;
      this.storage = null;
      this.valuesView = null;
      for (let index = 0; index < entries.length; index += 1) {
        this.indexes.set(entries[index]!.id, index);
      }
      return;
    }

    const capacity = Math.max(0, Math.floor(maxEntries));
    this.entries = [];
    this.capacity = capacity;
    this.storage = new Array<T>(capacity);
    this.valuesView = this.createValuesView();

    if (entries.length > capacity) {
      this._truncated = true;
    }
    const initialEntries = capacity === 0 ? [] : entries.slice(-capacity);
    for (const entry of initialEntries) {
      this.storage[this.size] = entry;
      this.indexes.set(entry.id, this.size);
      this.size += 1;
    }
  }

  get truncated(): boolean {
    return this._truncated;
  }

  get values(): T[] {
    return this.valuesView ?? this.entries;
  }

  get(id: string): T | undefined {
    const index = this.indexes.get(id);
    if (index === undefined) {
      return undefined;
    }
    if (this.capacity === null) {
      return this.entries[index];
    }
    return this.storage?.[index];
  }

  has(id: string): boolean {
    return this.indexes.has(id);
  }

  upsert(entry: T): { evicted: T[]; inserted: boolean } {
    const result = this.upsertEntry(entry);
    this.onChange?.();
    return result;
  }

  delete(id: string): boolean {
    const existingIndex = this.indexes.get(id);
    if (existingIndex === undefined) {
      return false;
    }

    if (this.capacity === null) {
      if (this.entries[existingIndex]?.id !== id) {
        return false;
      }
      this.entries.splice(existingIndex, 1);
      this.indexes.delete(id);
      for (let index = existingIndex; index < this.entries.length; index += 1) {
        this.indexes.set(this.entries[index]!.id, index);
      }
      this.onChange?.();
      return true;
    }

    if (!this.storage || this.storage[existingIndex]?.id !== id || this.size === 0) {
      return false;
    }

    const logicalIndex = (existingIndex - this.start + this.capacity) % this.capacity;
    this.indexes.delete(id);
    for (let offset = logicalIndex; offset < this.size - 1; offset += 1) {
      const targetIndex = (this.start + offset) % this.capacity;
      const nextIndex = (this.start + offset + 1) % this.capacity;
      const moved = this.storage[nextIndex]!;
      this.storage[targetIndex] = moved;
      this.indexes.set(moved.id, targetIndex);
    }
    const lastIndex = (this.start + this.size - 1) % this.capacity;
    this.storage[lastIndex] = undefined as unknown as T;
    this.size -= 1;
    this.onChange?.();
    return true;
  }

  private upsertEntry(entry: T): { evicted: T[]; inserted: boolean } {
    const existingIndex = this.indexes.get(entry.id);
    if (existingIndex !== undefined) {
      if (this.capacity === null) {
        if (this.entries[existingIndex]?.id === entry.id) {
          this.entries[existingIndex] = entry;
          return { evicted: [], inserted: false };
        }
      } else if (this.storage?.[existingIndex]?.id === entry.id) {
        this.storage[existingIndex] = entry;
        return { evicted: [], inserted: false };
      }
    }

    if (this.capacity === null) {
      this.entries.push(entry);
      this.indexes.set(entry.id, this.entries.length - 1);
      return { evicted: [], inserted: true };
    }

    if (this.capacity === 0) {
      this._truncated = true;
      return { evicted: [entry], inserted: true };
    }

    if (this.size < this.capacity) {
      const index = (this.start + this.size) % this.capacity;
      this.storage![index] = entry;
      this.indexes.set(entry.id, index);
      this.size += 1;
      return { evicted: [], inserted: true };
    }

    const index = this.start;
    const removed = this.storage![index]!;
    this._truncated = true;
    this.indexes.delete(removed.id);
    this.storage![index] = entry;
    this.indexes.set(entry.id, index);
    this.start = (this.start + 1) % this.capacity;
    return { evicted: [removed], inserted: true };
  }

  private createValuesView(): T[] {
    const target: T[] = [];
    return new Proxy(target, {
      get: (_target, property, receiver) => {
        if (property === "length") {
          return this.size;
        }
        const index = this.parseArrayIndex(property);
        if (index !== null) {
          return this.getAt(index);
        }
        return Reflect.get(target, property, receiver);
      },
      has: (_target, property) => {
        const index = this.parseArrayIndex(property);
        if (index !== null) {
          return index < this.size;
        }
        return Reflect.has(target, property);
      },
    });
  }

  private getAt(index: number): T | undefined {
    if (index < 0 || index >= this.size || this.capacity === null) {
      return undefined;
    }
    const storageIndex = (this.start + index) % this.capacity;
    return this.storage?.[storageIndex];
  }

  private parseArrayIndex(property: PropertyKey): number | null {
    if (typeof property !== "string" || property.length === 0) {
      return null;
    }
    const index = Number(property);
    return Number.isInteger(index) && index >= 0 && String(index) === property
      ? index
      : null;
  }
}
