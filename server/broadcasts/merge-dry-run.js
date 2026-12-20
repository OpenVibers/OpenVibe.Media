'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');

const DEFAULT_DAYS = 30;
const DEFAULT_GAP_MINUTES = 30;
const MAX_DAYS = 90;
const MAX_GAP_MINUTES = 120;
const MAX_PARTS = 256;
const MAX_SCAN_ROWS = 50000;
const MAX_REPORT_GROUPS = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

const fault = (status, message) => Object.assign(new Error(message), { status });
const iso = (ms) => new Date(ms).toISOString();
const msOf = (value) => {
    if (value == null) return null;
    const ms = value instanceof Date ? value.getTime() : Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
};
const intOf = (value) => {
    if (value == null || value === '' || typeof value === 'boolean' || typeof value === 'object') return null;
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

function rejectWindow(days, gapMinutes, now) {
    if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw fault(400, `days must be an integer 1-${MAX_DAYS}`);
    if (!Number.isInteger(gapMinutes) || gapMinutes < 1 || gapMinutes > MAX_GAP_MINUTES) {
        throw fault(400, `gap_minutes must be an integer 1-${MAX_GAP_MINUTES}`);
    }
    if (!Number.isSafeInteger(now) || now < 0) throw fault(400, 'now must be an epoch millisecond');
}

/**
 * Read-only continuity dry run (plan-continuity-1217 "Tidy up what already split").
 *
 * Every timing decision uses the verified media clocks carried by sealed parts (`from_ms`/`to_ms`, the elapsed
 * object timeline verified by decoder receipts), never `sealed_at`: sealing commits an operation, not a capture time.
 * A broadcast's media duration is the sum of its sealed part durations, separate from its elapsed span and known
 * gaps. Rows join only within one owner and logical source (`source_key`), never across visibility, source-kind or
 * intentional-End/resolved-row barriers, and only up to the authority's 256-epoch limit (all epochs count, abandoned
 * included). Commit/lifecycle timestamps are used only for the as-of upper bound and the report window. No row or
 * file is written here; scripts/broadcast-merge-dry-run.js writes only its own private report.
 */
async function planMergeDryRun({ database = require('../db/database'), owner = null, now = Date.now(), days = DEFAULT_DAYS,
    gap_minutes = DEFAULT_GAP_MINUTES } = {}) {
    rejectWindow(days, gap_minutes, now);
    if (owner !== null && (typeof owner !== 'string' || !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(owner))) {
        throw fault(400, 'A verified owner subject is required');
    }
    const sinceMs = now - days * DAY_MS;
    const gapMs = gap_minutes * 60 * 1000;
    // Keep one day of margin below the window so a near-boundary row is counted as outside_window rather than
    // disappearing silently; the as-of upper bound is enforced in SQL and again below for injected fixtures.
    const params = [iso(sinceMs - DAY_MS), iso(now)];
    let ownerClause = '';
    if (owner) { ownerClause = 'AND b.owner_subject = ?'; params.push(owner); }
    params.push(MAX_SCAN_ROWS + 1);
    const rows = await database.all(`SELECT b.object_id, b.owner_subject, b.source_key, b.state, b.end_reason,
            b.changed_at, b.ended_at, o.visibility,
            p.part_id, p.generation, p.state AS part_state, p.from_ms, p.to_ms, p.sealed_at,
            p.dedicated_source_id, p.legacy_vod_id
        FROM media_broadcasts b JOIN media_objects o ON o.id = b.object_id
        LEFT JOIN media_broadcast_parts p ON p.object_id = b.object_id
        WHERE b.owner_subject = o.owner_subject AND o.app_id = 'live' AND o.kind IN ('vod', 'asset')
            AND o.lifecycle_status IN ('ready', 'uploading')
            AND (o.review_status IS NULL OR o.review_status = 'clear')
            AND (o.review_category IS NULL OR o.review_category NOT IN ('minor_sexual', 'sex_acts'))
            AND b.dedicated_revoked_at IS NULL
            AND b.changed_at >= ? AND b.changed_at <= ? ${ownerClause}
        ORDER BY b.owner_subject, b.object_id, p.generation
        LIMIT ?`, params);
    if (!Array.isArray(rows)) throw fault(503, 'Broadcast merge dry run is unavailable');
    if (rows.length > MAX_SCAN_ROWS) {
        throw fault(503, `Broadcast merge dry run scan exceeds ${MAX_SCAN_ROWS} rows; narrow the window or owner`);
    }

    const skipped = { not_ended: 0, no_sealed_parts: 0, unsettled_parts: 0, mixed_source_kinds: 0,
        unusable_times: 0, outside_window: 0 };
    const broadcasts = new Map();
    for (const row of rows) {
        if (!row || typeof row !== 'object' || typeof row.object_id !== 'string') continue;
        let broadcast = broadcasts.get(row.object_id);
        if (!broadcast) {
            broadcast = {
                object_id: row.object_id, owner_subject: row.owner_subject,
                source_key: row.source_key == null ? null : String(row.source_key),
                state: row.state, end_reason: row.end_reason || null, visibility: row.visibility,
                changed_at_ms: msOf(row.changed_at), ended_at_ms: msOf(row.ended_at),
                parts: [],
            };
            broadcasts.set(row.object_id, broadcast);
        }
        if (row.part_id != null) {
            broadcast.parts.push({
                part_id: String(row.part_id), generation: intOf(row.generation) ?? (broadcast.parts.length + 1),
                state: row.part_state == null ? null : String(row.part_state),
                from_ms: row.from_ms, to_ms: row.to_ms, sealed_at_ms: msOf(row.sealed_at),
                legacy_vod_id: row.legacy_vod_id == null ? null : Number(row.legacy_vod_id),
                dedicated_source_id: row.dedicated_source_id == null ? null : String(row.dedicated_source_id),
            });
        }
    }

    let scanned = 0;
    const eligible = [];
    const items = [];
    for (const broadcast of broadcasts.values()) {
        scanned += 1;
        let skip = null;
        const fail = (key) => { skip = key; skipped[key] += 1; return null; };

        // The as-of instant: a broadcast whose lifecycle commit happened after `now` (or before the window) was not
        // part of this snapshot. Fixtures with no commit fields keep the media-clock-only behaviour.
        if ((broadcast.changed_at_ms != null && (broadcast.changed_at_ms > now || broadcast.changed_at_ms < sinceMs))
            || (broadcast.ended_at_ms != null && broadcast.ended_at_ms > now)) {
            fail('outside_window');
        }
        if (!skip && broadcast.state !== 'ended') fail('not_ended');

        let sealed = [];
        if (!skip) {
            if (!broadcast.parts.length) fail('no_sealed_parts');
            else {
                const kinds = new Set();
                let unsettled = false;
                let unusable = false;
                let future = false;
                for (const part of broadcast.parts) {
                    if (part.dedicated_source_id) kinds.add('dedicated');
                    else kinds.add('legacy');
                    if (part.state === 'abandoned') continue;   // a verified empty epoch: counted toward 256, no media
                    if (part.state === 'sealed') {
                        const from = intOf(part.from_ms);
                        const to = intOf(part.to_ms);
                        if (from == null || to == null || to <= from || part.sealed_at_ms == null) { unusable = true; break; }
                        if (part.sealed_at_ms > now) { future = true; break; }
                        sealed.push({ ...part, from_ms: from, to_ms: to });
                        continue;
                    }
                    // writing/fenced and any unknown/incomplete state is unresolved, never silently ignored.
                    unsettled = true;
                    break;
                }
                if (future) fail('outside_window');
                else if (unusable) fail('unusable_times');
                else if (unsettled) fail('unsettled_parts');
                else if (!sealed.length) fail('no_sealed_parts');
                else if (kinds.size !== 1) fail('mixed_source_kinds');
            }
        }

        let item;
        if (!skip) {
            sealed.sort((a, b) => a.from_ms - b.from_ms || a.to_ms - b.to_ms || a.generation - b.generation);
            const startMs = sealed[0].from_ms;
            const endMs = Math.max(...sealed.map((part) => part.to_ms));
            const mediaMs = sealed.reduce((total, part) => total + (part.to_ms - part.from_ms), 0);
            const elapsedMs = endMs - startMs;
            if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || endMs <= startMs) {
                fail('unusable_times');
            } else {
                item = {
                    eligible: true, object_id: broadcast.object_id, owner_subject: broadcast.owner_subject,
                    source_key: broadcast.source_key, state: broadcast.state, end_reason: broadcast.end_reason,
                    visibility: broadcast.visibility, source_kind: [...new Set(sealed.map((part) => part.dedicated_source_id ? 'dedicated' : 'legacy'))][0],
                    start_ms: startMs, end_ms: endMs, media_ms: mediaMs, elapsed_ms: elapsedMs,
                    gap_ms: Math.max(0, elapsedMs - mediaMs),
                    parts: sealed, part_count: sealed.length, epoch_count: broadcast.parts.length,
                    order_ms: startMs,
                };
                eligible.push(item);
            }
        }
        if (!item) {
            // Every row — skipped, unresolved or intentionally ended — stays in the timeline as a barrier. Its media
            // clock start places it among the eligible broadcasts when present; otherwise the committed timeline does.
            const starts = broadcast.parts.map((part) => intOf(part.from_ms)).filter((value) => value != null);
            const order = (starts.length ? Math.min(...starts) : null)
                ?? broadcast.changed_at_ms ?? broadcast.ended_at_ms
                ?? (broadcast.parts.length ? Math.min(...broadcast.parts.map((p) => p.sealed_at_ms ?? Number.POSITIVE_INFINITY).filter(Number.isFinite)) : null)
                ?? 0;
            item = { eligible: false, owner_subject: broadcast.owner_subject, object_id: broadcast.object_id,
                order_ms: Number.isFinite(order) ? order : 0 };
        }
        items.push(item);
    }

    const byOwner = new Map();
    for (const item of items) {
        if (!byOwner.has(item.owner_subject)) byOwner.set(item.owner_subject, []);
        byOwner.get(item.owner_subject).push(item);
    }
    const groups = [];
    const makeGroup = (chain) => {
        const parts = chain.flatMap((broadcast) => broadcast.parts.map((part) => ({
            object_id: broadcast.object_id, part_id: part.part_id, generation: part.generation,
            from_ms: part.from_ms, to_ms: part.to_ms, sealed_at: iso(part.sealed_at_ms),
        })));
        const mediaMs = chain.reduce((total, broadcast) => total + broadcast.media_ms, 0);
        const elapsedMs = chain.at(-1).end_ms - chain[0].start_ms;
        return {
            owner_subject: chain[0].owner_subject,
            object_ids: chain.map((broadcast) => broadcast.object_id),
            from_ms: chain[0].start_ms, to_ms: chain.at(-1).end_ms,
            // Capture UTC is optional and not stored by the authority; never fabricate it from commit/seal time.
            from_at: null, to_at: null,
            media_ms: mediaMs, elapsed_ms: elapsedMs, gap_ms: Math.max(0, elapsedMs - mediaMs),
            part_count: parts.length,
            epoch_count: chain.reduce((total, broadcast) => total + broadcast.epoch_count, 0),
            broadcasts: chain.map((broadcast) => ({
                object_id: broadcast.object_id, state: broadcast.state, end_reason: broadcast.end_reason,
                visibility: broadcast.visibility, source_kind: broadcast.source_kind,
                from_ms: broadcast.start_ms, to_ms: broadcast.end_ms, from_at: null, to_at: null,
                media_ms: broadcast.media_ms, elapsed_ms: broadcast.elapsed_ms, gap_ms: broadcast.gap_ms,
                part_count: broadcast.part_count, epoch_count: broadcast.epoch_count,
            })),
            joins: chain.slice(1).map((broadcast, index) => ({
                from_object_id: chain[index].object_id, to_object_id: broadcast.object_id,
                gap_ms: broadcast.start_ms - chain[index].end_ms,
            })),
            parts,
        };
    };
    const owners = [...byOwner.keys()].sort((a, b) => String(a).localeCompare(String(b)));
    for (const ownerKey of owners) {
        const list = byOwner.get(ownerKey);
        list.sort((a, b) => a.order_ms - b.order_ms || a.object_id.localeCompare(b.object_id));
        let chain = null;
        const flush = () => { if (chain && chain.length >= 2) groups.push(makeGroup(chain)); chain = null; };
        for (const item of list) {
            if (!item.eligible) { flush(); continue; }   // every skipped/unresolved/intentional-End row is a barrier
            if (!chain) { chain = [item]; continue; }
            const previous = chain.at(-1);
            const gap = item.start_ms - previous.end_ms;
            const epochs = chain.reduce((total, entry) => total + entry.epoch_count, 0) + item.epoch_count;
            const joinable = previous.end_reason === 'grace_expired'
                && gap >= 0 && gap < gapMs
                && item.source_kind === previous.source_kind
                && item.source_key === previous.source_key
                && item.visibility === previous.visibility
                && epochs <= MAX_PARTS;
            if (!joinable) { flush(); chain = [item]; continue; }
            chain.push(item);
        }
        flush();
    }
    groups.sort((a, b) => a.owner_subject.localeCompare(b.owner_subject) || a.object_ids[0].localeCompare(b.object_ids[0]));
    const totalGroups = groups.length;
    const returnedGroups = groups.slice(0, MAX_REPORT_GROUPS);
    return {
        kind: 'media.broadcast_merge_dry_run', version: 1, mode: 'dry-run', writes: 0,
        generated_at: iso(now),
        window: { days, gap_minutes, since: iso(sinceMs), gap_ms: gapMs },
        counts: {
            scanned_broadcasts: scanned,
            eligible_broadcasts: eligible.length,
            groups: totalGroups,
            broadcasts_in_groups: returnedGroups.reduce((total, group) => total + group.object_ids.length, 0),
            skipped,
        },
        coverage: {
            scope: 'media_broadcast_authority',
            note: 'Only media_broadcasts rows are in coverage; legacy VODs without an authority row are outside this dry run, and legacy source-kind rows are labeled source_kind=legacy.',
        },
        truncated: totalGroups > returnedGroups.length,
        limits: { max_scan_rows: MAX_SCAN_ROWS, max_groups: MAX_REPORT_GROUPS, scan_rows: rows.length, groups_returned: returnedGroups.length },
        groups: returnedGroups,
    };
}

function reportsDir() {
    return path.join(config.dataDir, 'reports');
}

function writeReport(report, file = null) {
    const out = file || path.join(reportsDir(), `broadcast-merge-dry-run-${report.generated_at.replace(/[:.]/g, '-')}.json`);
    const dir = path.dirname(out);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!file) { try { fs.chmodSync(reportsDir(), 0o700); } catch { /* private directory best effort */ } }
    // wx refuses an existing report (never overwrite one), and fchmod pins the file private regardless of umask.
    const fd = fs.openSync(out, 'wx', 0o600);
    try {
        fs.fchmodSync(fd, 0o600);
        fs.writeFileSync(fd, JSON.stringify(report, null, 1));
        fs.fsyncSync(fd);
    } catch (err) {
        try { fs.closeSync(fd); } catch { /* already closed */ }
        try { fs.unlinkSync(out); } catch { /* partial report best effort */ }
        throw err;
    }
    fs.closeSync(fd);
    return out;
}

module.exports = { planMergeDryRun, writeReport, reportsDir, DEFAULT_DAYS, DEFAULT_GAP_MINUTES, MAX_DAYS, MAX_GAP_MINUTES,
    MAX_PARTS, MAX_SCAN_ROWS, MAX_REPORT_GROUPS };
