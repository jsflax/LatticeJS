// ScopedLattice - lightweight scope-bound view over a shared flattened Lattice store
import type {
    CollectionChange,
    EphemeralDelta,
    EvictScopeResult,
    LatticeObject,
    LatticeWasm,
    ModelConstructor,
    ScopeStatus,
} from './types';
import { getTableName, isModel } from './decorators';
import { DYNAMIC_OBJECT, LATTICE_REF } from './storage';
import { Results } from './results';

export interface ScopedLatticeParent {
    readonly _wasmDb: LatticeWasm;
    _assertOpen(): void;
    _touchScope(scopeKey: string): void;
    _hydrateFromData<T>(modelClass: ModelConstructor<T>, data: Record<string, unknown>): T;
    _observeWhileOpen(register: (active: () => boolean) => () => void): () => void;
    subscribe(scopes: string[]): boolean;
    unsubscribe(scopes: string[]): boolean;
    evict(scopeKey: string): EvictScopeResult;
    setScopePinned(scopeKey: string, pinned: boolean): boolean;
    getScopeStatus(scopeKey: string): ScopeStatus;
    sendEphemeral(scopeKey: string, streamId: string, seq: number, payload: Uint8Array | string): boolean;
    onEphemeralDelta(callback: (delta: EphemeralDelta) => void): () => void;
}

/**
 * Scope-bound view returned by `lattice.scoped(scopeKey)`.
 *
 * All writes stamp `scopeKey` automatically and all reads/counts/FTS/kNN/observers
 * filter strictly to `scopeKey`, sharing the single underlying SQLite store and
 * multiplexed Sync v2 WebSocket.
 */
export class ScopedLattice {
    readonly scopeKey: string;
    private readonly parent: ScopedLatticeParent;

    constructor(parent: ScopedLatticeParent, scopeKey: string) {
        if (!scopeKey || typeof scopeKey !== 'string') {
            throw new RangeError('ScopedLattice requires a non-empty scopeKey.');
        }
        this.parent = parent;
        this.scopeKey = scopeKey;
    }

    /** Add a model instance stamped with this view's `scopeKey`. */
    async add<T extends LatticeObject>(instance: T): Promise<T> {
        this.parent._assertOpen();
        this.parent._touchScope(this.scopeKey);
        const modelClass = instance.constructor as ModelConstructor;
        if (!isModel(modelClass)) {
            throw new Error(`${modelClass.name} is not a @model`);
        }
        const tableName = getTableName(modelClass);
        const dynObj = (instance as any)[DYNAMIC_OBJECT];
        if (!dynObj || !dynObj.isValid()) {
            throw new Error(`${modelClass.name} has no C++ backing - was WASM loaded before creating this object?`);
        }
        const db = this.parent._wasmDb;
        if (typeof db.addObjectInScope !== 'function') {
            throw new Error('Scoped writes require a LatticeJS 2.0 (LatticeCore 4.0) WASM build.');
        }
        db.addObjectInScope(tableName, dynObj, this.scopeKey);
        (instance as any)[LATTICE_REF] = this.parent;
        return instance;
    }

    /** Add multiple model instances in one transaction stamped with `scopeKey`. */
    async addAll<T extends LatticeObject>(instances: T[]): Promise<T[]> {
        if (instances.length === 0) return [];
        this.parent._assertOpen();
        this.parent._touchScope(this.scopeKey);
        const db = this.parent._wasmDb;
        if (typeof db.addObjectInScope !== 'function') {
            throw new Error('Scoped writes require a LatticeJS 2.0 (LatticeCore 4.0) WASM build.');
        }
        const entries: Array<{ instance: T; tableName: string; dynObj: any }> = [];
        for (const instance of instances) {
            const modelClass = instance.constructor as ModelConstructor;
            if (!isModel(modelClass)) {
                throw new Error(`${modelClass.name} is not a @model`);
            }
            const dynObj = (instance as any)[DYNAMIC_OBJECT];
            if (!dynObj || !dynObj.isValid()) {
                throw new Error(`${modelClass.name} has no C++ backing`);
            }
            entries.push({ instance, tableName: getTableName(modelClass), dynObj });
        }
        const useTransaction = typeof db.beginWrite === 'function' && typeof db.commitWrite === 'function';
        if (useTransaction) {
            db.beginWrite();
        }
        try {
            for (const { tableName, dynObj } of entries) {
                db.addObjectInScope(tableName, dynObj, this.scopeKey);
            }
            if (useTransaction) {
                db.commitWrite();
            }
        } catch (err) {
            if (useTransaction && typeof db.rollbackWrite === 'function') {
                try { db.rollbackWrite(); } catch { /* ignore rollback errors */ }
            }
            throw err;
        }
        for (const { instance } of entries) {
            (instance as any)[LATTICE_REF] = this.parent;
        }
        return instances;
    }

    /** Live query results automatically filtered to `this.scopeKey`. */
    objects<T>(
        modelClass: ModelConstructor<T>,
        options?: { where?: string; orderBy?: string }
    ): Results<T> {
        this.parent._assertOpen();
        this.parent._touchScope(this.scopeKey);
        return new Results(
            this.parent._wasmDb,
            modelClass,
            (data) => this.parent._hydrateFromData(modelClass, data),
            { ...options, scopeKey: this.scopeKey }
        );
    }

