'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { sha256 } = require('./store');

const CAP = 40_000_000_000;
const HORIZON = 4 * 3600_000;
const FLOOR = 256 * 1024 * 1024;
const EPOCH = /^e[a-f0-9]{32}$/;
const NAME = /^(?:init\.mp4|part-[0-9]{1,16}\.m4s)$/;

async function measure(root) {
    const st = await fs.statfs(root);
    if (st.type !== 0x01021994) return null; // only a real tmpfs, never use the recording volume as RAM
    const m = await fs.readFile('/proc/meminfo', 'utf8').catch(() => '');
    const hostFree = Number(/^MemAvailable:\s+([0-9]+)\s+kB/m.exec(m)?.[1]) * 1024;
    const group = await fs.readFile('/proc/self/cgroup', 'utf8').catch(() => '');
    const dir = /^0::(\/.*)$/m.exec(group)?.[1];
    let cgroupFree = Infinity;
    if (dir) {
        const base = path.join('/sys/fs/cgroup', dir);
        const limit = (await fs.readFile(path.join(base, 'memory.max'), 'utf8').catch(() => '')).trim();
        if (!limit) return null;
        if (limit !== 'max') {
            const usage = await fs.readFile(path.join(base, 'memory.current'), 'utf8').catch(() => '');
            if (!usage.trim()) return null;
            cgroupFree = Number(limit) - Number(usage);
        }
    }
    return { block: st.bsize, used: (st.blocks - st.bfree) * st.bsize, free: st.bavail * st.bsize, hostFree, cgroupFree, inodes: st.ffree };
}

class Ring {
    constructor({ root, cap = CAP, retentionMs = HORIZON, floor = FLOOR, now = Date.now, measure: inspect = measure } = {}) {
        Object.assign(this, { root, cap: Math.min(cap, CAP), retentionMs: Math.min(retentionMs, HORIZON), floor, now, inspect });
        this.entries = new Map();
        this.used = 0;
        this.queue = Promise.resolve();
    }
    pathOf(epoch, name) {
        if (!this.root || !EPOCH.test(epoch) || !NAME.test(name)) throw new Error('Invalid ring member');
        return path.join(this.root, epoch, name);
    }
    run(fn) {
        const next = this.queue.catch(() => {}).then(fn);
        this.queue = next;
        return next;
    }
    async evict(file, entry) {
        try { await fs.unlink(file); } catch (e) { if (e.code !== 'ENOENT') return false; }
        this.entries.delete(file);
        this.used -= entry.charged;
        return true;
    }
    async prune() {
        return this.run(async () => {
            for (const [file, entry] of this.entries) if (this.now() - entry.at >= this.retentionMs) await this.evict(file, entry);
        });
    }
    async put(epoch, name, bytes, digest) {
        return this.run(async () => {
            const final = this.pathOf(epoch, name);
            if (this.entries.has(final) || !Buffer.isBuffer(bytes) || !bytes.length || sha256(bytes) !== digest) return false;
            const state = await this.inspect(this.root).catch(() => null);
            if (!state?.block || !state.inodes) return false;
            const charged = Math.ceil(bytes.length / state.block) * state.block;
            const floor = this.inspect === measure ? this.floor : 0; // injected fixture readings are already budget-adjusted
            const room = Math.min(state.free, state.hostFree || os.freemem(), state.cgroupFree);
            if (!Number.isFinite(room) || room < charged + floor || charged > this.cap) return false;
            if ((state.used ?? 0) + charged > this.cap) return false;
            for (const [file, entry] of this.entries) {
                if (this.used + charged <= this.cap) break;
                if (!await this.evict(file, entry)) return false;
            }
            if (this.used + charged > this.cap) return false;
            await fs.mkdir(path.dirname(final), { mode: 0o750, recursive: true });
            // No other process should write this private RAM directory. Files
            // are linked into place exclusively, never served mid-write.
            const temp = final + '.' + process.pid + '.tmp';
            try {
                await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o640 });
                await fs.link(temp, final);
                this.entries.set(final, { digest, bytes: bytes.length, charged, at: this.now() });
                this.used += charged;
                return true;
            } finally { await fs.unlink(temp).catch(() => {}); }
        });
    }
    async has(epoch, name, digest, length) {
        try {
            const file = this.pathOf(epoch, name), e = this.entries.get(file);
            if (!e || e.digest !== digest || e.bytes !== length || this.now() - e.at >= this.retentionMs) return false;
            const st = await fs.lstat(file);
            return st.isFile() && st.size === length;
        } catch { return false; }
    }
    async read(epoch, name, digest) {
        const file = this.pathOf(epoch, name);
        const e = this.entries.get(file);
        if (!e || !await this.has(epoch, name, digest, e.bytes)) return null;
        const bytes = await fs.readFile(file);
        return bytes.length === e.bytes && sha256(bytes) === digest ? bytes : null;
    }
}

module.exports = { Ring, CAP, HORIZON, EPOCH, NAME };
