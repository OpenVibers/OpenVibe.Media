/** One-time checks of remote copies made before upload receipts were recorded. */
'use strict';

const db = require('../db/database');
const LIMIT = 10e9; // decimal GB, across B2 and R2, per UTC day
const SHA256 = /^[a-f0-9]{64}$/i;

/** The bytes a copy must hold: the object's current content hash. A location's own checksum is what was recorded when
 *  that copy was written and may be stale (model.js recordCopyChecksum), so it stands in only when the object has none:
 *  a copy holding an old revision is not proven good by its own old hash, nor a copy holding the current one damaged. */
function knownDigest(loc, obj) {
    const value = obj.content_hash || loc.checksum;
    return SHA256.test(value || '') ? value.toLowerCase() : null;
}

async function remaining(now = Date.now()) {
    const day = new Date(now).toISOString().slice(0, 10);
    const row = await db.get('SELECT reserved_bytes FROM media_legacy_audit_days WHERE day = ?', [day]);
    return Math.max(0, LIMIT - Number(row?.reserved_bytes || 0));
}

async function reserve(bytes, now = Date.now()) {
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > LIMIT) return false;
    const day = new Date(now).toISOString().slice(0, 10);
    const row = await db.get(`INSERT INTO media_legacy_audit_days (day, reserved_bytes) VALUES (?, ?)
        ON CONFLICT (day) DO UPDATE SET reserved_bytes = media_legacy_audit_days.reserved_bytes + excluded.reserved_bytes
        WHERE media_legacy_audit_days.reserved_bytes + excluded.reserved_bytes <= ? RETURNING reserved_bytes`, [day, bytes, LIMIT]);
    return !!row;
}

/** Use a native store checksum if it is a whole-file SHA-256. Composite R2 checksums need a read. */
function storeDigest(loc, h) {
    if (loc.provider === 'b2' && SHA256.test(h.metadataSha256 || '')) return h.metadataSha256.toLowerCase();
    if (loc.provider !== 'r2' || !/^[A-Za-z0-9+/]{43}=$/.test(h.checksumSha256 || '')) return null;
    const bytes = Buffer.from(h.checksumSha256, 'base64');
    return bytes.length === 32 ? bytes.toString('hex') : null;
}

/** The bucket a proof is about: the row's own, or the configured one a row without a bucket was looked up in. It is kept
 *  with the proof, so a row that later names another bucket never carries it along (model.js upsertLocation). */
const provenIn = (loc) => loc.bucket ?? require('../vod/vod-storage').bucketFor(loc.provider) ?? null;

async function sameProjection(loc, obj) {
    const current = await db.get(`SELECT l.id FROM media_locations l JOIN media_objects o ON o.id = l.object_id
        WHERE l.id = ? AND l.key = ? AND l.bucket IS NOT DISTINCT FROM ? AND l.provider_checksum IS NULL
          AND l.checksum IS NOT DISTINCT FROM ? AND l.size_bytes IS NOT DISTINCT FROM ?
          AND l.state = ? AND o.content_hash IS NOT DISTINCT FROM ?`,
    [loc.id, loc.key, loc.bucket ?? null, loc.checksum, loc.size_bytes, loc.state, obj.content_hash]);
    return !!current;
}

/** Returns null when no migration verdict can be made, else { state, note, receipt, checksum } with the checksum the row now
 *  records. Never deletes or overwrites a copy. */
async function check(loc, obj, h, { head, read } = {}) {
    if (loc.provider_checksum) return null;
    const expected = knownDigest(loc, obj);
    const digest = storeDigest(loc, h);
    if (digest && (expected || loc.provider === 'r2')) {
        if (!await sameProjection(loc, obj)) return null;
        if (expected && digest !== expected) return { state: 'corrupt', note: 'store SHA-256 differs from recorded content' };
        const saved = await db.run(`UPDATE media_locations SET provider_checksum = ?, checksum = ?, provider_etag = NULL, bucket = ?, updated_at = ov_now()
            WHERE id = ? AND key = ? AND bucket IS NOT DISTINCT FROM ? AND provider_checksum IS NULL AND checksum IS NOT DISTINCT FROM ?
              AND size_bytes IS NOT DISTINCT FROM ? AND state = ?
              AND EXISTS (SELECT 1 FROM media_objects o WHERE o.id = media_locations.object_id
                AND o.content_hash IS NOT DISTINCT FROM ?)`,
        [loc.provider === 'b2' ? h.metadataSha256 : h.checksumSha256, expected || digest, provenIn(loc),
            loc.id, loc.key, loc.bucket ?? null, loc.checksum, loc.size_bytes, loc.state, obj.content_hash]);
        if (saved.changes !== 1) return null;
        return { state: 'present', note: 'store SHA-256 checked by HEAD', receipt: loc.provider === 'b2' ? h.metadataSha256 : h.checksumSha256, checksum: expected || digest };
    }
    const size = Number(h.size);
    if (!read || !head || !h.etag || !await reserve(size)) return null;
    // The reader may take no more than was reserved: a copy that grew after the HEAD is refused by the reader,
    // not after its bytes were paid for. The bucket is the row's, so a copy elsewhere is never read for it.
    const actual = await read(loc.provider, loc.key, { maxBytes: size, bucket: loc.bucket ?? null });
    if (!actual || !SHA256.test(actual.sha256 || '') || Number(actual.size) !== size) return null;
    const after = await head(loc.provider, loc.key, loc.bucket);
    if (!after || after.etag !== h.etag || Number(after.size) !== Number(h.size)) return null;
    if (!await sameProjection(loc, obj)) return null;
    const matches = !expected || actual.sha256.toLowerCase() === expected;
    const saved = await db.run(`UPDATE media_locations SET provider_checksum = ?, provider_etag = ?, checksum = ?, bucket = ?, updated_at = ov_now()
        WHERE id = ? AND key = ? AND bucket IS NOT DISTINCT FROM ? AND provider_checksum IS NULL AND checksum IS NOT DISTINCT FROM ?
          AND size_bytes IS NOT DISTINCT FROM ? AND state = ?
          AND EXISTS (SELECT 1 FROM media_objects o WHERE o.id = media_locations.object_id
            AND o.content_hash IS NOT DISTINCT FROM ?)`,
    [actual.sha256.toLowerCase(), h.etag, matches ? actual.sha256.toLowerCase() : expected, provenIn(loc), loc.id, loc.key, loc.bucket ?? null,
        loc.checksum, loc.size_bytes, loc.state, obj.content_hash]);
    if (saved.changes !== 1) return null;
    return { state: matches ? 'present' : 'corrupt', note: matches ? 'one-time SHA-256 read, revision retained' : 'one-time SHA-256 read differs from recorded content', receipt: actual.sha256.toLowerCase(),
        checksum: matches ? actual.sha256.toLowerCase() : expected };
}

module.exports = { check, provenIn, remaining, reserve, storeDigest, LIMIT };
