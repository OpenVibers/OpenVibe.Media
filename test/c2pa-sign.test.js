'use strict';
/**
 * C2PA credentials for stored thumbnails (server/c2pa/sign.js, plan-agent-web-1220 §Open 11).
 *
 * A fake c2patool stands in for the real binary: it records its argv and the manifest JSON it was handed, then
 * copies the input to the output with a marker appended — enough to prove the module's side of the contract
 * (manifest shape, signer-path, rename-over-original, leave-unsigned-on-failure) without a binary in CI.
 * The generateFromVideo case proves the thumbnail write hook signs at publish. An opt-in block at the end runs
 * the real tool when C2PA_TEST_TOOL/_CERT/_KEY (and optionally _SETTINGS) name a spike chain.
 *
 *   node test/c2pa-sign.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovm-c2pa-'));
const tinyJpeg = Buffer.from(
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwcJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAQABADAREAAhEBAxAB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==',
    'base64',
);

// The fake tool: records one JSON line per invocation, fails when FAKE_C2PA_FAIL=1, else copies input→output + marker.
const fakeTool = path.join(dir, 'fake-c2patool.js');
fs.writeFileSync(fakeTool, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const manifestPath = args[args.indexOf('-m') + 1];
const out = args[args.indexOf('-o') + 1];
const input = args[args.length - 1];
const record = { argv: args, manifest: JSON.parse(fs.readFileSync(manifestPath, 'utf8')) };
fs.appendFileSync(process.env.FAKE_C2PA_RECORD, JSON.stringify(record) + '\\n');
if (process.env.FAKE_C2PA_FAIL === '1') { console.error('fake failure'); process.exit(3); }
fs.writeFileSync(out, Buffer.concat([fs.readFileSync(input), Buffer.from('\\nFAKEC2PA-SIGNED\\n')]));
`);
fs.chmodSync(fakeTool, 0o755);
const dummyCert = path.join(dir, 'chain.pem');
const dummyKey = path.join(dir, 'key.pem');
fs.writeFileSync(dummyCert, 'dummy cert (existence only)\n');
fs.writeFileSync(dummyKey, 'dummy key (existence only)\n');
const recordPath = path.join(dir, 'invocations.jsonl');

// Env BEFORE any require: config reads MEDIA_C2PA_* at load, thumbnail-service resolves THUMBNAILS_PATH at load.
process.env.THUMBNAILS_PATH = path.join(dir, 'thumbs');
process.env.MEDIA_C2PA_TOOL = fakeTool;
process.env.MEDIA_C2PA_CERT = dummyCert;
process.env.MEDIA_C2PA_KEY = dummyKey;
process.env.FAKE_C2PA_RECORD = recordPath;

const readRecords = () => (fs.existsSync(recordPath) ? fs.readFileSync(recordPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const leftovers = (d) => fs.readdirSync(d).filter((f) => f.includes('.c2pa-'));

(async () => {
    const { createSigner } = require('../server/c2pa/sign');

    // Unconfigured: silent no-op, bytes untouched.
    const off = createSigner({});
    assert.strictEqual(off.configured, false);
    const plain = path.join(dir, 'plain.jpg');
    fs.writeFileSync(plain, tinyJpeg);
    assert.deepStrictEqual(await off.signJpeg(plain), { signed: false, reason: 'not configured' });
    assert.ok(fs.readFileSync(plain).equals(tinyJpeg), 'unconfigured leaves the file alone');
    assert.strictEqual(readRecords().length, 0, 'unconfigured never spawns');

    // Configured with the fake tool: manifest contract + signed bytes replace the original.
    const signer = createSigner({ tool: fakeTool, cert: dummyCert, key: dummyKey });
    assert.strictEqual(signer.configured, true);
    const target = path.join(dir, 'signed.jpg');
    fs.writeFileSync(target, tinyJpeg);
    assert.deepStrictEqual(await signer.signJpeg(target), { signed: true });
    assert.ok(fs.readFileSync(target).includes('FAKEC2PA-SIGNED'), 'the signed output replaced the original');
    assert.deepStrictEqual(leftovers(dir), [], 'no manifest/output temp files left behind');
    const [call] = readRecords();
    assert.strictEqual(call.manifest.sign_cert, dummyCert, 'sign_cert is the configured chain path');
    assert.strictEqual(call.manifest.alg, 'es256');
    assert.strictEqual(call.manifest.claim_generator, 'OpenVibe Media pipeline');
    const labels = call.manifest.assertions.map((a) => a.label);
    assert.deepStrictEqual(labels, ['stds.creator-tool', 'c2pa.actions']);
    assert.strictEqual(call.manifest.assertions[0].data, 'OpenVibe Media pipeline');
    assert.strictEqual(call.manifest.assertions[1].data.actions[0].action, 'c2pa.edited');
    assert.strictEqual(call.manifest.assertions[1].data.actions[0].softwareAgent.name, 'OpenVibe Media pipeline');
    const signerArg = call.argv[call.argv.indexOf('--signer-path') + 1];
    assert.match(signerArg, /^node .*c2pa[/\\]signer\.js$/, `bundled signer: ${signerArg}`);
    assert.strictEqual(call.argv[call.argv.indexOf('-m') + 1].endsWith('.c2pa-manifest-.json') || call.argv[call.argv.indexOf('-m') + 1].includes('.c2pa-manifest-'), true);

    // A failing tool leaves the original bytes servable and reports why.
    const fragile = path.join(dir, 'fragile.jpg');
    fs.writeFileSync(fragile, tinyJpeg);
    process.env.FAKE_C2PA_FAIL = '1';
    const failed = await signer.signJpeg(fragile);
    delete process.env.FAKE_C2PA_FAIL;
    assert.strictEqual(failed.signed, false);
    assert.match(failed.reason, /exited 3/);
    assert.ok(fs.readFileSync(fragile).equals(tinyJpeg), 'a failed sign keeps the original bytes');
    assert.deepStrictEqual(leftovers(dir), [], 'a failed sign cleans its temps');

    // Non-JPEG input never reaches the tool.
    const before = readRecords().length;
    const notJpeg = path.join(dir, 'note.txt');
    fs.writeFileSync(notJpeg, 'hello');
    assert.strictEqual((await signer.signJpeg(notJpeg)).signed, false);
    assert.strictEqual(readRecords().length, before, 'a non-JPEG is refused before spawning');

    // Concurrent signSoon calls for one path sign once.
    const burst = path.join(dir, 'burst.jpg');
    fs.writeFileSync(burst, tinyJpeg);
    const[n1, n2] = await Promise.all([signer.signSoon(burst), signer.signSoon(burst)]);
    assert.ok(n1.signed && n2.signed);
    assert.strictEqual(readRecords().length, before + 1, 'concurrent writes to one path sign once');

    // The publish hook: a generated thumbnail is signed before its URL comes back.
    let ffmpeg = true;
    try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { ffmpeg = false; }
    if (ffmpeg) {
        const thumbs = require('../server/thumbnails/thumbnail-service');
        const video = path.join(dir, 'red.mp4');
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x180:d=3', '-pix_fmt', 'yuv420p', video]);
        const url = await thumbs.generateFromVideo(video, 'vod', 515001, { seekSeconds: 1 });
        assert.match(url, /^\/t\/vod-515001-\d+-[0-9a-f]{6}\.jpg$/, url);
        const file = path.join(thumbs.THUMB_DIR, path.basename(url));
        assert.ok(fs.readFileSync(file).includes('FAKEC2PA-SIGNED'), 'the generated thumbnail was signed at publish');
        console.log('c2pa-sign: fake-tool contract, failure fallbacks, dedupe, and the generate hook all pass');
    } else {
        console.log('c2pa-sign: fake-tool contract, failure fallbacks, dedupe pass (no ffmpeg for the hook case)');
    }

    // Opt-in real-tool round-trip (a spike chain): sign, then read the manifest back with the same binary.
    if (process.env.C2PA_TEST_TOOL && process.env.C2PA_TEST_CERT && process.env.C2PA_TEST_KEY) {
        const real = createSigner({
            tool: process.env.C2PA_TEST_TOOL, cert: process.env.C2PA_TEST_CERT, key: process.env.C2PA_TEST_KEY,
            settings: process.env.C2PA_TEST_SETTINGS || '',
        });
        const img = path.join(dir, 'real.jpg');
        fs.writeFileSync(img, tinyJpeg);
        const sizeBefore = fs.statSync(img).size;
        const res = await real.signJpeg(img, { title: 'c2pa-sign test' });
        assert.strictEqual(res.signed, true, `real c2patool signed (${res.reason || 'ok'})`);
        const signed = fs.readFileSync(img);
        assert.ok(signed.length > sizeBefore && signed.includes('jumb'), 'a JUMBF manifest is embedded');
        const read = spawnSync(process.env.C2PA_TEST_TOOL, [img], { encoding: 'utf8' });
        assert.match(read.stdout, /OpenVibe Media pipeline/, 'c2patool reads the creator back');
        assert.match(read.stdout, /c2pa\.edited/, 'c2patool reads the action back');
        console.log('c2pa-sign: real c2patool round-trip passes');
    }
})().catch((err) => { console.error(err); process.exit(1); }).finally(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ } });
