import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
    WarmScopeLRU,
    DEFAULT_WARM_SCOPE_LRU_BUDGET,
    principalScopedStorePath,
    opfsSnapshotFileName,
    wipePrincipalStorage,
    wipeAllOPFSSnapshots,
    OPFS_SNAPSHOT_DIR,
} from '../src/opfs-lru';
import type { ScopeStatus, EvictScopeResult } from '../src/types';

function makeMockOPFS(initialFiles: Record<string, Uint8Array> = {}) {
    const files = new Map<string, Uint8Array>(Object.entries(initialFiles));
    const dirHandle = {
        async getFileHandle(name: string, opts?: { create?: boolean }) {
            if (!files.has(name)) {
                if (!opts?.create) throw new DOMException('NotFoundError');
                files.set(name, new Uint8Array(0));
            }
            return {
                async getFile() {
                    const data = files.get(name) ?? new Uint8Array(0);
                    return { async arrayBuffer() { return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength); } };
                },
                async createWritable() {
                    let pending = new Uint8Array(0);
                    return {
                        async write(buf: ArrayBuffer | Uint8Array) {
                            pending = buf instanceof Uint8Array ? new Uint8Array(buf) : new Uint8Array(buf);
                        },
                        async close() {
                            files.set(name, pending);
                        },
                    };
                },
            };
        },
        async removeEntry(name: string) {
            if (!files.has(name)) throw new DOMException('NotFoundError');
            files.delete(name);
        },
        async *keys() {
            for (const key of files.keys()) yield key;
        },
    };
    const rootHandle = {
        async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
            if (name !== OPFS_SNAPSHOT_DIR) throw new DOMException('NotFoundError');
            if (!opts?.create && files.size === 0) throw new DOMException('NotFoundError');
            return dirHandle;
        },
    };
    return {
        files,
        storage: {
            async getDirectory() {
                return rootHandle as unknown as FileSystemDirectoryHandle;
            },
        },
    };
}

describe('Principal-scoped OPFS naming and 401/sign-out wipe', () => {
    it('derives strict orbital-v2-<principal>-<workspace>.sqlite store paths', () => {
        expect(principalScopedStorePath({ principalId: 'usr_abc123', workspaceId: 'ws-42' }))
            .toBe('orbital-v2-usr_abc123-ws-42.sqlite');
        expect(principalScopedStorePath({ principalId: 'u1', workspaceId: 'w1', prefix: 'engram-v2' }))
            .toBe('engram-v2-u1-w1.sqlite');
    });

    it('rejects empty segments and path traversal attempts', () => {
        expect(() => principalScopedStorePath({ principalId: '', workspaceId: 'ws1' })).toThrow(RangeError);
        expect(() => principalScopedStorePath({ principalId: '../admin', workspaceId: 'ws1' })).toThrow(RangeError);
        expect(() => principalScopedStorePath({ principalId: 'user/1', workspaceId: 'ws1' })).toThrow(RangeError);
        expect(() => principalScopedStorePath({ principalId: 'user', workspaceId: '..' })).toThrow(RangeError);
        expect(() => principalScopedStorePath({ principalId: 'user', workspaceId: 'ws 1' })).toThrow(RangeError);
    });

    it('wipes both OPFS snapshot and MEMFS files (including WAL/SHM) on 401/sign-out', async () => {
        const key = { principalId: 'user-7', workspaceId: 'ws-99' };
        const storePath = principalScopedStorePath(key);
        const safeName = opfsSnapshotFileName(storePath);
        const opfs = makeMockOPFS({
            [safeName]: new Uint8Array([1, 2, 3]),
            [`${safeName}-wal`]: new Uint8Array([4]),
            'orbital-v2-other-ws-99.sqlite': new Uint8Array([9]),
        });
        const memfs = new Set([storePath, `${storePath}-wal`, `${storePath}-shm`]);
        const wasmFS = {
            analyzePath: (p: string) => ({ exists: memfs.has(p) }),
            unlink: (p: string) => { memfs.delete(p); },
        };

        const res = await wipePrincipalStorage(key, { storage: opfs.storage, wasmFS });
        expect(res).toEqual({ path: storePath, opfsDeleted: true, memfsDeleted: true });
        expect(opfs.files.has(safeName)).toBe(false);
        expect(opfs.files.has(`${safeName}-wal`)).toBe(false);
        // Other principal's store remains untouched.
        expect(opfs.files.has('orbital-v2-other-ws-99.sqlite')).toBe(true);
        expect(memfs.size).toBe(0);
    });

    it('wipeAllOPFSSnapshots clears all or prefix-matched snapshots', async () => {
        const opfs = makeMockOPFS({
            'orbital-v2-u1-w1.sqlite': new Uint8Array([1]),
            'orbital-v2-u1-w2.sqlite': new Uint8Array([2]),
            'orbital-v2-u2-w1.sqlite': new Uint8Array([3]),
        });
        expect(await wipeAllOPFSSnapshots('orbital-v2-u1-', { storage: opfs.storage })).toBe(2);
        expect([...opfs.files.keys()]).toEqual(['orbital-v2-u2-w1.sqlite']);
        expect(await wipeAllOPFSSnapshots(undefined, { storage: opfs.storage })).toBe(1);
        expect(opfs.files.size).toBe(0);
    });
});

