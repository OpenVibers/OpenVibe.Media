'use strict';
/**
 * Bound playback seeks to a 32 MiB window. A raw file's open-ended Range is
 * also the standard download-resume request: it must reach actual EOF.
 * HLS segments keep their bounded parser, including open-ended segment seeks.
 */
const MAX_RANGE_BYTES = 32 * 1024 * 1024;

/** The inclusive end of [start, end] over a `length`-byte body, clamped to the seek cap. */
function clampRangeEnd(start, end, length) {
    return Math.min(end, length - 1, start + MAX_RANGE_BYTES - 1);
}

/** Check the exact upstream window before using it as a segment slice. A packed
 * segment knows the minimum chunk length needed to contain it, not the chunk's
 * total. An unpacked object with a known full size must match that size. */
function matchesUpstreamRange(headerValue, start, end, { minimumLength = end + 1, exactLength } = {}) {
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(String(headerValue || '').trim());
    if (!m || Number(m[1]) !== start || Number(m[2]) !== end) return false;
    const total = Number(m[3]);
    return Number.isSafeInteger(total) && total > end && total >= minimumLength
        && (exactLength === undefined || total === exactLength);
}

/** Parse a single Range into an inclusive window. False means unsatisfiable
 * (416); null means absent or ignored (whole response). A capped suffix still
 * reaches EOF. A raw-file caller can ask to complete an open-ended resume. */
function parseRangeHeader(header, length, { completeOpenEnded = false } = {}) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(String(header || '').trim());
    if (!m || (!m[1] && !m[2])) return null;
    if (!m[1]) {
        const suffix = Number(m[2]);
        if (suffix <= 0 || length <= 0) return false;
        return { start: Math.max(0, length - Math.min(suffix, MAX_RANGE_BYTES)), end: length - 1 };
    }
    const start = Number(m[1]);
    const end = m[2] ? Math.min(Number(m[2]), length - 1) : length - 1;
    if (start >= length || end < start) return false;
    return { start, end: !m[2] && completeOpenEnded ? end : clampRangeEnd(start, end, length) };
}

module.exports = { MAX_RANGE_BYTES, clampRangeEnd, parseRangeHeader, matchesUpstreamRange };
