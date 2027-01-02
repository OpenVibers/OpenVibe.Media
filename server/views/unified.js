'use strict';

/**
 * OpenVibe.Media — the one view store for every content kind.
 *
 *   POST /api/v1/views   { events: [{ ref: { service, kind, id, site?, creator? }, how, seconds,
 *                                    of_seconds?, session? }, …] }   (up to 20)
 *   GET  /api/v1/views/counts?service=&kind=&id=  → { ref, counts }
 *        or ?refs=<JSON [{service,kind,id}]>      → { counts: { "service:kind:id": counts } }
 *   GET  /api/v1/views/aggregate?scope=item|creator|site&id=&days=&service=&kind=
 *
 * Two counts (the owner, 12-16: "two viewer counts kinda like YouTube … Only show real view counts to the creators and
 * admins"; migration 0033):
 *   views    the public number, every time it was seen: an impression (a card half on screen for a second), a hover
 *            preview, a page or room opened, a play or a replay (`start: true`), or a bot. A chat post (`chat`)
 *            adds no public view at all: it only marks the poster a chatter in that room. One person adds at most one
 *            per PUBLIC_GAP_MS of each kind; a bot one per hour per item; a plain heartbeat never adds one.
 *   real     watched (a person or anonymous session that actually watched: REAL_SECONDS of it, once per 30 minutes;
 *            at most ADDR_PEOPLE anonymous people per address, item and day), people (distinct, ever), engaged (30 s or
 *            a third of the length; 60 s live or in a room; once per person), completed (90 % of the length),
 *            watch_seconds (time spent), and the same split by the site that delivered it. Only the creator, an admin
 *            or a first-party service reads them (server/views/api.js).
 * `seconds` is cumulative for the session and item: a retry, a seek or a heartbeat sends the same or a larger number
 * and never counts twice.
 *
 * Privacy: the item's counters keep no identifier. Lifetime membership keeps only an item-scoped digest of an
 * already keyed actor and the three qualification bits; the actor table keeps a keyed hash of the person's canonical
 * subject or the anonymous session id; an IP address is used for the rate limit and, hashed under a salt that changes
 * every UTC day and is never stored, for the per-address cap (content_view_addr_days, deleted after 2 days); a user
 * agent only to tell a bot. Neither is stored, logged or put in an event.
 *
 * Watch-time curve (Task 10, 12-16): content_view_retention keeps real viewers in 20 buckets of the item's length by
 * the furthest 5 % they reached (watch events with of_seconds only; never live). Each person sits in one bucket and
 * moves to a further one in the same transaction; content_view_actors.furthest_bucket remembers where they are.
 *
 * Events: `media.viewed` for each real view, `media.engaged` for the first engagement and `views.milestone` when an
 * item's real people total crosses 10, 100, 1,000 or 10,000 (once per item and milestone, ever), enqueued in the
 * same transaction through OpenVibe.Events (Contracts media.viewed@1 / media.engaged@1 / views.milestone@1).
 */
const crypto = require('crypto');
const db = require('../db/database');
const events = require('../events');
const legacy = require('./service');
const { clientIp } = require('../client-ip');

const WINDOW_MS = 30 * 60_000;          // one view per person/session per item
const LIVE_WINDOW_MS = 90_000;          // a live viewer is "watching now" for this long
const MAX_BATCH = 20;
const MAX_SECONDS = 86_400;
const RATE_PER_MIN = 180;               // events per actor
const IP_RATE_PER_MIN = 600;            // events per address (protection, not a metric)
const BOT_UA = /bot\b|crawl|spider|slurp|facebookexternalhit|preview|discordbot|twitterbot|whatsapp|telegram|curl\/|wget\/|python-requests|go-http-client|headless|phantom|selenium/i;
const SERVICE_RE = /^[a-z][a-z0-9-]{1,39}$/;
const KIND_RE = /^[a-z][a-z0-9_]{1,39}$/;
const SESSION_RE = /^[A-Za-z0-9._~-]{8,128}$/;
const SUBJECT_RE = /^[a-z]{2,5}_[0-9A-HJKMNP-TV-Z]{26}$/;   // a person's subject, asserted by a service (record's actForNamespaces)
const MEDIA_KINDS = new Set(['vod', 'clip', 'recording']);
const HOWS = new Set(['impression', 'preview', 'open', 'watch', 'live', 'chat', 'bot']);   // chat: a service recording the person it acted for (Community's reply, subject asserted)
// The public count: one per person and kind of seeing per gap. A watch or live event adds one only when it says
// `start` (a play or a replay) or the person has not been counted for WINDOW_MS (a client that never says start).
const PUBLIC_GAP_MS = { impression: 5 * 60_000, preview: 60_000, open: 60_000, watch: 10_000, live: 60_000, chat: 60_000 };
const BOT_GAP_MS = 60 * 60_000;
// The real count: seconds of actually watching (or staying, for a page or a room) before a person counts.
const REAL_SECONDS = { preview: 10, open: 5, watch: 3, live: 5, chat: 0 };   // acting (replying/posting) counts at once, no seconds to watch
const ADDR_PEOPLE = 3;                  // anonymous people per address, item and day ("count a few views on same IP")
const AGENT_RE = /^[A-Za-z0-9 ._-]{1,40}$/;
const COUNTERS = ['views', 'impressions', 'previews', 'opens', 'plays', 'bot_views', 'watched', 'people', 'engaged', 'completed', 'watch_seconds', 'chats'];
const REAL_FIELDS = ['impressions', 'previews', 'opens', 'plays', 'bot_views', 'watched', 'people', 'engaged', 'completed', 'watch_seconds', 'chats'];
const PEOPLE_MILESTONES = [10, 100, 1000, 10000];

const iso = (ms) => new Date(ms).toISOString();
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const hourOf = (ms) => new Date(ms).toISOString().slice(0, 13);
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** `service:kind:id` — one key across the store, the API and a feed's counts lookup. */
function keyOf(ref) { return `${ref.service}:${ref.kind}:${ref.id}`; }
/** Chat whole-server audience events are a separate rollup, never site totals or milestone items. */
function isAudienceRef(ref) { return !!ref && ref.service === 'chat' && (ref.kind === 'server' || ref.kind === 'channel'); }
function countTableFor(service, kind) { return isAudienceRef({ service, kind }) ? 'content_view_audience_counts' : 'content_view_counts'; }
function actorTableFor(ref) { return isAudienceRef(ref) ? 'content_view_audience_actors' : 'content_view_actors'; }
const CHAT_OWNER_KINDS = new Set(['server', 'channel', 'room']);
const CHAT_LEGACY_TABLES = ['content_view_counts', 'content_view_days', 'content_view_site_days', 'content_view_hours', 'content_view_bot_days', 'content_view_audience_counts'];
const CHAT_JOIN = (alias = 't') => `LEFT JOIN content_view_chat_owners co ON ${alias}.service = 'chat' AND co.service = ${alias}.service AND co.kind = ${alias}.kind AND co.item_id = ${alias}.item_id`;
const CHAT_READS_ACTIVE_SQL = "COALESCE((SELECT reads_active FROM content_view_chat_owner_stage WHERE id = 1), false)";
/** The trusted creator of a stored row: a Network profile keyed by its immutable subject is that subject; Chat reads
 * the trusted owner table once staged active; everything else the stored attribution. */
const effectiveCreator = (alias = 't') => `CASE WHEN ${alias}.service = 'network' AND ${alias}.kind = 'profile' AND ${alias}.item_id ~ '^usr_[0-9A-HJKMNP-TV-Z]{26}$' THEN ${alias}.item_id WHEN ${alias}.service = 'chat' AND (co.item_id IS NOT NULL OR ${CHAT_READS_ACTIVE_SQL}) THEN co.owner_subject ELSE ${alias}.creator_subject END`;
const NON_AUDIENCE_SQL = (alias = 't') => `NOT (${alias}.service = 'chat' AND ${alias}.kind IN ('server', 'channel'))`;
const NON_AUDIENCE_PLAIN = "NOT (service = 'chat' AND kind IN ('server', 'channel'))";

/** Whether Chat's trusted ownership table is the reader of record (activated by Chat after its full backfill). */
async function chatOwnerReadsActive() {
    try {
        const row = await db.get('SELECT reads_active FROM content_view_chat_owner_stage WHERE id = 1');
        return !!(row && row.reads_active);
    } catch { return false; }
}

/** Chat's binding row for a ref: { owner } (owner null once cleared, a tombstone) or null when never bound. */
async function chatBinding(kind, id) {
    const k = String(kind || ''), v = String(id || '');
    if (!CHAT_OWNER_KINDS.has(k) || !v) return null;
    const row = await db.get('SELECT owner_subject FROM content_view_chat_owners WHERE service = ? AND kind = ? AND item_id = ?', ['chat', k, v]);
    return row ? { owner: row.owner_subject ? String(row.owner_subject) : null } : null;
}

/** The owner Chat's trusted service bound for a chat ref, or null. */
async function trustedChatOwner(kind, id) {
    try {
        const bound = await chatBinding(kind, id);
        return bound ? bound.owner : null;
    } catch { return null; }
}

/** The Chat owner for a read: a binding (or its clearing) always wins; unbound refs keep their legacy attribution
 * only until Chat activates the trusted reader. */
async function chatCreatorForRead(kind, id, legacyCreator) {
    try {
        const bound = await chatBinding(kind, id);
        if (bound) return bound.owner;
    } catch { return null; }
    if (await chatOwnerReadsActive()) return null;
    return legacyCreator ? String(legacyCreator) : null;
}

// Chat ownership changes (bind, transfer, clear, activation, erasure) hold this advisory key exclusively; every Chat
// view write holds it shared from its first statement to its commit and reads the owner inside that transaction. A
// view therefore never stores an owner read before a clearing that commits ahead of it (which would restore cleared
// attribution in the legacy columns a rollback reads). Taken before any row lock (a writer may hold only its
// per-item+actor advisory key first); the exclusive holders take no per-actor key, so the order never inverts.
const CHAT_OWNER_LOCK = 'media.views.chat-owner';
async function lockChatOwners({ exclusive = false } = {}) {
    await db.get(`SELECT ${exclusive ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared'}(hashtext(?)) AS locked`, [CHAT_OWNER_LOCK]);
}

