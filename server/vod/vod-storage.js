/**
 * OpenVibe.Media — VOD Storage Engine (local / Backblaze B2 / Cloudflare R2)
 *
 * Ported from the predecessor's object-storage tier manager:
 *
 *   local — ./data/vods            recordings + recent VODs (fast, limited)
 *   b2    — Backblaze B2 bucket    canonical cold tier: unpopular VODs are
 *                                  uploaded here and deleted locally
 *   r2    — Cloudflare R2 bucket   popularity cache: high-traffic VODs get a
 *                                  copy here (free egress) and play from R2
 *
 * Invariants:
 *   - vods.storage_provider ∈ ('local','b2','r2') = where playback comes from
 *   - every offloaded VOD has a canonical B2 object at vods/<basename>
 *   - provider 'r2' implies the B2 canonical object also exists; demoting
 *     from R2 just deletes the R2 copy and flips back to 'b2'
 *
 * Playback for b2/r2 is a 302 redirect to a presigned GET URL (range
 * requests are handled by the object store; R2 egress is free, B2 gives
 * 3x stored volume per day free).
 *
 * The periodic sweep:
 *   1. offloads unpopular local VODs to B2 (age + views + last access);
 *      under disk pressure it drains oldest/least-watched VODs down to a
 *      low-water mark regardless of the popularity thresholds
 *      (the host's headroom answer moves them sooner on 'offload' and holds routine ones on 'defer')
 *   2. promotes popular VODs to R2 (not while the host's headroom says defer)
 *   3. demotes stale R2 VODs back to B2-only
 *   4. tiers native v2 objects (server/objects/tiering.js: its own policy and activation gate)
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { Readable, Transform, pipeline } = require('stream');
const config = require('../config');
const db = require('../db/database');

let S3;         // @aws-sdk/client-s3 (lazy)
let LibStorage; // @aws-sdk/lib-storage (lazy)
let Presigner;  // @aws-sdk/s3-request-presigner (lazy)
function loadSdk() {
    if (!S3) {
        S3 = require('@aws-sdk/client-s3');
        LibStorage = require('@aws-sdk/lib-storage');
        Presigner = require('@aws-sdk/s3-request-presigner');
    }
}

// ── Provider configuration (env) ─────────────────────────────
const PROVIDER_ENV = {
    b2: {
        endpoint: process.env.MEDIA_B2_ENDPOINT || '',
        region: process.env.MEDIA_B2_REGION || 'us-west-004',
        bucket: process.env.MEDIA_B2_BUCKET || '',
        accessKeyId: process.env.MEDIA_B2_KEY_ID || '',
        secretAccessKey: process.env.MEDIA_B2_APP_KEY || '',
        forcePathStyle: true,
    },
    r2: {
        endpoint: process.env.MEDIA_R2_ENDPOINT || '',
        region: process.env.MEDIA_R2_REGION || 'auto',
        bucket: process.env.MEDIA_R2_BUCKET || '',
        accessKeyId: process.env.MEDIA_R2_ACCESS_KEY_ID || '',
        secretAccessKey: process.env.MEDIA_R2_SECRET_ACCESS_KEY || '',
        forcePathStyle: false,
    },
};

// Every remote the S3 engine knows: a membership set, never a read order (reads rank through the placement router).
const REMOTE_PROVIDERS = Object.freeze(Object.keys(PROVIDER_ENV));
const KEY_PREFIX = 'vods/';
const r2Proof = require('./r2-proof');
const PART_SIZE = 64 * 1024 * 1024;
// R2 refusing the upload itself (r2-proof.storeRefusal): each refused recording waits hours, the same refusal three
// times in a row stops the promotion round, and /api/ready says so (fast_copies) until a copy or a probe passes.
const R2_REFUSAL_BACKOFF_MS = 6 * 3600e3;
const R2_REFUSALS_TO_STOP = 3;
const promotionRefusedAt = new Map();     // vodId → epoch ms of its last refused promotion
const fastCopies = { refused: null };     // { since, refusal } once a round stopped on refusals

// ── Settings (media_settings, JSON values under storage_tier.*) ──
const DEFAULTS = {
    enabled: true,
    // B2 cold-offload eligibility (a VOD must meet ALL of these). The local disk is a write buffer, not a tier: it is
    // the host's 96 GB SSD, shared with PostgreSQL and ~50 services, and a full one stops them all (2026-10-24 03:39,
    // 0 GB free). B2 is the cheapest place to keep a recording (~$6/TB-month, its egress free up to 3x what is stored
    // and to Cloudflare), and the R2 popularity tier below copies what people actually watch to R2 (no egress at
    // all). So a finished recording leaves the disk after a day whatever its views; it was 7 days and at most 5 views,
    // which kept every busy stream of the week on the disk.
    minAgeDays: 1,
    maxViewsForCold: 1000000,
    minLastAccessDays: 1,
    sweepIntervalMs: 15 * 60 * 1000,
    // Disk pressure: above this % the sweep drains aggressively…
    hotDiskPressurePct: 70,
    // …until local disk is back under this %
    localLowWaterPct: 60,
    // At/above this % even recordings finished a couple of hours ago are fair game —
    // the recorder refuses new recordings when free space runs out, so draining
    // beats keeping yesterday's VOD hot.
    criticalDiskPct: 90,
    criticalMinAgeHours: 2,
    // Free-space budget, in GB, evaluated alongside the percentages. Percentages
    // alone scale badly: 30% of a 96 GB disk is one long stream, and the recorder's
    // own guard rails are in GB (VOD_DISK_WARN_GB / VOD_DISK_CRIT_GB). Drain whenever
    // free space is below minFreeGb and keep going until targetFreeGb is free again.
    minFreeGb: 25,
    targetFreeGb: 40,
    // The recorder's real guard rails (server/vod/recorder.js): it warns below VOD_DISK_WARN_GB free and
    // refuses new recordings below VOD_DISK_CRIT_GB. The disk is shared with ~50 services, so the
    // percentage/GB targets above can stay unmet for days with nothing Media could move; a drain that
    // freed nothing is alert-worthy only when there was something eligible to move, or when free space
    // is under these.
    recorderWarnGb: parseFloat(process.env.VOD_DISK_WARN_GB) || 15,
    recorderCritGb: parseFloat(process.env.VOD_DISK_CRIT_GB) || 5,
    // While a drain is still needed after a pass, re-run this soon instead of waiting
    // for the regular interval — recovery from a full disk should take minutes.
    pressureRetryMs: 2 * 60 * 1000,
    // Upload deadline = floor + size / minimum acceptable throughput; a stalled
    // multipart upload is aborted instead of holding the sweep lock forever.
    uploadTimeoutFloorMs: 20 * 60 * 1000,
    uploadMinThroughputMBps: 2,
    // Raise storage.alert after this many consecutive pressure passes that freed
    // nothing (per-kind cooldown so a stuck night doesn't page every 2 minutes).
    alertAfterStalledPasses: 2,
    alertCooldownMs: 6 * 60 * 60 * 1000,
    maxPerSweep: 40,
    // R2 popularity tier
    r2Enabled: true,
    r2MinViews: 20,
    r2RecentAccessDays: 3,
    r2MaxIdleDays: 14,
    r2MaxPerSweep: 5,
    // B2's daily download cap, in GB (decimal, as B2 counts): what the admin storage page holds the day's reads
    // against (server/placement/b2-reads.js). 0 = no cap known.
    b2DailyReadCapGb: 200,
    b2BackgroundShare: 0.4, // of total counted reads, not just background reads
    b2CrawlerDailyGb: 3,
    b2CrawlersDailyGb: 10,
    b2CrawlerStopFraction: 0.6,
};

let sweepTimer = null;
let sweepRunning = false;
const clients = {};          // `${provider}:${pool}` → S3Client
const agentsOf = {};         // `${provider}:${pool}` → { httpAgent, httpsAgent }
// 2026-12-29 04:25: a body read from B2 stopped being read with 21 MB on its socket, and every request to B2 queued in the
// one SDK pool its client had; the readiness HeadBucket waited there for a free socket ("timeout" every minute), so B2 read
// as down and no recording left the disk. Each provider now has three pools: `background` for the GETs of background work
// (moves, copy checks, packing, previews, rebuilds, drills; small, so they never take what the rest needs), `probe` for
// HeadBucket alone, `main` for uploads, HEADs, deletes, lists and foreground GETs. Every body is read to its end or
// destroyed once its reader has taken no byte for BODY_IDLE_MS (guardBody).
const POOL_SOCKETS = { main: 50, background: 16, probe: 2 };
const BODY_IDLE_MS = Math.max(500, Number(process.env.MEDIA_STORAGE_BODY_IDLE_MS) || 5 * 60 * 1000);
const BODY_HEADERS_MS = 60 * 1000;   // a GET whose answer has not started in a minute gives its socket back
const PROBE_MS = 4000;               // under the readiness check's own 5 s, so the answer names why
const providerHealthy = {};  // providerName → bool (kept for legacy readers; placement/signals is the source of truth for routing)

// The policy is revisioned configuration (server/vod/tier-config.js, openvibe-shared/config): read from
// memory, changed only through a validated revision (setSettings, the admin config routes).
const tierConfig = require('./tier-config');
function getSetting(key) {
    try { const v = tierConfig.get(DEFAULTS).get(key); if (v !== undefined) return v; } catch (err) { console.warn('[Tiers] config unavailable:', err.message); }
    return DEFAULTS[key];
}

function getSettings() {
    const s = {};
    for (const key of Object.keys(DEFAULTS)) s[key] = getSetting(key);
    return s;
}

/** Change some settings: one validated revision merged over the active one. → the new snapshot (throws ConfigError 422/409) */
function setSettings(updates, { actor = null, reason = null } = {}) {
    return tierConfig.get(DEFAULTS).apply(updates, { merge: true, actor, reason });
}

/** Does the active revision set this key explicitly ('setting'), or is it the built-in default ('default')? */
function settingSource(key) {
    try { tierConfig.get(DEFAULTS); return tierConfig.explicitKeys().has(key) ? 'setting' : 'default'; } catch { return 'default'; }
}

// r2Enabled, r2MinViews, r2RecentAccessDays, r2MaxIdleDays, r2MaxPerSweep
const R2_THRESHOLDS = Object.keys(DEFAULTS).filter(k => /^r2[A-Z]/.test(k));
const R2_DEMOTE_PER_SWEEP = 10;

/**
 * The R2 popularity policy in force (read-only; PUT /admin/storage/tiers/settings changes it):
 * each threshold as { value, default, source }, plus the rules the sweep applies.
 */
function r2Policy(settings = getSettings()) {
    const t = {};
    for (const k of R2_THRESHOLDS) t[k] = { value: settings[k], default: DEFAULTS[k], source: settingSource(k) };
    return {
        thresholds: t,
        promote: `a local or B2 VOD that is not recording and not private, with view_count >= r2MinViews (${settings.r2MinViews}) or public and read from B2, and last accessed within r2RecentAccessDays (${settings.r2RecentAccessDays} days); at most r2MaxPerSweep (${settings.r2MaxPerSweep}) per sweep`,
        demote: `an R2 VOD not accessed for r2MaxIdleDays (${settings.r2MaxIdleDays} days), or never, or private; at most ${R2_DEMOTE_PER_SWEEP} per sweep, least recently tried first; the B2 canonical copy is checked (or copied back) first, and a held VOD is never moved`,
        demote_per_sweep: R2_DEMOTE_PER_SWEEP,
    };
}

function _thresholdSnapshot(settings = getSettings()) {
    const out = {};
    for (const k of R2_THRESHOLDS) out[k] = { value: settings[k], source: settingSource(k) };
    return out;
}

async function _tierInputs(vod) {
    if (!vod) return {};
    return {
        view_count: Number(vod.view_count) || 0, last_accessed_at: vod.last_accessed_at || null, storage_provider: providerOf(vod),
        is_recording: !!vod.is_recording, held: await _held(vod).catch(() => null), file_size: Number(vod.file_size) || 0, created_at: vod.created_at || null,
    };
}

function _outcomeOf(result, action, from) {
    if (result?.deferred) return 'refused';
    if (!result) return 'failed';
    // Promoting a VOD R2 already serves (the copy is re-checked) changes nothing: 'already'.
    if (result.ok) return result.already || (action === 'promote' && from === 'r2') ? 'already' : 'done';
    if (result.held || /recording|not configured|not available|not found|No source/i.test(String(result.error || ''))) return 'refused';
    return 'failed';
}

/**
 * Log one R2 promotion or demotion (media_tier_decisions): what the VOD looked like, the thresholds
 * in force, why, and how it ended. Never throws: the move already happened (or did not).
 */
