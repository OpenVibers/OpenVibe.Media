/**
 * OpenVibe.Media — the tiering policy for native v2 objects as revisioned configuration (roadmap WS-G task 11;
 * docs/object-model.md#tiering-of-native-objects).
 *
 * The namespace `media.object_tier` of openvibe-shared/config, beside the VOD policy (`media.storage_tier`,
 * server/vod/tier-config.js): every change is a revision with who and why, validated as a whole before it
 * applies (types, ranges, and the order the thresholds need), with history and rollback through the admin
 * config routes (GET/POST /api/v1/:app/admin/storage/config/media.object_tier…).
 *
 *   active                      the site-level activation gate. Off (the default): the sweep moves nothing and
 *                               only records what it would do (outcome dry_run)
 *   promoteMinUniqueViewers7d   unique viewers over the last 7 UTC days (server/objects/popularity.js) to promote
 *   promoteRecentAccessDays     …and viewed within this many days (today included)
 *   promoteMinDaysViewed        …on at least this many distinct UTC days of those 7 (sustained demand: above 1, a
 *                               one-day burst, a single referrer spike, never qualifies alone, and an hour of
 *                               Valkey reads promotes only with the same days on record). 1, the default, adds
 *                               nothing to the other thresholds
 *   promoteMinOriginMisses7d    …and at least this many reads in the 7 days that a copy other than R2 served (hot-cache
 *                               misses measured on GET /o/:id, ./origin-reads.js; per object and hour, nothing about
 *                               who read). 0, the default, is off
 *   promoteMinOriginUsd7d       …and at least this measured origin cost in dollars over the 7 days (list price,
 *                               media.cost_tiers: a local canonical copy costs $0, so it never passes). 0 is off
 *   promoteScoreByOriginCost    rank promotions by the measured origin cost instead of the viewer estimate: the value
 *                               per dollar becomes the 7 days' measured origin dollars against what the R2 copy would
 *                               cost, both over a month (an object with no measured origin reads scores 0). It only
 *                               orders the candidates; who may move is still the thresholds above. Off, the default
 *   promoteRequireOriginSavings with promoteScoreByOriginCost on, refuse a promotion whose value per dollar is
 *                               below 1: the origin dollars the copy would save do not cover what it costs. The
 *                               sweep records it as a refusal (once a day); it spends no slot. Off, the default;
 *                               with promoteScoreByOriginCost off it does nothing
 *   promoteMinSizeMb / MaxSizeMb  size bounds: small objects are cheap to serve locally; the upper bound caps
 *                               the bytes one promotion reads back from R2 to verify its sha256
 *   maxPromotionsPerSweep       moves (and would-be moves) per sweep
 *   demoteIdleDays              no viewer for this many days (and in R2 at least that long): demote
 *   maxDemotionsPerSweep
 *
 * Revision 1 sets nothing (every key is its built-in default, so a release that changes a default is not
 * pinned to the old one); nothing is mirrored anywhere: no earlier release reads these keys.
 */
'use strict';
const config = require('openvibe-shared/config');
const db = require('../db/database');

const DEFAULTS = {
    active: false,
    promoteMinUniqueViewers7d: 500,
    promoteRecentAccessDays: 3,
    promoteMinDaysViewed: 1,
    promoteMinOriginMisses7d: 0,
    promoteMinOriginUsd7d: 0,
    promoteScoreByOriginCost: false,
    promoteRequireOriginSavings: false,
    promoteMinSizeMb: 16,
    promoteMaxSizeMb: 4096,
    maxPromotionsPerSweep: 3,
    demoteIdleDays: 14,
    maxDemotionsPerSweep: 10,
};

// Daily counts are kept 30 days (popularity.KEEP_DAYS): a longer look-back would see nothing.
const MAX_LOOKBACK_DAYS = 30;
// Viewed days are counted in the 7-day popularity window (popularity.WINDOW_DAYS).
const WINDOW_DAYS = 7;

const SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        active: { type: 'boolean' },
        promoteMinUniqueViewers7d: { type: 'integer', minimum: 1, maximum: 1e9 },
        promoteRecentAccessDays: { type: 'integer', minimum: 1, maximum: MAX_LOOKBACK_DAYS },
        promoteMinDaysViewed: { type: 'integer', minimum: 1, maximum: WINDOW_DAYS },
        promoteMinOriginMisses7d: { type: 'integer', minimum: 0, maximum: 1e9 },
        promoteMinOriginUsd7d: { type: 'number', minimum: 0, maximum: 1e6 },
        promoteScoreByOriginCost: { type: 'boolean' },
        promoteRequireOriginSavings: { type: 'boolean' },
        promoteMinSizeMb: { type: 'number', minimum: 0, maximum: 1048576 },
        promoteMaxSizeMb: { type: 'number', minimum: 1, maximum: 1048576 },
        maxPromotionsPerSweep: { type: 'integer', minimum: 0, maximum: 100 },
        demoteIdleDays: { type: 'integer', minimum: 1, maximum: MAX_LOOKBACK_DAYS },
        maxDemotionsPerSweep: { type: 'integer', minimum: 0, maximum: 500 },
    },
};

/** Rules across keys: a size window that is not empty, and no object both promoted and demoted (flapping). */
function validate(v) {
    const errors = [];
    if (v.promoteMinSizeMb >= v.promoteMaxSizeMb) errors.push('promoteMinSizeMb must be below promoteMaxSizeMb');
    if (v.demoteIdleDays <= v.promoteRecentAccessDays) errors.push('demoteIdleDays must be above promoteRecentAccessDays (an object viewed recently enough to promote would also be idle enough to demote)');
    return errors.length ? errors : true;
}

