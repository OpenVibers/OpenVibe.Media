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

/**
 * Parse one Range header over a `length`-byte body into the capped window to serve.
 * Returns { start, end } (inclusive, at most MAX_RANGE_BYTES, end at EOF for suffix windows),
 * false when the range is syntactically valid but unsatisfiable (416), and null when the header
 * is absent or malformed (ignore it and serve the whole body, per RFC 9110 §14.2). The unit is
 * case-insensitive; a suffix window larger than the cap slides to EOF — the last MAX bytes —
 * instead of truncating the end away. Multi-range headers are ignored whole.
 */
function parseRangeHeader(header, length) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(String(header || '').trim());
    if (!m || (!m[1] && !m[2])) return null;
    if (!m[1]) {
        const suffix = Number(m[2]);
        if (suffix <= 0) return false;
        let start = Math.max(0, length - suffix);
        const end = length - 1;
        if (start > end) return false;
        if (end - start + 1 > MAX_RANGE_BYTES) start = end - MAX_RANGE_BYTES + 1;
        return { start, end };
    }
    const start = Number(m[1]);
    const end = m[2] ? Math.min(Number(m[2]), length - 1) : length - 1;
    if (start >= length || end < start) return false;
    return { start, end: clampRangeEnd(start, end, length) };
}

module.exports = { MAX_RANGE_BYTES, clampRangeEnd, parseRangeHeader };
