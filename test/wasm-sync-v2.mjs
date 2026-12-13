// Actual rebuilt WASM/SQLite Sync v2, ScopedLattice, LocalHistoryMode, and
// 50-room 8-LRU OPFS snapshot size regression test.
// Build first (`./wasm/build.sh --clean`), then run:
// node test/wasm-sync-v2.mjs [--build wasm/build]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const buildArgIdx = process.argv.indexOf('--build');
const buildDir = path.resolve(buildArgIdx >= 0 ? process.argv[buildArgIdx + 1] : path.join(here, '../wasm/build'));
const jsPath = path.join(buildDir, 'lattice.js');
const wasmPath = path.join(buildDir, 'lattice.wasm');

const turn = () => new Promise(r => setTimeout(r, 0));
const turns = async (n = 8) => { for (let i = 0; i < n; i++) await turn(); };
async function until(pred, label, ms = 3000) {
    const end = performance.now() + ms;
    for (;;) {
        if (pred()) return;
        if (performance.now() >= end) assert.fail(`Timed out waiting for ${label}`);
        await new Promise(r => setTimeout(r, 2));
    }
}

// Minimal Sync v2 binary encoder/decoder helpers matching frozen #10/#18 wire spec
function uvarint(n) {
    let v = BigInt(n);
    const out = [];
    while (v >= 0x80n) {
        out.push(Number((v & 0x7fn) | 0x80n));
        v >>= 7n;
    }
    out.push(Number(v));
    return Uint8Array.from(out);
}
function u32le(n) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n >>> 0, true);
    return b;
}
function u64le(n) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
    return b;
}
function encStr(s) {
    const bytes = new TextEncoder().encode(s);
    return concat(uvarint(bytes.length), bytes);
}
function encBytes(b) {
    return concat(uvarint(b.length), b);
}
function concat(...parts) {
    const total = parts.reduce((acc, p) => acc + p.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
}
function frame(opcode, reqId, payload) {
    return concat(Uint8Array.from([0x4C, 0x22, opcode, reqId]), payload);
}
function uuidHexToBytes(uuid) {
    const hex = uuid.replace(/-/g, '');
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
}

class SyncV2FixtureWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static instances = [];
    CONNECTING = 0; OPEN = 1; CLOSING = 2; CLOSED = 3;
    readyState = 0;
    binaryType = 'blob';
    sentFrames = [];
    closeCalls = 0;
    constructor(url, protocols) {
        super();
        this.url = String(url);
        this.protocols = protocols;
        SyncV2FixtureWebSocket.instances.push(this);
    }
    open() {
        this.readyState = this.OPEN;
        this.dispatchEvent(new Event('open'));
    }
    send(data) {
        const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
        this.sentFrames.push(bytes);
    }
    deliverBinary(bytes) {
        const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        this.dispatchEvent(Object.assign(new Event('message'), { data: ab }));
    }
    close(code = 1000, reason = '') {
        this.closeCalls++;
        if (this.readyState === this.CLOSED || this.readyState === this.CLOSING) return;
        this.readyState = this.CLOSING;
        setTimeout(() => {
            this.readyState = this.CLOSED;
            this.dispatchEvent(Object.assign(new Event('close'), { code, reason, wasClean: true }));
        }, 0);
    }
}

globalThis.window = globalThis;
globalThis.self = globalThis;
globalThis.location = new URL('https://syncv2.invalid/');
globalThis.document = { currentScript: { src: pathToFileURL(jsPath).href } };
globalThis.WebSocket = SyncV2FixtureWebSocket;
globalThis.BroadcastChannel = class { postMessage() {} close() {} };

const savedProcess = globalThis.process;
let mod;
try {
    globalThis.process = undefined;
    const imported = await import(pathToFileURL(jsPath).href);
    mod = await imported.default({ wasmBinary: fs.readFileSync(wasmPath) });
} finally {
    globalThis.process = savedProcess;
}

mod._lattice_set_log_level(0);
mod.FS.mkdir('/syncv2');

const schema = [{
    tableName: 'Message',
    properties: [
        { name: 'slug', type: 'string', nullable: false },
        { name: 'body', type: 'string', nullable: false, isFullText: true },
        { name: 'seq', type: 'int', nullable: false },
    ],
    constraints: [{ columns: ['slug'], allowsUpsert: false }],
}];

const results = [];
async function runTest(name, fn) {
    const meta = await fn();
    results.push({ name, passed: true, ...(meta || {}) });
}

