'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');

const DEFAULT_DAYS = 30;
const DEFAULT_GAP_MINUTES = 30;
const MAX_DAYS = 90;
const MAX_GAP_MINUTES = 120;
const MAX_PARTS = 256;
const DAY_MS = 24 * 60 * 60 * 1000;

const fault = (status, message) => Object.assign(new Error(message), { status });
const iso = (ms) => new Date(ms).toISOString();
const msOf = (value) => {
    if (value == null) return null;
    const ms = value instanceof Date ? value.getTime() : Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
};

function rejectWindow(days, gapMinutes, now) {
    if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw fault(400, `days must be an integer 1-${MAX_DAYS}`);
    if (!Number.isInteger(gapMinutes) || gapMinutes < 1 || gapMinutes > MAX_GAP_MINUTES) {
        throw fault(400, `gap_minutes must be an integer 1-${MAX_GAP_MINUTES}`);
    }
    if (!Number.isSafeInteger(now) || now < 0) throw fault(400, 'now must be an epoch millisecond');
}

/**
 * Read-only 30-day continuity dry run (plan-continuity-1217 "Tidy up what already split").
 * A broadcast's media window is derived from its sealed parts: each part's start is its seal time minus its duration and
 * the window ends at its latest seal time. Ending a broadcast deliberately (`creator_end`, or any future deliberate
 * reason other than `grace_expired`) breaks a chain; overlapping, mixed source kinds, or a chain over the authority's
 * 256-part limit are also never merged. No row or file is written here; scripts/broadcast-merge-dry-run.js writes only
 * its own report.
 */
