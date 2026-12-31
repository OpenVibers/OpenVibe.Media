/**
 * OpenVibe.Media — origin reads of native v2 objects: what serving an object without its R2 hot copy costs, measured
 * on the read path (plan new 118; docs/object-model.md#tiering-of-native-objects).
 *
 *   record({ objectId, provider, bytes })  GET /o/:id served the object's bytes from `provider` (local, b2), not from
 *                                          an R2 hot copy: one hot-cache miss and the bytes asked of that origin, in
 *                                          this UTC hour. An image variant (?w=) is a read too: Media's disk sent it
 *                                          ('local', its bytes), or the read that drew it from a remote copy names that
 *                                          provider and the bytes fetched. Buffered in memory, never throws, never waits
 *   flush()                                write the buffer (one upsert per object, hour and provider); one write at
 *                                          a time, a failed one keeps its counts for the next; at shutdown too
 *   stats({ ids, days, now })              per object over the last `days` UTC days (today included): Map(object_id →
 *                                          { misses, bytes, usd }), usd at list price (media.cost_tiers)
 *   summary({ appId, limit, now })         the operator view (/me/ops, the tiering report): every object's 7-day misses,
 *                                          bytes and cost added up, and the objects with the most misses first, so the
 *                                          two promotion thresholds can be picked from real figures before either is on
 *   prune({ now })                         delete hourly rows older than KEEP_DAYS
 *
 * A row is (object, UTC hour, provider) → misses, bytes (media_object_origin_hourly). Nothing about who read is
 * kept or even seen here: no address, hash, user agent or session. Reads are counted whoever makes them, crawlers
 * too: this measures cost, not audience (the viewer thresholds stay the audience rule).
 *
 * The bytes are the bytes asked: the Range length, else the whole object. A redirected read a client aborts is still
 * counted in full, so the cost is an upper bound for redirected reads. A read through the origin shield (nginx's slice
 * cache, placement/shield.js) counts as a miss with 0 bytes: Node cannot see which slices nginx fetched, and repeats
 * come from its cache. Cost per provider: misses × classBPerMillion / 1e6 + bytes / 1e9 × egressPerGb (0 when
 * b2.partnerEgressFree); free allowances are not counted, as the promotion score prices at the margin. A local copy
 * costs $0 a read (prepaid host bandwidth). A lost buffer (a crash between flushes) only delays a promotion; a
 * graceful stop writes it (server/index.js).
 */
'use strict';

const db = require('../db/database');
const costTiers = require('../placement/cost-tiers');
const popularity = require('./popularity');

const KEEP_DAYS = 8;                 // the 7-day window plus the day it started in
const FLUSH_MS = 60 * 1000;
const BUFFER_MAX = 10000;            // buffered keys before an early flush

const buffer = new Map();            // `${object}|${hour}|${provider}` → { misses, bytes }
let timer = null;
let writing = null;                  // the write in flight (flush)

/** YYYY-MM-DDTHH (UTC) of an epoch-ms time. */
function hourOf(ms = Date.now()) {
    return new Date(ms).toISOString().slice(0, 13);
}

/** Bytes a GET asks for: the length of a single `bytes=` range within `size`, else `size`. */
function bytesAsked(range, size) {
    const total = Math.max(0, Number(size) || 0);
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range || '').trim());
    if (!m || (!m[1] && !m[2])) return total;
    if (!m[1]) return Math.min(total, Number(m[2]));
    const start = Number(m[1]);
    if (start >= total) return 0;
    const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
    return Math.max(0, end - start + 1);
}

function record({ objectId, provider, bytes = 0, now = Date.now() }) {
    try {
        if (!objectId || !provider || provider === 'r2') return;
        const key = `${objectId}|${hourOf(now)}|${provider}`;
        const e = buffer.get(key) || { misses: 0, bytes: 0 };
        e.misses += 1;
        e.bytes += Math.max(0, Math.floor(Number(bytes) || 0));
        buffer.set(key, e);
        if (buffer.size >= BUFFER_MAX && !writing) flush().catch(() => {});
        else schedule();
    } catch { /* a count is a hint */ }
}

function schedule() {
    if (timer) return;
    timer = setTimeout(() => { timer = null; flush().catch(() => {}); }, FLUSH_MS);
    timer.unref();
}

/**
 * Write the buffer. One write at a time: a flush called while another is writing waits for it and then writes what
 * is left, so a caller that awaits flush() (the sweep, before it reads stats) reads every count recorded before it
 * called. A write that fails puts its counts back for the next flush (the timer is armed again); nothing is dropped.
 */
async function flush() {
    while (writing) await writing;
    if (timer) { clearTimeout(timer); timer = null; }
    if (!buffer.size) return 0;
    const rows = [...buffer.entries()];
    buffer.clear();
    writing = write(rows);
    try { return await writing; } finally { writing = null; }
}

