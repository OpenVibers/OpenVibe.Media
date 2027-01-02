'use strict';

// The route-scoped preflight decision shared by the app and its local contract test.
const FRAME_SEARCH_OPTIONS = /^\/api\/v1\/frames\/[^/]+\/search\/?$/;
const { isFrameReadPreflight, isFrameBatchPreflight } = require('./frames/preflight');
const { isTranscriptReadPreflight } = require('./transcripts/preflight');
const { isTimelinePreflight } = require('./timelines/preflight');

function isRoutePreflight(pathname, method) {
    return FRAME_SEARCH_OPTIONS.test(pathname) || isFrameReadPreflight(pathname, method)
        || isFrameBatchPreflight(pathname, method)
        || isTranscriptReadPreflight(pathname, method)
        || isTimelinePreflight(pathname, method);
}

module.exports = { isRoutePreflight };
