'use strict';

const { validate } = require('openvibe-contracts');
const iso = (v) => new Date(v).toISOString();

function projectLifecycle(row) {
    return row.state === 'interrupted'
        ? { state: 'interrupted', interrupted_at: iso(row.interrupted_at), rejoin_until_at: iso(row.rejoin_until_at),
            reason: row.interruption_reason }
        : row.state === 'ended'
            ? { state: 'ended', ended_at: iso(row.ended_at), reason: row.end_reason }
            : { state: 'live' };
}

function projectBroadcast(row, sealed) {
    const parts = sealed.map((p) => ({
        part_id: p.part_id, from_ms: Number(p.from_ms), to_ms: Number(p.to_ms), playback: null,
    }));
    const gaps = [];
    for (let i = 1; i < parts.length; i++) {
        if (parts[i].from_ms > parts[i - 1].to_ms) {
            gaps.push({ from_ms: parts[i - 1].to_ms, to_ms: parts[i].from_ms, reason: sealed[i].gap_reason });
        }
    }
    const lifecycle = projectLifecycle(row);
    // No calibrated UTC, compressed playback map, or lineage is
    // invented by this recorder ownership slice.
    const value = {
        object_id: row.object_id, revision: Number(row.revision), lifecycle, parts, gaps,
        lineage: { previous_object_id: null, next_object_id: null },
        started_at: null, snapshot_at: iso(row.changed_at),
    };
    if (!validate('media.broadcast@1', value).valid) throw Error('Broadcast data failed its released wire schema');
    return value;
}

module.exports = { projectBroadcast, projectLifecycle };
