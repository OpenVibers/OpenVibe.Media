'use strict';
/**
 * The model that says which way is up (pictures, 2026-11-11 part 3).
 *
 * Media makes a 256 px copy of a stored picture and asks OpenVibe.AI's `pics.orientation` detector, which answers
 * 0, 90, 180 or 270 degrees with a confidence, under the owner's method, cap, budget and confidence threshold. It runs
 * only on a picture whose EXIF did not settle the orientation (no orientation value, or details already removed) and
 * only when the owner has turned the detector on: when it is off, the answer is "off" and nothing changes.
 *
 * Above the owner's confidence the picture is turned with the same code as a hand turn, and the answer, the model, the
 * confidence and the run's receipt are kept in its metadata. Below it, nothing is turned; the picture stays marked
 * "orientation unknown" so a later run may look again.
 *
 * Every answer commit is bound to the source row revision loaded before the model call (content hash/size,
 * metadata, canonical location, lifecycle): two overlapping looks can never rotate pixels twice or emit two
 * events, and a manual rotation/edit made while the model is answering wins over the stale answer. Public-work
 * eligibility is checked at dispatch, inside the commit transaction (after the row lock) and the outbox relay
 * rechecks it before delivery.
 */
const fs = require('fs');
const crypto = require('crypto');
const aiActivity = require('../ai-activity');
const model = require('../objects/model');
const { rotateObject, rotationTransaction, reconcileLocalCopy } = require('./rotate');

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const THUMB = 256;
const OFF_TTL_MS = 60_000;

let tokenClient = null;
let lastOffAt = 0;

/** The local copy of the picture, or null: a remote-only object is left to the owner's next repair. */
async function localFile(obj) {
    const locations = await model.listLocations(obj.id);
    const local = locations.find((l) => l.provider === 'local' && l.state === 'present' && l.key && fs.existsSync(l.key));
    return local ? local.key : null;
}

/** A 256 px JPEG copy for the model: the pixels as stored, no EXIF turn (the detector's question is the pixels). */
async function thumbnail(input, { sharp = null } = {}) {
    const lib = sharp || require('sharp');
    const bytes = await lib(input, { limitInputPixels: 40_000_000, failOn: 'error', animated: false })
        .resize({ width: THUMB, height: THUMB, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 80 })
        .toBuffer();
    return { dataUrl: `data:image/jpeg;base64,${bytes.toString('base64')}`, bytes };
}

const CONFIDENCE_LABELS = { high: 0.9, medium: 0.6, low: 0.3 };

/** A finite JSON number or numeric string; null/empty/booleans/arrays are malformed, not zero. */
function finiteNumber(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text) return null;
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
}

/** A clockwise quarter-turn answer: 0/90/180/270, or its degrees/quarter_turns/unit aliases. */
function parseRotation(value) {
    let n = null;
    if (typeof value === 'number') n = Number.isFinite(value) ? value : null;
    else if (typeof value === 'string') {
        const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(?:°|deg(?:rees?)?)?$/i.exec(value.trim());
        if (match) n = Number(match[1]);
    }
    if (n == null || !Number.isFinite(n)) return null;
    const quarters = n / 90;
    if (Math.abs(quarters - Math.round(quarters)) > 1e-9) return null;
    return ((Math.round(quarters) % 4) + 4) % 4 * 90;
}

function parseQuarterTurns(value) {
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    const n = finiteNumber(value);
    if (n == null || !Number.isInteger(n)) return null;
    return ((n % 4) + 4) % 4 * 90;
}

/** Confidence in [0,1], preserving genuine zero and the high/medium/low aliases. */
function parseConfidence(value) {
    if (typeof value === 'string') {
        const label = value.trim().toLowerCase();
        if (Object.prototype.hasOwnProperty.call(CONFIDENCE_LABELS, label)) return CONFIDENCE_LABELS[label];
    }
    const n = finiteNumber(value);
    if (n == null || n < 0 || n > 1) return null;
    return n;
}

function parseOrientationAnswer(body) {
    const b = body && typeof body === 'object' ? body : {};
    let rotation = null;
    if (b.rotation != null) rotation = parseRotation(b.rotation);
    else if (b.degrees != null) rotation = parseRotation(b.degrees);
    else if (b.quarter_turns != null) rotation = parseQuarterTurns(b.quarter_turns);
    const confidence = parseConfidence(b.confidence);
    const threshold = parseConfidence(b.setting && typeof b.setting === 'object' ? b.setting.confidence : null);
    return { rotation, confidence, threshold };
}

