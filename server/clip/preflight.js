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

module.exports = { clipEndpointMethods, isClipPreflight };
