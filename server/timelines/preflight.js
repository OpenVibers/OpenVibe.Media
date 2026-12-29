'use strict';

// Route-scoped CORS preflight for the canonical timeline endpoints. Only these exact path/method pairs
// bypass the tenant /api/v1/:app preflight; every other /api/v1/timelines path or method stays tenant-owned.
const MOUNTS = '(?:\\/v1|\\/api\\/v1)\\/timelines';
// Timeline object parameters are canonical Media IDs or Live stream aliases (server/timelines/alias.js). Matching
// only these throughout keeps tenant overlap paths such as /api/v1/timelines/stats or
// /api/v1/timelines/recordings/sprite.jpg with the tenant preflight and routes mounted before timelines.
// Express keeps req.path percent-encoded while route params are decoded, so Live alias prefixes accept both the
// literal colon and the URL-encoded %3A/%3a form browsers and clients send.
const OBJECT_ID = '(?:med_[0-9A-HJKMNP-TV-Z]{26}|(?:(?:live|stream)(?::|%3[Aa]))?[1-9][0-9]{0,15})';
const EPOCH = 'e[a-f0-9]{32}';
const ASSET = '(?:init(?:-[0-9]{1,6})?\\.mp4|(?:part|seg)-[0-9]{1,16}\\.m4s)';
const MARKER = '[A-Za-z0-9][A-Za-z0-9_-]{0,127}';
// A seek-bar picture sheet under its content name (server/timelines/sprite-frames.js SHEET).
const SHEET = '[a-f0-9]{16}\\.(?:jpg|webp)';
const CLIP_MOUNTS = '(?:\\/v1|\\/api\\/v1)\\/clips';
const CLIP_ID = 'med_[0-9A-HJKMNP-TV-Z]{26}';
const CLIP_ROOT = new RegExp(`^${CLIP_MOUNTS}\\/?$`);
const CLIP_ITEM = new RegExp(`^${CLIP_MOUNTS}\\/${CLIP_ID}\\/?$`);
const SNAPSHOT = new RegExp(`^${MOUNTS}/${OBJECT_ID}\\/?$`);
const ENDPOINTS = [
    { re: new RegExp(`^${MOUNTS}/${OBJECT_ID}/(?:hls\\.m3u8|storyboard\\.vtt|sprite\\.jpg|at|recap|search)\\/?$`), methods: ['GET', 'HEAD'] },
    { re: new RegExp(`^${MOUNTS}/${OBJECT_ID}/asset/${EPOCH}/${ASSET}\\/?$`), methods: ['GET', 'HEAD'] },
    { re: new RegExp(`^${MOUNTS}/${OBJECT_ID}/sheets/${SHEET}\\/?$`), methods: ['GET', 'HEAD'] },
    { re: new RegExp(`^${MOUNTS}/${OBJECT_ID}/markers/${MARKER}\\/?$`), methods: ['PUT', 'DELETE'] },
];

function timelineEndpointMethods(pathname) {
    const path = String(pathname || '');
    if (CLIP_ROOT.test(path)) return ['POST'];
    if (CLIP_ITEM.test(path)) return ['GET'];
    if (SNAPSHOT.test(path)) return ['GET', 'HEAD'];
    for (const endpoint of ENDPOINTS) {
        if (endpoint.re.test(path)) return endpoint.methods;
    }
    return null;
}

function isTimelinePreflight(pathname, method) {
    const methods = timelineEndpointMethods(pathname);
    if (!methods) return false;
    return methods.includes(String(method || '').toUpperCase());
}

module.exports = { timelineEndpointMethods, isTimelinePreflight };