// 1. Epoch 10 DDL + LocalHistoryMode defaults to `none` in openV2
await runTest('openV2 defaults to local_history_mode::none and installs Epoch 10 triggers', async () => {
    const db = mod.Lattice.openV2('/syncv2/lh-none.sqlite', schema, {});
    const v10Triggers = db.debugQueryCount(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE '_lattice_writer_v10_%'"
    );
    assert.ok(v10Triggers > 0, `Expected Epoch 10 triggers, found ${v10Triggers}`);
    db.addInScope('Message', { slug: 'm1', body: 'zero audit bloat', seq: 1 }, 'room:1');
    db.addInScope('Message', { slug: 'm2', body: 'second row', seq: 2 }, 'room:1');
    const auditRows = db.debugQueryCount('SELECT id FROM AuditLog');
    assert.equal(auditRows, 0, 'local_history_mode::none must write 0 AuditLog rows');
    db.releaseStorage();
    db.delete();
});

// 2. boundedHeaderRing writes header-only AuditLog rows and caps at maxRows
await runTest('openV2 boundedHeaderRing writes header-only rows and prunes to maxRows', async () => {
    const db = mod.Lattice.openV2('/syncv2/lh-ring.sqlite', schema, {
        localHistory: 'boundedHeaderRing',
        localHistoryMaxRows: 5,
    });
    for (let i = 0; i < 12; i++) {
        db.addInScope('Message', { slug: `s-${i}`, body: `payload ${i}`, seq: i }, 'room:ring');
    }
    const auditCount = db.debugQueryCount('SELECT id FROM AuditLog');
    assert.ok(auditCount > 0 && auditCount <= 5, `Expected 1..5 header-ring rows, got ${auditCount}`);
    const nonEmptyPayloads = db.debugQueryCount("SELECT id FROM AuditLog WHERE changedFields != '{}'");
    assert.equal(nonEmptyPayloads, 0, 'boundedHeaderRing must write header-only AuditLog rows');
    db.releaseStorage();
    db.delete();
});

// 3. ScopedLattice isolation + scoped @Unique + scoped FTS5 + scoped observer + zero-orphan evictScope
await runTest('ScopedLattice isolates CRUD/Unique/FTS5/observers and evictScope leaves zero orphans', async () => {
    const db = mod.Lattice.openV2('/syncv2/scoped.sqlite', schema, { localHistory: 'none' });
    const observedA = [];
    const observedB = [];
    const tokA = db.observeTableInScope('room:a', 'Message', ch => observedA.push(ch));
    const tokB = db.observeTableInScope('room:b', 'Message', ch => observedB.push(ch));

    // Same @Unique `slug='welcome'` succeeds in two different scopes!
    db.addInScope('Message', { slug: 'welcome', body: 'alpha orbital photon', seq: 1 }, 'room:a');
    db.addInScope('Message', { slug: 'welcome', body: 'beta orbital nebula', seq: 1 }, 'room:b');

    // Duplicate `slug='welcome'` within the SAME scope fails!
    assert.throws(() => {
        db.addInScope('Message', { slug: 'welcome', body: 'dup', seq: 2 }, 'room:a');
    });

    assert.equal(Number(db.countInScope('Message', 'room:a', null, null, null)), 1);
    assert.equal(Number(db.countInScope('Message', 'room:b', null, null, null)), 1);
    const ftsA = db.ftsQueryInScope('Message', 'body', 'orbital', 10, 'room:a');
    assert.equal(ftsA.length, 1);
    assert.equal(ftsA[0].body, 'alpha orbital photon');

    await until(() => observedA.length === 1 && observedB.length === 1, 'scoped observers');
    await turns();
    assert.equal(observedA.length, 1);
    assert.equal(observedB.length, 1);

    // Outbox-suppressed eviction of room:a leaves room:b untouched and 0 FTS/HLC/outbox orphans
    const evicted = db.evictScope('room:a');
    assert.equal(evicted.modelRowsDeleted, 1);
    assert.equal(Number(db.countInScope('Message', 'room:a', null, null, null)), 0);
    assert.equal(Number(db.countInScope('Message', 'room:b', null, null, null)), 1);
    assert.equal(db.ftsQueryInScope('Message', 'body', 'photon', 10, 'room:a').length, 0);
    assert.equal(db.getPendingSyncV2OutboxCount(), 0, 'EVICT != DELETE: must emit 0 outbox entries');

    db.removeScopedTableObserver(tokA);
    db.removeScopedTableObserver(tokB);
    db.releaseStorage();
    db.delete();
});

