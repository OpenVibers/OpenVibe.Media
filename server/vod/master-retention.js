'use strict';
/**
 * OpenVibe.Media — may a WebM recording's lossless .master.mkv be removed now?
 *
 * The master is the recording's crash-repair copy: finalize rebuilds a truncated WebM from it and the health job
 * recovers a broken one from it. It goes only on positive evidence that the served file no longer needs it, and every
 * path that removes a master asks here: finalize (server/vod/finalize.js) and the health job's clean scan
 * (server/vod/health-job.js). The health job's master sweep leaves a master whose VOD still exists to that scan, and
 * keeps the master of a removed VOD that is still held. A doubt keeps the master, and the reason is logged:
 *
 *   held               the VOD's object is under a retention hold, or a broadcast part uses the recording as its source
 *   master_unreadable  the master's size could not be read
 *   master_unmeasured  the master's own length could not be measured (a failed probe is not "nothing to keep")
 *   finalize_issues    finalize noted a failed merge or remux, or a doubtful duration
 *   decode_unverified  the served file's decode check did not pass (it timed out, could not run, or found errors); the
 *                      health job's clean scan runs that check itself before a master goes, and cannot on an offloaded file
 *   served_short       the served file is more than SLACK_S shorter than the master
 *
 * → { remove: true, reason: 'verified' | 'empty' } or { remove: false, reason }. A master under EMPTY_BYTES is a
 * container header at most (nothing to repair from) and goes unless held. A failed hold lookup throws: the caller
 * keeps the master.
 */
const fs = require('fs');
const db = require('../db/database');

const SLACK_S = 8;
const EMPTY_BYTES = 1024;

/** Held for a master: the VOD's object (or a clip-of source) is held, or a broadcast part protects the recording. */
async function held(vod) {
    if (vod.object_id && await require('../objects/model').isHeld(vod.object_id)) return true;
    if (vod.id != null && await require('../broadcasts/legacy-protection').isProtected(vod.id)) return true;
    // A row whose object was projected under its legacy ref (an older release) has no object_id on the row yet.
    if (vod.id != null && !vod.object_id) {
        const rows = await db.all('SELECT id FROM media_objects WHERE legacy_ref LIKE ?', [`legacy:%:vod:${vod.id}`]);
        for (const r of rows) if (await require('../objects/model').isHeld(r.id)) return true;
    }
    return false;
}

async function verdict(vod, { masterPath, masterSeconds = 0, servedSeconds = 0, issues = [], decodeOk = true } = {}) {
    if (await held(vod)) return { remove: false, reason: 'held' };
    let size;
    try { size = fs.statSync(masterPath).size; } catch { return { remove: false, reason: 'master_unreadable' }; }
    if (size < EMPTY_BYTES) return { remove: true, reason: 'empty' };
    if (!(Number(masterSeconds) > 0)) return { remove: false, reason: 'master_unmeasured' };
    if (issues && issues.length) return { remove: false, reason: 'finalize_issues' };
    if (!decodeOk) return { remove: false, reason: 'decode_unverified' };
    if (!(Number(servedSeconds) >= Number(masterSeconds) - SLACK_S)) return { remove: false, reason: 'served_short' };
    return { remove: true, reason: 'verified' };
}

module.exports = { verdict, held, SLACK_S, EMPTY_BYTES };
