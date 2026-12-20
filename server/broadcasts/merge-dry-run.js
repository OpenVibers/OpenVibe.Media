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
const captureEpochsOf = (value) => {
    if (value == null) return [];
    let list = value;
    if (typeof value === 'string') { try { list = JSON.parse(value); } catch { return []; } }
    return Array.isArray(list) ? list : [];
};
/** Origin UTC (epoch ms) of an anchored Media UTC epoch, or null when its anchor is invalid. */
function captureOriginOf(epoch) {
    if (!epoch || typeof epoch !== 'object') return null;
    const anchorUtc = Number(epoch.anchor_utc_ms);
    const anchorTick = Number(epoch.anchor_tick);
    const firstTick = Number(epoch.first_tick);
    const timescale = Number(epoch.timescale);
    const elapsed = Number(epoch.elapsed_ms);
    if (![anchorUtc, anchorTick, firstTick, timescale, elapsed].every(Number.isFinite) || timescale <= 0) return null;
    const origin = anchorUtc - Math.round(((anchorTick - firstTick) * 1000) / timescale) - elapsed;
    return Number.isSafeInteger(origin) ? origin : null;
}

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
 * Cross-broadcast gaps require a verified shared capture clock: each broadcast must have an anchored Media UTC
 * timeline epoch (calibrated capture UTC) so its sealed-part elapsed media bounds `[from_ms, to_ms]` map onto the
 * common UTC capture timeline. Per-broadcast elapsed clocks and commit/seal times never prove a gap; a broadcast
 * without a verified shared clock is reported unresolved rather than guessed. Media duration is the sum of sealed
 * part durations, separate from elapsed span and known gaps. Barriers (intentional End, unsettled/incomplete/partless,
 * filtered object rows) share one lifecycle chronology and never expose private row details. Window bounds use the
 * 30-day seal window and the as-of upper bound; overlapping stored parts are rejected; scans/results are bounded;
 * no row or file is written here.
 */
