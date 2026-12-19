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
    const streamId = Number(match[1]);
    try {
        const aliases = await db.all(
            'SELECT object_id FROM media_broadcast_live_aliases WHERE live_stream_id = ? ORDER BY object_id LIMIT 2', [streamId]);
        if (aliases.length === 1 && OBJECT.test(aliases[0].object_id)) return aliases[0].object_id;
        if (aliases.length > 1) return value;
    } catch { /* alias table unavailable: fall through to the recording group key */ }
    try {
        const recording = await require('../vod/recordings').byKey('live', `stream:${streamId}`);
        const id = recording && (recording.id || recording.object_id);
        if (typeof id === 'string' && OBJECT.test(id)) return id;
    } catch { /* not a Live recording: timeline lookup answers not found */ }
    return value;
}

module.exports = { resolveObjectId };