    /** Convenience snapshot query scoped to `this.scopeKey`. */
    async objectsArray<T>(
        modelClass: ModelConstructor<T>,
        options?: { where?: string; orderBy?: string; limit?: number; offset?: number }
    ): Promise<T[]> {
        this.parent._assertOpen();
        this.parent._touchScope(this.scopeKey);
        const tableName = getTableName(modelClass);
        const db = this.parent._wasmDb;
        const data = typeof db.objectsInScope === 'function'
            ? db.objectsInScope(
                tableName,
                this.scopeKey,
                options?.where ?? null,
                options?.orderBy ?? null,
                options?.limit ?? null,
                options?.offset ?? null,
                null,
                null
            )
            : db.objects(
                tableName,
                combineScopeWhere(this.scopeKey, options?.where ?? null),
                options?.orderBy ?? null,
                options?.limit ?? null,
                options?.offset ?? null,
                null,
                null
            );
        return data.map((d: Record<string, any>) => this.parent._hydrateFromData(modelClass, d));
    }

    /** Count rows in `table` belonging to `this.scopeKey`. */
    async count<T>(modelClass: ModelConstructor<T>, where?: string): Promise<number> {
        this.parent._assertOpen();
        this.parent._touchScope(this.scopeKey);
        const tableName = getTableName(modelClass);
        const db = this.parent._wasmDb;
        const count = typeof db.countInScope === 'function'
            ? db.countInScope(tableName, this.scopeKey, where ?? null, null, null)
            : db.count(tableName, combineScopeWhere(this.scopeKey, where ?? null));
        return typeof count === 'bigint' ? Number(count) : count;
    }

    /** Find by primary key only if the row belongs to `this.scopeKey`. */
    async find<T>(modelClass: ModelConstructor<T>, id: number): Promise<T | null> {
        this.parent._assertOpen();
        this.parent._touchScope(this.scopeKey);
        const numId = typeof id === 'bigint' ? Number(id) : id;
        const rows = await this.objectsArray(modelClass, { where: `id = ${Math.trunc(numId)}`, limit: 1 });
        return rows.length > 0 ? rows[0] : null;
    }

    /** Find by globalId only if the row belongs to `this.scopeKey`. */
    async findByGlobalId<T>(modelClass: ModelConstructor<T>, globalId: string): Promise<T | null> {
        this.parent._assertOpen();
        this.parent._touchScope(this.scopeKey);
        const escaped = globalId.replace(/'/g, "''");
        const rows = await this.objectsArray(modelClass, { where: `globalId = '${escaped}'`, limit: 1 });
        return rows.length > 0 ? rows[0] : null;
    }

    /** Remove a row by primary key only if it belongs to `this.scopeKey`. */
    async remove<T>(modelClass: ModelConstructor<T>, id: number): Promise<boolean> {
        this.parent._assertOpen();
        this.parent._touchScope(this.scopeKey);
        const numId = typeof id === 'bigint' ? Number(id) : id;
        const matched = await this.count(modelClass, `id = ${Math.trunc(numId)}`);
        if (matched === 0) return false;
        const tableName = getTableName(modelClass);
        return this.parent._wasmDb.remove(tableName, numId);
    }

    /** Observe table changes filtered strictly to `this.scopeKey`. */
    observeTable<T>(
        modelClass: ModelConstructor<T>,
        callback: (change: CollectionChange) => void
    ): () => void {
        const tableName = getTableName(modelClass);
        const db = this.parent._wasmDb;
        if (typeof db.observeTableInScope !== 'function' || typeof db.removeScopedTableObserver !== 'function') {
            throw new Error('Scoped table observation requires a LatticeJS 2.0 (LatticeCore 4.0) WASM build.');
        }
        return this.parent._observeWhileOpen(active => {
            const observerId = db.observeTableInScope!(this.scopeKey, tableName, change => {
                if (active()) callback(change);
            });
            return () => db.removeScopedTableObserver!(observerId);
        });
    }

    subscribe(): boolean {
        return this.parent.subscribe([this.scopeKey]);
    }

    unsubscribe(): boolean {
        return this.parent.unsubscribe([this.scopeKey]);
    }

    /** Outbox-suppressed local eviction (`EVICT != DELETE`). */
    evict(): EvictScopeResult {
        return this.parent.evict(this.scopeKey);
    }

    setPinned(pinned: boolean): boolean {
        return this.parent.setScopePinned(this.scopeKey, pinned);
    }

    status(): ScopeStatus {
        return this.parent.getScopeStatus(this.scopeKey);
    }

    /** Send an unlogged EPHEMERAL_DELTA on this scope (e.g. 20 Hz LLM token stream). */
    sendEphemeral(streamId: string, seq: number, payload: Uint8Array | string): boolean {
        return this.parent.sendEphemeral(this.scopeKey, streamId, seq, payload);
    }

    /** Observe inbound EPHEMERAL_DELTA frames for this scope only. */
    onEphemeralDelta(callback: (delta: EphemeralDelta) => void): () => void {
        return this.parent.onEphemeralDelta(delta => {
            if (delta.scopeKey === this.scopeKey) callback(delta);
        });
    }
}

function combineScopeWhere(scopeKey: string, userWhere: string | null): string {
    const escaped = scopeKey.replace(/'/g, "''");
    const base = `scopeKey = '${escaped}'`;
    return userWhere && userWhere.length > 0 ? `${base} AND (${userWhere})` : base;
}
