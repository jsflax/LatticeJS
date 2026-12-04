// Principal-scoped OPFS naming, 401/sign-out wipe, and warm-scope LRU eviction
// for LatticeJS 2.0 (Sync v2).
import type {
    EvictScopeResult,
    PrincipalStoreKey,
    ScopeStatus,
    WarmScopeLRUOptions,
    WipeStorageResult,
} from './types';

export const DEFAULT_WARM_SCOPE_LRU_BUDGET = 8;
export const OPFS_SNAPSHOT_DIR = 'lattice-snapshots';

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

function validatePrincipalSegment(label: string, value: string): string {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('..') || !SAFE_SEGMENT.test(trimmed)) {
        throw new RangeError(
            `Invalid ${label} for principal-scoped OPFS store: must match ${SAFE_SEGMENT.source} without path traversal.`
        );
    }
    return trimmed;
}

/**
 * Derive a strictly principal- and workspace-scoped SQLite store path:
 * `orbital-v2-${principalId}-${workspaceId}.sqlite` (or custom prefix).
 * Rejects empty segments or path traversal characters so distinct principals
 * can never alias the same OPFS snapshot file.
 */
export function principalScopedStorePath(key: PrincipalStoreKey): string {
    const prefix = validatePrincipalSegment('prefix', key.prefix ?? 'orbital-v2');
    const principalId = validatePrincipalSegment('principalId', key.principalId);
    const workspaceId = validatePrincipalSegment('workspaceId', key.workspaceId);
    return `${prefix}-${principalId}-${workspaceId}.sqlite`;
}

/**
 * Canonical OPFS snapshot filename inside `lattice-snapshots/`.
 * Shared between save/restore and wipe so 401/sign-out cleanup always hits
 * the exact same entry.
 */
export function opfsSnapshotFileName(path: string): string {
    return path.replace(/[^a-z0-9._-]/gi, '_');
}

/**
 * Wipe a principal-scoped (or arbitrary path) store from both OPFS and
 * Emscripten MEMFS (`.sqlite`, `-wal`, `-shm`). Safe to call on 401/sign-out
 * even when OPFS is unavailable or the snapshot does not exist.
 */
export async function wipePrincipalStorage(
    pathOrKey: string | PrincipalStoreKey,
    options?: {
        wasmFS?: {
            analyzePath?(p: string): { exists: boolean };
            unlink?(p: string): void;
        } | null;
        storage?: { getDirectory?(): Promise<FileSystemDirectoryHandle> } | null;
    }
): Promise<WipeStorageResult> {
    const path = typeof pathOrKey === 'string' ? pathOrKey : principalScopedStorePath(pathOrKey);
    const safeName = opfsSnapshotFileName(path);
    let opfsDeleted = false;
    let memfsDeleted = false;

    const storage = options?.storage !== undefined
        ? options.storage
        : (typeof navigator !== 'undefined' ? navigator?.storage : undefined);

    if (storage?.getDirectory) {
        try {
            const root = await storage.getDirectory();
            const dir = await root.getDirectoryHandle(OPFS_SNAPSHOT_DIR, { create: false });
            for (const candidate of [safeName, `${safeName}-wal`, `${safeName}-shm`]) {
                try {
                    await dir.removeEntry(candidate);
                    if (candidate === safeName) opfsDeleted = true;
                } catch {
                    // Entry may not exist; continue removing companions.
                }
            }
        } catch {
            // Snapshot directory does not exist or OPFS is unavailable.
        }
    }

    const fs = options?.wasmFS;
    if (fs?.unlink) {
        for (const candidate of [path, `${path}-wal`, `${path}-shm`]) {
            try {
                const exists = fs.analyzePath ? !!fs.analyzePath(candidate)?.exists : true;
                if (exists) {
                    fs.unlink(candidate);
                    if (candidate === path) memfsDeleted = true;
                }
            } catch {
                // Best-effort cleanup of absent files.
            }
        }
    }

    return Object.freeze({ path, opfsDeleted, memfsDeleted });
}

/**
 * Remove all OPFS snapshot files in `lattice-snapshots/` (optionally filtered
 * by filename prefix, e.g. `orbital-v2-user123-`). Useful on full sign-out.
 */
export async function wipeAllOPFSSnapshots(
    prefix?: string,
    options?: {
        storage?: { getDirectory?(): Promise<FileSystemDirectoryHandle> } | null;
    }
): Promise<number> {
    const storage = options?.storage !== undefined
        ? options.storage
        : (typeof navigator !== 'undefined' ? navigator?.storage : undefined);
    if (!storage?.getDirectory) return 0;

    let removed = 0;
    try {
        const root = await storage.getDirectory();
        const dir = await root.getDirectoryHandle(OPFS_SNAPSHOT_DIR, { create: false });
        const entries = (dir as unknown as {
            keys?: () => AsyncIterable<string>;
            entries?: () => AsyncIterable<[string, FileSystemHandle]>;
        });
        const names: string[] = [];
        if (typeof entries.keys === 'function') {
            for await (const name of entries.keys()) {
                names.push(name);
            }
        } else if (typeof entries.entries === 'function') {
            for await (const [name] of entries.entries()) {
                names.push(name);
            }
        }
        for (const name of names) {
            if (prefix && !name.startsWith(prefix)) continue;
            try {
                await dir.removeEntry(name);
                removed++;
            } catch {
                // Ignore concurrent removal errors.
            }
        }
    } catch {
        return 0;
    }
    return removed;
}

