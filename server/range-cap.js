'use strict';
/**
 * Per-request Range cap for Media's byte serving (plan-agent-web item 15, first slice).
 *
 * One Range request may carry at most MAX_RANGE_BYTES: players simply re-request the next chunk,
 * while a flood cannot pull a whole recording in a single 206. Both serving paths clamp through
 * clampRangeEnd — HLS slices (server/objects/routes.js sliceRange, where segments are naturally
 * small) and whole-file streaming (server/public/routes.js streamFileWithRange).
 */
const MAX_RANGE_BYTES = 32 * 1024 * 1024;

/** The inclusive end of [start, end] over a `length`-byte body, clamped to the per-request cap. */
function clampRangeEnd(start, end, length) {
    return Math.min(end, length - 1, start + MAX_RANGE_BYTES - 1);
}

module.exports = { MAX_RANGE_BYTES, clampRangeEnd };
