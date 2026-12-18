'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const db = require('../db/database');
const recorderIndex = require('../vod/fmp4-index');
const { wantsTimeline } = require('../vod/recorder-mux');
const { sha256 } = require('./store');

const MAX_PART_BYTES = 16 * 1024 * 1024;
const MAX_TICK_BYTES = 32 * 1024 * 1024;
const MAX_PARTS = 32;

// Do not trust an arbitrary path on a VOD row, or a symlink to another tenant's bytes.
async function within(root, candidate) {
    if (!root || !candidate) return false;
    const a = await fs.realpath(root);
    const b = await fs.realpath(candidate);
    const rel = path.relative(a, b);
    return b === path.resolve(candidate) && !!rel && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel) && rel !== '..';
}

class Publisher {
    constructor({ config, store, recorder, ring = null, frames = null, log = console }) {
        Object.assign(this, { config, store, recorder, ring, frames, log });
        this.cursors = new Map();
        this.pending = null;
    }
    start() {
        if (!this.config.enabled || this.timer) return;
        this.timer = setInterval(() => this.tick().catch(() => {}), 500);
        this.timer.unref?.();
    }
    stop() { clearInterval(this.timer); this.timer = null; return this.pending?.catch(() => {}); }
    tick() {
        if (!this.config.enabled) return Promise.resolve();
        if (this.pending) return this.pending;
        this.pending = this.poll().finally(() => { this.pending = null; });
        return this.pending;
    }
    async poll() {
        await this.ring?.prune().catch(() => {});
        for (const vodId of this.cursors.keys()) if (!this.recorder.activeRecordings.has(vodId)) this.cursors.delete(vodId);
        for (const [vodId, rec] of this.recorder.activeRecordings) {
            try { await this.scan(vodId, rec); }
            catch (err) { if (!['ENOENT', 'ENOSPC', 'EACCES'].includes(err?.code)) this.log.warn?.('[Timeline] capture not yet admissible'); }
        }
    }
    async scan(id, rec) {
        if (rec.appId !== 'live' || !String(rec.filePath).endsWith('.mp4') || !await within(this.config.vodRoot, rec.filePath)) return;
        const vod = await db.getVodById(Number(id), 'live');
        if (!wantsTimeline(vod, { MEDIA_TIMELINE_ENABLED: '1' }) || vod.file_path !== rec.filePath || vod.audio_only) return;
        const index = await recorderIndex.refresh(rec.filePath);
        if (index.broken || !index.initEnd || !index.fragments.length) return;
        const generation = sha256([index.fileKey, rec.startTime, rec.filePath].join(':'));
        const existing = this.cursors.get(id);
        const isSame = existing?.generation === generation;
        if (isSame && existing.rejected) return;
        const offset = isSame ? existing.offset : -1;
        let low = 0, high = index.fragments.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (index.fragments[middle].offset <= offset) low = middle + 1;
            else high = middle;
        }
        const start = isSame ? low : index.fragments.findIndex(f => f.verified?.independent);
        if (start < 0 || start >= index.fragments.length) return;
        const refs = [];
        let available = MAX_TICK_BYTES;
        const init = await recorderIndex.readSlice(rec.filePath, index.fileKey, 0, index.initEnd);
        for (let n = start; n < index.fragments.length && refs.length < MAX_PARTS; n++) {
            const f = index.fragments[n];
            if (!f.verified || f.period !== 0 || f.length > MAX_PART_BYTES ||
                (refs.length && f.verified.startTick !== refs.at(-1).info.endTick)) break;
            if (f.length > available) break;
            const bytes = await recorderIndex.readSlice(rec.filePath, index.fileKey, f.offset, f.length);
            refs.push({ off: f.offset, length: f.length, sha: sha256(bytes), info: f.verified, bytes });
            available -= f.length;
        }
        if (!refs.length) {
            this.cursors.set(id, { generation, offset, rejected: true }); // legacy disk DVR remains available
            return;
        }
        // The original copy-muxed recording is this adapter's durable backing,
        // before DB visibility. D18 can substitute its immutable fragment journal.
        const sync = await recorderIndex.openSlice(rec.filePath, index.fileKey, refs.at(-1).off, refs.at(-1).length);
        try {
            await sync.sync();
            if (!isSame) {
                const parent = await fs.open(path.dirname(rec.filePath), 'r');
                try { await parent.sync(); } finally { await parent.close(); }
            }
        } finally { await sync.close(); }
        const committed = await this.store.append({ vod, generation, fileKey: index.fileKey,
            init: { length: init.length, sha: sha256(init) }, parts: refs });
        if (!committed) return;
        this.cursors.set(id, { generation, offset: refs.at(-1).off });
        if (this.ring && committed.committed.length) {
            await this.ring.put(committed.epoch, 'init.mp4', init, sha256(init)).catch(() => {});
            for (const p of committed.committed) await this.ring.put(p.epoch, p.name, p.bytes, p.sha).catch(() => {});
        }
        if (this.frames && vod.visibility === 'public') {
            for (const p of committed.committed) this.frames.offer(committed.id, vod.object_id, init, p);
        }
    }
    isActive(vodId, filePath) {
        const record = this.recorder.activeRecordings.get(Number(vodId));
        return !!filePath && record?.appId === 'live' && record.filePath === filePath;
    }
    async disk(row) {
        if (!await within(this.config.vodRoot, row.file_path).catch(() => false)) return false;
        try {
            const fh = await recorderIndex.openSlice(row.file_path, row.file_key, Number(row.file_offset), Number(row.file_length));
            await fh.close();
            return true;
        } catch { return false; }
    }
    async tiers(row, cache = new Map()) {
        const tiers = [];
        if (await this.ring?.has(row.epoch_id, row.name, row.sha256, Number(row.file_length))) tiers.push('ram');
        const diskKey = row.file_path + '\0' + row.file_key;
        if (!cache.has(diskKey)) {
            cache.set(diskKey, await within(this.config.vodRoot, row.file_path).catch(() => false)
                ? await fs.lstat(row.file_path, { bigint: true }).catch(() => null) : null);
        }
        const st = cache.get(diskKey);
        if (st?.isFile() && String(st.dev) + ':' + String(st.ino) === row.file_key
            && st.size >= BigInt(row.file_offset) + BigInt(row.file_length)) tiers.push('disk');
        return tiers;
    }
    async bytes(row, opts = {}) {
        const read = await this.ring?.read(row.epoch_id, row.name, row.sha256, opts).catch(() => null);
        if (read) return read;
        if (!await this.disk(row)) return null;
        try {
            const b = await recorderIndex.readSlice(row.file_path, row.file_key, Number(row.file_offset), Number(row.file_length));
            return sha256(b) === row.sha256 ? b : null;
        } catch { return null; }
    }
}

module.exports = { Publisher, within };