let store = null;
let explicit = new Set();   // keys the active revision sets explicitly (read on activation: snapshots are async)

async function keysOf(revision) {
    const snap = store && revision != null ? await store.snapshot(revision) : null;
    return new Set(Object.keys((snap && snap.values) || {}));
}

/** Create the store once the database is open (boot: server/index.js; tests). */
async function init() {
    if (store) return store;
    const s = await config.createConfigStore({
        db: db.getDb(), service: 'media', namespace: 'media.object_tier',
        defaults: DEFAULTS, schema: SCHEMA, validate,
        // Revision 1 is empty: the defaults apply, and a key set later shows as a setting.
        legacy: () => ({}),
        onActivate: async (_values, _previous, { revision }) => { if (store) explicit = await keysOf(revision); },
        log: { info: (m) => console.log(`[ObjectTiers] ${m}`), warn: (m) => console.warn(`[ObjectTiers] ${m}`), error: (m) => console.error(`[ObjectTiers] ${m}`) },
    });
    store = s;
    explicit = await keysOf(s.revision());
    return store;
}

/** The store init() created (get() on it reads memory). */
function get() {
    if (!store) throw new Error('media.object_tier is not loaded yet (tier-policy init() at boot)');
    return store;
}

/** Every key's effective value (the defaults under the active revision). */
function settings() {
    try { return { ...DEFAULTS, ...get().get() }; } catch (err) { console.warn('[ObjectTiers] config unavailable:', err.message); return { ...DEFAULTS }; }
}

/** Change some keys: one validated revision merged over the active one → the new snapshot (throws ConfigError 422/409). */
async function set(updates, { actor = null, reason = null } = {}) {
    return await get().apply(updates, { merge: true, actor, reason });
}

/** Keys the active revision sets explicitly (anything else is its default). */
function explicitKeys() {
    get();
    return new Set(explicit);
}

/** Each key as { value, default, source: default | setting }. */
function thresholds(values = settings()) {
    let explicit = new Set();
    try { explicit = explicitKeys(); } catch { /* defaults only */ }
    const out = {};
    for (const k of Object.keys(DEFAULTS)) out[k] = { value: values[k], default: DEFAULTS[k], source: explicit.has(k) ? 'setting' : 'default' };
    return out;
}

/** The origin-cost rule in words, or '' while both of its keys are 0 (off). */
function originRule(v) {
    const parts = [];
    if (Number(v.promoteMinOriginMisses7d) > 0) parts.push(`at least promoteMinOriginMisses7d (${v.promoteMinOriginMisses7d}) reads served without the R2 copy`);
    if (Number(v.promoteMinOriginUsd7d) > 0) parts.push(`at least promoteMinOriginUsd7d ($${v.promoteMinOriginUsd7d}) origin cost at list price (a local copy costs $0)`);
    return parts.join(' and ');
}

/** The origin-savings refusal in words, or '' while promoteRequireOriginSavings is off. */
function savingsRule(v) {
    if (v.promoteRequireOriginSavings !== true) return '';
    return v.promoteScoreByOriginCost === true
        ? '; a candidate whose value per dollar is below 1 is refused: the measured origin cost the copy would save does not cover what the R2 copy costs (promoteRequireOriginSavings)'
        : '; promoteRequireOriginSavings is set but does nothing while promoteScoreByOriginCost is off';
}

/** The rules the sweep applies, in words. */
function describe(v = settings()) {
    return {
        gate: v.active ? 'active: the sweep moves objects' : 'off (active = false): the sweep moves nothing and records what it would do as dry_run decisions',
        promote: `a ready native (v2) object of a non-sandbox tenant with at least promoteMinUniqueViewers7d (${v.promoteMinUniqueViewers7d}) unique viewers over the last 7 UTC days, `
            + `viewed within promoteRecentAccessDays (${v.promoteRecentAccessDays} days), on at least promoteMinDaysViewed (${v.promoteMinDaysViewed}) of those 7 days`
            + `${v.promoteMinDaysViewed > 1 ? ' (an hour of Valkey reads also needs these viewed days on record: a one-day burst never promotes alone)' : ''}`
            + `${originRule(v) ? `, with measured origin demand over the 7 days: ${originRule(v)}` : ''}, between promoteMinSizeMb (${v.promoteMinSizeMb}) and promoteMaxSizeMb (${v.promoteMaxSizeMb}) MB, `
            + 'whose canonical copy is verified (present, checked, sha256 on record) and not under a hold; the canonical copy is hashed again, copied to R2, and the R2 copy '
            + `checked (size and sha256) before it becomes the playback source; at most maxPromotionsPerSweep (${v.maxPromotionsPerSweep}) per sweep, `
            + (v.promoteScoreByOriginCost === true
                ? 'highest value per dollar first, where value per dollar is the measured origin cost over the 7 days against what the R2 copy would cost, both over a month (promoteScoreByOriginCost; no measured origin reads scores 0)'
                : 'highest value per dollar first, where value per dollar is the reads estimated from the viewers (or the last hour of Valkey reads) per dollar the R2 copy would cost')
            + savingsRule(v),
        demote: `an R2 copy of a native object that is no longer ready (deleted, failed, archived), or whose object has had no viewer for demoteIdleDays (${v.demoteIdleDays} days) `
            + `and has been in R2 at least that long; removed only after the canonical copy is confirmed good (hashed again), so the last good copy is never the one removed, `
            + `and never under a hold; at most maxDemotionsPerSweep (${v.maxDemotionsPerSweep}) per sweep`,
    };
}

module.exports = { DEFAULTS, SCHEMA, validate, init, get, settings, set, explicitKeys, thresholds, describe, originRule, _reset: () => { store = null; explicit = new Set(); } };
