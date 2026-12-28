'use strict';
// Real Media HTTP routes, temp files, and a loopback fake object store. No credentials or external reads.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { MAX_RANGE_BYTES: CAP, parseRangeHeader, matchesUpstreamRange } = require('../server/range-cap');

const MiB = 1024 * 1024;
assert.equal(CAP, 32 * MiB);
assert.equal(parseRangeHeader('bytes=0-', 0), false);
assert.equal(parseRangeHeader('bytes=-5', 0), false);
assert.equal(parseRangeHeader('bytes=50-40', 100), false);
assert.equal(parseRangeHeader('bytes=-', 100), null);
assert.equal(parseRangeHeader('bytes=0-1,5-9', 100), null);
assert.equal(parseRangeHeader('bytes=9-9', 10).end, 9);
assert.ok(matchesUpstreamRange('bytes 5-7/30', 5, 7, { minimumLength: 10 }));
assert.ok(matchesUpstreamRange('bytes 5-7/10', 5, 7, { minimumLength: 10 }));
assert.ok(!matchesUpstreamRange('bytes 5-7/9', 5, 7, { minimumLength: 10 }));
assert.ok(!matchesUpstreamRange('bytes 5-7/30', 5, 7, { exactLength: 10 }));
for (const h of ['bytes 6-8/30', 'bytes 5-8/30', 'bytes 5-7/7', 'bytes 5-7/*', 'bytes */30', null]) {
    assert.ok(!matchesUpstreamRange(h, 5, 7), String(h));
}

function listen(app) {
    const server = http.createServer(app);
    return new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', () => {
        resolve({ server, url: 'http://127.0.0.1:' + server.address().port });
    }));
}

function get(url, range, { hash = false, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, { headers: { ...headers, ...(range ? { Range: range } : {}) }, agent: false }, (res) => {
            const data = hash ? crypto.createHash('sha256') : [];
            let size = 0;
            res.on('data', bytes => { size += bytes.length; if (hash) data.update(bytes); else data.push(bytes); });
            res.once('error', reject);
            res.once('end', () => resolve({
                status: res.statusCode, headers: res.headers, size,
                body: hash ? data.digest('hex') : Buffer.concat(data).toString('ascii'),
            }));
        });
        req.setTimeout(10000, () => req.destroy(Error('Media range fixture timed out')));
        req.once('error', reject);
    });
}

const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function checkBytes(actual, start, end, bytes, label) {
    assert.equal(actual.status, 206, label);
    assert.equal(actual.headers['accept-ranges'], 'bytes', label);
    assert.equal(actual.headers['content-range'], `bytes ${start}-${end}/${bytes.length}`, label);
    assert.equal(Number(actual.headers['content-length']), end - start + 1, label);
    assert.equal(actual.size, end - start + 1, label);
    assert.equal(actual.body, digest(bytes.subarray(start, end + 1)), label);
}

