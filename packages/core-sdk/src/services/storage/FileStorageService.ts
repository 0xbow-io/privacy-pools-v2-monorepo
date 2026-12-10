import type { FileStorageServiceConfig, IStorageService } from "../../internal.js";
import {
    InvalidStorageFilename,
    SAFE_STORAGE_FILENAME_PATTERN,
    UnreadableStorageFile,
} from "../../internal.js";

/**
 * Node.js IStorageService backed by a single JSON file.
 * File path: `{dirPath}/{filename}.json`.
 * Writes are atomic: data is written to a `.tmp` file first, then renamed
 * so a crash mid-write leaves the previous file intact.
 *
 * `node:crypto`/`node:fs/promises`/`node:path` are imported lazily (on first use, not at module
 * top level) so a browser bundle that merely includes core-sdk never evaluates them and needs no
 * stubs — only a Node caller that actually constructs this service and reads/writes reaches them.
 * (`webpackIgnore` keeps webpack from trying to resolve them for the browser build.)
 */
export class FileStorageService implements IStorageService {
    private readonly dirPath: string;
    private readonly filename: string;
    /**
     * Serializes concurrent write operations to prevent lost updates.
     *
     * Each mutating method (`set`, `delete`, `clear`) chains its work onto this
     * promise instead of running immediately. Because every new operation is
     * appended via `.then()` to the current tail of the chain, operations always
     * execute one-at-a-time in arrival order — even when callers fire them in
     * parallel without awaiting.
     *
     * Without this, two concurrent `set` calls would both read the same stale
     * file, each write a different key, and the last rename would silently
     * overwrite the other's change.
     */
    private _writeQueue: Promise<unknown> = Promise.resolve();

    /**
     * @param config - Service configuration.
     * @param config.filename - Filename (without extension) for the JSON file.
     * @param config.dirPath - Directory where the JSON file is stored. Created if absent.
     */
    constructor({ filename, dirPath }: FileStorageServiceConfig) {
        if (!SAFE_STORAGE_FILENAME_PATTERN.test(filename)) {
            throw new InvalidStorageFilename(filename);
        }
        this.dirPath = dirPath;
        this.filename = filename;
    }

    /** @inheritdoc IStorageService.get */
    async get<T>(key: string): Promise<T | null> {
        // Queued alongside the writes because a read can now move an unparseable file
        // aside. Running that concurrently with a `set` could rename the file the write
        // had just replaced, which would discard a good store.
        return this.enqueue(async () => {
            const store = await this.readStore();
            return (store[key] as T) ?? null;
        });
    }

    /** @inheritdoc IStorageService.set */
    set<T>(key: string, value: T): Promise<void> {
        return this.enqueue(async () => {
            const store = await this.readStore();
            store[key] = value;
            await this.writeStore(store);
        });
    }

    /** @inheritdoc IStorageService.delete */
    delete(key: string): Promise<void> {
        return this.enqueue(async () => {
            const store = await this.readStore();
            Reflect.deleteProperty(store, key);
            await this.writeStore(store);
        });
    }

    /** @inheritdoc IStorageService.clear */
    clear(): Promise<void> {
        return this.enqueue(() => this.writeStore({}));
    }

    // ── Private helpers ──────────────────────────────────────────────────────

    /**
     * Append `op` to the write queue and return a promise that resolves/rejects
     * with this op's outcome. Critical: the queue itself is rejoined via
     * `.catch(() => undefined)` so a prior op's rejection does not poison
     * downstream writes — without this, the first disk-full/EACCES error
     * would permanently lock out every subsequent set/delete/clear.
     */
    private enqueue<T>(op: () => Promise<T>): Promise<T> {
        const next = this._writeQueue.then(op, op);
        this._writeQueue = next.catch(() => undefined);
        return next;
    }

    private async readStore(): Promise<Record<string, unknown>> {
        const { fs, filePath } = await this.node();
        let content: string;
        try {
            content = await fs.readFile(filePath, "utf-8");
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
            throw e;
        }
        try {
            const parsed: unknown = JSON.parse(content);
            // An array, a primitive or `null` parses but is not a key/value store: reading a
            // key off it yields `undefined` and writing one back would serialize a shape no
            // load path accepts. Treat it exactly as unparseable rather than half-using it.
            if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
                throw new Error("storage root is not a JSON object");
            }
            return parsed as Record<string, unknown>;
        } catch {
            // A corrupted file (mid-write crash, external tampering, partial
            // truncation) must not propagate as a SyntaxError that crashes
            // session bootstrap. Treat the store as empty; downstream schema
            // validation in NoteStorageAdapter still rejects malformed shapes.
            //
            // "Empty" is only a safe answer once the existing bytes are out of the way:
            // `set`/`delete` write back exactly what this returns, so the next write would
            // rename a one-key store over a file that still holds every record. Move it
            // aside first, under a name this service never reads, so the records survive
            // for recovery and this read genuinely finds nothing.
            await this.setAsideUnparseableStore();
            return {};
        }
    }

    /**
     * Renames the unparseable store to a sibling that will never be read back.
     *
     * The name carries a timestamp and a random id so two recoveries cannot overwrite
     * each other: a fixed `.corrupt` suffix would make the second unparseable store
     * destroy the first one's contents, which is the same loss this exists to prevent.
     *
     * Failing to move the file is reported rather than absorbed. With the file still in
     * place, returning an empty store is precisely what erases it.
     *
     * @throws {UnreadableStorageFile} When the file cannot be moved aside.
     */
    private async setAsideUnparseableStore(): Promise<void> {
        const { fs, crypto, filePath } = await this.node();
        try {
            await fs.rename(filePath, `${filePath}.corrupt-${Date.now()}-${crypto.randomUUID()}`);
        } catch (error) {
            // Already gone: something else preserved or removed it, so the empty answer
            // this read is about to give is accurate and nothing is at risk.
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
            throw new UnreadableStorageFile(
                filePath,
                error instanceof Error ? error.message : String(error),
            );
        }
    }

    private async writeStore(store: Record<string, unknown>): Promise<void> {
        const { fs, path, filePath, tmpPath } = await this.node();
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(tmpPath, JSON.stringify(store), "utf-8");
        await fs.rename(tmpPath, filePath);
    }

    /** Lazily loads the Node built-ins (see the class doc) and resolves this store's paths. */
    private async node() {
        const [crypto, fs, path] = await Promise.all([
            import(/* webpackIgnore: true */ "node:crypto"),
            import(/* webpackIgnore: true */ "node:fs/promises"),
            import(/* webpackIgnore: true */ "node:path"),
        ]);
        const filePath = path.join(this.dirPath, `${this.filename}.json`);
        return { crypto, fs, path, filePath, tmpPath: `${filePath}.tmp` };
    }
}