// 4. Real binary Sync v2 WebSocket handshake, BOOTSTRAP, EPHEMERAL_DELTA, AUTH_REFRESH
await runTest('Binary Sync v2 negotiates lattice.sync.v2 subprotocol, bootstraps, streams ephemeral deltas, and refreshes auth', async () => {
    const db = mod.Lattice.openV2('/syncv2/wire.sqlite', schema, { localHistory: 'none' });
    const states = [];
    const ephemerals = [];
    db.syncV2SetOnStateChange(st => states.push(st));
    const ephTok = db.syncV2ObserveEphemeral(d => ephemerals.push(d));

    const ok = db.enableSyncV2({
        websocketUrl: 'wss://sync.invalid/sync/v2',
        authMode: 'bearer',
        authToken: 'secret-token-1',
        clientId: 'web-client-1',
        enableIntern: true,
        autoReconnect: false,
    });
    assert.equal(ok, true);

    const ws = db.getSyncSocket();
    assert.ok(ws instanceof SyncV2FixtureWebSocket);
    assert.equal(ws.protocols, 'lattice.sync.v2', 'Must negotiate Sec-WebSocket-Protocol: lattice.sync.v2');
    assert.equal(ws.url, 'wss://sync.invalid/sync/v2', 'Sync v2 must NOT leak bearer token into URL query params');

    ws.open();
    await until(() => ws.sentFrames.length >= 1, 'HELLO binary frame');
    const hello = ws.sentFrames[0];
    assert.equal(hello[0], 0x4C, 'HELLO magic 0x4C');
    assert.equal(hello[2], 0x01, 'HELLO opcode 0x01');
    const reqId = hello[3];

    // Reply with HELLO_ACK interning table 1 = "Message" [1:"slug", 2:"body", 3:"seq"]
    const h1 = (BigInt(1735689600000) << 16n) | 1n;
    const helloAckPayload = concat(
        u64le(h1),
        u32le(0x99887766),
        uvarint(6), // intern + ephemeral
        uvarint(4 * 1024 * 1024),
        uvarint(1), // 1 table
        uvarint(1), encStr('Message'), Uint8Array.from([0]), // kind=model
        uvarint(3),
        uvarint(1), encStr('slug'),
        uvarint(2), encStr('body'),
        uvarint(3), encStr('seq'),
    );
    ws.deliverBinary(frame(0x81, reqId, helloAckPayload));
    await until(() => db.isSyncV2Connected() && db.syncV2State() === 'ready', 'Sync v2 ready');

    // Subscribe to room:42 -> verify binary SUBSCRIBE frame (0x03)
    const sentBeforeSub = ws.sentFrames.length;
    assert.equal(db.syncV2Subscribe(['room:42']), true);
    await until(() => ws.sentFrames.length > sentBeforeSub, 'SUBSCRIBE binary frame');
    const subFrame = ws.sentFrames[sentBeforeSub];
    assert.equal(subFrame[0], 0x4C);
    assert.equal(subFrame[2], 0x03, 'SUBSCRIBE opcode 0x03');

    // Server delivers BOOTSTRAP_BEGIN(912) -> BOOTSTRAP_CHUNK(1 InsertObject) -> BOOTSTRAP_END(912)
    const rowUuid = uuidHexToBytes('00112233-4455-6677-8899-aabbccddeeff');
    const actor = 0x11223344;
    ws.deliverBinary(frame(0x83, 0, concat(encStr('room:42'), u64le(912), u64le(h1), uvarint(1))));
    const insertInstr = concat(
        Uint8Array.from([0x10]), // InsertObject
        uvarint(1), rowUuid, u64le(h1), u32le(actor),
        uvarint(3),
        uvarint(1), Uint8Array.from([0x03]), encStr('boot-1'), u64le(h1), u32le(actor),
        uvarint(2), Uint8Array.from([0x03]), encStr('bootstrapped from server'), u64le(h1), u32le(actor),
        uvarint(3), Uint8Array.from([0x01]), u64le(77), u64le(h1), u32le(actor),
    );
    ws.deliverBinary(frame(0x84, 0, concat(encStr('room:42'), uvarint(0), uvarint(1), insertInstr)));
    ws.deliverBinary(frame(0x85, 0, concat(encStr('room:42'), u64le(912))));

    await until(() => Number(db.countInScope('Message', 'room:42', null, null, null)) === 1, 'bootstrapped row');
    const bootRows = db.objectsInScope('Message', 'room:42', null, null, null, null, null, null);
    assert.equal(bootRows[0].slug, 'boot-1');
    assert.equal(bootRows[0].body, 'bootstrapped from server');
    assert.equal(db.syncV2GetScopeStatus('room:42').watermarkSeq, 912);

    // Inbound & outbound EPHEMERAL_DELTA (0x07) — zero SQLite writes
    const streamUuid = '10203040-5060-7080-90a0-b0c0d0e0f001';
    const ephPayload = new TextEncoder().encode('Hello token!');
    ws.deliverBinary(frame(0x07, 0, concat(
        encStr('room:42'), uuidHexToBytes(streamUuid), u64le(5), encBytes(ephPayload)
    )));
    await until(() => ephemerals.length === 1, 'inbound EPHEMERAL_DELTA');
    assert.equal(ephemerals[0].scopeKey, 'room:42');
    assert.equal(ephemerals[0].streamId, streamUuid);
    assert.equal(ephemerals[0].seq, 5);
    assert.equal(new TextDecoder().decode(ephemerals[0].payload), 'Hello token!');

    const sentBeforeEph = ws.sentFrames.length;
    assert.equal(db.syncV2SendEphemeral('room:42', streamUuid, 6, new TextEncoder().encode('out-tok')), true);
    assert.equal(ws.sentFrames.length, sentBeforeEph + 1);
    assert.equal(ws.sentFrames[sentBeforeEph][2], 0x07, 'outbound EPHEMERAL_DELTA opcode 0x07');

    // In-place AUTH_REFRESH (0x02) without dropping connection
    const sentBeforeAuth = ws.sentFrames.length;
    assert.equal(db.syncV2RefreshAuth(0, 'secret-token-2'), true);
    assert.equal(ws.sentFrames.length, sentBeforeAuth + 1);
    assert.equal(ws.sentFrames[sentBeforeAuth][2], 0x02, 'AUTH_REFRESH opcode 0x02');
    assert.equal(ws.closeCalls, 0);

    db.syncV2RemoveEphemeralObserver(ephTok);
    db.disableSyncV2();
    db.releaseStorage();
    db.delete();
});