/**
 * In a Chat view write transaction: the creator to store. Never event data. A binding (or its clearing) wins; before
 * Chat activates the trusted reader, an unbound ref keeps the attribution its own stored history already carries (so
 * deploying Media ahead of Chat loses no reads); after activation an unbound ref has none.
 */
async function chatCreatorForWrite(ref) {
    await lockChatOwners();
    // This transaction resolved its owner here: the migration's guard trigger (for old instances) need not again.
    await db.run("SELECT set_config('ov.views_chat_owner', '1', true)");
    const bound = await chatBinding(ref.kind, ref.id);
    if (bound) return bound.owner;
    if (!CHAT_OWNER_KINDS.has(ref.kind) || await chatOwnerReadsActive()) return null;
    const row = await db.get('SELECT creator_subject FROM content_view_counts WHERE service = ? AND kind = ? AND item_id = ?', [ref.service, ref.kind, ref.id]);
    return row && row.creator_subject ? String(row.creator_subject) : null;
}

/** Mirror one Chat ref's trusted owner into the legacy creator columns so a rollback keeps attribution or revocation. */
async function mirrorChatOwnerLegacy(kind, id, owner) {
    const value = owner == null || owner === '' ? null : String(owner);
    for (const table of CHAT_LEGACY_TABLES) {
        await db.run(`UPDATE ${table} SET creator_subject = ? WHERE service = 'chat' AND kind = ? AND item_id = ? AND creator_subject IS DISTINCT FROM ?`,
            [value, kind, id, value]);
    }
}

/** Bind (or clear, with owner null) a chat ref's owner. Only Media's Chat-service route calls this. */
async function setChatOwner(kind, id, owner) {
    return (await setChatOwners([{ kind, id, owner }])) === 1;
}

/**
 * Bind or clear many refs ({ kind, id, owner|null }) in one transaction under the exclusive ownership lock. A clear
 * keeps a tombstone (owner null), so neither stored history nor a later event can bring the attribution back.
 * → the number of refs applied.
 */
async function setChatOwners(refs) {
    const list = [];
    for (const r of refs || []) {
        const k = String((r && r.kind) || ''), v = String((r && r.id) || '');
        if (!CHAT_OWNER_KINDS.has(k) || !v || v.length > 200) continue;
        list.push({ k, v, value: r.owner == null || r.owner === '' ? null : String(r.owner) });
    }
    if (!list.length) return 0;
    await db.getDb().tx(async () => {
        await lockChatOwners({ exclusive: true });
        // Skip the old-table mirror triggers while updating legacy attribution; this is not a views change.
        await db.run("SELECT set_config('ov.views_audience_skip', '1', true)");
        for (const { k, v, value } of list) {
            await db.run(`INSERT INTO content_view_chat_owners (service, kind, item_id, owner_subject, updated_at)
                    VALUES ('chat', ?, ?, ?, ov_now())
                    ON CONFLICT(service, kind, item_id) DO UPDATE SET owner_subject = excluded.owner_subject, updated_at = ov_now()`,
            [k, v, value]);
            await mirrorChatOwnerLegacy(k, v, value);
        }
    });
    return list.length;
}

/**
 * Account erasure: every Chat binding to these subjects becomes a tombstone and their legacy Chat creator attribution
 * is cleared, in one transaction under the exclusive ownership lock (an in-flight view cannot write them back).
 * → the number of bindings cleared.
 */
async function eraseChatOwners(subjects) {
    const list = [...new Set((subjects || []).map(String).filter(Boolean))];
    if (!list.length) return 0;
    let cleared = 0;
    await db.getDb().tx(async () => {
        await lockChatOwners({ exclusive: true });
        await db.run("SELECT set_config('ov.views_audience_skip', '1', true)");
        for (const subject of list) {
            const res = await db.run(`UPDATE content_view_chat_owners SET owner_subject = NULL, updated_at = ov_now()
                WHERE service = 'chat' AND owner_subject = ?`, [subject]);
            cleared += Number((res && res.changes) || 0);
            for (const table of CHAT_LEGACY_TABLES) {
                await db.run(`UPDATE ${table} SET creator_subject = NULL WHERE service = 'chat' AND creator_subject = ?`, [subject]);
            }
        }
    });
    return cleared;
}

/** Switch readers to the trusted owner table after Chat's complete backfill, aligning legacy columns for rollback. */
async function activateChatOwnerReads() {
    await db.getDb().tx(async () => {
        await lockChatOwners({ exclusive: true });
        await db.run(`UPDATE content_view_chat_owner_stage SET reads_active = true,
                activated_at = COALESCE(activated_at, ov_now()), updated_at = ov_now() WHERE id = 1`);
        await db.run("SELECT set_config('ov.views_audience_skip', '1', true)");
        for (const table of CHAT_LEGACY_TABLES) {
            await db.run(`UPDATE ${table} t SET creator_subject = (
                    SELECT co.owner_subject FROM content_view_chat_owners co
                    WHERE co.service = 'chat' AND co.kind = t.kind AND co.item_id = t.item_id)
                WHERE t.service = 'chat' AND t.creator_subject IS DISTINCT FROM (
                    SELECT co.owner_subject FROM content_view_chat_owners co
                    WHERE co.service = 'chat' AND co.kind = t.kind AND co.item_id = t.item_id)`);
        }
    });
    return true;
}
const PROFILE_SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const isNetworkProfile = (ref) => !!ref && ref.service === 'network' && ref.kind === 'profile';
const stableProfileSubject = (id) => PROFILE_SUBJECT_RE.test(String(id || '')) ? String(id) : null;
/**
 * The filter "this row's effective creator is `subject`": the same rule as effectiveCreator (a stable-subject Network
 * profile is its subject; a Chat ref Chat bound, or any Chat ref once its owner reads are active, is its trusted owner;
 * everything else its stored creator), written so the creator_subject index, the item-key primary key and the Chat
 * owner table still serve it. effectiveCreator(alias) = ? in WHERE reads every row of the rollup, which makes a
 * creator's Report slow as the tables grow. The query must join CHAT_JOIN(alias) (`co`). Returns { sql, params }.
 */
function creatorIs(alias, subject) {
    const s = String(subject);
    const profile = `${alias}.service = 'network' AND ${alias}.kind = 'profile'`;
    const chatOwned = `${alias}.service = 'chat' AND (co.item_id IS NOT NULL OR ${CHAT_READS_ACTIVE_SQL})`;
    const stored = `(${alias}.creator_subject = ? AND NOT (${profile} AND ${alias}.item_id ~ '^usr_[0-9A-HJKMNP-TV-Z]{26}$') AND NOT (${chatOwned}))`;
    // The two arrays only narrow the primary-key lookup to the refs Chat bound to this subject; co decides.
    const owned = (col) => `ARRAY(SELECT o.${col} FROM content_view_chat_owners o WHERE o.service = 'chat' AND o.owner_subject = ?)`;
    const chat = `(${alias}.service = 'chat' AND ${alias}.kind = ANY(${owned('kind')}) AND ${alias}.item_id = ANY(${owned('item_id')}) AND co.owner_subject = ?)`;
    const parts = [stored];
    const params = [s];
    if (stableProfileSubject(s)) { parts.push(`(${profile} AND ${alias}.item_id = ?)`); params.push(s); }
    parts.push(chat); params.push(s, s, s);
    return { sql: `(${parts.join(' OR ')})`, params };
}

/** Validate a ref. Returns { ok, ref, error }. */
function normalizeRef(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'ref.invalid' };
    const service = String(input.service || '');
    const kind = String(input.kind || '');
    const id = input.id == null ? '' : String(input.id);
    if (!SERVICE_RE.test(service)) return { ok: false, error: 'ref.service' };
    if (!KIND_RE.test(kind)) return { ok: false, error: 'ref.kind' };
    if (!id || id.length > 200) return { ok: false, error: 'ref.id' };
    const ref = { service, kind, id };
    if (input.site != null) {
        if (!/^[a-z][a-z0-9-]{0,39}$/.test(String(input.site))) return { ok: false, error: 'ref.site' };
        ref.site = String(input.site);
    }
    if (input.creator != null) {
        if (String(input.creator).length > 200) return { ok: false, error: 'ref.creator' };
        ref.creator = String(input.creator);
    }
    return { ok: true, ref };
}

/** Validate one event. Returns { ok, event, error }. */
function normalizeEvent(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'event.invalid' };
    const r = normalizeRef(input.ref);
    if (!r.ok) return r;
    const how = String(input.how || '');
    if (!HOWS.has(how)) return { ok: false, error: 'how' };
    const seconds = Number(input.seconds);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_SECONDS) return { ok: false, error: 'seconds' };
    const event = { ref: r.ref, how, seconds };
    if (input.start === true) event.start = true;
    if (input.agent != null) {
        if (!AGENT_RE.test(String(input.agent))) return { ok: false, error: 'agent' };
        event.agent = String(input.agent);
    }
    if (input.of_seconds != null) {
        const of = Number(input.of_seconds);
        if (!Number.isFinite(of) || of <= 0 || of > MAX_SECONDS) return { ok: false, error: 'of_seconds' };
        event.of_seconds = of;
    }
    if (input.session != null) {
        if (!SESSION_RE.test(String(input.session))) return { ok: false, error: 'session' };
        event.session = String(input.session);
    }
    if (input.subject != null) {
        if (!SUBJECT_RE.test(String(input.subject))) return { ok: false, error: 'subject' };
        event.subject = String(input.subject);
    }
    return { ok: true, event };
}

/** The seconds that make a watch engaged. */
function thresholdFor(how, ofSeconds) {
    if (how === 'live' || how === 'open') return 60;
    if (Number.isFinite(ofSeconds) && ofSeconds > 0) return Math.max(1, Math.min(30, ofSeconds / 3));
    return 30;
}

