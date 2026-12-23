'use strict';
/**
 * Turning a stored picture by hand (pictures, 2026-11-11 part 4).
 *
 * A quarter turn produces a new immutable generation file in the object's directory and commits its metadata,
 * content hash and local location key in one database transaction. The committed generation is therefore the
 * one the database points at: before commit public reads use the prior generation, after commit they use the new
 * one, a rollback leaves the prior generation, and an unknown commit outcome still serves only a complete
 * committed generation (whichever transaction outcome the database holds). Files already committed are never
 * overwritten in place.
 *
 * The file the uploader gave us is kept beside the stored copy as `<file>.original` (hard-linked to each
 * committed generation's `.original`); every later turn rotates the last committed generation. Each committed
 * turn also writes a durable receipt keyed by operation id in the same transaction, so a lost acknowledgement
 * can be verified even after newer turns, later writes or true rollbacks, and a retry with the same operation
 * id never turns the picture or adds an audit entry twice.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const model = require('../objects/model');
const database = require('../db/database');
const generations = require('./generations');

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const OPERATION_ID_RE = /^[\x21-\x7e]{1,200}$/;

class RotateError extends Error {
    constructor(code, status, message) {
        super(message);
        this.code = code;
        this.status = status;
    }
}

/** The clockwise turn a request asks for: degrees (90, 180, 270, -90, -180, -270) or quarter_turns (±1, ±2, ±3). */
function degreesOf(body) {
    const b = body || {};
    let degrees = null;
    if (b.quarter_turns != null) {
        const q = Number(b.quarter_turns);
        if (!Number.isInteger(q) || q === 0 || Math.abs(q) > 3) throw new RotateError('media.rotate.invalid', 422, 'quarter_turns must be ±1, ±2 or ±3');
        degrees = q * 90;
    } else if (b.degrees != null) {
        degrees = Number(b.degrees);
    } else {
        throw new RotateError('media.rotate.invalid', 422, 'say how far to turn it: degrees (90, 180 or 270) or quarter_turns (±1, ±2, ±3)');
    }
    if (!Number.isFinite(degrees) || degrees % 90 !== 0 || Math.abs(degrees) >= 360) {
        throw new RotateError('media.rotate.invalid', 422, 'a turn is 90, 180 or 270 degrees');
    }
    return ((degrees % 360) + 360) % 360;
}

const sha256File = (file) => new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (part) => hash.update(part)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
});

const removeQuietly = (file) => {
    if (!file) return;
    try { fs.unlinkSync(file); } catch (err) {
        if (err.code !== 'ENOENT') console.warn('[Media] Could not remove turn generation file:', err.message);
    }
};

/** The local copy the bytes are stored in, or a refusal: a picture on a remote copy is not turned in place. */
async function localCopy(obj) {
    const locations = await model.listLocations(obj.id);
    const local = locations.find((l) => l.provider === 'local' && l.state === 'present' && l.key && fs.existsSync(l.key));
    if (!local) throw new RotateError('media.rotate.no_local_copy', 409, 'This picture is not stored on this host, so it cannot be turned in place');
    return local;
}

/**
 * If an older failed turn left a hard-linked prior beside the picture, put that committed generation back
 * before the next writer reads the bytes; never guess a generation that is not on disk.
 */
async function reconcileLocalCopy(file, expectedHash) {
    if (!file || !expectedHash) return true;
    let actual;
    try { actual = await sha256File(file); } catch { return false; }
    if (actual === expectedHash) return true;
    const dir = path.dirname(file);
    const prefix = `.${path.basename(file)}.`;
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return false; }
    for (const name of names) {
        if (!name.startsWith(prefix) || !name.endsWith('.rotate.previous')) continue;
        const candidate = path.join(dir, name);
        try {
            if (await sha256File(candidate) !== expectedHash) continue;
            fs.renameSync(candidate, file);
            return true;
        } catch { /* try the next staged prior */ }
    }
    return false;
}

const CONTENT_HASH_RE = /^[0-9a-f]{64}$/;

/**
 * The picture a click was made on, as its client saw it (the object's `content_hash`, from `If-Match` or
 * `expected_content_hash`), or null. A malformed value is refused rather than ignored.
 */
