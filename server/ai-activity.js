'use strict';
/**
 * Media's AI at work producer (plan-ai-activity-1217, step 3): one anonymous internal `ai.activity`
 * event for each successful OpenVibe.AI picture-orientation observation on a verified public, ready image.
 *
 * The Contracts `ai.activity@1` payload is deliberately tiny: kind, site, minute-rounded UTC time, counts and
 * `actor: null`. Media never verifies the person's "Show my AI activity" consent, so no subject is ever named.
 * The envelope is service-only and internal: actor and subject are Media itself (never the picture id), so a
 * raw picture-linked event can never surface in public reads or replay; Network publishes only its anonymous
 * rollups. The event never carries a title, description, metadata, EXIF, prompt, answer, model, receipt,
 * confidence, storage key or tenant. Private, unlisted/link, unknown, sandbox, moderated, held, deleted,
 * non-ready or missing objects produce no event at all - private work is never counted, even anonymously.
 * Eligibility is checked at model dispatch, inside the state-commit transaction and again before outbox
 * delivery (the binding table holds the object id only inside Media; it never enters the event).
 *
 * Semantics: one action is one successful, usable model answer (`rotation` 0/90/180/270 and a finite
 * confidence) that applies to the object's metadata or turns the pixels. Upright answers and
 * below-confidence answers count too because they updated the object's orientation record; dry looks,
 * disabled/off/budget/unavailable/unreadable answers and errors do not. A successful turned or upright
 * answer settles the object (`orientation_status`), so a later detect does not ask the model again and
 * emits nothing; a below-confidence answer stays "orientation unknown" and a later re-look is a new
 * observation (another action) when the model answers again.
 *
 * The outbox row and its internal object binding are written inside a transaction through `server/events.js`
 * `recordAiActivity`: callers already inside a transaction join it (through a savepoint); otherwise this
 * helper opens one. Any outbox/transaction failure is swallowed and logged so picture orientation never
 * breaks.
 */
const contracts = require('openvibe-contracts');

const EVENT_TYPE = 'ai.activity';
const KIND = 'image';
const SITE = 'media';
const ACTOR_SERVICE = 'media';
const MAX_OBJECT_ID = 128;
const OBJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

function validObjectId(objectId) {
    if (typeof objectId !== 'string') throw new TypeError('ai.activity: objectId must be a non-empty string');
    if (!objectId || objectId.length > MAX_OBJECT_ID || !OBJECT_ID_RE.test(objectId)) {
        throw new TypeError('ai.activity: objectId must be a bounded public object id');
    }
    return objectId;
}

/** UTC timestamp rounded down to the minute, as `YYYY-MM-DDTHH:MM:00.000Z` (Contracts ai.activity@1 pattern). */
function minuteFloor(at) {
    let date;
    if (at instanceof Date) date = at;
    else if (typeof at === 'number' && Number.isFinite(at)) date = new Date(at);
    else if (typeof at === 'string' && at.trim()) date = new Date(at);
    else throw new TypeError('ai.activity: at must be a date, ISO time or epoch milliseconds');
    const ms = date.getTime();
    if (!Number.isFinite(ms)) throw new Error('ai.activity: at is not a valid time');
    return new Date(Math.floor(ms / 60000) * 60000).toISOString().slice(0, 16) + ':00.000Z';
}

/** Build the Contracts ai.activity@1 envelope for one Media image action: anonymous and internal only. */
function envelopeFor(input = {}) {
    const { at } = input || {};
    const payload = {
        kind: KIND,
        site: SITE,
        at: minuteFloor(at),
        counts: { actions: 1 },
        actor: null,
    };
    const check = contracts.validate('ai.activity@1', payload);
    if (!check.valid) throw new Error(`ai.activity: invalid payload (${check.errors.map((e) => `${e.path} ${e.message}`).join('; ')})`);
    return {
        event_type: EVENT_TYPE,
        actor: { type: 'service', id: ACTOR_SERVICE },
        subject: { type: 'service', id: ACTOR_SERVICE },
        visibility: 'internal',
        priority: 'low',
        payload,
    };
}

/**
 * Pure public-eligibility check for one media_objects row. Fails closed unless visibility is explicitly
 * public, the object is ready, not deleted, clear of moderation filters and a supported image type.
 */
function isEligibleImageObject(obj) {
    if (!obj || typeof obj !== 'object') return false;
    try { validObjectId(obj.id); } catch { return false; }
    if (obj.visibility !== 'public') return false;
    if (obj.lifecycle_status !== 'ready') return false;
    if (obj.deleted_at != null && obj.deleted_at !== '') return false;
    if (obj.review_status != null && obj.review_status !== 'clear') return false;
    if (obj.review_category != null && obj.review_category !== 'fine') return false;
    if (obj.is_public != null && Number(obj.is_public) !== 1) return false;
    if (!IMAGE_TYPES.includes(String(obj.mime_type || '').toLowerCase())) return false;
    return true;
}