// A keyed actor id: no raw anonymous session id and no raw canonical subject is stored with a view.
const _hashes = new Map();
async function actorHash(kind, value) {
    const cacheKey = `${kind}:${value}`;
    const kept = _hashes.get(cacheKey);
    if (kept) return kept;
    const secret = await legacy.hashSecret();
    const hash = crypto.createHmac('sha256', String(secret || '')).update(cacheKey).digest('hex').slice(0, 32);
    const out = `${kind === 'person' ? 'p' : 's'}:${hash}`;
    if (_hashes.size > 5000) _hashes.clear();
    _hashes.set(cacheKey, out);
    return out;
}

/** The actor for a request: the signed-in person's Network subject, else their anonymous session id. */
async function actorFor(req, session) {
    const auth = String(req.get('authorization') || '');
    if (/^Bearer [A-Za-z0-9._~+/=-]{10,4096}$/.test(auth)) {
        const subject = await require('../auth').viewerSubject(auth.slice(7));
        if (subject) return { actor: await actorHash('person', subject), person: true };
    }
    if (session) return { actor: await actorHash('session', session), person: false };
    return null;
}

// Per-actor and per-address event budgets in memory (a sliding minute). They protect the database; the counts
// themselves are deduped by the window.
const _hits = new Map();
function overBudget(map, key, limit, now) {
    const cut = now - 60_000;
    const arr = (map.get(key) || []).filter((t) => t > cut);
    if (arr.length >= limit) { map.set(key, arr); return true; }
    arr.push(now);
    map.set(key, arr);
    if (map.size > 5000) for (const [k, v] of map) if (!v.some((t) => t > cut)) map.delete(k);
    return false;
}

async function creatorOf(ref) {
    // Wiki's item ownership lives in Wiki, not in client-supplied event data: never store a browser-provided creator
    // attribution for wiki refs. Chat ownership never comes from event data either: only Chat's own bindings, read in
    // the write transaction (chatCreatorForWrite).
    if (ref.service === 'wiki') return null;
    // Chat's owner is resolved inside the write transaction, under the ownership lock (chatCreatorForWrite).
    if (ref.service === 'chat') return null;
    // Network profiles use the immutable Network subject as their stable item key; the creator is that key,
    // verified server-side (never a client-supplied creator, and handle reuse cannot retain an old owner).
    if (isNetworkProfile(ref)) return stableProfileSubject(ref.id);
    if (ref.creator) return ref.creator;
    if (ref.service !== 'media' || !MEDIA_KINDS.has(ref.kind)) return null;
    const table = ref.kind === 'clip' ? 'clips' : 'vods';
    try {
        const row = await db.get(`SELECT o.owner_subject AS creator FROM ${table} t JOIN media_objects o ON o.id = t.object_id WHERE t.id = ?`, [ref.id]);
        return row && row.creator ? String(row.creator) : null;
    } catch { return null; }
}

/** Correct any historical rows of a stable-subject network profile to the trusted owner on the next write. */
async function correctProfileOwner(ref, creator) {
    if (!isNetworkProfile(ref) || !creator || stableProfileSubject(ref.id) !== creator) return;
    for (const table of ['content_view_counts', 'content_view_days', 'content_view_site_days', 'content_view_hours', 'content_view_bot_days']) {
        await db.run(`UPDATE ${table} SET creator_subject = ?
            WHERE service = ? AND kind = 'profile' AND item_id = ? AND creator_subject IS DISTINCT FROM ?`,
        [creator, ref.service, ref.id, creator]);
    }
}

/** Add `d` (a counter → amount map) to the item's total, its UTC day and its site's day. */
async function bumpAll(ref, d, { creator = null, livePeak = null } = {}, ms = Date.now()) {
    const vals = COUNTERS.map((c) => Number(d[c]) || 0);
    if (!vals.some(Boolean) && livePeak == null) return;
    if (isNetworkProfile(ref) && creator) await correctProfileOwner(ref, creator);
    const site = ref.site || ref.service;
    const day = dayOf(ms);
    const cols = COUNTERS.join(', ');
    const qs = COUNTERS.map(() => '?').join(', ');
    const add = (t) => COUNTERS.map((c) => `${c} = ${t}.${c} + excluded.${c}`).join(', ');
    const peak = (t) => `live_peak = CASE WHEN excluded.live_peak IS NULL THEN ${t}.live_peak
                                 ELSE GREATEST(COALESCE(${t}.live_peak, 0), excluded.live_peak) END`;
    await db.run(`INSERT INTO content_view_counts (service, kind, item_id, site, creator_subject, ${cols}, live_peak)
            VALUES (?, ?, ?, ?, ?, ${qs}, ?)
            ON CONFLICT(service, kind, item_id) DO UPDATE SET ${add('content_view_counts')},
                site = COALESCE(content_view_counts.site, excluded.site),
                creator_subject = CASE WHEN excluded.service = 'network' AND excluded.kind = 'profile'
                    THEN COALESCE(excluded.creator_subject, content_view_counts.creator_subject)
                    ELSE COALESCE(content_view_counts.creator_subject, excluded.creator_subject) END,
                ${peak('content_view_counts')}, updated_at = ov_now()`,
    [ref.service, ref.kind, ref.id, site, creator, ...vals, livePeak]);
    await db.run(`INSERT INTO content_view_days (service, kind, item_id, day, site, creator_subject, ${cols}, live_peak)
            VALUES (?, ?, ?, ?, ?, ?, ${qs}, ?)
            ON CONFLICT(service, kind, item_id, day) DO UPDATE SET ${add('content_view_days')},
                site = COALESCE(content_view_days.site, excluded.site),
                creator_subject = CASE WHEN excluded.service = 'network' AND excluded.kind = 'profile'
                    THEN COALESCE(excluded.creator_subject, content_view_days.creator_subject)
                    ELSE COALESCE(content_view_days.creator_subject, excluded.creator_subject) END,
                ${peak('content_view_days')}`,
    [ref.service, ref.kind, ref.id, day, site, creator, ...vals, livePeak]);
    await db.run(`INSERT INTO content_view_site_days (service, kind, item_id, site, day, creator_subject, ${cols}, live_peak)
            VALUES (?, ?, ?, ?, ?, ?, ${qs}, ?)
            ON CONFLICT(service, kind, item_id, site, day) DO UPDATE SET ${add('content_view_site_days')},
                creator_subject = CASE WHEN excluded.service = 'network' AND excluded.kind = 'profile'
                    THEN COALESCE(excluded.creator_subject, content_view_site_days.creator_subject)
                    ELSE COALESCE(content_view_site_days.creator_subject, excluded.creator_subject) END,
                ${peak('content_view_site_days')}`,
    [ref.service, ref.kind, ref.id, site, day, creator, ...vals, livePeak]);
    if (!vals.some(Boolean)) return;
    // Views by hour (Task D; 0037): real views and engagements only, never bots or public-only sightings.
    const realViews = Number(d.watched) || 0;
    const engagedViews = Number(d.engaged) || 0;
    if (realViews || engagedViews) {
        await db.run(`INSERT INTO content_view_hours (service, kind, item_id, hour, creator_subject, views, engaged)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(service, kind, item_id, hour) DO UPDATE SET
                    views = content_view_hours.views + excluded.views,
                    engaged = content_view_hours.engaged + excluded.engaged,
                    creator_subject = CASE WHEN excluded.service = 'network' AND excluded.kind = 'profile'
                        THEN COALESCE(excluded.creator_subject, content_view_hours.creator_subject)
                        ELSE COALESCE(content_view_hours.creator_subject, excluded.creator_subject) END`,
        [ref.service, ref.kind, ref.id, hourOf(ms), creator, realViews, engagedViews]);
    }
}

// The per-address cap's key: the address under a salt made from the secret and the UTC day, so the same address on
// another day (or in another item) can never be matched, and the salt itself is never stored.
/** Add an audience-only rollup row (chat server channel audience; never site totals, days, milestones or events). */
async function bumpAudience(ref, d, { creator = null, livePeak = null } = {}) {
    const vals = COUNTERS.map((c) => Number(d[c]) || 0);
    if (!vals.some(Boolean) && livePeak == null) return;
    const site = ref.site || ref.service;
    const cols = COUNTERS.join(', ');
    const qs = COUNTERS.map(() => '?').join(', ');
    const add = COUNTERS.map((c) => `${c} = content_view_audience_counts.${c} + excluded.${c}`).join(', ');
    await db.run(`INSERT INTO content_view_audience_counts (service, kind, item_id, site, creator_subject, ${cols}, live_peak)
            VALUES (?, ?, ?, ?, ?, ${qs}, ?)
            ON CONFLICT(service, kind, item_id) DO UPDATE SET ${add},
                site = COALESCE(content_view_audience_counts.site, excluded.site),
                creator_subject = COALESCE(content_view_audience_counts.creator_subject, excluded.creator_subject),
                live_peak = CASE WHEN excluded.live_peak IS NULL THEN content_view_audience_counts.live_peak
                                 ELSE GREATEST(COALESCE(content_view_audience_counts.live_peak, 0), excluded.live_peak) END,
                updated_at = ov_now()`,
    [ref.service, ref.kind, ref.id, site, creator, ...vals, livePeak]);
}

async function addrKey(ip, day) {
    const secret = await legacy.hashSecret();
    const salt = crypto.createHmac('sha256', String(secret || '')).update(`addr-day:${day}`).digest();
    return crypto.createHmac('sha256', salt).update(String(ip || 'unknown')).digest('hex').slice(0, 24);
}

/**
 * Record one normalized event for one actor. Runs in its own transaction so the counters and the event are one
 * change. → { counted, engaged, public, reason? }   (counted = a real view)
 */
