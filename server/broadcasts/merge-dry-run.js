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
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}(?::?\d{2})?)?$/;
/**
 * Strict RFC 3339 / database timestamp parser (UTC epoch ms), or null for a malformed or impossible date
 * (2026-02-30, 25:00, bad offset); Date.parse alone normalises some of those instead of rejecting them.
 */
function parseTimestamp(value) {
    if (value == null) return null;
    if (value instanceof Date) {
        const ms = value.getTime();
        return Number.isFinite(ms) ? ms : null;
    }
    if (typeof value !== 'string') return null;
    const m = RFC3339.exec(value.trim());
    if (!m) return null;
    const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
    const hour = Number(m[4]), minute = Number(m[5]), second = Number(m[6]);
    if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
    const fraction = m[7] ? Number(`0.${m[7]}`) : 0;
    const ms = Math.floor(fraction * 1000);
    let epoch = Date.UTC(year, month - 1, day, hour, minute, second, ms);
    const zone = m[8];
    if (zone && zone !== 'Z') {
        const sign = zone[0] === '-' ? -1 : 1;
        const hh = Number(zone.slice(1, 3));
        const mm = Number(zone.slice(4).replace(':', '') || 0);
        if (hh > 23 || mm > 59) return null;
        epoch -= sign * ((hh * 60) + mm) * 60000;
    }
    return Number.isFinite(epoch) ? epoch : null;
}
const msOf = parseTimestamp;
/** Strict --now parser for scripts: null unless the exact calendar date/time and timezone are valid. */
function parseNowArg(value) {
    if (typeof value !== 'string' || !RFC3339.test(value)) return null;
    if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
    const ms = parseTimestamp(value);
    return ms == null ? null : ms;
}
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
/** UTC for this part's first tick, not the broadcast-wide or recording-index elapsed clock. */
function captureStartOf(epoch, part) {
    if (!epoch || typeof epoch !== 'object' || part.legacy_source_id == null
        || intOf(epoch.vod_id) !== part.legacy_vod_id || epoch.source_id !== part.legacy_source_id
        || part.dedicated_source_id != null) return null;
    const utc = intOf(epoch.anchor_utc_ms);
    const tick = intOf(epoch.anchor_tick);
    const first = intOf(part.first_tick);
    const next = intOf(part.next_tick);
    const scale = intOf(part.timescale);
    if (utc == null || utc <= 0 || utc > 8.64e15 || tick == null || first == null || next == null || !scale
        || first !== intOf(epoch.first_tick) || scale !== intOf(epoch.timescale) || tick < first || tick >= next) return null;
    const elapsed = (BigInt(next - first) * 1000n) / BigInt(scale);
    if (elapsed !== BigInt(part.to_ms - part.from_ms)) return null;
    const offset = ((BigInt(tick - first) * 2000n) + BigInt(scale)) / (2n * BigInt(scale));
    const start = utc - Number(offset);
    return Number.isSafeInteger(start) ? start : null;
}

function rejectWindow(days, gapMinutes, now) {
    if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw fault(400, `days must be an integer 1-${MAX_DAYS}`);
    if (!Number.isInteger(gapMinutes) || gapMinutes < 1 || gapMinutes > MAX_GAP_MINUTES) {
        throw fault(400, `gap_minutes must be an integer 1-${MAX_GAP_MINUTES}`);
    }
    if (!Number.isSafeInteger(now) || now < 0 || now > 8.64e15 || !Number.isFinite(new Date(now).getTime())) {
        throw fault(400, 'now must be a valid epoch millisecond');
    }
}