async function recordTierDecision({ vod, vodId, action, from, to, result, trigger = 'manual', reason = 'requested' }) {
    try {
        await db.run(`INSERT INTO media_tier_decisions (vod_id, app_id, object_id, action, from_provider, to_provider, outcome, trigger, reason, inputs, thresholds, error)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [Number(vodId), vod ? vod.app_id : null, vod ? vod.object_id || null : null, action, from || null, to || null, _outcomeOf(result, action, from),
            String(trigger).slice(0, 40), String(reason).slice(0, 500), JSON.stringify(await _tierInputs(vod)), JSON.stringify(_thresholdSnapshot()),
            result && !result.ok && !result.deferred ? String(result.error || 'failed').slice(0, 500) : null]);
    } catch (err) {
        console.warn(`[VodStorage] tier decision for VOD ${vodId} not logged: ${err.message}`);
    }
}

// ── Provider clients ─────────────────────────────────────────

function providerConfigured(name) {
    const p = PROVIDER_ENV[name];
    return !!(p && p.endpoint && p.bucket && p.accessKeyId && p.secretAccessKey);
}

/** The provider's client for one pool ('main' by default, 'background', 'probe'): each its own sockets. */
function clientFor(name, pool = 'main') {
    if (!providerConfigured(name)) return null;
    const id = `${name}:${POOL_SOCKETS[pool] ? pool : 'main'}`;
    if (!clients[id]) {
        loadSdk();
        const p = PROVIDER_ENV[name];
        const opts = { keepAlive: true, maxSockets: POOL_SOCKETS[id.split(':')[1]] };
        agentsOf[id] = { httpAgent: new http.Agent(opts), httpsAgent: new https.Agent(opts) };
        clients[id] = new S3.S3Client({
            region: p.region,
            endpoint: p.endpoint,
            forcePathStyle: p.forcePathStyle,
            credentials: { accessKeyId: p.accessKeyId, secretAccessKey: p.secretAccessKey },
            requestHandler: { ...agentsOf[id] },
        });
    }
    return clients[id];
}

/** Sockets of one pool: in use (a request or a body not read to its end), idle, and requests waiting for one. */
function poolState(name, pool) {
    const out = { in_use: 0, idle: 0, waiting: 0, max: POOL_SOCKETS[pool] };
    const a = agentsOf[`${name}:${pool}`];
    if (!a) return out;
    const count = (m) => Object.values(m || {}).reduce((n, l) => n + (l ? l.length : 0), 0);
    for (const agent of [a.httpAgent, a.httpsAgent]) {
        out.in_use += count(agent.sockets); out.idle += count(agent.freeSockets); out.waiting += count(agent.requests);
    }
    return out;
}

/** Every pool of a provider (the readiness detail). */
function connections(name) {
    return Object.fromEntries(Object.keys(POOL_SOCKETS).map((pool) => [pool, poolState(name, pool)]));
}

/**
 * A GET body that is read to its end or destroyed: once its reader has taken no byte for `idleMs` (a consumer that
 * stopped, a transform that waits, a provider that stopped sending) it is destroyed with an error its reader sees,
 * and its socket is closed instead of held.
 */
function guardBody(body, idleMs = BODY_IDLE_MS) {
    if (!body || typeof body.pipe !== 'function') return body;
    let last = Date.now();
    const out = new Transform({ transform(chunk, _enc, cb) { last = Date.now(); cb(null, chunk); } });
    const watch = setInterval(() => {
        if (Date.now() - last < idleMs) return;
        out.destroy(Object.assign(new Error(`storage read stopped: no byte taken in ${Math.round(idleMs / 1000)} s`), { code: 'media.storage_body_idle' }));
    }, Math.max(100, Math.min(30000, Math.round(idleMs / 4))));
    if (watch.unref) watch.unref();
    pipeline(body, out, () => clearInterval(watch));
    return out;
}

/** Configured, and not known to be down. The placement/signals circuit breaker is the source of truth now:
 *  if it has opened for this provider, we skip the provider. The boot-time `providerHealthy` map is kept
 *  for legacy readers and as the initial state until the first probe runs. */
function providerAvailable(name) {
    if (!providerConfigured(name)) return false;
    if (providerHealthy[name] === false) return false;
    // Continuous health, not boot-only: the placement circuit breaker (fed by every presign, HEAD
    // and the per-minute probe) decides whether a provider is served from right now.
    try { if (!require('../placement/signals').providerHealthy(name)) return false; } catch { /* signals not booted yet */ }
    return true;
}

function bucketFor(name) {
    return (PROVIDER_ENV[name] && PROVIDER_ENV[name].bucket) || null;
}

function endpointFor(name) {
    return (PROVIDER_ENV[name] && PROVIDER_ENV[name].endpoint) || null;
}

// Object model (Wave 4): holds freeze an object's placement (moveToCold, moveToHot, promoteToR2 and
// demoteFromR2 refuse a held VOD with { ok: false, held: true }; deleteVodObjects keeps a held object's
// bytes, a clip's too while its source VOD is held), and every tier move writes the row's new
// placement (`write`) and re-projects the VOD's media_locations in one transaction (WS-G task 1;
// afterTierMove). Lazy — the model requires this module.
const objects = () => require('../objects/model');
const tools = () => require('./media-tools');
async function _held(vod) { return await objects().isHeldRow(vod); }
async function _moved(vodId, verified, write = null) { return await objects().afterTierMove(vodId, verified, write); }
/** Record a validated upload's receipt on the VOD's copy at `key`. An R2 receipt is written together with the
 *  whole-file SHA-256 (`sha256`, the row's checksum) of the bytes it was checked against, so a multipart composite
 *  stays bound to the B2 bytes it was matched with (r2HoldsB2Bytes) and never pairs with a B2 receipt recorded
 *  by another move or repair. No checksum (a store that confirmed none, checked by size as before receipts): the
 *  copy's earlier receipt, which named other bytes, is cleared, so no later check holds the new bytes to it. */
async function recordTierChecksum(vodId, provider, key, checksum, sha256 = null) {
    if (!checksum) {
        await db.run(`UPDATE media_locations SET provider_checksum = NULL WHERE object_id =
            (SELECT object_id FROM vods WHERE id = ?) AND provider = ? AND key = ?`, [vodId, provider, key]);
        return;
    }
    if (provider === 'r2' && !sha256) throw new Error('r2 checksum has no whole-file SHA-256 to bind it to');
    const saved = await db.run(`UPDATE media_locations SET provider_checksum = ?${provider === 'r2' ? ', checksum = ?' : ''} WHERE object_id =
        (SELECT object_id FROM vods WHERE id = ?) AND provider = ? AND key = ?`,
    [checksum, ...(provider === 'r2' ? [sha256] : []), vodId, provider, key]);
    if (saved.changes !== 1) throw new Error(`${provider} checksum could not be recorded`);
}
// After a move removed the local copy (the row already names the remote one): the object's locations
// follow the disk. File I/O after the commit, so a follow-up rather than part of the write.
async function _localRemoved(vodId) { await objects().safeSync('vod', vodId); }

function keyForVod(vod) {
    if (vod.storage_key) return vod.storage_key;
    return KEY_PREFIX + path.basename(vod.file_path || '');
}

function localPathForVod(vod) {
    return path.join(path.resolve(config.vod.path), path.basename(vod.file_path || ''));
}

function providerOf(vod) {
    const p = String(vod?.storage_provider || 'local').toLowerCase();
    return REMOTE_PROVIDERS.includes(p) ? p : 'local';
}

function isRemote(vod) {
    return providerOf(vod) !== 'local';
}

// ── S3 primitives ────────────────────────────────────────────

async function headObject(provider, key) {
    const client = clientFor(provider);
    if (!client) return null;
    const started = Date.now();
    try {
        const args = { Bucket: PROVIDER_ENV[provider].bucket, Key: key };
        let res;
        try {
            res = await client.send(new S3.HeadObjectCommand({ ...args,
                ...(provider === 'r2' ? { ChecksumMode: 'ENABLED' } : {}) }));
        } catch (err) {
            // Keep ordinary R2 HEADs usable if this account does not accept checksum-mode.
            // The upload verifier still fails closed when the fallback has no checksum.
            if (provider !== 'r2' || ![400, 501].includes(err?.$metadata?.httpStatusCode)) throw err;
            res = await client.send(new S3.HeadObjectCommand(args));
        }
        observeProvider(provider, 'head', true, Date.now() - started);
        return { size: Number(res.ContentLength || 0), etag: res.ETag || null,
            checksumSha256: res.ChecksumSHA256 || null, checksumType: res.ChecksumType || null,
            metadataSha256: res.Metadata?.sha256 || null };
    } catch (err) {
        if (await require('../placement/b2-reads').noteRefusal(provider, err)) throw require('../placement/b2-reads').waitError();
        if (err?.$metadata?.httpStatusCode === 404 || err?.name === 'NotFound' || err?.name === 'NoSuchKey') return null;
        observeProvider(provider, 'head', false, Date.now() - started);
        throw err;
    }
}

/** Hash exactly the bytes sent to R2, including a stream copied from B2: their whole-file SHA-256 (bound to B2's copy)
 *  and the MD5 of every partSize window, the parts lib-storage cuts (its chunker slices at exactly partSize). */
function hashingBody(source, partSize = PART_SIZE) {
    const hash = crypto.createHash('sha256');
    const partMd5s = [];
    let size = 0, inPart = 0, md5 = crypto.createHash('md5');
    const body = new Transform({ transform(chunk, _encoding, done) {
        hash.update(chunk);
        size += chunk.length;
        for (let at = 0; at < chunk.length;) {
            const take = Math.min(partSize - inPart, chunk.length - at);
            md5.update(chunk.subarray(at, at + take));
            at += take; inPart += take;
            if (inPart === partSize) { partMd5s.push(md5.digest('hex')); md5 = crypto.createHash('md5'); inPart = 0; }
        }
        done(null, chunk);
    } });
    source.on('error', (err) => body.destroy(err));
    source.pipe(body);
    return { body, finish: () => {
        if (inPart || !partMd5s.length) partMd5s.push(md5.digest('hex'));
        return { sha256: hash.digest('hex'), size, partMd5s };
    } };
}

/** Multipart SHA-256 is a composite of the validated part hashes, not the whole-file hash. */
function expectedR2Checksum(upload, sha256) {
    const parts = upload.uploadedParts || [];
    if (!parts.length) return Buffer.from(sha256, 'hex').toString('base64');
    if (parts.some((part) => !part.ChecksumSHA256)) throw new Error('R2 did not return every part SHA-256');
    const digest = crypto.createHash('sha256');
    for (const part of parts) digest.update(Buffer.from(part.ChecksumSHA256, 'base64'));
    return `${digest.digest('base64')}-${parts.length}`;
}

/**
 * The R2 copy's proof (r2-proof.js): its size, and its ETag against our MD5s of the bytes sent, every part's too.
 * A store whose HEAD names no ETag confirms only the size, as before receipts: no receipt is recorded for it (the
 * callers then check the bytes as they did then). An ETag it does name must be the bytes sent.
 */
function checkedR2Upload(upload, head, sent) {
    if (!head || head.size !== sent.size) throw new Error('R2 copy size did not match the uploaded bytes');
    if (!head.etag) return { size: sent.size, sha256: sent.sha256, providerChecksum: null, proof: 'size' };
    const expected = r2Proof.expectedMd5Receipt(sent.partMd5s, upload?.uploadedParts || []);
    if (!expected || r2Proof.seenReceipt(head, expected) !== expected) {
        throw r2Proof.proofError('R2 ETag did not match the MD5 of the uploaded bytes');
    }
    return { size: sent.size, sha256: sent.sha256, providerChecksum: expected, proof: r2Proof.proofKind(expected) };
}

/**
 * Before a copy reads a byte from B2 (each read counts against its daily allowance): does R2 take an upload of the
 * shape the copy will send, and does its proof hold? A two-part upload of 5 MiB + 1 byte from memory through the
 * same Upload, checked and removed. A pass holds an hour; a refusal throws before the B2 read and the next copy
 * asks again. The probe's bytes come from memory, so any proof of them that fails (the size, the parts, the ETag,
 * no object at all after a completed upload) is R2 refusing it: a proof error (r2-proof.storeRefusal), which backs
 * the recording off and counts toward stopping the round. Only the upload's own transport errors stay ordinary.
 * R2 refusing any copy to it (voidProbePass) voids the pass, so the next copy asks again before it reads B2.
 */
const PROBE_KEY = '_ov-probe/r2-upload-shape';
const PROBE_PART = 5 * 1024 * 1024;
let probeOkAt = 0;
let probeInFlight = null;
// Copies at once (an admin's move beside a sweep, the VOD sweep beside the objects' one) wait on one probe: each
// sending its own to the same key let one remove it before the other's HEAD, and that copy failed though R2 took it.
async function probeR2Upload() {
    if (Date.now() - probeOkAt < 60 * 60e3) return;
    if (!probeInFlight) probeInFlight = sendR2Probe().finally(() => { probeInFlight = null; });
    return await probeInFlight;
}
async function sendR2Probe() {
    const client = clientFor('r2');
    const hashed = hashingBody(Readable.from([Buffer.alloc(PROBE_PART + 1, 0x6f)]), PROBE_PART);
    const upload = s3Upload(client, 'r2', PROBE_KEY, hashed.body, 'application/octet-stream', { partSize: PROBE_PART });
    try {
        await upload.done();
        const head = await headObject('r2', PROBE_KEY);
        try { checkedR2Upload(upload, head, hashed.finish()); } catch (err) { throw Object.assign(err, { code: 'media.r2_proof' }); }
    } catch (err) { probeOkAt = 0; err.r2Probe = true; throw err; }
    try { await client.send(new S3.DeleteObjectCommand({ Bucket: PROVIDER_ENV.r2.bucket, Key: PROBE_KEY })); } catch { /* the next probe overwrites it */ }
    probeOkAt = Date.now();
    fastCopies.refused = null;
}

/** R2 refused a copy (its 501, or the copy's proof did not hold): the probe's pass is void. Returns err to rethrow. */
function voidProbePass(provider, err) {
    if (provider === 'r2' && r2Proof.storeRefusal(err)) probeOkAt = 0;
    return err;
}

function s3Upload(client, provider, key, body, contentType, { partSize = PART_SIZE, abortController } = {}) {
    // No ChecksumAlgorithm: R2 refuses x-amz-checksum-sha256 on UploadPart (r2-proof.js). The SDK's default part
    // checksum is what every copy sent before #935, and the MD5 proof is ours.
    return new LibStorage.Upload({ client, params: { Bucket: PROVIDER_ENV[provider].bucket, Key: key, Body: body, ContentType: contentType },
        partSize, queueSize: 3, leavePartsOnError: false, ...(abortController ? { abortController } : {}) });
}

/** The receipts recorded for a VOD's B2 and R2 copies at `key`, or nulls: b2 (B2's SHA-256), r2 (R2's store
 *  checksum) and r2Sha (the whole-file SHA-256 recorded with the R2 receipt: the bytes that receipt covers). */
async function tierReceipts(vodId, key) {
    const rows = await db.all(`SELECT provider, provider_checksum, checksum FROM media_locations WHERE object_id =
        (SELECT object_id FROM vods WHERE id = ?) AND provider IN ('b2', 'r2') AND key = ?`, [vodId, key]);
    const row = (p) => rows.find((r) => r.provider === p) || {};
    return { b2: row('b2').provider_checksum || null, r2: row('r2').provider_checksum || null, r2Sha: row('r2').checksum || null };
}

/**
 * May the R2 copy stand for the B2 copy (a promotion keeps it, a demotion removes it)? With a SHA-256 on both sides,
 * only when R2 holds B2's bytes (r2HoldsB2Bytes). A copy stored before upload receipts has nothing to compare: no
 * receipt recorded for it and none on its HEAD (a B2 copy without SHA-256 metadata, an R2 copy whose HEAD names no
 * SHA-256). Then the size check from before receipts, so the VODs stored until now keep moving between the tiers.
 * A copy with a receipt on record whose HEAD now names no SHA-256 is not such a copy: its current bytes are unknown
 * (replaced, or a HEAD that lost the header), so nothing is proven and the answer is no.
 */
function r2MatchesB2(r2Head, b2Head, recorded = {}) {
    if (!r2Head || !b2Head) return false;
    const seen = r2Proof.seenReceipt(r2Head, recorded.r2);
    if ((recorded.b2 && !b2Head.metadataSha256) || (recorded.r2 && !seen)) return false;
    // An R2 receipt recorded since (a promotion from a B2 copy stored before receipts) must still be what R2 shows:
    // other bytes of the same size there are newer than B2's, and the size check alone would let a demotion drop them.
    if (!b2Head.metadataSha256 && recorded.r2 && seen !== recorded.r2) return false;
    if (!b2Head.metadataSha256 || !seen) return Number(r2Head.size) === Number(b2Head.size);
    return r2HoldsB2Bytes(r2Head, b2Head, recorded);
}

/**
 * Does this R2 HEAD show the bytes the B2 HEAD names (its whole-file SHA-256 metadata)? A single-part R2
 * SHA-256 is the whole-file hash and compares directly. A multipart one is a composite of the part hashes
 * ("…-N", expectedR2Checksum) that no whole-file hash can be compared with: it proves the bytes only as the
 * receipt recorded by the validated upload that checked them against B2, while B2 still holds the bytes
 * recorded beside it. The two receipts are recorded independently (a move, a promotion, a repair), so each
 * matching its own HEAD proves nothing about the pair: the R2 receipt must also have been recorded for the
 * very bytes the B2 receipt names (recorded.r2Sha, the whole-file SHA-256 written with it). Otherwise R2 may
 * hold newer bytes than B2 and removing it would lose them. Pure: decides on HEADs and recorded receipts only.
 */
function r2HoldsB2Bytes(r2Head, b2Head, recorded = {}) {
    const seen = r2Proof.seenReceipt(r2Head, recorded.r2);
    if (!r2Head || !b2Head?.metadataSha256 || !seen || Number(r2Head.size) !== Number(b2Head.size)) return false;
    // An MD5 ETag receipt, like a composite, proves the bytes only as recorded with the SHA-256 they were checked against.
    if (/-\d+$/.test(seen) || r2Proof.isMd5Receipt(seen)) {
        return !!recorded.r2 && seen === recorded.r2 && b2Head.metadataSha256 === recorded.b2
            && recorded.r2Sha === recorded.b2;
    }
    return Buffer.from(seen, 'base64').toString('hex') === b2Head.metadataSha256;
}

/** An R2 upload's receipt (uploadFile / copyBetweenProviders) for the bytes the B2 HEAD names: the R2 checksum to
 *  record, or null. The receipt carries the SHA-256 of the bytes sent, so a composite R2 checksum is fine here. */
function r2ReceiptForB2(sent, b2Head) {
    if (!sent?.providerChecksum || !sent.sha256 || !b2Head?.metadataSha256) return null;
    if (Number(sent.size) !== Number(b2Head.size) || sent.sha256 !== b2Head.metadataSha256) return null;
    return sent.providerChecksum;
}

/** Native B2 uploads (validated SHA-1 per part, SHA-256 file info) need Backblaze's own API, so they run only for a
 *  Backblaze S3 endpoint. Any other S3-compatible store configured as B2 (a local one, a test stub) is uploaded to
 *  through S3 and checked by size, as before receipts: no receipt is recorded for it. */
function b2NativeUploads() {
    try { return /(^|\.)backblazeb2\.com$/i.test(new URL(PROVIDER_ENV.b2.endpoint).hostname); } catch { return false; }
}

function checkedB2Upload(head, sent) {
    if (!head || head.size !== sent.size || head.metadataSha256 !== sent.sha256) {
        throw new Error('B2 HEAD SHA-256 metadata or size did not match the validated upload');
    }
    return { size: sent.size, sha256: sent.sha256, providerChecksum: sent.sha256 };
}

/** One provider round-trip into the rolling signals (placement/signals.js) and the Prometheus
 *  histogram/counter (placement/metrics-binding.js). Lazy requires: neither is loaded in every context. */
function observeProvider(provider, op, ok, ms) {
    try { const s = require('../placement/signals'); ok ? s.recordSuccess(provider, op, ms) : s.recordFailure(provider, op, ms); } catch { /* placement not loaded */ }
    try {
        const mb = require('../placement/metrics-binding');
        ok ? mb.observeLatency(provider, op, ms) : mb.observeError(provider, op);
    } catch { /* */ }
}

/** Deadline for one upload: a floor plus the time the file takes at the minimum acceptable throughput. */
function uploadTimeoutMs(bytes, settings = getSettings()) {
    const floor = Number(settings.uploadTimeoutFloorMs) || DEFAULTS.uploadTimeoutFloorMs;
    const mbps = Number(settings.uploadMinThroughputMBps) || DEFAULTS.uploadMinThroughputMBps;
    return floor + Math.ceil((Number(bytes) || 0) / (mbps * 1024 * 1024)) * 1000;
}

async function uploadFile(provider, key, filePath, contentType = 'video/webm', { signal = null } = {}) {
    if (signal && signal.aborted) throw (signal.reason instanceof Error ? signal.reason : new Error('upload aborted'));
    const client = clientFor(provider);
    if (!client) throw new Error(`Provider ${provider} not configured`);
    loadSdk();
    const size = fs.statSync(filePath).size;
    // A shielded key that already exists (a repair re-upload) or was deleted moments ago may have slices in the shield:
    // they are refreshed after the upload, or the shield would serve the old bytes for up to a day.
    const shield = require('../placement/shield');
    const before = shield.enabled(provider) ? await headObject(provider, key).catch(() => null) : null;
    // A hung multipart upload used to hold the sweep lock indefinitely (nothing else
    // could drain). Abort past the deadline so the sweep moves on to the next VOD;
    // leavePartsOnError cleans the partial multipart up on the bucket.
    const abort = new AbortController();
    // A cancelled job (the caller's signal) must stop an upload already in flight, not only the next one.
    const onAbort = () => abort.abort(signal.reason instanceof Error ? signal.reason : new Error('upload aborted'));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const deadline = setTimeout(() => abort.abort(new Error(`upload deadline exceeded (${Math.round(uploadTimeoutMs(size) / 60000)} min for ${(size / 1048576).toFixed(0)} MB)`)), uploadTimeoutMs(size));
    const hashed = provider === 'r2' ? hashingBody(fs.createReadStream(filePath)) : null;
    const native = provider === 'b2' && b2NativeUploads();
    const upload = native ? null : s3Upload(client, provider, key, hashed ? hashed.body : fs.createReadStream(filePath), contentType, { abortController: abort });
    let b2Sent = null;
    try {
        if (native) {
            b2Sent = await require('./b2-native-upload').upload({
                keyId: PROVIDER_ENV.b2.accessKeyId, appKey: PROVIDER_ENV.b2.secretAccessKey,
                bucket: PROVIDER_ENV.b2.bucket, key, filePath, contentType, signal: abort.signal,
            });
        } else await upload.done();
    } catch (err) {
        if (abort.signal.aborted) throw (abort.signal.reason instanceof Error ? abort.signal.reason : new Error('upload aborted'));
        throw voidProbePass(provider, err);
    } finally {
        clearTimeout(deadline);
        if (signal) signal.removeEventListener('abort', onAbort);
    }
    // Verify size before anything destructive happens
    const localSize = fs.statSync(filePath).size;
    const head = await headObject(provider, key);
    if (!head || head.size !== localSize) {
        const message = `Upload verification failed for ${provider}:${key} (local ${localSize}, remote ${head ? head.size : 'missing'})`;
        // R2 took the upload and does not show it whole: it refused the copy like a wrong ETag does, so the probe asks again.
        throw provider === 'r2' ? voidProbePass(provider, r2Proof.proofError(message)) : new Error(message);
    }
    let checked = { size: localSize };
    if (hashed) {
        const sent = hashed.finish();
        if (sent.size !== localSize) throw new Error('R2 upload source changed while it was read');
        try { checked = checkedR2Upload(upload, head, sent); } catch (err) { throw voidProbePass(provider, err); }
    }
    if (b2Sent) checked = checkedB2Upload(head, b2Sent);
    const deletedSize = recentlyDeleted.get(`${provider}:${key}`);
    if (before || deletedSize != null) {
        recentlyDeleted.delete(`${provider}:${key}`);
        const r = await shield.purge({ provider, key, size: Math.max(size, (before && before.size) || 0, deletedSize || 0), presign: presignGet });
        if (r.failed) console.warn(`[VodStorage] shield refresh ${provider}:${key}: ${r.failed} of ${r.slices} slices not refreshed`);
    }
    return checked;
}

async function readObject(provider, key, purpose) {
    const reads = require('../placement/b2-reads');
    await reads.requireRoom(provider, purpose);
    // A background read has a pool of its own: one that is slow or stopped never holds a socket uploads, HEADs, viewers'
    // reads or the probe need. Every body, foreground too, is destroyed once nothing reads it (guardBody).
    const started = new AbortController();
    const timer = setTimeout(() => started.abort(), BODY_HEADERS_MS);
    try {
        const obj = await clientFor(provider, reads.BACKGROUND.has(purpose) ? 'background' : 'main').send(new S3.GetObjectCommand({ Bucket: PROVIDER_ENV[provider].bucket, Key: key }), { abortSignal: started.signal });
        return { ...obj, Body: guardBody(obj.Body) };
    } catch (err) {
        if (await reads.noteRefusal(provider, err)) throw reads.waitError();
        throw err;
    } finally { clearTimeout(timer); }
}

async function copyBetweenProviders(srcProvider, dstProvider, key) {
    const src = clientFor(srcProvider);
    const dst = clientFor(dstProvider);
    if (!src || !dst) throw new Error(`Provider not configured for copy from ${srcProvider} to ${dstProvider}`);
    loadSdk();
    // 11-20: a copy over a shielded key that already exists (R2's repaired recording over B2's fragmented one) refreshes
    // the shield's slices, as uploadFile does, or the edge serves the old bytes for up to a day.
    const shield = require('../placement/shield');
    const before = shield.enabled(dstProvider) ? await headObject(dstProvider, key).catch(() => null) : null;
    // A refusal costs no B2 byte: R2 is asked first (until 12-30 each refused try had read about 197 MiB from B2: the
    // three 64 MiB parts lib-storage reads before the first UploadPart answer, and what was in flight).
    if (dstProvider === 'r2') await probeR2Upload();
    const obj = await readObject(srcProvider, key, 'move');
    const metered = require('../placement/b2-reads').meter(srcProvider, 'move', obj.Body);
    if (dstProvider === 'b2' && b2NativeUploads()) {
        // Native B2 validates every uploaded part. A bounded local spool gives it a stable
        // source for the pre-upload hash; never overwrite B2 if the recorder needs this disk.
        const bytes = Number(obj.ContentLength);
        const reserve = getSettings().recorderWarnGb * 1024 ** 3;
        if (!Number.isSafeInteger(bytes) || bytes < 0 || diskUsage(config.vod.path).available < bytes + reserve) {
            obj.Body.destroy?.();
            throw new Error('Not enough recorder disk reserve to validate a B2 copy');
        }
        const dir = await fs.promises.mkdtemp(path.join(config.vod.path, '.b2-copy-')).catch((err) => { obj.Body.destroy?.(); throw err; });
        try {
            const temp = path.join(dir, 'source');
            await require('stream/promises').pipeline(metered, fs.createWriteStream(temp));
            if (fs.statSync(temp).size !== bytes) throw new Error('Remote copy source changed while spooling');
            return await uploadFile('b2', key, temp, obj.ContentType || 'video/webm');
        } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
    }
    const hashed = dstProvider === 'r2' ? hashingBody(metered) : null;
    const upload = s3Upload(dst, dstProvider, key, hashed ? hashed.body : metered, obj.ContentType || 'video/webm');
    // A copy the target refused part way destroys the source body, or it would hold its socket unread until the process ends.
    // R2 refusing the copy itself, or its proof failing below, voids the probe's pass, so the next copy asks R2 before
    // it reads a B2 byte.
    try { await upload.done(); } catch (err) {
        metered.destroy?.(); obj.Body.destroy?.();
        throw voidProbePass(dstProvider, err);
    }
    const expected = Number(obj.ContentLength || 0);
    const head = await headObject(dstProvider, key);
    if (!head || (expected && head.size !== expected)) {
        const message = `Copy verification failed for ${key} at ${dstProvider}`;
        // As for an upload: R2 not showing the copy whole voids the probe's pass (its wrong ETag does).
        throw dstProvider === 'r2' ? voidProbePass(dstProvider, r2Proof.proofError(message)) : new Error(message);
    }
    const sent = hashed ? hashed.finish() : null;
    let checked = { size: head.size };
    if (sent) { try { checked = checkedR2Upload(upload, head, sent); } catch (err) { throw voidProbePass(dstProvider, err); } }
    if (before) {
        const r = await shield.purge({ provider: dstProvider, key, size: Math.max(head.size, before.size || 0), presign: presignGet });
        if (r.failed) console.warn(`[VodStorage] shield refresh ${dstProvider}:${key}: ${r.failed} of ${r.slices} slices not refreshed`);
    }
    return checked;
}

/**
 * Read one stored object through and hash it: { sha256, size }, or null when it is not there. Used to check a
 * copy byte for byte after it was written (R2 egress is free; the object tiering bounds the size it reads).
 */
async function sha256Object(provider, key) {
    const client = clientFor(provider);
    if (!client) throw new Error(`Provider ${provider} not configured`);
    loadSdk();
    let obj;
    try {
        obj = await readObject(provider, key, 'verify');
    } catch (err) {
        if (err?.$metadata?.httpStatusCode === 404 || err?.name === 'NoSuchKey' || err?.name === 'NotFound') return null;
        throw err;
    }
    const hash = require('crypto').createHash('sha256');
    let size = 0;
    // Counted as each chunk comes, like meter(): a long check that runs past midnight, a flush or a stop is on the
    // day and in the counts its bytes were read in, not only once it ends.
    const reads = require('../placement/b2-reads');
    reads.add(provider, 'verify', 0);
    for await (const chunk of obj.Body) { hash.update(chunk); size += chunk.length; reads.add(provider, 'verify', chunk.length, { reads: 0 }); }
    return { sha256: hash.digest('hex'), size };
}

// Shielded keys deleted in the last ten minutes, with their size: a re-upload of the same key refreshes the shield
// even though its HEAD finds nothing (the delete's own refresh may still be running and cache a 404 for a minute).
const recentlyDeleted = new Map();
function rememberDeleted(id, size) {
    recentlyDeleted.set(id, size);
    setTimeout(() => { if (recentlyDeleted.get(id) === size) recentlyDeleted.delete(id); }, 10 * 60e3).unref?.();
}

/** → true once the key is gone, false when there is no client or the delete failed (callers keep the key to retry). */
async function deleteObject(provider, key) {
    const client = clientFor(provider);
    if (!client) return false;
    // A shielded provider's cached slices leave the shield with the object (placement/shield.js): the size decides
    // how many slices to refresh, so it is read before the delete.
    const shield = require('../placement/shield');
    const head = shield.enabled(provider) ? await headObject(provider, key).catch(() => null) : null;
    try {
        await client.send(new S3.DeleteObjectCommand({ Bucket: PROVIDER_ENV[provider].bucket, Key: key }));
    } catch (err) {
        console.warn(`[VodStorage] Delete ${provider}:${key} failed:`, err.message);
        return false;
    }
    if (head) rememberDeleted(`${provider}:${key}`, head.size);
    if (head) shield.purge({ provider, key, size: head.size, presign: presignGet })
        .then((r) => { if (r.failed) console.warn(`[VodStorage] shield purge ${provider}:${key}: ${r.failed} of ${r.slices} slices not refreshed`); })
        .catch(() => { /* purge never throws */ });
    return true;
}

/** Every object under `prefix` in one provider's bucket: [{ key, size, last_modified }] (read-only). */
async function listObjects(provider, prefix) {
    const client = clientFor(provider);
    if (!client) throw new Error(`${provider} is not configured`);
    loadSdk();
    const out = [];
    let token;
    do {
        const r = await client.send(new S3.ListObjectsV2Command({ Bucket: PROVIDER_ENV[provider].bucket, Prefix: prefix, ContinuationToken: token, MaxKeys: 1000 }));
        for (const o of (r.Contents || [])) out.push({ key: o.Key, size: Number(o.Size || 0), last_modified: o.LastModified ? new Date(o.LastModified).toISOString() : null });
        token = r.IsTruncated ? r.NextContinuationToken : null;
    } while (token);
    return out;
}

/**
 * Multipart uploads still open in one provider's bucket (started, never completed or aborted: a killed
 * process leaves them, and their parts are stored and billed): [{ key, upload_id, initiated }] (read-only).
 */
async function listMultipartUploads(provider, prefix = '') {
    const client = clientFor(provider);
    if (!client) throw new Error(`${provider} is not configured`);
    loadSdk();
    const out = [];
    let keyMarker, idMarker;
    for (;;) {
        const r = await client.send(new S3.ListMultipartUploadsCommand({ Bucket: PROVIDER_ENV[provider].bucket, Prefix: prefix || undefined,
            KeyMarker: keyMarker, UploadIdMarker: idMarker, MaxUploads: 1000 }));
        for (const u of (r.Uploads || [])) out.push({ key: u.Key, upload_id: u.UploadId, initiated: u.Initiated ? new Date(u.Initiated).toISOString() : null });
        if (!r.IsTruncated || !r.NextKeyMarker) break;
        keyMarker = r.NextKeyMarker;
        idMarker = r.NextUploadIdMarker;
    }
    return out;
}

/**
 * A presigned GET URL. `overrides` { contentType, contentDisposition } become the response headers the store
 * answers with (the object tiering passes what /o/:id would have sent, so an attachment stays one).
 *
 * Wraps the LRU (server/placement/presign-cache.js): the URL is short-lived but the cache hit rate is
 * high in steady state (one presign per object per minute), and dropping it cuts R2 Class B costs.
 */
async function presignGet(provider, key, expiresInSeconds = 900, overrides = {}) {
    const client = clientFor(provider);
    if (!client) return null;
    // LRU in front: a hit short-circuits the SDK call entirely.
    try {
        const cache = require('../placement/presign-cache');
        const hit = cache.get(provider, key, overrides.contentType || '', overrides.contentDisposition || '', expiresInSeconds);
        if (hit) return hit.url;
    } catch { /* cache not loaded */ }
    loadSdk();
    const started = Date.now();
    // Force the response MIME so the browser plays the media even when the stored
    // object metadata is generic (legacy clips were uploaded as octet-stream).
    const ext = path.extname(key || '').toLowerCase();
    const mime = overrides.contentType || { '.webm': 'video/webm', '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }[ext];
    let url;
    try {
        url = await Presigner.getSignedUrl(client, new S3.GetObjectCommand({
            Bucket: PROVIDER_ENV[provider].bucket,
            Key: key,
            ...(mime ? { ResponseContentType: mime } : {}),
            ...(overrides.contentDisposition ? { ResponseContentDisposition: overrides.contentDisposition } : {}),
        }), { expiresIn: expiresInSeconds });
    } catch (err) {
        observeProvider(provider, 'presign', false, Date.now() - started);
        throw err;
    }
    observeProvider(provider, 'presign', true, Date.now() - started);
    try {
        require('../placement/presign-cache').put(provider, key, overrides.contentType || '', overrides.contentDisposition || '', expiresInSeconds, url);
    } catch { /* cache not loaded */ }
    return url;
}

// ── Playback resolution ──────────────────────────────────────

/**
 * Returns { kind: 'file', path } for local VODs, { kind: 'redirect', url, provider } for offloaded ones,
 * { kind: 'resting' } for a B2 copy past today's read allowance, { kind: 'unavailable', stored } when copies are
 * stored but none could be served just now, and null when the VOD has no stored copy at all.
 *
 * Routes through the placement router (server/placement/router.js): the choice of provider is no
 * longer a property of `storage_provider` alone — it is the fastest healthy copy, with local
 * preferred when the file is on disk, R2 over B2 for playback when both are present, and B2
 * as the canonical fallback. The router returns the chosen provider; we presign it and answer.
 */
async function resolvePlayback(vod, { session = null, range = null, exclude = [], purpose = 'playback' } = {}) {
    const router = require('../placement/router');
    const decision = await router.route({ vod, purpose, session, range, exclude });
    if (decision.provider && decision.provider !== 'local') {
        if (decision.url) return { kind: 'redirect', url: decision.url, provider: decision.provider, key: decision.key || keyForVod(vod), fallbacks: decision.fallbacks };
        // The router met a provider it could not rank-presign (the client is unavailable). Try the
        // ranked copies with their own keys anyway so the caller still gets whichever one answers.
        const fallbackKey = keyForVod(vod);
        const candidates = Array.isArray(decision.candidates) && decision.candidates.length
            ? decision.candidates
            : [{ provider: decision.provider, key: decision.key || fallbackKey }, ...(decision.fallbacks || []).map((provider) => ({ provider, key: fallbackKey }))];
        for (const c of candidates) {
            const key = c.key || fallbackKey;
            try {
                const url = await presignGet(c.provider, key);
                if (url) return { kind: 'redirect', url, provider: c.provider, key, fallbacks: candidates.filter((x) => x.provider !== c.provider).map((x) => x.provider) };
            } catch (err) { console.warn(`[VodStorage] Presign failed for ${c.provider}:${key}:`, err.message); }
        }
    }

    const local = localPathForVod(vod);
    if (fs.existsSync(local)) return { kind: 'file', path: local, fallbacks: decision.fallbacks || [] };
    if (decision.resting) return { kind: 'resting' };
    // Copies are stored but none could be served just now (every provider holding one is down, refused the presign,
    // or has not passed its probe): "try again", not "missing". The router's count goes back so the caller can tell
    // the two apart (public/routes.js answers it as objects/routes.js storageBusy does). No copy at all: null.
    if (decision.stored > 0) return { kind: 'unavailable', stored: decision.stored, candidates: decision.candidates || [] };
    return null;
}

/**
 * A source ffmpeg/ffprobe can consume: local path, or a presigned https URL. It carries the selected copy's
 * provider and key so callers fingerprint the copy that was actually chosen (not the row's primary key).
 */
async function resolveMediaSource(vod, { deferResting = false, readPurpose = null } = {}) {
    // The provider choice is the placement router's, whether the copy is on disk or in the cloud:
    // `resolvePlayback` asks it (clip cutting, thumbnails and derive all resolve a source this way).
    // A source for processing is a derive read, never viewer demand (purpose `derive`).
    const local = localPathForVod(vod);
    if (fs.existsSync(local)) return { kind: 'file', value: local };
    if (isRemote(vod) || (deferResting && vod.object_id)) {
        const plan = await resolvePlayback(vod, { purpose: 'derive' });
        // Durable derive workers must distinguish temporarily resting storage from a gone source.
        // Synchronous callers retain their existing nullable source contract.
        if (deferResting && plan?.kind === 'resting') throw require('../placement/b2-reads').waitError();
        if (plan?.kind === 'redirect') {
            const provider = plan.provider || providerOf(vod);
            // Only processing jobs opt in; lookups and unselected candidates do not count.
            if (readPurpose) require('../placement/b2-reads').estimateJobRead(provider, readPurpose, vod.file_size);
            return { kind: 'url', value: plan.url, provider, key: plan.key || keyForVod(vod) };
        }
    }
    return null;
}

// ── Tier moves ───────────────────────────────────────────────

/** Remove a VOD's .seekable.* sidecars, off the event loop (media-tools.removeFile). */
async function cleanupSidecar(localPath) {
    for (const seekable of [localPath.replace(/\.webm$/, '.seekable.webm'), localPath.replace(/\.mp4$/, '.seekable.mp4')]) {
        if (seekable !== localPath) await tools().removeFile(seekable);
    }
}

/**
 * Offload a local VOD to B2 (cold). opts.layout (on unless false): a fragmented MP4 not checked yet is rebuilt for seeking here
 * first, so B2 gets the file viewers should get (health-job layoutBeforeOffload); the health job's put-backs, an admin's
 * move (a request) and the CLI drain pass false; opts.waitForIdle (the sweep without disk pressure) lets a fragmented one
 * wait until nothing records rather than go up as it is. The move holds the VOD's file (health-job claimLayout): while
 * the health job rebuilds it the move is refused ({ deferred }), a later pass moves it; the rebuild's own put-back passes
 * opts.rebuilding. opts.remux false (the sweep while the host's headroom says defer): the rebuild is heavy work and does
 * not run now, as while something records (it waits with waitForIdle, else the file goes up as it is).
 */
async function moveToCold(vodId, opts = {}) {
    const health = require('./health-job');
    const release = opts.rebuilding ? null : health.claimLayout(vodId);
    if (!opts.rebuilding && !release) return { ok: false, deferred: true, error: 'its file is being rebuilt for seeking' };
    try { return await _moveToCold(vodId, opts); } finally { if (release) release(); }
}

/**
 * A local MP4 is rebuilt for seeking before it is uploaded (health-job layoutBeforeOffload; the caller holds the file).
 * After a rebuild (minutes) the row is read again and asked again what a move asks. → { vod, rebuilt } or { refused }.
 */
async function _rebuildFirst(vod, { waitForIdle = false, remux = true } = {}) {
    const done = await require('./health-job').layoutBeforeOffload(vod, { waitForIdle, remux });
    // byHost: only the host's defer keeps it (nothing records), so the sweep counts it as held (media_headroom_held_total).
    if (done === 'wait') {
        const byHost = remux === false && !(require('./recorder').activeCount() > 0);
        return { refused: { ok: false, deferred: true, byHost, error: remux === false ? 'waits for headroom, to be rebuilt for seeking first' : 'waits until nothing records, to be rebuilt for seeking first' } };
    }
    if (done === 'gone') return { refused: { ok: false, error: 'VOD not found' } };   // deleted during the rebuild
    if (done !== 'remuxed') return { vod, rebuilt: false };
    const again = await db.get('SELECT * FROM vods WHERE id = ?', [vod.id]);
    if (!again || !again.file_path) return { refused: { ok: false, error: 'VOD not found' } };
    if (again.is_recording) return { refused: { ok: false, error: 'VOD is currently recording' } };
    if (awaitingMerge(again)) return { refused: { ok: false, error: AWAITING_MERGE } };
    if (await _held(again)) return { refused: { ok: false, held: true, error: 'VOD is under a retention hold' } };
    return { vod: again, rebuilt: true };
}

async function _moveToCold(vodId, { layout = true, waitForIdle = false, remux = true } = {}) {
    let vod = await db.get('SELECT * FROM vods WHERE id = ?', [vodId]);
    if (!vod || !vod.file_path) return { ok: false, error: 'VOD not found' };
    if (vod.is_recording) return { ok: false, error: 'VOD is currently recording' };
    if (awaitingMerge(vod)) return { ok: false, error: AWAITING_MERGE };
    if (await _held(vod)) return { ok: false, held: true, error: 'VOD is under a retention hold' };
    if (!providerConfigured('b2')) return { ok: false, error: 'B2 not configured' };
    const reads = require('../placement/b2-reads');
    // This move uploads and verifies by HEAD, not by a paid download. It must drain the disk
    // even after the download allowance is exhausted; actual byte reads still use requireRoom.
    if (layout) {
        const first = await _rebuildFirst(vod, { waitForIdle, remux });
        if (first.refused) return first.refused;
        vod = first.vod;
    }

    const key = keyForVod(vod);
    const local = localPathForVod(vod);

    try {
        if (!fs.existsSync(local)) {
            // Not local — maybe already offloaded
            if (await headObject('b2', key)) {
                await _moved(vodId, ['b2'], async () => await db.run("UPDATE vods SET storage_provider = 'b2', storage_key = ? WHERE id = ?", [key, vodId]));
                return { ok: true, already: true };
            }
            // Neither here nor in B2: nothing to offload, ever. Quarantine the row so the
            // sweep stops re-selecting it (see runSweep) and listings stop showing it.
            await quarantineMissing(vodId, 'local file missing and no B2 object');
            return { ok: false, error: 'Source file missing' };
        }

        const existing = await headObject('b2', key);
        const localSize = fs.statSync(local).size;
        const localHash = await require('./b2-native-upload').sha256File(local);
        // The receipt B2 confirms for these bytes (its SHA-256 metadata), or none from a store that names none.
        let b2Receipt = existing && existing.size === localSize && existing.metadataSha256 === localHash ? localHash : null;
        if (!b2Receipt) {
            const sent = await uploadFile('b2', key, local, /\.mp4$/i.test(local) ? 'video/mp4' : 'video/webm');
            b2Receipt = sent?.providerChecksum || null;
        }

        await _moved(vodId, ['b2'], async () => await db.run("UPDATE vods SET storage_provider = 'b2', storage_key = ? WHERE id = ?", [key, vodId]));
        await recordTierChecksum(vodId, 'b2', key, b2Receipt);
        try { await fs.promises.unlink(local); } catch (err) {
            console.error(`[VodStorage] Uploaded but failed to remove local file for VOD ${vodId}:`, err.message);
        }
        await cleanupSidecar(local);
        await _localRemoved(vodId);

        console.log(`[VodStorage] VOD ${vodId} offloaded to B2: ${key} (${(localSize / 1048576).toFixed(1)} MB)`);
        return { ok: true, bytes: localSize };
    } catch (err) {
        if (reads.isDeferred(err)) return { ok: false, deferred: true, retry_at: err.retryAt, error: err.message };
        console.error(`[VodStorage] Offload of VOD ${vodId} failed:`, err.message);
        return { ok: false, error: err.message };
    }
}

/** Restore an offloaded VOD to local disk. */
/** Remove half-downloaded restores left behind by a crash or a killed process (older than 1h). */
function cleanupStaleDownloads() {
    try {
        const dir = path.resolve(config.vod.path);
        for (const f of fs.readdirSync(dir)) {
            if (!f.endsWith('.download')) continue;
            const fp = path.join(dir, f);
            try { if (Date.now() - fs.statSync(fp).mtimeMs > 3600000) tools().removeFile(fp).then((ok) => { if (ok) console.log(`[VodStorage] Removed stale partial download ${f}`); }); } catch { /* */ }
        }
    } catch { /* */ }
}

/**
 * Restore an offloaded VOD to local disk. Restoring one served from R2 drops its R2 copy: logged as a demotion.
 * ctx.copies: how many more copies of the file the caller will write beside it (a remux: 1). Such background work keeps
 * the disk's whole reserve; a restore someone asked for keeps VOD_DISK_WARN_GB. Too little room: { ok: false, noRoom: true }
 * before a byte is downloaded.
 */
async function moveToHot(vodId, ctx = {}) {
    const before = await db.get('SELECT * FROM vods WHERE id = ?', [vodId]);
    const result = await _moveToHot(vodId, ctx);
    if (before && providerOf(before) === 'r2') {
        await recordTierDecision({ vod: before, vodId, action: 'demote', from: 'r2', to: 'local', result, trigger: ctx.trigger || 'manual', reason: ctx.reason || 'restored to local disk' });
    }
    return result;
}

async function _moveToHot(vodId, { copies = null, trigger = null } = {}) {
    const vod = await db.get('SELECT * FROM vods WHERE id = ?', [vodId]);
    if (!vod || !vod.file_path) return { ok: false, error: 'VOD not found' };
    // A hold freezes placement: restoring would flip the row to local and drop an R2 copy.
    if (await _held(vod)) return { ok: false, held: true, error: 'VOD is under a retention hold' };

    const key = keyForVod(vod);
    const local = localPathForVod(vod);

    if (fs.existsSync(local)) {
        await _moved(vodId, [], async () => await db.run("UPDATE vods SET storage_provider = 'local' WHERE id = ?", [vodId]));
        return { ok: true, already: true };
    }

    // Which remote copy to pull down is the router's call (purpose `download`): B2 first (free ops,
    // no request ceiling spent), R2 when that is the only copy, health and breaker respected.
    const decision = await require('../placement/router').route({ vod, purpose: 'download' });
    // No early refusal when the router finds no present copy: a stale location row is exactly the case the walk
    // below exists for (it HEADs every configured remote).
    if (!REMOTE_PROVIDERS.some((p) => providerConfigured(p))) return { ok: false, error: 'No remote provider configured' };

    // The partial download, until it is renamed into place: any failure removes it, so a retry on a tight disk has its room.
    let tmp = null;
    try {
        loadSdk();
        // Walk the router's ranked copies, then any other configured remote (the row's
        // `storage_provider` is not proof that this is the copy that still exists): the first one
        // that actually answers with the object wins.
        const reads = require('../placement/b2-reads');
        const purpose = { health: 'rebuild', clip: 'clip' }[trigger] || 'move';
        let provider = null, head = null, waiting = false;
        for (const p of [...new Set([decision.provider, ...(decision.fallbacks || []), ...REMOTE_PROVIDERS])]) {
            if (!p || !providerConfigured(p)) continue;
            if (p === 'b2' && (decision.resting || !await reads.room(purpose))) { waiting = true; continue; }
            try { head = await headObject(p, key); }
            catch (err) { if (reads.isDeferred(err)) { waiting = true; continue; } throw err; }
            if (head) { provider = p; break; }
        }
        if (!head && waiting) throw reads.waitError();
        if (!head) return { ok: false, error: 'Object missing from remote storage' };
        // 2026-12-23: the health job brought 22 GB back here in a quarter of an hour, one recording after another, and only
        // then found no room to work on any of them: 40 GB free became 12.
        const dir = path.dirname(local), size = Number(head.size) || 0;
        const room = copies == null
            ? await fs.promises.statfs(dir).then((s) => s.bavail * s.bsize - size >= getSettings().recorderWarnGb * GB, () => true)
            : await tools().hasRoomFor(dir, size * (1 + copies));
        if (!room) return { ok: false, noRoom: true, error: `no room on this disk for its ${(size / GB).toFixed(1)} GB` };

        const obj = await readObject(provider, key, purpose);
        // What the paid store is read for (admin storage page): the health job fetches a recording to rebuild it.
        const body = require('../placement/b2-reads').meter(provider, purpose, obj.Body);
        tmp = local + '.download';
        // A cloud stream can simply stop mid-file without ever erroring (seen at 7.1 of 8.9 GB),
        // which used to hang this promise — and everything queued behind it — forever. Watch the
        // file grow; no growth for STALL_MS, or blowing the overall budget, aborts the download.
        const STALL_MS = 90 * 1000;
        const budgetMs = Math.min(60 * 60000, 5 * 60000 + Math.round(head.size / (2 * 1024 * 1024)) * 1000);   // ≥2 MB/s expected
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(tmp);
            const started = Date.now();
            let lastSize = -1, lastGrowth = Date.now(), done = false;
            const finish = (err) => { if (done) return; done = true; clearInterval(watch); if (err) { try { body.destroy(); } catch { /* */ } try { out.destroy(); } catch { /* */ } reject(err); } else resolve(); };
            const watch = setInterval(() => {
                let size = 0; try { size = fs.statSync(tmp).size; } catch { size = 0; }
                if (size !== lastSize) { lastSize = size; lastGrowth = Date.now(); }
                if (Date.now() - lastGrowth > STALL_MS) finish(new Error(`download stalled at ${(size / 1048576).toFixed(0)} MB of ${(head.size / 1048576).toFixed(0)} MB`));
                else if (Date.now() - started > budgetMs) finish(new Error(`download exceeded ${Math.round(budgetMs / 60000)} min`));
            }, 5000);
            body.pipe(out);
            body.on('error', finish);
            out.on('error', finish);
            out.on('finish', () => finish(null));
        }).catch(async (err) => { await tools().removeFile(tmp); throw err; });
        if (fs.statSync(tmp).size !== head.size) {
            await tools().removeFile(tmp);
            return { ok: false, error: 'Download verification failed' };
        }
        // A hold placed (or a delete made) during the download wins: nothing moves, the R2 copy and the row stay.
        const again = await db.get('SELECT * FROM vods WHERE id = ?', [vodId]);
        if (!again || await _held(again)) {
            await tools().removeFile(tmp);
            return again ? { ok: false, held: true, error: 'VOD is under a retention hold' } : { ok: false, error: 'VOD not found' };
        }
        await fs.promises.rename(tmp, local);
        tmp = null;

        // Restoring to local keeps the B2 canonical copy; drop any R2 copy.
        if (providerOf(vod) === 'r2' && providerConfigured('r2')) await deleteObject('r2', key);
        await _moved(vodId, [], async () => await db.run("UPDATE vods SET storage_provider = 'local' WHERE id = ?", [vodId]));
        console.log(`[VodStorage] VOD ${vodId} restored to local (${(head.size / 1048576).toFixed(1)} MB)`);
        return { ok: true, bytes: head.size };
    } catch (err) {
        if (tmp) await tools().removeFile(tmp);
        if (require('../placement/b2-reads').isDeferred(err)) return { ok: false, deferred: true, retry_at: err.retryAt };
        console.error(`[VodStorage] Restore of VOD ${vodId} failed:`, err.message);
        return { ok: false, error: err.message };
    }
}

/**
 * Promote a VOD to R2 (free egress), keeping the B2 canonical copy, and log the decision.
 * ctx { trigger: sweep | admin | drill | manual, reason } says who asked and why.
 */
async function promoteToR2(vodId, ctx = {}) {
    const before = await db.get('SELECT * FROM vods WHERE id = ?', [vodId]);
    // Like moveToCold: the promotion holds the file, and the sweep's rebuilds a local MP4 first (not an admin's request).
    const release = require('./health-job').claimLayout(vodId);
    const result = release ? await _promoteToR2(vodId, { layout: ctx.trigger === 'sweep' }).finally(release)
        : { ok: false, error: 'its file is being rebuilt for seeking' };
    await recordTierDecision({ vod: before, vodId, action: 'promote', from: before ? providerOf(before) : null, to: 'r2', result, ...ctx });
    return result;
}

async function _promoteToR2(vodId, { layout = false } = {}) {
    let vod = await db.get('SELECT * FROM vods WHERE id = ?', [vodId]);
    if (!vod || !vod.file_path) return { ok: false, error: 'VOD not found' };
    if (vod.is_recording) return { ok: false, error: 'VOD is currently recording' };
    if (awaitingMerge(vod)) return { ok: false, error: AWAITING_MERGE };
    if (await _held(vod)) return { ok: false, held: true, error: 'VOD is under a retention hold' };
    if (!providerAvailable('r2')) return { ok: false, error: 'R2 not available' };
    if (!providerConfigured('b2')) return { ok: false, error: 'B2 not configured' };
    // Both copies may already exist and need only HEAD. copyBetweenProviders gates the B2 download itself.
    let rebuilt = false;
    if (layout) {
        const first = await _rebuildFirst(vod);
        if (first.refused) return first.refused;
        ({ vod, rebuilt } = first);
    }

    const key = keyForVod(vod);
    const local = localPathForVod(vod);

    try {
        // Ensure canonical B2 copy first (a rebuilt file replaces B2's older one)
        let b2Head = await headObject('b2', key);
        let b2Written = false;
        const localHash = fs.existsSync(local) ? await require('./b2-native-upload').sha256File(local) : null;
        if (!b2Head || (localHash && (b2Head.size !== fs.statSync(local).size || b2Head.metadataSha256 !== localHash))) {
            if (!fs.existsSync(local)) return { ok: false, error: 'No source available for promotion' };
            await uploadFile('b2', key, local);
            b2Head = await headObject('b2', key);
            b2Written = true;
        }
        if (!b2Head) throw new Error('B2 copy is missing after the upload');
        // B2's SHA-256 metadata; none on a copy stored before upload receipts (r2MatchesB2 then checks by size).
        const b2Sha = b2Head.metadataSha256 || null;

        // Put the R2 copy
        const r2Head = await headObject('r2', key);
        const recorded = await tierReceipts(vodId, key);
        // A B2 copy with a receipt on record whose HEAD names no SHA-256 now, and that this run did not write: its
        // bytes are unknown, not stored before receipts. Copying them over R2 (which may hold the newer ones) or
        // clearing the receipt (which would let a later demotion take B2 for a pre-receipt copy) could lose data.
        if (!b2Sha && recorded.b2 && !b2Written) {
            return { ok: false, error: 'B2 copy names no SHA-256 for its recorded receipt; nothing was copied' };
        }
        // The R2 receipt to record, with the whole-file SHA-256 it covers; undefined = leave the recorded one as it is.
        let r2Receipt, r2Sha;
        let proof = 'already there';
        if (r2MatchesB2(r2Head, b2Head, recorded)) {
            const seen = r2Proof.seenReceipt(r2Head, recorded.r2);
            if (b2Sha && seen) { r2Receipt = seen; r2Sha = b2Sha; }
        } else {
            // uploadFile / copyBetweenProviders HEAD the copy against the receipt of the bytes they sent.
            const sent = fs.existsSync(local) ? await uploadFile('r2', key, local) : await copyBetweenProviders('b2', 'r2', key);
            const size = sent?.size ?? (await headObject('r2', key))?.size;
            if (Number(size) !== Number(b2Head.size)) throw new Error('R2 copy size does not match the B2 copy');
            if (b2Sha) {
                if (!sent?.providerChecksum && sent?.sha256 !== b2Sha) throw new Error('R2 copy does not match the B2 copy');
                r2Receipt = sent.providerChecksum ? r2ReceiptForB2(sent, b2Head) : null;
                if (sent.providerChecksum && !r2Receipt) throw new Error('R2 checksum does not match the B2 copy');
            } else r2Receipt = sent?.providerChecksum || null;
            r2Sha = sent?.sha256 || null;
            proof = `${sent?.proof || 'size'} + size ${size}`;
        }

        await _moved(vodId, REMOTE_PROVIDERS, async () => await db.run("UPDATE vods SET storage_provider = 'r2', storage_key = ? WHERE id = ?", [key, vodId]));
        await recordTierChecksum(vodId, 'b2', key, b2Sha);
        if (r2Receipt !== undefined) await recordTierChecksum(vodId, 'r2', key, r2Receipt && r2Sha ? r2Receipt : null, r2Sha);

        // Popular VODs live in R2+B2; free the local copy
        let freed = 0;
        if (fs.existsSync(local)) {
            freed = fs.statSync(local).size;
            try { await fs.promises.unlink(local); await cleanupSidecar(local); } catch { freed = 0; }
            if (freed) await _localRemoved(vodId);
        }

        console.log(`[VodStorage] VOD ${vodId} promoted to R2: ${key} (proof: ${proof})`);
        fastCopies.refused = null;
        return { ok: true, bytes: freed, proof };
    } catch (err) {
        if (require('../placement/b2-reads').isDeferred(err)) return { ok: false, deferred: true, retry_at: err.retryAt };
        console.error(`[VodStorage] R2 promotion of VOD ${vodId} failed${err.r2Probe ? ' at the probe, before any B2 read' : ''}:`, err.message);
        const refused = r2Proof.storeRefusal(err);
        return { ok: false, error: err.message, ...(refused ? { refused } : {}) };
    }
}

/** Demote an R2 VOD back to B2-only, and log the decision (ctx as for promoteToR2). */
async function demoteFromR2(vodId, ctx = {}) {
    const before = await db.get('SELECT * FROM vods WHERE id = ?', [vodId]);
    const result = await _demoteFromR2(vodId);
    await recordTierDecision({ vod: before, vodId, action: 'demote', from: before ? providerOf(before) : null, to: 'b2', result, ...ctx });
    return result;
}

async function _demoteFromR2(vodId) {
    const vod = await db.get('SELECT * FROM vods WHERE id = ?', [vodId]);
    if (!vod) return { ok: false, error: 'VOD not found' };
    if (providerOf(vod) !== 'r2') return { ok: true, already: true };
    if (await _held(vod)) return { ok: false, held: true, error: 'VOD is under a retention hold' };

    const key = keyForVod(vod);
    try {
        const reads = require('../placement/b2-reads');
        if (await reads.capRefused().catch(() => false)) return { ok: false, deferred: true, retry_at: new Date(reads.resetsAt()).toISOString() };
        // Canonical must exist in B2 before we delete the R2 copy
        const b2Head = await headObject('b2', key);
        if (!b2Head) {
            const copied = await copyBetweenProviders('r2', 'b2', key).catch(() => null);
            if (!copied) return { ok: false, error: 'No B2 canonical and copy-back failed' };
        } else {
            // An R2 copy that is already gone has nothing to lose; one that is there must hold B2's bytes.
            const r2Head = await headObject('r2', key);
            if (r2Head && !r2MatchesB2(r2Head, b2Head, await tierReceipts(vodId, key))) {
                return { ok: false, deferred: true, error: 'B2 and R2 checksums could not be matched before demotion' };
            }
        }
        // A hold placed while the B2 copy was checked (or copied back) wins: the R2 copy and the row stay as they are.
        const again = await db.get('SELECT * FROM vods WHERE id = ?', [vodId]);
        if (!again) return { ok: false, error: 'VOD not found' };
        if (await _held(again)) return { ok: false, held: true, error: 'VOD is under a retention hold' };
        await deleteObject('r2', key);
        await _moved(vodId, ['b2'], async () => await db.run("UPDATE vods SET storage_provider = 'b2' WHERE id = ?", [vodId]));
        console.log(`[VodStorage] VOD ${vodId} demoted from R2 to B2`);
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err.message };
    }
}

/**
 * The remotes a vods/clips row says hold a copy, by the rule the object model projects its locations with
 * (objects/model.js tieredLocations): B2, the canonical copy, once the row left local (a promoted or restored-local one
 * keeps it), and R2 while playback comes from it. The delete reports one of them that is not configured here as a copy
 * that stays (deleteVodObjects), and the deletion preview says so before it runs (deletion-preview.js copiesOf).
 */
function expectedRemotes(vod) {
    const primary = providerOf(vod);
    const expected = new Set();   // the remotes the row says hold a copy (objects/model.js tieredLocations)
    if (primary !== 'local' || vod.storage_key) expected.add('b2');
    if (primary === 'r2') expected.add('r2');
    return expected;
}

/**
 * Delete a VOD's (or clip's — same columns) media everywhere (local + B2 + R2), and say what really happened:
 *   { state, copies: [{ where, primary, result, retry_in_s?, reason? }] }
 * where is 'local' or a remote ('b2', 'r2'); primary marks the copy playback came from (storage_provider); result is
 * 'deleted', 'not_there' (local only: there was no file), 'retrying' (a remote delete failed and is tried again,
 * retry_in_s says when) or 'failed' (a local file would not go, and the daily recording clean-up removes it; or the
 * row says holds a copy is not configured here, reason 'not_configured', and nothing here can remove it). state is
 * 'deleted' when every copy is gone, 'retrying' while a remote one is still being tried, 'incomplete' when a copy
 * stayed, 'held' when a retention hold kept every byte, and 'nothing_stored' when the row named no file. The row says a
 * remote holds a copy by the rule the object model projects its locations with (objects/model.js tieredLocations): B2,
 * the canonical copy, once the VOD left local (a promoted or restored-local VOD keeps it), and R2 while playback comes
 * from it. Any other remote that is not configured is not listed.
 */
async function deleteVodObjects(vod) {
    if (!vod?.file_path) return { state: 'nothing_stored', copies: [] };
    // Last line of defence for every delete path: a held object keeps its bytes.
    if (await _held(vod)) { console.warn(`[VodStorage] Not deleting media of ${vod.object_id}: under a retention hold`); return { state: 'held', copies: [] }; }
    // Its CMAF segments and timeline rows (F3.1, objects/timeline.js) go with it.
    if (vod.object_id) await require('../objects/timeline').removeObject(vod.object_id).catch((err) => console.warn(`[VodStorage] timeline of ${vod.object_id}: ${err.message}`));
    const primary = providerOf(vod);
    const expected = expectedRemotes(vod);
    const copies = [];
    const local = localPathForVod(vod);
    // Clips live in the clips dir — also try the record's own absolute path.
    const paths = vod.file_path !== local ? [local, vod.file_path] : [local];
    const hadLocal = paths.some((f) => fs.existsSync(f));
    for (const f of paths) await tools().removeFile(f);
    await cleanupSidecar(local);
    copies.push({ where: 'local', primary: primary === 'local', result: !hadLocal ? 'not_there' : paths.some((f) => fs.existsSync(f)) ? 'failed' : 'deleted' });
    const key = keyForVod(vod);
    for (const p of REMOTE_PROVIDERS) {
        if (!providerConfigured(p)) {
            // The row says this remote holds a copy, so it is there and stays (no client, no retry, and the daily
            // clean-up lists configured remotes only): never report that as gone.
            if (expected.has(p)) copies.push({ where: p, primary: primary === p, result: 'failed', reason: 'not_configured' });
            continue;
        }
        if (await deleteObject(p, key)) { copies.push({ where: p, primary: primary === p, result: 'deleted' }); continue; }
        retryDeleteLater(p, key);
        copies.push({ where: p, primary: primary === p, result: 'retrying', retry_in_s: Math.ceil(DELETE_RETRY_MS[0] / 1000) });
    }
    const stuck = copies.some((c) => c.reason === 'not_configured');   // no retry or clean-up here will ever remove it
    const state = stuck ? 'incomplete' : copies.some((c) => c.result === 'retrying') ? 'retrying' : copies.some((c) => c.result === 'failed') ? 'incomplete' : 'deleted';
    return { state, copies };
}

// A remote delete that failed is tried again a few times in the background (the owner, 2026-11-03: "retry … up to a
// certain amount"): after 30 s, 2, 10 and 30 minutes. If all fail, the daily recording clean-up
// (recording-cleanup.js) still removes the copy its deleted VOD left. Timers are unref'd and nothing is persisted:
// a restart drops the retries, and the clean-up is the backstop.
let DELETE_RETRY_MS = [30_000, 120_000, 600_000, 1_800_000];
function retryDeleteLater(provider, key) {
    (async () => {
        for (const ms of DELETE_RETRY_MS) {
            await new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });
            if (await deleteObject(provider, key)) { console.log(`[VodStorage] ${provider}:${key} deleted on a retry`); return; }
        }
        console.warn(`[VodStorage] ${provider}:${key} still not deleted after ${DELETE_RETRY_MS.length + 1} tries; the daily recording clean-up will remove it`);
    })().catch(() => {});
}
function _setDeleteRetryDelays(ms) { DELETE_RETRY_MS = ms; }

// ── Disk usage ───────────────────────────────────────────────

/**
 * The disk holding targetPath, as df reports it (usePct = used / (used + available), rounded up).
 * One statfs call: this used to run df through a shell with execSync, a process spawn on the event
 * loop for every sweep step and recorder check. `mount` is no longer known and stays '/'.
 */
function diskUsage(targetPath) {
    try {
        const s = fs.statfsSync(path.resolve(targetPath));
        const total = s.blocks * s.bsize, used = (s.blocks - s.bfree) * s.bsize, available = s.bavail * s.bsize;
        const usePct = used + available > 0 ? Math.ceil(used * 100 / (used + available)) : 0;
        return { total, used, available, usePct, mount: '/' };
    } catch { /* ignore */ }
    return { total: 0, used: 0, available: 0, usePct: 0, mount: '/' };
}

function dirStats(dirPath) {
    let bytes = 0, files = 0;
    try {
        const resolved = path.resolve(dirPath);
        if (!fs.existsSync(resolved)) return { bytes: 0, files: 0 };
        for (const entry of fs.readdirSync(resolved, { withFileTypes: true })) {
            if (entry.isFile()) {
                try { bytes += fs.statSync(path.join(resolved, entry.name)).size; files++; } catch { /* ignore */ }
            }
        }
    } catch { /* ignore */ }
    return { bytes, files };
}

// ── Sweep ────────────────────────────────────────────────────

/**
 * Rows the offload sweep may pick: a local, finished VOD with a file path that is
 * not already quarantined as file-less. Ghost rows (a shell created for a recording
 * that never produced a file, or a legacy path from before the media split) satisfy
 * the naive "storage_provider = local" test but fail instantly with "Source file
 * missing" — and under disk pressure they filled the whole candidate LIMIT every
 * sweep, so the real multi-GB recordings behind them were never reached and the
 * disk sat at 96%+ while the log said "draining" every 15 minutes.
 * A recording whose chunk segment did not merge (needs_review, merge_failed) stays here too: its segments are on this
 * disk and the vod.finalize retry merges them into this file, which it cannot do once the file is in B2.
 */
const OFFLOADABLE_WHERE = `
    COALESCE(storage_provider, 'local') = 'local'
    AND COALESCE(is_recording, 0) = 0
    AND file_path IS NOT NULL
    AND COALESCE(health_status, 'ok') NOT IN ('missing_file', 'zero_byte')
    AND NOT (COALESCE(health_status, '') = 'needs_review' AND COALESCE(health_issues_json, '') LIKE '%"merge_failed"%')`;

/**
 * The same rule for a move asked for by id (an admin's move to B2, the R2 promotion, the health job's put-backs): a
 * recording whose chunk segment did not merge keeps its file on this disk, beside its segments, until the vod.finalize
 * retry merges them (or a person settles it). Both moves delete the local file once the copy is up.
 */
const AWAITING_MERGE = 'VOD waits for a segment merge retry';
function awaitingMerge(vod) {
    if (!vod || vod.health_status !== 'needs_review') return false;
    try { const v = JSON.parse(vod.health_issues_json || '[]'); return Array.isArray(v) && v.includes('merge_failed'); } catch { return false; }
}

async function quarantineMissing(vodId, reason) {
    try {
        await objects().withObject('vod', vodId, async () => await db.run(`UPDATE vods
                SET health_status = 'missing_file',
                    health_issues_json = ?,
                    last_health_scan_at = datetime('now'),
                    quarantined_at = COALESCE(quarantined_at, datetime('now')),
                    is_public = 0
                WHERE id = ?`, [JSON.stringify(['missing_file', reason]), vodId]));
    } catch (err) {
        console.warn(`[VodStorage] Could not quarantine VOD ${vodId}:`, err.message);
    }
}

/**
 * Quarantine finished local rows that never got a file (file_path NULL) once they are
 * an hour old — by then the recorder would have opened the file if it ever was going
 * to. Returns how many rows were newly quarantined.
 */
async function reconcileGhosts() {
    try {
        // The rows and their objects (-> failed) in one transaction.
        const ids = await objects().withObject('vod', (found) => found, async () => {
            const found = (await db.all(`SELECT id FROM vods
                WHERE COALESCE(storage_provider, 'local') = 'local'
                  AND COALESCE(is_recording, 0) = 0
                  AND file_path IS NULL
                  AND created_at <= datetime('now', '-1 hour')
                  AND COALESCE(health_status, 'ok') NOT IN ('missing_file', 'zero_byte')`)).map(r => r.id);
            if (found.length) {
                await db.run(`UPDATE vods
                    SET health_status = 'missing_file',
                        health_issues_json = ?,
                        last_health_scan_at = datetime('now'),
                        quarantined_at = COALESCE(quarantined_at, datetime('now')),
                        is_public = 0
                    WHERE id IN (${found.map(() => '?').join(',')})`,
                [JSON.stringify(['missing_file', 'recording never produced a file']), ...found]);
            }
            return found;
        });
        return ids.length;
    } catch (err) {
        console.warn('[VodStorage] Ghost reconcile failed:', err.message);
        return 0;
    }
}

// A VOD whose upload just failed (network blip, B2 5xx, a 15 GB multipart that timed
// out) must not be retried on every sweep ahead of everything else — it would pin the
// drain on one file. Skip it for a while and let the next candidates proceed.
const OFFLOAD_RETRY_BACKOFF_MS = 30 * 60 * 1000;
const offloadFailedAt = new Map(); // vodId → epoch ms of the last failed upload

// ── Drain policy (pure — unit-tested) ────────────────────────

const GB = 1024 * 1024 * 1024;

/** Drain when either the percentage ceiling or the free-space floor is crossed. */
function needsDrain(disk, settings) {
    if (!disk || !disk.total) return false;
    const freeGb = disk.available / GB;
    return disk.usePct >= settings.hotDiskPressurePct || freeGb < settings.minFreeGb;
}

/** A drain may stop only when BOTH the percentage and the free-space target are met. */
function drainSatisfied(disk, settings) {
    if (!disk || !disk.total) return true;
    const freeGb = disk.available / GB;
    return disk.usePct <= settings.localLowWaterPct && freeGb >= settings.targetFreeGb;
}

/**
 * What a pressure pass means for alerting. `nothingEligible`: under pressure with no candidate at all
 * (nothing old enough on local disk; not Media's to fix). `stalled`: a pressure pass freed nothing
 * although candidates existed (uploads failing, back-off, holds) or free space is under the
 * recorder's warn guard rail. Only `stalled` counts toward drain_stalled.
 */
function assessDrain({ underPressure, candidates, migrated, disk }, settings) {
    const freeGb = disk && disk.total ? disk.available / GB : Infinity;
    const belowRecorderGuard = freeGb < settings.recorderWarnGb;
    const nothingEligible = !!underPressure && !candidates;
    const stalled = !!underPressure && !migrated && (candidates > 0 || belowRecorderGuard);
    return { nothingEligible, stalled, belowRecorderGuard };
}

/**
 * What the host's headroom answer (server/jobs/headroom.js, plan card 75) does to this pass's B2 offloads. Pure.
 *   storage 'offload' → sooner: finished recordings move after criticalMinAgeHours, not a day, whatever their views
 *   batch 'defer'     → wait: routine (not pressure) uploads wait for the next pass
 * Media's own disk-pressure drain never waits: it frees the disk the host shares with every service, which is what a
 * low-disk defer asks for. With the gate off (MEDIA_HEADROOM_CMD empty, the default) nothing changes.
 */
function hostOffloadPlan(headroom, underPressure) {
    if (!headroom || headroom.gate !== 'on') return { mode: null, sooner: false, wait: false };
    if (headroom.storage === 'offload') return { mode: 'sooner', sooner: true, wait: false };
    if (headroom.batch === 'defer' && !underPressure) return { mode: 'wait', sooner: false, wait: true };
    return { mode: null, sooner: false, wait: false };
}

function isCritical(disk, settings) {
    return !!disk && !!disk.total && disk.usePct >= settings.criticalDiskPct;
}

/**
 * When to run the next pass: soon while a drain is still needed (progress was made,
 * or candidates are merely in retry back-off), the regular interval otherwise.
 */
function planNextDelayMs(result, settings) {
    if (result && result.stillNeedsDrain && (result.migrated || result.skippedBackoff || result.errors)) {
        return settings.pressureRetryMs;
    }
    return settings.sweepIntervalMs;
}

// ── Sweep state + alerts ─────────────────────────────────────

const sweepState = {
    lastRunAt: null,
    lastResult: null,
    nextRunAt: null,
    startedAt: null,
    stalledPasses: 0,   // consecutive pressure passes that freed nothing although they could have (assessDrain)
    stalled: false,
    nothingEligible: false,   // last pass was under pressure with nothing old enough to move (logged once per change)
    lastFailure: null,   // { at } of a pass that threw after the last one that finished (/me/ops: its counts are out of date)
    offloadMode: null,   // the host's effect on the last pass: null | 'sooner' | 'wait' (hostOffloadPlan; logged once per change)
};
const alertLastSentAt = new Map(); // kind → epoch ms

/**
 * Announce that storage needs a human (or that it recovered) through OpenVibe.Events.
 */
async function emitStorageEvent(event, kind, data, settings = getSettings()) {
    const cooldownKey = `${event}:${kind}`;
    const last = alertLastSentAt.get(cooldownKey) || 0;
    if (event === 'storage.alert' && Date.now() - last < settings.alertCooldownMs) return false;
    alertLastSentAt.set(cooldownKey, Date.now());
    if (event === 'storage.alert') {
        try { require('../placement/metrics-binding').alert(kind); } catch { /* */ }
    }
    const payload = { kind, ...data, at: new Date().toISOString() };
    (event === 'storage.alert' ? console.error : console.warn)(`[VodStorage] ${event} (${kind}): ${JSON.stringify(data)}`);
    // No database state changes here (the cooldown is in memory): the outbox row is the whole
    // commit, queued once for all consumers.
    // The alert fired once it passed the cooldown (counted, logged); the event is best effort, as before.
    try {
        const events = require('../events');
        await db.getDb().tx(async () => await events.record(event, null, payload));
        events.kick();
    } catch (err) { console.warn(`[VodStorage] ${event} not queued for Events:`, err.message); }
    return true;
}

async function runSweep() {
    if (sweepRunning) return { skipped: true, reason: 'already running' };
    sweepRunning = true;

    try {
        const settings = getSettings();
        if (!settings.enabled) return { skipped: true, reason: 'disabled' };
        if (!providerConfigured('b2')) return { skipped: true, reason: 'B2 not configured' };
        if (providerHealthy.b2 === false) return { skipped: true, reason: 'B2 unhealthy' };

        let migrated = 0, bytesFreed = 0, promoted = 0, demoted = 0, deferredPromotions = 0, promotionsBackedOff = 0, promotionsStopped;
        const errors = [];

        sweepState.startedAt = Date.now();
        const disk = diskUsage(config.vod.path);
        const underPressure = needsDrain(disk, settings);
        const critical = isCritical(disk, settings);
        const ghosts = await reconcileGhosts();
        // The host's measured answer (server/jobs/headroom.js; off unless MEDIA_HEADROOM_CMD): see hostOffloadPlan. A pass
        // can upload for an hour, so it is asked again (cached for MEDIA_HEADROOM_CACHE_S) before each move and promotion.
        const askHost = require('../jobs/headroom').ask;
        // Each VOD a defer holds back counts once per defer run: media_headroom_held_total{work="vod_offload"|"vod_r2_promotion"}.
        const heldByHost = (work, vods) => require('../jobs/headroom').held(work, vods.map((v) => v.id));
        let headroom = await askHost();
        const plan = hostOffloadPlan(headroom, underPressure);
        let offloadMode = plan.mode;
        const noteOffloadMode = (mode) => {
            if (mode === sweepState.offloadMode) return;
            if (mode === 'sooner') console.log(`[VodStorage] The host says offload: finished recordings older than ${settings.criticalMinAgeHours} h move to B2`);
            else if (mode === 'wait') console.warn(`[VodStorage] Routine offloads to B2 wait for headroom: ${headroom.reasons.join('; ') || 'defer'}`);
            else if (sweepState.offloadMode) console.log('[VodStorage] Offloads to B2 follow the usual policy again');
            sweepState.offloadMode = mode;
        };

        // 1) Cold offload to B2
        let candidates;
        let deferredOffloads = 0;
        if (underPressure) {
            const minAge = critical || plan.sooner ? `-${settings.criticalMinAgeHours} hours` : '-1 day';
            // Under pressure the bytes come first: the largest finished recordings, then the least recently watched.
            // It was never-watched first, then oldest-watched, size last: on 2026-10-24 the drain moved 2 MB uploads one
            // by one while a 6.3 GB recording watched once sat behind them, and the disk reached 0 GB free.
            candidates = await db.all(`
                SELECT id, file_path, file_size FROM vods
                WHERE ${OFFLOADABLE_WHERE}
                  AND created_at <= datetime('now', ?)
                ORDER BY COALESCE(file_size, 0) DESC, (last_accessed_at IS NOT NULL), last_accessed_at ASC, view_count ASC
                LIMIT 200
            `, [minAge]);
            // With nothing old enough to move the pass can do nothing; say so once per change, not every pass.
            if (candidates.length || ghosts || !sweepState.nothingEligible) {
                console.log(`[VodStorage] Disk at ${disk.usePct}%, ${(disk.available / GB).toFixed(1)} GB free (${critical ? 'CRITICAL' : 'pressure'}) — draining to ≤${settings.localLowWaterPct}% / ≥${settings.targetFreeGb} GB free`
                    + (ghosts ? `; quarantined ${ghosts} file-less VOD row(s)` : ''));
            }
        } else if (plan.sooner) {
            if (ghosts) console.log(`[VodStorage] Quarantined ${ghosts} file-less VOD row(s)`);
            // The host says offload: finished recordings leave after criticalMinAgeHours, largest first, whatever
            // their views (a watched one plays from B2, and R2 copies the popular ones), at most maxPerSweep a pass.
            candidates = await db.all(`
                SELECT id, file_path, file_size FROM vods
                WHERE ${OFFLOADABLE_WHERE}
                  AND created_at <= datetime('now', ?)
                ORDER BY COALESCE(file_size, 0) DESC, view_count ASC
                LIMIT ?
            `, [`-${settings.criticalMinAgeHours} hours`, settings.maxPerSweep]);
        } else {
            if (ghosts) console.log(`[VodStorage] Quarantined ${ghosts} file-less VOD row(s)`);
            candidates = await db.all(`
                SELECT id, file_path, file_size FROM vods
                WHERE ${OFFLOADABLE_WHERE}
                  AND created_at <= datetime('now', ?)
                  AND COALESCE(view_count, 0) <= ?
                  AND (last_accessed_at IS NULL OR last_accessed_at <= datetime('now', ?))
                ORDER BY view_count ASC, file_size DESC
                LIMIT ?
            `, [`-${settings.minAgeDays} days`, settings.maxViewsForCold, `-${settings.minLastAccessDays} days`, settings.maxPerSweep]);
            // The host says defer: routine uploads are batch work and wait for the next pass (counted, not lost).
            if (plan.wait) { deferredOffloads = candidates.length; heldByHost('vod_offload', candidates); candidates = []; }
        }
        noteOffloadMode(plan.mode);

        let skippedBackoff = 0, skippedHeld = 0, skippedWaiting = 0, quarantined = ghosts;
        for (let i = 0; i < candidates.length; i++) {
            const vod = candidates[i];
            if (underPressure && drainSatisfied(diskUsage(config.vod.path), settings)) break;
            // Asked again before each move: a defer that came while earlier ones uploaded holds the rest of a routine pass
            // (counted), and a pass chosen on 'offload' stops when the host no longer says it. The drain never waits.
            headroom = await askHost();
            if (!underPressure) {
                const now = hostOffloadPlan(headroom, false);
                if (now.wait || (plan.sooner && !now.sooner)) {
                    if (now.wait) { deferredOffloads += candidates.length - i; heldByHost('vod_offload', candidates.slice(i)); }
                    offloadMode = now.mode;
                    noteOffloadMode(now.mode);
                    break;
                }
            }
            const failedAt = offloadFailedAt.get(vod.id);
            if (failedAt && Date.now() - failedAt < OFFLOAD_RETRY_BACKOFF_MS) { skippedBackoff++; continue; }
            // Verify the file before spending an upload slot on it; a row whose file is
            // gone (legacy path, manual deletion) is quarantined, not retried forever.
            if (!fs.existsSync(localPathForVod(vod))) {
                const key = keyForVod(vod), reads = require('../placement/b2-reads');
                // A refusal or an unanswered check is never proof that a recording is gone.
                let head;
                try { head = await headObject('b2', key); }
                catch (err) {
                    if (reads.isDeferred(err)) skippedWaiting++;
                    else errors.push({ id: vod.id, error: err.message });
                    continue;
                }
                if (head) {
                    await _moved(vod.id, ['b2'], async () => await db.run("UPDATE vods SET storage_provider = 'b2', storage_key = ? WHERE id = ?", [key, vod.id]));
                } else {
                    await quarantineMissing(vod.id, `file not found at ${localPathForVod(vod)}`);
                    quarantined++;
                }
                continue;
            }
            // Under critical pressure the bytes come first: no rebuild before the upload. Without pressure one waits for it.
            // The rebuild is heavy work: while the host says defer it does not run (as while something records).
            const result = await moveToCold(vod.id, { layout: !critical, waitForIdle: !underPressure, remux: headroom.batch !== 'defer' });
            if (result.ok) {
                offloadFailedAt.delete(vod.id);
                if (!result.already) { migrated++; bytesFreed += result.bytes || 0; }
            } else if (result.held) {
                skippedHeld++;
            } else if (result.deferred) {
                skippedWaiting++;
                // A fragmented MP4 whose rebuild for seeking waits for the host's headroom: held by the defer like the rest.
                if (result.byHost) heldByHost('vod_offload', [vod]);
            } else {
                offloadFailedAt.set(vod.id, Date.now());
                errors.push({ id: vod.id, error: result.error });
            }
        }

        // Say what happened whenever it matters: the old sweep only logged on success, so
        // weeks of "draining" that freed nothing looked healthy in the journal.
        const diskAfter = diskUsage(config.vod.path);
        const verdict = assessDrain({ underPressure, candidates: candidates.length, migrated, disk: diskAfter }, settings);
        const nothingEligibleNews = verdict.nothingEligible && !sweepState.nothingEligible;
        if ((underPressure && (candidates.length || nothingEligibleNews)) || errors.length || quarantined || skippedHeld) {
            const freedMb = (bytesFreed / 1048576).toFixed(1);
            console.log(`[VodStorage] Offload pass: ${candidates.length} candidate(s), ${migrated} uploaded (${freedMb} MB freed), `
                + `${errors.length} failed, ${skippedBackoff} in retry back-off, ${quarantined} quarantined`
                + (skippedHeld ? `, ${skippedHeld} under a retention hold` : '')
                + (skippedWaiting ? `, ${skippedWaiting} waiting to be rebuilt for seeking first` : '')
                + (underPressure ? `, disk now ${diskAfter.usePct}%` : ''));
            for (const e of errors.slice(0, 5)) console.warn(`[VodStorage]   VOD ${e.id}: ${e.error}`);
            if (nothingEligibleNews) {
                console.warn(`[VodStorage] Disk is under pressure but nothing is eligible to offload (recordings under ${critical || plan.sooner ? `${settings.criticalMinAgeHours} hours` : 'a day'} old stay local); `
                    + `not logged again until that changes. Alerts only below ${settings.recorderWarnGb} GB free (VOD_DISK_WARN_GB).`);
            }
        }
        if (sweepState.nothingEligible && !verdict.nothingEligible && underPressure && candidates.length) {
            console.log(`[VodStorage] ${candidates.length} VOD(s) now eligible to offload`);
        }
        sweepState.nothingEligible = verdict.nothingEligible;

        // Stall detection: a pressure pass that freed nothing although it could have is the
        // failure mode that went unnoticed for weeks. Count them, and after a couple in a row
        // raise an alert; announce recovery once the drain works again (or has nothing to do).
        const stillNeedsDrain = underPressure && !drainSatisfied(diskAfter, settings);
        if (verdict.stalled) {
            sweepState.stalledPasses++;
            if (sweepState.stalledPasses >= settings.alertAfterStalledPasses) {
                sweepState.stalled = true;
                await emitStorageEvent('storage.alert', 'drain_stalled', {
                    disk_pct: diskAfter.usePct,
                    free_gb: Number((diskAfter.available / GB).toFixed(1)),
                    stalled_passes: sweepState.stalledPasses,
                    candidates: candidates.length,
                    errors: errors.slice(0, 3),
                    below_recorder_warn_gb: verdict.belowRecorderGuard,
                    hint: !candidates.length
                        ? `under ${settings.recorderWarnGb} GB free (VOD_DISK_WARN_GB) and nothing eligible to offload (stuck recordings? other services filling the disk?)`
                        : errors.length ? 'uploads failing — check B2 credentials/bucket and network' : 'all candidates in retry back-off',
                }, settings);
            }
        } else {
            if (sweepState.stalled) {
                await emitStorageEvent('storage.recovered', 'drain_recovered', {
                    disk_pct: diskAfter.usePct,
                    free_gb: Number((diskAfter.available / GB).toFixed(1)),
                    uploaded: migrated,
                }, settings);
            }
            sweepState.stalledPasses = 0;
            sweepState.stalled = false;
        }
        if (critical && stillNeedsDrain) {
            await emitStorageEvent('storage.alert', 'disk_critical', {
                disk_pct: diskAfter.usePct,
                free_gb: Number((diskAfter.available / GB).toFixed(1)),
                uploaded_this_pass: migrated,
                hint: 'recorder refuses new recordings below VOD_DISK_CRIT_GB; drain in progress',
            }, settings);
        }

        // 2) R2 promotion for popular VODs
        if (settings.r2Enabled && providerAvailable('r2')) {
            // The LIMIT takes the recordings still waiting out a refusal on top of the r2MaxPerSweep that may be tried,
            // and they are set aside here: counted within it, five waiting ones (the default limit) kept every other
            // popular recording from being tried until their back-off ended.
            const waiting = refusedWaiting();
            const found = await db.all(`
                SELECT id, view_count, last_accessed_at, storage_provider FROM vods
                WHERE COALESCE(storage_provider, 'local') IN ('local', 'b2')
                  AND COALESCE(is_recording, 0) = 0
                  AND COALESCE(visibility, 'public') <> 'private'
                  AND (COALESCE(view_count, 0) >= ? OR (storage_provider = 'b2' AND visibility = 'public'))
                  AND last_accessed_at IS NOT NULL
                  AND last_accessed_at >= datetime('now', ?)
                ORDER BY last_accessed_at DESC, id DESC
                LIMIT ?
            `, [settings.r2MinViews, `-${settings.r2RecentAccessDays} days`, settings.r2MaxPerSweep + waiting.size]);
            const popular = [];
            for (const vod of found) {
                if (waiting.has(vod.id)) promotionsBackedOff++;
                else if (popular.length < settings.r2MaxPerSweep) popular.push(vod);
            }
            let refusedInARow = 0, lastRefusal = null;
            for (let i = 0; i < popular.length; i++) {
                const vod = popular[i];
                // A promotion is batch work (an upload to B2 and R2, a rebuild for seeking first): it waits while the host
                // says defer, as the native objects' promotions do (objects/tiering.js). Demotions only delete, and still run.
                headroom = await askHost();
                if (headroom.batch === 'defer') { deferredPromotions = popular.length - i; heldByHost('vod_r2_promotion', popular.slice(i)); break; }
                const result = await promoteToR2(vod.id, { trigger: 'sweep',
                    reason: `${(vod.view_count || 0) >= settings.r2MinViews ? `view_count ${vod.view_count || 0} >= r2MinViews ${settings.r2MinViews}` : 'public and read from B2, which charges per download,'} and last accessed ${vod.last_accessed_at} (within r2RecentAccessDays ${settings.r2RecentAccessDays})` });
                if (result.ok && !result.already) { promoted++; bytesFreed += result.bytes || 0; }
                else if (result.held) skippedHeld++;
                else if (!result.ok && !result.deferred) errors.push({ id: vod.id, error: result.error });
                if (!result.refused) { refusedInARow = 0; lastRefusal = null; if (result.ok) promotionRefusedAt.delete(vod.id); continue; }
                promotionRefusedAt.set(vod.id, Date.now());
                refusedInARow = result.refused === lastRefusal ? refusedInARow + 1 : 1;
                lastRefusal = result.refused;
                if (refusedInARow >= R2_REFUSALS_TO_STOP) {
                    fastCopies.refused = { since: fastCopies.refused?.since || new Date().toISOString(), refusal: result.refused };
                    promotionsStopped = `R2 refused ${refusedInARow} copies in a row: ${result.refused}`;
                    console.error(`[VodStorage] R2 promotions stopped for this round: ${promotionsStopped}; each refused recording waits ${R2_REFUSAL_BACKOFF_MS / 3600e3} h`);
                    break;
                }
            }

            // 3) R2 demotion for stale VODs, and at once for private ones: R2's price buys free downloads for everybody.
            // Least recently tried first (every try is a media_tier_decisions row): a VOD whose demotion was refused or
            // deferred goes to the back, so a few that cannot be demoted never keep the rest in R2.
            const stale = await db.all(`
                SELECT id, last_accessed_at, visibility FROM vods
                WHERE storage_provider = 'r2'
                  AND (last_accessed_at IS NULL OR last_accessed_at <= datetime('now', ?) OR visibility = 'private')
                ORDER BY COALESCE((SELECT MAX(d.id) FROM media_tier_decisions d WHERE d.vod_id = vods.id AND d.action = 'demote'), 0) ASC, id ASC
                LIMIT ${R2_DEMOTE_PER_SWEEP}
            `, [`-${settings.r2MaxIdleDays} days`]);
            for (const vod of stale) {
                const result = await demoteFromR2(vod.id, { trigger: 'sweep',
                    reason: vod.visibility === 'private' ? 'private: nobody but its owner downloads it' : `last accessed ${vod.last_accessed_at || 'never'} (idle longer than r2MaxIdleDays ${settings.r2MaxIdleDays})` });
                if (result.ok && !result.already) demoted++;
            }
        }

        // 4) Native v2 objects (server/objects/tiering.js): their own policy (media.object_tier) and activation
        // gate, after the VODs; not while the disk still needs a drain (a promotion frees no local space).
        const objectsResult = stillNeedsDrain ? { skipped: true, reason: 'disk pressure: the drain goes first' }
            : await require('../objects/tiering').runSweep({ trigger: 'sweep' }).catch((err) => ({ error: err.message }));

        const summary = {
            checked: candidates.length,
            migrated,
            promoted,
            demoted,
            bytesFreed,
            underPressure,
            critical,
            stillNeedsDrain,
            // Uploads this pass left for a rebuild for seeking (moveToCold { deferred }); /me/ops shows them as waiting.
            skippedWaiting,
            skippedBackoff,
            skippedHeld,
            quarantined,
            offloadMode,
            deferredOffloads,
            deferredPromotions,
            promotionsBackedOff,
            promotionsStopped,
            headroom: headroom.gate === 'on' ? { batch: headroom.batch, storage: headroom.storage, reasons: headroom.reasons } : undefined,
            diskPct: diskAfter.usePct,
            freeGb: Number((diskAfter.available / GB).toFixed(1)),
            errors: errors.length ? errors : undefined,
            objects: objectsResult,
            timestamp: new Date().toISOString(),
        };
        sweepState.lastRunAt = Date.now();
        sweepState.lastResult = summary;
        sweepState.lastFailure = null;
        if (migrated || promoted || demoted) {
            console.log(`[VodStorage] Sweep: ${migrated} migrated to B2, ${promoted} promoted to R2, ${demoted} demoted R2 to B2, ${(bytesFreed / 1048576).toFixed(1)} MB freed locally`);
        }
        return summary;
    } catch (err) {
        console.error('[VodStorage] Sweep error:', err.message);
        sweepState.lastFailure = { at: Date.now() };
        return { error: err.message };
    } finally {
        sweepRunning = false;
        sweepState.startedAt = null;
    }
}

// ── Health + lifecycle ───────────────────────────────────────

async function checkProviders() {
    if (!providerConfigured('b2') && !providerConfigured('r2')) {
        providerHealthy.b2 = false;
        providerHealthy.r2 = false;
        console.log('[VodStorage] No object-storage providers configured — local-only mode');
        return { ...providerHealthy };
    }
    loadSdk();
    for (const name of REMOTE_PROVIDERS) {
        if (!providerConfigured(name)) { providerHealthy[name] = false; continue; }
        try {
            await headBucket(name);
            providerHealthy[name] = true;
        } catch (err) {
            // R2 bucket may not exist yet — try to create it
            if (name === 'r2') {
                try {
                    await clientFor(name).send(new S3.CreateBucketCommand({ Bucket: PROVIDER_ENV[name].bucket }));
                    providerHealthy[name] = true;
                    console.log('[VodStorage] Created R2 bucket:', PROVIDER_ENV[name].bucket);
                    continue;
                } catch (createErr) {
                    console.warn('[VodStorage] R2 bucket create failed:', createErr.message);
                }
            }
            providerHealthy[name] = false;
            console.warn(`[VodStorage] Provider ${name} unavailable:`, err.message);
        }
    }
    console.log(`[VodStorage] Providers — b2: ${providerHealthy.b2 ? 'ok' : 'unavailable'}, r2: ${providerHealthy.r2 ? 'ok' : 'unavailable'}`);
    return { ...providerHealthy };
}

// The sweep is a self-rescheduling chain, not a fixed interval: after a pass that
// left the disk still needing a drain it comes back in pressureRetryMs, otherwise in
// sweepIntervalMs. A sweep that overran its deadline is reported by the watchdog
// (the upload abort in uploadFile is what actually frees it).
const SWEEP_WATCHDOG_MS = 3 * 60 * 60 * 1000;

function scheduleNext(delayMs) {
    if (sweepTimer) { clearTimeout(sweepTimer); sweepTimer = null; }
    sweepState.nextRunAt = Date.now() + delayMs;
    sweepTimer = setTimeout(async () => {
        sweepTimer = null;
        let result = null;
        try {
            result = await runSweep();
        } catch (err) {
            console.error('[VodStorage] Sweep failed:', err.message);
        }
        if (result && result.skipped && result.reason === 'already running'
            && sweepState.startedAt && Date.now() - sweepState.startedAt > SWEEP_WATCHDOG_MS) {
            console.error(`[VodStorage] Watchdog: a sweep has been running for ${Math.round((Date.now() - sweepState.startedAt) / 60000)} min — an upload is probably hung`);
        }
        scheduleNext(planNextDelayMs(result, getSettings()));
    }, delayMs);
    if (sweepTimer.unref) sweepTimer.unref();
}

// A new policy revision restarts a running sweep with it (as PUT /tiers/settings always did).
tierConfig.setOnApplied(() => { if (sweepTimer) { stop(); start(); } });

function start() {
    stop();
    const settings = getSettings();
    if (!settings.enabled) {
        console.log('[VodStorage] Disabled — not starting sweep timer');
        return;
    }
    console.log(`[VodStorage] Starting sweep (every ${(settings.sweepIntervalMs / 60000).toFixed(0)} min, every ${(settings.pressureRetryMs / 60000).toFixed(0)} min while draining)`);
    scheduleNext(30_000);
}

function stop() {
    if (sweepTimer) { clearTimeout(sweepTimer); sweepTimer = null; }
    sweepState.nextRunAt = null;
}

// ── Status ───────────────────────────────────────────────────

// The cost table is the revisioned config `media.cost_tiers` (server/placement/cost-tiers.js).
// Read through this helper so a price change is one revision, not a code change. The legacy
// `CLOUD_PRICING` shape is kept as a derivation for the admin /metrics endpoint.
function _readPricing() {
    try {
        const s = require('../placement/cost-tiers').settings();
        return {
            b2: { storagePerGbMonth: s.b2.storagePerGbMonth, egressPerGb: s.b2.egressPerGb, freeGb: s.b2.freeGb, egressNote: `First ${s.b2.egressFreeMultiplier}× storage free/month, then $${s.b2.egressPerGb}/GB` },
            r2: { storagePerGbMonth: s.r2.standard.storagePerGbMonth, egressPerGb: s.r2.standard.egressPerGb, freeGb: s.r2.standard.freeGb, egressNote: 'Egress is free' },
            local: { storagePerGbMonth: 0, egressPerGb: 0, freeGb: 0, egressNote: 'Prepaid bandwidth on the Media host' },
        };
    } catch {
        // Fallback for the rare path where the cost-tiers config has not loaded yet (tests, drills).
        return {
            b2: { storagePerGbMonth: 0.00695, egressPerGb: 0.01, freeGb: 10, egressNote: 'First 3× storage free/month, then $0.01/GB' },
            r2: { storagePerGbMonth: 0.015, egressPerGb: 0, freeGb: 10, egressNote: 'Egress is free' },
            local: { storagePerGbMonth: 0, egressPerGb: 0, freeGb: 0, egressNote: 'Prepaid bandwidth on the Media host' },
        };
    }
}

let _bucketUsageCache = null;

/**
 * Scan each configured object-store bucket for real usage (object count + bytes,
 * broken down by top-level prefix). Cached for 10 min — a full ListObjectsV2 walk
 * is expensive. `force` bypasses the cache.
 */
async function getBucketUsage(force = false) {
    if (!force && _bucketUsageCache && (Date.now() - _bucketUsageCache.at) < 10 * 60 * 1000) {
        return _bucketUsageCache.data;
    }
    loadSdk();
    const out = {};
    for (const provider of REMOTE_PROVIDERS) {
        if (!providerConfigured(provider)) { out[provider] = { configured: false }; continue; }
        const client = clientFor(provider);
        let objects = 0, bytes = 0, token;
        const prefixes = {};
        try {
            do {
                const r = await client.send(new S3.ListObjectsV2Command({
                    Bucket: PROVIDER_ENV[provider].bucket, ContinuationToken: token, MaxKeys: 1000,
                }));
                for (const o of (r.Contents || [])) {
                    const size = Number(o.Size || 0);
                    objects++; bytes += size;
                    const top = (o.Key.includes('/') ? o.Key.split('/')[0] : '(root)');
                    if (!prefixes[top]) prefixes[top] = { objects: 0, bytes: 0 };
                    prefixes[top].objects++; prefixes[top].bytes += size;
                }
                token = r.IsTruncated ? r.NextContinuationToken : null;
            } while (token);
            out[provider] = { configured: true, bucket: PROVIDER_ENV[provider].bucket, objects, bytes, prefixes };
        } catch (err) {
            out[provider] = { configured: true, bucket: PROVIDER_ENV[provider].bucket, error: err.message };
        }
    }
    _bucketUsageCache = { at: Date.now(), data: out };
    return out;
}

/**
 * Estimate monthly storage cost from bucket usage using list prices. A bucket that is not configured costs nothing;
 * one whose scan failed (or has no usage) is not known, so neither is the total: totalStorageMonthly is null and
 * `unknown` names those buckets, never a partial sum shown as the month.
 */
function estimateCloudCosts(usage) {
    const pricing = _readPricing();
    const costs = { pricing };
    let totalStorage = 0;
    const unknown = [];
    for (const provider of REMOTE_PROVIDERS) {
        const u = usage?.[provider];
        const price = pricing[provider];
        if (u && u.configured === false) { costs[provider] = null; continue; }
        if (!u || u.error || typeof u.bytes !== 'number' || !Number.isFinite(u.bytes) || u.bytes < 0) { costs[provider] = null; unknown.push(provider); continue; }
        const gb = u.bytes / 1e9;
        const billableGb = Math.max(0, gb - price.freeGb);
        const storageMonthly = billableGb * price.storagePerGbMonth;
        totalStorage += storageMonthly;
        costs[provider] = {
            gb,
            objects: u.objects,
            storagePerGbMonth: price.storagePerGbMonth,
            storageMonthly,
            egressPerGb: price.egressPerGb,
            egressNote: price.egressNote,
        };
    }
    costs.totalStorageMonthly = unknown.length ? null : totalStorage;
    costs.unknown = unknown;
    return costs;
}

/**
 * Sanitized bucket configuration + a cheap live HeadBucket reachability probe
 * per provider. NEVER includes credentials (endpoint/bucket/region only).
 */
async function bucketStatus() {
    const out = {};
    for (const name of REMOTE_PROVIDERS) {
        const p = PROVIDER_ENV[name];
        const configured = providerConfigured(name);
        const entry = {
            configured,
            endpoint: p.endpoint || null,
            bucket: p.bucket || null,
            region: p.region || null,
            healthy: providerHealthy[name] !== false,   // last known state
            reachable: false,                            // live probe below
        };
        if (configured) {
            try {
                await headBucket(name);
                entry.reachable = true;
                providerHealthy[name] = true;
            } catch (err) {
                entry.error = err.name === 'ProbeStopped' ? err.message : (err.name || err.message);
                providerHealthy[name] = false;
                entry.healthy = false;
            }
        }
        out[name] = entry;
    }
    return out;
}

/**
 * One HeadBucket in the provider's probe pool, given up after PROBE_MS: the error then says why in words, whether it
 * waited for a free connection or the provider did not answer.
 */
async function headBucket(name) {
    loadSdk();
    const stop = new AbortController();
    let why = null;
    const timer = setTimeout(() => {
        why = poolState(name, 'probe').waiting ? 'waiting for a free connection' : `no answer in ${PROBE_MS / 1000} s`;
        stop.abort();
    }, PROBE_MS);
    try { await clientFor(name, 'probe').send(new S3.HeadBucketCommand({ Bucket: PROVIDER_ENV[name].bucket }), { abortSignal: stop.signal }); }
    catch (err) { throw why ? Object.assign(new Error(why), { name: 'ProbeStopped' }) : err; }
    finally { clearTimeout(timer); }
}

/** Live HeadBucket probe of one configured provider (readiness); throws when unreachable. */
async function probeProvider(name) {
    if (!providerConfigured(name)) throw new Error(`${name} is not configured`);
    try {
        await headBucket(name);
        providerHealthy[name] = true;
        return true;
    } catch (err) {
        providerHealthy[name] = false;
        throw new Error(err.name === 'ProbeStopped' ? `${name} HeadBucket: ${err.message}` : `${name} HeadBucket failed: ${err.name || 'error'}`);
    }
}

/** The ids of the VODs whose last promotion R2 refused within R2_REFUSAL_BACKOFF_MS; the ones past it are forgotten. */
function refusedWaiting() {
    const now = Date.now();
    for (const [id, at] of promotionRefusedAt) if (now - at >= R2_REFUSAL_BACKOFF_MS) promotionRefusedAt.delete(id);
    return new Set(promotionRefusedAt.keys());
}

/** /api/ready's fast_copies: degraded once a round stopped on R2 refusing the copies, until a copy or a probe passes. */
function fastCopiesReady() {
    const detail = { refused_recordings_waiting: refusedWaiting().size };
    if (fastCopies.refused) return { ok: false, error: 'fast copies: refused by the store', detail: { ...detail, ...fastCopies.refused } };
    return { ok: true, detail };
}

/**
 * The readiness check of a remote tier: the probe, then the pool uploads and HEADs use. A provider that answers while
 * requests wait for one of those sockets is said to be so, in words; every pool is in the detail.
 */
async function readyProbe(name) {
    await module.exports.probeProvider(name);
    const pools = connections(name);
    if (pools.main.waiting) {
        return { ok: false, error: `${name} answers, but ${pools.main.waiting} request(s) are waiting for a free connection (${pools.main.in_use} of ${pools.main.max} in use)`, detail: pools };
    }
    return { ok: true, detail: pools };
}

/**
 * The sweep's state alone, without the local directory walk getStatus() makes (the operator views,
 * server/me/ops.js, read it on every page load).
 */
function sweepInfo() {
    const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
    return {
        running: sweepRunning,
        startedAt: iso(sweepState.startedAt),
        lastRunAt: iso(sweepState.lastRunAt),
        nextRunAt: iso(sweepState.nextRunAt),
        lastResult: sweepState.lastResult,
        stalled: sweepState.stalled,
        stalledPasses: sweepState.stalledPasses,
        // false once the B2 check failed: runSweep then skips every pass ('B2 unhealthy') until it answers again
        b2Healthy: providerHealthy.b2 !== false,
        // a pass that threw after the last one that finished: lastResult is then older than what the sweep does now
        lastFailure: sweepState.lastFailure ? { at: iso(sweepState.lastFailure.at) } : null,
    };
}

async function getStatus() {
    const settings = getSettings();
    const localDisk = diskUsage(config.vod.path);
    const localStats = dirStats(config.vod.path);

    const counts = await db.get(`
        SELECT
            SUM(CASE WHEN COALESCE(storage_provider, 'local') = 'local' THEN 1 ELSE 0 END) as "localCount",
            SUM(CASE WHEN storage_provider = 'b2' THEN 1 ELSE 0 END) as "b2Count",
            SUM(CASE WHEN storage_provider = 'r2' THEN 1 ELSE 0 END) as "r2Count",
            SUM(CASE WHEN COALESCE(storage_provider, 'local') = 'local' THEN file_size ELSE 0 END)::bigint as "localBytes",
            SUM(CASE WHEN storage_provider = 'b2' THEN file_size ELSE 0 END)::bigint as "b2Bytes",
            SUM(CASE WHEN storage_provider = 'r2' THEN file_size ELSE 0 END)::bigint as "r2Bytes"
    FROM vods
    `) || {};

    let clipCounts = {};
    try {
        clipCounts = await db.get(`
            SELECT
                SUM(CASE WHEN COALESCE(storage_provider, 'local') = 'local' THEN 1 ELSE 0 END) as "localCount",
                SUM(CASE WHEN storage_provider = 'b2' THEN 1 ELSE 0 END) as "b2Count",
                SUM(CASE WHEN storage_provider = 'r2' THEN 1 ELSE 0 END) as "r2Count"
            FROM clips
        `) || {};
    } catch { clipCounts = {}; }

    return {
        settings,
        engine: 'local+b2+r2',
        providers: {
            b2: { configured: providerConfigured('b2'), healthy: providerHealthy.b2 !== false, bucket: PROVIDER_ENV.b2.bucket },
            r2: { configured: providerConfigured('r2'), healthy: providerHealthy.r2 !== false, bucket: PROVIDER_ENV.r2.bucket },
        },
        local: { disk: localDisk, vods: { bytes: localStats.bytes, files: localStats.files } },
        tiers: {
            local: { count: counts.localCount || 0, bytes: counts.localBytes || 0 },
            b2: { count: counts.b2Count || 0, bytes: counts.b2Bytes || 0 },
            r2: { count: counts.r2Count || 0, bytes: counts.r2Bytes || 0 },
        },
        clipTiers: {
            local: { count: clipCounts.localCount || 0 },
            b2: { count: clipCounts.b2Count || 0 },
            r2: { count: clipCounts.r2Count || 0 },
        },
        sweepRunning,
        sweep: {
            running: sweepRunning,
            startedAt: sweepState.startedAt ? new Date(sweepState.startedAt).toISOString() : null,
            lastRunAt: sweepState.lastRunAt ? new Date(sweepState.lastRunAt).toISOString() : null,
            nextRunAt: sweepState.nextRunAt ? new Date(sweepState.nextRunAt).toISOString() : null,
            lastResult: sweepState.lastResult,
            stalled: sweepState.stalled,
            stalledPasses: sweepState.stalledPasses,
            needsDrain: needsDrain(localDisk, settings),
            critical: isCritical(localDisk, settings),
        },
    };
}

module.exports = {
    cleanupStaleDownloads,
    expectedRemotes,
    emitStorageEvent,
    DEFAULTS,
    REMOTE_PROVIDERS,
    OFFLOADABLE_WHERE,
    needsDrain,
    drainSatisfied,
    isCritical,
    assessDrain,
    hostOffloadPlan,
    planNextDelayMs,
    uploadTimeoutMs,
    providerOf,
    isRemote,
    providerConfigured,
    providerAvailable,
    bucketFor,
    clientFor,
    endpointFor,
    headObject,
    uploadFile,
    copyBetweenProviders,
    sha256Object,
    listObjects,
    listMultipartUploads,
    keyForVod,
    localPathForVod,
    resolvePlayback,
    resolveMediaSource,
    moveToCold,
    moveToHot,
    promoteToR2,
    demoteFromR2,
    r2Policy,
    recordTierDecision,
    deleteVodObjects,
    _setDeleteRetryDelays,
    deleteObject,
    presignGet,
    runSweep,
    reconcileGhosts,
    quarantineMissing,
    checkProviders,
    start,
    stop,
    getStatus,
    sweepInfo,
    bucketStatus,
    probeProvider,
    readyProbe,
    fastCopiesReady,
    connections,
    guardBody,
    getBucketUsage,
    estimateCloudCosts,
    getSettings,
    setSettings,
    settingSource,
    tierConfig,
    diskUsage,
    dirStats,
    expectedR2Checksum,
    r2HoldsB2Bytes,
    r2MatchesB2,
    r2ReceiptForB2,
};

// ── CLI: node server/vod/vod-storage.js <check|drain [pct]> ──
if (require.main === module) {
    (async () => {
        const cmd = process.argv[2];
        if (cmd === 'check') {
            await checkProviders();
            console.log(JSON.stringify((await getStatus()).tiers, null, 2));
            process.exit(0);
        }
        if (cmd === 'drain') {
            await checkProviders();
            const target = Number(process.argv[3] || getSetting('localLowWaterPct'));
            console.log(`[VodStorage] CLI drain to ${target}% disk usage`);
            for (let round = 0; round < 50; round++) {
                const disk = diskUsage(config.vod.path);
                console.log(`[VodStorage] Disk at ${disk.usePct}%`);
                if (disk.usePct <= target) break;
                const eligible = await db.all(`
                    SELECT id FROM vods
                    WHERE COALESCE(storage_provider, 'local') = 'local'
                      AND COALESCE(is_recording, 0) = 0
                      AND created_at <= datetime('now', '-1 day')
                    ORDER BY (last_accessed_at IS NOT NULL), last_accessed_at ASC, view_count ASC, file_size DESC
                    LIMIT 10
                `);
                if (!eligible.length) { console.log('[VodStorage] Nothing left to drain'); break; }
                for (const vod of eligible) {
                    const r = await moveToCold(vod.id, { layout: false });   // an emergency drain, in its own process
                    if (!r.ok) console.warn(`  VOD ${vod.id}: ${r.error || (r.deferred ? 'deferred until ' + (r.retry_at || 'a later pass') : 'move failed')}`);
                }
            }
            process.exit(0);
        }
        console.log('Usage: node server/vod/vod-storage.js <check|drain [targetPct]>');
        process.exit(1);
    })().catch(err => { console.error(err); process.exit(1); });
}