async function recordOne(event, actor, now = Date.now(), { person = false, ip = null } = {}) {
    const ref = event.ref;
    const how = event.how;
    const seconds = event.seconds;
    const isChat = ref.service === 'chat';
    const knownCreator = isChat ? null : await creatorOf(ref);
    const audience = isAudienceRef(ref);
    const actorTable = actorTableFor(ref);
    const day = dayOf(now);
    // One address cap per item for every writer version: an old instance keys a Chat server by keyOf(ref) too.
    const itemKey = keyOf(ref);
    return await db.getDb().tx(async () => {
        // New-version audience writes dual-write the old tables for coexistence/rollback and skip the old-table
        // mirror triggers because the audience rollup is written directly below.
        if (audience) await db.run("SELECT set_config('ov.views_audience_skip', '1', true)");
        // Serialise one item+actor's events: two concurrent opens otherwise both read no prior row and both count.
        // Lock order, every writer version: this advisory key, then (Chat) the shared ownership lock, then rows (old
        // actor row before the audience actor row). An old instance takes the same key in the migration's BEFORE
        // INSERT actor trigger, ahead of its row lock, and the ownership lock in its creator guard after it, so a
        // mixed old/new pair never deadlocks; the window it read is checked in that trigger too.
        await db.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [`media.views:${keyOf(ref)}:${actor}`]);
        // Chat: the owner as committed now, under the ownership lock (never one read before a clearing).
        const creator = isChat ? await chatCreatorForWrite(ref) : knownCreator;
        // Audience refs read the old actor table: every writer version writes it, so it holds the latest window.
        const prior = await db.get(
            `SELECT last_view_ms, last_public_ms, people_ms, completed_ms, watched_seconds, engaged_ms, live, furthest_bucket, chat_ms, live_seconds
             FROM content_view_actors WHERE service = ? AND kind = ? AND item_id = ? AND actor = ?`,
            [ref.service, ref.kind, ref.id, actor]);
        const since = (v) => (v == null ? Infinity : now - Number(v));
        const plays = how === 'watch' || how === 'live';

        // The public count. A chat post is never one: posting in a room you opened adds no view.
        let pub = how !== 'chat' && (how === 'open' ? seconds >= 0 : seconds >= 1) && since(prior && prior.last_public_ms) >= PUBLIC_GAP_MS[how];
        if (pub && plays && !event.start) pub = since(prior && prior.last_public_ms) >= WINDOW_MS;

        // The real count.
        const prevWatched = Number(prior && prior.watched_seconds) || 0;
        const watched = Math.max(prevWatched, seconds);
        let real = how !== 'impression' && seconds >= REAL_SECONDS[how] && since(prior && prior.last_view_ms) >= WINDOW_MS;
        let reason;
        if (real && !person) {
            const realToday = prior && prior.last_view_ms != null && dayOf(Number(prior.last_view_ms)) === day;
            if (!realToday) {
                const addr = await addrKey(ip, day);
                const row = await db.get('SELECT people FROM content_view_addr_days WHERE item_key = ? AND addr = ? AND day = ?', [itemKey, addr, day]);
                if (row && Number(row.people) >= ADDR_PEOPLE) { real = false; reason = 'address'; }
                else {
                    await db.run(`INSERT INTO content_view_addr_days (item_key, addr, day, people) VALUES (?, ?, ?, 1)
                            ON CONFLICT (item_key, addr, day) DO UPDATE SET people = content_view_addr_days.people + 1`, [itemKey, addr, day]);
                }
            }
        }
        // Detailed windows still forget a viewer after prune. Their three lifetime qualifications do not.
        const firstPersonInWindow = real && !(prior && prior.people_ms != null);
        // A post engages at once (the poster is a chatter, however briefly they stayed); anything else
        // engages by staying (watched >= the kind's threshold), once per person.
        const firstEngagedInWindow = how === 'chat'
            ? !(prior && prior.engaged_ms != null)
            : (plays || how === 'open') && seconds >= 1 && !(prior && prior.engaged_ms != null) && watched >= thresholdFor(how, event.of_seconds);
        // Distinct chatters that day: a post counts once per actor per day (chat_ms is the previous post's day).
        const chattedToday = how === 'chat' && !(prior && prior.chat_ms != null && dayOf(Number(prior.chat_ms)) === day);
        const firstCompletedInWindow = how === 'watch' && Number.isFinite(event.of_seconds) && event.of_seconds > 0 && watched >= event.of_seconds * 0.9
            && !(prior && prior.completed_ms != null);
        // Read under the existing item/actor transaction lock, before the actor write's membership trigger.
        const remembered = (firstPersonInWindow || firstEngagedInWindow || firstCompletedInWindow) ? await db.get(
            'SELECT people, engaged, completed FROM content_view_lifetime_membership WHERE service = ? AND kind = ? AND item_id = ? AND member_key = ov_view_member_key(?, ?, ?, ?)',
            [ref.service, ref.kind, ref.id, ref.service, ref.kind, ref.id, actor]) : null;
        const newPerson = firstPersonInWindow && !remembered?.people;
        const engaged = firstEngagedInWindow && !remembered?.engaged;
        const completed = firstCompletedInWindow && !remembered?.completed;
        const spent = how === 'impression' || how === 'chat' ? 0 : Math.max(0, watched - prevWatched);

        // The watch-time curve (Task 10): a real viewer's furthest 5 % bucket of the item's length, from watch events
        // with of_seconds only (never live, previews or opens). Each person is in one bucket and moves when they go
        // further, in this same transaction with their actor row.
        const watchLength = how === 'watch' && Number.isFinite(event.of_seconds) && event.of_seconds > 0 ? event.of_seconds : null;
        const prevBucket = prior && prior.furthest_bucket != null ? Number(prior.furthest_bucket) : null;
        let bucket = prevBucket;
        if (watchLength && watched > 0 && (real || (prior && prior.people_ms != null))) {
            const b = Math.min(19, Math.max(0, Math.floor((watched / watchLength) * 20)));
            if (prevBucket == null || b > prevBucket) bucket = b;
        }
        const movedBucket = bucket !== prevBucket;
        // Watching-now follows progress within this page load, not the all-time maximum: a viewer who watched 20
        // minutes before and reloads at 5 s is still watching. A real play/replay resets the page baseline; a
        // heartbeat renews only while this page's playback advances. Until then, from the very first row on, the
        // viewer is not live: no live flag, no freshness, no peak (a first beat at 0 s without a start is not playback).
        const prevLiveSeconds = Number(prior && prior.live_seconds) || 0;
        const liveStart = how === 'live' && event.start === true;
        const renewSeen = how === 'live' && (liveStart || seconds > prevLiveSeconds);

        // Same order as the old-write trigger: old actor row first, then the audience actor row. Both carry the
        // live-heartbeat rule (newest last_seen_ms, renewed only by live progress); the page baseline is read
        // from content_view_actors above.
        const actorTables = audience ? ['content_view_actors', actorTable] : [actorTable];
        for (const table of actorTables) {
            await db.run(`INSERT INTO ${table} (service, kind, item_id, actor, first_ms, last_view_ms, last_public_ms, people_ms,
                        completed_ms, last_seen_ms, watched_seconds, engaged_ms, live, furthest_bucket, chat_ms, live_seconds)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(service, kind, item_id, actor) DO UPDATE SET
                        last_view_ms = CASE WHEN excluded.last_view_ms IS NULL THEN ${table}.last_view_ms WHEN ${table}.last_view_ms IS NULL OR excluded.last_view_ms > ${table}.last_view_ms THEN excluded.last_view_ms ELSE ${table}.last_view_ms END,
                        last_public_ms = COALESCE(excluded.last_public_ms, ${table}.last_public_ms),
                        people_ms = COALESCE(${table}.people_ms, excluded.people_ms),
                        completed_ms = COALESCE(${table}.completed_ms, excluded.completed_ms),
                        last_seen_ms = CASE WHEN ? THEN CASE WHEN ${table}.last_seen_ms IS NULL OR excluded.last_seen_ms > ${table}.last_seen_ms THEN excluded.last_seen_ms ELSE ${table}.last_seen_ms END ELSE ${table}.last_seen_ms END,
                        watched_seconds = GREATEST(${table}.watched_seconds, excluded.watched_seconds),
                        engaged_ms = COALESCE(${table}.engaged_ms, excluded.engaged_ms),
                        chat_ms = CASE WHEN ? THEN excluded.chat_ms ELSE ${table}.chat_ms END,
                        live = CASE WHEN ? THEN true ELSE ${table}.live END,
                        live_seconds = CASE WHEN ? THEN excluded.live_seconds WHEN ? THEN GREATEST(${table}.live_seconds, excluded.live_seconds) ELSE ${table}.live_seconds END,
                        furthest_bucket = CASE
                            WHEN excluded.furthest_bucket IS NULL THEN ${table}.furthest_bucket
                            WHEN ${table}.furthest_bucket IS NULL OR excluded.furthest_bucket > ${table}.furthest_bucket
                                THEN excluded.furthest_bucket
                            ELSE ${table}.furthest_bucket END`,
            [ref.service, ref.kind, ref.id, actor, now, real ? now : null, pub ? now : null, firstPersonInWindow ? now : null,
                firstCompletedInWindow ? now : null, how !== 'live' || renewSeen ? now : null, watched, firstEngagedInWindow ? now : null, renewSeen, bucket,
                how === 'chat' ? now : null, how === 'live' ? seconds : 0, renewSeen, how === 'chat', renewSeen, liveStart, how === 'live']);
        }

        if (movedBucket) {
            if (prevBucket != null) {
                await db.run('UPDATE content_view_retention SET people = GREATEST(people - 1, 0) WHERE service = ? AND kind = ? AND item_id = ? AND bucket = ?',
                    [ref.service, ref.kind, ref.id, prevBucket]);
            }
            await db.run(`INSERT INTO content_view_retention (service, kind, item_id, bucket, people) VALUES (?, ?, ?, ?, 1)
                    ON CONFLICT (service, kind, item_id, bucket) DO UPDATE SET people = content_view_retention.people + 1`,
            [ref.service, ref.kind, ref.id, bucket]);
        }

        // The peak is raised only by a viewer who is watching now (this event renewed them).
        let livePeak = null;
        if (renewSeen) {
            const seen = await db.get(
                `SELECT COUNT(*) AS n FROM ${actorTable} WHERE service = ? AND kind = ? AND item_id = ? AND live = true AND last_seen_ms >= ? AND last_seen_ms <= ?`,
                [ref.service, ref.kind, ref.id, now - LIVE_WINDOW_MS, now]);
            livePeak = Math.max(1, n(seen && seen.n));
        }

        const delta = {
            views: pub ? 1 : 0,
            impressions: pub && how === 'impression' ? 1 : 0,
            previews: pub && how === 'preview' ? 1 : 0,
            opens: pub && how === 'open' ? 1 : 0,
            plays: pub && plays ? 1 : 0,
            watched: real ? 1 : 0,
            people: newPerson ? 1 : 0,
            engaged: engaged ? 1 : 0,
            completed: completed ? 1 : 0,
            watch_seconds: spent,
            chats: chattedToday ? 1 : 0,
        };
        if (audience) {
            await bumpAll(ref, delta, { creator, livePeak }, now);
            await bumpAudience(ref, delta, { creator, livePeak }, now);
        } else await bumpAll(ref, delta, { creator, livePeak }, now);

        const subject = { type: ref.kind, id: ref.id };

        // Milestones (Task 9, 12-16): the new person who makes the item's real people total reach 10, 100, 1,000 or
        // 10,000. content_view_milestones is insert-once (primary key) and the views.milestone event is queued in this
        // same transaction, only when the item has a creator. No viewer is named in it.
        if (newPerson && creator && !audience) {
            const total = await db.get('SELECT people FROM content_view_counts WHERE service = ? AND kind = ? AND item_id = ?', [ref.service, ref.kind, ref.id]);
            const people = n(total && total.people);
            const before = people - 1;
            for (const milestone of PEOPLE_MILESTONES) {
                if (before >= milestone || people < milestone) continue;
                const added = await db.run(`INSERT INTO content_view_milestones (service, kind, item_id, milestone) VALUES (?, ?, ?, ?)
                        ON CONFLICT (service, kind, item_id, milestone) DO NOTHING`,
                [ref.service, ref.kind, ref.id, milestone]);
                if (!added || !Number(added.changes)) continue;
                await events.recordView('views.milestone', subject, {
                    ref: { ...ref, site: ref.site || ref.service, creator },
                    people,
                    milestone,
                    occurred_at: iso(now),
                });
            }
        }

        if (real && !audience) {
            await events.recordView('media.viewed', subject, {
                ref: { ...ref, site: ref.site || ref.service, creator },
                how: how === 'open' ? 'watch' : how,
                occurred_at: iso(now),
                seconds,
                of_seconds: event.of_seconds || null,
                concurrent: livePeak,
            });
        }
        if (engaged && !audience) {
            await events.recordView('media.engaged', subject, {
                ref: { ...ref, site: ref.site || ref.service, creator },
                how: how === 'open' ? 'watch' : how,
                occurred_at: iso(now),
                seconds: watched,
                threshold: thresholdFor(how, event.of_seconds),
                of_seconds: event.of_seconds || null,
                concurrent: livePeak,
            });
        }
        if (!real && !reason) reason = how === 'impression' ? 'impression' : seconds < (REAL_SECONDS[how] || 1) ? 'too-short' : 'window';
        return { counted: real, engaged, public: pub, ...(real ? {} : { reason }) };
    });
}

