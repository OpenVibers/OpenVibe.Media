/**
 * OpenVibe.Media — tiering of native v2 objects (roadmap WS-G task 11; docs/object-model.md#tiering-of-native-objects).
 *
 * A native object (uploaded through /api/v2: legacy_ref NULL) keeps its canonical copy where the upload put it
 * (local disk, OBJECTS_PATH; a B2 canonical copy is handled the same way). A popular one also gets a copy in
 * the Cloudflare R2 popularity cache, which becomes its playback source (GET /o/:id redirects there while R2
 * is available; the canonical copy is the fallback), and loses it when it goes idle or stops being ready.
 * Popularity is ./popularity.js (unique viewers per UTC day, no identifiers); the thresholds and the
 * site-level activation gate are the revisioned policy media.object_tier (./tier-policy.js).
 * The thresholds say who may move; value per dollar (../placement/value.js, R2 Standard prices from
 * ../placement/cost-tiers.js) says who moves first: each class spends its per-sweep budget
 * (../placement/storage-policy.js) on its highest-scoring promotions and its lowest-scoring demotions.
 * Demand (F2.5): the sweep's eligibility reads each object's reads in the last hour for this deployment's region
 * (../placement/demand.js hotness(), one MGET per page of objects) against its class's hysteresis band
 * (promoteReadsPerHour / demoteReadsPerHour, media.storage_policy): at or above the first it may promote, below the
 * second it may demote, in between nothing moves. Without Valkey, or when a read fails or times out, the whole sweep
 * reads the daily PostgreSQL counts instead (the thresholds above), logged once and counted in
 * media_sweep_demand_source_total{source}. Each decision's inputs.demand says which source and value drove it.
 * Constraints (F2.6): a promotion needs R2 eligible for the online-hot class, and the demotion of a ready object needs
 * its canonical copy's provider eligible for its class (../placement/providers.js placementGate(): breaker not open,
 * no failed capability), else it is refused and the copies stay where they are; each decision's inputs.provider_gate
 * records the gate it saw. A class with maxHotUsdPerMonth (media.storage_policy) promotes only while its R2 copies'
 * list-price storage (media.cost_tiers) stays within it: the first promotion that would pass it is refused
 * (inputs.budget) and closes the class's promotions for the sweep, so a cheaper, lower-ranked object never jumps
 * the value-per-dollar queue.
 *
 *   runSweep({ trigger })   one pass: rotate the popularity counts, then promote and demote by the policy.
 *                           Step 4 of the storage sweep (server/vod/vod-storage.js runSweep), which a restore
 *                           drill never starts (and this refuses under MEDIA_DRILL anyway)
 *   promote(id, ctx)        add a verified R2 copy: the canonical copy is hashed again (sha256 = content_hash),
 *                           uploaded (or copied from B2), and the R2 copy HEADed for its store-validated
 *                           SHA-256 and size without downloading it again (a store that names no SHA-256: its
 *                           size, and the copy read back to the sha256, as before receipts) before it is
 *                           recorded present, which makes it the playback source; a copy that does not verify,
 *                           or that a hold or delete overtook, is removed again (it was never recorded)
 *   demote(id, ctx)         remove the R2 copy, after the canonical copy is confirmed good (hashed again, or HEAD
 *                           and receipt for B2) against the row it was read from, which stays locked, and is
 *                           compared again (and the object's holds read again), while the R2 copy and its row
 *                           are removed
 *   candidates({ appId })   what the policy would promote now, and what would refuse it (database only)
 *   report({ appId })       the operator views' part (database only), with the objects over promoteMaxSizeMb
 *                           that have the demand to promote counted apart (oversizeBlocked)
 *   receipts24h({ appId })  the last day's decisions as receipts: decided (a dry run) apart from applied (a move
 *                           made), a hold apart from other refusals, and the recent failed moves still within their
 *                           back-off, with when it ends (database only; not a retry queue)
 *   oversizeBlockedCount(settings, { demand })  how many objects have the demand to promote but are over
 *                           promoteMaxSizeMb; each sweep records it (oversize_blocked) for /metrics
 *
 * The gate: while `active` is false nothing moves, here or through promote()/demote(); the sweep records what
 * it would do as dry_run decisions. A hold freezes placement: a held object is never promoted or demoted
 * (refused). Only an object whose canonical copy is verified on record (present, checked, sha256 on record)
 * is promoted, and a demotion never removes the last good copy: the canonical copy must check out first.
 * Every decision (done, already, refused, failed, dry_run) goes to media_object_tier_decisions with its
 * inputs and the policy in force, and counts in media_tier_decisions_24h{target="object"} on /metrics. A
 * refusal or dry run the sweep would repeat is logged once a day per object (a refusal per kind, a hold's or
 * any other; a repeated dry run does not use
 * up the sweep's budget, so over a day the log shows what successive sweeps would move); an object whose move
 * failed waits FAILED_BACKOFF_H hours before the sweep tries it again.
 */
'use strict';

const fs = require('fs');
const crypto = require('crypto');
const db = require('../db/database');
const drill = require('../drill');
const policy = require('./tier-policy');
const storagePolicy = require('../placement/storage-policy');
const costTiers = require('../placement/cost-tiers');
const value = require('../placement/value');
const providers = require('../placement/providers');
const popularity = require('./popularity');
const originReads = require('./origin-reads');

const MB = 1024 * 1024;
const FAILED_BACKOFF_H = 6;
const OUTCOMES = ['done', 'already', 'refused', 'failed', 'dry_run'];
// Receipts (plan new 118): each decision row is one of these, so a held move, a proposal and an applied move never
// share a count. held = refused with error 'held' (a hold froze placement); refused = every other refusal.
const RECEIPTS = ['decided', 'applied', 'already', 'held', 'refused', 'failed'];
// The one place a row's receipt is decided: receipts24h counts by it, listDecisions filters and labels by it, and
// loggedToday tells a hold's refusal from the others by it. A hold placed during the copy was logged by releases
// before plan new 118 as error 'changed during the copy' with the reason '… put under a hold during the copy …'
// (a removal or delete during the copy has the same error and another reason); such a row is held too.
const HELD_SQL = `(outcome = 'refused' AND (COALESCE(error, '') = 'held'
    OR (COALESCE(error, '') = 'changed during the copy' AND COALESCE(reason, '') LIKE '%put under a hold during the copy%')))`;
const RECEIPT_SQL = `(CASE WHEN ${HELD_SQL} THEN 'held'
    WHEN outcome = 'dry_run' THEN 'decided' WHEN outcome = 'done' THEN 'applied' ELSE outcome END)`;
const DAY_MS = 864e5;
const MONTH_DAYS = 30;               // value.js prices a month
const LATENCY_VALUE = 1;             // $ a request served from R2 is worth: no revisioned figure yet, so the score is requests per dollar

const vodStorage = () => require('../vod/vod-storage');
const model = () => require('./model');
const events = () => require('../events');
const subjectOf = (obj) => ({ type: 'object', id: obj.id });

const sweepState = { running: false, lastRunAt: null, lastResult: null };

function sha256File(p) {
    return new Promise((resolve, reject) => {
        const h = crypto.createHash('sha256');
        const s = fs.createReadStream(p);
        s.on('data', (d) => h.update(d));
        s.on('end', () => resolve(h.digest('hex')));
        s.on('error', reject);
    });
}

/** Epoch ms from a `YYYY-MM-DD HH:MM:SS` (UTC) text timestamp, as the migrations store them, or ISO (NaN when unreadable). */
function msOf(t) {
    const s = String(t || '');
    return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
}

// ── The canonical copy ───────────────────────────────────────

function canonicalLocation(obj, locs) {
    return locs.find((l) => l.provider === (obj.canonical_provider || 'local')) || null;
}

/** Is the canonical copy verified on record (no I/O)? → null, or why not. */
function canonicalUnverified(obj, locs) {
    const l = canonicalLocation(obj, locs);
    if (!l) return 'no canonical copy on record';
    if (l.provider === 'r2') return 'the canonical copy is the R2 cache';
    if (!obj.content_hash) return 'no sha256 on record to check a copy against (the object.hash job has not reached it)';
    if (l.state !== 'present' || !l.verified_at) return `the canonical ${l.provider} copy is ${l.state}${l.verified_at ? '' : ' and was never checked'}`;
    if (l.checksum && l.checksum !== obj.content_hash) return `the canonical ${l.provider} copy's checksum contradicts the object's sha256`;
    return null;
}

/**
 * Check the canonical copy now: a local file must exist with the object's size and sha256; a B2 copy must
 * answer a HEAD with the object's size and, when it has one, a SHA-256 receipt equal to the object's sha256
 * (a copy stored before receipts: its size). → { ok, why, source: { file } | { b2key } }
 */
async function confirmCanonical(obj, loc) {
    if (!loc) return { ok: false, why: 'no canonical copy on record' };
    if (!obj.content_hash) return { ok: false, why: 'no sha256 on record to check the canonical copy against' };
    const size = Number(obj.size_bytes);
    if (loc.provider === 'local') {
        let st = null;
        try { st = fs.statSync(loc.key); } catch { /* missing */ }
        if (!st || !st.isFile()) return { ok: false, why: 'the canonical local file is missing' };
        if (st.size !== size) return { ok: false, why: `the canonical local file is ${st.size} bytes, not ${size}` };
        const sum = await sha256File(loc.key).catch(() => null);
        if (sum !== obj.content_hash) return { ok: false, why: sum ? 'the canonical local file does not match the sha256 on record' : 'the canonical local file could not be read' };
        return { ok: true, source: { file: loc.key } };
    }
    if (loc.provider === 'b2') {
        const head = await vodStorage().headObject('b2', loc.key).catch((err) => ({ error: err.message }));
        if (!head) return { ok: false, why: 'the canonical B2 copy is missing' };
        if (head.error) return { ok: false, why: `the canonical B2 copy could not be checked: ${head.error}` };
        if (head.size !== size) return { ok: false, why: `the canonical B2 copy is ${head.size} bytes, not ${size}` };
        // B2's SHA-256 upload receipt (its sha256 file info) must name the object's bytes: same-size other bytes are
        // not the object, and a demotion would delete the good R2 copy for them. A copy that records a receipt must
        // still show it (a HEAD without one proves nothing). One stored before receipts shows and records none: size.
        if (head.metadataSha256 && head.metadataSha256 !== obj.content_hash) {
            return { ok: false, why: "the canonical B2 copy's SHA-256 receipt does not match the sha256 on record" };
        }
        if (!head.metadataSha256 && loc.provider_checksum) {
            return { ok: false, why: 'the canonical B2 copy records a SHA-256 receipt but its HEAD names none' };
        }
        return { ok: true, source: { b2key: loc.key } };
    }
    return { ok: false, why: `a canonical copy in ${loc.provider} cannot be checked here` };
}

/** Where the R2 copy goes: the canonical key for a B2 canonical copy (copied key to key), else objects/<app>/<id>. */
function r2KeyFor(obj, canon) {
    return canon && canon.provider === 'b2' ? canon.key : `objects/${obj.app_id}/${obj.id}`;
}

// ── Provider classes and the storage ceiling (F2.6) ──────────