// 5. 50-room visits with 8-room warm-scope LRU keeps SQLite snapshot well below 8 MB
await runTest('50-room visits with 8-room LRU eviction keeps SQLite file compact (< 8 MB)', async () => {
    const storePath = '/syncv2/lru-50-rooms.sqlite';
    const db = mod.Lattice.openV2(storePath, schema, { localHistory: 'none' });
    const pinned = new Set(['catalog']);
    const unpinned = [];
    const maxUnpinned = 8;

    db.addInScope('Message', { slug: 'cat-1', body: 'pinned catalog entry', seq: 0 }, 'catalog');
    db.syncV2SetScopePinned('catalog', true);

    const bigBody = 'x'.repeat(2048);
    for (let room = 1; room <= 50; room++) {
        const key = `room:${room}`;
        db.beginWrite();
        for (let m = 0; m < 15; m++) {
            db.addInScope('Message', { slug: `msg-${m}`, body: `${key} ${bigBody}`, seq: m }, key);
        }
        db.commitWrite();
        unpinned.push(key);
        while (unpinned.length > maxUnpinned) {
            const cold = unpinned.shift();
            if (!pinned.has(cold)) db.evictScope(cold);
        }
    }

    assert.equal(Number(db.countInScope('Message', 'catalog', null, null, null)), 1);
    assert.equal(Number(db.countInScope('Message', 'room:1', null, null, null)), 0);
    assert.equal(Number(db.countInScope('Message', 'room:50', null, null, null)), 15);
    assert.equal(Number(db.count('Message', null, null, null)), 1 + maxUnpinned * 15);

    db.walCheckpoint();
    const bytes = mod.FS.readFile(storePath).length;
    assert.ok(bytes > 0 && bytes < 8 * 1024 * 1024, `Expected compact DB < 8 MiB, got ${bytes} bytes`);

    // Verify zero leaked native owners/databases/handles
    db.releaseStorage();
    db.delete();
    return { snapshotBytes: bytes };
});

