/**
 * OpenVibe.Media — canonical object model (roadmap Wave 4; docs/object-model.md)
 *
 * Every stored blob is a media_object (id med_<ULID>) with one media_locations
 * row per provider copy. The inherited vods/clips/files rows are typed
 * projections over objects: each carries object_id, and the sync*() functions
 * below derive the object + locations from the row as it is right now. The same
 * functions back every write on the old APIs, which writes the row and its object
 * in one transaction (withObject, WS-G task 1).
 *
 * Location states: present (verified: the local file exists / a remote HEAD answered),
 * missing (verified absent), pending (believed there, not yet verified — every
 * remote copy until reconciliation --verify), corrupt (size/hash mismatch).
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ids } = require('openvibe-contracts');
const db = require('../db/database');
const config = require('../config');

const KINDS = ['vod', 'clip', 'file', 'thumbnail', 'screenshot', 'avatar', 'asset'];
const VISIBILITIES = ['public', 'unlisted', 'private'];
const LIFECYCLES = ['uploading', 'ready', 'failed', 'archived', 'deleted'];
const HOLD_KINDS = ['moderation', 'dmca', 'creator_pin', 'admin', 'evidence'];
const STORAGE_CLASS = { local: 'hot', b2: 'cold', r2: 'cache' };

const MIME_BY_EXT = {
    '.webm': 'video/webm', '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.mov': 'video/quicktime', '.ogg': 'video/ogg',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.opus': 'audio/ogg', '.oga': 'audio/ogg', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.txt': 'text/plain', '.json': 'application/json', '.pdf': 'application/pdf',
};

class HeldError extends Error {
    constructor(objectId) { super('media object is under a retention hold'); this.code = 'media.object.held'; this.objectId = objectId; }
}

/** An avatar a profile still points at. The caller must release the reference (or the owner replace it) first. */
class AvatarInUseError extends Error {
    constructor(ref) {
        super(`media object is in use as a profile picture (${ref.product} ${ref.ref})`);
        this.code = 'media.object.avatar_in_use';
        this.objectId = ref.object_id;
        this.ref = ref;
    }
}

// ── Small helpers ────────────────────────────────────────────

function mimeFor(p, fallback = 'application/octet-stream') {
    return MIME_BY_EXT[path.extname(String(p || '')).toLowerCase()] || fallback;
}

function parseJson(s, fallback) {
    if (s == null || s === '') return fallback;
    try { return JSON.parse(s); } catch { return fallback; }
}

/** Epoch ms from a `YYYY-MM-DD HH:MM:SS` (UTC) text timestamp, as the migrations store them, so projected legacy ids sort by original creation time. */
function toMs(createdAt) {
    const ms = Date.parse(String(createdAt || '').replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(createdAt || '')) ? '' : 'Z'));
    return Number.isFinite(ms) ? ms : Date.now();
}

function statFile(p) {
    if (!p) return null;
    try { const st = fs.statSync(p); return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null; } catch { return null; }
}

function rowVisibility(row) {
    const v = row.visibility || (row.is_public ? 'public' : 'private');
    return VISIBILITIES.includes(v) ? v : 'private';
}

function legacyRef(app, kind, id) {
    return ids.legacyMediaId(app, kind, id);
}

function parseLegacyRef(ref) {
    const m = /^legacy:([^:]+):([^:]+):(.+)$/.exec(String(ref || ''));
    return m ? { app: m[1], kind: m[2], id: m[3] } : null;
}

const vodStorage = () => require('../vod/vod-storage');

// ── Reads ────────────────────────────────────────────────────

async function getObject(id) {
    return id ? await db.get('SELECT * FROM media_objects WHERE id = ?', [id]) : null;
}

/** The Media-issued content revision of a canonical object (#692 contract): a hash over
 *  the object's verified byte identity (content hash + size). Proof exists only from
 *  verified bytes: a hashless object issues null, because same-path/same-size replacement
 *  would otherwise leave the revision unchanged. The storage provider/key stay out, so
 *  the revision is stable when identical bytes move between copies. */
