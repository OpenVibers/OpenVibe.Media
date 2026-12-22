'use strict';

/**
 * OpenVibe.Media — the public view API (mounted at /api/v1/views, before the tenant routes).
 *
 *   POST /api/v1/views  { events: [view, …] }  (or one view object)   up to 20
 *        view = { ref: { service, kind, id, site?, creator? }, how: impression|preview|open|watch|live, seconds,
 *                 start?, of_seconds?, session?, subject? }     (how: bot, with agent, from a first-party service only;
 *                 subject — the person this was for — only from a first-party service holding
 *                 media.views.record exactly, never an app or a person's token)
 *        → { results: [{ accepted, counted, engaged, public, reason? }] }   counted = a real view
 *   GET  /api/v1/views/counts?service=&kind=&id=       → { ref, counts }
 *        ?service=&kind=&ids=1,2,3                     → { counts: { "service:kind:id": counts } }
 *        ?refs=<JSON [{service,kind,id}]>              → the same, at most 50 refs
 *        counts = { views, peak_concurrent } for everyone; add &real=1 with the creator's or an admin's Network token,
 *        or a first-party service token, for counts.real (people, watched, engaged, … and by_site for one item)
 *   GET  /api/v1/views/aggregate?scope=item|creator|site&id=&days=&service=&kind=&real=1
 *        &creator=<subject>        one creator's items (scope=item: top items; scope=site: their views by site)
 *        &item_id=&by_day=1        one item's sites (scope=site); adds daily: [{ day, views, peak_concurrent, …real }]
 *        &by_agent=1               (scope=item for one item, or scope=creator&id=) adds bots: [{ agent, views }], real only
 *        &by_hour=1                (scope=item for one item, or scope=creator&id=) adds hours: [{ hour, views, engaged }]
 *                                  for the last 48 UTC hours, zero-filled; real views only, real only
 *        &by_kind=1                adds by_kind: [{ service, kind, views, peak_concurrent, ...real }] grouped by
 *                                  service and kind for the same filters; real fields only on real answers
 *        &now=1                    adds totals.live_now (distinct people with a live heartbeat in the last
 *                                  90 s) and live_busiest (the item with most of them, counts only); bare
 *                                  site totals are open stats, anything narrower is a real answer only
 *        &people=1                 (with service=chat also people.chat {chatters, lurkers} for the window;
 *                                  scope=item for one item, scope=creator&id= for one creator, or
 *                                  scope=creator without id for the network-wide answer, a service or
 *                                  admin only) adds people: { total, new, returning }
 *                                  for the window, or { total, hidden: true } below 5 people; real only
 *        &offset_days=N            moves the window N days back (the period before); scope=creator without id lists
 *                                  every creator (a service or an admin only)
 *        → { scope, id, days, from, to, real, rows, totals } for Report: the public views for anyone; the real numbers
 *        for a service, an admin, the creator's own scope=creator, or every site's totals (scope=site, the open stats;
 *        not a creator's site breakdown)
 *   GET  /api/v1/views/retention?service=&kind=&id= → { buckets: [people …20] } the watch-time curve (furthest 5 %
 *        bucket of the item's length each real viewer reached); the item's creator, an admin or a service only.
 *
 * Two counts (12-16): `views` is public everywhere; the real numbers are the creator's and admins' (an item's creator
 * is the canonical subject its owner sent or Media knows). A creator who wants them public shows them themselves.
 *
 * This is a browser beacon: CORS * and no cookie, no IP or user agent stored. It answers 200 for an event it did not
 * count (a bot, a repeated view inside the window, a rate limit) and never says whether an item exists.
 */
const express = require('express');
const views = require('./unified');
const auth = require('../auth');

/** A missing or invalid credential is public. Verified non-service principals are not people or recorders. */
async function callerOf(req) {
    const m = /^Bearer ([A-Za-z0-9._~+/=-]{10,4096})$/.exec(String(req.get('authorization') || ''));
    const anon = { service: false, subject: null, admin: false, readOnly: false };
    if (!m) return anon;
    try {
        const verified = await auth.verifyServiceTokenResult(m[1]);
        // The verifier has authenticated the token before returning this refusal. Never opt sandbox
        // credentials in or let an authenticated project silently fall through to the anonymous write path.
        if (verified.code === 'token.sandbox_refused') return { ...anon, readOnly: true };
        if (verified.ok) {
            const { claims } = verified;
            if (claims.actor_type === 'service' && /^svc:/.test(claims.sub)) return { ...anon, service: true, claims };
            return { ...anon, readOnly: true };
        }
    } catch { /* a person, maybe */ }
    try { const who = await auth.viewerOf(m[1]); if (who) return { ...anon, subject: who.subject, admin: who.admin }; } catch { /* */ }
    return anon;
}
/** Admins and first-party services may read real numbers, subject to the separate Wiki gate. */
const isPrivileged = (caller) => !!(caller && (caller.admin || caller.service));
const wantsReal = (req) => req.query.real === '1' || req.query.real === 'true';
/** A Wiki-owned ref: real numbers are gated to Media's trusted svc:wiki service (or an admin), never client creator data. */
const isWikiRef = (ref) => !!ref && ref.service === 'wiki';
const isWikiService = (caller) => !!(caller?.service && caller.claims && String(caller.claims.sub || '') === 'svc:wiki');
/** Whether this caller reads an item's real numbers, given the item's stored creator and ref. */
const realReader = (caller) => (creator, ref) => {
    if (isWikiRef(ref)) return isWikiService(caller) || !!(caller && caller.admin);
    if (isPrivileged(caller)) return true;
    return !!(caller && caller.subject && creator && caller.subject === creator);
};