// 6. Regression (#88): ScopedLattice bulk addObjectInScope persists properties & manages handles;
//    addInScope/addBulkInScope exception paths release handles cleanly (RAII);
//    ftsQueryInScope filters scopeKey BEFORE LIMIT (no cross-scope LIMIT starvation).
await runTest('Scoped addAll manages instances, RAII guards exceptions, and FTS5 avoids cross-scope LIMIT starvation', async () => {
    const db = mod.Lattice.openV2('/syncv2/regressions-88.sqlite', schema, { localHistory: 'none' });

    // (a) Transactional addObjectInScope (used by ScopedLattice.addAll) persists properties
    //     and transitions every DynamicObject into managed state (id > 0, non-empty globalId).
    const props = schema[0].properties;
    const d1 = mod.createDynamicObject('Message', props);
    const d2 = mod.createDynamicObject('Message', props);
    d1.setString('slug', 'bulk-1');
    d1.setString('body', 'first bulk payload');
    d1.setInt('seq', 101);
    d2.setString('slug', 'bulk-2');
    d2.setString('body', 'second bulk payload');
    d2.setInt('seq', 102);

    db.beginWrite();
    const m1 = db.addObjectInScope('Message', d1, 'room:bulk');
    const m2 = db.addObjectInScope('Message', d2, 'room:bulk');
    db.commitWrite();

    assert.ok(BigInt(d1.getInt('id')) > 0n, 'd1 must become managed with id > 0');
    assert.ok(d1.getString('globalId').length > 0, 'd1 must have non-empty globalId');
    assert.ok(BigInt(d2.getInt('id')) > 0n, 'd2 must become managed with id > 0');
    assert.ok(d2.getString('globalId').length > 0, 'd2 must have non-empty globalId');

    const stored = db.objectsInScope('Message', 'room:bulk', null, 'seq ASC', null, null, null, null);
    assert.equal(stored.length, 2);
    assert.equal(stored[0].slug, 'bulk-1');
    assert.equal(stored[0].body, 'first bulk payload');
    assert.equal(stored[1].slug, 'bulk-2');
    assert.equal(stored[1].body, 'second bulk payload');

    m1.delete();
    m2.delete();
    d1.delete();
    d2.delete();

    // (b) addInScope / addBulkInScope exception paths (duplicate @Unique slug) must NOT leak handles
    //     and addBulkInScope must roll back the entire batch atomically.
    const handlesBefore = Number(mod._lifecycleDiagnostics().retainedHandles);
    assert.throws(() => {
        db.addInScope('Message', { slug: 'bulk-1', body: 'dup-single', seq: 999 }, 'room:bulk');
    });
    assert.throws(() => {
        db.addBulkInScope('Message', [
            { slug: 'bulk-new-should-rollback', body: 'transient', seq: 200 },
            { slug: 'bulk-1', body: 'dup-in-bulk', seq: 201 },
        ], 'room:bulk');
    });
    assert.equal(Number(db.countInScope('Message', 'room:bulk', null, null, null)), 2, 'addBulkInScope must roll back on error');
    const handlesAfter = Number(mod._lifecycleDiagnostics().retainedHandles);
    assert.equal(handlesAfter, handlesBefore, `Leaked dynamic_object_ref handles on exception: ${handlesBefore} -> ${handlesAfter}`);

    // (c) Cross-scope FTS5 LIMIT starvation: 10 matching rows in room:noise + 1 in room:target
    //     with limit=3 must still return the 1 target-scope hit!
    db.beginWrite();
    for (let i = 0; i < 10; i++) {
        db.addInScope('Message', { slug: `noise-${i}`, body: `needle noise message ${i}`, seq: i }, 'room:noise');
    }
    db.addInScope('Message', { slug: 'target-1', body: 'needle target message', seq: 99 }, 'room:target');
    db.commitWrite();

    const hits = db.ftsQueryInScope('Message', 'body', 'needle', 3, 'room:target');
    assert.equal(hits.length, 1, 'ftsQueryInScope must filter scopeKey BEFORE LIMIT');
    assert.equal(hits[0].slug, 'target-1');
    assert.equal(hits[0].body, 'needle target message');

    db.releaseStorage();
    db.delete();
});

