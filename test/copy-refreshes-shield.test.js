'use strict';
// copyBetweenProviders over a shielded key that already exists refreshes the shield's slices, as uploadFile does
// (11-20, VOD 6554: R2's repaired recording copied over B2's fragmented original, which the edge would otherwise keep
// serving for up to a day). A copy to a new key, or to a provider the shield does not front, refreshes nothing.
//   node test/copy-refreshes-shield.test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');

process.env.MEDIA_B2_ENDPOINT = 'https://b2.test'; process.env.MEDIA_B2_BUCKET = 'ov-vods';
process.env.MEDIA_B2_KEY_ID = 'test-id'; process.env.MEDIA_B2_APP_KEY = 'test-key';
process.env.MEDIA_R2_ENDPOINT = 'https://r2.test'; process.env.MEDIA_R2_BUCKET = 'ov-r2';
process.env.MEDIA_R2_ACCESS_KEY_ID = 'test-id'; process.env.MEDIA_R2_SECRET_ACCESS_KEY = 'test-key';
process.env.VOD_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-copy-shield-'));
process.env.VOD_DISK_WARN_GB = '0.001';

// Stand-ins for the S3 SDK: objects per provider (by endpoint), a copy is a GetObject piped into an Upload.
const store = { 'https://b2.test': new Map(), 'https://r2.test': new Map() };
class Cmd { constructor(input) { this.input = input; } }
class HeadObjectCommand extends Cmd {}
class GetObjectCommand extends Cmd {}
class S3Client {
    constructor({ endpoint }) { this.objects = store[endpoint]; }
    async send(cmd) {
        const o = this.objects.get(cmd.input.Key);
        if (!o) { const e = new Error('NotFound'); e.name = 'NotFound'; throw e; }
        if (cmd instanceof HeadObjectCommand) return { ContentLength: o.body.length,
            ChecksumSHA256: o.checksum || null, Metadata: o.sha256 ? { sha256: o.sha256 } : {} };
        return { Body: Readable.from([o.body]), ContentLength: o.body.length, ContentType: 'video/mp4' };
    }
}
class Upload {
    constructor({ client, params }) { this.client = client; this.params = params; }
    async done() {
        const hash = crypto.createHash('sha256');
        let size = 0;
        for await (const chunk of this.params.Body) { hash.update(chunk); size += chunk.length; }
        this.client.objects.set(this.params.Key, { body: Buffer.alloc(size),
            checksum: this.params.ChecksumAlgorithm === 'SHA256' ? hash.digest('base64') : null });
    }
}
const fake = (name, exports) => {
    const file = require.resolve(name, { paths: [path.join(__dirname, '..')] });
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
fake('@aws-sdk/client-s3', { S3Client, HeadObjectCommand, GetObjectCommand });
fake('@aws-sdk/lib-storage', { Upload });
fake('@aws-sdk/s3-request-presigner', { getSignedUrl: async () => 'https://signed.test/x' });
fake(path.join(__dirname, '../server/vod/b2-native-upload.js'), {
    upload: async ({ key, filePath }) => {
        const body = fs.readFileSync(filePath);
        const sha256 = crypto.createHash('sha256').update(body).digest('hex');
        store['https://b2.test'].set(key, { body, sha256 });
        return { size: body.length, sha256 };
    },
});
const purges = [];
fake(path.join(__dirname, '../server/placement/shield.js'), {
    enabled: (p) => p === 'b2',
    purge: async (args) => { purges.push([args.provider, args.key, args.size, typeof args.presign]); return { slices: 1, failed: 0 }; },
});
fake(path.join(__dirname, '../server/placement/b2-reads.js'), {
    BACKGROUND: new Set(), requireRoom: async () => {}, meter: (_provider, _purpose, body) => body,
    noteRefusal: async () => false,
});

const storage = require('../server/vod/vod-storage');
(async () => {
    store['https://r2.test'].set('vods/6554.mp4', { body: Buffer.alloc(4096, 1) });
    store['https://b2.test'].set('vods/6554.mp4', { body: Buffer.alloc(2048, 2) });
    const copied = await storage.copyBetweenProviders('r2', 'b2', 'vods/6554.mp4');
    assert.strictEqual(copied.size, 4096);
    assert.strictEqual(store['https://b2.test'].get('vods/6554.mp4').body.length, 4096, 'B2 holds R2\'s copy');
    assert.deepStrictEqual(purges, [['b2', 'vods/6554.mp4', 4096, 'function']], 'the shield refreshed over the larger size');

    purges.length = 0;
    store['https://r2.test'].set('vods/7000.mp4', { body: Buffer.alloc(5000, 3) });
    await storage.copyBetweenProviders('r2', 'b2', 'vods/7000.mp4');
    assert.deepStrictEqual(purges, [], 'a new key has nothing cached to refresh');
    store['https://b2.test'].set('vods/7001.mp4', { body: Buffer.alloc(6000, 4) });
    store['https://r2.test'].set('vods/7001.mp4', { body: Buffer.alloc(10, 5) });
    await storage.copyBetweenProviders('b2', 'r2', 'vods/7001.mp4');
    assert.deepStrictEqual(purges, [], 'R2 is not behind the shield');
    fs.rmSync(process.env.VOD_PATH, { recursive: true, force: true });
    console.log('copy-refreshes-shield: a copy over a shielded key refreshes its slices');
})().catch((e) => { console.error(e); process.exit(1); });