async function planMergeDryRun({ database = require('../db/database'), owner = null, now = Date.now(), days = DEFAULT_DAYS,
    gap_minutes = DEFAULT_GAP_MINUTES } = {}) {
    rejectWindow(days, gap_minutes, now);
    if (owner !== null && (typeof owner !== 'string' || !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(owner))) {
        throw fault(400, 'A verified owner subject is required');
    }
    const sinceMs = now - days * DAY_MS;
    const gapMs = gap_minutes * 60 * 1000;
    const params = [iso(now - days * DAY_MS - DAY_MS)];
    let ownerClause = '';
    if (owner) { ownerClause = 'AND b.owner_subject = ?'; params.push(owner); }
    const rows = await database.all(`SELECT b.object_id, b.owner_subject, b.state, b.end_reason, o.visibility,
            p.part_id, p.generation, p.state AS part_state, p.from_ms, p.to_ms, p.sealed_at, p.dedicated_source_id
        FROM media_broadcasts b JOIN media_objects o ON o.id = b.object_id
        LEFT JOIN media_broadcast_parts p ON p.object_id = b.object_id
        WHERE b.owner_subject = o.owner_subject AND o.app_id = 'live' AND o.kind IN ('vod', 'asset')
            AND o.lifecycle_status IN ('ready', 'uploading')
            AND (o.review_status IS NULL OR o.review_status = 'clear')
            AND (o.review_category IS NULL OR o.review_category NOT IN ('minor_sexual', 'sex_acts'))
            AND b.dedicated_revoked_at IS NULL
            AND b.changed_at >= ? ${ownerClause}
        ORDER BY b.owner_subject, b.object_id, p.generation`, params);

    const skipped = { not_ended: 0, no_sealed_parts: 0, unsettled_parts: 0, mixed_source_kinds: 0,
        unusable_times: 0, outside_window: 0 };
    const broadcasts = new Map();
    for (const row of rows) {
        let broadcast = broadcasts.get(row.object_id);
        if (!broadcast) {
            broadcast = { object_id: row.object_id, owner_subject: row.owner_subject, state: row.state,
                end_reason: row.end_reason || null, visibility: row.visibility, parts: [] };
            broadcasts.set(row.object_id, broadcast);
        }
        if (row.part_id != null) {
            broadcast.parts.push({
                part_id: row.part_id, generation: Number(row.generation), state: row.part_state,
                from_ms: row.from_ms == null ? null : Number(row.from_ms),
                to_ms: row.to_ms == null ? null : Number(row.to_ms),
                sealed_at_ms: msOf(row.sealed_at),
                source_kind: row.dedicated_source_id ? 'dedicated' : 'legacy',
            });
        }
    }

    let scanned = 0;
    const eligible = [];
    for (const broadcast of broadcasts.values()) {
        scanned += 1;
        if (broadcast.state !== 'ended') { skipped.not_ended += 1; continue; }
        const sealed = broadcast.parts.filter((part) => part.state === 'sealed' && part.sealed_at_ms != null
            && Number.isSafeInteger(part.from_ms) && Number.isSafeInteger(part.to_ms) && part.to_ms > part.from_ms);
        if (!sealed.length) { skipped.no_sealed_parts += 1; continue; }
        if (broadcast.parts.some((part) => part.state === 'writing' || part.state === 'fenced')) {
            skipped.unsettled_parts += 1; continue;
        }
        const kinds = new Set(broadcast.parts.map((part) => part.source_kind));
        if (kinds.size !== 1) { skipped.mixed_source_kinds += 1; continue; }
        const startAt = Math.min(...sealed.map((part) => part.sealed_at_ms - (part.to_ms - part.from_ms)));
        const endAt = Math.max(...sealed.map((part) => part.sealed_at_ms));
        if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) { skipped.unusable_times += 1; continue; }
        if (endAt < sinceMs) { skipped.outside_window += 1; continue; }
        sealed.sort((a, b) => a.generation - b.generation || a.part_id.localeCompare(b.part_id));
        eligible.push({
            object_id: broadcast.object_id, owner_subject: broadcast.owner_subject, state: broadcast.state,
            end_reason: broadcast.end_reason, visibility: broadcast.visibility,
            source_kind: [...kinds][0], start_at_ms: startAt, end_at_ms: endAt,
            media_ms: Math.max(...sealed.map((part) => part.to_ms)) - Math.min(...sealed.map((part) => part.from_ms)),
            part_count: sealed.length,
            parts: sealed.map((part) => ({ object_id: broadcast.object_id, part_id: part.part_id,
                generation: part.generation, from_ms: part.from_ms, to_ms: part.to_ms, sealed_at: iso(part.sealed_at_ms) })),
        });
    }

    const byOwner = new Map();
    for (const broadcast of eligible) {
        if (!byOwner.has(broadcast.owner_subject)) byOwner.set(broadcast.owner_subject, []);
        byOwner.get(broadcast.owner_subject).push(broadcast);
    }
    const groups = [];
    const makeGroup = (chain) => {
        const parts = chain.flatMap((broadcast) => broadcast.parts);
        return {
            owner_subject: chain[0].owner_subject,
            object_ids: chain.map((broadcast) => broadcast.object_id),
            from_at: iso(chain[0].start_at_ms), to_at: iso(chain.at(-1).end_at_ms),
            media_ms: chain.reduce((total, broadcast) => total + broadcast.media_ms, 0),
            part_count: parts.length,
            broadcasts: chain.map((broadcast) => ({
                object_id: broadcast.object_id, state: broadcast.state, end_reason: broadcast.end_reason,
                visibility: broadcast.visibility, source_kind: broadcast.source_kind,
                from_at: iso(broadcast.start_at_ms), to_at: iso(broadcast.end_at_ms),
                media_ms: broadcast.media_ms, part_count: broadcast.part_count,
            })),
            joins: chain.slice(1).map((broadcast, index) => ({
                from_object_id: chain[index].object_id, to_object_id: broadcast.object_id,
                gap_ms: broadcast.start_at_ms - chain[index].end_at_ms,
            })),
            parts,
        };
    };
    for (const list of [...byOwner.values()].sort((a, b) => a[0].owner_subject.localeCompare(b[0].owner_subject))) {
        list.sort((a, b) => a.start_at_ms - b.start_at_ms || a.object_id.localeCompare(b.object_id));
        let chain = null;
        const flush = () => { if (chain && chain.length >= 2) groups.push(makeGroup(chain)); };
        for (const broadcast of list) {
            if (!chain) { chain = [broadcast]; continue; }
            const previous = chain.at(-1);
            const gap = broadcast.start_at_ms - previous.end_at_ms;
            const parts = chain.reduce((total, item) => total + item.part_count, 0) + broadcast.part_count;
            const joinable = previous.end_reason === 'grace_expired'
                && gap >= 0 && gap < gapMs
                && broadcast.source_kind === previous.source_kind
                && parts <= MAX_PARTS;
            if (!joinable) { flush(); chain = [broadcast]; continue; }
            chain.push(broadcast);
        }
        flush();
    }
    groups.sort((a, b) => a.owner_subject.localeCompare(b.owner_subject) || a.object_ids[0].localeCompare(b.object_ids[0]));
    return {
        kind: 'media.broadcast_merge_dry_run', version: 1, mode: 'dry-run', writes: 0,
        generated_at: iso(now),
        window: { days, gap_minutes, since: iso(sinceMs), gap_ms: gapMs },
        counts: {
            scanned_broadcasts: scanned,
            eligible_broadcasts: eligible.length,
            groups: groups.length,
            broadcasts_in_groups: groups.reduce((total, group) => total + group.object_ids.length, 0),
            skipped,
        },
        groups,
    };
}

function reportsDir() {
    return path.join(config.dataDir, 'reports');
}

function writeReport(report, file = null) {
    const out = file || path.join(reportsDir(), `broadcast-merge-dry-run-${report.generated_at.replace(/[:.]/g, '-')}.json`);
    fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
    fs.writeFileSync(out, JSON.stringify(report, null, 1), { mode: 0o600 });
    return out;
}

module.exports = { planMergeDryRun, writeReport, reportsDir, DEFAULT_DAYS, DEFAULT_GAP_MINUTES, MAX_DAYS, MAX_GAP_MINUTES, MAX_PARTS };
