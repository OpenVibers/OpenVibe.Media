/**
 * OpenVibe.Media — what each store costs a month for what it holds now (the owner, 12-23: use our own disk
 * before paying a store).
 *
 *   prices(settings)          one row per store: storage $/GB-month, free GB, the day the price page was read
 *                             and its link (media.cost_tiers, so a price change is one revision)
 *   monthly(bytes, settings)  each store's storage bill for the bytes it holds, the total, and the bill if every
 *                             item stood in one store only. `bytes` is { local, r2, b2, all }: `all` counts each
 *                             item once (an item with a copy on our disk and one in B2 is two copies, one item).
 *   recorded(appId)           those bytes from the copies the database records (null appId: every tenant), with
 *                             `unsized`: per store the copies whose size is not known, and the items for `all`
 *
 * Storage only, in decimal GB (1e9 bytes) like the tariffs: downloads, requests and B2's egress past 3× are not
 * in it. A size that is not known (a failed scan, a missing count) costs null, never $0, and so does every total
 * that needs it.
 */
'use strict';

const costTiers = require('./cost-tiers');
const db = require('../db/database');

const STORES = [
    { store: 'local', name: 'Our server' },
    { store: 'r2', name: 'Cloudflare R2' },
    { store: 'b2', name: 'Backblaze B2' },
];

function tariff(s, store) {
    const p = (store === 'r2' ? s.r2 && s.r2.standard : s[store]) || {};
    return { perGb: Number(p.storagePerGbMonth) || 0, freeGb: Number(p.freeGb) || 0 };
}

function prices(s = costTiers.settings()) {
    return STORES.map(({ store, name }) => {
        const { perGb, freeGb } = tariff(s, store);
        const src = (s.sources && s.sources[store]) || {};
        return { store, name, usd_per_gb_month: perGb, free_gb: freeGb, checked_on: src.checkedOn || null, source_url: src.url || null, note: src.note || null };
    });
}

const known = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0;

function bill(bytes, { perGb, freeGb }) {
    if (!known(bytes)) return null;
    return Math.max(0, Number(bytes) / 1e9 - freeGb) * perGb;
}

// How many copies (or items, for `all`) have no known size: why a bill is unknown.
const unsized = (b, k) => (b.unsized && Number(b.unsized[k]) > 0 ? Number(b.unsized[k]) : 0);

function monthly(bytes, s = costTiers.settings()) {
    const b = bytes || {};
    const stores = STORES.map(({ store, name }) => {
        const n = known(b[store]) ? Number(b[store]) : null;
        return { store, name, bytes: n, usd: bill(n, tariff(s, store)), unsized_copies: unsized(b, store) };
    });
    const all = known(b.all) ? Number(b.all) : null;
    return {
        stores,
        total_usd: stores.every(x => x.usd !== null) ? stores.reduce((a, x) => a + x.usd, 0) : null,
        all_bytes: all,
        unsized_items: unsized(b, 'all'),
        if_all_in: STORES.map(({ store, name }) => ({ store, name, usd: bill(all, tariff(s, store)) })),
        prices: prices(s),
        note: 'Storage only, a month at list price, decimal GB: downloads and requests are not counted. Our server is already paid for.',
    };
}

async function recorded(appId = null) {
    const scope = appId ? ' AND o.app_id = ?' : '';
    const params = appId ? [appId] : [];
    // Every copy that is there costs, a deleted item's too until it is purged; a copy recorded missing does not.
    // A copy's size is what was measured of it, else its item's size. An item's size_bytes of 0 is the placeholder a
    // remote-only clip is born with (model.js clipProjection; the column is NOT NULL DEFAULT 0),
    // so it is not a size: a copy with neither is unsized, and a store or a total with an unsized copy is unknown,
    // never 0 bytes. An item once is its own size, else the largest measured size of its copies. One statement, so the
    // stores and the items are read at the same moment.
    const rows = await db.all(`WITH c AS (
                SELECT l.object_id, l.provider, COALESCE(l.size_bytes, NULLIF(o.size_bytes, 0)) AS b, NULLIF(o.size_bytes, 0) AS ob
                FROM media_locations l JOIN media_objects o ON o.id = l.object_id
                WHERE l.state != 'missing'${scope}
            ), i AS (SELECT object_id, COALESCE(MAX(ob), MAX(b)) AS b FROM c GROUP BY object_id)
            SELECT provider AS p, COALESCE(SUM(b), 0)::bigint AS b, SUM(CASE WHEN b IS NULL THEN 1 ELSE 0 END)::bigint AS unsized FROM c GROUP BY provider
            UNION ALL
            SELECT '*all' AS p, COALESCE(SUM(b), 0)::bigint AS b, COALESCE(SUM(CASE WHEN b IS NULL THEN 1 ELSE 0 END), 0)::bigint AS unsized FROM i`, params);
    const out = { local: 0, r2: 0, b2: 0, all: 0, unsized: { local: 0, r2: 0, b2: 0, all: 0 } };
    for (const r of rows) {
        const k = r.p === '*all' ? 'all' : r.p;
        if (!(k in out.unsized)) continue;
        out.unsized[k] = Number(r.unsized) || 0;
        out[k] = out.unsized[k] > 0 ? null : Number(r.b);
    }
    return out;
}

module.exports = { STORES, prices, monthly, recorded };