/** The material source state a model answer is committed against (visibility is checked separately). */
function objectRevision(obj) {
    if (!obj) return null;
    const metadata = typeof obj.metadata === 'string' ? obj.metadata : JSON.stringify(obj.metadata || {});
    return JSON.stringify({
        id: obj.id || null,
        metadata,
        content_hash: obj.content_hash || null,
        size_bytes: Number(obj.size_bytes) || 0,
        canonical_provider: obj.canonical_provider || null,
        canonical_key: obj.canonical_key || null,
        legacy_ref: obj.legacy_ref || null,
        lifecycle_status: obj.lifecycle_status || null,
        deleted_at: obj.deleted_at || null,
    });
}

function createDetector({ config, db, log = console, fetchImpl = globalThis.fetch, sharp = null, clock = { now: () => Date.now() } }) {
    const ai = config.ai || {};
    const enabled = Boolean(ai.internalUrl && ai.clientSecret) && config.orientation.enabled !== false;
    const rawDb = () => (typeof db.getDb === 'function' ? db.getDb() : db);

    function tokensFor() {
        if (!enabled) return null;
        if (!tokenClient) {
            const { createServiceTokenClient } = require('openvibe-sdk/auth');
            tokenClient = createServiceTokenClient({
                tokenUrl: `${config.network.internalUrl}/oauth/token`,
                clientId: ai.clientId || 'media', clientSecret: ai.clientSecret,
                audience: ai.audience || 'openvibe.ai', scope: 'ai.run.create', fetch: fetchImpl,
            });
        }
        return tokenClient;
    }

    async function ask(dataUrl, onDispatch = null) {
        const tokens = tokensFor();
        const token = await tokens.getToken();
        // Final public-work eligibility snapshot at the actual model dispatch handoff (after auth/token awaits).
        if (typeof onDispatch === 'function') await onDispatch();
        const res = await fetchImpl(`${ai.internalUrl}/api/v1/vision/orientation`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ image: { data_url: dataUrl } }),
            signal: AbortSignal.timeout(ai.timeoutMs || 60000),
        });
        const body = await res.json().catch(() => null);
        return { status: res.status, body };
    }

    function inTx(fn) {
        return rawDb().tx(fn);
    }

    async function refreshObject(obj) {
        if (obj && obj.id && typeof model.getObject === 'function') {
            const stored = await model.getObject(obj.id).catch(() => null);
            if (stored) return stored;
        }
        return obj;
    }

    async function lockedCurrent(id) {
        return await rawDb().prepare('SELECT * FROM media_objects WHERE id = ? FOR UPDATE').get(id);
    }

    /**
     * Restore a committed generation left under an uncommitted sibling before this look reads
     * its bytes. If the row moved while waiting for the lock, the look is stale.
     */
    async function ensureCommittedFile(source, file) {
        const expected = source && source.content_hash ? String(source.content_hash) : null;
        if (!expected || !file) return true;
        let actual;
        try { actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return true; }
        if (actual === expected) return true;
        let moved = false;
        let restored = false;
        await rawDb().tx(async () => {
            const current = await lockedCurrent(source.id);
            if (!current || objectRevision(current) !== objectRevision(source)) { moved = true; return; }
            const liveFile = await localFile(current);
            if (!liveFile) { moved = true; return; }
            restored = await reconcileLocalCopy(liveFile, expected);
        });
        return !moved && restored;
    }

    /** Apply a metadata change only when the locked row still matches `source`; null means it moved. */
    async function updateMetadataIfUnchanged(source, build) {
        const raw = rawDb();
        const expected = objectRevision(source);
        let updated = null;
        await inTx(async () => {
            const current = await lockedCurrent(source.id);
            if (!current || objectRevision(current) !== expected) return;
            const md = model.parseJson(current.metadata, {});
            await model.updateObject(current.id, { metadata: build(md, current) });
            updated = await model.getObject(current.id);
        });
        return updated;
    }

    // One verified public image action is announced after a usable model answer updated/turned the picture; an
    // outbox or validation failure is logged and swallowed so orientation still answers and turns normally.
    async function emitImageActivity(obj, at) {
        try {
            return await aiActivity.recordImageActivity({ object: obj, appId: obj && obj.app_id, at }, { log });
        } catch (err) {
            log.warn(`[Orientation] ${obj && obj.id}: ai.activity not recorded (${String((err && err.message) || err).slice(0, 160)})`);
            return null;
        }
    }

    /**
     * Look at one object and, above the owner's confidence, turn it. `apply` false is a dry look (the try page and the
     * batch's first pass): it answers what the model said and changes nothing.
     * → { scanned: true, status, rotation, confidence, turned } | { scanned: false, reason }
     */
    async function detect(input, { apply = true } = {}) {
        let source = await refreshObject(input);
        if (!source || source.lifecycle_status !== 'ready' || !IMAGE_TYPES.includes(String(source.mime_type || '').toLowerCase())) {
            return { scanned: false, reason: 'not_image' };
        }
        let md = model.parseJson(source.metadata, {});
        if (md.orientation_status && md.orientation_status !== 'orientation unknown') return { scanned: false, reason: 'already_settled' };
        const file = await localFile(source);
        if (!file) return { scanned: false, reason: 'no_local_copy' };
        // EXIF did settle it: the pixels are the source of truth and the detector is not asked.
        const meta = await (sharp || require('sharp'))(file, { limitInputPixels: 40_000_000, failOn: 'error', animated: false }).metadata();
        if (meta.orientation && Number(meta.orientation) >= 1 && Number(meta.orientation) <= 8) {
            if (apply && md.orientation_status !== 'orientation applied') {
                await updateMetadataIfUnchanged(source, (curMd) => ({ ...curMd, orientation_status: 'orientation applied', orientation_source: 'exif' }));
            }
            return { scanned: false, reason: 'exif' };
        }
        // A no-EXIF picture is "orientation unknown" from the moment it is seen: a later batch can find it even when
        // the detector is off now or the answer is below the threshold.
        if (apply && md.orientation_status !== 'orientation unknown') {
            const marked = await updateMetadataIfUnchanged(source, (curMd) => ({ ...curMd, orientation_status: 'orientation unknown', orientation_source: 'none' }));
            if (!marked) return { scanned: false, reason: 'stale' };
            source = marked;
        }
        // Re-read before dispatch so this look is bound to the current source revision and catches a settled row.
        source = await refreshObject(source);
        if (!source || source.lifecycle_status !== 'ready' || !IMAGE_TYPES.includes(String(source.mime_type || '').toLowerCase())) {
            return { scanned: false, reason: 'not_image' };
        }
        md = model.parseJson(source.metadata, {});
        if (md.orientation_status && md.orientation_status !== 'orientation unknown') return { scanned: false, reason: 'already_settled' };
        const sourceRevision = objectRevision(source);
        // Marked before the detector is even configured: a picture seen while the feature is off or unconfigured is
        // still found by the batch on the day the owner turns it on.
        if (!enabled) return { scanned: false, reason: 'disabled' };
        if (!apply) return { scanned: true, rotation: null, confidence: null, turned: false };
        // A detector that just answered "off" is not asked again for a minute: one uploader's picture does not need
        // an AI request while the owner has the feature off.
        if (clock.now() - lastOffAt < OFF_TTL_MS) return { scanned: false, reason: 'off' };
        // Bind the bytes actually analyzed to this revision: a manual turn or file rewrite while the model
        // answers changes both the row revision and the bytes, so the stale answer cannot be published.
        if (!await ensureCommittedFile(source, file)) return { scanned: false, reason: 'stale' };
        let inputBytes;
        let analyzedHash;
        try {
            inputBytes = fs.readFileSync(file);
            analyzedHash = crypto.createHash('sha256').update(inputBytes).digest('hex');
        } catch (err) {
            log.warn(`[Orientation] ${source.id}: local copy unreadable (${String((err && err.message) || err).slice(0, 160)})`);
            return { scanned: false, reason: 'no_local_copy' };
        }
        let dispatchEligible = false;
        const snapshotDispatchEligibility = async () => {
            try { dispatchEligible = await aiActivity.eligibilityState(rawDb(), source.id) === true; }
            catch { dispatchEligible = false; }
        };
        let answer;
        try {
            const thumb = await thumbnail(inputBytes, { sharp });
            answer = await ask(thumb.dataUrl, snapshotDispatchEligibility);
        } catch (err) {
            log.warn(`[Orientation] ${source.id}: OpenVibe.AI did not answer (${String((err && err.message) || err).slice(0, 160)})`);
            return { scanned: true, status: 'unavailable', turned: false };
        }
        if (answer.status === 429) return { scanned: false, reason: 'budget' };
        if (!answer.body || answer.body.method === 'off') { lastOffAt = clock.now(); return { scanned: false, reason: 'off' }; }
        if (!answer.body.answered) return { scanned: true, status: 'unavailable', turned: false };
        const { rotation, confidence, threshold } = parseOrientationAnswer(answer.body);
        const answerAt = clock.now();
        const ranAt = new Date(answerAt).toISOString();
        const cost = finiteNumber(answer.body.cost_usd);
        const attempted = {
            orientation_checked_at: ranAt,
            orientation_model_rotation: rotation,
            orientation_model_confidence: confidence,
            orientation_model: answer.body.model || null,
            orientation_receipt: answer.body.receipt_id || null,
            orientation_cost_usd: cost == null ? null : cost,
        };
        if (rotation == null || confidence == null || threshold == null) {
            let stale = false;
            await inTx(async () => {
                const current = await lockedCurrent(source.id);
                if (!current || objectRevision(current) !== sourceRevision) { stale = true; return; }
                const liveFile = await localFile(current);
                if (!liveFile) { stale = true; return; }
                if (current.content_hash && !await reconcileLocalCopy(liveFile, String(current.content_hash))) { stale = true; return; }
                if (crypto.createHash('sha256').update(fs.readFileSync(liveFile)).digest('hex') !== analyzedHash) { stale = true; return; }
                const curMd = model.parseJson(current.metadata, {});
                await model.updateObject(current.id, {
                    metadata: { ...curMd, ...attempted, orientation_status: 'orientation unknown', orientation_reason: 'model answer unusable' },
                });
            });
            if (stale) return { scanned: false, reason: 'stale' };
            return { scanned: true, status: 'unreadable', rotation: null, confidence: null, turned: false };
        }

        let outcome = null;
        const raw = rawDb();
        await rotationTransaction(raw, async (stage) => {
            const current = await lockedCurrent(source.id);
            if (!current || objectRevision(current) !== sourceRevision) { outcome = { stale: true }; return; }
            const liveFile = await localFile(current);
            if (!liveFile) { outcome = { stale: true }; return; }
            if (current.content_hash && !await reconcileLocalCopy(liveFile, String(current.content_hash))) { outcome = { stale: true }; return; }
            if (crypto.createHash('sha256').update(fs.readFileSync(liveFile)).digest('hex') !== analyzedHash) { outcome = { stale: true }; return; }
            const curMd = model.parseJson(current.metadata, {});
            const commitEligible = dispatchEligible && await aiActivity.isEligibleActivity(raw, current).catch(() => false);
            const confident = confidence >= threshold;
            if (rotation !== 0 && confident) {
                const turned = await rotateObject(current, rotation, {
                    by: 'svc:media:orientation', stage,
                    extraMetadata: { ...attempted, orientation_source: 'model' },
                });
                if (commitEligible) await emitImageActivity(current, answerAt);
                outcome = { status: 'turned', rotation, confidence, turned: true, object: turned };
                return;
            }
            // Both a turn and an upright result must clear the threshold: zero confidence or a missing/malformed
            // threshold never settles the picture as upright.
            const upright = rotation === 0 && confident;
            await model.updateObject(current.id, {
                metadata: {
                    ...curMd, ...attempted,
                    orientation_status: upright ? 'orientation checked' : 'orientation unknown',
                    orientation_source: upright ? 'model' : 'below_confidence',
                },
            });
            if (commitEligible) await emitImageActivity(current, answerAt);
            outcome = { status: upright ? 'upright' : 'below_confidence', rotation, confidence, turned: false };
        });
        if (outcome.stale) return { scanned: false, reason: 'stale' };
        if (outcome.status === 'turned') {
            try {
                const app = await db.getApp(source.app_id);
                if (app) await require('../objects/namespaces').reconcileChain(app, source.namespace);
            } catch { /* the hourly reconcile catches it */ }
        }
        return { scanned: true, ...outcome };
    }

    return { enabled, detect };
}

module.exports = { createDetector, thumbnail, objectRevision, parseOrientationAnswer };
