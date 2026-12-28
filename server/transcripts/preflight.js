'use strict';

// Route-scoped CORS preflight for the browser transcript, caption, translation and audio-event reads on the /api/v1
// alias. Like the frame reads (server/frames/preflight.js), only a GET preflight on a canonical Media ID bypasses the
// tenant /api/v1/:app preflight, so tenant overlap paths such as /api/v1/transcripts/stats, POST /access and every
// other method keep the tenant answer.
const ID = 'med_[0-9A-HJKMNP-TV-Z]{26}';
const TRANSCRIPT_READ = new RegExp(`^\\/api\\/v1\\/transcripts\\/${ID}(?:\\.(?:vtt|srt)|\\/translations\\/[^/]+)?\\/?$`);
const AUDIO_EVENTS_READ = new RegExp(`^\\/api\\/v1\\/audio-events\\/${ID}\\/?$`);

function isTranscriptReadPreflight(pathname, method) {
    const path = String(pathname || '');
    return (TRANSCRIPT_READ.test(path) || AUDIO_EVENTS_READ.test(path)) && String(method || '').toUpperCase() === 'GET';
}

module.exports = { isTranscriptReadPreflight };
