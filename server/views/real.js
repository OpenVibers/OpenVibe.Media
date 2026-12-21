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

module.exports = { realReader, tenantCaller, tenantRealFor, isPrivileged, isWikiRef, isWikiService };