/** The class a canonical copy serves: the Media host's disk is the regional cache, a remote provider the online canonical. */
const canonicalClass = (provider) => (provider === 'local' ? 'regional-cache' : 'online-canonical');

// R2 Standard's list price per decimal GB-month (media.cost_tiers) is a JSON number whose shortest decimal spelling is
// exact (0.015 means 15/1000). Ceilings (media.storage_policy) are numbers too. Comparing bytes against a ceiling in
// cross-multiplied decimal integers avoids binary floating-point sums landing a hair over the cap (9.97 GB + 30 MB
// at $0.015/GB-month is exactly $0.15, not $0.15000000000000002).
const GB_BYTES = 1000000000n;
function bigBytes(value) {
    if (typeof value === 'bigint') return value > 0n ? value : 0n;
    if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? BigInt(Math.floor(value)) : 0n;
    if (typeof value === 'string' && /^\s*\d+(\.0+)?\s*$/.test(value)) { try { return BigInt(value.trim().split('.')[0]); } catch { return 0n; } }
    return 0n;
}
/** A non-negative number as an exact decimal rational { n, d }, e.g. 0.015 → 15/1000. */
function decimalParts(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return { n: 0n, d: 1n };
    const [mantissa, expText] = String(n).toLowerCase().split('e');
    const exp = expText ? Number(expText) : 0;
    const [whole, frac = ''] = mantissa.split('.');
    const digits = (whole + frac).replace(/^0+/, '') || '0';
    const scale = frac.length - exp;
    if (scale <= 0) return { n: BigInt(digits) * (10n ** BigInt(-scale)), d: 1n };
    return { n: BigInt(digits), d: 10n ** BigInt(scale) };
}
function hotPrice() {
    return decimalParts(costTiers.settings().r2.standard.storagePerGbMonth);
}
/** Exact dollars for `bytes` at a rational per-GB-month `price`, as a number for display/reporting. */
function usdForBytes(bytes, price = hotPrice()) {
    const b = bigBytes(bytes);
    if (!b || !price.n) return 0;
    return Number(b * price.n) / Number(GB_BYTES * price.d);
}
/** Is bytes × price / GB greater than the ceiling (dollars), compared exactly in decimal integers? */
function exceedsCeiling(bytes, ceiling, price = hotPrice()) {
    const cap = decimalParts(ceiling);
    if (!cap.n) return false;
    const b = bigBytes(bytes);
    if (!b || !price.n) return false;
    return b * price.n * cap.d > cap.n * GB_BYTES * price.d;
}

/** R2 Standard's list price of keeping `bytes` for a month (media.cost_tiers; decimal GB = 1e9 bytes). */
function hotUsdPerMonth(bytes) {
    return usdForBytes(bytes);
}

const fmtUsd = (v) => `$${Number(Number(v).toPrecision(4))}`;

/** Exact present R2 bytes per placement class (BigInt), grouped in SQL by the metadata classOf() reads. */
async function hotBytes() {
    const out = Object.fromEntries(storagePolicy.CLASSES.map((c) => [c, 0n]));
    // Aggregate in SQL: one row per (declared class, kind, mime_type) group, not per copy — a copy carries up to
    // 16 KB of metadata, and R2 copies (the hot cache) run to many thousands; the groups are a few dozen. The three
    // metadata keys classOf() reads are extracted here with the SQLite-compatible json_extract() the migrations
    // define over the text metadata column (guard with json_valid, so unreadable JSON declares nothing, as
    // declaredClass() does), lower-cased and trimmed like normalizeClass(), and summed per group. classOf() then
    // maps each group's representative fields to its class — the one place the rules live.
    const rows = await db.all(`SELECT grp.kind, grp.mime_type, grp.declared_class, grp.declared_media_class, grp.declared_placement_class,
                SUM(grp.bytes)::bigint AS bytes
            FROM (SELECT o.kind, o.mime_type,
                    CASE WHEN json_valid(o.metadata) THEN lower(trim(json_extract(o.metadata, '$.class'))) END AS declared_class,
                    CASE WHEN json_valid(o.metadata) THEN lower(trim(json_extract(o.metadata, '$.media_class'))) END AS declared_media_class,
                    CASE WHEN json_valid(o.metadata) THEN lower(trim(json_extract(o.metadata, '$.placement_class'))) END AS declared_placement_class,
                    COALESCE(l.size_bytes, o.size_bytes, 0) AS bytes
                  FROM media_locations l JOIN media_objects o ON o.id = l.object_id
                  WHERE l.provider = 'r2' AND l.state = 'present') grp
            GROUP BY grp.kind, grp.mime_type, grp.declared_class, grp.declared_media_class, grp.declared_placement_class`);
    for (const r of rows) {
        const cls = storagePolicy.classOf({ kind: r.kind, mime_type: r.mime_type,
            metadata: { class: r.declared_class, media_class: r.declared_media_class, placement_class: r.declared_placement_class } });
        out[cls] += bigBytes(r.bytes);
    }
    return out;
}

/** What each class's present R2 copies cost a month at list price, gross of R2's account-wide free tier: { video: 0.12, image: 0, ... }. */
async function hotSpend() {
    const bytes = await hotBytes();
    const price = hotPrice();
    return Object.fromEntries(storagePolicy.CLASSES.map((c) => [c, usdForBytes(bytes[c], price)]));
}

// ── Decisions ────────────────────────────────────────────────

function thresholdSnapshot(settings) {
    const out = {};
    for (const [k, t] of Object.entries(policy.thresholds(settings))) out[k] = { value: t.value, source: t.source };
    return out;
}

/** What a decision saw: the object's popularity, size, lifecycle, copies, hold and the gate. */
async function inputsOf(obj, { locs, pop, held, settings }) {
    const canon = canonicalLocation(obj, locs);
    const r2 = locs.find((l) => l.provider === 'r2');
    return {
        unique_viewers_7d: pop ? pop.unique_viewers : 0,
        days_viewed_7d: pop ? Number(pop.days_viewed) || 0 : 0,
        last_viewed_day: pop ? pop.last_viewed_day : await popularity.lastViewedDay(obj.id),
        size_bytes: Number(obj.size_bytes) || 0,
        kind: obj.kind, class: storagePolicy.classOf(obj), visibility: obj.visibility, lifecycle_status: obj.lifecycle_status,
        content_hash: !!obj.content_hash,
        canonical: canon ? { provider: canon.provider, state: canon.state, verified_at: canon.verified_at || null,
            checksum_matches: !!(canon.checksum && obj.content_hash && canon.checksum === obj.content_hash) } : null,
        held,
        r2: r2 ? { state: r2.state, since: r2.created_at || null } : null,
        gate_active: !!settings.active,
        r2_available: vodStorage().providerAvailable('r2'),
    };
}

