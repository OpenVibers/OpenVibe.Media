'use strict';

const assert = require('node:assert/strict');
const db = require('../server/db/database');
const { resolveObjectId } = require('../server/timelines/alias');
const recordings = require('../server/vod/recordings');

const OBJECT = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';

(async () => {
    const original = { all: db.all, get: db.get, byKey: recordings.byKey };
    const queries = [];
    try {
        db.all = async (sql, params) => { queries.push(['all', sql, params]); return [{ object_id: OBJECT }]; };
        db.get = async () => { throw new Error('recording lookup must not run on an alias hit'); };
        assert.equal(await resolveObjectId('42'), OBJECT);
        assert.equal(queries[0][2][0], 42);

        // Unsafe 16-digit ids must not be rounded to a neighboring stream.
        queries.length = 0;
        db.all = async () => { queries.push(['all']); return []; };
        db.get = async () => { queries.push(['get']); return null; };
        assert.equal(await resolveObjectId('9007199254740993'), '9007199254740993');
        assert.deepEqual(queries, []);

        // An alias lookup error is not a miss: propagate instead of falling back to a different recording source.
        db.all = async () => { throw new Error('alias db down'); };
        db.get = async () => { queries.push(['get']); return { object_id: OBJECT }; };
        await assert.rejects(() => resolveObjectId('42'), /alias db down/);
        assert.deepEqual(queries, []);

        // A confirmed miss reads object_id directly; it never calls byKey (which can queue CMAF jobs).
        recordings.byKey = async () => { throw new Error('byKey must never be called by the timeline resolver'); };
        db.all = async () => [];
        db.get = async (sql, params) => { queries.push([sql, params]); return { object_id: OBJECT }; };
        assert.equal(await resolveObjectId('stream:42'), OBJECT);
        assert.match(queries.at(-1)[0], /SELECT object_id FROM media_recordings WHERE app_id = \? AND group_key = \?/);
        assert.deepEqual(queries.at(-1)[1], ['live', 'stream:42']);

        db.get = async () => { throw new Error('recordings db down'); };
        await assert.rejects(() => resolveObjectId('42'), /recordings db down/);
    } finally {
        db.all = original.all;
        db.get = original.get;
        recordings.byKey = original.byKey;
    }
    console.log('timeline live-stream alias: exact ids, read-only recording lookup, error propagation pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