async function write(rows) {
    try {
        await db.getDb().tx(async () => {
            for (const [key, e] of rows) {
                const [objectId, hour, provider] = key.split('|');
                await db.run(`INSERT INTO media_object_origin_hourly (object_id, hour, provider, misses, bytes) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(object_id, hour, provider) DO UPDATE SET misses = media_object_origin_hourly.misses + excluded.misses,
                    bytes = media_object_origin_hourly.bytes + excluded.bytes`, [objectId, hour, provider, e.misses, e.bytes]);
            }
        });
        return rows.length;
    } catch (err) {
        for (const [key, e] of rows) {
            const b = buffer.get(key) || { misses: 0, bytes: 0 };
            b.misses += e.misses;
            b.bytes += e.bytes;
            buffer.set(key, b);
        }
        schedule();
        console.warn(`[OriginReads] ${rows.length} hourly count(s) not written, kept for the next flush: ${err.message}`);
        return 0;
    }
}

/** List-price dollars of `misses` reads and `bytes` from one provider (media.cost_tiers). */
function usdOf(provider, misses, bytes) {
    const t = costTiers.settings();
    const p = provider === 'r2' ? t.r2.standard : t[provider];
    if (!p) return 0;
    const egress = provider === 'b2' && p.partnerEgressFree ? 0 : Number(p.egressPerGb) || 0;
    return (Number(misses) || 0) * (Number(p.classBPerMillion) || 0) / 1e6 + (Number(bytes) || 0) / 1e9 * egress;
}

async function stats({ ids, days = popularity.WINDOW_DAYS, now = Date.now() } = {}) {
    const list = [].concat(ids || []).filter(Boolean);
    if (!list.length) return new Map();
    const today = popularity.dayOf(now);
    const rows = await db.all(`SELECT object_id, provider, SUM(misses)::bigint AS misses, SUM(bytes)::bigint AS bytes FROM media_object_origin_hourly
        WHERE hour >= ? AND hour <= ? AND object_id IN (${list.map(() => '?').join(',')}) GROUP BY object_id, provider`,
    [`${popularity.windowStart(today, days)}T00`, `${today}T23`, ...list]);
    const out = new Map();
    for (const r of rows) {
        const o = out.get(r.object_id) || { misses: 0, bytes: 0, usd: 0 };
        o.misses += Number(r.misses) || 0;
        o.bytes += Number(r.bytes) || 0;
        o.usd += usdOf(r.provider, r.misses, r.bytes);
        out.set(r.object_id, o);
    }
    for (const o of out.values()) o.usd = Math.round(o.usd * 1e9) / 1e9;   // no float residue against a threshold
    return out;
}

/**
 * The 7-day figures for the operator: { totals: { objects, misses, bytes, usd }, objects: [{ object_id, app_id, kind,
 * size_bytes, misses, bytes, usd }] } with the most misses first (then the cost, then the id), at most `limit` of
 * them; appId narrows both to one tenant. A query that fails throws: the caller says the figures are unreadable,
 * never that there were no misses.
 */
async function summary({ appId = null, limit = 20, days = popularity.WINDOW_DAYS, now = Date.now() } = {}) {
    const today = popularity.dayOf(now);
    const rows = await db.all(`SELECT h.object_id, h.provider, o.app_id, o.kind, o.size_bytes, SUM(h.misses)::bigint AS misses, SUM(h.bytes)::bigint AS bytes
        FROM media_object_origin_hourly h JOIN media_objects o ON o.id = h.object_id
        WHERE h.hour >= ? AND h.hour <= ?${appId ? ' AND o.app_id = ?' : ''} GROUP BY h.object_id, h.provider, o.app_id, o.kind, o.size_bytes`,
    [`${popularity.windowStart(today, days)}T00`, `${today}T23`, ...(appId ? [appId] : [])]);
    const by = new Map();
    for (const r of rows) {
        const o = by.get(r.object_id) || { object_id: r.object_id, app_id: r.app_id, kind: r.kind, size_bytes: Number(r.size_bytes) || 0, misses: 0, bytes: 0, usd: 0 };
        o.misses += Number(r.misses) || 0;
        o.bytes += Number(r.bytes) || 0;
        o.usd += usdOf(r.provider, r.misses, r.bytes);
        by.set(r.object_id, o);
    }
    const all = [...by.values()];
    const totals = { objects: all.length, misses: 0, bytes: 0, usd: 0 };
    for (const o of all) {
        o.usd = Math.round(o.usd * 1e9) / 1e9;
        totals.misses += o.misses;
        totals.bytes += o.bytes;
        totals.usd += o.usd;
    }
    totals.usd = Math.round(totals.usd * 1e9) / 1e9;
    const n = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 200);
    all.sort((a, b) => b.misses - a.misses || b.usd - a.usd || (a.object_id < b.object_id ? -1 : a.object_id > b.object_id ? 1 : 0));
    return { days, totals, objects: all.slice(0, n) };
}

async function prune({ now = Date.now() } = {}) {
    const from = `${popularity.addDays(popularity.dayOf(now), -(KEEP_DAYS - 1))}T00`;
    return (await db.run('DELETE FROM media_object_origin_hourly WHERE hour < ?', [from])).changes;
}

module.exports = { KEEP_DAYS, hourOf, bytesAsked, record, flush, stats, summary, prune, usdOf, _reset: () => { buffer.clear(); if (timer) clearTimeout(timer); timer = null; writing = null; } };