describe('WarmScopeLRU (default 8-room budget)', () => {
    const zeroResult: EvictScopeResult = {
        modelRowsDeleted: 10,
        linkRowsDeleted: 2,
        unionRowsDeleted: 0,
        geoListRowsDeleted: 0,
        vecRowsDeleted: 0,
        hlcRowsDeleted: 10,
    };

    it('retains pinned scopes and caps unpinned warm rooms at 8 across 50 room visits', () => {
        const evicted: string[] = [];
        const lru = new WarmScopeLRU(scope => { evicted.push(scope); return zeroResult; }, {
            pinnedScopes: ['catalog', 'fleet'],
        });
        expect(lru.budget).toBe(DEFAULT_WARM_SCOPE_LRU_BUDGET);
        expect(DEFAULT_WARM_SCOPE_LRU_BUDGET).toBe(8);

        for (let i = 1; i <= 50; i++) {
            lru.touch(`room:${i}`);
            // Touch pinned scopes repeatedly — they must never count against the 8-room budget.
            lru.touch('catalog');
            lru.touch('fleet');
            expect(lru.unpinnedCount).toBeLessThanOrEqual(8);
        }

        expect(evicted.length).toBe(42);
        expect(evicted.slice(0, 3)).toEqual(['room:1', 'room:2', 'room:3']);
        expect(evicted.includes('catalog')).toBe(false);
        expect(evicted.includes('fleet')).toBe(false);
        expect(lru.warmUnpinnedScopes).toEqual([
            'room:43', 'room:44', 'room:45', 'room:46',
            'room:47', 'room:48', 'room:49', 'room:50',
        ]);
    });

    it('promotes recently touched rooms so cold rooms evict first', () => {
        const evicted: string[] = [];
        const lru = new WarmScopeLRU(scope => { evicted.push(scope); }, { maxUnpinnedScopes: 3 });
        lru.touch('room:a');
        lru.touch('room:b');
        lru.touch('room:c');
        // Refresh room:a so room:b becomes the oldest.
        lru.touch('room:a');
        lru.touch('room:d');
        expect(evicted).toEqual(['room:b']);
        expect(lru.warmUnpinnedScopes).toEqual(['room:c', 'room:a', 'room:d']);
    });

    it('hydrates recency from persisted _lattice_scopes and enforces budget on unpin', () => {
        const evicted: string[] = [];
        const lru = new WarmScopeLRU(scope => { evicted.push(scope); }, { maxUnpinnedScopes: 2 });
        const statuses: ScopeStatus[] = [
            { scopeKey: 'room:2', watermarkSeq: 5, state: 'active', lastAccessedAt: 200, pinned: false },
            { scopeKey: 'room:1', watermarkSeq: 3, state: 'active', lastAccessedAt: 100, pinned: false },
            { scopeKey: 'catalog', watermarkSeq: 9, state: 'active', lastAccessedAt: 50, pinned: true },
        ];
        lru.seed(statuses);
        expect(lru.isPinned('catalog')).toBe(true);
        expect(lru.warmUnpinnedScopes).toEqual(['room:1', 'room:2']);

        // Unpinning catalog puts it at MRU and evicts oldest unpinned (room:1).
        const newlyEvicted = lru.unpin('catalog');
        expect(newlyEvicted).toEqual(['room:1']);
        expect(evicted).toEqual(['room:1']);
        expect(lru.warmUnpinnedScopes).toEqual(['room:2', 'catalog']);
    });
});