// A bot's view: public only, one per bot and item per hour, in memory (a restart may count one again).
const _bots = new Map();
async function recordBot(ref, agent, now = Date.now()) {
    const k = `${agent}|${keyOf(ref)}`;
    const at = _bots.get(k);
    if (at != null && now - at < BOT_GAP_MS) return { counted: false, engaged: false, public: false, reason: 'bot' };
    // Hold the slot before awaiting anything: a concurrent request for the same crawler and item must not count.
    _bots.set(k, now);
    if (_bots.size > 20000) for (const [key, t] of _bots) if (now - t >= BOT_GAP_MS) _bots.delete(key);
    const isChat = ref.service === 'chat';
    const knownCreator = isChat ? null : await creatorOf(ref);
    const audience = isAudienceRef(ref);
    try {
        // All count rows commit together: a later statement failure rolls the earlier item count back, and the slot
        // is released so a retry stores exactly one view instead of counting the committed prefix twice.
        await db.getDb().tx(async () => {
            const creator = isChat ? await chatCreatorForWrite(ref) : knownCreator;
            if (audience) await db.run("SELECT set_config('ov.views_audience_skip', '1', true)");
            if (audience) {
                await bumpAll(ref, { views: 1, bot_views: 1 }, { creator }, now);
                await bumpAudience(ref, { views: 1, bot_views: 1 }, { creator }, now);
            } else await bumpAll(ref, { views: 1, bot_views: 1 }, { creator }, now);
        });
    } catch (err) {
        if (_bots.get(k) === now) _bots.delete(k);
        throw err;
    }
    // The same count under the crawler's name, for "which crawlers looked" (0036; real answers only).
    const name = String(agent || 'bot').trim().slice(0, 40) || 'bot';
    try {
        await db.getDb().tx(async () => {
            const creator = isChat ? await chatCreatorForWrite(ref) : knownCreator;
            await db.run(`INSERT INTO content_view_bot_days (service, kind, item_id, day, agent, creator_subject, views) VALUES (?, ?, ?, ?, ?, ?, 1)
                    ON CONFLICT (service, kind, item_id, day, agent) DO UPDATE SET views = content_view_bot_days.views + 1,
                        creator_subject = CASE WHEN excluded.service = 'network' AND excluded.kind = 'profile'
                            THEN COALESCE(excluded.creator_subject, content_view_bot_days.creator_subject)
                            ELSE COALESCE(content_view_bot_days.creator_subject, excluded.creator_subject) END`,
            [ref.service, ref.kind, ref.id, dayOf(now), name, creator]);
        });
    } catch { /* the total above is the count; the name is a detail */ }
    return { counted: false, engaged: false, public: true, reason: 'bot' };
}

/** A user agent's bot name ('bot' when it says it is one without a name we can read). */
function botName(ua) {
    const m = /([A-Za-z][A-Za-z0-9._-]{1,30}(?:bot|crawler|spider|preview|externalhit))/i.exec(String(ua || ''));
    if (m) return m[1].slice(0, 40);
    const k = /(curl|wget|python-requests|go-http-client|headless\w*|phantom\w*|selenium|slurp|whatsapp|telegram)/i.exec(String(ua || ''));
    return k ? k[1].slice(0, 40) : 'bot';
}

/**
 * Record a batch of raw events. → { results: [{ accepted, counted, engaged, public, reason? }] }
 * Invalid events are refused one by one; a caller never learns whether an item exists. A bot's events add to the
 * public views only; `how: 'bot'` (a site server saying a crawler fetched the item's page) is accepted from a
 * first-party service only (`service: true`). An event's `subject` names the person it was for, trusted only
 * from such a service holding media.views.record for the event ref's own namespace (`actForNamespaces`,
 * the caller token's ns claim; the API checks the cap, record() checks the namespace per event).
 */
async function record(rawEvents, { req, now = Date.now(), service = false, actForNamespaces = null } = {}) {
    const list = Array.isArray(rawEvents) ? rawEvents : [rawEvents];
    if (!list.length || list.length > MAX_BATCH) return { error: 'views.batch_size' };
    const ua = String((req && req.get('user-agent')) || '');
    const ip = req ? clientIp(req) : 'unknown';
    if (overBudget(_hits, `ip:${ip}`, IP_RATE_PER_MIN, now)) return { results: list.map(() => ({ accepted: false, counted: false, engaged: false, public: false, reason: 'rate-limited' })) };
    const isBot = BOT_UA.test(ua);

    const results = [];
    for (const raw of list) {
        const v = normalizeEvent(raw);
        if (!v.ok) { results.push({ accepted: false, counted: false, engaged: false, public: false, reason: v.error }); continue; }
        try {
            if (v.event.how === 'bot') {
                if (!service) { results.push({ accepted: false, counted: false, engaged: false, public: false, reason: 'how' }); continue; }
                results.push({ accepted: true, ...(await recordBot(v.event.ref, v.event.agent || 'bot', now)) });
                continue;
            }
            if (isBot) { results.push({ accepted: true, ...(await recordBot(v.event.ref, botName(ua), now)) }); continue; }
            // A first-party service recording for a person it acted for (Community's reply-as-chat): the
            // event's subject is the actor, but only when the caller holds media.views.record for this
            // ref's namespace (api.js passes the token's ns claim; the ref's service is its namespace);
            // outside it the subject is ignored and the request's own actor (or none) stands.
            let who = null;
            if (actForNamespaces && actForNamespaces.includes(v.event.ref.service) && v.event.subject) who = { actor: await actorHash('person', v.event.subject), person: true };
            if (!who) who = await actorFor(req, v.event.session);
            if (!who) { results.push({ accepted: false, counted: false, engaged: false, public: false, reason: 'session' }); continue; }
            if (overBudget(_hits, `actor:${who.actor}`, RATE_PER_MIN, now)) {
                results.push({ accepted: false, counted: false, engaged: false, public: false, reason: 'rate-limited' });
                continue;
            }
            const out = await recordOne(v.event, who.actor, now, { person: who.person, ip });
            results.push({ accepted: true, ...out });
        } catch (err) {
            console.warn('[Views] record failed:', err.message);
            results.push({ accepted: true, counted: false, engaged: false, public: false, reason: 'error' });
        }
    }
    return { results };
}

// ── Counts and aggregates ────────────────────────────────────

const round3 = (x) => Math.round(x * 1000) / 1000;