/** Log one decision. Never throws: the move already happened (or did not). → the row id, or null */
async function recordDecision({ obj, action, from, to, outcome, trigger, reason, inputs, settings, error = null }) {
    try {
        return (await db.run(`INSERT INTO media_object_tier_decisions (object_id, app_id, action, from_provider, to_provider, outcome, trigger, reason, inputs, thresholds, error)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [obj.id, obj.app_id || null, action, from || null, to || null, outcome, String(trigger || 'manual').slice(0, 40), String(reason || '').slice(0, 1000),
            JSON.stringify(inputs || {}), JSON.stringify(thresholdSnapshot(settings)), error == null ? null : String(error).slice(0, 500)])).lastInsertRowid;
    } catch (err) {
        console.warn(`[ObjectTiers] decision for ${obj && obj.id} not logged: ${err.message}`);
        return null;
    }
}

/**
 * The sweep logged the same outcome for this object and action within the last day. A refusal repeats only one
 * of its own kind, a hold's (HELD_SQL) or any other: a hold placed after another refusal that day is logged,
 * so the receipts count it as held, not among the refusals.
 */
async function loggedToday(objectId, action, outcome, held = false) {
    const kind = outcome === 'refused' ? ` AND ${HELD_SQL} = ${held ? 'TRUE' : 'FALSE'}` : '';
    return !!await db.get(`SELECT 1 AS x FROM media_object_tier_decisions WHERE object_id = ? AND action = ? AND outcome = ? AND trigger = 'sweep'
                     AND decided_at >= ov_now_iso('-1 day')${kind} LIMIT 1`, [objectId, action, outcome]);
}

/** A move of this object failed within the back-off window. */
async function inBackoff(objectId, action) {
    return !!await db.get(`SELECT 1 AS x FROM media_object_tier_decisions WHERE object_id = ? AND action = ? AND outcome = 'failed'
                     AND decided_at >= ov_now_iso(?) LIMIT 1`, [objectId, action, `-${FAILED_BACKOFF_H} hours`]);
}

/**
 * Shared frame of promote()/demote(): loads the object and its facts, and returns log(outcome, reason, extra)
 * which records the decision (the sweep's repeated refusals and dry runs once a day) and shapes the answer.
 */
async function frame(objectId, action, ctx) {
    const settings = ctx.settings || policy.settings();
    const obj = await model().getObject(String(objectId || ''));
    if (!obj) return { missing: true };
    const locs = await model().listLocations(obj.id);
    const pop = ctx.pop !== undefined ? ctx.pop : ((await popularity.stats({ ids: [obj.id], now: ctx.now })).get(obj.id) || null);
    const held = await model().isHeld(obj.id);
    const inputs = await inputsOf(obj, { locs, pop, held, settings });
    if (ctx.valuePerDollar != null) inputs.value_per_dollar = ctx.valuePerDollar;
    if (ctx.valueBasis) inputs.value_basis = ctx.valueBasis;
    if (ctx.demand) inputs.demand = ctx.demand;
    if (ctx.budget) inputs.budget = ctx.budget;
    if (ctx.origin) inputs.origin_7d = ctx.origin;
    const canon = canonicalLocation(obj, locs);
    // The provider class the move relies on: R2 as online-hot for a promotion, the canonical copy's provider for a demotion.
    const gate = action === 'promote' ? providers.placementGate('r2', 'online-hot')
        : canon && canon.provider !== 'r2' ? providers.placementGate(canon.provider, canonicalClass(canon.provider)) : null;
    if (gate) inputs.provider_gate = gate;
    const trigger = ctx.trigger || 'manual';
    const why = ctx.reason || 'requested';
    const from = action === 'promote' ? (canon ? canon.provider : null) : 'r2';
    const to = action === 'promote' ? 'r2' : (canon ? canon.provider : null);
    const log = async (outcome, reason, extra = {}) => {
        const repeat = trigger === 'sweep' && (outcome === 'refused' || outcome === 'dry_run') && await loggedToday(obj.id, action, outcome, !!extra.held);
        if (!repeat) await recordDecision({ obj, action, from, to, outcome, trigger, reason, inputs, settings, error: extra.error });
        return { ok: outcome === 'done' || outcome === 'already', outcome, object_id: obj.id, repeat, ...extra };
    };
    return { obj, locs, canon, held, settings, why, log, gate };
}

/** Why an object may not be promoted at all, from the record (no I/O), or null. */
async function promoteRefusal(obj, { locs, held }) {
    if (held) return 'under a retention hold (a hold freezes placement)';
    if (obj.legacy_ref) return 'not a native object (projected objects tier with their VOD)';
    if (obj.lifecycle_status !== 'ready') return `the object is ${obj.lifecycle_status}`;
    if (await db.isSandboxTenant(obj.app_id)) return 'developer sandbox objects are never tiered';
    return canonicalUnverified(obj, locs);
}

// ── Moves ────────────────────────────────────────────────────

const CHECK_ROUNDS = 3;               // checks of a canonical copy whose row keeps changing before a demotion gives up

/** The object and its canonical location as they are on record now ({ obj: null, loc: null } once removed). */
async function canonicalNow(objectId) {
    const obj = await model().getObject(objectId);
    if (!obj) return { obj: null, loc: null };
    return { obj, loc: canonicalLocation(obj, await model().listLocations(obj.id)) };
}

/** What a check of the canonical copy rests on: the object's sha256 and size, and the row's key, state and receipts. */
function canonicalFingerprint({ obj, loc }) {
    if (!obj) return 'removed';
    return JSON.stringify([obj.canonical_provider || 'local', obj.content_hash || null, String(obj.size_bytes ?? ''),
        loc ? [loc.id, loc.provider, loc.bucket || null, loc.key, loc.state, loc.checksum || null, loc.provider_checksum || null] : null]);
}

/**
 * Check the canonical copy (confirmCanonical) until its row on record is the one the check was made against: a row that
 * changed during the check (a receipt recorded, another key, another state) is checked again, CHECK_ROUNDS times at most.
 * → { ok: true, checked: { obj, loc } } | { ok: false, why }
 */
async function settledCanonical(start) {
    let checked = start;
    for (let round = 1; ; round++) {
        if (!checked.obj) return { ok: false, why: 'the object was removed while its canonical copy was checked' };
        if (!checked.loc || checked.loc.provider === 'r2') return { ok: false, why: 'no canonical copy besides R2' };
        const check = await confirmCanonical(checked.obj, checked.loc);
        if (!check.ok) return { ok: false, why: check.why };
        const now = await canonicalNow(checked.obj.id);
        if (canonicalFingerprint(now) === canonicalFingerprint(checked)) return { ok: true, checked };
        if (round >= CHECK_ROUNDS) return { ok: false, why: 'the canonical copy kept changing while it was checked' };
        checked = now;
    }
}

/**
 * Promote one native object to the R2 popularity cache and log the decision. ctx { trigger, reason, settings, pop }.
 * → { ok, outcome: done | already | refused | failed | dry_run, error?, bytes? }
 */
async function promote(objectId, ctx = {}) {
    const f = await frame(objectId, 'promote', ctx);
    if (f.missing) return { ok: false, outcome: 'refused', error: 'object not found' };
    const { obj, locs, canon, held, settings, why, log, gate } = f;
    if (ctx.residency) return await log('refused', `${why}; refused: ${ctx.residency}`, { error: ctx.residency });
    if (held) return await log('refused', `${why}; refused: under a retention hold (a hold freezes placement)`, { error: 'held', held: true });
    const r2Now = locs.find((l) => l.provider === 'r2');
    if (r2Now && r2Now.state === 'present' && r2Now.verified_at) return await log('already', `${why}; the R2 copy is already present`);
    const refusal = await promoteRefusal(obj, { locs, held });
    if (refusal) return await log('refused', `${why}; refused: ${refusal}`, { error: refusal });
    // The copy would cost more than the origin reads it saves (promoteRequireOriginSavings): a dry run is refused too.
    if (ctx.savings) return await log('refused', `${why}; refused: ${ctx.savings}`, { error: ctx.savings, blocked: 'savings' });
    if (!gate.eligible) return await log('refused', `${why}; refused: ${gate.reason} (provider class gate)`, { error: gate.reason, blocked: 'provider' });
    if (ctx.overBudget) return await log('refused', `${why}; refused: ${ctx.overBudget}`, { error: ctx.overBudget, blocked: 'budget' });
    const vs = vodStorage();
    if (!settings.active) return await log('dry_run', `gate off (active = false): would promote: ${why}${vs.providerAvailable('r2') ? '' : ' (R2 is not available now)'}`);
    if (!vs.providerAvailable('r2')) return await log('refused', `${why}; refused: R2 is not available`, { error: 'R2 not available' });
    const reads = require('../placement/b2-reads');
    if (canon?.provider === 'b2' && !await reads.room('move')) return { ok: false, outcome: 'refused', deferred: true, retry_at: new Date(reads.resetsAt()).toISOString() };

    await db.getDb().tx(async () => {
        await events().recordPlacement('media.replica.requested', obj.app_id, subjectOf(obj), {
            object_id: obj.id, app_id: obj.app_id || null, class: storagePolicy.classOf(obj), action: 'promote',
            from: canon ? canon.provider : null, to: 'r2', provider: 'r2', ...(ctx.demand ? { demand: ctx.demand } : {}),
        });
    });
    events().kick();
    const check = await confirmCanonical(obj, canon);
    if (!check.ok) return await log('refused', `${why}; refused: ${check.why}`, { error: check.why });
    const key = r2KeyFor(obj, canon);
    const size = Number(obj.size_bytes);
    let copied;
    try {
        copied = check.source.file ? await vs.uploadFile('r2', key, check.source.file, obj.mime_type || 'application/octet-stream')
            : await vs.copyBetweenProviders('b2', 'r2', key);
        if (!copied?.providerChecksum) {
            // The store named no SHA-256 for the copy: its size and the bytes read back, as before receipts.
            const head = await vs.headObject('r2', key);
            if (!head || head.size !== size) throw new Error(`the R2 copy is ${head ? `${head.size} bytes` : 'missing'}, not ${size} bytes`);
            const read = await vs.sha256Object('r2', key);
            if (!read || read.sha256 !== obj.content_hash) throw new Error('the R2 copy read back does not match the sha256 on record');
            copied = { size, sha256: read.sha256, providerChecksum: null };
        }
        if (copied.size !== size) throw new Error(`the R2 copy is ${copied.size} bytes, not ${size} bytes`);
        if (copied.sha256 !== obj.content_hash) throw new Error('the R2 copy does not match the sha256 on record');
    } catch (err) {
        if (require('../placement/b2-reads').isDeferred(err)) return { ok: false, outcome: 'refused', deferred: true, retry_at: err.retryAt };
        await vs.deleteObject('r2', key).catch(() => {});      // never leave an unrecorded or unverified copy behind
        return await log('failed', `${why}; the copy to R2 did not verify`, { error: err.message });
    }

    // A hold placed (or a delete made) while the bytes were copied wins: the new copy was never recorded, so
    // removing it moves nothing anyone could see.
    const now = await model().getObject(obj.id);
    if (!now || await model().isHeld(obj.id) || now.lifecycle_status !== 'ready') {
        await vs.deleteObject('r2', key).catch(() => {});
        const heldNow = !!now && now.lifecycle_status === 'ready';
        return await log('refused', `${why}; refused: the object was ${!now ? 'removed' : now.lifecycle_status !== 'ready' ? now.lifecycle_status : 'put under a hold'} during the copy (the copy was removed)`,
            heldNow ? { error: 'held', held: true } : { error: 'changed during the copy' });
    }
    await db.getDb().tx(async () => {
        // A fresh row: its created_at is when the object entered R2 (the demotion's "in R2 at least that long").
        await db.run("DELETE FROM media_locations WHERE object_id = ? AND provider = 'r2'", [obj.id]);
        await model().upsertLocation(obj.id, { provider: 'r2', bucket: vs.bucketFor('r2'), key, storage_class: 'cache', state: 'present',
            checksum: obj.content_hash, providerChecksum: copied.providerChecksum, size_bytes: size, verified: true });
        await model().setLocationState(canon.id, { state: 'present', size_bytes: size });
        await events().recordPlacement('media.replica.ready', obj.app_id, subjectOf(obj), {
            object_id: obj.id, app_id: obj.app_id || null, class: storagePolicy.classOf(obj), action: 'promote',
            provider: 'r2', key, bytes: size, replica_since: new Date().toISOString(),
        });
    });
    events().kick();
    console.log(`[ObjectTiers] ${obj.id} (${obj.app_id}) promoted to R2: ${key} (${(size / MB).toFixed(1)} MB)`);
    return await log('done', why, { bytes: size });
}

/**
 * Demote one native object from the R2 popularity cache (its R2 copy is deleted) and log the decision.
 * ctx as for promote(). → { ok, outcome, error? }
 */
async function demote(objectId, ctx = {}) {
    const f = await frame(objectId, 'demote', ctx);
    if (f.missing) return { ok: false, outcome: 'refused', error: 'object not found' };
    const { obj, locs, canon, held, settings, why, log, gate } = f;
    if (ctx.residency) return await log('refused', `${why}; refused: ${ctx.residency}`, { error: ctx.residency });
    if (held) return await log('refused', `${why}; refused: under a retention hold (a hold freezes placement)`, { error: 'held', held: true });
    const r2 = locs.find((l) => l.provider === 'r2');
    if (!r2) return await log('already', `${why}; there is no R2 copy`);
    // Reads of a ready object fall back to its canonical copy: never shift them onto a provider that is failing.
    if (obj.lifecycle_status === 'ready' && gate && !gate.eligible) {
        return await log('refused', `${why}; refused: ${gate.reason} (provider class gate); the R2 copy is kept`, { error: gate.reason, blocked: 'provider' });
    }
    const vs = vodStorage();
    if (!vs.providerConfigured('r2')) return await log('refused', `${why}; refused: R2 is not configured`, { error: 'R2 not configured' });
    if (!canon || canon.provider === 'r2') return await log('refused', `${why}; refused: no canonical copy besides R2 (the R2 copy is kept)`, { error: 'no canonical copy' });

    const reads = require('../placement/b2-reads');
    if (canon.provider === 'b2' && await reads.capRefused().catch(() => false)) return { ok: false, outcome: 'refused', deferred: true, retry_at: new Date(reads.resetsAt()).toISOString() };
    // The last good copy is never the one removed: the canonical copy must check out now. A dry run checks it too,
    // so it proposes (and projects the freed R2 cost of) only the demotions a live sweep could make. The check rests on
    // the canonical row it was made against (its key, state and recorded receipt): a row that changed since it was read
    // (a receipt recorded during the B2 read-cap wait or the HEAD) is checked again, and the row is held locked, and
    // compared once more, while the R2 copy and its row are removed. A change that wins the lock restarts the check.
    // Holds are read again under the same lock: one that committed before it refuses, one placed after it waits.
    let checked = { obj, loc: canon };
    for (let attempt = 1; ; attempt++) {
        const settled = await settledCanonical(checked);
        if (!settled.ok) return await log('refused', `${why}; refused: ${settled.why}; the R2 copy is kept (it may be the last good copy)`, { error: settled.why });
        checked = settled.checked;
        // A hold placed while the canonical copy was checked wins: placement stays as it is, the R2 copy is kept.
        if (await model().isHeld(obj.id)) {
            return await log('refused', `${why}; refused: the object was put under a hold while its canonical copy was checked (the R2 copy is kept)`, { error: 'held', held: true });
        }
        if (!settings.active) return await log('dry_run', `gate off (active = false): would demote: ${why}`);
        const out = await db.getDb().tx(async () => {
            // The object row and the rows its holds are read from (a clip's source VOD), then its canonical location
            // row: a write to the canonical row, and a hold placed on any of them (model.placeHold locks the row it
            // holds), waits until the R2 copy is gone or kept.
            await db.all(`SELECT id FROM media_objects WHERE id = @id
                    OR id IN (SELECT r.to_object_id FROM media_relationships r WHERE r.from_object_id = @id AND r.relation = 'clip_of')
                    OR id IN (SELECT v.object_id FROM clips c JOIN vods v ON v.id = c.vod_id WHERE c.object_id = @id)
                ORDER BY id FOR UPDATE`, { id: obj.id });
            await db.get('SELECT id FROM media_locations WHERE id = ? FOR UPDATE', [checked.loc.id]);
            // A hold that committed after the check above and before these locks still freezes placement.
            if ((await db.get(`SELECT ${db.heldSql('@id')} AS held`, { id: obj.id })).held) return { held: true };
            const now = await canonicalNow(obj.id);
            if (canonicalFingerprint(now) !== canonicalFingerprint(checked)) return { changed: now };
            await events().recordPlacement('media.replica.draining', obj.app_id, subjectOf(obj), {
                object_id: obj.id, app_id: obj.app_id || null, class: storagePolicy.classOf(obj), action: 'demote',
                provider: 'r2', key: r2.key, ...(ctx.demand ? { demand: ctx.demand } : {}),
            });
            try {
                await vs.deleteObject('r2', r2.key);
                const still = await vs.headObject('r2', r2.key);
                if (still) throw new Error('the R2 copy is still there after the delete');
            } catch (err) {
                return { failed: err };
            }
            await db.run('DELETE FROM media_locations WHERE id = ?', [r2.id]);
            await model().setLocationState(checked.loc.id, { state: 'present', size_bytes: Number(checked.obj.size_bytes) });
            await events().recordPlacement('media.replica.evicted', obj.app_id, subjectOf(obj), {
                object_id: obj.id, app_id: obj.app_id || null, class: storagePolicy.classOf(obj), action: 'demote',
                provider: 'r2', key: r2.key,
            });
            return { done: true };
        });
        if (out.held) {
            return await log('refused', `${why}; refused: the object was put under a hold before the R2 copy was removed (the R2 copy is kept)`, { error: 'held', held: true });
        }
        if (out.failed) {
            events().kick();
            return await log('failed', `${why}; the R2 copy could not be removed`, { error: out.failed.message });
        }
        if (out.done) break;
        if (attempt >= CHECK_ROUNDS) {
            const e = 'the canonical copy kept changing while it was checked';
            return await log('refused', `${why}; refused: ${e}; the R2 copy is kept (it may be the last good copy)`, { error: e });
        }
        checked = out.changed;
    }
    events().kick();
    console.log(`[ObjectTiers] ${obj.id} (${obj.app_id}) demoted from R2 (${why})`);
    return await log('done', why);
}

// ── Candidates ───────────────────────────────────────────────

/**
 * Value per dollar of an R2 copy of this row (../placement/value.js): its reads in the last hour (Valkey demand)
 * or else its 7-day unique viewers, scaled to a month of requests, against R2 Standard's storage, read and retrieval prices (media.cost_tiers) and, for a promotion,
 * the class's minimum residency beyond that month (media.storage_policy), which the copy commits to. Free
 * allowances are not counted: a promotion is priced at the margin.
 *
 * With `origin` (a promotion's measured 7 days, ./origin-reads.js; media.object_tier promoteScoreByOriginCost on), the
 * measurement replaces the viewer estimate: the requests are the reads the origin served, and each is worth its
 * measured origin dollars, both over a month. The score is then the origin dollars the copy would save per dollar it
 * costs; an object with no measured origin read, or whose origin costs $0 (a local copy), scores 0.
 */
function scoreOf(row, cls, { committing = false, origin = null } = {}) {
    const p = costTiers.settings().r2.standard;
    const storage = Number(p.storagePerGbMonth) || 0;
    const residencyDays = committing ? Math.max(storagePolicy.settings().classes[cls].minResidencyMs / DAY_MS, Number(p.minResidencyDays) || 0) : 0;
    const misses = origin ? Number(origin.misses) || 0 : 0;
    return value.score({
        // A row that carries a month of counts (the demotion scan) is read as is: an idle copy has no viewer in the
        // 7-day window, so only the longer count tells a copy last viewed 20 days ago from one never viewed.
        requests: origin ? misses * MONTH_DAYS / popularity.WINDOW_DAYS
            : row.reads_1h != null ? (Number(row.reads_1h) || 0) * 24 * MONTH_DAYS
            : row.unique_viewers_30d != null ? Number(row.unique_viewers_30d) || 0
            : (Number(row.unique_viewers_7d) || 0) * MONTH_DAYS / popularity.WINDOW_DAYS,
        bytes: Number(row.size_bytes) || 0,
        storageCost: storage,
        requestCost: (Number(p.classBPerMillion) || 0) / 1e6,
        retrievalCost: Number(p.retrievalPerGb) || 0,
        residencyCost: storage * Math.max(0, residencyDays - MONTH_DAYS) / MONTH_DAYS,
        latencyValue: origin ? (misses > 0 ? (Number(origin.usd) || 0) / misses : 0) : LATENCY_VALUE,
    });
}

/** What a promotion's viewer-estimated score was read from: the hour of Valkey reads, or the 7 days of viewers. */
const valueBasis = (row) => (row.reads_1h != null ? 'reads_1h' : 'unique_viewers_7d');

const fmtScore = (v) => (Number.isFinite(v) ? Number(v.toPrecision(4)).toString() : String(v));

const SCAN_PAGE = 500;               // rows read per page of the promotion scan
const SWEEP_KEEP = 500;              // top-ranked promotion candidates a sweep keeps
const OVERSIZE_COUNT_MAX = 100000;   // objects oversizeBlockedCount counts at most (capped: true at the limit)

/**
 * Ready native objects that pass the popularity, recency and size thresholds and have no R2 copy yet, each with
 * its class and value_per_dollar, highest value per dollar first (then most viewed). Every eligible row is scored
 * before the limit applies (a most-viewed prefix would drop smaller objects that are worth more per dollar), but
 * the scan reads SCAN_PAGE rows at a time and holds only the best `limit`, so memory stays bounded.
 * excludeSandbox drops developer-sandbox tenants in the query (their objects are never tiered).
 * With `demand` (the sweep's Valkey reader), the hourly reads replace the daily counts: see hotPromotionCandidates.
 */
async function promotionCandidates(settings, { now = Date.now(), appId = null, limit = 200, excludeSandbox = false, demand = null } = {}) {
    if (demand) return await hotPromotionCandidates(settings, demand, { now, appId, limit, excludeSandbox });
    const today = popularity.dayOf(now);
    // The exact, inclusive 7-day window ending today, as popularity.stats reads it: a row dated after today is not counted.
    const args = [popularity.windowStart(today, popularity.WINDOW_DAYS), today];
    const rank = (a, b) => b.value_per_dollar - a.value_per_dollar || Number(b.unique_viewers_7d) - Number(a.unique_viewers_7d) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    let best = [];
    for (let after = ''; ;) {
        const rows = await db.all(`SELECT o.*, p.viewers AS unique_viewers_7d, p.last_day AS last_viewed_day, p.days AS days_viewed_7d
        FROM (SELECT object_id, SUM(unique_viewers)::bigint AS viewers, MAX(day) AS last_day, COUNT(DISTINCT day) AS days FROM media_object_views_daily
              WHERE day >= ? AND day <= ? AND unique_viewers > 0 GROUP BY object_id) p
        JOIN media_objects o ON o.id = p.object_id
        WHERE o.id > ? AND o.legacy_ref IS NULL AND o.lifecycle_status = 'ready'
          AND p.viewers >= ? AND p.last_day >= ? AND p.days >= ? AND o.size_bytes >= ? AND o.size_bytes <= ?
          AND NOT EXISTS (SELECT 1 FROM media_locations l WHERE l.object_id = o.id AND l.provider = 'r2' AND l.state = 'present')${appId ? ' AND o.app_id = ?' : ''}${excludeSandbox
        ? " AND NOT EXISTS (SELECT 1 FROM apps a WHERE a.app_id = o.app_id AND a.env = 'sandbox')" : ''}
        ORDER BY o.id LIMIT ?`,
        [...args, after, settings.promoteMinUniqueViewers7d, popularity.windowStart(today, settings.promoteRecentAccessDays), minDaysViewed(settings),
            Math.ceil(settings.promoteMinSizeMb * MB), Math.floor(settings.promoteMaxSizeMb * MB), ...(appId ? [appId] : []), SCAN_PAGE]);
        for (const r of rows) {
            r.class = storagePolicy.classOf(r);
            r.value_per_dollar = scoreOf(r, r.class, { committing: true });
            r.days_viewed_7d = Number(r.days_viewed_7d) || 0;
            r.demand = { source: 'pg', metric: 'unique_viewers_7d', value: Number(r.unique_viewers_7d) || 0, threshold: settings.promoteMinUniqueViewers7d };
        }
        best = best.concat(await withOriginDemand(settings, rows, now)).sort(rank).slice(0, limit);
        if (rows.length < SCAN_PAGE) return best;
        after = rows[rows.length - 1].id;
    }
}

/**
 * How many objects the size bound alone keeps out of R2 (plan new 118): ready native objects of non-sandbox tenants
 * with no R2 copy that pass the promotion's demand rules on the given demand source (`demand`, the sweep's Valkey
 * reader, or the daily counts without it) but are over promoteMaxSizeMb, so no sweep ever ranks them. It is
 * promotionCandidates itself with the size window moved to just above the bound (a whole byte: MB is a power of two,
 * so the division is exact), so the demand rules are never written twice. A failed read throws: never a 0.
 * → { count, bytes, max_bytes, demand_source, capped }
 */
async function oversizeBlockedCount(settings, { now = Date.now(), demand = null } = {}) {
    const { rows, maxBytes, capped } = await oversizeRows(settings, { now, demand });
    return { count: rows.length, bytes: rows.reduce((n, r) => n + (Number(r.size_bytes) || 0), 0), max_bytes: maxBytes,
        demand_source: demand ? 'valkey' : 'pg', capped };
}

/** The rows both oversize readers count (oversizeBlockedCount, oversizeBlocked): promotionCandidates just above the bound. */
async function oversizeRows(settings, { now = Date.now(), appId = null, demand = null } = {}) {
    const maxBytes = Math.floor(settings.promoteMaxSizeMb * MB);
    const above = { ...settings, promoteMinSizeMb: (maxBytes + 1) / MB, promoteMaxSizeMb: Number.MAX_SAFE_INTEGER / MB };
    const rows = await promotionCandidates(above, { now, appId, limit: OVERSIZE_COUNT_MAX, excludeSandbox: true, demand });
    return { rows, maxBytes, capped: rows.length >= OVERSIZE_COUNT_MAX };
}

/** The demand fields a decision records for a Valkey reading: source, the hourly reads and the class's threshold. */
function hotDemand(demand, reads, threshold) {
    return { source: 'valkey', metric: 'reads_1h', value: reads, threshold, region: demand.region, window_s: demand.window_s };
}

/** The origin-cost rule is on: promoteMinOriginMisses7d or promoteMinOriginUsd7d above 0. */
const originRuleOn = (s) => Number(s.promoteMinOriginMisses7d) > 0 || Number(s.promoteMinOriginUsd7d) > 0;
/** Promotions rank by the measured origin cost, not the viewer estimate: promoteScoreByOriginCost. */
const originScoreOn = (s) => s.promoteScoreByOriginCost === true;

/**
 * The second promotion requirement (plan new 118): of the rows that passed the audience rules, keep those whose
 * measured origin reads over the 7 days (./origin-reads.js: reads a copy other than R2 served, and their list-price
 * cost) reach promoteMinOriginMisses7d and promoteMinOriginUsd7d; each kept row carries `origin_7d`. One query per
 * page. With promoteScoreByOriginCost, every row is also scored again from those figures (value_basis 'origin_7d').
 * Off (both keys 0, the score from the viewers): every row, no query. A failed read throws: never "no origin reads".
 */
async function withOriginDemand(settings, rows, now) {
    if ((!originRuleOn(settings) && !originScoreOn(settings)) || !rows.length) return rows;
    await originReads.flush();
    let got;
    try {
        got = await originReads.stats({ ids: rows.map((r) => r.id), now });
    } catch (err) {
        // A PostgreSQL read, not Valkey's: the sweep must fail on it, not fall back to the daily counts (sweepCandidates).
        throw Object.assign(new Error(`origin reads unreadable: ${err.message}`), { originReads: true, cause: err });
    }
    const minMisses = Number(settings.promoteMinOriginMisses7d) || 0;
    const minUsd = Number(settings.promoteMinOriginUsd7d) || 0;
    return rows.filter((r) => {
        r.origin_7d = got.get(r.id) || { misses: 0, bytes: 0, usd: 0 };
        if (originScoreOn(settings)) {
            r.value_per_dollar = scoreOf(r, r.class, { committing: true, origin: r.origin_7d });
            r.value_basis = 'origin_7d';
        }
        return r.origin_7d.misses >= minMisses && r.origin_7d.usd >= minUsd;
    });
}

/**
 * Why a promotion candidate's measured origin savings do not pay for its R2 copy, or null (plan new 118). Only with
 * promoteRequireOriginSavings and promoteScoreByOriginCost both on: the value per dollar is then the origin dollars
 * the copy would save per dollar it costs, and below 1 the copy costs more than it saves. A row scored without the
 * measured origin figures (no origin_7d, another value_basis) or with a score that is not a number is refused as
 * well: no measurement is never read as enough savings.
 */
function savingsRefusal(c, s) {
    if (s.promoteRequireOriginSavings !== true || !originScoreOn(s)) return null;
    const score = Number(c.value_per_dollar);
    if (!c.origin_7d || c.value_basis !== 'origin_7d' || !Number.isFinite(score)) {
        return 'no measured origin savings on record to weigh against the R2 copy (promoteRequireOriginSavings)';
    }
    if (score >= 1) return null;
    const monthly = (Number(c.origin_7d.usd) || 0) * MONTH_DAYS / popularity.WINDOW_DAYS;
    return `value per dollar ${fmtScore(score)} < 1: the measured origin cost the copy would save (${fmtUsd(monthly)} a month) does not cover what the R2 copy costs (promoteRequireOriginSavings)`;
}

/** promoteMinDaysViewed as a whole number of days (1 when unset: no sustained-demand rule beyond the others). */
function minDaysViewed(settings) {
    return Math.max(1, parseInt(settings.promoteMinDaysViewed, 10) || 1);
}

/**
 * The Valkey form of promotionCandidates: ready native objects in the size bounds with no R2 copy, paged by id
 * (SCAN_PAGE rows, one hotness MGET per page), kept when their reads in the last hour reach their class's
 * promoteReadsPerHour; ranked by value per dollar at that rate, then reads. A failed read throws (the sweep falls back).
 * With promoteMinDaysViewed above 1, an hour's reads are not enough alone: the object must also have viewers on that
 * many distinct days of the 7-day window in the daily counts (one query per page, for the hot rows only). The
 * counts read are kept on the row (`pop`), so the sweep's decision records the evidence it was chosen on.
 */
async function hotPromotionCandidates(settings, demand, { now = Date.now(), appId = null, limit = 200, excludeSandbox = false } = {}) {
    const minDays = minDaysViewed(settings);
    const rank = (a, b) => b.value_per_dollar - a.value_per_dollar || b.reads_1h - a.reads_1h || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    let best = [];
    for (let after = ''; ;) {
        const rows = await db.all(`SELECT o.* FROM media_objects o
        WHERE o.id > ? AND o.legacy_ref IS NULL AND o.lifecycle_status = 'ready' AND o.size_bytes >= ? AND o.size_bytes <= ?
          AND NOT EXISTS (SELECT 1 FROM media_locations l WHERE l.object_id = o.id AND l.provider = 'r2' AND l.state = 'present')${appId ? ' AND o.app_id = ?' : ''}${excludeSandbox
        ? " AND NOT EXISTS (SELECT 1 FROM apps a WHERE a.app_id = o.app_id AND a.env = 'sandbox')" : ''}
        ORDER BY o.id LIMIT ?`,
        [after, Math.ceil(settings.promoteMinSizeMb * MB), Math.floor(settings.promoteMaxSizeMb * MB), ...(appId ? [appId] : []), SCAN_PAGE]);
        const heat = rows.length ? await demand.read(rows.map((r) => r.id)) : new Map();
        const hot = [];
        for (const r of rows) {
            r.class = storagePolicy.classOf(r);
            r.reads_1h = heat.get(String(r.id)) || 0;
            const { promoteReadsPerHour } = storagePolicy.bandFor(r.class);
            if (r.reads_1h < promoteReadsPerHour) continue;
            r.value_per_dollar = scoreOf(r, r.class, { committing: true });
            r.demand = hotDemand(demand, r.reads_1h, promoteReadsPerHour);
            hot.push(r);
        }
        let sustained = hot;
        if (minDays > 1 && hot.length) {
            const days = await popularity.stats({ ids: hot.map((r) => r.id), days: popularity.WINDOW_DAYS, now });
            for (const r of hot) {
                r.pop = days.get(r.id) || null;
                r.days_viewed_7d = r.pop ? r.pop.days_viewed : 0;
            }
            sustained = hot.filter((r) => r.days_viewed_7d >= minDays);
        }
        best = best.concat(await withOriginDemand(settings, sustained, now)).sort(rank).slice(0, limit);
        if (rows.length < SCAN_PAGE) return best;
        after = rows[rows.length - 1].id;
    }
}

/**
 * Native objects with an R2 copy that should lose it: not ready any more (first, whatever their score), or idle,
 * lowest value per dollar of keeping the copy first (its viewers over the kept month, since an idle copy has none
 * in the last 7 days), then the largest. With `demand` (the sweep's Valkey reader, one MGET per SCAN_PAGE copies), a
 * ready object is cold when its reads in the last hour fall below its class's demoteReadsPerHour instead of idle by
 * the daily counts (still in R2 at least demoteIdleDays either way). → [{ row, reason, class, value_per_dollar, demand }]
 */
async function demotionCandidates(settings, { now = Date.now(), appId = null, demand = null } = {}) {
    const idleFrom = popularity.windowStart(popularity.dayOf(now), settings.demoteIdleDays);
    const monthFrom = popularity.windowStart(popularity.dayOf(now), popularity.KEEP_DAYS);
    const rows = await db.all(`SELECT o.*, l.created_at AS r2_since, l.state AS r2_state, l.size_bytes AS r2_size_bytes,
                (SELECT MAX(d.day) FROM media_object_views_daily d WHERE d.object_id = o.id AND d.unique_viewers > 0) AS last_viewed_day,
                (SELECT COALESCE(SUM(d.unique_viewers), 0)::bigint FROM media_object_views_daily d WHERE d.object_id = o.id AND d.day >= ?) AS unique_viewers_30d
            FROM media_locations l JOIN media_objects o ON o.id = l.object_id
            WHERE l.provider = 'r2' AND o.legacy_ref IS NULL${appId ? ' AND o.app_id = ?' : ''}
            ORDER BY (o.lifecycle_status = 'ready'), o.id`, appId ? [monthFrom, appId] : [monthFrom]);
    if (demand) {
        for (let i = 0; i < rows.length; i += SCAN_PAGE) {
            const page = rows.slice(i, i + SCAN_PAGE);
            const heat = await demand.read(page.map((r) => r.id));
            for (const r of page) r.reads_1h = heat.get(String(r.id)) || 0;
        }
    }
    const out = [];
    for (const r of rows) {
        const cls = storagePolicy.classOf(r);
        const { demoteReadsPerHour } = storagePolicy.bandFor(cls);
        const scored = { row: r, class: cls, value_per_dollar: scoreOf(r, cls),
            demand: demand ? hotDemand(demand, r.reads_1h, demoteReadsPerHour) : { source: 'pg', metric: 'last_viewed_day', value: r.last_viewed_day || null, threshold: idleFrom } };
        if (r.lifecycle_status !== 'ready') { out.push({ ...scored, reason: `the object is ${r.lifecycle_status}` }); continue; }
        const since = msOf(r.r2_since);
        const settled = !Number.isFinite(since) || now - since >= settings.demoteIdleDays * DAY_MS;
        if (!settled) continue;
        if (demand) {
            if (r.reads_1h < demoteReadsPerHour) {
                out.push({ ...scored, reason: `${r.reads_1h} reads in the last hour (demand valkey, region ${demand.region}) < demoteReadsPerHour ${demoteReadsPerHour} (class ${cls}); `
                    + `in R2 since ${r.r2_since || 'unknown'} (at least demoteIdleDays ${settings.demoteIdleDays})` });
            }
        } else if (!r.last_viewed_day || r.last_viewed_day < idleFrom) {
            out.push({ ...scored, reason: `no viewer since ${r.last_viewed_day || 'the kept counts began'} (idle for demoteIdleDays ${settings.demoteIdleDays}); in R2 since ${r.r2_since || 'unknown'}` });
        }
    }
    const forced = (c) => (c.row.lifecycle_status === 'ready' ? 1 : 0);
    out.sort((a, b) => forced(a) - forced(b) || a.value_per_dollar - b.value_per_dollar
        || Number(b.row.size_bytes) - Number(a.row.size_bytes) || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0));
    return out;
}

/** Where a move stands in its class's ranking and budget: `class video, value per dollar 1234, 1 of budget 3 (maxPromotionsPerSweep)`. */
function rankNote(cls, score, slot, budgetKey, basis = null) {
    return `class ${cls}, value per dollar ${fmtScore(score)}${basis === 'origin_7d' ? ' (measured origin cost per R2 dollar, promoteScoreByOriginCost)' : ''}, ${slot} of budget ${storagePolicy.budgetFor(cls)[budgetKey]} (${budgetKey}, media.storage_policy)`;
}

/** The sustained-demand part of a promotion's reason, or '' while promoteMinDaysViewed is 1 (no such rule). */
function daysNote(c, s) {
    const min = minDaysViewed(s);
    return (min > 1 ? `viewed on ${c.days_viewed_7d} of the last 7 days >= promoteMinDaysViewed ${min}; ` : '') + originNote(c, s);
}

/** The origin-cost part of a promotion's reason, or '' while the rule is off. */
function originNote(c, s) {
    if (!c.origin_7d) return '';
    const o = c.origin_7d;
    if (!originRuleOn(s)) return `${o.misses} reads served without the R2 copy in 7 days (${(o.bytes / MB).toFixed(1)} MB from the origin), origin cost ${fmtUsd(o.usd)}; `;
    return `${o.misses} reads served without the R2 copy in 7 days (${(o.bytes / MB).toFixed(1)} MB from the origin) >= promoteMinOriginMisses7d ${s.promoteMinOriginMisses7d}, `
        + `origin cost ${fmtUsd(o.usd)} >= promoteMinOriginUsd7d ${fmtUsd(s.promoteMinOriginUsd7d)}; `;
}

function promoteReason(c, s, slot) {
    if (c.demand && c.demand.source === 'valkey') {
        return `${c.reads_1h} reads in the last hour (demand valkey, region ${c.demand.region}) >= promoteReadsPerHour ${c.demand.threshold} (class ${c.class}); `
            + daysNote(c, s)
            + `${(Number(c.size_bytes) / MB).toFixed(1)} MB (promoteMinSizeMb ${s.promoteMinSizeMb} to promoteMaxSizeMb ${s.promoteMaxSizeMb}); `
            + rankNote(c.class, c.value_per_dollar, slot, 'maxPromotionsPerSweep', c.value_basis);
    }
    return `${c.unique_viewers_7d} unique viewers in 7 days >= promoteMinUniqueViewers7d ${s.promoteMinUniqueViewers7d}; last viewed ${c.last_viewed_day} `
        + `(within promoteRecentAccessDays ${s.promoteRecentAccessDays}); ${daysNote(c, s)}${(Number(c.size_bytes) / MB).toFixed(1)} MB (promoteMinSizeMb ${s.promoteMinSizeMb} to promoteMaxSizeMb ${s.promoteMaxSizeMb}); `
        + rankNote(c.class, c.value_per_dollar, slot, 'maxPromotionsPerSweep', c.value_basis);
}

/** What the policy would promote now, each with what (on record) would refuse it; database only. */
async function candidates({ appId = null, limit = 20, now = Date.now(), settings = policy.settings() } = {}) {
    const list = await promotionCandidates(settings, { now, appId, limit: Math.min(Math.max(parseInt(limit, 10) || 20, 1), 200) });
    // Each candidate's measured 7-day origin reads and cost, whether or not the origin rule is on: the figures an
    // operator picks promoteMinOriginMisses7d and promoteMinOriginUsd7d from. A failed read is null with
    // origin_7d_error, never 0 misses.
    let figures = null;
    try { figures = await originReads.stats({ ids: list.filter((c) => !c.origin_7d).map((c) => c.id), now }); } catch (err) {
        console.warn('[ObjectTiers] origin reads not readable:', err.message);
    }
    return await Promise.all(list.map(async (c) => {
        const origin = c.origin_7d || (figures ? figures.get(c.id) || { misses: 0, bytes: 0, usd: 0 } : null);
        return {
            object_id: c.id, app_id: c.app_id, kind: c.kind, class: c.class, value_per_dollar: c.value_per_dollar, value_basis: c.value_basis || valueBasis(c),
            size_bytes: c.size_bytes, unique_viewers_7d: c.unique_viewers_7d, days_viewed_7d: c.days_viewed_7d, last_viewed_day: c.last_viewed_day, origin_7d: origin,
            ...(origin ? {} : { origin_7d_error: 'unreadable' }),
            blocked_by: await promoteRefusal(c, { locs: await model().listLocations(c.id), held: await model().isHeld(c.id) }) || savingsRefusal(c, settings),
        };
    }));
}

// ── The sweep ────────────────────────────────────────────────

function tally(out, r) {
    if (r.repeat) out.repeats++;
    else if (r.outcome === 'done') out[r.action === 'demote' ? 'demoted' : 'promoted']++;
    else if (r.outcome === 'dry_run') out[r.action === 'demote' ? 'would_demote' : 'would_promote']++;
    else out[r.outcome] = (out[r.outcome] || 0) + 1;
    if (!r.repeat && r.outcome === 'refused' && r.held) out.held++;      // of the refusals, those a hold made
    if (r.outcome === 'failed') out.errors.push({ object_id: r.object_id, action: r.action, error: r.error });
}

/** When the object last moved: its latest completed promotion or demotion, else null. */
async function lastMovedAt(objectId) {
    const r = await db.get(`SELECT MAX(decided_at) AS at FROM media_object_tier_decisions WHERE object_id = ? AND outcome = 'done'`, [objectId]);
    return r && r.at ? r.at : null;
}

/** Why the class's minimum residency (media.storage_policy) holds this object where it is, or null. */
async function residencyRefusal(obj, cls, action, now) {
    const { minResidencyMs } = storagePolicy.settings().classes[cls];
    if (!minResidencyMs) return null;
    const lastAt = await lastMovedAt(obj.id);
    if (storagePolicy.mayMove({ class: cls, lastMovedAt: lastAt, now })) return null;
    return `minimum residency of ${minResidencyMs} ms for class ${cls} (media.storage_policy) not reached since the last move at ${lastAt}; ${action} suppressed`;
}

/** The sweep's Valkey demand reader, or null when Valkey is not configured. read(ids) throws on any failure. */
function valkeyDemand(now) {
    const demand = require('../placement/demand');
    if (!demand.available()) return null;
    return { region: demand.region(), window_s: (demand.WINDOW_BUCKETS * demand.BUCKET_MS) / 1000,
        read: (ids) => demand.hotness({ objectIds: ids, now, strict: true }) };
}

/**
 * Both candidate lists, from one demand source for the whole sweep: Valkey's hourly reads, or (Valkey absent, or a
 * read failed or timed out anywhere in the scan) the daily PostgreSQL counts. Read before anything moves, so a
 * failure part-way never leaves a sweep acting on two signals. → { source, fallback, demote, promote }
 */
async function sweepCandidates(settings, now) {
    const heat = valkeyDemand(now);
    let fallback = heat ? null : 'Valkey is not configured';
    if (heat) {
        try {
            return { source: 'valkey', fallback, heat, demote: await demotionCandidates(settings, { now, demand: heat }),
                promote: await promotionCandidates(settings, { now, limit: SWEEP_KEEP, excludeSandbox: true, demand: heat }) };
        } catch (err) {
            // Unreadable origin counts are not a Valkey failure: the daily-count path reads the same table, so the
            // sweep fails (no decision) rather than switching its demand signal and blaming Valkey.
            if (err.originReads) throw err;
            fallback = `Valkey read failed: ${err.message}`;
        }
    }
    return { source: 'pg', fallback, demote: await demotionCandidates(settings, { now }),
        promote: await promotionCandidates(settings, { now, limit: SWEEP_KEEP, excludeSandbox: true }) };
}

/**
 * One pass over native objects. → { gate, demand_source, demand_fallback?, constraints: { promote_gate, refused: { provider, budget, savings },
 * hot_usd_per_month: { <class>: { spend, projected, ceiling } } }, oversize_blocked: { count, bytes, max_bytes, demand_source, capped, error? }, promoted, demoted, would_promote, would_demote, already, refused, held (of
 * the refusals, those a hold made), failed,
 * repeats, skipped_backoff, candidates: { promote, demote }, rotated, errors, headroom? (MEDIA_HEADROOM_CMD on), deferred_promotions? }
 */
async function runSweep({ trigger = 'sweep', now = Date.now() } = {}) {
    if (drill.enabled) return { skipped: true, reason: 'restore drill (MEDIA_DRILL)' };
    if (sweepState.running) return { skipped: true, reason: 'already running' };
    sweepState.running = true;
    try {
        const settings = policy.settings();
        const out = { gate: !!settings.active, promoted: 0, demoted: 0, would_promote: 0, would_demote: 0, already: 0, refused: 0, held: 0, failed: 0,
            repeats: 0, skipped_backoff: 0, candidates: { promote: 0, demote: 0 }, rotated: await popularity.rotate({ now }), errors: [] };
        // Origin reads past their 8 days go; nothing in them names a reader, so nothing else must go first.
        await originReads.prune({ now }).catch((err) => console.warn('[ObjectTiers] origin reads not pruned:', err.message));

        const picked = await sweepCandidates(settings, now);
        out.demand_source = picked.source;
        if (picked.fallback) {
            out.demand_fallback = picked.fallback;
            console.warn(`[ObjectTiers] Sweep eligibility reads the daily PostgreSQL counts: ${picked.fallback}`);
        }
        require('../placement/metrics-binding').inc('media_sweep_demand_source_total', { source: picked.source });

        // Demotions first: they free the R2 cache, and a deleted object's copy should not wait behind promotions.
        const demote_ = picked.demote;
        out.candidates.demote = demote_.length;
        // Budgets and residency are per class (media.storage_policy); a class spends only its own budget, in the
        // candidates' value-per-dollar order. A refusal (residency, hold) or a back-off spends nothing, so the next
        // in line takes the slot.
        const spent = { promote: {}, demote: {} };
        // A slot is spent by a move, a failed move, a dry run (a repeat of one logged earlier today included: it is only
        // not logged again, and a live sweep would make that move), or a promotion's provider-gate refusal, repeated or not
        // (every promotion relies on R2, so the next in line would be refused for the same reason and a closed R2 costs
        // the class at most its budget of rows). A demotion's gate is the candidate's own canonical provider, so its
        // refusal spends nothing and an object with a healthy canonical copy takes the slot.
        const spends = (r, action) => (action === 'promote' && r.blocked === 'provider') || ['done', 'failed', 'dry_run'].includes(r.outcome);
        const blocked = (r) => { if (r.blocked) out.constraints.refused[r.blocked]++; };
        // The storage ceiling (F2.6): each class's R2 copies at list price, held in exact aggregate bytes × tariff
        // (BigInt) rather than accumulated dollar floats. `spendBytes` follows the moves made; `projectedBytes`
        // also counts dry runs (the moves the sweep would make), and the ceiling is compared against it exactly.
        const price = hotPrice();
        const spendBytes = await hotBytes();
        const projectedBytes = { ...spendBytes };
        const closed = new Set();
        out.constraints = { promote_gate: providers.placementGate('r2', 'online-hot'), refused: { provider: 0, budget: 0, savings: 0 }, hot_usd_per_month: {} };
        const room = (action, cls) => (spent[action][cls] || 0) < storagePolicy.budgetFor(cls)[action === 'promote' ? 'maxPromotionsPerSweep' : 'maxDemotionsPerSweep'];
        const subtractBytes = (have, freed) => (have > freed ? have - freed : 0n);
        for (const { row, reason, class: cls, value_per_dollar: score, demand } of demote_) {
            if (!room('demote', cls)) continue;
            if (await inBackoff(row.id, 'demote')) { out.skipped_backoff++; continue; }
            // A copy of an object that is no longer ready is removed regardless of residency.
            const residency = row.lifecycle_status === 'ready' ? await residencyRefusal(row, cls, 'demote', now) : null;
            const r = await demote(row.id, { trigger, settings, now, residency, valuePerDollar: score, demand,
                reason: `${reason}; ${rankNote(cls, score, (spent.demote[cls] || 0) + 1, 'maxDemotionsPerSweep')}` });
            tally(out, { ...r, action: 'demote' });
            blocked(r);
            if (spends(r, 'demote')) spent.demote[cls] = (spent.demote[cls] || 0) + 1;
            // hotBytes() counted only present copies: a corrupt or pending one leaves the class's spend as it was.
            if (['done', 'dry_run'].includes(r.outcome) && row.r2_state === 'present') {
                const freed = bigBytes(row.r2_size_bytes ?? row.size_bytes);
                projectedBytes[cls] = subtractBytes(projectedBytes[cls], freed);
                if (r.outcome === 'done') spendBytes[cls] = subtractBytes(spendBytes[cls], freed);
            }
        }

        // Every eligible candidate is ranked (not a most-viewed prefix); the best SWEEP_KEEP are kept, so no class is crowded out of its budget.
        // Promotions are batch work (hash, upload, read back): they wait while the host says defer (jobs/headroom.js,
        // off unless MEDIA_HEADROOM_CMD). Demotions above still run: they only end R2 copies the policy no longer wants.
        const headroom = await require('../jobs/headroom').ask();
        if (headroom.gate === 'on') out.headroom = { batch: headroom.batch, storage: headroom.storage, reasons: headroom.reasons };
        const promote_ = headroom.batch === 'defer' ? [] : picked.promote;
        out.candidates.promote = picked.promote.length;
        if (headroom.batch === 'defer') {
            out.deferred_promotions = picked.promote.length;
            require('../jobs/headroom').held('r2_promotion', picked.promote.map((c) => c.id));   // media_headroom_held_total
        }
        for (const c of promote_) {
            const cls = c.class;
            if (!room('promote', cls) || closed.has(cls)) continue;
            if (await inBackoff(c.id, 'promote')) { out.skipped_backoff++; continue; }
            const residency = await residencyRefusal(c, cls, 'promote', now);
            const copyBytes = bigBytes(c.size_bytes);
            const cost = usdForBytes(copyBytes, price);
            const ceiling = storagePolicy.hotCeilingFor(cls);
            const usd = usdForBytes(projectedBytes[cls], price);
            const budget = { class: cls, usd_per_month: usd, copy_usd_per_month: cost, ceiling };
            // A zero ceiling closes the class even when R2's configured price is zero (every copy would then cost $0).
            const overBudget = ceiling === 0
                ? `class ${cls} has maxHotUsdPerMonth $0 (media.storage_policy): it never promotes; the class promotes nothing more this sweep`
                : ceiling != null && exceedsCeiling(projectedBytes[cls] + copyBytes, ceiling, price)
                    ? `class ${cls} R2 storage would reach ${fmtUsd(usdForBytes(projectedBytes[cls] + copyBytes, price))}/month (${fmtUsd(usd)} now + ${fmtUsd(cost)} for this copy) > maxHotUsdPerMonth ${fmtUsd(ceiling)} (media.storage_policy); the class promotes nothing more this sweep`
                    : null;
            const r = await promote(c.id, { trigger, reason: promoteReason(c, settings, (spent.promote[cls] || 0) + 1), settings, now, residency, valuePerDollar: c.value_per_dollar, valueBasis: c.value_basis || valueBasis(c),
                demand: c.demand, budget, overBudget, savings: savingsRefusal(c, settings), origin: c.origin_7d, pop: picked.source === 'pg' ? { unique_viewers: c.unique_viewers_7d, last_viewed_day: c.last_viewed_day, days_viewed: c.days_viewed_7d } : c.pop });
            tally(out, { ...r, action: 'promote' });
            blocked(r);
            if (r.blocked === 'budget') closed.add(cls);
            if (spends(r, 'promote')) spent.promote[cls] = (spent.promote[cls] || 0) + 1;
            if (['done', 'dry_run'].includes(r.outcome)) projectedBytes[cls] += copyBytes;
            if (r.outcome === 'done') spendBytes[cls] += copyBytes;
        }
        for (const cls of storagePolicy.CLASSES) {
            out.constraints.hot_usd_per_month[cls] = { spend: usdForBytes(spendBytes[cls], price), projected: usdForBytes(projectedBytes[cls], price), ceiling: storagePolicy.hotCeilingFor(cls) };
        }

        // Kept out by size alone (plan new 118), on the demand source this sweep used, so /metrics can alert on it:
        // a count that could not be read is unknown (count null, the error kept), never 0.
        try {
            out.oversize_blocked = await oversizeBlockedCount(settings, { now, demand: picked.source === 'valkey' ? picked.heat : null });
        } catch (err) {
            console.warn(`[ObjectTiers] Oversize count failed: ${err.message}`);
            out.oversize_blocked = { count: null, bytes: null, max_bytes: Math.floor(settings.promoteMaxSizeMb * MB), demand_source: picked.source, capped: false, error: err.message };
        }

        // Demand (F2.4): stage media.object.hot for objects over the hourly read threshold.
        out.demand = await require('../placement/demand').rollup({ now });

        if (out.promoted || out.demoted || out.failed) {
            console.log(`[ObjectTiers] Sweep: ${out.promoted} promoted to R2, ${out.demoted} demoted, ${out.failed} failed, ${out.refused} refused`);
        }
        if (!out.errors.length) delete out.errors;
        out.timestamp = new Date(now).toISOString();
        sweepState.lastRunAt = Date.now();
        sweepState.lastResult = out;
        return out;
    } catch (err) {
        console.error('[ObjectTiers] Sweep error:', err.message);
        return { error: err.message };
    } finally {
        sweepState.running = false;
    }
}

// ── Operator views ───────────────────────────────────────────

function decisionPublic(r) {
    const parse = (v) => { try { return JSON.parse(v || '{}'); } catch { return {}; } };
    return {
        id: r.id, decided_at: r.decided_at, object_id: r.object_id, app_id: r.app_id || null, action: r.action,
        from_provider: r.from_provider, to_provider: r.to_provider, outcome: r.outcome, trigger: r.trigger, reason: r.reason,
        inputs: parse(r.inputs), thresholds: parse(r.thresholds), error: r.error || null,
        ...(r.receipt ? { receipt: r.receipt } : {}),
    };
}

/** Decisions of the last 24 hours by action and outcome (appId narrows them). */
async function counts24h(appId = null) {
    const empty = () => Object.fromEntries(OUTCOMES.map((o) => [o, 0]));
    const out = { promote: empty(), demote: empty() };
    for (const r of await db.all(`SELECT action, outcome, COUNT(*) AS n FROM media_object_tier_decisions
                            WHERE decided_at >= ov_now_iso('-1 day')${appId ? ' AND app_id = ?' : ''} GROUP BY action, outcome`, appId ? [appId] : [])) {
        if (out[r.action]) out[r.action][r.outcome] = r.n;
    }
    return out;
}

/**
 * The last day's decisions as receipts, by action (appId narrows them): { promote: { decided, applied, already, held,
 * refused, failed }, demote: {…}, backoff: { hours, promote, demote, objects: [{ object_id, app_id, action, failed_at,
 * retry_after, error }] } }. backoff is now, not 24 hours: the recent failures still within FAILED_BACKOFF_H hours
 * (as inBackoff reads it) whose move is still open (a ready object not yet in R2, an R2 copy still on record), newest
 * failure first, at most `limit` listed (none with list false: the counts alone, as /metrics reads them). It is not a
 * retry queue: retry_after is when the back-off ends, and the sweep checks the back-off only for the objects it
 * selects (demand first), so one whose demand has fallen is never tried again. What the sweep actually held back is
 * its result's skipped_backoff.
 */
async function receipts24h({ appId = null, limit = 20, list = true } = {}) {
    const empty = () => Object.fromEntries(RECEIPTS.map((k) => [k, 0]));
    const out = { promote: empty(), demote: empty(), backoff: { hours: FAILED_BACKOFF_H, promote: 0, demote: 0, objects: [] } };
    const scope = appId ? ' AND app_id = ?' : '';
    for (const r of await db.all(`SELECT action, ${RECEIPT_SQL} AS receipt, COUNT(*) AS n
                            FROM media_object_tier_decisions WHERE decided_at >= ov_now_iso('-1 day')${scope} GROUP BY 1, 2`, appId ? [appId] : [])) {
        if (out[r.action] && RECEIPTS.includes(r.receipt)) out[r.action][r.receipt] += Number(r.n) || 0;
    }
    // Only a move still open is listed: a promotion of a ready native object with no R2 copy yet, a demotion of an R2
    // copy still on record. A deleted object, or a move made since (manually or by the next try), retries nothing.
    const waiting = await db.all(`SELECT d.object_id, MAX(d.app_id) AS app_id, d.action, MAX(d.decided_at) AS failed_at, MAX(d.id) AS last_id
                            FROM media_object_tier_decisions d JOIN media_objects o ON o.id = d.object_id
                            WHERE d.outcome = 'failed' AND d.decided_at >= ov_now_iso(?)${appId ? ' AND d.app_id = ?' : ''}
                              AND ((d.action = 'promote' AND o.lifecycle_status = 'ready' AND o.legacy_ref IS NULL
                                    AND NOT EXISTS (SELECT 1 FROM media_locations l WHERE l.object_id = o.id AND l.provider = 'r2' AND l.state = 'present'))
                                OR (d.action = 'demote' AND EXISTS (SELECT 1 FROM media_locations l WHERE l.object_id = o.id AND l.provider = 'r2')))
                            GROUP BY d.object_id, d.action ORDER BY failed_at DESC, last_id DESC`, [`-${FAILED_BACKOFF_H} hours`, ...(appId ? [appId] : [])]);
    const n = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
    for (const w of waiting) {
        if (out.backoff[w.action] === undefined) continue;
        out.backoff[w.action]++;
        if (!list || out.backoff.objects.length >= n) continue;
        const e = await db.get('SELECT error FROM media_object_tier_decisions WHERE id = ?', [w.last_id]);
        const at = msOf(w.failed_at);
        out.backoff.objects.push({ object_id: w.object_id, app_id: w.app_id || null, action: w.action, failed_at: w.failed_at,
            retry_after: Number.isFinite(at) ? new Date(at + FAILED_BACKOFF_H * 36e5).toISOString() : null, error: e && e.error ? String(e.error).slice(0, 300) : null });
    }
    return out;
}

/**
 * A page of decisions, newest first, each with its receipt: { decisions, next_before_id }. `receipt` (one of RECEIPTS)
 * narrows them as receipts24h counts them, so receipt 'held' lists the refusals a hold made and not the others.
 */
async function listDecisions({ appId = null, objectId = null, action = null, outcome = null, receipt = null, beforeId = null, limit = 50 } = {}) {
    const conds = ['1 = 1'], params = [];
    if (appId) { conds.push('app_id = ?'); params.push(appId); }
    if (objectId) { conds.push('object_id = ?'); params.push(objectId); }
    if (action) { conds.push('action = ?'); params.push(action); }
    if (outcome) { conds.push('outcome = ?'); params.push(outcome); }
    if (receipt) {
        // An unknown receipt is an error, never "no filter": the caller would read every decision as held.
        if (!RECEIPTS.includes(receipt)) throw Object.assign(new Error(`receipt must be one of ${RECEIPTS.join(', ')}`), { status: 400 });
        conds.push(`${RECEIPT_SQL} = ?`); params.push(receipt);
    }
    if (beforeId != null) { conds.push('id < ?'); params.push(Number(beforeId) || 0); }
    const n = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
    const rows = await db.all(`SELECT *, ${RECEIPT_SQL} AS receipt FROM media_object_tier_decisions WHERE ${conds.join(' AND ')} ORDER BY id DESC LIMIT ?`, [...params, n + 1]);
    const page = rows.slice(0, n);
    return { decisions: page.map(decisionPublic), next_before_id: rows.length > n ? page[page.length - 1].id : null, limit: n };
}

/** The last completed sweep of this process: { at (ms), result }, or null before the first. */
function lastSweep() {
    return sweepState.lastResult ? { at: sweepState.lastRunAt, result: sweepState.lastResult } : null;
}

/**
 * Objects the size bound keeps out of R2 (plan new 118): the rows oversizeBlockedCount counts on the daily counts
 * (promotionCandidates just above promoteMaxSizeMb, so the demand rules are never written twice; sandbox tenants and
 * objects already in R2 left out; capped at OVERSIZE_COUNT_MAX), here per tenant when appId is given, so no sweep
 * ever ranks them and the eligible count never shows them. Counted on their own, each with the work that would bring
 * it under the bound: object.split into parts of at most promoteMaxSizeMb when its duration is known, object.remux
 * first when it is not (the plan of ../jobs/invariant-scan.js), none when it is not video or audio or is a sound's
 * render (which neither job takes: ../jobs/derive.js isSoundRender). With the latest
 * split or remux job already on record for the object. Database only: it proposes, queues and moves nothing.
 */
async function oversizeBlocked(settings, { now = Date.now(), appId = null, limit = 20 } = {}) {
    const { rows, maxBytes, capped } = await oversizeRows(settings, { now, appId });
    rows.sort((a, b) => Number(b.unique_viewers_7d) - Number(a.unique_viewers_7d) || Number(b.size_bytes) - Number(a.size_bytes) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const { planFor, MAX_DECLARED_SECONDS } = require('../jobs/invariant-scan');
    const { isMediaObject, isSoundRender, MAX_PARTS } = require('../jobs/derive');
    // Parts at the public target size, or smaller when the promotion bound is: each part then fits under the bound.
    const t = { maxBytes, targetBytes: Math.min(require('./invariant').thresholds().targetBytes, maxBytes) };
    const out = { count: rows.length, bytes: 0, max_bytes: maxBytes, capped, by_work: { 'object.split': 0, 'object.remux': 0, none: 0 }, objects: [] };
    for (const r of rows) {
        const size = Number(r.size_bytes) || 0;
        out.bytes += size;
        const work = oversizeWork(r, size, t, { planFor, isMediaObject, isSoundRender, maxParts: MAX_PARTS, maxSeconds: MAX_DECLARED_SECONDS });
        out.by_work[work.type || 'none']++;
        if (out.objects.length >= limit) continue;
        const job = await db.get(`SELECT id, job_type, status FROM media_jobs WHERE object_id = ? AND job_type IN ('object.split', 'object.remux')
                                  ORDER BY created_at DESC, id DESC LIMIT 1`, [r.id]);
        out.objects.push({
            object_id: r.id, app_id: r.app_id, kind: r.kind, size_bytes: Number(r.size_bytes) || 0,
            unique_viewers_7d: Number(r.unique_viewers_7d) || 0, days_viewed_7d: Number(r.days_viewed_7d) || 0, last_viewed_day: r.last_viewed_day,
            work,
            job: job ? { id: job.id, type: job.job_type, status: job.status } : null,
        });
    }
    return out;
}

const SEGMENT_TRIES = 3;
/**
 * The work that brings one oversize object under the bound. object.split cuts whole segments of segment_seconds from
 * the start, ceil(duration / segment_seconds) of them, at most 1000 (../jobs/derive.js), and only the last one is
 * shorter: so a part is estimated at the source's average rate over the longest segment, never over the part count
 * (10 s of 3 MB in 4-second segments is 1.2/1.2/0.6 MB, not three of 1 MB). When the invariant plan's segment leaves
 * that part over maxBytes, the longest shorter whole-second segment that fits is taken (4 s of 3 MB under 1 MB:
 * four 1-second parts of 0.75 MB), as long as the job writes all of its parts. Only when no whole-second segment fits
 * in 1000 parts is the object one that cannot be split under the bound, with the plan's parts and the size they get.
 * Bounded work per row whatever the metadata says: a length over maxSeconds is unknown (remux first), so every product
 * stays finite and every segment a safe integer, and at most SEGMENT_TRIES shorter segments are checked.
 */
function oversizeWork(r, size, t, { planFor, isMediaObject, isSoundRender = () => false, maxParts, maxSeconds }) {
    // A sound's render is audio but no media object for object.split or object.remux (../jobs/derive.js isSoundRender):
    // its formats come from the sounds API, so it is counted as work that cannot be done, and named for what it is.
    if (isSoundRender(r)) return { type: null, reason: 'sound_render', note: "a sound's render: object.split and object.remux never take it (its formats come from the sounds API)" };
    if (!isMediaObject(r)) return { type: null, reason: 'not_media', note: 'not video or audio: it cannot be split or remuxed' };
    const plan = planFor(r, t);
    const duration = plan.type === 'object.split' ? Number(plan.params.source_duration_seconds) : 0;
    if (!(duration > 0 && duration <= maxSeconds && Number.isSafeInteger(plan.params.segment_seconds))) {
        return { type: 'object.remux', parts: null, segment_seconds: null, target_bytes: t.targetBytes };
    }
    const cut = (seg) => ({ segment_seconds: seg, parts: Math.ceil(duration / seg), part_bytes: Math.ceil(size * Math.min(seg, duration) / duration) });
    const fits = (c) => c.part_bytes <= t.maxBytes && c.parts <= maxParts;
    const planned = cut(plan.params.segment_seconds);
    let chosen = fits(planned) ? planned : null;
    if (!chosen) {
        // The longest whole second that fits, from the rate (within one of the answer either way, so the answer is among
        // the first SEGMENT_TRIES checked), checked on the cut.
        const start = Math.min(planned.segment_seconds - 1, Math.floor(t.maxBytes * duration / size) + 1);
        for (let seg = start; seg >= 1 && seg > start - SEGMENT_TRIES; seg--) {
            const c = cut(seg);
            if (c.part_bytes > t.maxBytes) continue;
            if (fits(c)) chosen = c;
            break;              // a shorter segment only adds parts
        }
    }
    if (!chosen) {
        return { type: null, reason: 'parts_over_bound', parts: Math.min(maxParts, planned.parts), segment_seconds: planned.segment_seconds, part_bytes: planned.part_bytes,
            note: 'a split cannot bring it under promoteMaxSizeMb: its parts would still be over the bound' };
    }
    return { type: 'object.split', parts: chosen.parts, segment_seconds: chosen.segment_seconds, target_bytes: t.targetBytes, part_bytes: chosen.part_bytes };
}

/** The operator views' part (server/me/ops.js): database only, no provider or file. */
async function report({ appId = null, limit = 20 } = {}) {
    const settings = policy.settings();
    const s = appId ? { sql: ' AND o.app_id = ?', params: [appId] } : { sql: '', params: [] };
    const r2 = await db.get(`SELECT COUNT(*) AS n, COALESCE(SUM(o.size_bytes), 0)::bigint AS b FROM media_locations l JOIN media_objects o ON o.id = l.object_id
                       WHERE l.provider = 'r2' AND o.legacy_ref IS NULL AND l.state = 'present'${s.sql}`, s.params);
    let eligible = 0;
    for (const c of await promotionCandidates(settings, { appId, limit: 100000 })) if (!await db.isSandboxTenant(c.app_id)) eligible++;
    const n = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
    const last = sweepState.lastResult;
    // Every object's measured 7-day origin reads and cost (./origin-reads.js), the most misses first. Unreadable is
    // said as such: an empty list would read as "no object missed the hot copy".
    let origin;
    try { origin = await originReads.summary({ appId, limit: n }); } catch (err) {
        console.warn('[ObjectTiers] origin reads not readable:', err.message);
        origin = { days: popularity.WINDOW_DAYS, error: 'unreadable', totals: null, objects: [] };
    }
    return {
        gate: { active: !!settings.active, source: policy.thresholds(settings).active.source },
        policy: Object.fromEntries(Object.keys(policy.DEFAULTS).filter((k) => k !== 'active').map((k) => [k, settings[k]])),
        r2_copies: { count: r2.n, bytes: r2.b },
        eligible_to_promote: eligible,
        // Kept apart from the eligible count: demand enough to promote, but over promoteMaxSizeMb (see oversizeBlocked).
        oversize_blocked: await oversizeBlocked(settings, { appId, limit: n }),
        origin_7d: origin,
        decisions_24h: await counts24h(appId),
        receipts_24h: await receipts24h({ appId, limit: n }),
        recent: (await listDecisions({ appId, limit: n })).decisions.map((d) => ({ id: d.id, decided_at: d.decided_at, app_id: d.app_id, object_id: d.object_id,
            action: d.action, outcome: d.outcome, trigger: d.trigger, reason: String(d.reason || '').slice(0, 300), error: d.error ? String(d.error).slice(0, 300) : null })),
        sweep: {
            last_run_at: sweepState.lastRunAt ? new Date(sweepState.lastRunAt).toISOString() : null,
            last_result: last ? { gate: last.gate, promoted: last.promoted, demoted: last.demoted, would_promote: last.would_promote, would_demote: last.would_demote,
                refused: last.refused, held: last.held || 0, skipped_backoff: last.skipped_backoff || 0, failed: last.failed, deferred_promotions: last.deferred_promotions || 0, headroom: last.headroom || null,
                // A sweep of an earlier release has none: unknown (null), not 0.
                oversize_blocked: last.oversize_blocked ? last.oversize_blocked.count : null,
                error: last.error || null } : null,
        },
    };
}

module.exports = {
    FAILED_BACKOFF_H, OUTCOMES, RECEIPTS, hotSpend, hotUsdPerMonth,
    runSweep, promote, demote, candidates, promotionCandidates, demotionCandidates, savingsRefusal,
    canonicalUnverified, confirmCanonical, r2KeyFor,
    counts24h, receipts24h, listDecisions, decisionPublic, report, oversizeBlockedCount, lastSweep, oversizeBlocked, oversizeWork,
};