// 7. Live local-write capture into _lattice_sync_outbox_v2 (LatticeCore 4.0.0 @ ea8e55f1):
//    committed writes enqueue outbox rows (and flush UPLOAD_TX once HELLO_ACK completes);
//    rolled-back transactions and evictScope enqueue 0 outbox rows.
await runTest('Local writes enqueue into _lattice_sync_outbox_v2 while rolled-back txns and evictScope do not', async () => {
    const db = mod.Lattice.openV2('/syncv2/outbox-v2-capture.sqlite', schema, { localHistory: 'none' });
    const ok = db.enableSyncV2({
        websocketUrl: 'wss://sync.invalid/sync/v2',
        authMode: 'bearer',
        authToken: 'tok-outbox',
        clientId: 'web-outbox-test',
        enableIntern: false,
        autoReconnect: false,
    });
    assert.equal(ok, true);

    const ws = db.getSyncSocket();
    assert.ok(ws instanceof SyncV2FixtureWebSocket);
    // Keep socket unopened (offline/disconnected) so committed writes remain buffered with in_flight = 0
    assert.equal(db.getPendingSyncV2OutboxCount(), 0);

    // (a) Rolled-back explicit transaction must NOT enqueue into _lattice_sync_outbox_v2
    db.beginWrite();
    db.addInScope('Message', { slug: 'rb-1', body: 'rolled back row', seq: 1 }, 'room:rollback');
    db.rollbackWrite();
    assert.equal(Number(db.countInScope('Message', 'room:rollback', null, null, null)), 0);
    assert.equal(db.getPendingSyncV2OutboxCount(), 0, 'Rolled-back txn must enqueue 0 outbox_v2 rows');
    assert.equal(
        db.debugQueryCount("SELECT tx_id FROM _lattice_sync_outbox_v2 WHERE scope_key = 'room:rollback'"),
        0,
        'Rolled-back scope must have 0 outbox_v2 rows'
    );

    // (b) Committed insert + managed update, explicit batched txn, and remove populate _lattice_sync_outbox_v2
    const props = schema[0].properties;
    const d1 = mod.createDynamicObject('Message', props);
    d1.setString('slug', 'a-1');
    d1.setString('body', 'alpha initial');
    d1.setInt('seq', 10);
    const m1 = db.addObjectInScope('Message', d1, 'room:alpha');
    m1.setString('body', 'alpha updated');
    m1.delete();
    d1.delete();

    db.beginWrite();
    const b1Id = db.addInScope('Message', { slug: 'b-1', body: 'beta one', seq: 20 }, 'room:beta');
    db.addInScope('Message', { slug: 'b-2', body: 'beta two', seq: 30 }, 'room:beta');
    db.commitWrite();

    assert.equal(db.remove('Message', b1Id), true);

    assert.equal(db.debugQueryCount('SELECT id FROM AuditLog'), 0, 'localHistory: none must write 0 AuditLog rows');
    const outboxTotal = db.getPendingSyncV2OutboxCount();
    assert.ok(outboxTotal >= 2, `Expected >= 2 outbox_v2 rows across scopes, got ${outboxTotal}`);
    assert.ok(
        db.debugQueryCount(
            "SELECT tx_id FROM _lattice_sync_outbox_v2 WHERE scope_key = 'room:alpha' AND hlc > 0 AND length(instructions_blob) > 0 AND in_flight = 0"
        ) >= 1,
        'Expected non-empty offline outbox_v2 row for room:alpha'
    );
    assert.ok(
        db.debugQueryCount(
            "SELECT tx_id FROM _lattice_sync_outbox_v2 WHERE scope_key = 'room:beta' AND hlc > 0 AND length(instructions_blob) > 0 AND in_flight = 0"
        ) >= 1,
        'Expected non-empty offline outbox_v2 row for room:beta'
    );
    assert.equal(
        db.debugQueryCount("SELECT tx_id FROM _lattice_sync_outbox_v2 WHERE scope_key = 'room:rollback'"),
        0,
        'room:rollback must still have 0 outbox_v2 rows'
    );

    // (c) Completing HELLO -> HELLO_ACK flushes buffered outbox_v2 rows as binary UPLOAD_TX (0x05)
    ws.open();
    await until(() => ws.sentFrames.length >= 1, 'HELLO frame for outbox flush');
    const reqId = ws.sentFrames[0][3];
    const h1 = (BigInt(1735689600000) << 16n) | 1n;
    const helloAckPayload = concat(
        u64le(h1),
        u32le(0x11223344),
        uvarint(4), // ephemeral only (intern disabled)
        uvarint(4 * 1024 * 1024),
        uvarint(0),
    );
    ws.deliverBinary(frame(0x81, reqId, helloAckPayload));
    await until(
        () => ws.sentFrames.some(f => f.length >= 4 && f[0] === 0x4C && f[2] === 0x05),
        'UPLOAD_TX (0x05) frame flushed from _lattice_sync_outbox_v2'
    );

    db.disableSyncV2();
    db.releaseStorage();
    db.delete();
});