/** The real numbers of a row (item, day sum or site sum), with the ratios a creator reads. */
function realOfRow(row) {
    const r = {};
    for (const f of REAL_FIELDS) r[f] = f === 'watch_seconds' ? Math.round(n(row && row[f])) : n(row && row[f]);
    const views = n(row && row.views);
    r.avg_watch_seconds = r.people > 0 ? Math.round(r.watch_seconds / r.people) : null;
    r.click_through = r.impressions > 0 ? round3(Math.min(1, r.watched / r.impressions)) : null;
    r.real_share = views > 0 ? round3(Math.min(1, r.watched / views)) : null;
    r.bot_share = views > 0 ? round3(r.bot_views / views) : null;
    r.completion = r.people > 0 ? round3(Math.min(1, r.completed / r.people)) : null;
    return r;
}

/** The watch-time curve: 20 buckets (furthest 5 % of the item's length reached), each real viewer in one bucket. */
async function retention(ref) {
    if (isAudienceRef(ref)) return new Array(20).fill(0);
    const rows = await db.all('SELECT bucket, people FROM content_view_retention WHERE service = ? AND kind = ? AND item_id = ?', [ref.service, ref.kind, ref.id]);
    const buckets = new Array(20).fill(0);
    for (const r of rows) {
        const b = Number(r.bucket);
        if (Number.isInteger(b) && b >= 0 && b < 20) buckets[b] = n(r.people);
    }
    return buckets;
}

/**
 * An item's counts. Everyone: { views, peak_concurrent }. With `real` (the creator, an admin or a service; the API
 * decides): also { real: { impressions, previews, opens, plays, bot_views, watched, people, engaged, completed,
 * watch_seconds, avg_watch_seconds, click_through, real_share, bot_share, completion, by_site, bots } }, where
 * `bots` names the crawlers that fetched the item's pages ({ agent, views }, most often first, all time).
 */
function countsOfRow(row, { real = false } = {}) {
    const out = { views: n(row && row.views), peak_concurrent: row && row.live_peak != null ? n(row.live_peak) : null };
    if (real) out.real = realOfRow(row);
    return out;
}

const ROW_COLS = `creator_subject, live_peak, ${COUNTERS.join(', ')}`;

/** The creator a stored item names (a canonical subject when the caller sent one), or null. */
async function creatorOfStored(ref) {
    if (isNetworkProfile(ref)) {
        const stable = stableProfileSubject(ref.id);
        if (stable) return stable;
    }
    const table = countTableFor(ref.service, ref.kind);
    const row = await db.get(`SELECT creator_subject FROM ${table} WHERE service = ? AND kind = ? AND item_id = ?`, [ref.service, ref.kind, ref.id]);
    if (ref.service === 'chat') return await chatCreatorForRead(ref.kind, ref.id, row && row.creator_subject);
    return row && row.creator_subject ? String(row.creator_subject) : null;
}

async function countsFor(ref, { realFor = () => false } = {}) {
    const table = countTableFor(ref.service, ref.kind);
    const row = await db.get(`SELECT ${ROW_COLS} FROM ${table} WHERE service = ? AND kind = ? AND item_id = ?`, [ref.service, ref.kind, ref.id]);
    const creator = ref.service === 'chat'
        ? await chatCreatorForRead(ref.kind, ref.id, row && row.creator_subject)
        : (isNetworkProfile(ref) && stableProfileSubject(ref.id) ? stableProfileSubject(ref.id) : (row ? row.creator_subject : null));
    const real = !!realFor(creator, ref);
    const out = countsOfRow(row, { real });
    if (real && !isAudienceRef(ref)) {
        const sites = await db.all(
            `SELECT site, ${COUNTERS.map((c) => `SUM(${c}) AS ${c}`).join(', ')} FROM content_view_site_days
             WHERE service = ? AND kind = ? AND item_id = ? GROUP BY site ORDER BY SUM(views) DESC, site ASC LIMIT 50`,
            [ref.service, ref.kind, ref.id]);
        out.real.by_site = sites.map((s) => ({ site: s.site, views: n(s.views), ...realOfRow(s) }));
        const bots = await db.all(
            `SELECT agent, SUM(views) AS views FROM content_view_bot_days
             WHERE service = ? AND kind = ? AND item_id = ? GROUP BY agent ORDER BY SUM(views) DESC, agent ASC LIMIT 20`,
            [ref.service, ref.kind, ref.id]);
        out.real.bots = bots.map((b) => ({ agent: b.agent, views: n(b.views) }));
    }
    return out;
}

async function countsMany(refs, { realFor = () => false } = {}) {
    const out = {};
    const groups = new Map();
    for (const ref of refs) {
        const k = `${ref.service}\u0000${ref.kind}`;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(ref);
    }
    for (const [k, list] of groups) {
        const [service, kind] = k.split('\u0000');
        const ids = [...new Set(list.map((r) => r.id))];
        const table = countTableFor(service, kind);
        const audience = isAudienceRef({ service, kind });
        const chatActive = service === 'chat' ? await chatOwnerReadsActive() : false;
        for (let i = 0; i < ids.length; i += 200) {
            const chunk = ids.slice(i, i + 200);
            const rows = await db.all(
                `SELECT item_id, ${ROW_COLS} FROM ${table}
                 WHERE service = ? AND kind = ? AND item_id IN (${chunk.map(() => '?').join(',')})`,
                [service, kind, ...chunk]);
            const found = new Map(rows.map((r) => [String(r.item_id), r]));
            const owners = new Map();
            if (service === 'chat') {
                const ownerRows = await db.all(
                    `SELECT item_id, owner_subject FROM content_view_chat_owners
                     WHERE service = 'chat' AND kind = ? AND item_id IN (${chunk.map(() => '?').join(',')})`, [kind, ...chunk]);
                for (const o of ownerRows) owners.set(String(o.item_id), o.owner_subject ? String(o.owner_subject) : null);
            }
            const creatorFor = (id) => {
                const r = found.get(String(id));
                const legacy = r ? r.creator_subject : null;
                if (service === 'network' && kind === 'profile') {
                    const stable = stableProfileSubject(id);
                    if (stable) return stable;
                }
                // A binding (or its clearing) wins; an unbound ref keeps legacy attribution only until activation.
                if (service === 'chat') return owners.has(String(id)) ? owners.get(String(id)) : (chatActive ? null : (legacy || null));
                return legacy;
            };
            for (const id of chunk) {
                const row = found.get(String(id));
                out[`${service}:${kind}:${id}`] = countsOfRow(row, { real: !!realFor(creatorFor(id), { service, kind, id: String(id) }) });
            }
            // A real answer names the crawlers that fetched each item too (countsFor does the same for one item).
            const realIds = audience ? [] : chunk.filter((id) => { const r = found.get(String(id)); return r && realFor(creatorFor(id), { service, kind, id: String(id) }); });
            if (realIds.length) {
                const botRows = await db.all(
                    `SELECT item_id, agent, SUM(views) AS views FROM content_view_bot_days
                     WHERE service = ? AND kind = ? AND item_id IN (${realIds.map(() => '?').join(',')})
                     GROUP BY item_id, agent ORDER BY SUM(views) DESC, agent ASC`,
                    [service, kind, ...realIds]);
                const byItem = new Map();
                for (const b of botRows) {
                    const k = String(b.item_id);
                    if (!byItem.has(k)) byItem.set(k, []);
                    if (byItem.get(k).length < 20) byItem.get(k).push({ agent: b.agent, views: n(b.views) });
                }
                for (const id of realIds) {
                    const entry = out[`${service}:${kind}:${id}`];
                    if (entry && entry.real) entry.real.bots = byItem.get(String(id)) || [];
                }
            }
        }
    }
    return out;
}

/**
 * Report's read: per item, per creator or per site, over a window. → { scope, id, days, from, to, rows, totals }
 * A row is { id, service?, kind?, item_id?, site, creator, views, peak_concurrent } and, with `real`, the real numbers
 * (realOfRow). scope=site may add `by: 'site'` rows for every site at once (id omitted). `totals` sums every matching
 * row, not only the `limit` returned.
 *
 * Optional filters (12-16, Report's creator page): `creator` narrows to one creator's items — scope=item&creator=… is
 * their top items, scope=site&creator=… their views by site; `service`, `kind` and `item_id` narrow the other scopes
 * (for instance one item's views by site: scope=site&service=&kind=&item_id=). `scope=creator` without `id` lists every
 * creator (the route allows it to a service or an admin only). `offset_days=N` moves the window N days back (the period
 * before); `by_day: true` adds `daily: [{ day, views, peak_concurrent, …real }]` for the same window and filters.
 *
 * `computed_at` (ISO time) is the one clock the answer was computed from: the window's days, the 48 hours and the
 * watching-now window all come from it, so a day or hour boundary never splits one answer, and a reader (Report's
 * "Updated …" line) can say how old a copy is, even one a shared cache kept. `now` sets it (tests); default Date.now().
 */
