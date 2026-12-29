"use strict";
// Outbox: events wait here until the agent acknowledged them, so an outage
// delays events instead of losing them. MemoryOutbox keeps them for the
// life of the process; FileOutbox also keeps them across restarts (one JSON
// file, rewritten atomically at most once per second).
Object.defineProperty(exports, "__esModule", { value: true });
exports.FileOutbox = exports.MemoryOutbox = void 0;
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
class MemoryOutbox {
    constructor(maxRows) {
        this.maxRows = maxRows;
        this.rows = new Map();
        this.nextId = 1;
    }
    /** Stores (payload, priority) pairs; returns how many rows were dropped to stay within maxRows. */
    add(items, now) {
        for (const [payload, priority] of items) {
            this.rows.set(this.nextId, { id: this.nextId, created: now, priority, payload });
            this.nextId++;
        }
        return this.enforceMax();
    }
    /** Oldest first, up to n rows. */
    peek(n) {
        const out = [];
        for (const r of this.rows.values()) {
            if (out.length >= n)
                break;
            out.push(r);
        }
        return out;
    }
    delete(ids) {
        for (const id of ids)
            this.rows.delete(id);
    }
    count() {
        return this.rows.size;
    }
    /** Drops rows created before cutoff (ms); returns how many. */
    expire(cutoff) {
        const old = [...this.rows.values()].filter((r) => r.created < cutoff).map((r) => r.id);
        this.delete(old);
        return old.length;
    }
    async persist() { }
    persistSync() { }
    // Oldest normal-priority rows go first, then oldest high-priority ones.
    enforceMax() {
        const excess = this.rows.size - this.maxRows;
        if (excess <= 0)
            return 0;
        const victims = [...this.rows.values()]
            .sort((a, b) => a.priority - b.priority || a.id - b.id)
            .slice(0, excess)
            .map((r) => r.id);
        this.delete(victims);
        return victims.length;
    }
}
exports.MemoryOutbox = MemoryOutbox;
class FileOutbox extends MemoryOutbox {
    constructor(path, maxRows) {
        super(maxRows);
        this.path = path;
        this.dirty = false;
        this.writing = null;
        let raw = "";
        try {
            raw = (0, node_fs_1.readFileSync)(path, "utf8");
        }
        catch (err) {
            if (err.code !== "ENOENT")
                throw err;
        }
        if (raw) {
            const rows = JSON.parse(raw);
            for (const r of rows) {
                this.rows.set(r.id, r);
                this.nextId = Math.max(this.nextId, r.id + 1);
            }
        }
    }
    add(items, now) {
        this.dirty = true;
        return super.add(items, now);
    }
    delete(ids) {
        if (ids.length)
            this.dirty = true;
        super.delete(ids);
    }
    /** Synchronous write, for the last moment before a crashing process exits. */
    persistSync() {
        if (!this.dirty)
            return;
        this.dirty = false;
        (0, node_fs_1.writeFileSync)(this.path, JSON.stringify([...this.rows.values()]), { mode: 0o600 });
    }
    /** Writes the file if anything changed (temp file + rename, so a crash never leaves half a file). */
    async persist() {
        if (this.writing)
            return this.writing;
        if (!this.dirty)
            return;
        this.dirty = false;
        const tmp = (0, node_path_1.join)((0, node_path_1.dirname)(this.path), "." + (0, node_path_1.basename)(this.path) + ".tmp");
        const body = JSON.stringify([...this.rows.values()]);
        this.writing = (async () => {
            try {
                await node_fs_1.promises.writeFile(tmp, body, { mode: 0o600 });
                await node_fs_1.promises.rename(tmp, this.path);
            }
            catch (err) {
                this.dirty = true;
                throw err;
            }
            finally {
                this.writing = null;
            }
        })();
        return this.writing;
    }
}
exports.FileOutbox = FileOutbox;
