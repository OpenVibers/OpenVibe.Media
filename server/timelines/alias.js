'use strict';

const db = require('../db/database');

const OBJECT = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const STREAM = /^(?:live:|stream:)?([1-9][0-9]{0,15})$/;

/** Resolve a canonical object id, or a Live stream id, to the recording/broadcast media object id. */
async function resolveObjectId(raw) {
    const value = String(raw || '');
    if (OBJECT.test(value)) return value;
    const match = STREAM.exec(value);
    if (!match) return value;
    const digits = match[1];
    const streamId = Number(digits);
    if (!Number.isSafeInteger(streamId) || String(streamId) !== digits) return value;
    const aliases = await db.all(
        'SELECT object_id FROM media_broadcast_live_aliases WHERE live_stream_id = ? ORDER BY object_id LIMIT 2', [streamId]);
    if (aliases.length) {
        if (aliases.length === 1 && OBJECT.test(aliases[0].object_id)) return aliases[0].object_id;
        return value;
    }
    const recording = await db.get(
        'SELECT object_id FROM media_recordings WHERE app_id = ? AND group_key = ?', ['live', `stream:${streamId}`]);
    const id = recording && recording.object_id;
    return typeof id === 'string' && OBJECT.test(id) ? id : value;
}

module.exports = { resolveObjectId };
