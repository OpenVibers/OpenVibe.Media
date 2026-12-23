/**
 * OpenVibe.Media — what each store costs a month for what it holds now (the owner, 12-23: use our own disk
 * before paying a store).
 *
 *   prices(settings)          one row per store: storage $/GB-month, free GB, the day the price page was read
 *                             and its link (media.cost_tiers, so a price change is one revision)
 *   monthly(bytes, settings)  each store's storage bill for the bytes it holds, the total, and the bill if every
 *                             item stood in one store only. `bytes` is { local, r2, b2, all }: `all` counts each
 *                             item once (an item with a copy on our disk and one in B2 is two copies, one item).
 *   recorded(appId)           those bytes from the copies the database records (null appId: every tenant)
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

function monthly(bytes, s = costTiers.settings()) {
    const b = bytes || {};
    const stores = STORES.map(({ store, name }) => {
        const n = known(b[store]) ? Number(b[store]) : null;
        return { store, name, bytes: n, usd: bill(n, tariff(s, store)) };
    });
    const all = known(b.all) ? Number(b.all) : null;
    return {
        stores,
        total_usd: stores.every(x => x.usd !== null) ? stores.reduce((a, x) => a + x.usd, 0) : null,
        all_bytes: all,
        if_all_in: STORES.map(({ store, name }) => ({ store, name, usd: bill(all, tariff(s, store)) })),
        prices: prices(s),
        note: 'Storage only, a month at list price, decimal GB: downloads and requests are not counted. Our server is already paid for.',
    };
}

async function recorded(appId = null) {
    const scope = appId ? ' AND o.app_id = ?' : '';
    const params = appId ? [appId] : [];
    const out = { local: 0, r2: 0, b2: 0, all: 0 };
    // Every copy that is there costs, a deleted item's too until it is purged; a copy recorded missing does not.
    for (const r of await db.all(`SELECT l.provider AS p, COALESCE(SUM(COALESCE(l.size_bytes, o.size_bytes, 0)), 0)::bigint AS b
                                  FROM media_locations l JOIN media_objects o ON o.id = l.object_id
                                  WHERE l.state != 'missing'${scope} GROUP BY l.provider`, params)) {
        if (r.p in out) out[r.p] = Number(r.b);
    }
    const row = await db.get(`SELECT COALESCE(SUM(COALESCE(o.size_bytes, (SELECT MAX(l.size_bytes) FROM media_locations l WHERE l.object_id = o.id), 0)), 0)::bigint AS b
                              FROM media_objects o
                              WHERE EXISTS (SELECT 1 FROM media_locations l WHERE l.object_id = o.id AND l.state != 'missing')${scope}`, params);
    out.all = row ? Number(row.b) : null;
    return out;
}

module.exports = { STORES, prices, monthly, recorded };
