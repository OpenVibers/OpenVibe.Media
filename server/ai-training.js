'use strict';
/**
 * "Use my public posts for AI training" (OpenVibe.Network) on Media's public surfaces. When the uploader of an item
 * turned it off, its watch page (/v/:id, /c/:id, and their Markdown twins), its bytes (/o/:id, its HLS playlists and
 * segments, /v and /c bytes) and /llms-full.txt say no to AI training: X-Robots-Tag noai, noimageai on the answer, the
 * same words in the page's robots meta (openvibe-shared shell.page({ train: false })), and the item left out of
 * /llms-full.txt. Nothing is hidden or noindexed: the item stays public and searchable.
 *
 * The reader is openvibe-sdk/ai-training (one kept answer per person, the newest revision, fails closed). The uploader
 * is the media object's owner_subject; an item with no Network person as its owner (an app's, an AI clip's, a legacy
 * row's) has nobody's switch and is unchanged. An owner that could not be read is off.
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
 * May this owner's item be used for AI training? owner: a subject, null (no owner), or undefined (the lookup failed).
 * True whenever the switch is off here or nobody's switch applies.
 */
async function mayTrain(owner, { wait = true } = {}) {
    const r = current();
    if (!r) return true;
    if (owner === undefined) return false;
    if (typeof owner !== 'string' || !USER.test(owner)) return true;
    const p = ask(r, owner);
    if (wait) return await p;
    const got = await Promise.race([p, nextTurn()]);
    return got === NOT_YET ? lastSaid.get(owner) === true : got === true;
}

/** The uploader of a vods/clips row: its media object's owner_subject; null without one, undefined when unreadable. */
async function ownerOfRecord(record) {
    if (!current()) return null;
    if (!record || !record.object_id) return null;
    try {
        const obj = await require('./db/database').get('SELECT owner_subject FROM media_objects WHERE id = ?', [record.object_id]);
        return obj ? obj.owner_subject || null : null;
    } catch {
        return undefined;
    }
}

/**
 * The rows whose uploader may be used for training, for a dataset-like build (/llms-full.txt): asked fresh, in batches.
 * ownerOf(row) → the owner as mayTrain takes it.
 */
async function keepTrainable(rows, ownerOf) {
    const r = current();
    if (!r) return rows;
    const owners = rows.map(ownerOf);
    const people = owners.filter((o) => typeof o === 'string' && USER.test(o));
    const yes = new Set(people.length ? await r.filter(people, { refresh: true }) : []);
    return rows.filter((_, i) => {
        const o = owners[i];
        if (o === undefined) return false;
        return typeof o === 'string' && USER.test(o) ? yes.has(o) : true;
    });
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

function _reset() { reader = null; inflight.clear(); lastSaid.clear(); }

module.exports = { EVENT_TYPE, enabled, mayTrain, ownerOfRecord, keepTrainable, applyEvent, onChange, robots, _reset };
