'use strict';

// Route-scoped CORS preflight for the browser frame reads (the frame at a time, /image, /strip, /assets/:leaf) and the
// frame batch (POST /batch, a read of up to 60 frames) on the /api/v1 alias. Only a GET preflight (POST for the batch)
// on a canonical Media ID bypasses the tenant /api/v1/:app preflight, so tenant overlap paths such as
// /api/v1/frames/stats and every other method keep the tenant answer.
const MEDIA_ID = 'med_[0-9A-HJKMNP-TV-Z]{26}';
const FRAME_READ = new RegExp(`^\\/api\\/v1\\/frames\\/${MEDIA_ID}(?:\\/(?:image|strip|assets\\/[^/]+))?\\/?$`);
const FRAME_BATCH = new RegExp(`^\\/api\\/v1\\/frames\\/${MEDIA_ID}\\/batch\\/?$`);

function isFrameReadPreflight(pathname, method) {
    return FRAME_READ.test(String(pathname || '')) && String(method || '').toUpperCase() === 'GET';
}

function isFrameBatchPreflight(pathname, method) {
    return FRAME_BATCH.test(String(pathname || '')) && String(method || '').toUpperCase() === 'POST';
}

module.exports = { isFrameReadPreflight, isFrameBatchPreflight };
