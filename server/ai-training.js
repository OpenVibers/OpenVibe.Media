'use strict';
/**
 * "Use my public posts for AI training" (OpenVibe.Network) on Media's public surfaces. When the uploader of an item
 * turned it off, its watch page (/v/:id, /c/:id, and their Markdown twins), its bytes (/o/:id, its HLS playlists and
 * segments, /v and /c bytes) and /llms-full.txt say no to AI training: X-Robots-Tag noai, noimageai on the answer, the
 * same words in the page's robots meta (openvibe-shared shell.page({ train: false })), and the item left out of
 * /llms-full.txt. Nothing is hidden or noindexed: the item stays public and searchable.
 *
 * The reader is openvibe-sdk/ai-training (one kept answer per person, the newest revision, fails closed). The uploader
 * is the media object's owner_subject. A clip is also its source's: the owner of the VOD or recording it was cut from
 * (its clip_of object, or its vods row) is asked too, and both must allow it, so an AI clip or somebody else's clip of
 * an uploader who said no says no as well. An item with no person as its owner (an app's, an AI clip of an app's
 * video) has nobody's switch and is unchanged. An owner that could not be read is off: the lookup failed, the object is
 * gone, the row was never projected to an object, or the object names its person only by Live's own user id
 * (owner_user_id) and the owner-subject job has not learned their Network subject yet.
 *
 *   page    mayTrain(owner): may wait for one Network check (at most one per person in flight, kept for 5 minutes)
 *   bytes   mayTrain(owner, { wait: false }): only the answer already kept; while a check is on its way (a person not
 *           known yet, or the 5-minute recheck) the last answer stands (none: off), so a file request never waits for
 *           or causes a Network call of its own
 *   event   applyEvent(network.ai_training.changed@1), from POST /internal/events (server/revocations.js)
 *
 * Off unless MEDIA_AI_TRAINING_SIGNALS=1 (grant: media network.ai_training.read, audience openvibe.network; the
 * Events subscription to network.ai_training.changed is made at boot with the others). Off, nothing changes.
 */
const USER = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const EVENT_TYPE = 'network.ai_training.changed';

let reader = null;
const inflight = new Map();   // subject -> the one check on its way for them
// subject -> what the reader last answered for them, for bytes while a recheck is on its way (an off event moves it at
// once; an "on" comes only from the reader's own answer). Bounded like the reader's own store.
const lastSaid = new Map();
const MAX_PEOPLE = 50_000;
function said(subject, yes) {
    lastSaid.delete(subject);
    lastSaid.set(subject, yes);
    while (lastSaid.size > MAX_PEOPLE) lastSaid.delete(lastSaid.keys().next().value);
}
const listeners = new Set();

const enabled = () => ['1', 'true', 'on'].includes(String(process.env.MEDIA_AI_TRAINING_SIGNALS || '').toLowerCase());

function current() {
    if (!enabled()) return null;
    if (reader) return reader;
    const config = require('./config');
    const clientSecret = process.env.OV_OAUTH_CLIENT_SECRET || '';
    const tokens = clientSecret ? require('openvibe-sdk/auth').createServiceTokenClient({
        tokenUrl: `${config.network.internalUrl}/oauth/token`, clientId: process.env.OV_OAUTH_CLIENT_ID || 'media', clientSecret,
    }) : null;
    // No service secret: no token, so the reader answers off for every person (it fails closed).
    reader = require('openvibe-sdk/ai-training').createAiTraining({
        networkUrl: config.network.internalUrl,
        token: () => (tokens ? tokens.getToken({ audience: 'openvibe.network', scope: 'network.ai_training.read' }) : null),
    });
    return reader;
}

/** One check per person at a time: two requests for the same uploader share it. */
function ask(r, subject) {
    let p = inflight.get(subject);
    if (!p) {
        p = r.allowed(subject).catch(() => false).then((yes) => { said(subject, yes); return yes; })
            .finally(() => { if (inflight.get(subject) === p) inflight.delete(subject); });
        inflight.set(subject, p);
    }
    return p;
}