async function aggregate({ now = null, scope = 'item', id = null, days = 30, offset_days = 0, service = null, kind = null, item_id = null, creator = null, limit = 100, real = false, by_day = false, by_agent = false, by_hour = false, by_kind = false, by_kind_real = null, people = false, live_now = false, wiki_allowed = false, creator_visible = true } = {}) {
    if (!['item', 'creator', 'site'].includes(scope)) return { error: 'views.scope' };
    const at = Number.isSafeInteger(now) && now > 0 ? now : Date.now();
    const d = Math.max(1, Math.min(365, parseInt(days, 10) || 30));
    const shift = Math.max(0, Math.min(3650, parseInt(offset_days, 10) || 0));
    const to = dayOf(at - shift * 86_400_000);
    const from = dayOf(at - (shift + d - 1) * 86_400_000);
    const where = ['t.day >= ?', 't.day <= ?', NON_AUDIENCE_SQL('t')];
    const params = [from, to];
    const owner = creator == null || creator === '' ? null : String(creator);
    // A site's numbers come from the site-day rows (the site that delivered each view, with the creator); the rest
    // from the item days. Chat creator attribution is always read through Chat's trusted owner table, never the
    // browser-supplied creator_subject stored by legacy rows.
    const table = scope === 'site' ? 'content_view_site_days' : 'content_view_days';
    if (scope === 'creator' && id != null && id !== '') { const c = creatorIs('t', id); where.push(c.sql); params.push(...c.params); }
    if (scope === 'site' && id) { where.push('t.site = ?'); params.push(String(id)); }
    if (scope === 'item' && !owner) {
        where.push('t.service = ?', 't.kind = ?', 't.item_id = ?');
        params.push(String(service || ''), String(kind || ''), String(id || ''));
    } else {
        if (service) { where.push('t.service = ?'); params.push(String(service)); }
        if (kind) { where.push('t.kind = ?'); params.push(String(kind)); }
        if (item_id != null && item_id !== '') { where.push('t.item_id = ?'); params.push(String(item_id)); }
    }
    if (owner) { const c = creatorIs('t', owner); where.push(c.sql); params.push(...c.params); }
    // Restricted Wiki rows: block historical/untrusted Wiki attribution from creator grouping/filters everywhere, block
    // restricted real breakdowns unless the caller is the trusted Wiki service or an admin, and gate live actor counts
    // independently of `real`. Public views use one public row set (including ordinary Wiki views) at every grouping
    // level; when a non-Wiki caller asks for real fields, the restricted columns are summed from non-Wiki rows only so
    // the public views reconcile while Wiki's real metrics stay withheld.
    const creatorScope = scope === 'creator' || owner != null;
    const excludeWikiCreator = !wiki_allowed && creatorScope;
    const excludeWikiReal = !wiki_allowed && real;
    const excludeWikiBreakdown = excludeWikiCreator || excludeWikiReal;
    const excludeWikiLive = !wiki_allowed;
    const publicWhere = excludeWikiCreator ? [...where, "t.service <> 'wiki'"] : where;
    const restrictReal = real && excludeWikiReal && !excludeWikiCreator;
    const creatorCol = effectiveCreator('t');
    const group = scope === 'item' ? 't.service, t.kind, t.item_id' : scope === 'creator' ? creatorCol : 't.site';
    const creatorExpr = wiki_allowed ? `MAX(${creatorCol})` : `MAX(CASE WHEN t.service <> 'wiki' THEN ${creatorCol} END)`;
    const select = scope === 'item'
        ? `t.service, t.kind, t.item_id, MAX(t.site) AS site, ${creatorExpr} AS creator`
        : scope === 'creator' ? `${creatorCol} AS creator_subject, MAX(t.site) AS site, ${creatorExpr} AS creator` : `t.site, ${creatorExpr} AS creator`;
    const sumCols = COUNTERS.map((c) => `SUM(t.${c})${c === 'watch_seconds' ? '' : '::bigint'} AS ${c}`).join(', ');
    const restrictedCols = restrictReal
        ? ', ' + COUNTERS.map((c) => `SUM(CASE WHEN t.service <> 'wiki' THEN t.${c} ELSE 0 END)${c === 'watch_seconds' ? '' : '::bigint'} AS __r_${c}`).join(', ')
            + ", COUNT(CASE WHEN t.service <> 'wiki' THEN 1 END) AS __r_rows"
        : '';
    const peakCol = 'MAX(t.live_peak) AS live_peak';
    const restrictedRow = (r) => {
        if (!restrictReal) return r;
        if (!r || !(Number(r.__r_rows) > 0)) return null;
        const out = {};
        for (const c of COUNTERS) out[c] = r['__r_' + c];
        return out;
    };
    const rows = await db.all(
        `SELECT ${select}, ${sumCols}, ${peakCol}${restrictedCols}
         FROM ${table} t ${CHAT_JOIN('t')} WHERE ${publicWhere.join(' AND ')}
         GROUP BY ${group} ORDER BY views DESC, ${group} ASC LIMIT ?`,
        [...params, Math.max(1, Math.min(500, parseInt(limit, 10) || 100))]);
    const out = rows.map((r) => {
        const base = {
            id: scope === 'item' ? `${r.service}:${r.kind}:${r.item_id}` : scope === 'creator' ? (r.creator_subject || null) : r.site,
            site: r.site || null,
            creator: real && creator_visible ? (r.creator || null) : null,
            views: n(r.views),
            peak_concurrent: r.live_peak == null ? null : n(r.live_peak),
        };
        if (real) {
            const rr = restrictedRow(r);
            if (rr) Object.assign(base, realOfRow(rr));
        }
        if (scope === 'item') { base.service = r.service; base.kind = r.kind; base.item_id = r.item_id; }
        return base;
    });
    const totalsRow = await db.get(
        `SELECT ${sumCols}, ${peakCol}${restrictedCols} FROM ${table} t ${CHAT_JOIN('t')} WHERE ${publicWhere.join(' AND ')}`,
        params);
    const realTotalsRow = restrictReal ? (restrictedRow(totalsRow) || {}) : totalsRow;
    const totals = { views: n(totalsRow && totalsRow.views), peak_concurrent: totalsRow && totalsRow.live_peak != null ? n(totalsRow.live_peak) : null,
        ...(real ? realOfRow(realTotalsRow || {}) : {}) };
    const answer = { scope, id: id || null, days: d, from, to, computed_at: new Date(at).toISOString(), real: !!real, rows: out, totals };
    // By kind (12-17, plan views step 4: Report's by-kind breakdown): the same filtered days grouped by service and kind.
    if (by_kind) {
        const kindPeak = 'MAX(t.live_peak) AS live_peak';
        const kindRows = await db.all(
            `SELECT t.service, t.kind, ${sumCols}, ${kindPeak}${restrictedCols} FROM ${table} t ${CHAT_JOIN('t')} WHERE ${publicWhere.join(' AND ')}
             GROUP BY t.service, t.kind ORDER BY views DESC, t.service ASC, t.kind ASC LIMIT 50`,
            params);
        const showReal = by_kind_real != null ? !!by_kind_real && !!real : !!real;
        answer.by_kind = kindRows.map((r) => {
            const row = {
                service: r.service,
                kind: r.kind,
                views: n(r.views),
                peak_concurrent: r.live_peak == null ? null : n(r.live_peak),
            };
            if (showReal) {
                const rr = restrictedRow(r);
                if (rr) Object.assign(row, realOfRow(rr));
            }
            return row;
        });
    }
    if (by_day) {
        const dayRows = await db.all(
            `SELECT t.day, ${sumCols}, ${peakCol}${restrictedCols} FROM ${table} t ${CHAT_JOIN('t')} WHERE ${publicWhere.join(' AND ')} GROUP BY t.day ORDER BY t.day ASC`,
            params);
        answer.daily = dayRows.map((r) => {
            const row = {
                day: r.day,
                views: n(r.views),
                peak_concurrent: r.live_peak == null ? null : n(r.live_peak),
            };
            if (real) {
                const rr = restrictedRow(r);
                if (rr) Object.assign(row, realOfRow(rr));
            }
            return row;
        });
    }
    // Which crawlers looked (0036): one item's, or a creator's across their items; real answers only, never a site's.
    const oneItem = scope === 'item' && !owner;
    const oneCreator = scope === 'creator' && id != null && id !== '';
    if (by_agent && real && (oneItem || oneCreator)) {
        const bw = ['b.day >= ?', 'b.day <= ?', NON_AUDIENCE_SQL('b')];
        const bp = [from, to];
        if (oneItem) { bw.push('b.service = ?', 'b.kind = ?', 'b.item_id = ?'); bp.push(String(service || ''), String(kind || ''), String(id || '')); }
        else { const c = creatorIs('b', id); bw.push(c.sql); bp.push(...c.params); }
        if (excludeWikiBreakdown) bw.push("b.service <> 'wiki'");
        const botRows = await db.all(
            `SELECT b.agent, SUM(b.views) AS views FROM content_view_bot_days b ${CHAT_JOIN('b')} WHERE ${bw.join(' AND ')} GROUP BY b.agent ORDER BY SUM(b.views) DESC, b.agent ASC LIMIT 20`,
            bp);
        answer.bots = botRows.map((r) => ({ agent: r.agent, views: n(r.views) }));
    }
    // Views by hour (Task D; 0037): the last 48 UTC hours, oldest first, zero hours included, item or one creator only.
    if (by_hour && real && (oneItem || oneCreator)) {
        const HOUR_MS = 3_600_000;
        const endMs = Math.floor(at / HOUR_MS) * HOUR_MS;
        const startMs = endMs - 47 * HOUR_MS;
        const hw = ['h.hour >= ?', 'h.hour <= ?', NON_AUDIENCE_SQL('h')];
        const hp = [hourOf(startMs), hourOf(endMs)];
        if (oneItem) {
            hw.push('h.service = ?', 'h.kind = ?', 'h.item_id = ?');
            hp.push(String(service || ''), String(kind || ''), String(id || ''));
        } else { const c = creatorIs('h', id); hw.push(c.sql); hp.push(...c.params); }
        if (excludeWikiBreakdown) hw.push("h.service <> 'wiki'");
        const hourRows = await db.all(
            `SELECT h.hour, SUM(h.views) AS views, SUM(h.engaged) AS engaged FROM content_view_hours h ${CHAT_JOIN('h')} WHERE ${hw.join(' AND ')} GROUP BY h.hour`,
            hp);
        const byHour = new Map(hourRows.map((r) => [String(r.hour), r]));
        answer.hours = [];
        for (let t = startMs; t <= endMs; t += HOUR_MS) {
            const hour = hourOf(t);
            const r = byHour.get(hour);
            answer.hours.push({ hour, views: n(r && r.views), engaged: n(r && r.engaged) });
        }
    }
    // New vs returning people (Task D; no migration): real answers only, item, one creator or network scope,
    // counts only, hidden below 5 people (the same privacy floor as the retention curve). Network scope is
    // scope=creator without an id, which the route allows to a service or an admin only: the same split across
    // every item, grouped by actor, earliest first watch decides new vs returning.
    const networkCreator = scope === 'creator' && (id == null || id === '');
    if (people && real && (oneItem || oneCreator || networkCreator)) {
        const fromMs = Date.parse(`${from}T00:00:00.000Z`);
        const toMs = Date.parse(`${to}T00:00:00.000Z`) + 86_400_000;
        let row;
        if (oneItem) {
            row = await db.get(
                `SELECT COUNT(*) AS total,
                        SUM(CASE WHEN first_ms >= ? AND first_ms < ? THEN 1 ELSE 0 END) AS new_people,
                        SUM(CASE WHEN chat_ms >= ? AND chat_ms < ? THEN 1 ELSE 0 END) AS chatters
                 FROM content_view_actors
                 WHERE service = ? AND kind = ? AND item_id = ? AND last_view_ms >= ? AND last_view_ms < ? AND ${NON_AUDIENCE_PLAIN}${excludeWikiBreakdown ? " AND service <> 'wiki'" : ''}`,
                [fromMs, toMs, fromMs, toMs, String(service || ''), String(kind || ''), String(id || ''), fromMs, toMs]);
        } else if (networkCreator) {
            const aw = ['1 = 1'];
            const ap = [];
            if (service) { aw.push('a.service = ?'); ap.push(String(service)); }
            if (kind) { aw.push('a.kind = ?'); ap.push(String(kind)); }
            if (item_id != null && item_id !== '') { aw.push('a.item_id = ?'); ap.push(String(item_id)); }
            aw.push("NOT (a.service = 'chat' AND a.kind IN ('server', 'channel'))");
            if (excludeWikiBreakdown) aw.push("a.service <> 'wiki'");
            row = await db.get(
                `WITH actors AS (
                     SELECT a.actor, MIN(a.first_ms) AS first_ms,
                            MAX(CASE WHEN a.last_view_ms >= ? AND a.last_view_ms < ? THEN 1 ELSE 0 END) AS seen,
                            MAX(CASE WHEN a.chat_ms >= ? AND a.chat_ms < ? THEN 1 ELSE 0 END) AS chatted
                     FROM content_view_actors a
                     WHERE ${aw.join(' AND ')}
                     GROUP BY a.actor
                 )
                 SELECT COUNT(*) AS total,
                        SUM(CASE WHEN first_ms >= ? AND first_ms < ? THEN 1 ELSE 0 END) AS new_people,
                        SUM(CASE WHEN chatted = 1 THEN 1 ELSE 0 END) AS chatters
                 FROM actors WHERE seen = 1`,
                [fromMs, toMs, fromMs, toMs, ...ap, fromMs, toMs]);
        } else {
            const c = creatorIs('d', id);
            row = await db.get(
                `WITH creator_items AS (
                     SELECT DISTINCT d.service, d.kind, d.item_id FROM content_view_days d ${CHAT_JOIN('d')}
                     WHERE ${c.sql} AND ${NON_AUDIENCE_SQL('d')}${excludeWikiBreakdown ? " AND d.service <> 'wiki'" : ''}
                 ), actors AS (
                     SELECT a.actor, MIN(a.first_ms) AS first_ms,
                            MAX(CASE WHEN a.last_view_ms >= ? AND a.last_view_ms < ? THEN 1 ELSE 0 END) AS seen,
                            MAX(CASE WHEN a.chat_ms >= ? AND a.chat_ms < ? THEN 1 ELSE 0 END) AS chatted
                     FROM content_view_actors a
                     JOIN creator_items ci ON ci.service = a.service AND ci.kind = a.kind AND ci.item_id = a.item_id
                     GROUP BY a.actor
                 )
                 SELECT COUNT(*) AS total,
                        SUM(CASE WHEN first_ms >= ? AND first_ms < ? THEN 1 ELSE 0 END) AS new_people,
                        SUM(CASE WHEN chatted = 1 THEN 1 ELSE 0 END) AS chatters
                 FROM actors WHERE seen = 1`,
                [...c.params, fromMs, toMs, fromMs, toMs, fromMs, toMs]);
        }
        const total = n(row && row.total);
        const fresh = n(row && row.new_people);
        answer.people = total < 5 ? { total, hidden: true } : { total, new: fresh, returning: total - fresh };
        // Chat rooms (12-16): of the people seen in the window, chatters posted in it (chat_ms inside the
        // window) and lurkers only opened. Answered only for service=chat queries; the floor above hides it too.
        if (service === 'chat' && total >= 5) {
            const chatters = n(row && row.chatters);
            answer.people.chat = { chatters, lurkers: total - chatters };
        }
    }
    // Watching now (12-16, the owner: people watching live right now across every site): distinct actors with a
    // live heartbeat inside LIVE_WINDOW_MS (90 s, the same window live_peak is raised from). Counts only, never
    // actors. Actors carry no site or creator, so service/kind/item filters narrow it directly and a creator
    // scope narrows through that creator's items; which delivering site a viewer came through cannot narrow it.
    // The route decides who may ask (bare site totals are open stats; anything narrower is a real answer only).
    if (live_now) {
        const aw = ['a.live = true', 'a.last_seen_ms >= ?', 'a.last_seen_ms <= ?'];
        const ap = [];
        let join = '';
        if (oneCreator || owner) {
            const c = creatorIs('d', oneCreator ? id : owner);
            join = `JOIN (SELECT DISTINCT d.service, d.kind, d.item_id FROM content_view_days d ${CHAT_JOIN('d')}
                    WHERE ${c.sql} AND ${NON_AUDIENCE_SQL('d')}${excludeWikiLive ? " AND d.service <> 'wiki'" : ''}) ci
                    ON ci.service = a.service AND ci.kind = a.kind AND ci.item_id = a.item_id`;
            ap.push(...c.params);
        }
        if (excludeWikiLive) aw.push("a.service <> 'wiki'");
        ap.push(at - LIVE_WINDOW_MS);
        ap.push(at);
        if (oneItem) {
            aw.push('a.service = ?', 'a.kind = ?', 'a.item_id = ?');
            ap.push(String(service || ''), String(kind || ''), String(id || ''));
        } else {
            if (service) { aw.push('a.service = ?'); ap.push(String(service)); }
            if (kind) { aw.push('a.kind = ?'); ap.push(String(kind)); }
            if (item_id != null && item_id !== '') { aw.push('a.item_id = ?'); ap.push(String(item_id)); }
        }
        const where = aw.join(' AND ');
        const totalRow = await db.get(`SELECT COUNT(DISTINCT a.actor) AS n FROM content_view_actors a ${join} WHERE ${where}`, ap);
        answer.totals.live_now = n(totalRow && totalRow.n);
        // Anonymous bare-site summaries stay aggregate-only for profile activity: never name a Network profile
        // (stable subject, legacy handle or withdrawn profile) as the busiest item; its viewers still count in
        // totals.live_now, and ordinary stream/game/etc summaries and authorized attribution are unchanged.
        const namedWhere = creator_visible ? where : `${where} AND NOT (a.service = 'network' AND a.kind = 'profile')`;
        const best = await db.get(
            `SELECT a.service, a.kind, a.item_id, COUNT(DISTINCT a.actor) AS n FROM content_view_actors a ${join}
             WHERE ${namedWhere} GROUP BY a.service, a.kind, a.item_id ORDER BY n DESC, a.service ASC, a.kind ASC, a.item_id ASC LIMIT 1`, ap);
        answer.live_busiest = best && n(best.n) > 0
            ? { service: String(best.service), kind: String(best.kind), item_id: String(best.item_id), live_now: n(best.n) } : null;
    }
    return answer;
}

