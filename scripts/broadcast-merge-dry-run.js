#!/usr/bin/env node
'use strict';

// Deliberately no database, service bootstrap, credentials, or mutation mode.
const fs = require('node:fs');
const DAY_MS = 86_400_000;
const GRACE_MS = 30 * 60_000;
const MAX_BYTES = 32 * 1024 * 1024;
const token = /^[A-Za-z0-9_-]{1,100}$/;
const utc = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/;

function timestamp(value, label) {
    if (typeof value === 'string' && utc.test(value)) {
        const t = Date.parse(value);
        if (Number.isFinite(t) && new Date(t).toISOString() === value.replace(/(\d\d:\d\d:\d\d)Z$/, '$1.000Z')) return t;
    }
    throw new Error(`${label}: expected valid UTC ISO timestamp`);
}

function report(input, limit = 10) {
    if (input?.version !== 1 || !Array.isArray(input.parts)) throw new Error('expected version 1 export with a parts array');
    const asOf = timestamp(input.as_of, 'as_of');
    const since = asOf - 30 * DAY_MS;
    const groups = new Map(), seen = new Set();
    const skipped = { outside_window: 0, overlapping: 0, past_grace: 0, creator_end: 0, unknown_end: 0, existing_group: 0, visibility_changed: 0 };
    let inWindow = 0;
    for (let i = 0; i < input.parts.length; i++) {
        const p = input.parts[i], label = `row ${i + 1}`;
        if (!p || ![p.vod_id, p.owner_key, p.source_key].every(s => typeof s === 'string' && token.test(s))) {
            throw new Error(`${label}: missing or invalid identifier`);
        }
        if (seen.has(p.vod_id)) throw new Error(`${label}: duplicate VOD id`);
        seen.add(p.vod_id);
        if (!['interrupted', 'creator_end', 'unknown'].includes(p.ended_by) ||
            !['public', 'unlisted', 'private'].includes(p.visibility) || typeof p.already_grouped !== 'boolean') {
            throw new Error(`${label}: invalid end reason, visibility, or grouping status`);
        }
        const start = timestamp(p.start, `${label} start`);
        const end = timestamp(p.end, `${label} end`);
        if (start >= end || end > asOf) throw new Error(`${label}: invalid finalized capture interval`);
        if (start < since) {
            skipped.outside_window++;
            if (end <= since) continue;
        } else inWindow++;
        // Keep any overlapping pre-window part as a barrier. Never propose a partial history across it.
        const key = JSON.stringify([p.owner_key, p.source_key]);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ ...p, start, end });
    }

    let broadcasts = 0, vods = 0;
    const examples = [];
    for (const key of [...groups.keys()].sort()) {
        const parts = groups.get(key);
        parts.sort((a, b) => a.start - b.start || (a.vod_id < b.vod_id ? -1 : 1));
        let chain = [];
        const flush = () => {
            if (chain.length > 1) {
                broadcasts++;
                vods += chain.length;
                if (examples.length < limit) {
                    examples.push({
                        start: new Date(chain[0].start).toISOString(),
                        end: new Date(chain.at(-1).end).toISOString(),
                        vod_ids: chain.map(p => p.vod_id),
                        gaps_ms: chain.slice(1).map((p, i) => p.start - chain[i].end),
                    });
                }
            }
            chain = [];
        };
        // Mark every participant in an overlap before proposing any chain.
        const overlap = new Set();
        let furthest;
        for (const p of parts) {
            if (furthest && p.start < furthest.end) { overlap.add(furthest); overlap.add(p); }
            if (!furthest || p.end > furthest.end) furthest = p;
        }
        for (const p of parts) {
            const prev = chain.at(-1);
            if (p.start < since) { flush(); continue; }
            if (overlap.has(p)) { skipped.overlapping++; flush(); continue; }
            if (p.already_grouped) { skipped.existing_group++; flush(); continue; }
            if (prev) {
                const reason = prev.visibility !== p.visibility ? 'visibility_changed' :
                    prev.ended_by === 'creator_end' ? 'creator_end' :
                    prev.ended_by !== 'interrupted' ? 'unknown_end' :
                    p.start - prev.end >= GRACE_MS ? 'past_grace' : null;
                if (reason) { skipped[reason]++; flush(); }
            }
            chain.push(p);
        }
        flush();
    }
    return {
        mode: 'read-only', as_of: new Date(asOf).toISOString(), window_start: new Date(since).toISOString(),
        source_rows: input.parts.length, window_vods: inWindow, proposed_broadcasts: broadcasts,
        proposed_parts: vods, fewer_vod_cards_if_approved: vods - broadcasts, excluded_rows_or_boundaries: skipped, examples,
    };
}

function main(args) {
    if (args.length === 1 && args[0] === '--help') {
        console.log('Usage: node scripts/broadcast-merge-dry-run.js EXPORT.json [--examples N]');
        return;
    }
    if (![1, 3].includes(args.length) || !args[0] || args[0].startsWith('-') ||
        (args.length === 3 && (args[1] !== '--examples' || !/^(?:[0-9]|[1-9][0-9]|100)$/.test(args[2])))) {
        throw new Error('expected EXPORT.json [--examples 0..100]; no apply mode');
    }
    const fd = fs.openSync(args[0], fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
        const s = fs.fstatSync(fd);
        if (!s.isFile() || s.size > MAX_BYTES) throw new Error('export must be a regular file no larger than 32 MiB');
        // Read at most the size checked above, even if the file grows.
        const bytes = Buffer.alloc(s.size + 1);
        let read = 0;
        while (read < bytes.length) {
            const n = fs.readSync(fd, bytes, read, bytes.length - read, null);
            if (!n) break;
            read += n;
        }
        if (read !== s.size || fs.fstatSync(fd).mtimeMs !== s.mtimeMs) throw new Error('export changed while reading');
        let input;
        try { input = JSON.parse(bytes.toString('utf8', 0, read)); }
        catch { throw new Error('invalid JSON export'); }
        console.log(JSON.stringify(report(input, args.length === 3 ? Number(args[2]) : 10), null, 2));
    } finally {
        fs.closeSync(fd);
    }
}

if (require.main === module) {
    try { main(process.argv.slice(2)); }
    catch (err) {
        console.error(`Broadcast dry run: ${err.code ? 'could not read export (' + err.code + ')' : err.message}`);
        process.exitCode = 2;
    }
}
