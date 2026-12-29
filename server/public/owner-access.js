'use strict';
// Who may read a closed (private, or Specific-people) vods/clips row on the public serving routes, apart from its
// share list: the watch route (routes.js) and the captions track (captions.js) ask this one question.
//
// A user id is a number in its app's own user space (auth.js: an app key or a first-party service token names the
// caller in X-OV-User-Id), so the same number in two apps is two different people. The owner is therefore the row's
// user AND the row's app: an app acting for its user 5 owns only its own rows of user 5.

/**
 * @param {object} record  a vods/clips row (id, app_id, user_id)
 * @param {object} req     the request, after optionalIdentity
 * @param {'vod'|'clip'|null} kind  with a kind, a short-lived signed URL for this row also reads it
 */
function canAccessPrivate(record, req, kind = null) {
    if (!record || !req) return false;
    const ownApp = req.appId != null && req.appId === record.app_id;
    // The owning app, with its own key.
    if (req.authType === 'app' && ownApp) return true;
    // The owning app acting for the owning user.
    if (req.authType === 'user' && ownApp && req.userId != null && record.user_id === req.userId) return true;
    // …or a short-lived URL the owning app signed for a reader that holds no key (GET /api/vods/:id/signed-url).
    if (kind && req.query && req.query.exp && req.query.sig) {
        try { return require('../objects/signing').verifyMedia(kind, record.id, req.query.exp, String(req.query.sig)); } catch { return false; }
    }
    return false;
}

module.exports = { canAccessPrivate };
