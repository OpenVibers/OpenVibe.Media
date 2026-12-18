'use strict';

// Listed parts remain protected even when their writer died, the broadcast
// ended, or their bytes are merely sealed. A future authorized handoff to
// canonical playback must be explicit. No age/mtime can prove one here.
const db = require('../db/database');
const UNPROTECTED = 'NOT EXISTS (SELECT 1 FROM media_broadcast_parts bp WHERE bp.legacy_vod_id = v.id)';

async function isProtected(vodId) {
    return Boolean(await db.get('SELECT 1 FROM media_broadcast_parts WHERE legacy_vod_id = ?', [vodId]));
}

module.exports = { isProtected, UNPROTECTED };
