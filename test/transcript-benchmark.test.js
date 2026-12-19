'use strict';
// Transcript benchmark (plan-media-brain item 161, Media side): metrics for one transcript
// document and its VTT/SRT forms, batch availability/latency, and the no-fabrication rules.
const assert = require('assert');
const bench = require('../server/transcripts/benchmark');

(async () => {
    const doc = {
        object_id: 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2A3', kind: 'vod', language: 'en', duration_ms: 120000,
        text: 'hello there world',
        segments: [
            { start_ms: 0, end_ms: 2000, text: 'hello' },
            { start_ms: 30000, end_ms: 32500, text: 'there world' },
        ],
        sound_events: [{ start_ms: 10000, end_ms: 11000, label: 'laughter', confidence: 0.8 }],
    };
    const vtt = 'WEBVTT\n\n00:00.000 --> 00:02.000\nhello\n';
    const srt = '1\n00:00:00,000 --> 00:00:02,000\nhello\n';

    const m = bench.transcriptMetrics(doc, { formats: { vtt, srt }, readMs: 12.345 });
    assert.strictEqual(m.object_id, doc.object_id);
    assert.strictEqual(m.duration_ms, 120000);
    assert.strictEqual(m.segments, 2);
    assert.strictEqual(m.sound_events, 1);
    assert.strictEqual(m.words, 3);
    assert.strictEqual(m.speech_share, 0.0375, '4500 ms of speech over 120000 ms');
    assert.strictEqual(m.bytes.json, Buffer.byteLength(JSON.stringify(doc)));
    assert.strictEqual(m.bytes.vtt, Buffer.byteLength(vtt));
    assert.strictEqual(m.bytes.srt, Buffer.byteLength(srt));
    assert.strictEqual(m.read_ms, 12.345);

    const bare = bench.transcriptMetrics({ segments: [], sound_events: [] });
    assert.strictEqual(bare.duration_ms, null);
    assert.strictEqual(bare.speech_share, null);
    assert.strictEqual(bare.bytes.json, Buffer.byteLength(JSON.stringify({ segments: [], sound_events: [] })));
    assert.strictEqual(bare.bytes.vtt, null);
    assert.strictEqual(bare.bytes.srt, null);
    assert.strictEqual(bare.read_ms, null);

    let clock = 0;
    const result = await bench.runTranscriptBenchmark({
        objectIds: [doc.object_id, 'med_missing', doc.object_id],
        now: () => clock,
        read: async (id) => {
            clock += id === doc.object_id ? 100 : 50;
            if (id !== doc.object_id) throw Object.assign(new Error('Transcript not found'), { status: 404 });
            return { doc, formats: { vtt: 'WEBVTT\n' }, readMs: 100 };
        },
    });
    assert.strictEqual(result.objects, 2, 'duplicate request ids collapse to one measurement');
    assert.strictEqual(result.succeeded, 1);
    assert.strictEqual(result.failed, 1);
    assert.strictEqual(result.availability, 0.5);
    assert.strictEqual(result.latency.p50_ms, 100);
    assert.strictEqual(result.results[1].ok, false);
    assert.strictEqual(result.results[1].status, 404);
    assert.strictEqual(result.totals.words, 3);
    assert.strictEqual(result.totals.vtt, 7);

    await assert.rejects(() => bench.runTranscriptBenchmark({ objectIds: [], read: async () => doc }), /non-empty/);
    await assert.rejects(() => bench.runTranscriptBenchmark({ objectIds: [doc.object_id], read: null }), /read must be a function/);
    const many = Array.from({ length: bench.MAX_OBJECTS + 1 }, (_, i) => `med_${i}`);
    await assert.rejects(() => bench.runTranscriptBenchmark({ objectIds: many, read: async () => doc }), /at most/);
    assert.throws(() => bench.transcriptMetrics({ text: 'x'.repeat(40 * 1024 * 1024) }), /larger than the benchmark cap/);

    console.log('transcript benchmark: document metrics, null-when-absent rules, batch availability/latency and bounds pass');
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
