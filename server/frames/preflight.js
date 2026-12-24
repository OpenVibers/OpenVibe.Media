'use strict';

// Route-scoped CORS preflight for the browser frame reads (the frame at a time, /image, /strip, /assets/:leaf) on the
// /api/v1 alias. Only a GET preflight on a canonical Media ID bypasses the tenant /api/v1/:app preflight, so tenant
// overlap paths such as /api/v1/frames/stats and every other method keep the tenant answer.
const FRAME_READ = /^\/api\/v1\/frames\/med_[0-9A-HJKMNP-TV-Z]{26}(?:\/(?:image|strip|assets\/[^/]+))?\/?$/;

function isFrameReadPreflight(pathname, method) {
    return FRAME_READ.test(String(pathname || '')) && String(method || '').toUpperCase() === 'GET';
}

module.exports = { isFrameReadPreflight };