async function planMergeDryRun({ database = require('../db/database'), owner = null, now = Date.now(), days = DEFAULT_DAYS,
    gap_minutes = DEFAULT_GAP_MINUTES } = {}) {
    rejectWindow(days, gap_minutes, now);
    if (owner !== null && (typeof owner !== 'string' || !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(owner))) {
        throw fault(400, 'A verified owner subject is required');
    }
    const sinceMs = now - days * DAY_MS;
    const gapMs = gap_minutes * 60 * 1000;
    // One day of margin below the window lets a near-boundary row be counted as outside_window; rows whose sealed
    // parts are in the window are also included so the seal window (not only changed_at) governs eligibility.
    const lower = iso(sinceMs - DAY_MS);
    const params = [lower, lower, iso(now)];
    let ownerClause = '';
    if (owner) { ownerClause = 'AND b.owner_subject = ?'; params.push(owner); }
    params.push(MAX_SCAN_ROWS + 1);
    const rows = await database.all(`SELECT b.object_id, b.owner_subject, b.source_key, b.state, b.end_reason,
            b.changed_at, b.ended_at, b.dedicated_revoked_at,
            o.visibility, o.app_id AS object_app_id, o.kind AS object_kind, o.owner_subject AS object_owner_subject,
            o.lifecycle_status, o.review_status, o.review_category,
            (SELECT json_agg(json_build_object(
                'anchor_utc_ms', e.anchor_utc_ms, 'anchor_tick', e.anchor_tick, 'first_tick', e.first_tick,
                'timescale', e.timescale, 'elapsed_ms', e.elapsed_ms))
             FROM media_utc_epochs e WHERE e.object_id = b.object_id
               AND e.anchor_utc_ms IS NOT NULL AND e.anchor_tick IS NOT NULL) AS capture_epochs,
            p.part_id, p.generation, p.state AS part_state, p.from_ms, p.to_ms, p.sealed_at,
            p.dedicated_source_id, p.legacy_vod_id
        FROM media_broadcasts b LEFT JOIN media_objects o ON o.id = b.object_id
        LEFT JOIN media_broadcast_parts p ON p.object_id = b.object_id
        WHERE (b.changed_at >= ? OR EXISTS (SELECT 1 FROM media_broadcast_parts p2
                WHERE p2.object_id = b.object_id AND p2.sealed_at >= ?))
            AND b.changed_at <= ? ${ownerClause}
        ORDER BY b.owner_subject, b.object_id, p.generation
        LIMIT ?`, params);
    if (!Array.isArray(rows)) throw fault(503, 'Broadcast merge dry run is unavailable');
    if (rows.length > MAX_SCAN_ROWS) {
        throw fault(503, `Broadcast merge dry run scan exceeds ${MAX_SCAN_ROWS} rows; narrow the window or owner`);
    }

    const skipped = { not_ended: 0, no_sealed_parts: 0, unsettled_parts: 0, mixed_source_kinds: 0,
        unusable_times: 0, outside_window: 0, filtered: 0, unresolved_clock: 0 };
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
                filtered_reason: null, capture_epochs: captureEpochsOf(row.capture_epochs),
                revoked: row.dedicated_revoked_at != null,
                object_app_id: row.object_app_id, object_kind: row.object_kind,
                object_owner_subject: row.object_owner_subject, lifecycle_status: row.lifecycle_status,
                review_status: row.review_status, review_category: row.review_category,
                parts: [],
            };
            if (broadcast.object_app_id !== undefined && broadcast.object_app_id !== 'live') broadcast.filtered_reason = 'filtered';
            else if (broadcast.object_kind !== undefined && !['vod', 'asset'].includes(broadcast.object_kind)) broadcast.filtered_reason = 'filtered';
            else if (broadcast.object_owner_subject !== undefined && broadcast.object_owner_subject !== broadcast.owner_subject) broadcast.filtered_reason = 'filtered';
            else if (broadcast.lifecycle_status !== undefined && !['ready', 'uploading'].includes(broadcast.lifecycle_status)) broadcast.filtered_reason = 'filtered';
            else if (broadcast.review_status !== undefined && broadcast.review_status !== null && broadcast.review_status !== 'clear') broadcast.filtered_reason = 'filtered';
            else if (broadcast.review_category !== undefined && ['minor_sexual', 'sex_acts'].includes(broadcast.review_category)) broadcast.filtered_reason = 'filtered';
            else if (broadcast.revoked) broadcast.filtered_reason = 'filtered';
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
        const partSealTimes = broadcast.parts.map((part) => part.sealed_at_ms).filter((value) => value != null);
        const lastSeal = partSealTimes.length ? Math.max(...partSealTimes) : null;
        const chronology = broadcast.changed_at_ms ?? broadcast.ended_at_ms ?? lastSeal ?? 0;

        if (broadcast.filtered_reason) fail('filtered');
        if (!skip && ((broadcast.changed_at_ms != null && broadcast.changed_at_ms > now)
            || (broadcast.ended_at_ms != null && broadcast.ended_at_ms > now))) fail('outside_window');
        if (!skip && broadcast.changed_at_ms != null && broadcast.changed_at_ms < sinceMs && !broadcast.parts.length) fail('outside_window');
        if (!skip && broadcast.state !== 'ended') fail('not_ended');

        let sealed = [];
        let captureFromMs = null;
        let captureToMs = null;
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
                else if (!sealed.some((part) => part.sealed_at_ms >= sinceMs)) fail('outside_window');
                else {
                    sealed.sort((a, b) => a.from_ms - b.from_ms || a.to_ms - b.to_ms || a.generation - b.generation);
                    for (let i = 1; i < sealed.length; i++) {
                        if (sealed[i].from_ms < sealed[i - 1].to_ms) { fail('unusable_times'); break; }
                    }
                }
            }
        }

        let item;
        if (!skip) {
            const startMs = sealed[0].from_ms;
            const endMs = Math.max(...sealed.map((part) => part.to_ms));
            const mediaMs = sealed.reduce((total, part) => total + (part.to_ms - part.from_ms), 0);
            const elapsedMs = endMs - startMs;
            if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || endMs <= startMs) {
                fail('unusable_times');
            } else {
                const origins = [...new Set(broadcast.capture_epochs.map(captureOriginOf).filter((value) => value != null))];
                if (origins.length !== 1) fail('unresolved_clock');
                else {
                    captureFromMs = origins[0] + startMs;
                    captureToMs = origins[0] + endMs;
                    if (!Number.isSafeInteger(captureFromMs) || !Number.isSafeInteger(captureToMs) || captureToMs <= captureFromMs) {
                        fail('unresolved_clock');
                    }
                }
            }
            if (!skip) {
                item = {
                    eligible: true, object_id: broadcast.object_id, owner_subject: broadcast.owner_subject,
                    source_key: broadcast.source_key, state: broadcast.state, end_reason: broadcast.end_reason,
                    visibility: broadcast.visibility,
                    source_kind: [...new Set(sealed.map((part) => part.dedicated_source_id ? 'dedicated' : 'legacy'))][0],
                    start_ms: startMs, end_ms: endMs, media_ms: mediaMs, elapsed_ms: elapsedMs,
                    gap_ms: Math.max(0, elapsedMs - mediaMs),
                    capture_from_ms: captureFromMs, capture_to_ms: captureToMs,
                    parts: sealed, part_count: sealed.length, epoch_count: broadcast.parts.length,
                    order_ms: chronology,
                };
                eligible.push(item);
            }
        }
        if (!item) {
            // Every row — skipped, unresolved, filtered or intentionally ended — stays in the timeline as a barrier on
            // the same lifecycle chronology. Its private details are never included in the report.
            item = { eligible: false, owner_subject: broadcast.owner_subject, object_id: broadcast.object_id,
                order_ms: Number.isFinite(chronology) ? chronology : 0 };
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
        const fromMs = chain[0].capture_from_ms;
        const toMs = chain.at(-1).capture_to_ms;
        const elapsedMs = toMs - fromMs;
        return {
            owner_subject: chain[0].owner_subject,
            object_ids: chain.map((broadcast) => broadcast.object_id),
            from_ms: fromMs, to_ms: toMs,
            capture_from_ms: fromMs, capture_to_ms: toMs,
            from_at: iso(fromMs), to_at: iso(toMs),
            media_ms: mediaMs, elapsed_ms: elapsedMs, gap_ms: Math.max(0, elapsedMs - mediaMs),
            part_count: parts.length,
            epoch_count: chain.reduce((total, broadcast) => total + broadcast.epoch_count, 0),
            broadcasts: chain.map((broadcast) => ({
                object_id: broadcast.object_id, state: broadcast.state, end_reason: broadcast.end_reason,
                visibility: broadcast.visibility, source_kind: broadcast.source_kind,
                from_ms: broadcast.start_ms, to_ms: broadcast.end_ms,
                capture_from_ms: broadcast.capture_from_ms, capture_to_ms: broadcast.capture_to_ms,
                from_at: iso(broadcast.capture_from_ms), to_at: iso(broadcast.capture_to_ms),
                media_ms: broadcast.media_ms, elapsed_ms: broadcast.elapsed_ms, gap_ms: broadcast.gap_ms,
                part_count: broadcast.part_count, epoch_count: broadcast.epoch_count,
            })),
            joins: chain.slice(1).map((broadcast, index) => ({
                from_object_id: chain[index].object_id, to_object_id: broadcast.object_id,
                gap_ms: broadcast.capture_from_ms - chain[index].capture_to_ms,
            })),
            parts,
        };
    };
    const owners = [...byOwner.keys()].sort((a, b) => String(a).localeCompare(String(b)));
    for (const ownerKey of owners) {
        const list = byOwner.get(ownerKey);
        // One shared chronology for every row (candidates and all barrier kinds): lifecycle commit ordering.
        list.sort((a, b) => a.order_ms - b.order_ms || a.object_id.localeCompare(b.object_id));
        let chain = null;
        const flush = () => { if (chain && chain.length >= 2) groups.push(makeGroup(chain)); chain = null; };
        for (const item of list) {
            if (!item.eligible) { flush(); continue; }   // every skipped/unresolved/filtered/End row is a barrier
            if (!chain) { chain = [item]; continue; }
            const previous = chain.at(-1);
            const gap = item.capture_from_ms - previous.capture_to_ms;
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
            clock: 'verified_shared_capture_utc',
            note: 'Only media_broadcasts rows are in coverage; legacy VODs without an authority row are outside this dry run, and legacy source-kind rows are labeled source_kind=legacy. Cross-broadcast gaps require calibrated Media UTC anchors; broadcasts without one are unresolved.',
        },
        unresolved: { clock: skipped.unresolved_clock },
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