/** The legacy /v /c visit counter adds to the same total, so a page's number never splits in two. */
async function addLegacyView(type, id) {
    const kind = type === 'clip' ? 'clip' : type === 'file' ? 'file' : 'vod';
    const ref = { service: 'media', kind, id: String(id) };
    const now = Date.now();
    try {
        const creator = await creatorOf(ref);
        await bumpAll(ref, { views: 1, plays: 1, watched: 1 }, { creator }, now);
    } catch { /* a page view that is not stored is not an error */ }
}

/** Forget item-scoped signed-in membership on account erasure, but not anonymous aggregate totals.
 * No reusable cross-item lookup key is stored; derive from each already-known item only for this erasure. */
async function eraseViewerMembership(subjects) {
    const list = [...new Set((subjects || []).map(String).filter(Boolean))];
    if (!list.length || !await db.get('SELECT 1 FROM content_view_lifetime_membership LIMIT 1')) return 0;
    let removed = 0;
    for (const subject of list) {
        const actor = await actorHash('person', subject);
        const result = await db.run(`DELETE FROM content_view_lifetime_membership
            WHERE member_key = ov_view_member_key(service, kind, item_id, ?)`, [actor]);
        removed += Number(result?.changes || 0);
    }
    return removed;
}

/** Forget the detailed windows (kept small; the lifetime qualifications and aggregate totals stay). */
async function prune(days = 30) {
    try { await db.run('DELETE FROM content_view_addr_days WHERE day < ?', [dayOf(Date.now() - 2 * 86_400_000)]); } catch { /* */ }
    try { await db.run('DELETE FROM content_view_bot_days WHERE day < ?', [dayOf(Date.now() - 120 * 86_400_000)]); } catch { /* */ }
    try { await db.run('DELETE FROM content_view_hours WHERE hour < ?', [hourOf(Date.now() - 14 * 86_400_000)]); } catch { /* */ }
    try {
        const before = Date.now() - days * 86_400_000;
        const actors = (await db.run('DELETE FROM content_view_actors WHERE first_ms < ?', [before])).changes;
        const audience = (await db.run('DELETE FROM content_view_audience_actors WHERE first_ms < ?', [before])).changes;
        return Number(actors || 0) + Number(audience || 0);
    } catch { return 0; }
}

module.exports = {
    record, normalizeEvent, normalizeRef, countsFor, countsMany, countsOfRow, realOfRow, creatorOfStored, aggregate, retention, addLegacyView, prune, eraseViewerMembership,
    setChatOwner, setChatOwners, eraseChatOwners, trustedChatOwner, chatOwnerReadsActive, activateChatOwnerReads,
    thresholdFor, keyOf, botName, MAX_BATCH, WINDOW_MS, LIVE_WINDOW_MS, PUBLIC_GAP_MS, REAL_SECONDS, ADDR_PEOPLE,
    _internals: { actorHash, overBudget, _hits },
};
