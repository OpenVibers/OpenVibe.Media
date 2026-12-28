/**
 * OpenVibe.Media — object reconciliation (docs/object-model.md#reconciliation)
 *
 * Compares the object model with the bytes. Read-only by default: it checks
 * local files and the database and reports. With verify=true it also HEADs
 * every B2/R2 location (through the storage engine's S3 client, or an injected
 * `head` for tests) and writes what it learned back to media_locations
 * (state present/missing/corrupt, size, verified_at). Never deletes anything.
 *
 * Detects:
 *   no_canonical_location           ready object with no row for its canonical copy (a virtual clip needs none)
 *   canonical_missing_replica_present canonical copy gone/corrupt while another copy is present
 *   no_present_copy                 ready object with no present copy anywhere
 *   missing_local_file              ready object's local location whose file is not on disk
 *   remote_missing                  ready object's B2/R2 location whose HEAD says 404 (verify)
 *   size_mismatch / hash_mismatch   bytes differ from the object's size / sha256
 *   stale_copy                      ready object's present copy whose recorded checksum is not the object's
 *                                   sha256 (older bytes, e.g. a B2/R2 copy left from before a picture turn);
 *                                   it counts as no copy for the canonical and no_present_copy checks. Only
 *                                   reported: never rewritten or deleted here
 *   orphan_location                 location rows whose object does not exist
 *   deleted_publicly_reachable      deleted object still served (legacy row, or a thumbnail of it)
 *   missing_projection              inherited rows with no object yet (investigate the write path)
 *   incomplete_multipart            multipart sessions still open past their expiry (the hourly purge
 *                                   removes their parts; one listed here means the purge is not running)
 */
'use strict';

const fs = require('fs');
const crypto = require('crypto');
const db = require('../db/database');
const model = require('./model');
const { checksumContradicts } = require('./readiness');

const MB = 1024 * 1024;
const ISSUES = ['no_canonical_location', 'canonical_missing_replica_present', 'no_present_copy', 'missing_local_file', 'remote_missing',
    'size_mismatch', 'hash_mismatch', 'stale_copy', 'orphan_location', 'deleted_publicly_reachable', 'missing_projection', 'incomplete_multipart'];

/** Real provider: undefined when the provider is not configured here (cannot verify), null on 404. A copy recorded in
 *  another bucket than the configured one is not looked at either: a HEAD of the configured bucket says nothing of it. */
async function defaultHead(provider, key, bucket = null) {
    const vs = require('../vod/vod-storage');
    if (!vs.providerConfigured(provider)) return undefined;
    if (bucket && bucket !== vs.bucketFor(provider)) return undefined;
    return await vs.headObject(provider, key);
}

/**
 * A remote copy is judged here and in scheduled verification alike. A new upload
 * uses its store SHA-256 receipt. A one-time audited legacy copy uses its saved
 * object revision, with a store checksum as an additional check when available.
 */
// Where each remote's HEAD (vod-storage headObject) names the SHA-256 its upload receipt is held to.
const RECEIPT_FIELD = { b2: 'metadataSha256', r2: 'checksumSha256' };
function providerChecksumVerdict(loc, h) {
    const field = RECEIPT_FIELD[loc.provider];
    if (!field) return null;
    if (!loc.provider_checksum) return 'unknown';
    // A legacy full read proves the bytes once; the same object revision is
    // subsequently checked by HEAD. Its S3 checksum may be absent or composite.
    if (loc.provider_etag) {
        if (!h?.etag) return 'unknown';
        if (h.etag !== loc.provider_etag) return 'mismatch';
        const sha = String(loc.provider_checksum).toLowerCase();
        if (loc.checksum && /^[a-f0-9]{64}$/i.test(loc.checksum) && loc.checksum.toLowerCase() !== sha) return 'mismatch';
        if (loc.provider === 'b2' && h.metadataSha256 && h.metadataSha256.toLowerCase() !== sha) return 'mismatch';
        if (loc.provider === 'r2' && /^[A-Za-z0-9+/]{43}=$/.test(h.checksumSha256 || '')
            && Buffer.from(h.checksumSha256, 'base64').toString('hex') !== sha) return 'mismatch';
        return 'match';
    }
    const seen = h?.[field];
    if (!seen) return 'unknown';
    return seen === loc.provider_checksum ? 'match' : 'mismatch';
}

