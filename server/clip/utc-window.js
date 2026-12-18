'use strict';

const { uncovered } = require('./utc-service');

const MAX_ROWS = 512;
const SHA256 = /^[a-f0-9]{64}$/i;

/** Return immutable references to complete, adjacent segments; never trim a playlist's labels to mask wider bytes. */
function exactRows(init, rows, from, to, { INIT_NAME, segmentName }) {
    if (!init || Number(init.seq) !== 0 || !rows.length || rows.length > MAX_ROWS
        || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from) throw uncovered();
    let next = from;
    const chosen = rows.map((r, i) => {
        const start = Number(r.start_ms), end = Number(r.end_ms);
        // V1 covers one decoder configuration; a different init or a non-keyframe start is not certified.
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
            || start !== next || end <= start || end > to || r.keyframe_ms == null || Number(r.keyframe_ms) !== start
            || (r.init_name && r.init_name !== INIT_NAME) || !SHA256.test(String(r.sha256))) throw uncovered();
        next = end;
        return { ...r, seq: i + 1, name: segmentName(i + 1), start_ms: start - from,
            end_ms: end - from, keyframe_ms: start - from, init_name: null };
    });
    if (next !== to || !SHA256.test(String(init.sha256))) throw uncovered();
    return [{ ...init, name: INIT_NAME, start_ms: 0, end_ms: 0, keyframe_ms: null, init_name: null }, ...chosen];
}

module.exports = { exactRows, MAX_ROWS };
