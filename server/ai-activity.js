'use strict';
/**
 * Media's AI at work producer (plan-ai-activity-1217, step 3): one anonymous `ai.activity` event for each
 * successful OpenVibe.AI picture-orientation observation on a verified public, ready image.
 *
 * The Contracts `ai.activity@1` payload is deliberately tiny: kind, site, minute-rounded UTC time, counts and
 * `actor: null`. Media never verifies the person's "Show my AI activity" consent, so no subject is ever named.
 * The event never carries a title, description, metadata, EXIF, prompt, answer, model, receipt, confidence,
 * storage key or tenant. Private, unlisted/link, sandbox, moderated, held, deleted, non-ready or missing objects
 * produce no event at all - private work is never counted, even anonymously.
 *
 * Semantics: one action is one successful, usable model answer (`rotation` 0/90/180/270 and a finite
 * confidence) that applies to the object's metadata or turns the pixels. Upright answers and
 * below-confidence answers count too because they updated the object's orientation record; dry looks,
 * disabled/off/budget/unavailable/unreadable answers and errors do not. A successful turned or upright
 * answer settles the object (`orientation_status`), so a later detect does not ask the model again and
 * emits nothing; a below-confidence answer stays "orientation unknown" and a later re-look is a new
 * observation (another action) when the model answers again.
 *
 * The outbox row is written inside a transaction through `server/events.js` `recordAiActivity`:
 * callers already inside a transaction join it (through a savepoint); otherwise this helper opens one.
 * Any outbox/transaction failure is swallowed and logged so picture orientation never breaks.
 */
const contracts = require('openvibe-contracts');

const EVENT_TYPE = 'ai.activity';
const KIND = 'image';
const SITE = 'media';
const ACTOR_SERVICE = 'media';
const MAX_OBJECT_ID = 128;
const OBJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const LEGACY_RE = /^legacy:[^:]+:(vod|clip):(\d+)$/;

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

/** Build the public-safe Contracts ai.activity@1 envelope for one Media image action. */
function envelopeFor(input = {}) {
    const { objectId, at } = input || {};
    const id = validObjectId(objectId);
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
        subject: { type: 'object', id },
        visibility: 'public',
        priority: 'low',
        payload,
    };
}

/**
 * Pure public-eligibility check for one media_objects row. Fails closed unless visibility is explicitly
 * public, the object is ready, not deleted, clear of moderation filters and, where present, public and an
 * image type. The database-backed helper also re-reads the row and checks app/share/hold state.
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
    if (obj.mime_type != null && !IMAGE_TYPES.includes(String(obj.mime_type).toLowerCase())) return false;
    return true;
}

/**
 * Record one image action for `object` (row or id) at `at` (default now). `appId`, when given, must be the
 * object's own tenant. Re-reads the object inside the transaction, verifies public eligibility, the app
 * exists and is not a sandbox, the legacy row/share audience is public when the object is a projected
 * VOD/clip, and no retention hold applies; then queues the envelope through Media's outbox. Returns the
 * queued envelope, or null when skipped/outbox off; never throws (outbox failures are logged and swallowed).
 */
async function recordImageActivity({ object, appId, at } = {}, deps = {}) {
    const log = deps.log || console;
    const events = deps.events || require('./events');
    const database = deps.db && (typeof deps.db.getDb === 'function' || typeof deps.db.prepare === 'function')
        ? deps.db
        : require('./db/database');
    const objectId = typeof object === 'string' ? object : (object && typeof object === 'object' ? object.id : null);
    if (typeof objectId !== 'string' || !objectId) return null;
    try {
        const handle = typeof database.getDb === 'function' ? database.getDb() : database;
        return await handle.tx(async () => {
            const fresh = await handle.prepare('SELECT * FROM media_objects WHERE id = ? FOR UPDATE').get(objectId);
            if (!fresh || !isEligibleImageObject(fresh)) return null;
            const resolvedAppId = appId == null ? fresh.app_id : String(appId);
            if (!fresh.app_id || resolvedAppId !== fresh.app_id) return null;
            const app = await handle.prepare('SELECT app_id, env FROM apps WHERE app_id = ?').get(resolvedAppId);
            if (!app || (app.env != null && app.env !== 'production')) return null;
            if (fresh.legacy_ref) {
                const legacy = LEGACY_RE.exec(String(fresh.legacy_ref));
                if (legacy) {
                    const kind = legacy[1];
                    const rid = legacy[2];
                    const table = kind === 'vod' ? 'vods' : 'clips';
                    const row = await handle.prepare(`SELECT visibility, is_public FROM ${table} WHERE id = ? AND app_id = ?`)
                        .get(Number(rid), fresh.app_id);
                    if (!row) return null;
                    const visibility = row.visibility || (row.is_public ? 'public' : 'private');
                    if (visibility !== 'public') return null;
                    if (row.is_public != null && Number(row.is_public) !== 1) return null;
                    const share = await handle.prepare('SELECT audience FROM shares WHERE service = ? AND kind = ? AND resource_id = ?')
                        .get('media', kind, rid);
                    if (share && share.audience !== 'public') return null;
                }
            }
            const held = await handle.prepare('SELECT 1 AS held FROM media_holds WHERE object_id = ? AND released_at IS NULL LIMIT 1')
                .get(fresh.id);
            if (held) return null;
            const env = envelopeFor({ objectId: fresh.id, at: at == null ? Date.now() : at });
            const queued = await events.recordAiActivity(env);
            return queued == null ? null : queued;
        });
    } catch (err) {
        log.warn(`[AI activity] ${objectId}: not recorded (${String((err && err.message) || err).slice(0, 160)})`);
        return null;
    }
}

const emitImageActivity = recordImageActivity;

module.exports = {
    EVENT_TYPE, KIND, SITE, IMAGE_TYPES, MAX_OBJECT_ID,
    minuteFloor, envelopeFor, isEligibleImageObject, recordImageActivity, emitImageActivity,
};