function sha256File(p) {
    return new Promise((resolve, reject) => {
        const h = crypto.createHash('sha256');
        const s = fs.createReadStream(p);
        s.on('data', d => h.update(d));
        s.on('end', () => resolve(h.digest('hex')));
        s.on('error', reject);
    });
}

// Which inherited row serves a projected object, and is it reachable without credentials?
const PROJECTIONS = [
    { table: 'vods', open: (r) => (r.visibility || (r.is_public ? 'public' : 'private')) !== 'private' && !r.clips_only },
    { table: 'clips', open: (r) => (r.visibility || (r.is_public ? 'public' : 'private')) !== 'private' },
    { table: 'files', open: () => true },
];

async function reconcile({ verify = false, hash = false, head = defaultHead, hashMaxBytes = 512 * MB, appId = null, listLimit = 200 } = {}) {
    const report = {
        generated_at: new Date().toISOString(),
        mode: { verify: !!verify, hash: !!hash, app_id: appId },
        counts: { objects: 0, locations: 0, local_checked: 0, remote_checked: 0, remote_unverified: 0, remote_unverifiable: 0, locations_updated: 0 },
        issues: Object.fromEntries(ISSUES.map(k => [k, { count: 0, items: [] }])),
    };
    const issue = (k, item) => { const i = report.issues[k]; i.count++; if (i.items.length < listLimit) i.items.push(item); };

    const objects = await db.all(`SELECT * FROM media_objects${appId ? ' WHERE app_id = ?' : ''}`, appId ? [appId] : []);
    const byId = new Map(objects.map(o => [o.id, o]));
    const locations = appId
        ? await db.all('SELECT l.* FROM media_locations l LEFT JOIN media_objects o ON o.id = l.object_id WHERE o.app_id = ? OR o.id IS NULL', [appId])
        : await db.all('SELECT * FROM media_locations');
    report.counts.objects = objects.length;
    report.counts.locations = locations.length;

    const effective = new Map();   // location id → state after this run's checks
    const stale = new Set();       // location ids whose recorded checksum contradicts the object's sha256
    const proven = new Set();      // local location ids whose bytes this run hashed to the object's sha256
    const byObject = new Map();
    const write = async (loc, state, size) => {
        if (!verify) return;
        await model.setLocationState(loc.id, { state, size_bytes: size });
        report.counts.locations_updated++;
    };
    // A remote verdict judges the key and receipt read before the HEAD: written only if the row still holds them.
    // A copy that replaced it meanwhile was not looked at, so this run has no verdict on it (unverifiable).
    const writeRemote = async (loc, state, size) => {
        if (!await model.setLocationVerdict(loc, { state, size_bytes: size })) {
            report.counts.remote_checked--; report.counts.remote_unverifiable++; effective.set(loc.id, loc.state);
            return false;
        }
        report.counts.locations_updated++;
        effective.set(loc.id, state);
        return true;
    };

    for (const loc of locations) {
        const obj = byId.get(loc.object_id);
        if (!obj) { issue('orphan_location', { location_id: loc.id, object_id: loc.object_id, provider: loc.provider }); continue; }
        if (!byObject.has(obj.id)) byObject.set(obj.id, []);
        byObject.get(obj.id).push(loc);
        // Missing bytes are an issue for ready objects; a recording or upload may not have written yet.
        const live = obj.lifecycle_status === 'ready';
        const expected = Number(obj.size_bytes) || 0;
        const sizeMatters = obj.lifecycle_status === 'ready' && expected > 0;

        if (loc.provider === 'local') {
            report.counts.local_checked++;
            let st = null;
            try { const s = fs.statSync(loc.key); if (s.isFile()) st = s; } catch { /* missing */ }
            if (!st) {
                effective.set(loc.id, 'missing');
                if (live) issue('missing_local_file', { object_id: obj.id, kind: obj.kind, legacy_ref: obj.legacy_ref, path: loc.key });
                await write(loc, 'missing', null);
                continue;
            }
            let state = 'present';
            if (sizeMatters && st.size !== expected) {
                issue('size_mismatch', { object_id: obj.id, provider: 'local', expected, actual: st.size, legacy_ref: obj.legacy_ref });
            }
            if (hash && obj.content_hash && st.size <= hashMaxBytes) {
                const actual = await sha256File(loc.key).catch(() => null);
                if (actual && actual !== obj.content_hash) {
                    state = 'corrupt';
                    issue('hash_mismatch', { object_id: obj.id, provider: 'local', expected: obj.content_hash, actual });
                } else if (actual) {
                    proven.add(loc.id);
                    // Proven bytes: with --verify the copy records the object's sha256 instead of an older checksum.
                    if (verify) await model.recordCopyChecksum(loc, actual);
                }
            }
            effective.set(loc.id, state);
            await write(loc, state, st.size);
            continue;
        }

        // b2 / r2
        if (!verify) {
            effective.set(loc.id, loc.state);
            if (loc.state === 'pending') report.counts.remote_unverified++;
            continue;
        }
        let h;
        try { h = await head(loc.provider, loc.key, loc.bucket); } catch { h = undefined; report.counts.remote_unverifiable++; effective.set(loc.id, loc.state); continue; }
        if (h === undefined) { report.counts.remote_unverifiable++; effective.set(loc.id, loc.state); continue; }
        if (h && !(sizeMatters && Number(h.size) !== expected) && providerChecksumVerdict(loc, h) === 'unknown') {
            // Same size, but no SHA-256 to hold against the recorded receipt: no verdict, the last one stands. The
            // size the store holds is measured all the same (what it bills), so a copy no audit can read is not unsized.
            if (await model.setLocationSize(loc, Number(h.size))) report.counts.locations_updated++;
            report.counts.remote_unverifiable++; effective.set(loc.id, loc.state); continue;
        }
        report.counts.remote_checked++;
        if (!h) {
            if (!await writeRemote(loc, 'missing', null)) continue;
            if (live) issue('remote_missing', { object_id: obj.id, provider: loc.provider, key: loc.key, legacy_ref: obj.legacy_ref });
            continue;
        }
        let state = 'present';
        let found = null;
        if (sizeMatters && Number(h.size) !== expected) {
            state = 'corrupt';
            found = ['size_mismatch', { object_id: obj.id, provider: loc.provider, expected, actual: Number(h.size), legacy_ref: obj.legacy_ref }];
        } else if (providerChecksumVerdict(loc, h) === 'mismatch') {
            state = 'corrupt';
            found = ['hash_mismatch', { object_id: obj.id, provider: loc.provider, expected: loc.provider_etag || loc.provider_checksum,
                actual: loc.provider_etag ? h.etag : h[RECEIPT_FIELD[loc.provider]],
                kind: loc.provider_etag ? `${loc.provider}_revision` : `${loc.provider}_store_sha256` }];
        }
        if (!await writeRemote(loc, state, Number(h.size))) continue;
        if (found) issue(...found);
    }

    // A present copy of a ready object that records other bytes than the object's is stale (unless this run hashed it).
    for (const loc of locations) {
        const obj = byId.get(loc.object_id);
        if (!obj || obj.lifecycle_status !== 'ready' || effective.get(loc.id) !== 'present' || proven.has(loc.id)) continue;
        if (!checksumContradicts(obj, loc)) continue;
        stale.add(loc.id);
        issue('stale_copy', { object_id: obj.id, provider: loc.provider, key: loc.key, recorded: loc.checksum, expected: obj.content_hash,
            canonical: loc.provider === obj.canonical_provider, legacy_ref: obj.legacy_ref });
    }
    const gone = (l) => ['missing', 'corrupt'].includes(effective.get(l.id)) || stale.has(l.id);

    // Per object: is the canonical copy there, and is any copy there at all?
    for (const obj of objects) {
        if (obj.lifecycle_status !== 'ready') continue;
        // A virtual clip (F3.5/F3.6) plays its window of the recording's timeline: no location of its own is needed, as
        // readiness and the verify job already read it. Eleven ready ones were listed as no_canonical_location.
        if (model.parseJson(obj.metadata, {}).virtual) continue;
        const locs = byObject.get(obj.id) || [];
        const canon = obj.canonical_provider ? locs.find(l => l.provider === obj.canonical_provider) : null;
        const present = locs.filter(l => effective.get(l.id) === 'present' && !stale.has(l.id));
        if (!canon) {
            issue('no_canonical_location', { object_id: obj.id, kind: obj.kind, canonical_provider: obj.canonical_provider, legacy_ref: obj.legacy_ref });
        } else if (gone(canon)) {
            if (present.length) issue('canonical_missing_replica_present', { object_id: obj.id, canonical: canon.provider, present: present.map(l => l.provider), legacy_ref: obj.legacy_ref });
        }
        const knownGone = locs.length && locs.every(gone);
        if (knownGone) issue('no_present_copy', { object_id: obj.id, kind: obj.kind, legacy_ref: obj.legacy_ref });
    }

    // Deleted objects that the inherited routes still serve.
    for (const p of PROJECTIONS) {
        const rows = await db.all(`SELECT t.* FROM ${p.table} t JOIN media_objects o ON o.id = t.object_id WHERE o.lifecycle_status = 'deleted'${appId ? ' AND o.app_id = ?' : ''}`, appId ? [appId] : []);
        for (const r of rows) if (p.open(r)) issue('deleted_publicly_reachable', { object_id: r.object_id, table: p.table, id: r.id ?? r.key, reason: 'the inherited row still serves it' });
    }
    // …and derivatives (thumbnails) of deleted objects that are still served by name.
    const orphanThumbs = await db.all(`SELECT d.* FROM media_variants v JOIN media_objects p ON p.id = v.object_id JOIN media_objects d ON d.id = v.derived_object_id
                                 WHERE p.lifecycle_status = 'deleted' AND d.lifecycle_status != 'deleted' AND d.visibility != 'private'${appId ? ' AND p.app_id = ?' : ''}`, appId ? [appId] : []);
    for (const d of orphanThumbs) {
        const loc = (byObject.get(d.id) || []).find(l => effective.get(l.id) === 'present');
        if (loc) issue('deleted_publicly_reachable', { object_id: d.id, kind: d.kind, legacy_ref: d.legacy_ref, reason: 'derivative of a deleted object is still served' });
    }

    // Inherited rows the model does not cover yet.
    const gaps = [
        ['vods', 'id', 'object_id IS NULL AND COALESCE(clips_only, 0) = 0'],
        ['clips', 'id', 'object_id IS NULL'],
        ['files', 'key', 'object_id IS NULL'],
    ];
    for (const [table, keyCol, cond] of gaps) {
        for (const r of await db.all(`SELECT ${keyCol} AS k FROM ${table} WHERE ${cond}${appId ? ' AND app_id = ?' : ''}`, appId ? [appId] : [])) {
            issue('missing_projection', { table, id: r.k });
        }
    }

    for (const u of await db.all(`SELECT u.*, (SELECT COUNT(*) FROM media_upload_parts p WHERE p.upload_id = u.id) AS parts_received FROM media_uploads u
                            WHERE u.status IN ('active', 'completing') AND u.expires_at < datetime('now')${appId ? ' AND u.app_id = ?' : ''}`, appId ? [appId] : [])) {
        issue('incomplete_multipart', { upload_id: u.id, object_id: u.object_id, parts_received: u.parts_received, parts_expected: u.parts_expected, expires_at: u.expires_at });
    }

    report.total_issues = ISSUES.reduce((n, k) => n + report.issues[k].count, 0);
    return report;
}

function summarize(report) {
    const c = report.counts;
    const lines = [`objects ${c.objects}, locations ${c.locations} (local checked ${c.local_checked}, remote checked ${c.remote_checked}, `
        + `remote unverified ${c.remote_unverified}, unverifiable ${c.remote_unverifiable}${report.mode.verify ? `, updated ${c.locations_updated}` : ''})`];
    for (const k of ISSUES) if (report.issues[k].count) lines.push(`  ${k}: ${report.issues[k].count}`);
    if (!report.total_issues) lines.push('  no issues');
    return lines.join('\n');
}

module.exports = { reconcile, summarize, ISSUES, defaultHead, providerChecksumVerdict };