async function main() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-range-wire-'));
    const servers = [];
    try {
        process.env.MEDIA_HLS_ENABLED = '1';
        const large = Buffer.alloc(35 * MiB + 73);
        for (let offset = 0; offset < large.length; offset += 4096) large[offset] = (offset / 4096) % 251;
        large.write('actual file EOF', large.length - 15);
        const file = path.join(tmp, 'download.bin');
        fs.writeFileSync(file, large);
        const chunk = Buffer.from('INIT-Asegment-Bfinal');
        const chunkFile = path.join(tmp, 'packed.m4s');
        fs.writeFileSync(chunkFile, chunk);
        const shortFile = path.join(tmp, 'short.m4s');
        fs.writeFileSync(shortFile, chunk.subarray(0, 5));
        const opening = Buffer.from('r2-opening');

        const db = require('../server/db/database');
        const files = require('../server/files/routes');
        const objects = require('../server/objects/routes');
        const timeline = require('../server/objects/timeline');
        const storage = require('../server/vod/vod-storage');
        const placement = require('../server/placement/router');
        db.getFileByKey = async key => ({ key, mime: 'application/octet-stream', app_id: 'range-test' });
        db.getAssetById = async () => ({ file_path: file, mime: 'application/octet-stream' });
        db.getVodById = async id => ({ id, app_id: 'range-test', file_path: file, visibility: 'public' });
        db.run = async () => {};
        db.isSandboxTenant = async () => false;
        files.filePathForKey = () => file;
        require('../server/objects/model').getObject = async id => ({
            id, app_id: 'range-test', visibility: 'public', lifecycle_status: 'ready', legacy_ref: id,
        });
        placement.sessionFor = () => null;
        placement.route = async ({ locations = [{ provider: 'local', key: file }] }) => ({
            candidates: locations, provider: locations[0]?.provider,
        });
        timeline.locationsOf = row => row.copies;
        require('../server/objects/timeline-cache').served = () => {};
        require('../server/jobs/startup-tier').playbackPreference = () => null;
        const rows = {
            'init.mp4': { seq: 0, byte_offset: 0, byte_length: 6 },
            '000001.m4s': { seq: 1, byte_offset: 6, byte_length: 9 },
            '000002.m4s': { seq: 2, byte_offset: 15, byte_length: chunk.length - 15 },
        };
        const local = { provider: 'local', key: chunkFile };
        const b2 = { provider: 'b2', key: 'chunk' };
        const remoteVariants = {
            local: [local], b2: [b2], r2: [{ provider: 'r2', key: 'chunk' }],
            repaired: [{ provider: 'b2', key: 'shifted' }, local],
            'local-short': [{ provider: 'local', key: shortFile }, b2],
            'local-missing': [{ provider: 'local', key: path.join(tmp, 'gone') }, b2],
            'only-local-short': [{ provider: 'local', key: shortFile }],
            'only-shifted': [{ provider: 'b2', key: 'shifted' }],
            'only-short-body': [{ provider: 'b2', key: 'short-body' }],
            'only-small-total': [{ provider: 'b2', key: 'small-total' }],
            'only-unavailable': [{ provider: 'b2', key: 'unavailable' }],
            'only-whole': [{ provider: 'b2', key: 'whole' }],
        };
        timeline.byName = async (id, _rendition, name) => {
            if (id === 'r2-init' || id === 'r2-init-wrong' || id === 'b2-init') {
                return { seq: 0, byte_length: opening.length, copies: [{
                    provider: id === 'b2-init' ? 'b2' : 'r2', key: id === 'r2-init-wrong' ? 'opening-wrong' : 'opening',
                }] };
            }
            // An unpacked B2 copy whose answer breaks off halfway, alone or before a whole one.
            if (id === 'b2-cut' || id === 'b2-cut-then-whole') {
                return { seq: 0, byte_length: opening.length, copies: [{ provider: 'b2', key: 'opening-cut' },
                    ...(id === 'b2-cut-then-whole' ? [{ provider: 'b2', key: 'opening' }] : [])] };
            }
            if (id === 'local-large') return { seq: 1, copies: [{ provider: 'local', key: file }] };
            return rows[name] && remoteVariants[id] && { ...rows[name], name, packed_object_id: 'fixture-chunk', copies: remoteVariants[id] };
        };
        const objectStore = express();
        const requested = [];
        objectStore.get('/:copy', (req, res) => {
            const copy = req.params.copy;
            const bytes = copy.startsWith('opening') ? opening : chunk;
            const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
            if (!m || copy === 'unavailable') return res.sendStatus(404);
            let [, start, end] = m.map(Number);
            requested.push([copy, start, end]);
            if (copy === 'whole') return res.send(bytes);
            if (copy === 'opening-cut') {
                res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${bytes.length}`, 'Content-Length': end - start + 1 });
                return res.write(bytes.subarray(start, start + ((end - start + 1) >> 1)), () => res.destroy());
            }
            if (copy === 'shifted') { start++; end++; }
            const total = copy === 'small-total' ? end + 1 : copy === 'opening-wrong' ? bytes.length + 1 : bytes.length;
            res.status(206).set('Content-Range', `bytes ${start}-${end}/${total}`)
                .send(bytes.subarray(start, copy === 'short-body' ? end : end + 1));
        });
        const upstream = await listen(objectStore);
        servers.push(upstream.server);
        storage.presignGet = async (_provider, key) => upstream.url + '/' + key;
        const app = express();
        app.use(require('../server/public/routes'));
        app.use('/o', objects.publicRouter);
        // A clip download's remux (public/routes.js) names its own reads; the value itself is that module's to check.
        require('../server/public/routes').isRemuxRead = req => req.headers['x-ov-remux'] === 'running-remux';
        // Every HLS read is handed to that module's watch, which stops a remux whose read here is not answered whole.
        const watched = [];
        require('../server/public/routes').watchRemuxRead = (req, res) => watched.push([req.headers['x-ov-remux'] || null, !!res]);
        const media = await listen(app);
        servers.push(media.server);

        for (const route of ['/f/large.bin', '/a/1']) {
            const url = media.url + route;
            const total = large.length;
            // Exercise both the cap and the old allowance, and a true cap+40 resume.
            for (const size of [CAP - 1, CAP, CAP + 1, CAP + 40, CAP + MiB - 1, CAP + MiB, CAP + MiB + 1]) {
                const start = total - size;
                const end = total - 1;
                checkBytes(await get(url, `bytes=${start}-`, { hash: true }), start, end, large, route + ' resume ' + size);
                checkBytes(await get(url, `bytes=${start}-${end}`, { hash: true }), start, Math.min(end, start + CAP - 1), large, route + ' closed seek ' + size);
            }
            checkBytes(await get(url, `bytes=-${CAP + MiB + 1}`, { hash: true }), total - CAP, total - 1, large, route + ' suffix');
            const full = await get(url, null, { hash: true });
            assert.equal(full.status, 200);
            assert.equal(full.headers['content-range'], undefined);
            assert.equal(Number(full.headers['content-length']), total);
            assert.equal(full.body, digest(large));
            assert.match(full.headers['content-disposition'], /^attachment/);
            for (const range of ['bytes=-0', `bytes=${total}-`]) {
                const invalid = await get(url, range);
                assert.equal(invalid.status, 416);
                assert.equal(invalid.headers['content-range'], `bytes */${total}`);
                assert.equal(invalid.size, 0);
            }
        }

        // The raw VOD URL is used by both the video element and its Download link.
        // Object playback and signed downloads likewise share the same object bytes path.
        const aboveOldAllowance = large.length - CAP - MiB - 1;
        for (const route of ['/v/1?raw=1', '/v/1?download=1', '/o/raw-file']) {
            const ranged = await get(media.url + route, `bytes=${aboveOldAllowance}-`, { hash: true });
            checkBytes(ranged, aboveOldAllowance, large.length - 1, large, route + ' resume');
            if (route.includes('?download')) assert.match(ranged.headers['content-disposition'], /^attachment/);
        }

        for (const copy of ['local', 'b2', 'r2']) for (const [name, row] of Object.entries(rows)) {
            const url = media.url + '/o/' + copy + '/source/' + name;
            const start = row.byte_offset;
            const length = row.byte_length;
            const bytes = chunk.subarray(start, start + length);
            for (const [range, first, last] of [
                [null, 0, length - 1], ['items=0-1', 0, length - 1],
                ['BYTES=1-2', 1, 2], ['bytes=2-', 2, length - 1], ['bytes=-2', length - 2, length - 1],
            ]) {
                const before = requested.length;
                const got = await get(url, range);
                const partial = range && !range.startsWith('items');
                assert.equal(got.status, partial ? 206 : 200, copy + ' ' + name + ' ' + range);
                assert.equal(got.headers['content-range'], partial ? `bytes ${first}-${last}/${length}` : undefined);
                assert.equal(got.headers['content-length'], String(last - first + 1));
                assert.equal(got.headers['content-type'], row.seq === 0 ? 'video/mp4' : 'video/iso.segment');
                assert.equal(got.headers['access-control-allow-origin'], '*');
                assert.equal(got.headers['x-ov-media-provider'], copy);
                assert.equal(got.body, bytes.subarray(first, last + 1).toString('ascii'));
                if (copy !== 'local') assert.deepEqual(requested[before], ['chunk', start + first, start + last]);
            }
            const before = requested.length;
            const unsatisfiable = await get(url, `bytes=${length}-`);
            assert.equal(unsatisfiable.status, 416);
            assert.equal(unsatisfiable.headers['content-range'], `bytes */${length}`);
            assert.equal(unsatisfiable.size, 0);
            assert.equal(requested.length, before);
        }
        for (const [id, provider] of [['repaired', 'local'], ['local-short', 'b2'], ['local-missing', 'b2']]) {
            const got = await get(media.url + '/o/' + id + '/source/000001.m4s', 'bytes=1-2');
            assert.equal(got.status, 206, id);
            assert.equal(got.headers['x-ov-media-provider'], provider);
            assert.equal(got.body, chunk.subarray(7, 9).toString('ascii'));
        }
        for (const id of ['only-local-short', 'only-shifted', 'only-small-total', 'only-short-body', 'only-unavailable', 'only-whole']) {
            const got = await get(media.url + '/o/' + id + '/source/000001.m4s', 'bytes=1-2');
            assert.equal(got.status, 404, id);
            assert.equal(got.headers['content-range'], undefined, id);
        }
        const r2init = await get(media.url + '/o/r2-init/source/init.mp4', 'bytes=-3');
        assert.equal(r2init.status, 206);
        assert.equal(r2init.body, opening.subarray(-3).toString('ascii'));
        assert.equal(r2init.headers['content-range'], `bytes ${opening.length - 3}-${opening.length - 1}/${opening.length}`);
        assert.equal((await get(media.url + '/o/r2-init-wrong/source/init.mp4', 'bytes=2-')).status, 404);
        const redirect = await get(media.url + '/o/b2-init/source/init.mp4', 'bytes=2-');
        assert.equal(redirect.status, 302);
        assert.equal(redirect.headers.location, upstream.url + '/opening');
        // A download remux reads a B2 copy through Media, whole and checked: never a redirect, and a copy that breaks off
        // mid-answer fails over to the next or is a 404, which the remux stops on (a redirect handed ffmpeg the short
        // answer, read without a word as a whole segment). Players keep the redirect.
        const remux = { headers: { 'x-ov-remux': 'running-remux' } };
        // What the remux reads from B2 counts against the daily cap as a clip download's, not as playback (#852).
        const b2Reads = require('../server/placement/b2-reads');
        const heldBy = () => Object.fromEntries(b2Reads.held().map((b) => [b.purpose, [b.reads, b.bytes]]));
        b2Reads._reset();
        const throughMedia = await get(media.url + '/o/b2-init/source/init.mp4', 'bytes=0-', remux);
        assert.equal(throughMedia.status, 206);
        assert.equal(throughMedia.headers['x-ov-media-provider'], 'b2');
        assert.equal(throughMedia.body, opening.toString('ascii'));
        assert.equal((await get(media.url + '/o/b2-init/source/init.mp4', null, remux)).body, opening.toString('ascii'), 'no Range: the whole copy');
        const cutOnly = await get(media.url + '/o/b2-cut/source/init.mp4', 'bytes=0-', remux);
        assert.equal(cutOnly.status, 404, 'a copy that broke off is no segment');
        assert.equal(cutOnly.headers.location, undefined);
        const failedOver = await get(media.url + '/o/b2-cut-then-whole/source/init.mp4', 'bytes=0-', remux);
        assert.equal(failedOver.status, 206);
        assert.equal(failedOver.body, opening.toString('ascii'), 'the next copy, whole');
        const packedRemux = await get(media.url + '/o/b2/source/000001.m4s', null, remux);
        assert.equal(packedRemux.body, chunk.subarray(6, 15).toString('ascii'), 'a packed B2 slice, read by the remux');
        assert.deepEqual(watched.filter(([value]) => value === 'running-remux'), Array(5).fill(['running-remux', true]),
            "each of the remux's five reads is watched");
        const downloads = heldBy();
        assert.deepEqual(Object.keys(downloads), ['download'], `remux reads of B2 are counted as downloads only: ${JSON.stringify(downloads)}`);
        // Six reads: b2-init twice whole, b2-cut alone, b2-cut then the whole copy, the slice. The cut ones count what
        // came of their half before they broke off.
        const [count, read] = downloads.download;
        assert.equal(count, 6);
        assert.ok(read >= 3 * opening.length + 9 && read <= 3 * opening.length + 2 * (opening.length >> 1) + 9, `bytes counted: ${read}`);
        b2Reads._reset();
        assert.equal((await get(media.url + '/o/b2/source/000001.m4s', null)).status, 200);
        assert.deepEqual(heldBy(), { playback: [1, 9] }, "a player's packed B2 slice is still playback");
        b2Reads._reset();
        for (const headers of [{}, { 'x-ov-remux': 'ended-remux' }]) {
            const player = await get(media.url + '/o/b2-cut/source/init.mp4', 'bytes=0-', { headers });
            assert.equal(player.status, 302, 'a player, or a value no running remux sent, keeps the redirect');
        }
        const localLarge = await get(media.url + '/o/local-large/source/000001.m4s', 'bytes=1-', { hash: true });
        checkBytes(localLarge, 1, CAP, large, 'unpacked HLS playback stays capped');
        console.log('range cap: file resume/seek boundary matrix, local/B2/R2 packed slices, failover and unpacked redirect passed');
    } finally {
        for (const server of servers.reverse()) {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
