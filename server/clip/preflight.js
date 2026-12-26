'use strict';

// Route-scoped CORS preflight for the UTC clip endpoints (server/clip/utc-routes.js), mirroring
// server/timelines/preflight.js: only these exact path/method pairs bypass the tenant /api/v1/:app
// preflight (the /api/v1/clips mount overlaps it with app "clips"); every other clips path or method
// stays tenant-owned. Authorization is unchanged — preflight answers no credential question.
const MOUNTS = '(?:\\/v1|\\/api\\/v1)\\/clips';
const OBJECT_ID = 'med_[0-9A-HJKMNP-TV-Z]{26}';
const CREATE = new RegExp(`^${MOUNTS}/?$`);
const READ = new RegExp(`^${MOUNTS}/${OBJECT_ID}/?$`);

function clipEndpointMethods(pathname) {
    const path = String(pathname || '');
    if (CREATE.test(path)) return ['POST'];
    if (READ.test(path)) return ['GET'];
    return null;
}

function isClipPreflight(pathname, method) {
    const methods = clipEndpointMethods(pathname);
    if (!methods) return false;
    return methods.includes(String(method || '').toUpperCase());
}

// CORS on actual clip responses: browser SDK calls are bearer calls with credentials omitted, so the
// wildcard goes only to a call without a Cookie, and never with Access-Control-Allow-Credentials. A call
// without an Origin keeps main's wildcard (#753, test/clips-cors.test.js): it grants nothing without
// credentials, and the answer is private, no-store so no cache can hand it to a cookie-bearing call.
// Retry-After is not a CORS-safelisted response header: without exposing it a browser client cannot
// read the back-off on a 429 (too many pending clip jobs).
const EXPOSE = 'Location, Retry-After, X-OpenVibe-Request-Id';

function setClipCors(req, res) {
    if (req.get('Cookie')) return;
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Expose-Headers', EXPOSE);
}

module.exports = { clipEndpointMethods, isClipPreflight, setClipCors };