function fromHashOf(value) {
    if (value == null || value === '') return null;
    const hash = String(value).trim().replace(/^W\//, '').replace(/^"(.*)"$/, '$1').toLowerCase();
    if (!CONTENT_HASH_RE.test(hash)) throw new RotateError('media.rotate.invalid', 400, 'If-Match / expected_content_hash must be the picture\'s 64-character content_hash');
    return hash;
}

/**
 * The operation id of a turn. An explicit one (Idempotency-Key) wins; it is the caller's own key, so it is stored
 * under the tenant and the actor that sent it: another tenant's or person's key can neither replay nor block this
 * turn. Otherwise a click that names the picture it was made on gets a stable id from that picture, the actor and
 * the turn: a retry after a lost reply repeats it and is answered from its receipt, while a new click is made on the
 * turned picture and so is a new turn. Without either, every request is a new turn (the compatible answer for older
 * clients).
 */
function operationIdOf(options = {}, objectId = null, degrees = null, appId = null) {
    const given = options.operationId;
    const by = String(options.by || 'unknown').slice(0, 200);
    if (given == null) {
        if (options.fromHash) {
            const key = [objectId, by, degrees, options.fromHash].join('\n');
            return `turn:${crypto.createHash('sha256').update(key).digest('hex')}`;
        }
        return crypto.randomUUID();
    }
    const id = String(given);
    if (!OPERATION_ID_RE.test(id)) throw new RotateError('media.rotate.invalid', 422, 'operation id must be 1-200 visible ASCII characters');
    return `key:${crypto.createHash('sha256').update([String(appId || ''), by, id].join('\n')).digest('hex')}`;
}

/** Does the durable turn receipt prove this operation committed? It survives later turns, edits and rollbacks. */
async function turnOperationCommitted(raw, change) {
    const operationId = change && change.operationId;
    const generation = change && change.generation;
    if (!operationId || !generation || !generation.objectId || !generation.contentHash) return false;
    const receipt = await raw.prepare(`SELECT operation_id, object_id, content_hash, size_bytes, rotation
        FROM media_image_turn_receipts WHERE operation_id = ?`).get(operationId);
    if (!receipt) return false;
    return receipt.object_id === generation.objectId
        && receipt.content_hash === generation.contentHash
        && Number(receipt.size_bytes) === Number(generation.sizeBytes)
        && Number(receipt.rotation) === Number(generation.rotation);
}

/**
 * After the work ran but the transaction reported an error (a lost COMMIT acknowledgement, a dropped connection),
 * PostgreSQL may still be committing it. Take the object's row lock first: every turn holds that lock from its
 * first statement until it ends, so once this transaction has it the earlier one has committed or rolled back
 * for good, and the receipt read after it is definitive. Throws when that cannot be learnt (the database is
 * unavailable or the lock does not come within VERIFY_LOCK_TIMEOUT).
 */
const VERIFY_LOCK_TIMEOUT = '10s';
async function settleTurn(raw, change) {
    return await raw.tx(async () => {
        await raw.prepare(`SELECT set_config('lock_timeout', '${VERIFY_LOCK_TIMEOUT}', true)`).get();
        await raw.prepare('SELECT id FROM media_objects WHERE id = ? FOR UPDATE').get(change.generation.objectId);
        return await turnOperationCommitted(raw, change);
    }, { retries: 0 });
}

/**
 * The outer transaction owns the metadata/location switch: new pixels live in a fresh generation file that
 * no reader can reach until this transaction commits its location pointer. No automatic transaction retry may
 * replay a filesystem write. A file is removed only when the rollback is definitive: the work itself failed (no
 * COMMIT was ever sent), or the settled receipt check above proves the turn did not commit. A committed receipt
 * proves success even when a newer turn committed first; an outcome that cannot be settled keeps every file.
 */
async function rotationTransaction(raw, work) {
    if (raw.inTransaction()) throw new Error('The outer rotation transaction must stage the turn');
    let change = null;
    let workDone = false;
    let workResult;
    try {
        const result = await raw.tx(async () => {
            const value = await work((staged) => { change = staged; });
            workResult = value;
            workDone = true;
            return value;
        }, { retries: 0 });
        return result;
    } catch (err) {
        if (change && !workDone) {
            // The work threw, so COMMIT was never sent: the transaction rolled back. Remove only the fresh
            // uncommitted generation and its original link; the committed generation was never touched.
            try { change.cleanup(); } catch (cleanupErr) {
                console.error('[Media] Could not remove uncommitted turn file:', cleanupErr.message);
            }
        } else if (change && change.generation && change.generation.contentHash) {
            let committed = null;
            try {
                committed = await settleTurn(raw, change);
            } catch (verifyErr) {
                console.error('[Media] Could not settle whether the turn committed:', verifyErr.message);
            }
            if (committed === true) {
                // The database committed this operation even though its acknowledgement was lost (possibly
                // followed by a newer turn): report success with the current committed generation and leave
                // every committed file in place.
                if (typeof model.getObject === 'function') {
                    try {
                        const current = await model.getObject(change.generation.objectId);
                        if (current) return current;
                    } catch { /* fall through to the callback result */ }
                }
                if (workResult !== undefined) return workResult;
                return null;
            } else if (committed === false) {
                // Settled under the row lock: the transaction did not commit, so its fresh files are unreachable.
                try { change.cleanup(); } catch (cleanupErr) {
                    console.error('[Media] Could not remove uncommitted turn file:', cleanupErr.message);
                }
            } else {
                // Unknown outcome: leave both generation files in place. Public reads follow the database's
                // committed location pointer, so they still serve only a complete committed generation, and a
                // purge erases whichever generation was not kept.
                console.warn('[Media] Turn commit state unknown; leaving the new generation file in place');
            }
        }
        if (err instanceof RotateError || !change) throw err;
        throw new RotateError('media.rotate.failed', 422, `The picture could not be turned: ${String(err.message || err).slice(0, 200)}`);
    }
}

function createTurnStage() {
    const created = [];
    return {
        operationId: null,
        generation: null,
        created,
        cleanup() {
            while (created.length) removeQuietly(created.pop());
        },
    };
}

/**
 * Turn one stored picture clockwise. The locked current row and its committed local generation stay
 * authoritative; a fresh generation file, the new checksum/metadata, the committed location pointer and the
 * operation receipt are written together. Returns the current committed object row.
 */
async function rotateObject(obj, degrees, options = {}) {
    if (!obj || !obj.id) throw new RotateError('media.object.not_found', 404, 'No such object');
    const raw = database.getDb();
    const { by = 'unknown', extraMetadata = null, sharp = null, stage = null } = options;
    if (!stage) {
        // Standalone/manual calls own the transaction; a model commit passes its outer stage.
        return await rotationTransaction(raw, (register) => rotateObject(obj, degrees, { ...options, stage: register }));
    }
    let operationId = operationIdOf(options, obj.id, degrees, obj.app_id);
    const staged = createTurnStage();
    staged.operationId = operationId;
    stage(staged);
    const current = await raw.prepare('SELECT * FROM media_objects WHERE id = ? FOR UPDATE').get(obj.id);
    if (!current) throw new RotateError('media.object.not_found', 404, 'No such object');
    if (!IMAGE_TYPES.includes(String(current.mime_type || '').toLowerCase())) throw new RotateError('media.rotate.not_image', 415, 'Only a JPEG, PNG or WebP picture can be turned');
    if (current.lifecycle_status !== 'ready') throw new RotateError('media.rotate.not_ready', 409, 'The picture is not ready');
    if (current.legacy_ref) throw new RotateError('media.rotate.legacy', 409, 'A legacy picture is turned through its own product');
    // Idempotent replay: an operation id with a durable receipt already committed, even if later turns/edits came after.
    const receiptOf = (id) => raw.prepare(`SELECT operation_id, object_id, actor, degrees, rotation, content_hash, new_key
        FROM media_image_turn_receipts WHERE operation_id = ?`).get(id);
    let prior = await receiptOf(operationId);
    if (!prior && options.operationId != null) {
        // The previous release stored an Idempotency-Key as sent: a retry of a turn it committed (its reply lost in
        // the restart) is answered from that receipt. Only the caller's own receipt on this very picture counts, so
        // someone else's use of the same key still neither answers nor blocks this turn.
        const legacy = await receiptOf(String(options.operationId));
        if (legacy && legacy.object_id === current.id && legacy.actor === String(by).slice(0, 200)) prior = legacy;
    }
    if (prior) {
        if (prior.object_id !== current.id || Number(prior.degrees) !== Number(degrees)) {
            throw new RotateError('media.rotate.idempotency_conflict', 409, 'This operation id was already used for a different turn');
        }
        // A click id comes from the picture it was made on. Turned right and back left, a PNG is the same bytes
        // again, so a new click there repeats an old id: it is a retry only when that turn made the stored copy
        // now; otherwise it is a new click and turns the picture, under an id of its own. The stored copy is the
        // database's local location (one per object), whatever its file looks like: a failed lookup fails the turn,
        // and a new click on a picture whose local copy is gone is refused below like any other turn, never
        // answered as done with nothing turned.
        const storedKey = async () => {
            const local = (await model.listLocations(current.id)).find((l) => l.provider === 'local');
            return local ? local.key : null;
        };
        const freshClick = options.operationId == null && options.fromHash
            && String(current.content_hash || '') === options.fromHash
            && prior.new_key !== await storedKey();
        if (!freshClick) return await model.getObject(current.id);
        operationId = `${operationId}:${crypto.randomUUID()}`;
        staged.operationId = operationId;
    }
    // Not a replay: a click made on an older picture than the committed one is stale, not a second turn.
    if (options.fromHash && String(current.content_hash || '') !== options.fromHash) {
        throw new RotateError('media.rotate.stale', 412, 'The picture changed since this turn was asked for; load it again and turn it from there');
    }
    const local = await localCopy(current);
    const expectedHash = current.content_hash || local.checksum || null;
    if (expectedHash && !await reconcileLocalCopy(local.key, String(expectedHash))) {
        throw new RotateError('media.rotate.conflict', 409, 'The stored picture does not match its committed checksum; try again');
    }
    const oldKey = local.key;
    // Keep the uploader's first copy; unrelated I/O failures are not "already kept".
    const originalPath = `${oldKey}.original`;
    try { fs.copyFileSync(oldKey, originalPath, fs.constants.COPYFILE_EXCL); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
    // One turn segment past the generation root: a name never grows with the number of turns.
    const newKey = generations.nextKey(oldKey);
    const tmp = path.join(path.dirname(newKey), `.${path.basename(newKey)}.tmp`);
    staged.generation = { objectId: current.id, operationId, oldKey, newKey, contentHash: null, sizeBytes: null, rotation: null };
    const lib = sharp || require('sharp');
    try {
        const image = lib(oldKey, { limitInputPixels: 40_000_000, failOn: 'error', animated: false });
        const meta = await image.metadata();
        const format = meta.format === 'jpg' ? 'jpeg' : meta.format;
        if (!['jpeg', 'png', 'webp'].includes(format) || !meta.width || !meta.height) throw new RotateError('media.rotate.not_image', 415, 'The stored file is not a decodable picture');
        const turned = lib(oldKey, { limitInputPixels: 40_000_000, failOn: 'error', animated: false }).rotate(degrees);
        const out = format === 'jpeg' ? turned.jpeg({ quality: 92, mozjpeg: true }) : format === 'png' ? turned.png() : turned.webp({ quality: 92 });
        try {
            await out.toFile(tmp);
            fs.renameSync(tmp, newKey);
        } catch (err) {
            removeQuietly(tmp);
            throw err;
        }
        staged.created.push(newKey);
        const size = fs.statSync(newKey).size;
        const hash = await sha256File(newKey);
        const md = model.parseJson(current.metadata, {});
        const previous = Number(md.rotation) || 0;
        const rotation = (previous + degrees) % 360;
        const audit = Array.isArray(md.rotation_audit) ? md.rotation_audit.slice(-19) : [];
        const entry = { by: String(by).slice(0, 200), degrees, at: new Date().toISOString() };
        audit.push(entry);
        const metadata = {
            ...md,
            ...(extraMetadata || {}),
            rotation,
            orientation_status: extraMetadata && extraMetadata.orientation_source === 'model' ? 'orientation applied by model' : 'rotated by hand',
            rotation_audit: audit,
            rotation_original_kept: true,
        };
        // Keep the uploader's original beside this committed generation too (hard link: no duplicate bytes).
        const originalLink = `${newKey}.original`;
        try { fs.linkSync(originalPath, originalLink); staged.created.push(originalLink); }
        catch (err) {
            if (err.code !== 'EEXIST') {
                fs.copyFileSync(originalPath, originalLink, fs.constants.COPYFILE_EXCL);
                staged.created.push(originalLink);
            }
        }
        staged.generation = { objectId: current.id, operationId, oldKey, newKey, contentHash: hash, sizeBytes: size, rotation, audit: entry };
        const fields = { size_bytes: size, content_hash: hash, metadata };
        if (current.canonical_provider === 'local'
            || (current.canonical_provider == null && (current.canonical_key == null || current.canonical_key === oldKey))) {
            fields.canonical_provider = 'local';
            fields.canonical_key = newKey;
        }
        await model.updateObject(current.id, fields);
        await model.upsertLocation(current.id, { provider: 'local', key: newKey, state: 'present', size_bytes: size, checksum: hash, verified: true });
        await raw.prepare(`INSERT INTO media_image_turn_receipts
            (operation_id, object_id, actor, degrees, rotation, content_hash, size_bytes, old_key, new_key, audit_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(operationId, current.id, String(by).slice(0, 200), degrees, rotation, hash, size, oldKey, newKey, entry.at);
        return await model.getObject(current.id);
    } catch (err) {
        if (err instanceof RotateError) throw err;
        throw new RotateError('media.rotate.failed', 422, `The picture could not be turned: ${String(err.message || err).slice(0, 200)}`);
    }
}

module.exports = { rotateObject, rotationTransaction, reconcileLocalCopy, degreesOf, fromHashOf, RotateError, IMAGE_TYPES };