describe('Lattice 2.0 Sync v2, ScopedLattice, and 401 wipeAndClose integration', () => {
    const originalNavigator = globalThis.navigator;
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;

    beforeEach(() => {
        vi.resetModules();
    });

    afterEach(() => {
        Object.defineProperty(globalThis, 'navigator', { value: originalNavigator, configurable: true, writable: true });
        Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true, writable: true });
        Object.defineProperty(globalThis, 'document', { value: originalDocument, configurable: true, writable: true });
        vi.restoreAllMocks();
    });

    function createMockSyncV2Wasm(memfs: Map<string, Uint8Array>) {
        const openV2Calls: any[] = [];
        const enabledConfigs: any[] = [];
        const subscribed: string[][] = [];
        const unsubscribed: string[][] = [];
        const evicted: string[] = [];
        const ephemeralSent: any[] = [];
        const authRefreshes: any[] = [];
        const rows = new Map<string, { id: number; globalId: string; scopeKey: string; text: string }[]>();
        let nextId = 1;
        let ephemeralCb: ((d: any) => void) | null = null;
        let rollbacks = 0;
        let begins = 0;
        let commits = 0;
        let failOnText: string | null = null;

        class MockDynamicObject {
            values: Record<string, any> = {};
            isValid() { return true; }
            getInt(k: string) { return this.values[k] ?? 0; }
            setInt(k: string, v: number) { this.values[k] = v; }
            getString(k: string) { return this.values[k] ?? ''; }
            setString(k: string, v: string) { this.values[k] = v; }
            getDouble(k: string) { return this.values[k] ?? 0; }
            setDouble(k: string, v: number) { this.values[k] = v; }
            getBool(k: string) { return Boolean(this.values[k]); }
            setBool(k: string, v: boolean) { this.values[k] = v; }
            hasValue(k: string) { return this.values[k] !== undefined && this.values[k] !== null; }
            setNil(k: string) { this.values[k] = null; }
        }

        class MockLattice {
            path: string;
            constructor(path: string, _schemas: any) {
                this.path = path;
                if (path !== ':memory:') memfs.set(path, new Uint8Array([1, 2, 3, 4]));
            }
            static openV2(path: string, schemas: any, options: any) {
                openV2Calls.push({ path, options });
                return new MockLattice(path, schemas);
            }
            enableSyncV2(cfg: any) { enabledConfigs.push(cfg); return true; }
            disableSyncV2() {}
            syncV2State() { return 'ready' as const; }
            isSyncV2Connected() { return true; }
            syncV2Subscribe(keys: string[]) { subscribed.push(keys); return true; }
            syncV2Unsubscribe(keys: string[]) { unsubscribed.push(keys); return true; }
            syncV2RefreshAuth(mode: number, tok: string) { authRefreshes.push({ mode, tok }); return true; }
            syncV2SendEphemeral(scopeKey: string, streamId: string, seq: number, payload: any) {
                ephemeralSent.push({ scopeKey, streamId, seq, payload });
                return true;
            }
            syncV2ObserveEphemeral(cb: (d: any) => void) { ephemeralCb = cb; return 1; }
            syncV2RemoveEphemeralObserver() { ephemeralCb = null; }
            syncV2ListScopes() { return []; }
            syncV2GetScopeStatus(scopeKey: string): ScopeStatus {
                return { scopeKey, watermarkSeq: 7, state: 'active', lastAccessedAt: 100, pinned: false };
            }
            syncV2SetScopePinned() { return true; }
            touchScope() {}
            evictScope(scopeKey: string): EvictScopeResult {
                evicted.push(scopeKey);
                let deleted = 0;
                for (const [tbl, list] of rows) {
                    const before = list.length;
                    rows.set(tbl, list.filter(r => r.scopeKey !== scopeKey));
                    deleted += before - (rows.get(tbl)?.length ?? 0);
                }
                return {
                    modelRowsDeleted: deleted,
                    linkRowsDeleted: 0,
                    unionRowsDeleted: 0,
                    geoListRowsDeleted: 0,
                    vecRowsDeleted: 0,
                    hlcRowsDeleted: deleted,
                };
            }
            addObjectInScope(table: string, dynObj: MockDynamicObject, scopeKey: string) {
                const text = dynObj.getString('text');
                if (failOnText && text === failOnText) {
                    throw new Error(`Forced addObjectInScope failure for ${text}`);
                }
                const id = nextId++;
                const globalId = `gid-${id}`;
                dynObj.setInt('id', id);
                dynObj.setString('globalId', globalId);
                const list = rows.get(table) ?? [];
                list.push({ id, globalId, scopeKey, text });
                rows.set(table, list);
                return dynObj;
            }
            addBulkInScope() {
                throw new Error('ScopedLattice.addAll must use addObjectInScope (not addBulkInScope) for DynamicObject instances');
            }
            objectsInScope(table: string, scopeKey: string, where: string | null) {
                let list = (rows.get(table) ?? []).filter(r => r.scopeKey === scopeKey);
                if (where && where.startsWith('id = ')) {
                    const target = Number(where.slice(5));
                    list = list.filter(r => r.id === target);
                }
                return list.map(r => ({ id: r.id, globalId: r.globalId, text: r.text }));
            }
            countInScope(table: string, scopeKey: string, where: string | null) {
                return this.objectsInScope(table, scopeKey, where).length;
            }
            findObject(table: string, id: number) {
                const hit = (rows.get(table) ?? []).find(r => r.id === id);
                if (!hit) return null;
                const d = new MockDynamicObject();
                d.setInt('id', hit.id);
                d.setString('globalId', hit.globalId);
                d.setString('text', hit.text);
                return d;
            }
            remove(table: string, id: number) {
                const list = rows.get(table) ?? [];
                const next = list.filter(r => r.id !== id);
                rows.set(table, next);
                return next.length < list.length;
            }
            observeTable() { return 1; }
            removeTableObserver() {}
            observeTableInScope() { return 2; }
            removeScopedTableObserver() {}
            beginWrite() { begins++; }
            commitWrite() { commits++; }
            rollbackWrite() { rollbacks++; }
            walCheckpoint() {}
            getSyncSocket() { return null; }
            watchSyncSocket() { return 1; }
            unwatchSyncSocket() {}
            prepareClose() { return 'exclusive' as const; }
            requestSyncUpload() {}
            getPendingSyncUploadCount() { return 0; }
            getPendingSyncV2OutboxCount() { return 0; }
            releaseStorage() { return 'closed' as const; }
            delete() {}
        }

        const mod = {
            Lattice: MockLattice,
            createDynamicObject: () => new MockDynamicObject(),
            FS: {
                analyzePath: (p: string) => ({ exists: memfs.has(p) }),
                readFile: (p: string) => memfs.get(p) ?? new Uint8Array(0),
                writeFile: (p: string, data: Uint8Array) => { memfs.set(p, new Uint8Array(data)); },
                unlink: (p: string) => { memfs.delete(p); },
            },
        };
        return {
            mod,
            openV2Calls,
            enabledConfigs,
            subscribed,
            unsubscribed,
            evicted,
            ephemeralSent,
            authRefreshes,
            getRollbacks: () => rollbacks,
            getBegins: () => begins,
            getCommits: () => commits,
            setFailOnText: (t: string | null) => { failOnText = t; },
            emitEphemeral: (d: any) => ephemeralCb?.(d),
        };
    }

    it('defaults to localHistory=none on syncV2, isolates ScopedLattice, enforces 8-room LRU, and wipes OPFS on 401', async () => {
        const memfs = new Map<string, Uint8Array>();
        const opfs = makeMockOPFS();
        Object.defineProperty(globalThis, 'navigator', { value: { storage: opfs.storage }, configurable: true, writable: true });
        Object.defineProperty(globalThis, 'window', { value: { addEventListener() {}, removeEventListener() {} }, configurable: true, writable: true });
        Object.defineProperty(globalThis, 'document', { value: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }, configurable: true, writable: true });

        const harness = createMockSyncV2Wasm(memfs);
        vi.doMock('../wasm/build/lattice.js?url', () => ({ default: 'mock-wasm-v2' }));
        vi.doMock('../wasm/build/lattice.wasm?url', () => ({ default: 'mock-wasm-v2.wasm' }));
        vi.doMock('mock-wasm-v2', () => ({ default: async () => harness.mod }));

        const { Lattice, model } = await import('../src/index');

        @model('ChatMsg')
        class ChatMsg {
            id?: number;
            globalId?: string;
            text = '';
        }

        // Rejects mixing sync (v1) and syncV2
        await expect(Lattice.open(':memory:', [ChatMsg], {
            sync: { websocketUrl: 'wss://a.test/v1' },
            syncV2: { websocketUrl: 'wss://a.test/v2' },
        })).rejects.toThrow(RangeError);

        const principal = { principalId: 'usr-42', workspaceId: 'ws-alpha' };
        const db = await Lattice.openForPrincipal(principal, [ChatMsg], {
            syncV2: {
                websocketUrl: 'wss://sync.example.com/sync/v2',
                authMode: 'bearer',
                authToken: 'tok-1',
                pinnedScopes: ['catalog'],
                initialScopes: ['catalog', 'room:1'],
            },
        });

        expect(harness.openV2Calls).toHaveLength(1);
        expect(harness.openV2Calls[0].path).toBe('orbital-v2-usr-42-ws-alpha.sqlite');
        expect(harness.openV2Calls[0].options.localHistory).toBe('none');
        expect(harness.enabledConfigs[0].websocketUrl).toBe('wss://sync.example.com/sync/v2');

        // Scoped writes & reads are isolated between room:1 and room:2
        const r1 = db.scoped('room:1');
        const r2 = db.scoped('room:2');
        const m1 = new ChatMsg(); m1.text = 'hello-r1';
        const m2 = new ChatMsg(); m2.text = 'hello-r2';
        await r1.add(m1);
        await r2.add(m2);
        expect(await r1.count(ChatMsg)).toBe(1);
        expect(await r2.count(ChatMsg)).toBe(1);
        expect((await r1.objects(ChatMsg).snapshot()).map(m => m.text)).toEqual(['hello-r1']);
        // Scoped remove cannot delete a row from another scope
        expect(await r1.remove(ChatMsg, m2.id!)).toBe(false);
        expect(await r2.count(ChatMsg)).toBe(1);

        // Regression (#88): ScopedLattice.addAll persists properties, marks every instance managed,
        // wraps in beginWrite/commitWrite, and rolls back on failure.
        const b1 = new ChatMsg(); b1.text = 'bulk-a';
        const b2 = new ChatMsg(); b2.text = 'bulk-b';
        const beginsBefore = harness.getBegins();
        const commitsBefore = harness.getCommits();
        const added = await r1.addAll([b1, b2]);
        expect(added).toEqual([b1, b2]);
        expect(harness.getBegins()).toBe(beginsBefore + 1);
        expect(harness.getCommits()).toBe(commitsBefore + 1);
        expect(b1.id).toBeGreaterThan(0);
        expect(b1.globalId).toMatch(/^gid-/);
        expect(b2.id).toBeGreaterThan(0);
        expect(b2.globalId).toMatch(/^gid-/);
        expect((await r1.objects(ChatMsg).snapshot()).map(m => m.text)).toEqual(['hello-r1', 'bulk-a', 'bulk-b']);

        const bad = new ChatMsg(); bad.text = 'fail-me';
        const rollbacksBeforeBulkErr = harness.getRollbacks();
        harness.setFailOnText('fail-me');
        await expect(r1.addAll([bad])).rejects.toThrow('Forced addObjectInScope failure');
        harness.setFailOnText(null);
        expect(harness.getRollbacks()).toBe(rollbacksBeforeBulkErr + 1);

        // Ephemeral sideband filters by scope on ScopedLattice
        const r1Deltas: any[] = [];
        const offEph = r1.onEphemeralDelta(d => r1Deltas.push(d));
        r1.sendEphemeral('00112233-4455-6677-8899-aabbccddeeff', 1, new Uint8Array([65, 66]));
        harness.emitEphemeral({ scopeKey: 'room:2', streamId: 's', seq: 1, payload: new Uint8Array([1]) });
        harness.emitEphemeral({ scopeKey: 'room:1', streamId: 's', seq: 2, payload: new Uint8Array([2]) });
        expect(r1Deltas).toHaveLength(1);
        expect(r1Deltas[0].seq).toBe(2);
        expect(harness.ephemeralSent).toHaveLength(1);
        offEph();

        // Auth refresh in-place
        expect(db.refreshSyncAuth('tok-2', 'bearer')).toBe(true);
        expect(harness.authRefreshes).toEqual([{ mode: 0, tok: 'tok-2' }]);

        // writeSync rollback on throw
        const rollbacksBeforeWriteSync = harness.getRollbacks();
        expect(() => db.writeSync(() => { throw new Error('boom'); })).toThrow('boom');
        expect(harness.getRollbacks()).toBe(rollbacksBeforeWriteSync + 1);

        // Visit 10 unpinned rooms total -> default 8-room LRU auto-evicts room:2 then room:1
        // (r1.addAll promoted room:1 ahead of room:2) while keeping pinned catalog
        for (let i = 3; i <= 10; i++) {
            db.scoped(`room:${i}`);
        }
        expect(harness.evicted).toEqual(['room:2', 'room:1']);
        expect(db.getWarmScopeLRU()?.unpinnedCount).toBe(8);
        expect(db.getWarmScopeLRU()?.isPinned('catalog')).toBe(true);

        // Seed OPFS snapshot and verify 401/sign-out wipeAndClose removes BOTH OPFS and MEMFS
        // and does NOT resurrect the OPFS file via close's final flush!
        const safeName = opfsSnapshotFileName('orbital-v2-usr-42-ws-alpha.sqlite');
        opfs.files.set(safeName, new Uint8Array([9, 8, 7]));
        const { close, wipe } = await db.wipeAndClose();
        expect(close.native).toBe('closed');
        expect(close.snapshot).toBe('not-persistent');
        expect(wipe.opfsDeleted).toBe(true);
        expect(wipe.memfsDeleted).toBe(true);
        expect(opfs.files.has(safeName)).toBe(false);
        expect(memfs.has('orbital-v2-usr-42-ws-alpha.sqlite')).toBe(false);
    });
});