/** Fail-closed eligibility for callers that cannot handle a storage error. */
async function isEligibleActivity(raw, obj) {
    if (!isEligibleImageObject(obj)) return false;
    try { return await eligibilityState(raw, obj.id); } catch { return false; }
}

/**
 * All authorities must agree in one database snapshot. A definitive withdrawal
 * is false; a read failure throws so the relay keeps this row's binding and retries.
 */
async function eligibilityState(raw, objectId) {
    if (!raw || typeof raw.prepare !== 'function') return false;
    try { validObjectId(objectId); } catch { return false; }
    const row = await raw.prepare(`WITH parsed AS (
        SELECT o.*, regexp_match(o.legacy_ref, '^legacy:[^:]+:(vod|clip):([0-9]{1,19})$') AS legacy
        FROM media_objects o WHERE o.id = ?
    ), candidate AS (
        SELECT p.*, CASE WHEN p.legacy[2]::numeric <= 9223372036854775807 THEN p.legacy[2]::bigint END AS legacy_id
        FROM parsed p
    )
    SELECT 1 AS eligible FROM candidate o JOIN apps a ON a.app_id = o.app_id
    WHERE o.visibility = 'public' AND o.lifecycle_status = 'ready' AND COALESCE(o.deleted_at, '') = ''
      AND (o.review_status IS NULL OR o.review_status = 'clear')
      AND (o.review_category IS NULL OR o.review_category = 'fine')
      AND lower(o.mime_type) IN ('image/jpeg', 'image/png', 'image/webp')
      AND COALESCE(a.env, 'production') = 'production'
      AND (NULLIF(btrim(o.legacy_ref), '') IS NULL OR (
          EXISTS (
              SELECT 1 FROM vods v WHERE o.legacy[1] = 'vod' AND v.id = o.legacy_id
                  AND v.app_id = o.app_id
                  AND COALESCE(NULLIF(v.visibility, ''), CASE WHEN v.is_public = 1 THEN 'public' ELSE 'private' END) = 'public'
                  AND (v.is_public IS NULL OR v.is_public = 1)
              UNION ALL
              SELECT 1 FROM clips c WHERE o.legacy[1] = 'clip' AND c.id = o.legacy_id
                  AND c.app_id = o.app_id
                  AND COALESCE(NULLIF(c.visibility, ''), CASE WHEN c.is_public = 1 THEN 'public' ELSE 'private' END) = 'public'
                  AND (c.is_public IS NULL OR c.is_public = 1)
          )
          AND NOT EXISTS (
              SELECT 1 FROM shares s WHERE s.service = 'media' AND s.kind = o.legacy[1]
                  AND s.resource_id = o.legacy[2] AND s.audience <> 'public'
          )
      ))
      AND NOT ${require('./db/database').heldSql('o.id')}`).get(objectId);
    return Boolean(row);
}

/** Whether an object id still passes full eligibility right now (dispatch and delivery checks). */
async function eligibleById(raw, objectId) {
    try { return await eligibilityState(raw, objectId); } catch { return false; }
}

/**
 * Record one image action for `object` (row or id) at `at` (default now). `appId`, when given, must be the
 * object's own tenant. Re-reads the object inside the transaction with a row lock, verifies full public
 * eligibility, app production state, legacy share audience and absence of holds; then queues the anonymous
 * internal envelope and its internal object binding through Media's outbox. Returns the queued envelope,
 * or null when skipped/outbox off; never throws (outbox failures are logged and swallowed).
 */
async function recordImageActivity({ object, appId, at } = {}, deps = {}) {
    const log = deps.log || console;
    const events = deps.events || require('./events');
    const database = deps.db && (typeof deps.db.getDb === 'function' || typeof deps.db.prepare === 'function')
        ? deps.db
        : require('./db/database');
    const raw = typeof database.getDb === 'function' ? database.getDb() : database;
    const objectId = typeof object === 'string' ? object : (object && typeof object === 'object' ? object.id : null);
    if (typeof objectId !== 'string' || !objectId) return null;
    try {
        validObjectId(objectId);
        return await raw.tx(async () => {
            const fresh = await raw.prepare('SELECT * FROM media_objects WHERE id = ? FOR UPDATE').get(objectId);
            if (!fresh) return null;
            const resolvedAppId = appId == null ? fresh.app_id : String(appId);
            if (!fresh.app_id || resolvedAppId !== fresh.app_id) return null;
            if (!await isEligibleActivity(raw, fresh)) return null;
            const env = envelopeFor({ at: at == null ? Date.now() : at });
            const queued = await events.recordAiActivity(env, { objectId: fresh.id });
            return queued == null ? null : queued;
        });
    } catch (err) {
        log.warn(`[AI activity] ${objectId}: not recorded (${String((err && err.message) || err).slice(0, 160)})`);
        return null;
    }
}

const emitImageActivity = recordImageActivity;

module.exports = {
    EVENT_TYPE, KIND, SITE, ACTOR_SERVICE, IMAGE_TYPES, MAX_OBJECT_ID,
    minuteFloor, envelopeFor, isEligibleImageObject, isEligibleActivity, eligibilityState, eligibleById, recordImageActivity, emitImageActivity,
};
