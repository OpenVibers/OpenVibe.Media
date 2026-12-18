'use strict';

// A small, ephemeral projection of already committed DVR witnesses. A decoded sample backs both
// its standalone image and the sprite; no browser read can enqueue extraction or transcode DVR.
const { spawn } = require('node:child_process');
const sharp = require('sharp');
const { sha256 } = require('./store');

const SAMPLE_MS = 5000;
const MAX_DISTANCE_MS = 12000;
const MAX_SHEET_MS = 42000;
const MAX_INPUT = 4 * 1024 * 1024;
const MAX_IMAGE = 512 * 1024;
const MAX_QUEUE = 8;
const MAX_RECORDINGS = 48;
const MAX_ASSETS = 8192;
const RETENTION_MS = 4 * 60 * 60 * 1000;
const MAX_BYTES = 48 * 1024 * 1024;
const COLS = 4, TILE_W = 160, TILE_H = 90;
const ASSET = /^[fs]-[a-f0-9]{40}\.webp$/;

function decode(init, fragment) {
    return new Promise((resolve) => {
        let child;
        try {
            child = spawn('ffmpeg', ['-nostdin', '-hide_banner', '-v', 'error', '-protocol_whitelist', 'pipe',
                '-threads', '1', '-f', 'mov', '-i', 'pipe:0', '-map', '0:v:0', '-frames:v', '1', '-an', '-sn', '-dn',
                '-vf', 'scale=640:640:force_original_aspect_ratio=decrease', '-threads:v', '1', '-c:v', 'png',
                '-f', 'image2pipe', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] });
        } catch { resolve(null); return; }
        let length = 0, failed = false;
        const chunks = [];
        const stop = () => { failed = true; child.kill('SIGKILL'); };
        const timer = setTimeout(stop, 4000);
        child.on('error', () => { clearTimeout(timer); resolve(null); });
        child.stdin.on('error', () => {});
        child.stdout.on('data', (chunk) => {
            length += chunk.length;
            if (length > 2 * 1024 * 1024) stop();
            else chunks.push(chunk);
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (failed || code !== 0 || !length) return resolve(null);
            sharp(Buffer.concat(chunks), { limitInputPixels: 640 * 640 }).webp({ quality: 72 })
                .toBuffer().then(resolve, () => resolve(null));
        });
        child.stdin.write(init);
        child.stdin.end(fragment);
    });
}

async function compose(images) {
    const cols = Math.min(COLS, images.length), rows = Math.ceil(images.length / cols);
    const tiles = await Promise.all(images.map((image, i) => sharp(image, { limitInputPixels: 640 * 640 })
        .resize(TILE_W, TILE_H, { fit: 'contain', background: '#000' }).toBuffer()
        .then((input) => ({ input, left: (i % cols) * TILE_W, top: Math.floor(i / cols) * TILE_H }))));
    const bytes = await sharp({ create: { width: cols * TILE_W, height: rows * TILE_H, channels: 3, background: '#000' } })
        .composite(tiles).webp({ quality: 72 }).toBuffer();
    return { bytes, cols, rows };
}

const keyOf = (p) => p.epoch + '/' + p.name;
const matches = (r, p, offset = 0) => r && r.independent && r.source_id === p.sourceId
    && r.sha256 === p.sha && Number(r.from_ms) + offset === p.at;
const leafOf = (kind, samples, bytes) => kind + '-' + sha256(JSON.stringify([samples, sha256(bytes)])).slice(0, 40) + '.webp';
const baseOf = (id) => '/v1/frames/' + id;

class FrameCache {
    constructor({ decodeFrame = decode, composeSheet = compose, now = Date.now, sheetSize = 4, cap = MAX_BYTES } = {}) {
        Object.assign(this, { decodeFrame, composeSheet, now, sheetSize: Math.max(2, Math.min(COLS, sheetSize)), cap });
        this.records = new Map();
        this.assets = new Map();
        this.queue = [];
        this.bytes = 0;
        this.pending = null;
    }

    prune() {
        const cutoff = this.now() - RETENTION_MS;
        let evicted = false;
        for (const [leaf, item] of this.assets) {
            if (item.madeAt >= cutoff && this.bytes <= this.cap && this.assets.size <= MAX_ASSETS) break;
            this.assets.delete(leaf);
            this.bytes -= item.bytes.length;
            evicted = true;
        }
        for (const [id, record] of this.records) {
            if (record.touched < cutoff || this.records.size > MAX_RECORDINGS) this.records.delete(id);
            else if (evicted) record.items = record.items.filter((leaf) => this.assets.has(leaf));
        }
    }

