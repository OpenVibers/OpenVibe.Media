/**
 * OpenVibe.Media — what is in a file (file-view@1), read once and kept (media_file_previews, migration 0079).
 *
 * The bytes go only through openvibe-shared/files readSafe(): a worker thread with a hard stop and a memory limit, so a
 * file made to be slow or large costs nobody else anything. One object is read at most once at a time in this process
 * (a second asker waits for the same reading), and at most 25 MB of it is read.
 *
 * A kept model is used while its bytes are the same. One made by an older reader is still answered, and the object is
 * read again in the background; the new model replaces it when it is there. A model keeps its findings here: the route
 * shows them to the file's owner only (server/previews/routes.js).
 *
 * A model that says it could not read the file (a `problem`: the hard stop, a reader that failed) is answered while it
 * is newer than RETRY_MS, then the file is read again in the background like an older reader's, so a slow moment does
 * not stick to the file; a file made to be slow is read at most once per RETRY_MS. A model goes with its file: forget()
 * on delete, purge and account deletion, and a reading that ends after it is written nowhere.
 */
'use strict';

const fs = require('fs');
const files = require('openvibe-shared/files');
const db = require('../db/database');

const READ_BYTES = 25 * 1024 * 1024;
// The reader number of the openvibe-shared in this release: an empty read names it and reads no file.
const READER = (() => { try { return Number(files.read(new Uint8Array(0), {}).reader) || 1; } catch { return 1; } })();
const reading = new Map();   // object id -> the reading in flight
let RETRY_MS = 10 * 60 * 1000;

let readImpl = (bytes, opts) => files.readSafe(bytes, opts);

// At most this many files are in memory and being read at a time, whoever asks: a list of fifty large files waits its turn on the
// disk, not fifty times 25 MB in this process.
const AT_ONCE = 2;
// An asker waits this long; then the answer is "being read" (pending) and the reading goes on for the next one who asks.
let WAIT_MS = 9000;
let running = 0;
const queue = [];
async function inTurn(fn) {
    if (running >= AT_ONCE) await new Promise((ok) => queue.push(ok));   // the one that ends hands its place on
    else running++;
    try { return await fn(); } finally { const next = queue.shift(); if (next) next(); else running--; }
}

async function headOf(file) {
    const fh = await fs.promises.open(file, 'r');
    try {
        const { size } = await fh.stat();
        const buf = Buffer.alloc(Math.min(size, READ_BYTES));
        let at = 0;
        while (at < buf.length) {
            const { bytesRead } = await fh.read(buf, at, buf.length - at, at);
            if (!bytesRead) break;
            at += bytesRead;
        }
        return { bytes: at < buf.length ? buf.subarray(0, at) : buf, size };
    } finally { await fh.close(); }
}

/** A model without reading: for a file whose bytes are not on this host now. */
function unread(src, problem) {
    return { v: 1, reader: READER, kind: 'binary', id: src.id, name: src.name, mime: src.mime, bytes: src.bytes, title: null,
        facts: [], text: '', cut: null, findings: [], problem };
}

async function readNow(src) {
    const { bytes, size } = await headOf(src.file);
    const model = await readImpl(bytes, { name: src.name, mime: src.mime, id: src.id });
    const out = { ...model, id: src.id, name: src.name, bytes: size };
    // Kept only while the file is still there: one deleted while it was read leaves no excerpt behind.
    await db.run(`INSERT INTO media_file_previews (object_id, reader, app_id, source, model, made_at)
        SELECT ?, ?, ?, ?, ?, ov_now_iso()
         WHERE EXISTS (SELECT 1 FROM media_objects WHERE id = ? AND lifecycle_status <> 'deleted')
            OR EXISTS (SELECT 1 FROM media_attachments WHERE id = ?)
        ON CONFLICT (object_id, reader) DO UPDATE SET source = EXCLUDED.source, model = EXCLUDED.model, made_at = EXCLUDED.made_at`,
    [src.id, READER, src.appId, src.source, JSON.stringify(out), src.id, src.id]);
    await db.run('DELETE FROM media_file_previews WHERE object_id = ? AND reader <> ?', [src.id, READER]);
    return out;
}

/**
 * The one reading of an object in flight. An asker of the same bytes joins it; one that sees newer bytes reads after
 * it, never beside it, so the last write is of the newest bytes and the older reading cannot overwrite it.
 */
function readOnce(src) {
    const cur = reading.get(src.id);
    if (cur && cur.source === src.source) return cur.p;
    const p = (cur ? cur.p.catch(() => {}) : Promise.resolve()).then(() => inTurn(() => readNow(src)))
        .finally(() => { if (reading.get(src.id) && reading.get(src.id).p === p) reading.delete(src.id); });
    reading.set(src.id, { source: src.source, p });
    return p;
}

/**
 * The model of one file. `src`: { id, appId, name, mime, bytes, source, file } — `file` the local path of its bytes
 * (null when none is on this host). Never throws for a file it cannot read: readSafe answers with a problem.
 */
async function modelOf(src) {
    const kept = await db.get('SELECT reader, source, model, made_at FROM media_file_previews WHERE object_id = ? ORDER BY reader DESC LIMIT 1', [src.id]);
    const keptModel = kept && kept.source === src.source ? JSON.parse(kept.model) : null;
    const retry = !!(keptModel && keptModel.problem) && !(Date.now() - Date.parse(kept.made_at) < RETRY_MS);
    if (keptModel && Number(kept.reader) >= READER && !retry) return keptModel;
    if (!src.file || !fs.existsSync(src.file)) return keptModel || unread(src, 'This file is not on this server right now, so what is in it is not shown yet.');
    if (keptModel) {
        readOnce(src).catch((err) => console.warn(`[Previews] Renewing ${src.id}:`, err.message));
        return keptModel;
    }
    let timer;
    const late = new Promise((ok) => { timer = setTimeout(() => ok({ ...unread(src, 'This file is being read. Look again in a moment.'), pending: true }), WAIT_MS); });
    const now = readOnce(src);
    now.catch(() => {});        // when the asker has gone with "being read", its failure is nobody's unhandled rejection
    try { return await Promise.race([now, late]); } finally { clearTimeout(timer); }
}

/** The kept models of these objects or attachments go (their file is deleted, purged or its person's account is). */
async function forget(ids) {
    const list = [...new Set((Array.isArray(ids) ? ids : [ids]).filter(Boolean).map(String))];
    for (const id of list) await db.run('DELETE FROM media_file_previews WHERE object_id = ?', [id]);
    return list.length;
}

module.exports = {
    READER,
    READ_BYTES,
    modelOf,
    forget,
    // Tests put a slow or counting reader in (it must still be a worker-backed one in production).
    _setReader(fn) { readImpl = fn || ((bytes, opts) => files.readSafe(bytes, opts)); },
    _wait(ms) { WAIT_MS = ms; },
    _retry(ms) { RETRY_MS = ms; },
    _inFlight: () => reading.size,
    _settled: () => Promise.all([...reading.values()].map((r) => r.p.catch(() => {}))),
};
