// Outbox: events wait here until the agent acknowledged them, so an outage
// delays events instead of losing them. MemoryOutbox keeps them for the
// life of the process; FileOutbox also keeps them across restarts (one JSON
// file, rewritten atomically at most once per second).

import { promises as fsp, readFileSync, writeFileSync } from "node:fs";
import { dirname, basename, join } from "node:path";

export interface Row<T> {
  id: number;
  created: number; // ms since epoch
  priority: number; // 1 = keep longer when full
  payload: T;
}

export class MemoryOutbox<T> {
  protected rows = new Map<number, Row<T>>();
  protected nextId = 1;

  constructor(protected readonly maxRows: number) {}

  /** Stores (payload, priority) pairs; returns how many rows were dropped to stay within maxRows. */
  add(items: Array<[T, number]>, now: number): number {
    for (const [payload, priority] of items) {
      this.rows.set(this.nextId, { id: this.nextId, created: now, priority, payload });
      this.nextId++;
    }
    return this.enforceMax();
  }

  /** Oldest first, up to n rows. */
  peek(n: number): Row<T>[] {
    const out: Row<T>[] = [];
    for (const r of this.rows.values()) {
      if (out.length >= n) break;
      out.push(r);
    }
    return out;
  }

  delete(ids: number[]): void {
    for (const id of ids) this.rows.delete(id);
  }

  count(): number {
    return this.rows.size;
  }

  /** Drops rows created before cutoff (ms); returns how many. */
  expire(cutoff: number): number {
    const old = [...this.rows.values()].filter((r) => r.created < cutoff).map((r) => r.id);
    this.delete(old);
    return old.length;
  }

  async persist(): Promise<void> {}

  persistSync(): void {}

  // Oldest normal-priority rows go first, then oldest high-priority ones.
  private enforceMax(): number {
    const excess = this.rows.size - this.maxRows;
    if (excess <= 0) return 0;
    const victims = [...this.rows.values()]
      .sort((a, b) => a.priority - b.priority || a.id - b.id)
      .slice(0, excess)
      .map((r) => r.id);
    this.delete(victims);
    return victims.length;
  }
}

export class FileOutbox<T> extends MemoryOutbox<T> {
  private dirty = false;
  private writing: Promise<void> | null = null;

  constructor(private readonly path: string, maxRows: number) {
    super(maxRows);
    let raw = "";
    try {
      raw = readFileSync(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (raw) {
      const rows = JSON.parse(raw) as Row<T>[];
      for (const r of rows) {
        this.rows.set(r.id, r);
        this.nextId = Math.max(this.nextId, r.id + 1);
      }
    }
  }

  add(items: Array<[T, number]>, now: number): number {
    this.dirty = true;
    return super.add(items, now);
  }

  delete(ids: number[]): void {
    if (ids.length) this.dirty = true;
    super.delete(ids);
  }

  /** Synchronous write, for the last moment before a crashing process exits. */
  persistSync(): void {
    if (!this.dirty) return;
    this.dirty = false;
    writeFileSync(this.path, JSON.stringify([...this.rows.values()]), { mode: 0o600 });
  }

  /** Writes the file if anything changed (temp file + rename, so a crash never leaves half a file). */
  async persist(): Promise<void> {
    if (this.writing) return this.writing;
    if (!this.dirty) return;
    this.dirty = false;
    const tmp = join(dirname(this.path), "." + basename(this.path) + ".tmp");
    const body = JSON.stringify([...this.rows.values()]);
    this.writing = (async () => {
      try {
        await fsp.writeFile(tmp, body, { mode: 0o600 });
        await fsp.rename(tmp, this.path);
      } catch (err) {
        this.dirty = true;
        throw err;
      } finally {
        this.writing = null;
      }
    })();
    return this.writing;
  }
}