// A kept answer settles in microtasks; a Network check needs I/O, so it is still on its way at the next turn.
const NOT_YET = Symbol('not yet');
const nextTurn = () => new Promise((resolve) => setImmediate(resolve, NOT_YET));

/**
 * May this owner's item be used for AI training? owner: a subject, null (no owner), undefined (the lookup failed), or
 * an array of them (every one must allow it: a clip and its source). True whenever the switch is off here or nobody's
 * switch applies.
 */
async function mayTrain(owner, opts = {}) {
    if (Array.isArray(owner)) {
        if (!current()) return true;
        const each = await Promise.all(owner.map((o) => mayTrainOne(o, opts)));
        return each.every((yes) => yes === true);
    }
    return mayTrainOne(owner, opts);
}

async function mayTrainOne(owner, { wait = true } = {}) {
    const r = current();
    if (!r) return true;
    if (owner === undefined) return false;
    if (typeof owner !== 'string' || !USER.test(owner)) return true;
    const p = ask(r, owner);
    if (wait) return await p;
    const got = await Promise.race([p, nextTurn()]);
    return got === NOT_YET ? lastSaid.get(owner) === true : got === true;
}

/**
 * Is this app-local user id a Network person whose subject Media has not learned yet? Only the tenants whose user ids
 * the owner-subject job resolves through Network (server/objects/owner-subject.js SOURCE_SYSTEMS: Live) name people;
 * another app's own user id names nobody on Network.
 */
function unresolvedPerson(app, userId) {
    const systems = require('./objects/owner-subject').SOURCE_SYSTEMS;
    return userId != null && Object.prototype.hasOwnProperty.call(systems, String(app || ''));
}

/** A media_objects row's owner as mayTrain takes it: its subject, undefined while its person is named only by an app's
 *  own user id (not resolved to a Network subject yet), null when nobody is named. */
function ownerOfObjectRow(o) {
    if (o.owner_subject) return o.owner_subject;
    return unresolvedPerson(o.owner_app || o.app_id, o.owner_user_id) ? undefined : null;
}

/**
 * The owners that decide for each media object: its own, and the owner of every object it is a clip_of (the VOD or
 * recording it was cut from). → Map(id → [owner…]); an object that is not there is missing from the map. Null when the
 * lookup failed.
 */
async function ownersOfObjects(ids) {
    const list = [...new Set((ids || []).filter((id) => typeof id === 'string' && id))];
    const out = new Map();
    if (!list.length) return out;
    try {
        const db = require('./db/database');
        const marks = list.map(() => '?').join(',');
        const own = await db.all(`SELECT id, app_id, owner_app, owner_subject, owner_user_id FROM media_objects WHERE id IN (${marks})`, list);
        for (const o of own) out.set(o.id, [ownerOfObjectRow(o)]);
        const sources = await db.all(`SELECT r.from_object_id AS id, s.id AS source_id, s.app_id, s.owner_app, s.owner_subject, s.owner_user_id
            FROM media_relationships r LEFT JOIN media_objects s ON s.id = r.to_object_id
            WHERE r.relation = 'clip_of' AND r.from_object_id IN (${marks})`, list);
        // A source that is not there any more could not be read: off.
        for (const s of sources) if (out.has(s.id)) out.get(s.id).push(s.source_id ? ownerOfObjectRow(s) : undefined);
        return out;
    } catch {
        return null;
    }
}

/**
 * The owners of vods/clips rows ({ kind, row }), as mayTrain takes them, in order: the row's object's (and its clip_of
 * source's), and for a clip the source VOD row's too. A row with no object yet (never projected) is its user_id's: a
 * person not known yet (off) in a tenant whose user ids are Network people, else nobody. Null when the lookup failed (every row is then off).
 */
