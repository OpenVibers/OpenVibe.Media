'use strict';

// No generic VOD locator, local pathname, bucket key, grant, router, or
// issuer. Only already-trusted private source rows can be claimed here.
const SOURCE_ID = /^src_[0-9a-f]{32}$/;

function privateFailure(err) {
    const sqlstate = err?.cause?.code || err?.code;
    if (['42501', '42P01', '3F000'].includes(sqlstate)) {
        throw Object.assign(Error('Dedicated recorder source authority is unavailable'), {
            status: 503, code: 'media.broadcast.unavailable',
        });
    }
    throw err;
}

async function lockSource(t, req) {
    try {
        return await t.prepare(`SELECT source_id FROM media_recorder_private.sources WHERE source_id=? AND object_id=?
            AND owner_subject=? AND live_stream_id=? AND source_key=? AND canonical_visibility=?
            AND claimed_at IS NULL AND retired IS FALSE FOR UPDATE`)
            .get(req.sourceId, req.objectId, req.actor, req.liveStreamId, req.sourceKey, req.visibility);
    } catch (err) { privateFailure(err); }
}

async function lockReservation(t, req, digest) {
    try {
        return await t.prepare(`SELECT expires_at FROM media_recorder_private.reservations
            WHERE reservation_digest=? AND source_id=? AND consumed_at IS NULL FOR UPDATE`).get(digest, req.sourceId);
    } catch (err) { privateFailure(err); }
}

async function claimSource(t, req, digest, admittedAt) {
    try {
        await t.prepare('UPDATE media_recorder_private.reservations SET consumed_at=? WHERE reservation_digest=?')
            .run(admittedAt, digest);
        await t.prepare(`UPDATE media_recorder_private.sources SET claimed_at=?,generation=?
            WHERE source_id=?`).run(admittedAt, req.generation, req.sourceId);
    } catch (err) { privateFailure(err); }
}

async function hasObjectParts(db, objectId) {
    return Boolean(await db.prepare(`SELECT 1 FROM media_broadcast_parts WHERE object_id=?
        AND dedicated_source_id IS NOT NULL LIMIT 1`).get(objectId));
}

async function revokeSubjectParts(db, subjects) {
    if (!subjects.length) return [];
    return await db.tx(async (t) => {
        // Include already-tombstoned native objects: the generic erase
        // scan skips them, but they must not become restorable after an
        // account erasure starts. Acquire canonical locks in stable order.
        const targets = await t.prepare(`SELECT o.id FROM media_objects o
            JOIN media_broadcasts b ON b.object_id=o.id
            WHERE b.owner_subject IN (${subjects.map(() => '?').join(',')}) AND EXISTS (
                SELECT 1 FROM media_broadcast_parts p
                WHERE p.object_id=b.object_id AND p.dedicated_source_id IS NOT NULL)
            ORDER BY o.id FOR UPDATE OF o`).all(...subjects);
        for (const {id} of targets) await revokeObject(t, id);
        return targets.map(({id}) => id);
    });
}

// Called within the canonical account tombstone transaction, after its
// object row update acquires the same leading lock as recorder commands.
// Do not End, release storage, or assert deletion from this marker.
async function revokeObject(t, objectId) {
    await t.prepare(`UPDATE media_broadcasts b SET dedicated_revoked_at=clock_timestamp()
        WHERE b.object_id=? AND b.dedicated_revoked_at IS NULL AND EXISTS (
        SELECT 1 FROM media_broadcast_parts p WHERE p.object_id=b.object_id AND p.dedicated_source_id IS NOT NULL)`).run(objectId);
}

async function objectRevoked(db, objectId) {
    return Boolean(await db.prepare(`SELECT 1 FROM media_broadcasts
        WHERE object_id=? AND dedicated_revoked_at IS NOT NULL`).get(objectId));
}

module.exports = { SOURCE_ID, lockSource, lockReservation, claimSource, hasObjectParts, revokeSubjectParts, revokeObject, objectRevoked };