/**
 * Read-only continuity dry run (plan-continuity-1217 "Tidy up what already split").
 *
 * Cross-broadcast gaps require a verified shared capture clock: each sealed part must have its own anchored Media UTC
 * timeline epoch (calibrated capture UTC) and a matching source/tick interval. Its duration is projected from
 * its own first captured tick, never from a cumulative broadcast or VOD offset. Per-broadcast elapsed clocks and commit/seal times never prove a gap; a broadcast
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
    // One day of margin below the window lets a near-boundary row be counted as outside_window. Ended rows are
    // selected by their immutable ended_at (mutable changed_at can move after a later reconciliation seal); only
    // matching source VOD, stream and witnessed fragment bytes can supply a part's capture epoch.
    const lower = iso(sinceMs - DAY_MS);
    const upper = iso(now);
    const utcText = (value) => value.slice(0, 19).replace('T', ' ');
    const params = [lower, upper, utcText(lower), utcText(upper), lower, upper];
    let ownerClause = '';
    if (owner) { ownerClause = 'AND b.owner_subject = ?'; params.push(owner); }
    params.push(MAX_SCAN_ROWS + 1);
    const rows = await database.all(`SELECT b.object_id, b.owner_subject, b.source_key, b.state, b.end_reason,
            b.ended_at, b.dedicated_revoked_at, o.created_at AS object_created_at,
            o.visibility, o.app_id AS object_app_id, o.kind AS object_kind, o.owner_subject AS object_owner_subject,
            o.lifecycle_status, o.review_status, o.review_category,
            EXISTS (SELECT 1 FROM media_broadcast_operations op
                WHERE op.object_id = b.object_id AND op.action = 'end') AS creator_end_receipt,
            (SELECT json_agg(json_build_object(
                'vod_id', e.vod_id, 'source_id', e.source_id, 'anchor_utc_ms', e.anchor_utc_ms,
                'anchor_tick', e.anchor_tick, 'first_tick', e.first_tick, 'timescale', e.timescale))
             FROM media_utc_epochs e
             WHERE e.object_id = r.object_id AND e.vod_id = v.id AND e.source_id = v.object_id
                AND e.first_tick = p.first_tick AND e.timescale = p.timescale
                AND e.anchor_tick IS NOT NULL AND e.anchor_utc_ms IS NOT NULL
                AND EXISTS (
                    SELECT 1 FROM media_utc_assets a JOIN media_broadcast_fragments f
                      ON f.object_id = p.object_id AND f.part_id = p.part_id
                      AND f.from_tick = a.start_tick AND f.to_tick = a.end_tick
                      AND f.timescale = e.timescale AND f.digest = a.sha256 AND f.length = a.file_length
                    WHERE a.epoch_id = e.id AND a.start_tick = e.anchor_tick AND a.independent = true
                )) AS capture_epochs,
            p.part_id, p.generation, p.state AS part_state, p.from_ms, p.to_ms, p.sealed_at,
            p.dedicated_source_id, p.legacy_vod_id, p.first_tick, p.next_tick, p.timescale,
            v.object_id AS legacy_source_id
        FROM media_broadcasts b LEFT JOIN media_objects o ON o.id = b.object_id
        LEFT JOIN media_broadcast_parts p ON p.object_id = b.object_id
        LEFT JOIN vods v ON v.id = p.legacy_vod_id AND v.app_id = 'live' AND v.stream_id = p.live_stream_id
        LEFT JOIN media_recording_parts rp ON rp.vod_id = v.id
        LEFT JOIN media_recordings r ON r.object_id = rp.recording_object_id AND r.app_id = 'live'
            AND r.group_key = ('stream:' || p.live_stream_id::text)
        WHERE (
                (b.state = 'ended' AND b.ended_at >= ? AND b.ended_at <= ?)
                OR (b.state <> 'ended' AND left(replace(o.created_at, 'T', ' '), 19) BETWEEN ? AND ?)
                OR EXISTS (SELECT 1 FROM media_broadcast_parts p2
                    WHERE p2.object_id = b.object_id AND p2.state = 'sealed'
                      AND p2.sealed_at >= ? AND p2.sealed_at <= ?)
            ) ${ownerClause}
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
                state: row.state, end_reason: row.creator_end_receipt === true ? 'creator_end' : (row.end_reason || null),
                visibility: row.visibility, object_created_at_ms: msOf(row.object_created_at),
                ended_at_ms: msOf(row.ended_at),
                ended_at_invalid: row.ended_at != null && msOf(row.ended_at) == null,
                filtered_reason: null,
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
                sealed_at_invalid: row.sealed_at != null && msOf(row.sealed_at) == null,
                legacy_vod_id: intOf(row.legacy_vod_id),
                legacy_source_id: row.legacy_source_id == null ? null : String(row.legacy_source_id),
                first_tick: row.first_tick, next_tick: row.next_tick, timescale: row.timescale,
                capture_epochs: captureEpochsOf(row.capture_epochs),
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
        const firstSeal = partSealTimes.length ? Math.min(...partSealTimes) : null;
        // Reconciliation and renewal can move changed_at. They must not move an intervening barrier.
        const chronology = broadcast.state === 'ended'
            ? (broadcast.ended_at_ms ?? firstSeal ?? broadcast.object_created_at_ms)
            : (firstSeal ?? broadcast.object_created_at_ms);

        if (broadcast.filtered_reason) fail('filtered');
        if (!skip && broadcast.ended_at_invalid) fail('unusable_times');
        if (!skip && broadcast.state === 'ended') {
            if (broadcast.ended_at_ms == null) fail('unusable_times');
            else if (broadcast.ended_at_ms > now || broadcast.ended_at_ms < sinceMs) fail('outside_window');
        } else if (!skip) {
            if (chronology == null) fail('unusable_times');
            else if (chronology > now || chronology < sinceMs) fail('outside_window');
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
                let old = false;
                for (const part of broadcast.parts) {
                    if (part.dedicated_source_id) kinds.add('dedicated');
                    else kinds.add('legacy');
                    if (part.state === 'abandoned') continue;   // a verified empty epoch: counted toward 256, no media
                    if (part.state === 'sealed') {
                        const from = intOf(part.from_ms);
                        const to = intOf(part.to_ms);
                        if (from == null || to == null || to <= from || part.sealed_at_ms == null || part.sealed_at_invalid) { unusable = true; break; }
                        if (part.sealed_at_ms > now) { future = true; break; }
                        if (part.sealed_at_ms < sinceMs) { old = true; break; }
                        sealed.push({ ...part, from_ms: from, to_ms: to });
                        continue;
                    }
                    // writing/fenced and any unknown/incomplete state is unresolved, never silently ignored.
                    unsettled = true;
                    break;
                }
                if (future || old) fail('outside_window');
                else if (unusable) fail('unusable_times');
                else if (unsettled) fail('unsettled_parts');
                else if (!sealed.length) fail('no_sealed_parts');
                else if (kinds.size !== 1) fail('mixed_source_kinds');
                else {
                    sealed.sort((a, b) => a.generation - b.generation);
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
            if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || endMs <= startMs) {
                fail('unusable_times');
            } else {
                // A dedicated source ID is not a legacy Media object, and this recorder does not publish a
                // verified UTC sample for it. No relevant anchor (or two contradictory anchors) is unresolved.
                const partAnchors = [];
                let clockFail = null;
                for (const part of sealed) {
                    const starts = [...new Set(part.capture_epochs.map((epoch) => captureStartOf(epoch, part))
                        .filter((value) => value != null))];
                    if (starts.length !== 1) { clockFail = 'unresolved_clock'; break; }
                    const partFromMs = starts[0];
                    const partToMs = partFromMs + (part.to_ms - part.from_ms);
                    if (!Number.isSafeInteger(partFromMs) || !Number.isSafeInteger(partToMs) || partFromMs < 0 || partToMs <= partFromMs) {
                        clockFail = 'unusable_times'; break;
                    }
                    if (partFromMs > now || partToMs > now) { clockFail = 'outside_window'; break; }
                    if (partFromMs > part.sealed_at_ms || partToMs > part.sealed_at_ms) { clockFail = 'unusable_times'; break; }
                    if (partAnchors.length && partFromMs < partAnchors.at(-1).to_ms) { clockFail = 'unusable_times'; break; }
                    partAnchors.push({ part, from_ms: partFromMs, to_ms: partToMs });
                }
                if (clockFail) fail(clockFail);
                else {
                    const captureFromMs = partAnchors[0].from_ms;
                    const captureToMs = partAnchors.at(-1).to_ms;
                    const parts = partAnchors.map(({ part, from_ms, to_ms }) => ({ ...part, capture_from_ms: from_ms, capture_to_ms: to_ms }));
                    const elapsedMs = captureToMs - captureFromMs;
                    item = {
                        eligible: true, object_id: broadcast.object_id, owner_subject: broadcast.owner_subject,
                        source_key: broadcast.source_key, state: broadcast.state, end_reason: broadcast.end_reason,
                        visibility: broadcast.visibility,
                        source_kind: [...new Set(parts.map((part) => part.dedicated_source_id ? 'dedicated' : 'legacy'))][0],
                        start_ms: startMs, end_ms: endMs, media_ms: mediaMs, elapsed_ms: elapsedMs,
                        gap_ms: Math.max(0, elapsedMs - mediaMs),
                        capture_from_ms: captureFromMs, capture_to_ms: captureToMs,
                        parts, part_count: parts.length, epoch_count: broadcast.parts.length,
                        order_ms: chronology,
                    };
                    eligible.push(item);
                }
            }
        }
        if (!item) {
            // Every row — skipped, unresolved, filtered or intentionally ended — stays in the timeline as a barrier on
            // the same lifecycle chronology. Its private details are never included in the report.
            const times = [broadcast.object_created_at_ms, firstSeal, broadcast.ended_at_ms]
                .filter((value) => value != null);
            item = { eligible: false, owner_subject: broadcast.owner_subject, object_id: broadcast.object_id,
                order_ms: chronology, barrier_start_ms: times.length ? Math.min(...times) : null,
                barrier_end_ms: times.length ? Math.max(...times) : null };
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
            capture_from_ms: part.capture_from_ms, capture_to_ms: part.capture_to_ms,
            capture_from_at: iso(part.capture_from_ms), capture_to_at: iso(part.capture_to_ms),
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
        if (list.some((item) => item.order_ms == null)) continue; // unknown barrier position; do not guess
        list.sort((a, b) => a.order_ms - b.order_ms || Number(a.eligible) - Number(b.eligible) || a.object_id.localeCompare(b.object_id));
        // A separate capture order is a fence, not the traversal order: delayed completion can otherwise make
        // two lifecycle neighbours skip a verified capture. Do not re-order lifecycle barriers to fix that.
        const captures = list.filter((item) => item.eligible)
            .sort((a, b) => a.capture_from_ms - b.capture_from_ms || a.capture_to_ms - b.capture_to_ms
                || a.object_id.localeCompare(b.object_id));
        const captureNext = new Map();
        let earlierCaptureEnd = -Infinity;
        for (let i = 0; i + 1 < captures.length; i++) {
            const previous = captures[i], next = captures[i + 1], following = captures[i + 2];
            if (earlierCaptureEnd <= previous.capture_from_ms && (!following || next.capture_to_ms <= following.capture_from_ms)) {
                captureNext.set(previous, next);
            }
            earlierCaptureEnd = Math.max(earlierCaptureEnd, previous.capture_to_ms);
        }
        // A barrier's stable evidence can straddle a candidate's order. Do not pick one of those times to
        // justify a join across the others; move monotonically through the ranges with the sorted candidates.
        const barriers = list.filter((item) => !item.eligible)
            .sort((a, b) => a.barrier_start_ms - b.barrier_start_ms);
        let scannedBarriers = 0;
        let latestBarrierEnd = -Infinity;
        const crossesBarrier = (from, to) => {
            while (scannedBarriers < barriers.length && barriers[scannedBarriers].barrier_start_ms <= to) {
                latestBarrierEnd = Math.max(latestBarrierEnd, barriers[scannedBarriers++].barrier_end_ms);
            }
            return latestBarrierEnd >= from;
        };
        let chain = null;
        const flush = () => { if (chain && chain.length >= 2) groups.push(makeGroup(chain)); chain = null; };
        for (const item of list) {
            if (!item.eligible) { flush(); continue; }   // every skipped/unresolved/filtered/End row is a barrier
            if (!chain) { chain = [item]; continue; }
            const previous = chain.at(-1);
            const gap = item.capture_from_ms - previous.capture_to_ms;
            const epochs = chain.reduce((total, entry) => total + entry.epoch_count, 0) + item.epoch_count;
            const joinable = previous.end_reason === 'grace_expired'
                && captureNext.get(previous) === item
                && !crossesBarrier(previous.order_ms, item.order_ms)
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
            broadcasts_in_groups: groups.reduce((total, group) => total + group.object_ids.length, 0),
            skipped,
        },
        coverage: {
            scope: 'media_broadcast_authority',
            clock: 'verified_shared_capture_utc',
            note: 'Only media_broadcasts rows are in coverage; legacy VODs without an authority row are outside this dry run, and legacy source-kind rows are labeled source_kind=legacy. Each sealed part needs a matching calibrated Media UTC anchor. Dedicated recorder parts and any legacy parts without that proof are unresolved.',
        },
        unresolved: { clock: skipped.unresolved_clock },
        truncated: totalGroups > returnedGroups.length,
        limits: { max_scan_rows: MAX_SCAN_ROWS, max_groups: MAX_REPORT_GROUPS, scan_rows: rows.length,
            groups_returned: returnedGroups.length,
            broadcasts_returned: returnedGroups.reduce((total, group) => total + group.object_ids.length, 0) },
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
    MAX_PARTS, MAX_SCAN_ROWS, MAX_REPORT_GROUPS, parseTimestamp, parseNowArg };
