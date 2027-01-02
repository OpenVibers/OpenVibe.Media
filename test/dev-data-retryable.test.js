'use strict';
// Public Media dev-data aliases (single VOD, slot and streamer transcripts) must preserve a retryable
// transcript-source failure (Live's 503) instead of turning it into a cached 200 with stale/missing text.
const assert = require('assert');

(async () => {
    const dbPath = require.resolve('../server/db/database');
    const framesPath = require.resolve('../server/thumbnails/live-frame-service');
    require.cache[dbPath] = {
        id: dbPath, filename: dbPath, loaded: true,
        exports: {
            isSandboxTenant: async () => false,
            get: async (sql, params) => ({ id: params[0], app_id: 'live', title: 'VOD', created_at: '2026-12-20', duration_seconds: 10,
                visibility: 'public', is_recording: 0, managed_stream_id: 1, user_id: 7, ai_overview: null, ai_transcript: 'STALE',
                ai_analyzed_at: null, is_public: 1, clips_only: 0 }),
            all: async () => [{ id: 5, app_id: 'live', title: 'VOD', created_at: '2026-12-20', duration_seconds: 10,
                visibility: 'public', is_recording: 0, managed_stream_id: 1, user_id: 7, ai_overview: null, ai_transcript: 'STALE',
                ai_analyzed_at: null }],
        },
    };
    require.cache[framesPath] = {
        id: framesPath, filename: framesPath, loaded: true,
        exports: {
            APP_INTERNAL_URLS: { live: 'http://127.0.0.1:1' },
            resolveSelector: async (_appId, sel) => ({ msid: 1, label: `slot ${sel}` }),
            appLiveStreams: async () => [{ username: 'ann', user_id: 7 }],
        },
    };
    let fetchCount = 0;
    let fail = true;
    let malformedArray = false;
    const realFetch = global.fetch;
    global.fetch = async (url) => {
        if (String(url).includes('/api/chat-ai/vod-transcripts')) {
            fetchCount++;
            if (fail) return { ok: false, status: 503, json: async () => ({ error: 'Transcripts are unavailable' }) };
            if (malformedArray) return { ok: true, status: 200, json: async () => ({ transcripts: [{ transcript: 'Bad array' }] }) };
            return { ok: true, status: 200, json: async () => ({ transcripts: { 5: { transcript: 'Fresh text', segments: [{ start: 0, end: 1, text: 'Fresh text' }], events: [] } } }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
    };
    try {
        const dev = require('../server/public/dev-data');
        const vod = await dev.getVodTranscript(5);
        assert.strictEqual(vod.status, 503, 'single VOD transcript propagates retryable failure');
        assert.ok(!JSON.stringify(vod.body).includes('STALE'), 'does not fall back to the stale legacy column');
        const slot = await dev.getTranscriptTimeline('live', '1', 10);
        assert.strictEqual(slot.status, 503, 'slot transcript timeline propagates retryable failure');
        const streamer = await dev.getTranscriptTimeline('live', '@ann', 10);
        assert.strictEqual(streamer.status, 503, 'streamer transcript timeline propagates retryable failure');
        assert.strictEqual(fetchCount, 3, 'a 503 is not cached; each alias asks the source again');
        fail = false;
        malformedArray = true;
        const badArray = await dev.getVodTranscript(5);
        assert.strictEqual(badArray.status, 503, 'an array transcripts response is malformed, not a transcript map');
        assert.ok(!JSON.stringify(badArray.body).includes('STALE') && !JSON.stringify(badArray.body).includes('Bad array'), 'no stale or malformed transcript is used');
        assert.strictEqual(fetchCount, 4, 'the malformed array response is retryable and not cached');
        malformedArray = false;
        const fresh = await dev.getTranscriptTimeline('live', '1', 10);
        assert.strictEqual(fresh.status, 200);
        assert.strictEqual(fresh.body.sessions[0].transcript, 'Fresh text', 'a recovered source returns fresh transcript');
        const cached = await dev.getVodTranscript(5);
        assert.strictEqual(cached.status, 200);
        assert.strictEqual(cached.body.transcript, 'Fresh text');
        const before = fetchCount;
        await dev.getVodTranscript(5);
        assert.strictEqual(fetchCount, before, 'a successful answer is still cached');
        console.log('dev-data retryable: transcript source 503 is preserved and not cached as success');
    } finally {
        global.fetch = realFetch;
        delete require.cache[dbPath];
        delete require.cache[framesPath];
    }
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
