'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createSigner, manifestFor } = require('../server/c2pa/sign');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovm-c2pa-'));
const tinyJpeg = Buffer.from(
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwcJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAQABADAREAAhEBAxAB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==',
    'base64',
);

const fakeTool = path.join(dir, 'fake-c2patool');
const dummyCert = path.join(dir, 'chain.pem');
const dummyKey = path.join(dir, 'key.pem');
const sandbox = '/usr/bin/bwrap';
const required = process.env.C2PA_TEST_REQUIRED === '1';
fs.writeFileSync(fakeTool, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(args[args.indexOf('-m') + 1], 'utf8'));
const source = fs.readFileSync(args.at(-1));
if (manifest.title === 'fails') {
    console.error('private-tool-diagnostic');
    process.exit(3);
}
const record = {
    manifest,
    net: fs.readlinkSync('/proc/self/ns/net'),
    keyMounted: fs.existsSync(${JSON.stringify(dummyKey)}),
    envExposed: 'MEDIA_C2PA_KEY' in process.env || 'C2PA_TEST_PARENT_SECRET' in process.env,
};
const delay = source.includes('slow-request') ? 650 : 0;
setTimeout(() => {
    fs.writeFileSync(args[args.indexOf('-o') + 1], Buffer.concat([source, Buffer.from('\\n' + JSON.stringify(record))]));
}, delay);
`, { mode: 0o755 });
fs.writeFileSync(dummyCert, 'public test cert\n');
fs.writeFileSync(dummyKey, 'test placeholder key\n');
Object.assign(process.env, {
    THUMBNAILS_PATH: path.join(dir, 'thumbs'),
    MEDIA_C2PA_TOOL: fakeTool,
    MEDIA_C2PA_CERT: dummyCert,
    MEDIA_C2PA_KEY: dummyKey,
    C2PA_TEST_PARENT_SECRET: 'test sentinel',
});

const signedRecord = (file) => JSON.parse(fs.readFileSync(file).toString().split('\n').at(-1));
const image = (marker) => Buffer.concat([tinyJpeg, Buffer.from(marker)]);
const hasMarker = (file, marker) => fs.readFileSync(file).includes(marker);

async function main() {
    const file = path.join(dir, 'thumbnail.jpg');
    fs.writeFileSync(file, tinyJpeg);
    assert.deepEqual(await createSigner({}).signJpeg(file), { signed: false, reason: 'not configured' });
    assert.deepEqual(fs.readFileSync(file), tinyJpeg);
    const opts = { title: 'Upload', generator: 'OpenVibe Media pipeline', certPath: '/chain.pem' };
    assert.deepEqual(manifestFor(opts).assertions.map(({ label }) => label), ['stds.creator-tool']);
    assert.equal(manifestFor({ ...opts, action: 'c2pa.created' }).assertions[1].data.actions[0].action, 'c2pa.created');

    const probe = spawnSync(sandbox, ['--unshare-all', '--ro-bind', '/', '/', '/usr/bin/true']);
    if (!required && probe.status !== 0) {
        console.log('C2PA sandbox unavailable, skipping sandbox-dependent checks');
        return;
    }
    assert.equal(probe.status, 0, probe.stderr?.toString());
    const warnings = [];
    const signer = createSigner({ tool: fakeTool, cert: dummyCert, key: dummyKey, log: { warn: (line) => warnings.push(line) } });
    assert.equal(signer.configured, true);
    assert.equal(createSigner({ tool: fakeTool, cert: dummyCert, key: dummyCert }).configured, false);
    const pending = signer.signSoon(file, { title: 'Upload' });
    assert.equal(signer.signSoon(file), pending, 'deduplicate signing within one revision');
    assert.deepEqual(await pending, { signed: true });
    const record = signedRecord(file);
    assert.equal(record.manifest.title, 'Upload');
    assert.equal(record.manifest.sign_cert, '/chain.pem');
    assert.equal(record.manifest.alg, 'es256');
    assert.equal(record.envExposed, false);
    assert.equal(record.keyMounted, false);
    assert.notEqual(record.net, fs.readlinkSync('/proc/self/ns/net'), 'parser has a private network namespace');

    fs.writeFileSync(file, tinyJpeg);
    assert.equal((await signer.signJpeg(file, { title: 'fails' })).signed, false);
    assert.deepEqual(fs.readFileSync(file), tinyJpeg);
    assert.deepEqual(warnings, ['[C2PA] signing sandbox or tool failed; serving unsigned']);
    assert.ok(!fs.readdirSync(dir).some((name) => name.startsWith('.c2pa-')));

    for (const [old, current] of [['slow-request old', 'current'], ['old', 'slow-request current']]) {
        fs.writeFileSync(file, image(old));
        const previous = signer.signSoon(file);
        const replace = path.join(dir, 'replacement.jpg');
        fs.writeFileSync(replace, image(current));
        fs.renameSync(replace, file);
        const latest = signer.signSoon(file);
        assert.deepEqual(await Promise.all([previous, latest]), [
            { signed: false, reason: 'thumbnail replaced' }, { signed: true },
        ]);
        assert.ok(hasMarker(file, current));
        assert.ok(!hasMarker(file, old));
    }

    const thumbs = require('../server/thumbnails/thumbnail-service');
    assert.equal(thumbs.isPublishedThumbnailName('.c2pa-output-vod-515001.tmp.jpg'), false);
    assert.equal(thumbs.isPublishedThumbnailName('vod-515001-123-try0.jpg'), false);
    const db = require('../server/db/database');
    for (const [id, old, current] of [[515001, 'slow-request old', 'current'], [515002, 'old', 'slow-request current']]) {
        await db.run(`INSERT INTO vods (id, app_id, file_path, file_size, duration_seconds, visibility, is_public, storage_provider)
            OVERRIDING SYSTEM VALUE VALUES (?, 'live', ?, 100, 60, 'public', 1, 'local')`, [id, path.join(dir, `${id}.mp4`)]);
        const previous = thumbs.saveItemThumbnail('vod', id, image(old));
        const latest = thumbs.saveItemThumbnail('vod', id, image(current));
        const [, published] = await Promise.all([previous, latest]);
        const row = await db.get('SELECT thumbnail_url FROM vods WHERE id = ?', [id]);
        assert.equal(row.thumbnail_url, published);
        assert.ok(hasMarker(path.join(thumbs.THUMB_DIR, path.basename(published)), current));
        await db.run('DELETE FROM vods WHERE id = ?', [id]);
    }

    const ffmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
    assert.ok(ffmpeg || !required, 'FFmpeg required for C2PA integration');
    let generated;
    if (ffmpeg) {
        const video = path.join(dir, 'red.mp4');
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x180:d=3', '-threads', '1', '-pix_fmt', 'yuv420p', video]);
        const url = await thumbs.generateFromVideo(video, 'vod', 515003, { seekSeconds: 1 });
        assert.match(url, /^\/t\/vod-515003-\d+-[0-9a-f]{6}\.jpg$/);
        generated = path.join(thumbs.THUMB_DIR, path.basename(url));
        assert.equal(signedRecord(generated).manifest.assertions[1].data.actions[0].action, 'c2pa.created');
    }

    const { C2PA_TEST_TOOL: tool, C2PA_TEST_CERT: cert, C2PA_TEST_KEY: key } = process.env;
    assert.ok(!required || (tool && cert && key), 'real tool and public test credentials required');
    if (tool && cert && key) {
        const real = createSigner({ tool, cert, key });
        const jpeg = path.join(dir, 'real.jpg');
        // The fake signer appends test metadata after the JPEG's end marker.
        const marked = fs.readFileSync(generated);
        const end = marked.lastIndexOf(Buffer.from([0xff, 0xd9]));
        assert.ok(end > 0);
        fs.writeFileSync(jpeg, marked.subarray(0, end + 2));
        assert.deepEqual(await real.signJpeg(jpeg, { action: 'c2pa.created' }), { signed: true });
        const read = spawnSync(sandbox, ['--unshare-net', '--ro-bind', '/', '/', tool, '--detailed', jpeg], { encoding: 'utf8' });
        assert.equal(read.status, 0, read.stderr);
        const results = JSON.parse(read.stdout).validation_results.activeManifest;
        assert.ok(results.success.some(({ code }) => code === 'claimSignature.validated'));
        assert.deepEqual(results.failure.map(({ code }) => code), ['signingCredential.untrusted']);
    }
    console.log('C2PA signing, publication races and isolation checks passed');
}

main().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});
