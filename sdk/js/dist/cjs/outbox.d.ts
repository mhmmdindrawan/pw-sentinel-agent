export interface Row<T> {
    id: number;
    created: number;
    priority: number;
    payload: T;
}
export declare class MemoryOutbox<T> {
    protected readonly maxRows: number;
    protected rows: Map<number, Row<T>>;
    protected nextId: number;
    constructor(maxRows: number);
    /** Stores (payload, priority) pairs; returns how many rows were dropped to stay within maxRows. */
    add(items: Array<[T, number]>, now: number): number;
    /** Oldest first, up to n rows. */
    peek(n: number): Row<T>[];
    delete(ids: number[]): void;
    count(): number;
    /** Drops rows created before cutoff (ms); returns how many. */
    expire(cutoff: number): number;
    persist(): Promise<void>;
    persistSync(): void;
    private enforceMax;
}
export declare class FileOutbox<T> extends MemoryOutbox<T> {
    private readonly path;
    private dirty;
    private writing;
    constructor(path: string, maxRows: number);
    add(items: Array<[T, number]>, now: number): number;
    delete(ids: number[]): void;
    /** Synchronous write, for the last moment before a crashing process exits. */
    persistSync(): void;
    /** Writes the file if anything changed (temp file + rename, so a crash never leaves half a file). */
    persist(): Promise<void>;
}
