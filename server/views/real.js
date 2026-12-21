'use strict';
/**
 * OpenVibe.Media — one rule for the real numbers (the creator's own view counts: people, watched, engaged,
 * completed, watch time, the per-site split and the bots).
 *
 * Two counts (12-16): `views` is public everywhere; the real numbers are the creator's, an admin's and a
 * first-party service's. Every read path that publishes them asks this module, so no route publishes them by
 * accident:
 *
 *   realReader(caller) -> (creator, ref) -> boolean
 *     - a first-party service (svc:…) reads any item's real numbers;
 *     - the item's creator reads their own (their Network subject);
 *     - an admin reads them;
 *     - a Wiki-owned ref is stricter: only Media's trusted svc:wiki service (or an admin);
 *     - an app key, a person acting for an app user and an anonymous caller read none.
 *
 * The tenant routes (the VOD and clip APIs) cannot name a person's Network subject — tenantAuth knows an
 * app-local user id, not a subject — so a person there reads no real numbers. The tenant's app key is the
 * tenant's own backend, not a service principal: it reads none either. The real numbers are read through the
 * views API (GET /api/v1/views/counts?real=1), which names the creator, an admin or a service.
 */

/** A Wiki-owned ref: real numbers are gated to Media's trusted svc:wiki service (or an admin), never client creator data. */
const isWikiRef = (ref) => !!ref && ref.service === 'wiki';
const isWikiService = (caller) => !!(caller?.service && caller.claims && String(caller.claims.sub || '') === 'svc:wiki');
/** Admins and first-party services may read real numbers, subject to the separate Wiki gate. */
const isPrivileged = (caller) => !!(caller && (caller.admin || caller.service));

/** Whether this caller reads an item's real numbers, given the item's stored creator and ref. */
const realReader = (caller) => (creator, ref) => {
    if (isWikiRef(ref)) return isWikiService(caller) || !!(caller && caller.admin);
    if (isPrivileged(caller)) return true;
    return !!(caller && caller.subject && creator && caller.subject === creator);
};

/**
 * The caller of a tenant route: tenantAuth has already resolved the credential.
 * A svc: service token is a first-party service; an app key is the tenant's own backend (not a service
 * principal in the views API's sense); a person acting for an app user (X-OV-User-Id) is a person whose
 * Network subject the tenant routes cannot name.
 */
const tenantCaller = (req) => {
    const sub = String((req && req.principal && req.principal.sub) || '');
    const acting = String((req && req.authType) || '') === 'user';
    return { service: !acting && sub.startsWith('svc:'), subject: null, admin: false, claims: sub ? { sub } : null };
};

/**
 * The reader for a tenant route's request: the real numbers only when the route asked for them (?real=1) and
 * the caller may read that item's real numbers. One reader for a whole list, so the answer is per item.
 */
const tenantRealFor = (req) => {
    const reader = realReader(tenantCaller(req));
    const asked = /^(1|true)$/i.test(String((req && req.query && req.query.real) || ''));
    return (creator, ref) => asked && reader(creator, ref);
};

/** Whether the request asked for the real numbers (?real=1). */
const askedForReal = (req) => /^(1|true)$/i.test(String((req && req.query && req.query.real) || ''));

/**
 * The caller's standing on the tenant routes: a first-party service (svc:...) may read a creator's numbers, and only
 * when it asked for them (?real=1); an app key, a person acting for an app user and an anonymous caller may not. The
 * tenant routes cannot name a creator, so this standing is the whole answer there.
 */
const tenantMayReadReal = (req) => askedForReal(req) && isPrivileged(tenantCaller(req));

/**
 * The distinct-visitor count (how many different people looked) is the creator's number as much as the real counts
 * are: it is published only to a caller that may read that item's real numbers. The public view count stays. Where
 * the answer carries the item's counts, their own decision decides; where it does not (the write responses), the
 * caller's standing decides.
 */
const gateDistinct = (item, mayRead = null) => {
    if (!item || typeof item !== 'object') return item;
    const allowed = mayRead == null ? !!(item.counts && item.counts.real) : !!mayRead;
    if (!allowed) delete item.unique_views;
    return item;
};

/** Whether an answer carries any of the creator's real numbers. */
const carriesReal = (body, depth = 0) => {
    if (!body || typeof body !== 'object' || depth > 5) return false;
    if (Array.isArray(body)) return body.some((item) => carriesReal(item, depth + 1));
    if (body.counts && typeof body.counts === 'object' && body.counts.real) return true;
    if (body.unique_views != null) return true;
    return Object.values(body).some((value) => carriesReal(value, depth + 1));
};

/**
 * The cache header an answer that carries the creator's real numbers must carry: no shared cache may keep them, and a
 * browser must not either. The answer decides, not the route: what it carries is what needs the header.
 */
const privateAnswer = (res, body) => {
    if (carriesReal(body)) res.set('Cache-Control', 'private, no-store');
    return body;
};

module.exports = { realReader, tenantCaller, tenantRealFor, isPrivileged, isWikiRef, isWikiService, askedForReal, tenantMayReadReal, gateDistinct, carriesReal, privateAnswer };
