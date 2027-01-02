'use strict';
/**
 * Who may open a Media item: the one place the public read rules live.
 *
 *   objectGate(obj, { signed, listener, operator })  GET /o/:id's rule for a media object
 *   recordAudience(kind, record, { sharing, claims })   GET /v/:id's and /c/:id's audience for a vods/clips row
 *
 * The public routes (objects/routes.js publicRouter, public/routes.js serveMediaRecord) and the internal object
 * lookup (objects/lookup.js) all ask these, so an item the lookup calls open to anyone with its link is exactly
 * one the public routes serve to an anon with that link.
 */
const db = require('../db/database');
const review = require('../objects/review');

/** public | unlisted | private. Rows without a visibility fall back to is_public (0 = private). */
function recordVisibility(record) {
    return record.visibility || (record.is_public ? 'public' : 'private');
}

/**
 * GET /o/:id's gate. → { answer: 'ok' | 'gone' | 'missing', sandbox }. 'gone' is the 410 of a deleted item a reader
 * may know about; 'missing' is the 404 every closed item shares with an unknown id. With no options it is an anon
 * holding only the link. `signed` is a valid download (or listener) signature, `listener` a sound listener's link,
 * `operator` the logged 60-second operator view.
 */
async function objectGate(obj, { signed = false, listener = false, operator = false } = {}) {
    if (!obj) return { answer: 'missing', sandbox: false };
    // A pending review, a quarantine and a hidden sex-act object are indistinguishable from missing, exactly like a
    // private object. A signed read opens a sex-act object for its owner; the operator view opens either category.
    if (review.publicBlocked(obj, signed && !listener, operator)) return { answer: 'missing', sandbox: false };
    // Private objects (and every developer-project sandbox object) are indistinguishable from missing ones without
    // a valid signature — checked before the lifecycle answers, or a 410 for a deleted private object would still
    // say it existed.
    const sandbox = await db.isSandboxTenant(obj.app_id);
    if ((obj.visibility === 'private' || sandbox) && !signed && !operator) return { answer: 'missing', sandbox };
    if (obj.lifecycle_status === 'deleted') return { answer: 'gone', sandbox };
    if (obj.lifecycle_status !== 'ready') return { answer: 'missing', sandbox };
    // A sound's render, or a copy of one, asked again on every read: an address signed before its sound was taken
    // back or a source went private or hidden stops now, not at its expiry (server/sounds/routes.js).
    if (await require('../sounds/routes').renderWithheld(obj)) return { answer: 'missing', sandbox };
    return { answer: 'ok', sandbox };
}

/**
 * The audience of a vods/clips row. → { sandbox, visibility, audience, onList, shareRead }.
 * `audience` is public | link | people | private: the share row is the authority for an item that has one, a legacy
 * row keeps its column. A developer project's sandbox tenant is never public (ADR-014): its rows read as private
 * whatever their column or a share row says. With `claims` (the viewer, possibly null) a people/private item also
 * asks whether that viewer is on its list (`onList`). A share read that failed leaves the column's audience and
 * `shareRead` false: that is not evidence the item is open.
 */
async function recordAudience(kind, record, { sharing = null, claims } = {}) {
    const sandbox = await db.isSandboxTenant(record.app_id);
    const visibility = sandbox ? 'private' : recordVisibility(record);
    let audience = visibility === 'private' ? 'private' : visibility === 'unlisted' ? 'link' : 'public';
    let onList = false;
    let shareRead = true;
    if (sharing && !sandbox) {
        try {
            const share = await sharing.shareOf(kind, record.id);
            if (share && ['public', 'link', 'people', 'private'].includes(share.audience)) audience = share.audience;
            if (claims !== undefined && (audience === 'people' || audience === 'private')) onList = await sharing.canView(kind, record.id, claims);
        } catch (err) { shareRead = false; console.warn('[Public] share audience:', err.message); }
    }
    return { sandbox, visibility, audience, onList, shareRead };
}

module.exports = { recordVisibility, objectGate, recordAudience };