// 8. Partial web observer schema: BOOTSTRAP_END and STREAM_TX gracefully skip
//    unregistered server models, link tables, @Union tables, and unknown columns
//    without rolling back registered rows or emitting wire errors (LatticeCore 4.0.8).
await runTest('Partial observer schema skips unknown server tables, links, unions, and columns during BOOTSTRAP and STREAM_TX', async () => {
    const toolEventSchema = [{
        tableName: 'ToolEvent',
        properties: [
            { name: 'name', type: 'string', nullable: false },
            { name: 'status', type: 'string', nullable: false },
        ],
    }];

    const db = mod.Lattice.openV2('/syncv2/partial-observer.sqlite', toolEventSchema, { localHistory: 'none' });
    const errors = [];
    const observed = [];
    db.syncV2SetOnError(err => errors.push(err));
    const obsTok = db.observeTableInScope('room:copilot-7', 'ToolEvent', ch => observed.push(ch));

    const ok = db.enableSyncV2({
        websocketUrl: 'wss://sync.invalid/embed/sync/v2',
        authMode: 'bearer',
        authToken: 'observer-token-1',
        clientId: 'web-partial-observer',
        enableIntern: true,
        autoReconnect: false,
    });
    assert.equal(ok, true);

    const ws = db.getSyncSocket();
    assert.ok(ws instanceof SyncV2FixtureWebSocket);
    ws.open();
    await until(() => ws.sentFrames.length >= 1, 'HELLO binary frame (partial observer)');
    const reqId = ws.sentFrames[0][3];

    // Server HELLO_ACK advertises a full room schema including unregistered
    // models, link tables, @Union tables, and extra server-only columns.
    const h1 = (BigInt(1735689600000) << 16n) | 1n;
    const helloAckPayload = concat(
        u64le(h1),
        u32le(0x55443322),
        uvarint(6), // intern + ephemeral
        uvarint(4 * 1024 * 1024),
        uvarint(5), // 5 server tables
        // 10: ToolEvent (registered locally, plus unknown col 99)
        uvarint(10), encStr('ToolEvent'), Uint8Array.from([0]),
        uvarint(3),
        uvarint(101), encStr('name'),
        uvarint(102), encStr('status'),
        uvarint(199), encStr('serverOnlyExtra'),
        // 20: UnregisteredModel
        uvarint(20), encStr('UnregisteredModel'), Uint8Array.from([0]),
        uvarint(1),
        uvarint(1), encStr('secret'),
        // 30: _ChatMessage_ToolEvent_tools (link_list = 2)
        uvarint(30), encStr('_ChatMessage_ToolEvent_tools'), Uint8Array.from([2]),
        uvarint(0),
        // 31: _AgentAction_Agent_agent (link_to_one = 1)
        uvarint(31), encStr('_AgentAction_Agent_agent'), Uint8Array.from([1]),
        uvarint(0),
        // 40: _RoutingSignal (union_table = 3)
        uvarint(40), encStr('_RoutingSignal'), Uint8Array.from([3]),
        uvarint(1),
        uvarint(1), encStr('reason'),
    );
    ws.deliverBinary(frame(0x81, reqId, helloAckPayload));
    await until(() => db.isSyncV2Connected() && db.syncV2State() === 'ready', 'Sync v2 ready (partial observer)');

    assert.equal(db.syncV2Subscribe(['room:copilot-7']), true);

    const teUuid = uuidHexToBytes('11111111-2222-3333-4444-555555555555');
    const unkUuid = uuidHexToBytes('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    const linkUuid = uuidHexToBytes('99999999-8888-7777-6666-555555555555');
    const unionUuid = uuidHexToBytes('77777777-6666-5555-4444-333333333333');
    const actor = 0x11223344;

    // BOOTSTRAP_BEGIN(seq=5) -> BOOTSTRAP_CHUNK(5 instrs: unknown model, set_link, link_list_insert, union_upsert, ToolEvent with unknown col) -> BOOTSTRAP_END(5)
    ws.deliverBinary(frame(0x83, 0, concat(encStr('room:copilot-7'), u64le(5), u64le(h1), uvarint(5))));

    const unkInsert = concat(
        Uint8Array.from([0x10]), // insert_object
        uvarint(20), unkUuid, u64le(h1 + 1n), u32le(actor),
        uvarint(1),
        uvarint(1), Uint8Array.from([0x03]), encStr('hidden'), u64le(h1 + 1n), u32le(actor),
    );
    const unkSetLink = concat(
        Uint8Array.from([0x13]), // set_link
        uvarint(31), unkUuid, Uint8Array.from([1]), teUuid, uvarint(0), u64le(h1 + 2n), u32le(actor),
    );
    const unkLinkListInsert = concat(
        Uint8Array.from([0x14]), // link_list_insert
        uvarint(30), linkUuid, unkUuid, teUuid, uvarint(0), encStr('a0'), u64le(h1 + 3n), u32le(actor),
    );
    const unkUnionUpsert = concat(
        Uint8Array.from([0x17]), // union_upsert
        uvarint(40), unionUuid, encStr('handoff'), u64le(h1 + 4n), u32le(actor),
        uvarint(1),
        uvarint(1), Uint8Array.from([0x03]), encStr('route'), u64le(h1 + 4n), u32le(actor),
    );
    const toolInsert = concat(
        Uint8Array.from([0x10]), // insert_object
        uvarint(10), teUuid, u64le(h1 + 5n), u32le(actor),
        uvarint(3),
        uvarint(101), Uint8Array.from([0x03]), encStr('read_settings'), u64le(h1 + 5n), u32le(actor),
        uvarint(102), Uint8Array.from([0x03]), encStr('running'), u64le(h1 + 5n), u32le(actor),
        uvarint(199), Uint8Array.from([0x03]), encStr('ignored-server-col'), u64le(h1 + 5n), u32le(actor),
    );

    ws.deliverBinary(frame(0x84, 0, concat(
        encStr('room:copilot-7'), uvarint(0), uvarint(5),
        unkInsert, unkSetLink, unkLinkListInsert, unkUnionUpsert, toolInsert,
    )));
    ws.deliverBinary(frame(0x85, 0, concat(encStr('room:copilot-7'), u64le(5))));

    await until(() => Number(db.countInScope('ToolEvent', 'room:copilot-7', null, null, null)) === 1, 'bootstrapped ToolEvent');
    assert.deepEqual(errors, [], `Unexpected Sync v2 errors on BOOTSTRAP: ${errors.join('; ')}`);
    assert.equal(db.syncV2GetScopeStatus('room:copilot-7').watermarkSeq, 5);
    let rows = db.objectsInScope('ToolEvent', 'room:copilot-7', null, null, null, null, null, null);
    assert.equal(rows[0].name, 'read_settings');
    assert.equal(rows[0].status, 'running');

    // STREAM_TX(seq=6): unknown link + union + ToolEvent status update with unknown col
    const toolUpdate = concat(
        Uint8Array.from([0x11]), // update_columns
        uvarint(10), teUuid,
        uvarint(2),
        uvarint(199), Uint8Array.from([0x03]), encStr('ignored-update'), u64le(h1 + 20n), u32le(actor),
        uvarint(102), Uint8Array.from([0x03]), encStr('ok'), u64le(h1 + 20n), u32le(actor),
    );
    ws.deliverBinary(frame(0x86, 0, concat(
        encStr('room:copilot-7'), u64le(6), u64le(h1 + 20n), u32le(actor),
        uvarint(3),
        unkLinkListInsert, unkUnionUpsert, toolUpdate,
    )));

    await until(() => {
        const cur = db.objectsInScope('ToolEvent', 'room:copilot-7', null, null, null, null, null, null);
        return cur.length === 1 && cur[0].status === 'ok';
    }, 'streamed ToolEvent status=ok');
    await until(() => observed.length >= 1, 'scoped ToolEvent observer fired');
    assert.deepEqual(errors, [], `Unexpected Sync v2 errors on STREAM_TX: ${errors.join('; ')}`);
    assert.equal(db.syncV2GetScopeStatus('room:copilot-7').watermarkSeq, 6);

    db.removeScopedTableObserver(obsTok);
    db.disableSyncV2();
    db.releaseStorage();
    db.delete();
});

// Verify zero leaked native owners/databases/handles
await turns(8);
const finalDiag = mod._lifecycleDiagnostics();
assert.equal(Number(finalDiag.nativeOwners), 0, `Leaked nativeOwners: ${finalDiag.nativeOwners}`);
assert.equal(Number(finalDiag.nativeDatabases), 0, `Leaked nativeDatabases: ${finalDiag.nativeDatabases}`);
assert.equal(Number(finalDiag.schedulers), 0, `Leaked schedulers: ${finalDiag.schedulers}`);
assert.equal(Number(finalDiag.retainedHandles), 0, `Leaked retainedHandles: ${finalDiag.retainedHandles}`);

console.log(JSON.stringify({ passed: true, tests: results.length, results, finalDiag }, null, 2));