const router = express.Router();

function cors(req, res) {
    res.set({
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Max-Age': '600',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        Vary: 'Origin',
    });
}

router.use((req, res, next) => { cors(req, res); if (req.method === 'OPTIONS') return res.status(204).end(); return next(); });

router.post('/', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const list = Array.isArray(body) ? body : Array.isArray(body.events) ? body.events : body.ref ? [body] : null;
    if (!list || !list.length) return res.status(400).json({ error: 'Send { events: [ … ] } with at least one view', code: 'views.batch_size' });
    if (list.length > views.MAX_BATCH) return res.status(400).json({ error: `At most ${views.MAX_BATCH} views in one call`, code: 'views.batch_size' });
    const caller = await callerOf(req);
    if (caller.readOnly) {
        return res.json({ results: list.map(() => ({ accepted: false, counted: false, engaged: false, public: false, reason: 'principal' })) });
    }
    // Only a first-party service holding media.views.record exactly may record for the person it acted
    // for (an event's subject): never a developer-app token (verifyServiceToken accepts those too), never
    // a person's token (that path is service:false), and no wildcard grant counts for another person's name.
    // The namespaces the token may assert people in (its ns claim, from the grant's namespaces):
    // record() honors an event's subject only when the event's ref service is one of them, so
    // Community's record grant (ns ['community']) can never assert people on another site's refs.
    const canActFor = !!(caller.service && caller.claims
        && Array.isArray(caller.claims.cap) && caller.claims.cap.includes('media.views.record'));
    const actForNamespaces = canActFor ? (Array.isArray(caller.claims.ns) ? caller.claims.ns : []) : null;
    const out = await views.record(list, { req, service: caller.service, actForNamespaces });
    if (out.error) return res.status(400).json({ error: 'At most 20 views in one call', code: out.error });
    return res.json(out);
});

router.get('/counts', async (req, res) => {
    const real = wantsReal(req);
    // The real numbers are one person's: never in a shared cache. The public answer is the same for everyone.
    res.set('Cache-Control', real ? 'private, no-store' : 'public, max-age=30');
    if (real) res.set('Vary', 'Origin, Authorization');
    const realFor = real ? realReader(await callerOf(req)) : () => false;
    const refsParam = String(req.query.refs || '');
    if (refsParam) {
        let refs;
        try { refs = JSON.parse(refsParam); } catch { return res.status(400).json({ error: 'refs must be JSON', code: 'views.refs' }); }
        if (!Array.isArray(refs) || refs.length > 50) return res.status(400).json({ error: 'refs is an array of at most 50 refs', code: 'views.refs' });
        const valid = [];
        for (const raw of refs) { const r = views.normalizeRef(raw); if (r.ok) valid.push(r.ref); }
        return res.json({ counts: await views.countsMany(valid, { realFor }) });
    }
    const service = String(req.query.service || '');
    const kind = String(req.query.kind || '');
    const ids = String(req.query.ids || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200);
    if (!service || !kind) return res.status(400).json({ error: 'service and kind are required', code: 'views.ref' });
    if (req.query.id != null || (!ids.length && req.query.id != null)) {
        const r = views.normalizeRef({ service, kind, id: req.query.id });
        if (!r.ok) return res.status(400).json({ error: 'a valid ref is required', code: r.error });
        return res.json({ ref: r.ref, counts: await views.countsFor(r.ref, { realFor }) });
    }
    if (!ids.length) return res.status(400).json({ error: 'id or ids is required', code: 'views.ref' });
    const refs = ids.map((id) => ({ service, kind, id })).filter((r) => views.normalizeRef(r).ok);
    return res.json({ counts: await views.countsMany(refs, { realFor }) });
});

