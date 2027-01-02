'use strict';
// The defensive transcript helper returns only the common missing response for an invented sandbox record.
// No route, real tenant, recording, upstream request, or media bytes are involved.
const assert = require('node:assert/strict');
const dbPath = require.resolve('../server/db/database');
const framePath = require.resolve('../server/thumbnails/live-frame-service');
let reads = 0, calls = 0, sandbox = true;
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: {
    get: async (_sql, [id]) => { reads++; return { id, app_id: 'fixture', visibility: 'public', is_public: 1, clips_only: 0, title: 'Invented title' }; },
    isSandboxTenant: async () => sandbox,
} };
require.cache[framePath] = { id: framePath, filename: framePath, loaded: true, exports: { APP_INTERNAL_URLS: {} } };
(async () => {
    const realFetch = global.fetch;
    global.fetch = async () => { calls++; throw Error('External fetch forbidden'); };
    try {
        const { getVodTranscript, vodNotFound } = require('../server/public/dev-data');
        assert.deepEqual(await getVodTranscript(1),vodNotFound());
        assert.deepEqual(await getVodTranscript(1),vodNotFound());
        assert.equal(reads,1,'repeated missing response can stay cached');
        sandbox = false;
        assert.equal((await getVodTranscript(2)).status,200,'ordinary metadata still produces its normal response');
        sandbox = true;
        assert.deepEqual(await getVodTranscript(2),vodNotFound(),'the current missing-state policy also covers a cached answer');
        assert.equal(reads,2,'the cached data did not need another recording read');
        assert.equal(calls,0,'no upstream activity');
        console.log('dev-data-sandbox-transcript-missing: invented record returns the missing response');
    } finally {
        global.fetch = realFetch;
        delete require.cache[dbPath]; delete require.cache[framePath];
    }
})().catch(err=>{console.error(err);process.exitCode=1;});