/**
 * Automatic warm-scope LRU manager for single-store flattened Sync v2 clients.
 *
 * Keeps at most `maxUnpinnedScopes` (default: 8) unpinned scopes warm locally,
 * automatically evicting the least-recently-used unpinned scope(s) via the
 * supplied eviction callback (`EVICT != DELETE`) so periodic OPFS snapshots
 * remain compact (`< 5-8 MB`) even across 50+ visited rooms.
 */
export class WarmScopeLRU {
    private readonly maxUnpinned: number;
    private readonly pinned = new Set<string>();
    /** Insertion-ordered map: oldest (LRU) first, newest (MRU) last. */
    private readonly unpinned = new Map<string, number>();
    private readonly evictor: (scopeKey: string) => EvictScopeResult | void;
    private readonly onEvictNotify?: (scopeKey: string, result?: EvictScopeResult) => void;
    private clockSeq = 0;

    constructor(
        evictor: (scopeKey: string) => EvictScopeResult | void,
        options: WarmScopeLRUOptions = {}
    ) {
        const budget = options.maxUnpinnedScopes ?? DEFAULT_WARM_SCOPE_LRU_BUDGET;
        if (!Number.isInteger(budget) || budget < 0) {
            throw new RangeError('WarmScopeLRU maxUnpinnedScopes must be a non-negative integer.');
        }
        this.maxUnpinned = budget;
        this.evictor = evictor;
        this.onEvictNotify = options.onEvict;
        if (options.pinnedScopes) {
            for (const key of options.pinnedScopes) {
                if (key) this.pinned.add(key);
            }
        }
    }

    get budget(): number {
        return this.maxUnpinned;
    }

    get unpinnedCount(): number {
        return this.unpinned.size;
    }

    get pinnedScopes(): string[] {
        return [...this.pinned];
    }

    /** Returns currently tracked unpinned warm scopes ordered LRU -> MRU. */
    get warmUnpinnedScopes(): string[] {
        return [...this.unpinned.keys()];
    }

    isPinned(scopeKey: string): boolean {
        return this.pinned.has(scopeKey);
    }

    /**
     * Hydrate LRU recency from persisted `_lattice_scopes` statuses on reopen
     * without triggering eviction yet (call `enforceBudget()` if desired).
     */
    seed(statuses: ScopeStatus[]): void {
        const sorted = [...statuses].sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
        for (const st of sorted) {
            if (!st.scopeKey) continue;
            if (st.pinned || this.pinned.has(st.scopeKey)) {
                this.pinned.add(st.scopeKey);
                this.unpinned.delete(st.scopeKey);
                continue;
            }
            if (st.state !== 'unsubscribed' || st.watermarkSeq > 0) {
                this.unpinned.delete(st.scopeKey);
                this.unpinned.set(st.scopeKey, ++this.clockSeq);
            }
        }
    }

    /** Pin a scope so it is exempt from automatic LRU eviction. */
    pin(scopeKey: string): void {
        if (!scopeKey) return;
        this.pinned.add(scopeKey);
        this.unpinned.delete(scopeKey);
    }

    /** Unpin a scope and place it at MRU, enforcing the unpinned budget. */
    unpin(scopeKey: string): string[] {
        if (!scopeKey) return [];
        this.pinned.delete(scopeKey);
        this.unpinned.delete(scopeKey);
        this.unpinned.set(scopeKey, ++this.clockSeq);
        return this.enforceBudget(scopeKey);
    }

    /**
     * Mark `scopeKey` as most-recently used and evict the oldest unpinned
     * scope(s) if the warm unpinned count exceeds `budget`.
     * Never evicts `scopeKey` itself during its own `touch()`.
     */
    touch(scopeKey: string): string[] {
        if (!scopeKey) return [];
        if (this.pinned.has(scopeKey)) return [];
        this.unpinned.delete(scopeKey);
        this.unpinned.set(scopeKey, ++this.clockSeq);
        return this.enforceBudget(scopeKey);
    }

    /** Remove a scope from tracking (e.g. after manual `evict(scopeKey)`). */
    forget(scopeKey: string): void {
        this.unpinned.delete(scopeKey);
    }

    /** Evict least-recently-used unpinned scopes until `unpinnedCount <= budget`. */
    enforceBudget(protectScopeKey?: string): string[] {
        const evicted: string[] = [];
        for (const candidate of [...this.unpinned.keys()]) {
            if (this.unpinned.size <= this.maxUnpinned) break;
            if (candidate === protectScopeKey) continue;
            if (this.pinned.has(candidate)) {
                this.unpinned.delete(candidate);
                continue;
            }
            this.unpinned.delete(candidate);
            const res = this.evictor(candidate);
            evicted.push(candidate);
            this.onEvictNotify?.(candidate, res || undefined);
        }
        return evicted;
    }
}