    offer(rootId, sourceId, init, p) {
        // The IDR must itself be the earliest presentation sample, not just the first decode-order sample.
        if (!p.info.independent || p.info.sample !== p.info.startTick || !Number.isSafeInteger(p.fromMs)
            || init.length + p.bytes.length > MAX_INPUT || this.queue.length >= MAX_QUEUE) return;
        const record = this.records.get(rootId) || { items: [], batch: [], epoch: null, touched: 0, last: -Infinity };
        if (p.epoch === record.epoch && p.fromMs - record.last < SAMPLE_MS) return;
        if (p.fromMs <= record.last) return; // build in strictly increasing committed presentation order
        this.records.delete(rootId);
        record.last = p.fromMs;
        record.epoch = p.epoch;
        record.touched = this.now();
        this.records.set(rootId, record);
        this.prune();
        const sample = { sourceId, epoch: p.epoch, name: p.name, sha: p.sha, at: p.fromMs };
        this.queue.push({ rootId, record, sample, init, buffer: p.bytes });
        if (!this.pending) this.pending = this.drain().finally(() => { this.pending = null; });
    }

    save(rootId, record, item) {
        if (!Buffer.isBuffer(item.bytes) || item.bytes.length <= 0 || item.bytes.length > MAX_IMAGE) return null;
        const leaf = leafOf(item.kind, item.samples, item.bytes);
        if (this.assets.has(leaf)) return leaf;
        this.assets.set(leaf, { ...item, rootId, madeAt: this.now() });
        this.bytes += item.bytes.length;
        record.items.push(leaf);
        this.prune();
        return this.assets.has(leaf) ? leaf : null;
    }

    async drain() {
        while (this.queue.length) {
            const { rootId, record, sample, init, buffer } = this.queue.shift();
            try {
                if (this.records.get(rootId) !== record) continue;
                const bytes = await this.decodeFrame(init, buffer);
                if (this.records.get(rootId) !== record) continue;
                const leaf = this.save(rootId, record, { kind: 'f', samples: [sample], bytes });
                if (!leaf) continue;
                const first = this.assets.get(record.batch[0])?.samples[0];
                if (!first || first.epoch !== sample.epoch || sample.at - first.at > MAX_SHEET_MS) record.batch = [];
                record.batch.push(leaf);
                if (record.batch.length < this.sheetSize) continue;
                const group = record.batch.splice(0).map((id) => this.assets.get(id));
                if (group.some((item) => !item)) continue;
                const sheet = await this.composeSheet(group.map((item) => item.bytes));
                if (this.records.get(rootId) === record) this.save(rootId, record, { kind: 's', samples: group.map((item) => item.samples[0]), ...sheet });
            } catch { /* a lost frame cannot delay or change ingest */ }
        }
    }

    descriptor(id, state, summary) {
        this.prune();
        const record = this.records.get(state.frameRoot);
        const offset = state.frameOffset || 0;
        const rows = new Map(state.rows.filter((r) => r.independent).map((r) => [r.epoch_id + '/' + r.name, r]));
        const available = (p) => { const row = rows.get(keyOf(p)); return row?.tiers.length && matches(row, p, offset); };
        const origin = baseOf(id);
        const recent = [], sheets = [];
        for (const leaf of record?.items || []) {
            const item = this.assets.get(leaf);
            if (!item || !item.samples.every(available)) continue;
            const at = item.samples[0].at - offset;
            const url = origin + '/assets/' + leaf;
            if (item.kind === 'f') recent.push({ at_ms: at, url });
            else {
                const end = item.samples.at(-1).at - offset + 1;
                if (!summary.ranges.some((r) => at >= r.from_ms && end <= r.to_ms)) continue;
                sheets.push({ url, from_ms: at, to_ms: end, cols: item.cols, rows: item.rows, tile_w: TILE_W, tile_h: TILE_H,
                    tiles: item.samples.map((p, index) => ({ index, at_ms: p.at - offset })) });
            }
        }
        if (!recent.length && !sheets.length) return { status: state.growing ? 'pending' : 'unavailable' };
        return { status: 'ready', max_distance_ms: MAX_DISTANCE_MS, sheets: sheets.slice(-64), recent: recent.slice(-24),
            frame_url_template: origin + '/image?at_ms={at_ms}' };
    }

    get(rootId, leaf) {
        this.prune();
        const item = this.assets.get(leaf);
        return item?.rootId === rootId && this.records.has(rootId) ? item : null;
    }

    at(rootId, at) {
        this.prune();
        const record = this.records.get(rootId);
        // The player's template names the exact selected sample; don't guess at an unknown, future or gap coordinate.
        for (const leaf of record?.items || []) {
            const item = this.assets.get(leaf);
            if (item?.rootId === rootId && item.kind === 'f' && item.samples[0].at === at) return item;
        }
        return null;
    }
}

module.exports = { FrameCache, ASSET, MAX_SHEET_MS, matches };
