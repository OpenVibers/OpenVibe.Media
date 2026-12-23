'use strict';

/**
 * All-media recap reel (media brain item 167): a bounded "while you were away" reel built from the
 * authorized timeline snapshot's stored markers — never new tracking, never invented moments.
 *
 * GET /v1/timelines/:objectId/recap?max_ms=&span_ms=&limit=
 *   max_ms   total reel budget, 1000..300000, default 30000
 *   span_ms  seconds each pick plays from its marker, 1000..60000, default 5000
 *   limit    at most 12 picks, default 6
 * Picks prefer highlights, then chapters, then restarts; each pick starts at its marker's at_ms and
 * is clipped to the object's known duration and the remaining reel budget (no pick under 1 s).
 * The answer is chronological, carries only marker ids/kinds/times and totals, and degrades to an
 * empty reel with a reason when the timeline has no usable markers.
 */
const DEFAULTS = Object.freeze({ maxMs: 30000, spanMs: 5000, limit: 6 });
const RANGES = Object.freeze({ maxMs: [1000, 300000], spanMs: [1000, 60000], limit: [1, 12] });
const KIND_ORDER = Object.freeze({ highlight: 0, chapter: 1, restart: 2 });
const MIN_PICK_MS = 1000;

function intQuery(query, name, min, max) {
    if (query[name] == null || query[name] === '') return null;
    const raw = String(query[name]);
    if (!/^[0-9]{1,7}$/.test(raw)) return { error: `${name} must be an integer` };
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < min || n > max) return { error: `${name} must be between ${min} and ${max}` };
    return n;
}

function parseQuery(query = {}) {
    const q = query && typeof query === 'object' ? query : {};
    const limit = intQuery(q, 'limit', ...RANGES.limit);
    const maxMs = intQuery(q, 'max_ms', ...RANGES.maxMs);
    const spanMs = intQuery(q, 'span_ms', ...RANGES.spanMs);
    for (const v of [limit, maxMs, spanMs]) if (v && typeof v === 'object') return { ok: false, detail: v.error };
    return {
        ok: true,
        maxMs: maxMs == null ? DEFAULTS.maxMs : maxMs,
        spanMs: spanMs == null ? DEFAULTS.spanMs : spanMs,
        limit: limit == null ? DEFAULTS.limit : limit,
    };
}

function buildRecap(snapshot, query = {}) {
    const parsed = parseQuery(query);
    if (!parsed.ok) throw Object.assign(new Error(parsed.detail), { status: 400, code: 'timeline.invalid_query' });
    if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.object_id !== 'string' || !snapshot.object_id) {
        throw Object.assign(new Error('Timeline unavailable'), { status: 503 });
    }
    const ranges = Array.isArray(snapshot.ranges) ? snapshot.ranges : [];
    const markers = Array.isArray(snapshot.markers) ? snapshot.markers : [];
    let duration = Number.isSafeInteger(snapshot.live_edge_ms) && snapshot.live_edge_ms > 0 ? snapshot.live_edge_ms : 0;
    const intervals = [];
    for (const r of ranges) {
        const from = r && Number(r.from_ms), to = r && Number(r.to_ms);
        if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from) continue;
        intervals.push({ from, to });
        if (to > duration) duration = to;
    }
    const rangeEndAt = (at) => {
        let end = -1;
        for (const r of intervals) if (r.from <= at && at < r.to && r.to > end) end = r.to;
        return end;
    };

    const candidates = [];
    const seen = new Set();
    for (const m of markers) {
        if (!m || typeof m !== 'object') continue;
        const at = Number(m.at_ms);
        if (!Number.isSafeInteger(at) || at < 0 || at >= duration) continue;
        const end = rangeEndAt(at);
        if (end < 0 || end - at < MIN_PICK_MS) continue;
        if (!Object.prototype.hasOwnProperty.call(KIND_ORDER, m.kind)) continue;
        if (typeof m.id !== 'string' || !m.id || m.id.length > 128) continue;
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        candidates.push({ id: m.id, kind: m.kind, at_ms: at, end_ms: end });
    }
    candidates.sort((a, b) => (KIND_ORDER[a.kind] - KIND_ORDER[b.kind]) || (a.at_ms - b.at_ms) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    let remaining = parsed.maxMs;
    const picks = [];
    for (const c of candidates) {
        if (picks.length >= parsed.limit || remaining < MIN_PICK_MS) break;
        const span = Math.min(parsed.spanMs, remaining, c.end_ms - c.at_ms);
        if (span < MIN_PICK_MS) continue;
        picks.push({ marker_id: c.id, kind: c.kind, from_ms: c.at_ms, to_ms: c.at_ms + span, duration_ms: span });
        remaining -= span;
    }
    picks.sort((a, b) => a.from_ms - b.from_ms || (a.marker_id < b.marker_id ? -1 : a.marker_id > b.marker_id ? 1 : 0));
    const totalMs = picks.reduce((n, p) => n + p.duration_ms, 0);
    const out = {
        object_id: snapshot.object_id,
        revision: Number.isSafeInteger(snapshot.revision) ? snapshot.revision : null,
        duration_ms: duration,
        max_ms: parsed.maxMs,
        span_ms: parsed.spanMs,
        picks,
        total_ms: totalMs,
        markers: candidates.length,
        truncated: picks.length < candidates.length,
    };
    if (!picks.length) out.reason = 'no_markers';
    return out;
}

module.exports = { buildRecap, parseQuery, DEFAULTS, RANGES };