async function ownersOfRows(items) {
    if (!current()) return items.map(() => [null]);
    try {
        const db = require('./db/database');
        const sourceIds = [...new Set(items.filter(({ kind, row }) => kind === 'clip' && row && row.vod_id != null).map(({ row }) => Number(row.vod_id)))];
        const sources = new Map();
        if (sourceIds.length) {
            const found = await db.all(`SELECT id, app_id, object_id, user_id FROM vods WHERE id IN (${sourceIds.map(() => '?').join(',')})`, sourceIds);
            for (const v of found) sources.set(Number(v.id), v);
        }
        const objects = await ownersOfObjects([...items.map(({ row }) => row && row.object_id), ...[...sources.values()].map((v) => v.object_id)]);
        if (!objects) return null;
        const ofRow = (row) => {
            if (!row.object_id) return [unresolvedPerson(row.app_id, row.user_id) ? undefined : null];
            return [...(objects.get(row.object_id) || [undefined])];
        };
        return items.map(({ kind, row }) => {
            if (!row) return [undefined];
            const owners = ofRow(row);
            if (kind === 'clip' && row.vod_id != null) {
                const source = sources.get(Number(row.vod_id));
                owners.push(...(source ? ofRow(source) : [undefined]));
            }
            return owners;
        });
    } catch {
        return null;
    }
}

/** The owners of one vods/clips row (see ownersOfRows); [undefined] when unreadable. */
async function ownersOfRecord(kind, record) {
    if (!current()) return null;
    if (!record) return null;
    const got = await ownersOfRows([{ kind, row: record }]);
    return got ? got[0] : [undefined];
}

/** The owners of one media object (see ownersOfObjects); [undefined] when it or the lookup is missing. */
async function ownersOfObject(id) {
    if (!current()) return null;
    const got = await ownersOfObjects([id]);
    return (got && got.get(id)) || [undefined];
}

/**
 * The rows whose owners may all be used for training, for a dataset-like build (/llms-full.txt): asked fresh, in
 * batches. ownerOf(row, i) → the owner (or owners) as mayTrain takes them.
 */
async function keepTrainable(rows, ownerOf) {
    const r = current();
    if (!r) return rows;
    const owners = rows.map((row, i) => [].concat(ownerOf(row, i)));
    const people = [...new Set(owners.flat().filter((o) => typeof o === 'string' && USER.test(o)))];
    const yes = new Set(people.length ? await r.filter(people, { refresh: true }) : []);
    return rows.filter((_, i) => owners[i].every((o) => {
        if (o === undefined) return false;
        return typeof o === 'string' && USER.test(o) ? yes.has(o) : true;
    }));
}

/** Apply a verified Events delivery. → 'applied' | 'stale' | 'invalid' | 'off'. */
function applyEvent(event) {
    const r = current();
    if (!r) return 'off';
    const outcome = r.onEvent(event);
    const p = event && typeof event === 'object' ? (event.payload && typeof event.payload === 'object' ? event.payload : event) : {};
    if (outcome === 'applied' && p.use_for_training === false) said(p.subject_id, false);
    if (outcome === 'applied') for (const fn of listeners) { try { fn(); } catch { /* a listener never fails the delivery */ } }
    return outcome;
}

/** fn() runs after every change applied (a cached build that named people drops itself). */
function onChange(fn) { listeners.add(fn); }

/** An X-Robots-Tag value: the route's own (noindex on bytes), with noai, noimageai added when the uploader said no. */
const robots = (base, train) => (train ? base : require('openvibe-shared/seo').noAi(base));

/** A text track or transcript of the item (no robots header of its own): noai, noimageai when an owner said no. */
function markText(res, train) { if (!train) res.set('X-Robots-Tag', robots('', false)); }

function _reset() { reader = null; inflight.clear(); lastSaid.clear(); }

module.exports = { EVENT_TYPE, enabled, mayTrain, ownersOfRecord, ownersOfRows, ownersOfObject, keepTrainable, applyEvent, onChange, robots, markText, _reset };
