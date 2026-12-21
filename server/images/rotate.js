'use strict';
/**
 * Turning a stored picture by hand (pictures, 2026-11-11 part 4).
 *
 * A quarter turn is applied to the stored pixels, so every size of the picture follows: the variants are made from
 * the same file, and their cache key carries its name and modification time, so the next request makes new ones.
 * The file the uploader gave us is never destroyed: before the first turn it is copied beside the stored copy as
 * `<file>.original`, and later turns operate on the last committed copy. Each turn is recorded with who made it
 * and when in the object's metadata, which is what the audit reads.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const model = require('../objects/model');
const database = require('../db/database');

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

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

/** The local copy the bytes are stored in, or a refusal: a picture on a remote copy is not turned in place. */
async function localCopy(obj) {
    const locations = await model.listLocations(obj.id);
    const local = locations.find((l) => l.provider === 'local' && l.state === 'present' && l.key && fs.existsSync(l.key));
    if (!local) throw new RotateError('media.rotate.no_local_copy', 409, 'This picture is not stored on this host, so it cannot be turned in place');
    return local;
}

/**
 * If a failed turn published its staged pixels just before rollback released the row lock,
 * its hard-linked prior is still beside the picture. Put that committed generation back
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

/** Does the committed row, location and audit already carry this staged turn generation? */
async function turnGenerationCommitted(raw, change) {
    const generation = change && change.generation;
    if (!generation || !generation.objectId || !generation.contentHash) return false;
    const current = await raw.prepare('SELECT content_hash, size_bytes, metadata FROM media_objects WHERE id = ?').get(generation.objectId);
    if (!current || current.content_hash !== generation.contentHash) return false;
    if (generation.sizeBytes != null && Number(current.size_bytes) !== Number(generation.sizeBytes)) return false;
    const md = model.parseJson(current.metadata, {});
    if (Number(md.rotation) !== Number(generation.rotation)) return false;
    const audit = Array.isArray(md.rotation_audit) ? md.rotation_audit : [];
    const last = audit[audit.length - 1];
    if (!last || !generation.audit || last.by !== generation.audit.by
        || Number(last.degrees) !== Number(generation.audit.degrees) || last.at !== generation.audit.at) return false;
    const location = await raw.prepare("SELECT checksum, size_bytes FROM media_locations WHERE object_id = ? AND provider = 'local'").get(generation.objectId);
    if (!location || location.checksum !== generation.contentHash) return false;
    if (generation.sizeBytes != null && Number(location.size_bytes) !== Number(generation.sizeBytes)) return false;
    return true;
}

/**
 * The outer transaction owns the pixel swap: nested savepoints may finish while model work
 * and the activity binding are still being written. No automatic transaction retry may
 * replay a filesystem mutation. Staging keeps the old file readable through all SQL writes.
 */
async function rotationTransaction(raw, work) {
    if (raw.inTransaction()) throw new Error('The outer rotation transaction must stage the turn');
    let change = null;
    let workResult;
    try {
        const result = await raw.tx(async () => {
            const value = await work((staged) => { change = staged; });
            workResult = value;
            if (change) change.publish();
            return value;
        }, { retries: 0 });
        if (change) change.discard();
        return result;
    } catch (err) {
        if (change) {
            let committed = false;
            let uncertain = false;
            try {
                committed = await turnGenerationCommitted(raw, change);
            } catch (verifyErr) {
                uncertain = true;
                console.error('[Media] Could not verify whether the turn committed:', verifyErr.message);
            }
            if (committed) {
                // The database committed this generation even though its acknowledgement was lost:
                // keep its pixels and remove only staging, never restore the prior inode underneath it.
                // Report success with the committed generation so a manual retry does not turn it twice.
                change.discard();
                if (workResult !== undefined) return workResult;
                if (change.generation && change.generation.objectId && typeof model.getObject === 'function') {
                    try { return await model.getObject(change.generation.objectId); } catch { /* fall through */ }
                }
                return null;
            } else if (!uncertain) {
                try { await change.rollback(); } catch (restore) {
                    // Leave the prior inode on disk if storage cannot restore it; never silently
                    // delete the only rollback copy after a second I/O failure.
                    console.error('[Media] Could not restore the pre-turn file:', restore.message);
                    throw restore;
                }
            } else {
                // An unknown outcome must not overwrite pixels that may belong to the committed turn.
                // Leave the prior inode on disk as the only recovery copy.
                console.warn('[Media] Turn commit state unknown; leaving staged prior file in place');
            }
        }
        if (err instanceof RotateError || !change) throw err;
        throw new RotateError('media.rotate.failed', 422, `The picture could not be turned: ${String(err.message || err).slice(0, 200)}`);
    }
}