router.get('/retention', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.set('Vary', 'Origin, Authorization');
    const r = views.normalizeRef({ service: req.query.service, kind: req.query.kind, id: req.query.id });
    if (!r.ok) return res.status(400).json({ error: 'a valid ref is required', code: r.error });
    const caller = await callerOf(req);
    const creator = await views.creatorOfStored(r.ref);
    const allowed = realReader(caller)(creator, r.ref);
    if (!allowed) return res.status(403).json({ error: "Only the item's creator, an admin or a service reads its retention", code: 'views.retention' });
    return res.json({ buckets: await views.retention(r.ref) });
});

router.get('/aggregate', async (req, res) => {
    const scope = String(req.query.scope || 'item');
    const id = req.query.id != null ? String(req.query.id) : null;
    const creator = req.query.creator != null && String(req.query.creator) !== '' ? String(req.query.creator) : null;
    if (creator && creator.length > 200) return res.status(400).json({ error: 'creator is at most 200 characters', code: 'views.creator' });
    const byDay = req.query.by_day === '1' || req.query.by_day === 'true';
    const byAgent = req.query.by_agent === '1' || req.query.by_agent === 'true';
    const byHour = req.query.by_hour === '1' || req.query.by_hour === 'true';
    const byKind = req.query.by_kind === '1' || req.query.by_kind === 'true';
    const people = req.query.people === '1' || req.query.people === 'true';
    const liveNow = req.query.now === '1' || req.query.now === 'true';
    const service = req.query.service != null && req.query.service !== '' ? String(req.query.service) : null;
    const kind = req.query.kind != null && req.query.kind !== '' ? String(req.query.kind) : null;
    const item_id = req.query.item_id != null && req.query.item_id !== '' ? String(req.query.item_id) : null;
    // Open stats are a site's totals and nothing narrower: any creator, service, kind or item filter makes the real
    // numbers the creator's, an admin's or a service's only (12-16).
    const openStats = scope === 'site' && !creator && !service && !kind && !item_id;
    const realRequested = wantsReal(req);
    const creatorListing = scope === 'creator' && (id == null || id === '');
    let caller = null;
    if (realRequested || (liveNow && !openStats) || creatorListing) caller = await callerOf(req);
    if (creatorListing && !isPrivileged(caller)) {
        res.set('Cache-Control', 'private, no-store');
        res.set('Vary', 'Origin, Authorization');
        return res.status(403).json({ error: 'every creator\'s numbers are for a service or an admin', code: 'views.creators' });
    }
    let real = false;
    if (realRequested) {
        if (!caller) caller = await callerOf(req);
        const wikiQuery = service === 'wiki';
        const wikiGate = () => caller.admin || isWikiService(caller);
        if (wikiQuery) real = wikiGate();
        else if (isPrivileged(caller)) real = true;
        else if (openStats) real = true;
        else if (scope === 'creator') real = !!caller.subject && caller.subject === id;
        else if (creator) real = !!caller.subject && caller.subject === creator;
        else if (scope === 'item' && caller.subject) {
            real = (await views.creatorOfStored({ service: String(service || ''), kind: String(kind || ''), id: String(id || '') })) === caller.subject;
        } else if (scope === 'site' && item_id && service && kind && caller.subject) {
            real = (await views.creatorOfStored({ service, kind, id: item_id })) === caller.subject;
        }
    }
    // The bare site-total open-stats exception keeps anonymous totals real, but a narrower by-kind breakdown needs
    // its own authority (a service, an admin, or a creator for their own scope if real was granted above).
    const byKindReal = byKind && real && (!openStats || isPrivileged(caller));
    // Any real=1 aggregate depends on who is asking (Wiki's gate, creator ownership, service/admin), and the
    // network-wide creator listing requires service/admin credentials even without real=1: never in a shared cache,
    // including a denied request whose answer is public-only, and vary by Authorization in every case.
    res.set('Cache-Control', realRequested || liveNow || (real && !openStats) || byKindReal || creatorListing ? 'private, no-store' : 'public, max-age=60');
    if (realRequested || real || liveNow || creatorListing) res.set('Vary', 'Origin, Authorization');
    const out = await views.aggregate({
        real,
        // Bare site totals are aggregate-only for anonymous callers: per-site rows omit creator attribution (which
        // would otherwise expose a creator's stable subject, such as a formerly public Network profile). Authorized
        // service/admin and creator-scoped reads keep their attribution and numbers.
        creator_visible: !openStats || isPrivileged(caller),
        wiki_allowed: !!(caller && (caller.admin || isWikiService(caller))),
        scope,
        id,
        creator,
        by_day: byDay,
        by_agent: byAgent,
        by_hour: byHour,
        by_kind: byKind,
        by_kind_real: byKindReal,
        people,
        live_now: liveNow && (openStats || real),
        offset_days: req.query.offset_days,
        days: req.query.days,
        service,
        kind,
        item_id,
        limit: req.query.limit,
    });
    if (out.error) return res.status(400).json({ error: 'scope is item, creator or site', code: out.error });
    return res.json(out);
});

module.exports = router;