function contentRevisionOf(obj) {
    if (!obj || !obj.id || !obj.content_hash) return null;
    const canonical = {
        v: 2, oid: String(obj.id),
        content_hash: String(obj.content_hash),
        size_bytes: Number(obj.size_bytes) || 0,
    };
    return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

async function getObjectByLegacyRef(ref) {
    return ref ? await db.get('SELECT * FROM media_objects WHERE legacy_ref = ?', [ref]) : null;
}

/** An object by med_ id or legacy ref, scoped to one tenant (null when it belongs to another). */
async function resolveObject(idOrRef, appId) {
    const key = String(idOrRef || '');
    const obj = key.startsWith('legacy:') ? await getObjectByLegacyRef(key) : await getObject(key);
    return obj && obj.app_id === appId ? obj : null;
}

async function listLocations(objectId) {
    return await db.all('SELECT * FROM media_locations WHERE object_id = ? ORDER BY id', [objectId]);
}

async function listHolds(objectId, { includeReleased = false } = {}) {
    return await db.all(`SELECT * FROM media_holds WHERE object_id = ?${includeReleased ? '' : ' AND released_at IS NULL'} ORDER BY id`, [objectId]);
}

/** Unreleased holds a clip inherits from its source VOD (clip_of, or the clip row's vod_id), each with inherited_from. */
async function inheritedHolds(objectId) {
    if (!objectId) return [];
    return await db.all(`SELECT h.*, h.object_id AS inherited_from FROM media_holds h WHERE h.released_at IS NULL AND h.object_id != @id AND (
        h.object_id IN (SELECT r.to_object_id FROM media_relationships r WHERE r.from_object_id = @id AND r.relation = 'clip_of')
        OR h.object_id IN (SELECT v.object_id FROM clips c JOIN vods v ON v.id = c.vod_id WHERE c.object_id = @id)) ORDER BY h.id`, { id: objectId });
}

/** Under an unreleased hold: its own, or (a clip) its source VOD's. The delete triggers apply the same rule (db.heldSql). */
async function isHeld(objectId) {
    if (!objectId) return false;
    return !!(await db.get(`SELECT ${db.heldSql('@id')} AS held`, { id: objectId })).held;
}

/** Deleting it would meet a hold: its own, or one of a live derivative's below it (db.heldTreeSql). */
async function isHeldBelow(objectId) {
    if (!objectId) return false;
    return !!(await db.get(`SELECT ${db.heldTreeSql('@id')} AS held`, { id: objectId })).held;
}

/**
 * Hold check for an inherited row (vods/clips/files). A clip row also follows its source VOD's
 * hold before it has an object of its own; any other row with no object yet is not held.
 * A lookup that fails throws: "could not check" is never "not held", so a delete or a move stops before it touches bytes.
 */
async function isHeldRow(row) {
    if (!row) return false;
    if (row.object_id && await isHeld(row.object_id)) return true;
    if (row.vod_id != null) {
        const vod = await db.get('SELECT object_id FROM vods WHERE id = ?', [row.vod_id]);
        return !!(vod && vod.object_id && await isHeld(vod.object_id));
    }
    return false;
}

// ── Writes ───────────────────────────────────────────────────

const OBJECT_COLUMNS = ['app_id', 'namespace', 'kind', 'owner_subject', 'owner_app', 'owner_user_id', 'visibility',
    'lifecycle_status', 'mime_type', 'size_bytes', 'content_hash', 'canonical_provider', 'canonical_key', 'legacy_ref', 'metadata', 'deleted_at'];

/** The root namespace of tenant `appId`: its app id, or app.<project_id>[.sandbox] for a developer project. */
async function tenantRoot(appId) {
    return db.rootNamespace(await db.getApp(appId) || { app_id: appId });
}

async function createObject(o) {
    if (!KINDS.includes(o.kind)) throw new Error(`unknown kind ${o.kind}`);
    const id = ids.newId('media', o.createdMs);
    await db.run(`INSERT INTO media_objects (id, app_id, namespace, kind, owner_subject, owner_app, owner_user_id, visibility,
                lifecycle_status, mime_type, size_bytes, content_hash, canonical_provider, canonical_key, legacy_ref, metadata, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, ov_now()))`,
    [id, o.app_id, o.namespace || await tenantRoot(o.app_id), o.kind, o.owner_subject || null, o.owner_app || null, o.owner_user_id ?? null,
        VISIBILITIES.includes(o.visibility) ? o.visibility : 'private', LIFECYCLES.includes(o.lifecycle_status) ? o.lifecycle_status : 'uploading',
        o.mime_type || null, Number(o.size_bytes) || 0, o.content_hash || null, o.canonical_provider || null, o.canonical_key || null,
        o.legacy_ref || null, JSON.stringify(o.metadata || {}), o.created_at || null]);
    return id;
}

async function updateObject(id, fields) {
    const sets = [], params = [];
    for (const [k, v] of Object.entries(fields)) {
        if (!OBJECT_COLUMNS.includes(k)) continue;
        sets.push(`${k} = ?`);
        params.push(k === 'metadata' && typeof v !== 'string' ? JSON.stringify(v || {}) : v);
    }
    if (!sets.length) return;
    params.push(id);
    await db.run(`UPDATE media_objects SET ${sets.join(', ')}, updated_at = ov_now() WHERE id = ?`, params);
}

/**
 * Upsert one provider copy. A remote copy re-derived as 'pending' keeps what
 * reconciliation already verified about the same key (never downgrade knowledge).
 */
async function upsertLocation(objectId, loc) {
    const existing = await db.get('SELECT * FROM media_locations WHERE object_id = ? AND provider = ?', [objectId, loc.provider]);
    const verifiedAt = loc.verified && !loc.clearChecksum ? new Date().toISOString().replace('T', ' ').slice(0, 19) : null;
    if (!existing) {
        await db.run(`INSERT INTO media_locations (object_id, provider, bucket, key, storage_class, state, checksum, size_bytes, verified_at, provider_checksum)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [objectId, loc.provider, loc.bucket || null, loc.key, loc.storage_class || STORAGE_CLASS[loc.provider] || null,
            loc.state || 'pending', loc.checksum || null, loc.size_bytes ?? null, verifiedAt, loc.providerChecksum || null]);
        return;
    }
    // The same copy is the same bucket and key: a copy named in another bucket is other bytes, whatever its key, so
    // nothing proven about the old one (state, verified_at, upload receipt, audited revision) carries over to it.
    const sameCopy = existing.key === loc.key && !(loc.bucket && existing.bucket && loc.bucket !== existing.bucket);
    const keep = sameCopy && (loc.state || 'pending') === 'pending' && existing.state !== 'pending';
    // A changed checksum at the same key is different bytes: the prior verified_at proved
    // the old ones and must not carry over without re-verification.
    const sameChecksum = loc.checksum == null || existing.checksum === loc.checksum;
    await db.run(`UPDATE media_locations SET bucket = ?, key = ?, storage_class = ?, state = ?, checksum = ?, size_bytes = ?, verified_at = ?, provider_checksum = ?, provider_etag = ?,
                   updated_at = ov_now() WHERE id = ?`,
    [loc.bucket ?? existing.bucket, loc.key, loc.storage_class || existing.storage_class,
        keep ? existing.state : (loc.state || 'pending'),
        loc.clearChecksum ? null : (loc.checksum ?? (sameCopy ? existing.checksum : null)),
        keep ? existing.size_bytes : (loc.size_bytes ?? null),
        loc.clearChecksum ? null : keep ? (sameChecksum ? existing.verified_at : verifiedAt) : (verifiedAt || (sameCopy && loc.state === existing.state && sameChecksum ? existing.verified_at : null)),
        loc.providerChecksum ?? (sameCopy && sameChecksum && !loc.clearChecksum ? existing.provider_checksum : null),
        loc.providerChecksum || loc.clearChecksum || !sameCopy || !sameChecksum ? null : existing.provider_etag,
        existing.id]);
}

async function setLocationState(locationId, { state, size_bytes, verified = true }) {
    await db.run(`UPDATE media_locations SET state = ?, size_bytes = COALESCE(?, size_bytes), verified_at = ${verified ? 'ov_now()' : 'verified_at'},
                   updated_at = ov_now() WHERE id = ?`, [state, size_bytes ?? null, locationId]);
}

/** A verdict from a look at `loc` (a HEAD, a stat): written only while the row still names the bucket, the key and
 *  the upload receipt that were looked at. A copy that replaced it during the look (another bucket or key, or a new
 *  receipt at the same key) keeps its own state; false when nothing was written. */
async function setLocationVerdict(loc, { state, size_bytes }) {
    const r = await db.run(`UPDATE media_locations SET state = ?, size_bytes = COALESCE(?, size_bytes), verified_at = ov_now(), updated_at = ov_now()
                   WHERE id = ? AND key = ? AND bucket IS NOT DISTINCT FROM ? AND provider_checksum IS NOT DISTINCT FROM ?`,
    [state, size_bytes ?? null, loc.id, loc.key, loc.bucket ?? null, loc.provider_checksum ?? null]);
    return r.changes > 0;
}

/** A HEAD measured the copy at `loc` but could not judge its bytes (no receipt to hold them against): record the size
 *  the store holds, which is what it bills, and nothing else (state and verified_at stand). Written only while the row
 *  still names the bucket, the key and the receipt that were looked at; false when nothing changed. */
async function setLocationSize(loc, size) {
    if (!Number.isSafeInteger(size) || size < 0) return false;
    const r = await db.run(`UPDATE media_locations SET size_bytes = ?, updated_at = ov_now()
                   WHERE id = ? AND key = ? AND bucket IS NOT DISTINCT FROM ? AND provider_checksum IS NOT DISTINCT FROM ?
                     AND size_bytes IS DISTINCT FROM ?`,
    [size, loc.id, loc.key, loc.bucket ?? null, loc.provider_checksum ?? null, size]);
    return r.changes > 0;
}

/** This run hashed the bytes at `loc` to the object's sha256 `hash`, so the copy records it instead of the older
 *  checksum it carried (else it stays stale on record). Written only while the copy and the object still hold
 *  what was read: a picture turn or a move in between wins. */
async function recordCopyChecksum(loc, hash) {
    if (!loc || !loc.checksum || !hash || loc.checksum === hash) return;
    await db.run(`UPDATE media_locations SET checksum = ?, updated_at = ov_now() WHERE id = ? AND key = ? AND checksum = ?
                   AND EXISTS (SELECT 1 FROM media_objects o WHERE o.id = media_locations.object_id AND o.content_hash = ?)`,
    [hash, loc.id, loc.key, loc.checksum, hash]);
}

async function setRelationship(fromId, relation, toId, metadata = {}) {
    await db.run(`INSERT INTO media_relationships (from_object_id, relation, to_object_id, metadata) VALUES (?, ?, ?, ?)
            ON CONFLICT(from_object_id, relation, to_object_id) DO UPDATE SET metadata = excluded.metadata RETURNING id`,
    [fromId, relation, toId, JSON.stringify(metadata)]);
}

async function setVariant(objectId, variantName, derivedId, recipe = null) {
    await db.run(`INSERT INTO media_variants (object_id, variant_name, derived_object_id, recipe) VALUES (?, ?, ?, ?)
            ON CONFLICT(object_id, variant_name) DO UPDATE SET derived_object_id = excluded.derived_object_id, recipe = excluded.recipe RETURNING id`,
    [objectId, variantName, derivedId, recipe]);
}

async function getVariant(objectId, variantName) {
    return await db.get('SELECT * FROM media_variants WHERE object_id = ? AND variant_name = ?', [objectId, variantName]);
}

// ── Projection core ──────────────────────────────────────────

/**
 * Create or update the object behind one inherited row and make its locations
 * exactly the derived set. Returns { id, created }.
 *   p.locations  [{ provider, bucket, key, state, size_bytes, checksum }]
 *   p.canonical  preferred canonical provider (falls back to the first location)
 */
async function project(p) {
    const found = await getObjectByLegacyRef(p.legacy_ref) || (p.existingId ? await getObject(p.existingId) : null);
    const canon = p.locations.find(l => l.provider === p.canonical) || p.locations[0] || null;
    const fields = {
        app_id: p.app_id, namespace: await tenantRoot(p.app_id), kind: p.kind,
        owner_app: p.owner_app || p.app_id, owner_user_id: p.owner_user_id ?? null,
        visibility: p.visibility, lifecycle_status: p.lifecycle_status,
        mime_type: p.mime_type || null, size_bytes: Number(p.size_bytes) || 0, content_hash: p.content_hash || null,
        canonical_provider: canon ? canon.provider : null, canonical_key: canon ? canon.key : null,
        legacy_ref: p.legacy_ref, metadata: p.metadata || {},
    };
    let id, created = false;
    let staleHash = false;
    if (found) {
        id = found.id;
        // A timeline-created clip was authorized in its source namespace. A legacy title/player
        // update or a worker re-projection must not move it to the tenant-wide root.
        if (p.kind === 'clip' && p.metadata?.utc_clip === true && found.namespace) fields.namespace = found.namespace;
        // Knowledge the row doesn't carry survives a re-projection.
        if (!fields.content_hash) fields.content_hash = found.content_hash;
        fields.metadata = { ...parseJson(found.metadata, {}), ...fields.metadata };
        // A hash the content-hash job computed (hash_basis: the local file it read) holds only while
        // that file is unchanged: a present local copy at another path, of another size, or with
        // another mtime (a same-size replacement or remux) makes it stale. A copy that moved
        // to B2/R2 keeps it. Legacy bases without mtime keep the key/size rule only.
        const basis = fields.metadata.hash_basis;
        if (basis && fields.content_hash === found.content_hash && !p.content_hash) {
            const local = p.locations.find(l => l.provider === 'local' && l.state === 'present');
            if (local && (local.key !== basis.key || Number(local.size_bytes) !== Number(basis.size)
                || basis.mtime_ms == null
                || (local.mtime_ms != null && Number(local.mtime_ms) !== Number(basis.mtime_ms)))) {
                fields.content_hash = null;
                delete fields.metadata.hash_basis;
                staleHash = true;
            }
        }
        // A real replacement of the served copy's bytes (same key, same size, new recorded checksum)
        // invalidates the carried hash until re-verification (#692): the old hash proves bytes that
        // are no longer there, so no revision may be issued from it. The copy actually served is the
        // canonical location, falling back to a present local copy.
        if (!p.content_hash && fields.content_hash) {
            const served = p.locations.find(l => l.provider === (canon && canon.provider)) || p.locations.find(l => l.provider === 'local' && l.state === 'present');
            if (served && served.checksum && String(served.checksum) !== String(fields.content_hash)) {
                fields.content_hash = null;
                delete fields.metadata.hash_basis;
                staleHash = true;
            }
        }
        if (found.lifecycle_status === 'deleted') fields.deleted_at = null;   // the row exists, so the object does
        // owner_subject (filled by the owner-subject job) is the subject of owner_user_id; a different owner
        // drops it until the job resolves the new one.
        if (String(found.owner_app || found.app_id) !== String(fields.owner_app) || String(found.owner_user_id ?? '') !== String(fields.owner_user_id ?? '')) {
            fields.owner_subject = null;
        }
        await updateObject(id, fields);
    } else {
        id = await createObject({ ...fields, createdMs: toMs(p.created_at), created_at: p.created_at || null });
        created = true;
    }
    const keep = new Set(p.locations.map(l => l.provider));
    for (const loc of p.locations) await upsertLocation(id, staleHash && loc.provider === 'local' ? { ...loc, clearChecksum: true } : loc);
    for (const l of await listLocations(id)) if (!keep.has(l.provider)) await db.run('DELETE FROM media_locations WHERE id = ?', [l.id]);
    return { id, created };
}

function localLocation(candidates, { mustExist = false } = {}) {
    for (const p of candidates.filter(Boolean)) {
        const st = statFile(p);
        if (st) return { provider: 'local', key: path.resolve(p), state: 'present', size_bytes: st.size, mtime_ms: st.mtimeMs, verified: true };
    }
    if (mustExist || !candidates[0]) return null;
    return { provider: 'local', key: path.resolve(candidates[0]), state: 'missing', size_bytes: null, verified: true };
}

/** local + B2 canonical + R2 cache copies for a vods/clips row (same columns, same key scheme). */
function tieredLocations(row, localCandidates) {
    const vs = vodStorage();
    const provider = vs.providerOf(row);
    const remoteKnown = provider !== 'local' || !!row.storage_key;
    const locs = [];
    const local = row.file_path ? localLocation(localCandidates, { mustExist: provider !== 'local' }) : null;
    if (local) locs.push(local);
    if (remoteKnown && row.file_path) {
        const key = vs.keyForVod(row);
        locs.push({ provider: 'b2', bucket: vs.bucketFor('b2'), key, state: 'pending' });
        if (provider === 'r2') locs.push({ provider: 'r2', bucket: vs.bucketFor('r2'), key, state: 'pending' });
    }
    return { locs, canonical: remoteKnown ? 'b2' : 'local' };
}

async function linkRow(table, keyCol, keyVal, objectId) {
    await db.run(`UPDATE ${table} SET object_id = ? WHERE ${keyCol} = ? AND (object_id IS NULL OR object_id != ?)`, [objectId, keyVal, objectId]);
}

async function recordInvariant(objectId) {
    try { await require('./invariant').record(await getObject(objectId)); } catch (err) { console.warn('[Objects] invariant record:', err.message); }
}

// ── Per-kind projections ─────────────────────────────────────
// <kind>Projection(row) derives what the object behind one inherited row must say (project()'s input).
// Read-only (it stats local files, never writes), and shared by the sync*() writers below.
// A row that has no object of its own answers { skipped: reason }.

function vodLifecycle(row) {
    const s = db.vodStatus(row);
    if (s === 'ready' || s === 'failed') return s;
    return 'uploading';
}

function vodProjection(row) {
    if (row.clips_only) return { skipped: 'clips-only recording (ephemeral, never published)' };
    const vs = vodStorage();
    const { locs, canonical } = tieredLocations(row, [row.file_path ? vs.localPathForVod(row) : null, row.file_path]);
    const local = locs.find(l => l.provider === 'local' && l.state === 'present');
    return {
        legacy_ref: legacyRef(row.app_id, 'vod', row.id), existingId: row.object_id,
        app_id: row.app_id, kind: 'vod', owner_user_id: row.user_id,
        visibility: rowVisibility(row), lifecycle_status: vodLifecycle(row),
        mime_type: row.file_path ? mimeFor(row.file_path, 'video/webm') : null,
        size_bytes: Number(row.file_size) || (local ? local.size_bytes : 0),
        metadata: { title: row.title || null, duration_seconds: Number(row.duration_seconds) || 0, health_status: row.health_status || null,
            managed_stream_id: row.managed_stream_id || null, recording: !!row.is_recording },
        created_at: row.created_at, locations: locs, canonical,
    };
}

function clipProjection(row) {
    const clipsDir = path.resolve(config.vod.clipsPath);
    const { locs, canonical } = tieredLocations(row, [row.file_path || null, row.file_path ? path.join(clipsDir, path.basename(row.file_path)) : null]);
    const status = row.status || 'ready';
    // A clip with no file and storage_provider 'timeline' (F3.5) has no location of its own: a virtual clip plays its
    // window of the source VOD's timeline, a materialized clip (F3.6) its own persisted rows. Both keep `virtual: true`
    // — readiness, playableSql and the verify job read it as "no location of its own needed" — and a materialized
    // clip's metadata also carries `materialized: true`, written by clip.cut's ready transition in the same
    // transaction and preserved here by project()'s metadata merge (a clips row has no column to derive it from).
    const virtual = !row.file_path && row.storage_provider === 'timeline';
    const lifecycle = status === 'processing' ? 'uploading' : status === 'failed' ? 'failed' : (row.file_path || virtual ? 'ready' : 'failed');
    const local = locs.find(l => l.provider === 'local' && l.state === 'present');
    return {
        legacy_ref: legacyRef(row.app_id, 'clip', row.id), existingId: row.object_id,
        app_id: row.app_id, kind: 'clip', owner_user_id: row.user_id,
        visibility: rowVisibility(row), lifecycle_status: lifecycle,
        mime_type: row.file_path ? mimeFor(row.file_path, 'video/webm') : null,
        size_bytes: local ? local.size_bytes : 0,
        metadata: { title: row.title || null, duration_seconds: Number(row.duration_seconds) || 0, start_time: row.start_time, end_time: row.end_time,
            channel_user_id: row.channel_user_id || null, auto_generated: !!row.auto_generated,
            // Marks the clip virtual for readiness and the verify job; undefined drops the key once it has a file.
            virtual: virtual || undefined, utc_clip: row.utc_clip === true || undefined },
        created_at: row.created_at, locations: locs, canonical,
    };
}

function fileProjection(row) {
    const local = localLocation([path.join(config.files.path, row.app_id, row.key)]);
    if (local.state === 'present' && row.sha256) local.checksum = row.sha256;
    return {
        legacy_ref: legacyRef(row.app_id, 'file', row.key), existingId: row.object_id,
        app_id: row.app_id, kind: 'file', owner_user_id: row.user_id,
        visibility: 'public',                                       // /f/:key serves every file without auth
        lifecycle_status: 'ready', mime_type: row.mime || 'application/octet-stream',
        size_bytes: Number(row.size) || 0, content_hash: row.sha256 || null,
        metadata: { filename: row.original_name || null },
        created_at: row.created_at, locations: [local], canonical: 'local',
    };
}

async function syncVod(idOrRow) {
    const row = typeof idOrRow === 'object' ? idOrRow : await db.get('SELECT * FROM vods WHERE id = ?', [idOrRow]);
    if (!row) return null;
    const p = vodProjection(row);
    if (p.skipped) return p;
    const r = await project(p);
    await linkRow('vods', 'id', row.id, r.id);
    await recordInvariant(r.id);
    const thumbnail = await syncThumbnail(row, r.id, 'vod');
    return { ...r, locations: p.locations.map(l => l.state), thumbnail };
}

async function syncClip(idOrRow) {
    const row = typeof idOrRow === 'object' ? idOrRow : await db.get('SELECT * FROM clips WHERE id = ?', [idOrRow]);
    if (!row) return null;
    const p = clipProjection(row);
    const r = await project(p);
    await linkRow('clips', 'id', row.id, r.id);
    if (row.recording_object_id) {
        // A clip over a recording (docs/recordings.md): its window is in recording time, over the recording's object.
        await setRelationship(r.id, 'clip_of', row.recording_object_id, { start_time: row.start_time, end_time: row.end_time, recording: true });
    } else if (row.vod_id) {
        const vod = await db.get('SELECT object_id FROM vods WHERE id = ?', [row.vod_id]);
        if (vod && vod.object_id) await setRelationship(r.id, 'clip_of', vod.object_id, { start_time: row.start_time, end_time: row.end_time });
    }
    await recordInvariant(r.id);
    const thumbnail = await syncThumbnail(row, r.id, 'clip');
    return { ...r, locations: p.locations.map(l => l.state), thumbnail };
}

async function syncFile(keyOrRow) {
    const row = typeof keyOrRow === 'object' ? keyOrRow : await db.get('SELECT * FROM files WHERE key = ?', [keyOrRow]);
    if (!row) return null;
    const p = fileProjection(row);
    const r = await project(p);
    await linkRow('files', 'key', row.key, r.id);
    return { ...r, locations: [p.locations[0].state] };
}

/** Thumbnail file name behind a stored thumbnail_url, or null when it is not one of ours. */
function thumbFileFromUrl(u) {
    if (!u) return null;
    let p = String(u);
    if (/^https?:\/\//i.test(p)) {
        if (!p.startsWith(config.publicUrl + '/')) return null;
        p = p.slice(config.publicUrl.length);
    }
    const m = /^\/(?:t|api\/thumbnails)\/([A-Za-z0-9._-]+)$/.exec(p);
    return m ? m[1] : null;
}

/**
 * A vod/clip's thumbnail is one object per parent, updated in place when the
 * picture is regenerated (live recordings refresh theirs every couple of minutes).
 * null when the parent has no thumbnail.
 */
function thumbnailProjection(parentRow, parentKind) {
    if (!parentRow.thumbnail_url) return null;
    const name = thumbFileFromUrl(parentRow.thumbnail_url);
    if (!name) return { skipped: 'external thumbnail url' };
    const local = localLocation([path.join(path.resolve(config.thumbnails.path), name)]);
    const parentVis = rowVisibility(parentRow);
    return {
        legacy_ref: legacyRef(parentRow.app_id, 'thumbnail', name),
        app_id: parentRow.app_id, kind: 'thumbnail', owner_user_id: parentRow.user_id,
        // /t/<name> is served to anyone holding the name.
        visibility: parentVis === 'public' ? 'public' : 'unlisted', lifecycle_status: 'ready',
        mime_type: mimeFor(name, 'image/jpeg'), size_bytes: local.state === 'present' ? local.size_bytes : 0,
        metadata: { of: parentKind },
        created_at: parentRow.created_at, locations: [local], canonical: 'local',
    };
}

async function syncThumbnail(parentRow, parentObjectId, parentKind) {
    const p = thumbnailProjection(parentRow, parentKind);
    if (!p || p.skipped) return p;
    const variant = await getVariant(parentObjectId, 'thumbnail');
    const r = await project({ ...p, existingId: variant ? variant.derived_object_id : null });
    await setVariant(parentObjectId, 'thumbnail', r.id);
    await setRelationship(r.id, 'thumbnail_of', parentObjectId);
    return { ...r, locations: [p.locations[0].state] };
}

/**
 * Projection work in one transaction, with the object-change events it caused (server/events.js).
 * Nested in an outer transaction (announce, another withObject) it is a savepoint, and the
 * outer one records the changes at its end, in the same transaction and after its own outcome event,
 * the order they had when the object was synced after the commit.
 */
async function _syncTx(fn) {
    const events = require('../events');
    const raw = db.getDb();
    const outer = raw.inTransaction();
    const out = await raw.tx(async () => {
        const r = await fn();
        if (!outer) await events.recordObjectChanges();
        return r;
    });
    if (!outer) events.kick();
    return out;
}

const SYNC_BY_KIND = { vod: syncVod, clip: syncClip, file: syncFile };

/** Row ids named by withObject()'s `ids` (a value, a list, or a function of write()'s result). */
function _rowIds(ids, out) {
    return [].concat((typeof ids === 'function' ? ids(out) : ids) ?? []).filter(id => id != null);
}

/** Re-project one inherited row: kind vod|clip|file, id = row id (file key for files). */
async function sync(kind, id) {
    const fn = SYNC_BY_KIND[kind];
    if (!fn || id == null) return null;
    return await _syncTx(async () => await fn(id));
}

/**
 * Never-throwing re-projection, for follow-ups that re-read what is on disk after a write already
 * committed with its object (see withObject), and for scripts. Not a write path any more.
 */
async function safeSync(kind, id) {
    try { return await sync(kind, id); } catch (err) { console.warn(`[Objects] sync ${kind} ${id}:`, err.message); return null; }
}

/**
 * Object-first write (WS-G task 1; C-75 retired 2026-10-10, "write the row, then sync its
 * object"): write() changes inherited rows and the objects behind them are re-projected in the SAME
 * transaction, so both commit or neither does: no crash or error between the two can leave
 * an object behind its row. kind vod|clip|file; ids the row id (a file's key), a list of them,
 * or a function of write()'s result that gives them (an INSERT's lastInsertRowid). write() must be
 * database work (awaited). Returns write()'s result; throws, with nothing written, when either
 * part fails. Inside an outer transaction (announce) it is a savepoint of that one.
 *
 * The projection stats local files (sizes, present/missing copies) but never reads them: content
 * hashes stay with the content-hash job and remote copies stay 'pending' until reconciliation or a
 * tier move verifies them (afterTierMove), as before. A row write() deleted needs nothing: the
 * row-delete trigger marks its object deleted in the same statement (server/db/database.js).
 */
async function withObject(kind, ids, write) {
    const fn = SYNC_BY_KIND[kind];
    if (!fn) throw new Error(`withObject: unknown projection ${kind}`);
    return await _syncTx(async () => {
        const out = await write();
        for (const id of _rowIds(ids, out)) await fn(id);
        return out;
    });
}

/**
 * withObject() for a row write that records something already done outside the database (a
 * recorder's ffmpeg is running): the row must say so whatever happens to its object. When the
 * combined transaction fails, the row is written alone and the object re-projected after it (the
 * pre-WS-G two steps; logged, and the row's next write brings its object level).
 */
async function withObjectOrRow(kind, ids, write) {
    try { return await withObject(kind, ids, write); } catch (err) {
        console.warn(`[Objects] ${kind}: object not written with its row (${err.message}); writing the row alone`);
        const out = await write();
        for (const id of _rowIds(ids, out)) await safeSync(kind, id);
        return out;
    }
}

/**
 * A tier move that verified a copy (upload + HEAD, copy + HEAD). write() flips the row's
 * storage_provider / storage_key; the object is re-projected and the verified providers marked
 * present in the same transaction. The bytes have already moved, so the flip is never lost to its
 * object: when the combined transaction fails the row is flipped alone and re-projected after it
 * (as withObjectOrRow). Without write(), the re-projection alone. The object part never throws.
 */
async function afterTierMove(vodId, verifiedProviders = [], write = null) {
    const reproject = async () => {
        const r = await syncVod(vodId);
        if (!r || !r.id) return;
        for (const l of await listLocations(r.id)) {
            if (verifiedProviders.includes(l.provider)) await setLocationState(l.id, { state: 'present' });
        }
    };
    let out;
    if (write) {
        try { return await _syncTx(async () => { const w = await write(); await reproject(); return w; }); } catch (err) {
            console.warn(`[Objects] tier move vod ${vodId}: object not written with its row (${err.message}); flipping the row alone`);
            out = await write();
        }
    }
    try { await _syncTx(reproject); } catch (err) { console.warn(`[Objects] tier sync vod ${vodId}:`, err.message); }
    return out;
}

// ── Holds ────────────────────────────────────────────────────

/**
 * A staff hold placed or released is a moderation action (media.moderation.action, ADR-022): announced in
 * the transaction that records it, for Network's moderation audit. A creator's own pin is not moderation.
 */
async function announceHold(action, hold, by) {
    if (!hold || hold.kind === 'creator_pin') return;
    const obj = await getObject(hold.object_id);
    if (!obj) return;
    const who = String(by || '');
    await require('../events').recordModeration(obj.app_id, {
        action,
        target: { type: obj.kind, id: obj.id, ...(obj.owner_subject ? { owner_subject: obj.owner_subject } : {}) },
        actor_subject: /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(who) ? who : null,
        ...(hold.reason ? { reason: String(hold.reason).slice(0, 500) } : {}),
        details: { hold_id: hold.id, kind: hold.kind, app: obj.app_id, ...(who && !who.startsWith('usr_') ? { by: who.slice(0, 200) } : {}) },
    });
}

/** Place a hold. created_by (or placed_by) is who placed it; note is free text for staff (≤ 2000). */
async function placeHold({ object_id, kind, reason = '', created_by = null, placed_by = null, note = null }) {
    if (!HOLD_KINDS.includes(kind)) throw new Error(`hold kind must be one of ${HOLD_KINDS.join(', ')}`);
    return await db.getDb().tx(async () => {
        const r = await db.run('INSERT INTO media_holds (object_id, kind, reason, created_by, note) VALUES (?, ?, ?, ?, ?) RETURNING id',
            [object_id, kind, String(reason || '').slice(0, 1000), placed_by ?? created_by, note == null || note === '' ? null : String(note).slice(0, 2000)]);
        const hold = await db.get('SELECT * FROM media_holds WHERE id = ?', [r.lastInsertRowid]);
        await announceHold('hold.placed', hold, placed_by ?? created_by);
        return hold;
    });
}

/** A hold as the APIs answer it: the row, plus placed_by / placed_at (the names staff tools use for created_by / created_at). */
function holdPublic(h) {
    if (!h) return null;
    return { ...h, note: h.note ?? null, placed_by: h.created_by ?? null, placed_at: h.created_at ?? null };
}

async function releaseHold(holdId, releasedBy = null) {
    return await db.getDb().tx(async () => {
        const r = await db.run('UPDATE media_holds SET released_at = ov_now(), released_by = ? WHERE id = ? AND released_at IS NULL', [releasedBy, holdId]);
        const hold = await db.get('SELECT * FROM media_holds WHERE id = ?', [holdId]);
        if (r.changes) await announceHold('hold.released', hold, releasedBy);
        return hold;
    });
}

// ── Avatars a profile points at (migrations/0014_avatar_refs.sql) ──
//
// A product's profile (Network's users.avatar_url, Live's users.avatar_url / a channel banner) records the media
// object it points at here, through the internal avatar routes. softDelete refuses an avatar that still has an
// unreleased reference, so a cleanup can never take the picture out from under a working profile. Replacing an
// avatar releases the previous reference in the same transaction that records the new one.

/** The active reference to this object, if any. */
async function avatarRef(objectId) {
    if (!objectId) return null;
    return await db.get(`SELECT * FROM media_avatar_refs WHERE object_id = ? AND released_at IS NULL ORDER BY id DESC LIMIT 1`, [objectId]);
}

async function avatarRefsForSubject(subject) {
    if (!subject) return [];
    return await db.all(`SELECT * FROM media_avatar_refs WHERE subject = ? AND released_at IS NULL`, [subject]);
}

/** Point `product`'s slot `ref` at `objectId`: the previous picture for the same slot is released with it. */
async function adoptAvatar({ objectId, subject = null, product, ref }) {
    return await db.getDb().tx(async () => {
        await db.run(`UPDATE media_avatar_refs SET released_at = ov_now() WHERE product = ? AND ref = ? AND released_at IS NULL`, [product, ref]);
        await db.run(`INSERT INTO media_avatar_refs (object_id, subject, product, ref) VALUES (?, ?, ?, ?)`, [objectId, subject || null, product, ref]);
        return await db.get(`SELECT * FROM media_avatar_refs WHERE product = ? AND ref = ? AND released_at IS NULL`, [product, ref]);
    });
}

/** Clear a slot (the person removed the picture) or one object's references. → how many rows were released. */
async function releaseAvatar({ product = null, ref = null, objectId = null, subject = null } = {}) {
    const conds = ['released_at IS NULL']; const params = [];
    if (product) { conds.push('product = ?'); params.push(product); }
    if (ref != null) { conds.push('ref = ?'); params.push(String(ref)); }
    if (objectId) { conds.push('object_id = ?'); params.push(objectId); }
    if (subject) { conds.push('subject = ?'); params.push(subject); }
    if (conds.length === 1) return 0;
    const r = await db.run(`UPDATE media_avatar_refs SET released_at = ov_now() WHERE ${conds.join(' AND ')}`, params);
    return r.changes || 0;
}

// ── Native objects: soft delete, restore, purge, quota ───────

function objectFilePath(obj) {
    return path.join(config.objects.path, obj.app_id, obj.id);
}

async function softDelete(obj, { by = null, allowInUse = false } = {}) {
    if (await isHeld(obj.id)) throw new HeldError(obj.id);
    // A profile still points at this avatar. Only the product that owns the reference (through its internal route)
    // or an operator with a moderation reason may go on; Media cannot tell who is "the owner's own replacement"
    // from a service token, so it refuses and the product releases the reference first.
    if (!allowInUse && obj.kind === 'avatar') {
        const ref = await avatarRef(obj.id);
        if (ref) throw new AvatarInUseError(ref);
    }
    const md = parseJson(obj.metadata, {});
    md.pre_delete_status = obj.lifecycle_status;
    md.retention_until = new Date(Date.now() + config.objects.retentionDays * 864e5).toISOString();
    if (by) md.deleted_by = by;
    const events = require('../events');
    await db.getDb().tx(async (t) => {
        await db.run(`UPDATE media_objects SET lifecycle_status = 'deleted', deleted_at = ov_now(), metadata = ?, updated_at = ov_now()
                WHERE id = ?`, [JSON.stringify(md), obj.id]);
        if (by === 'account_deleted') await require('../broadcasts/private-source').revokeObject(t, obj.id);
        await db.run(`UPDATE media_avatar_refs SET released_at = ov_now() WHERE object_id = ? AND released_at IS NULL`, [obj.id]);
        await require('./namespaces').settle(obj.id);   // an upload deleted before it completed holds no quota
        await events.recordObjectChanges();       // media.object.deleted commits with the delete
    });
    events.kick();
    return await getObject(obj.id);
}

async function restore(obj) {
    const md = parseJson(obj.metadata, {});
    if (md.purged_at || md.no_restore) return null;     // a zone deletion's tombstones are never restored
    const back = md.pre_delete_status && md.pre_delete_status !== 'deleted' ? md.pre_delete_status : 'ready';
    delete md.pre_delete_status; delete md.retention_until; delete md.deleted_by;
    const restored = await db.getDb().tx(async (t) => {
        const locked = await t.prepare('SELECT id FROM media_objects WHERE id=? FOR UPDATE').get(obj.id);
        if (!locked || await require('../broadcasts/private-source').objectRevoked(t, obj.id)) return false;
        await db.run(`UPDATE media_objects SET lifecycle_status = ?, deleted_at = NULL, metadata = ?, updated_at = ov_now() WHERE id = ?`,
            [back, JSON.stringify(md), obj.id]);
        // Its derivatives (thumbnails) were deleted with it (migration 0013's trigger): those come back too, not ones
        // deleted on their own before it. A derivative of several parents (a stitched sound) comes back only once every
        // other parent is ready again; it was deleted with the first parent to go, so it is told apart from one deleted
        // on its own by the delete's own marks (softDelete writes pre_delete_status), not by the time.
        if (obj.deleted_at) {
            await db.run(`UPDATE media_objects d SET lifecycle_status = 'ready', deleted_at = NULL, updated_at = ov_now()
                    FROM media_variants v WHERE v.object_id = ? AND d.id = v.derived_object_id AND d.lifecycle_status = 'deleted'
                     AND NOT EXISTS (SELECT 1 FROM media_relationships r JOIN media_objects p ON p.id = r.to_object_id
                                      WHERE r.from_object_id = d.id AND r.relation = 'derived_from' AND p.id != ? AND p.lifecycle_status != 'ready')
                     AND (d.deleted_at >= ? OR (position('"pre_delete_status"' in d.metadata) = 0
                          AND EXISTS (SELECT 1 FROM media_relationships r WHERE r.from_object_id = d.id AND r.relation = 'derived_from' AND r.to_object_id != ?)))`,
                [obj.id, obj.id, obj.deleted_at, obj.id]);
        }
        return true;
    });
    return restored ? await getObject(obj.id) : null;
}

/**
 * Remove the bytes of native (v2) objects deleted longer ago than the retention
 * period. Projected objects are never purged here — their bytes belong to the
 * inherited pipelines. Held objects are skipped, and so is an object that still
 * has a copy in the R2 popularity cache: the object tiering removes that first
 * (./tiering.js demotes deleted objects), so a purge never leaves it behind.
 */
async function purgeExpired({ retentionDays = config.objects.retentionDays } = {}) {
    const rows = await db.all(`SELECT * FROM media_objects WHERE lifecycle_status = 'deleted' AND legacy_ref IS NULL
                         AND deleted_at <= datetime('now', ?)`, [`-${Math.max(0, retentionDays)} days`]);
    let purged = 0;
    for (const obj of rows) if (await purgeOne(obj)) purged++;
    return purged;
}

/**
 * Erase one tombstoned native object's bytes now (purgeExpired's step, and a zone deletion's, which has no retention
 * period): its local copies, then its CMAF segments; marked purged only when every copy is gone. A held object, one
 * still in the R2 cache (tiering demotes it first) and a purged one are left alone. true when it is purged now.
 */
async function purgeOne(obj) {
    const md = parseJson(obj.metadata, {});
    if (obj.lifecycle_status !== 'deleted' || obj.legacy_ref || md.purged_at || await isHeld(obj.id)) return false;
    // Ordinary locations/timeline do not include dedicated recorder storage.
    // A completed legacy purge must never imply that those bytes are gone.
    if (await require('../broadcasts/private-source').hasObjectParts(db.getDb(), obj.id)) return false;
    const locations = await listLocations(obj.id);
    const lockerErasure = obj.app_id === 'locker' && md.no_restore === true;
    if (!lockerErasure && locations.some(l => l.provider === 'r2')) return false;
    const root = path.resolve(config.objects.path) + path.sep;
    // A turned picture (images/rotate.js) leaves retired generations, their `.original` links and possibly an
    // interrupted turn's staging beside the current copy; none of them is a location. Erase the whole family of
    // every key this object ever stored, except a file another object still points at.
    if (!await purgeGenerations(obj, locations, root)) return false;
    for (const l of locations) {
        if (l.provider !== 'local') {
            if (!lockerErasure) continue;
            // Locker expiry is erasure, not cache demotion: delete canonical and cached remote copies too.
            const storage = require('../vod/vod-storage');
            try {
                if (!await storage.deleteObject(l.provider, l.key) || await storage.headObject(l.provider, l.key)) return false;
            } catch { return false; }
            await db.run('DELETE FROM media_locations WHERE id = ?', [l.id]);
            continue;
        }
        // Retain the location until the bytes are gone: a denied or interrupted delete must be retried.
        if (!path.resolve(l.key).startsWith(root)) return false;
        try { fs.unlinkSync(l.key); } catch (e) { if (e.code !== 'ENOENT') return false; }
        await db.run('DELETE FROM media_locations WHERE id = ?', [l.id]);
    }
    // Its CMAF segments (F3.1) go with the bytes. A durable copy whose delete failed keeps its row, so this purge
    // is not marked done and the next pass retries it rather than losing the key.
    const tl = await require('./timeline').removeObject(obj.id);
    if (tl.pending) return false;
    // The turn receipts name who turned it (a user subject): they go once their files are gone.
    await db.run('DELETE FROM media_image_turn_receipts WHERE object_id = ?', [obj.id]);
    md.purged_at = new Date().toISOString();
    await db.run('UPDATE media_objects SET metadata = ?, updated_at = ov_now() WHERE id = ?', [JSON.stringify(md), obj.id]);
    return true;
}

/**
 * Unlink every generation file of a purged object: the families of its local locations, of every key its turn
 * receipts recorded and of its own stored path. A file named by another object's location or canonical key is
 * an active reference and stays. false when a file outside the objects root or a failed delete must be retried.
 */
async function purgeGenerations(obj, locations, root) {
    const { familyFiles } = require('../images/generations');
    const keys = new Set([objectFilePath(obj)]);
    for (const l of locations) if (l.provider === 'local' && l.key) keys.add(l.key);
    const receipts = await db.all('SELECT old_key, new_key FROM media_image_turn_receipts WHERE object_id = ?', [obj.id]);
    for (const r of receipts) for (const k of [r.old_key, r.new_key]) if (k) keys.add(k);
    const files = new Set();
    for (const key of keys) {
        if (!path.resolve(key).startsWith(root)) return false;
        let found;
        try { found = familyFiles(key); } catch { return false; }
        for (const f of found) files.add(f);
    }
    for (const file of files) {
        const forms = [...new Set([file, path.resolve(file)])];
        const marks = forms.map(() => '?').join(', ');
        const inUse = await db.get(`SELECT 1 AS used FROM media_locations WHERE provider = 'local' AND key IN (${marks}) AND object_id <> ?
                                    UNION ALL SELECT 1 FROM media_objects WHERE canonical_provider = 'local' AND canonical_key IN (${marks}) AND id <> ?
                                    LIMIT 1`, [...forms, obj.id, ...forms, obj.id]);
        if (inUse) continue;
        try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') return false; }
    }
    return true;
}

/**
 * Bytes counted against the tenant's quota: v1 files, ready native objects (in a developer project
 * also soft-deleted ones until purged) and the reservations of uploads in progress
 * (objects/namespaces.usage of the tenant's root, which is the whole tenant).
 */
async function usedBytes(appId, excludeId = null) {
    const app = await db.getApp(appId) || { app_id: appId };
    const u = await require('./namespaces').usage(app, db.rootNamespace(app), { excludeId });
    return u.used_bytes + u.reserved_bytes;
}

// ── Public shape ─────────────────────────────────────────────

/** Where a projected object is served today (the inherited public URL), or null. */
function legacyPublicUrl(obj) {
    const ref = parseLegacyRef(obj.legacy_ref);
    if (!ref) return null;
    const id = encodeURIComponent(ref.id);
    const p = { vod: `/v/${id}`, clip: `/c/${id}`, file: `/f/${id}`, thumbnail: `/t/${id}`, paste: `/p/${id}/screenshot`, avatar: `/p/${id}/screenshot` }[ref.kind];
    return p ? config.publicUrl + p : null;
}

/** The turn tag of a picture that can be turned by hand (images/rotate.js), or undefined for anything else. */
function turnTagOf(obj, locs) {
    if (!require('../images/rotate').IMAGE_TYPES.includes(String(obj.mime_type || '').toLowerCase())) return undefined;
    const local = locs.find((l) => l.provider === 'local');
    return local ? require('../images/generations').turnTagOf(obj.id, obj.content_hash, local.key) : null;
}

async function objectPublic(obj, { locations = true } = {}) {
    if (!obj) return null;
    const locs = await listLocations(obj.id);
    const turnTag = turnTagOf(obj, locs);
    const out = {
        id: obj.id,
        media_ref: { media_id: obj.id },
        legacy_ref: obj.legacy_ref || null,
        app_id: obj.app_id,
        namespace: obj.namespace,
        kind: obj.kind,
        owner: { subject: obj.owner_subject || null, app: obj.owner_app || null, user_id: obj.owner_user_id ?? null },
        visibility: obj.visibility,
        lifecycle_status: obj.lifecycle_status,
        mime_type: obj.mime_type,
        size_bytes: obj.size_bytes,
        content_hash: obj.content_hash || null,
        // A picture's committed generation (images/generations.js): what a turn click names in If-Match, so a new
        // click is told from a late retry even when a turn brought back the same bytes.
        ...(turnTag !== undefined ? { turn_tag: turnTag } : {}),
        metadata: parseJson(obj.metadata, {}),
        held: await isHeld(obj.id),
        // metadata / bytes_verified / playable, from this row and its copies' recorded checks (objects/readiness.js).
        readiness: await require('./readiness').compute(obj, locs),
        // A review that hides or quarantines an object closes its public URL too; a pending review is not public yet.
        review: {
            category: obj.review_category || null,
            status: obj.review_status || null,
            report_id: obj.review_report_id || null,
            hold_id: obj.review_hold_id || null,
            reviewed_at: obj.reviewed_at || null,
        },
        // Developer-project sandbox objects have no public URL: /download hands out signed ones.
        public_url: obj.visibility !== 'private' && obj.lifecycle_status === 'ready' && !await db.isSandboxTenant(obj.app_id)
            && obj.review_status !== 'pending' && !['sex_acts', 'minor_sexual'].includes(obj.review_category)
            ? (legacyPublicUrl(obj) || `${config.publicUrl}/o/${obj.id}`) : null,
        created_at: obj.created_at,
        updated_at: obj.updated_at,
        deleted_at: obj.deleted_at || null,
    };
    if (await db.isSandboxTenant(obj.app_id)) out.sandbox = true;
    // Where the bytes are, never the keys or paths themselves.
    if (locations) {
        out.locations = locs.map(l => ({
            provider: l.provider, storage_class: l.storage_class, state: l.state, size_bytes: l.size_bytes,
            verified_at: l.verified_at, canonical: l.provider === obj.canonical_provider,
        }));
    }
    return out;
}

module.exports = {
    KINDS, VISIBILITIES, LIFECYCLES, HOLD_KINDS, HeldError, AvatarInUseError,
    mimeFor, parseJson, legacyRef, parseLegacyRef, thumbFileFromUrl,
    getObject, getObjectByLegacyRef, resolveObject, listLocations, listHolds, inheritedHolds, isHeld, isHeldBelow, isHeldRow, contentRevisionOf,
    avatarRef, avatarRefsForSubject, adoptAvatar, releaseAvatar,
    createObject, updateObject, upsertLocation, setLocationState, setLocationVerdict, setLocationSize, recordCopyChecksum, setRelationship, setVariant, getVariant,
    vodProjection, clipProjection, fileProjection, thumbnailProjection,
    project, syncVod, syncClip, syncFile, sync, safeSync, withObject, withObjectOrRow, afterTierMove,
    placeHold, releaseHold, holdPublic,
    objectFilePath, softDelete, restore, purgeExpired, purgeOne, usedBytes,
    legacyPublicUrl, objectPublic,
};