function stageTurn(file, tmp) {
    const prior = `${tmp}.previous`;
    let published = false;
    let publishedStat = null;
    const remove = (p) => { try { fs.unlinkSync(p); } catch (err) {
        if (err.code !== 'ENOENT') console.warn('[Media] Could not remove turn staging:', err.message);
    } };
    const discard = () => { remove(tmp); remove(prior); };
    const change = {
        generation: null,
        publish() {
            fs.linkSync(file, prior);
            const stat = fs.statSync(tmp);
            fs.renameSync(tmp, file);
            publishedStat = stat;
            published = true;
        },
        discard,
        async rollback() {
            if (published) {
                let current = null;
                try { current = fs.statSync(file); } catch (err) {
                    if (err.code !== 'ENOENT') throw err;
                }
                let sameGeneration = false;
                if (!current) sameGeneration = true;
                else if (publishedStat && current.dev === publishedStat.dev && current.ino === publishedStat.ino) {
                    const expected = change.generation && change.generation.contentHash;
                    if (!expected) sameGeneration = true;
                    else {
                        try { sameGeneration = await sha256File(file) === expected; } catch { sameGeneration = false; }
                    }
                }
                // A newer turn may own the path after this transaction rolled back and released
                // its row lock; never overwrite newer pixels with this turn's prior inode.
                if (sameGeneration) {
                    try { fs.renameSync(prior, file); } catch (err) {
                        if (err.code !== 'ENOENT') throw err;
                    }
                }
                published = false;
            }
            discard();
        },
    };
    return change;
}

/**
 * Turn one stored picture clockwise. The locked current row and its local copy stay
 * authoritative; audit metadata and the new checksum are committed together with the turn.
 */
async function rotateObject(obj, degrees, options = {}) {
    if (!obj || !obj.id) throw new RotateError('media.object.not_found', 404, 'No such object');
    const raw = database.getDb();
    const { by = 'unknown', extraMetadata = null, sharp = null, stage = null } = options;
    if (!stage) {
        // Standalone/manual calls own the transaction; a model commit passes its outer stage.
        return await rotationTransaction(raw, (register) => rotateObject(obj, degrees, { ...options, stage: register }));
    }
    const current = await raw.prepare('SELECT * FROM media_objects WHERE id = ? FOR UPDATE').get(obj.id);
    if (!current) throw new RotateError('media.object.not_found', 404, 'No such object');
    if (!IMAGE_TYPES.includes(String(current.mime_type || '').toLowerCase())) throw new RotateError('media.rotate.not_image', 415, 'Only a JPEG, PNG or WebP picture can be turned');
    if (current.lifecycle_status !== 'ready') throw new RotateError('media.rotate.not_ready', 409, 'The picture is not ready');
    if (current.legacy_ref) throw new RotateError('media.rotate.legacy', 409, 'A legacy picture is turned through its own product');
    const local = await localCopy(current);
    const expectedHash = current.content_hash || local.checksum || null;
    if (expectedHash && !await reconcileLocalCopy(local.key, String(expectedHash))) {
        throw new RotateError('media.rotate.conflict', 409, 'The stored picture does not match its committed checksum; try again');
    }
    const lib = sharp || require('sharp');
    const tmp = path.join(path.dirname(local.key), `.${path.basename(local.key)}.${crypto.randomUUID()}.rotate`);
    const staged = stageTurn(local.key, tmp);
    stage(staged);
    try {
        // Keep the uploader's first copy; unrelated I/O failures are not "already kept".
        try { fs.copyFileSync(local.key, `${local.key}.original`, fs.constants.COPYFILE_EXCL); }
        catch (err) { if (err.code !== 'EEXIST') throw err; }
        const image = lib(local.key, { limitInputPixels: 40_000_000, failOn: 'error', animated: false });
        const meta = await image.metadata();
        const format = meta.format === 'jpg' ? 'jpeg' : meta.format;
        if (!['jpeg', 'png', 'webp'].includes(format) || !meta.width || !meta.height) throw new RotateError('media.rotate.not_image', 415, 'The stored file is not a decodable picture');
        const turned = lib(local.key, { limitInputPixels: 40_000_000, failOn: 'error', animated: false }).rotate(degrees);
        const out = format === 'jpeg' ? turned.jpeg({ quality: 92, mozjpeg: true }) : format === 'png' ? turned.png() : turned.webp({ quality: 92 });
        await out.toFile(tmp);
        const size = fs.statSync(tmp).size;
        const hash = await sha256File(tmp);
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
        staged.generation = { objectId: current.id, contentHash: hash, sizeBytes: size, rotation, audit: entry };
        await model.updateObject(current.id, { size_bytes: size, content_hash: hash, metadata });
        await model.upsertLocation(current.id, { provider: 'local', key: local.key, state: 'present', size_bytes: size, checksum: hash, verified: true });
        return await model.getObject(current.id);
    } catch (err) {
        if (err instanceof RotateError) throw err;
        throw new RotateError('media.rotate.failed', 422, `The picture could not be turned: ${String(err.message || err).slice(0, 200)}`);
    }
}

module.exports = { rotateObject, rotationTransaction, reconcileLocalCopy, degreesOf, RotateError, IMAGE_TYPES };
