'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { constants } = require('node:fs');
const db = require('../db/database');
const model = require('../objects/model');
const packaged = require('../objects/timeline');
const hls = require('../objects/hls');
const access = require('./access');
const { sha256, ms } = require('./store');
const { within } = require('./publisher');
const { missing, uncovered, unavailable, isObjectId, parseId } = require('../clip/utc-service');
const { exactRows } = require('../clip/utc-window');
const { MAX_SHEET_MS, matches: matchesFrame } = require('./frames');
const { isRecording } = require('../vod/recordings');
const storyboardSource = require('./storyboard');

const UTC = (n) => new Date(n).toISOString();
const HASH = /^[a-f0-9]{64}$/;
const MAX_BYTES = 64 * 1024 * 1024;
const clockFor = (row, tick) => row.anchor_tick == null ? null : Number(row.anchor_utc_ms) + ms(tick - Number(row.anchor_tick), Number(row.timescale));
const canonicalEpoch = (id) => 'e' + sha256(id).slice(0, 32);
const same = (a, b) => a.length === b.length && a.every((m, i) => m === b[i]);

// Join only intervals with identical verified tiers and one calibration epoch.
function describe(rows, base = []) {
    let last = null;
    const spans = [];
    const gaps = [];
    const markers = [];
    for (const r of rows) {
        const from = Number(r.from_ms), to = Number(r.to_ms);
        if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from || from < (last?.to ?? 0)) continue;
        const changed = !!last && last.epoch !== r.epoch_id;
        if (changed) markers.push({ id: 'restart_' + r.epoch_id, at_ms: from, kind: 'restart' });
        const edge = last?.to ?? 0;
        if (from > edge) gaps.push({ from_ms: edge, to_ms: from, reason: changed ? 'restart' : 'unavailable' });
        const a = clockFor(r, Number(r.start_tick)), b = clockFor(r, Number(r.end_tick));
        if (!r.tiers.length) {
            const g = gaps.at(-1);
            if (g?.to_ms === from && g.reason === 'unavailable') g.to_ms = to;
            else gaps.push({ from_ms: from, to_ms: to, reason: 'unavailable' });
        } else {
            const span = spans.at(-1);
            if (span && last?.epoch === r.epoch_id && span.to_ms === from && same(span.sources, r.tiers)) {
                span.to_ms = to;
                if (b != null) span.to = UTC(b);
            } else spans.push({ from_ms: from, to_ms: to, sources: r.tiers, ...(a != null && b != null ? { from: UTC(a), to: UTC(b) } : {}) });
        }
        last = { to, epoch: r.epoch_id };
    }
    const first = spans[0], edge = spans.at(-1);
    return { ranges: spans.length ? spans : base, gaps, markers, started_at: first?.from_ms === 0 ? first.from || null : null,
        live_edge_at: edge?.to || null, live_edge_ms: edge?.to_ms ?? null };
}

// A media segment begins at a verified IDR. No segment spans epochs or a missing
// dependent fragment. Open segments contribute PARTs only, never a preload hint.
function group(rows, inits, growing) {
    const groups = [];
    let g = null;
    for (const p of rows) {
        const init = inits.get(p.epoch_id);
        const contiguous = g?.epoch === p.epoch_id && g.parts.at(-1).to_ms === p.from_ms;
        if (!p.tiers.length || !init?.tiers.length || !contiguous || p.independent) {
            if (g && g.parts.length && p.independent && contiguous) g.closed = true;
            if (g && !contiguous && p.epoch_id !== g.epoch) g.closed = true;
            g = null;
            if (!p.independent || !p.tiers.length || !init?.tiers.length) continue;
            g = { epoch: p.epoch_id, part: p, name: p.name.replace(/^part-/, 'seg-'), init, parts: [], closed: false };
            groups.push(g);
        }
        g.parts.push(p);
    }
    if (!growing && g) g.closed = true;
    return groups;
}

const seconds = (ms) => (ms / 1000).toFixed(3);
function manifest(view) {
    if (!view.groups.length) throw missing();
    const total = g => Number(g.parts.at(-1).to_ms) - Number(g.part.from_ms);
    const longestPart = Math.max(1000, ...view.groups.flatMap(g => g.parts.map(p => Number(p.to_ms) - Number(p.from_ms))));
    const target = Math.max(4, ...view.groups.filter(g => g.closed).map(g => Math.ceil(total(g) / 1000)));
    const ll = view.growing && !view.static && longestPart <= 2000;
    const lines = ['#EXTM3U', ll ? '#EXT-X-VERSION:9' : '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:' + target,
        '#EXT-X-MEDIA-SEQUENCE:0'];
    if (view.groups.every(g => g.part.independent)) lines.push('#EXT-X-INDEPENDENT-SEGMENTS');
    if (ll) lines.push('#EXT-X-PART-INF:PART-TARGET=' + seconds(longestPart));
    let epoch = null;
    let currentInit = null;
    for (const [n, g] of view.groups.entries()) {
        if (!g.closed && !ll) continue;
        const initLeaf = g.init.epoch_id + '/' + g.init.name;
        if (epoch !== g.epoch || currentInit !== initLeaf) {
            if (epoch !== null) lines.push('#EXT-X-DISCONTINUITY');
            epoch = g.epoch;
            currentInit = initLeaf;
            lines.push('#EXT-X-MAP:URI="' + 'asset/' + initLeaf + '"');
        }
        const a = clockFor(g.part, Number(g.part.start_tick));
        if (a != null) lines.push('#EXT-X-PROGRAM-DATE-TIME:' + UTC(a));
        const leaf = (p) => 'asset/' + p.epoch_id + '/' + p.name;
        if (ll && (!g.closed || view.groups.length < 4 || n >= view.groups.length - 3)) {
            for (const p of g.parts) lines.push('#EXT-X-PART:DURATION=' + seconds(Number(p.to_ms) - Number(p.from_ms)) + ',URI="' + leaf(p) + '"' +
                (p.independent ? ',INDEPENDENT=YES' : ''));
        }
        if (g.closed) lines.push('#EXTINF:' + seconds(total(g)) + ',', 'asset/' + g.epoch + '/' + g.name);
    }
    if (!view.growing) lines.push('#EXT-X-ENDLIST');
    return lines.join('\n') + '\n';
}

async function staticAsset(r) {
    if (!HASH.test(String(r.sha256)) || !await within(packaged.localRoot(), r.local_path).catch(() => false)) return false;
    try {
        const st = await fs.stat(r.local_path);
        const off = Number(r.byte_offset || 0), len = Number(r.byte_length || 0);
        return st.isFile() && Number.isSafeInteger(off) && off >= 0 && Number.isSafeInteger(len) && len > 0 && len <= MAX_BYTES
            && off + len <= st.size && (r.packed_object_id || (off === 0 && len === st.size));
    } catch { return false; }
}

async function readStatic(r) {
    if (!await staticAsset(r)) return null;
    const f = await fs.open(r.local_path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
    if (!f) return null;
    try {
        const b = Buffer.alloc(Number(r.byte_length));
        const { bytesRead } = await f.read(b, 0, b.length, Number(r.byte_offset || 0));
        return bytesRead === b.length && sha256(b) === r.sha256 ? b : null;
    } finally { await f.close(); }
}

async function sourcePolicy(object, principal, visited = new Set()) {
    if (!object || visited.size >= 4 || visited.has(object.id)) throw missing();
    const seen = new Set(visited).add(object.id);
    let closed = object.visibility !== 'public';
    const sources = [];
    if (isRecording(object)) {
        const parts = await db.all('SELECT v.object_id, v.visibility FROM media_recording_parts p LEFT JOIN vods v ON v.id = p.vod_id AND v.app_id = ? WHERE p.recording_object_id = ? ORDER BY p.seq',
            [object.app_id, object.id]);
        if (!parts.length || parts.length > 200) throw missing();
        sources.push(...parts);
    }
    if (object.kind === 'clip') {
        const ancestry = await db.all("SELECT to_object_id AS object_id FROM media_relationships WHERE from_object_id = ? AND relation = 'clip_of' LIMIT 2", [object.id]);
        if (ancestry.length > 1 || (model.parseJson(object.metadata, {}).utc_clip === true && !ancestry.length)) throw missing();
        sources.push(...ancestry);
    }
    for (const p of sources) {
        const src = await model.getObject(p.object_id);
        if (!src || (p.visibility === 'private' && !access.owns(src, principal)) ||
            !await access.allow({ object: src, principal, role: 'source', forObject: object })) throw missing();
        if (p.visibility && p.visibility !== 'public') closed = true;
        if (await sourcePolicy(src, principal, seen)) closed = true;
    }
    return closed;
}

function createTimelineService({ store, publisher, config, previews = null, frames = null }) {
    config = { publicUrl: require('../config').publicUrl, ...config };
    const proofs = new Map();
    async function staticView(obj, principal, closed) {
        const t = await hls.timelineOf(obj, { derive: false });
        const source = t.window?.sourceId ? await model.getObject(t.window.sourceId) : obj;
        if (!await access.allow({ object: source, principal, role: 'source', forObject: obj })) throw missing();
        const rows = [];
        const inits = new Map();
        const groups = [];
        let last;
        let curInit;
        const epoch = canonicalEpoch(obj.id + ':static');
        for (const r of t.rows) {
            const seq = Number(r.seq);
            if (seq <= 0) {
                curInit = await staticAsset(r) ? { ...r, name: 'init-' + inits.size + '.mp4', epoch_id: epoch, tiers: ['disk'] } : null;
                if (curInit) inits.set(curInit.name, curInit);
                continue;
            }
            const from = Number(r.start_ms), to = Number(r.end_ms);
            if (from < 0 || to <= from || (last != null && from < last)) continue;
            const p = { ...r, name: 'part-' + seq + '.m4s', epoch_id: epoch, from_ms: from, to_ms: to,
                anchor_tick: null, tiers: curInit && await staticAsset(r) ? ['disk'] : [], independent: Number(r.keyframe_ms) === from };
            rows.push(p);
            last = to;
            if (p.tiers.length) groups.push({ epoch, part: p, init: curInit, name: 'seg-' + seq + '.m4s', parts: [p], closed: true });
        }
        return { object: obj, source, rows, groups, inits, static: true, growing: false, private: closed };
    }

    async function frameScope(object, principal) {
        if (!frames || object.visibility !== 'public') return null;
        const physical = object.kind === 'vod' ? await store.physical(object.id, object.app_id) : null;
        if (!physical && !isRecording(object)) return null;
        if (physical && (physical.state !== 'open' || Number(physical.is_recording) !== 1
            || !publisher.isActive(physical.vod_id, physical.file_path) || physical.offset_ms == null
            || !Number.isSafeInteger(Number(physical.offset_ms)) || Number(physical.offset_ms) < 0)) return null;
        const parent = physical ? await access.objectFor(physical.object_id, principal) : object;
        if (!isRecording(parent) || parent.visibility !== 'public' || await sourcePolicy(parent, principal)) return null;
        if (!physical) {
            const active = await db.all(`SELECT v.id, v.file_path FROM media_recordings r
                JOIN media_recording_parts p ON p.recording_object_id = r.object_id
                JOIN vods v ON v.id = p.vod_id AND v.app_id = r.app_id
                WHERE r.object_id = ? AND r.state = 'open' AND v.is_recording = 1 LIMIT 201`, [parent.id]);
            if (!active.some((v) => publisher.isActive(v.id, v.file_path))) return null;
        }

        // For human sharing, 'people' has no distinct VOD visibility column. A real share row is
        // authoritative; withholding if either policy is non-public also covers replication lag.
        const denied = await db.get(`SELECT 1 FROM media_recording_parts p LEFT JOIN vods v ON v.id = p.vod_id AND v.app_id = ?
            LEFT JOIN shares s ON s.service = 'media' AND s.kind = 'vod' AND s.resource_id = CAST(p.vod_id AS text)
            WHERE p.recording_object_id = ? AND (v.visibility IS DISTINCT FROM 'public' OR v.object_id IS NULL
                OR COALESCE(v.clips_only, 0) <> 0 OR COALESCE(s.audience, 'public') <> 'public') LIMIT 1`, [parent.app_id, parent.id]);
        return denied ? null : { rootId: parent.id, offset: Number(physical?.offset_ms || 0), physical };
    }

    async function view(objectId, principal, { withMarkers = false, frameProjection = false } = {}) {
        if (!config.enabled) throw missing();
        const object = await access.objectFor(objectId, principal);
        const closed = await sourcePolicy(object, principal);
        const frame = frameProjection && frames && !closed ? await frameScope(object, principal) : null;
        const physical = frame?.physical;
        const indexed = await store.load(physical ? frame.rootId : objectId, physical
            ? { withMarkers: false, source: { id: object.id, vodId: physical.vod_id } } : { withMarkers });
        const observedRevision = indexed?.head ? Number(indexed.head.revision) : null;
        const observedSnapshotAt = indexed?.head?.snapshot_at || null;
        const observedMarkers = withMarkers && !physical && Array.isArray(indexed?.markers) ? indexed.markers : [];
        const frameState = { physical: !!physical, frameHead: physical ? indexed?.head : null,
            frameRoot: frame?.rootId, frameOffset: frame?.offset || 0 };
        if (physical && !frameState.frameHead) throw missing();
        if (!indexed?.rows?.length) {
            if (physical) return { object, rows: [], groups: [], inits: new Map(), growing: true, private: closed,
                observedRevision, observedSnapshotAt, observedMarkers, ...frameState };
            return { ...await staticView(object, principal, closed), observedRevision, observedSnapshotAt, observedMarkers, ...frameState };
        }
        let protectedPart = false;
        const origins = new Map();
        for (const r of indexed.rows) {
            if (!origins.has(r.source_id)) origins.set(r.source_id, await model.getObject(r.source_id));
            const source = origins.get(r.source_id);
            if (!source || (r.vod_visibility === 'private' && !access.owns(source, principal)) ||
                !await access.allow({ object: source, principal, role: 'source', forObject: object })) throw missing();
            if (r.vod_visibility !== 'public' || source.visibility !== 'public') protectedPart = true;
        }
        const inits = new Map(), rows = [], cache = new Map();
        for (const r of indexed.rows) {
            const row = { ...r, tiers: await publisher.tiers(r, cache) };
            if (physical) { row.from_ms = Number(row.from_ms) - frame.offset; row.to_ms = Number(row.to_ms) - frame.offset; }
            if (r.name === 'init.mp4') inits.set(r.epoch_id, row);
            else rows.push(row);
        }
        // A missing init, or a missing fragment earlier in a GOP, also makes
        // all its dependent bytes unavailable until the next verified IDR.
        let epoch = null, next = null, playable = false;
        for (const r of rows) {
            if (epoch !== r.epoch_id || Number(r.from_ms) !== next) playable = false;
            if (r.independent) playable = !!inits.get(r.epoch_id)?.tiers.length;
            if (!r.tiers.length) playable = false;
            if (!playable) r.tiers = [];
            epoch = r.epoch_id;
            next = Number(r.to_ms);
        }
        const growing = physical ? Number(physical.is_recording) === 1 : indexed.head.state !== 'closed';
        return { object, rows, inits, groups: group(rows, inits, growing), growing, private: protectedPart || closed, observedRevision, observedSnapshotAt, observedMarkers, ...frameState };
    }

    // Both callers (the authorized snapshot and the clip window) bind their signature and verified edge to the
    // revision they observed, so an older view that finishes late is reloaded instead of publishing a stale edge
    // under a newer revision (or leaving a null-edge clipping range event that a same-signature snapshot cannot fix).
    function fingerprintInput(state, summary) {
        return {
            signature: sha256(JSON.stringify([state.growing, state.rows.map(r => [r.epoch_id, r.name, r.sha256, r.tiers]),
                [...state.inits.values()].map(r => [r.epoch_id, r.name, r.sha256, r.tiers]), summary])),
            observedRevision: state.observedRevision,
            range: { live_edge_ms: summary.live_edge_ms, live_edge_at: summary.live_edge_at },
        };
    }

    function isoAt(value) {
        const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
        return UTC(Number.isFinite(parsed) ? parsed : Date.now());
    }

    async function snapshotResponse(id, principal, state, summary, h, stale) {
        // A stale late view is served as its stable verified snapshot, never under a newer revision and never as a 503
        // (playback reads must not fail because a live append or marker write moved the revision underneath them).
        // Its stored markers come from the same transaction/lock as its rows and revision, never from a newer write.
        const staleBound = stale && state.observedRevision != null;
        const storedMarkers = staleBound ? (state.observedMarkers || []) : (h.markers || []);
        const byId = new Map(summary.markers.map((m) => [m.id, m]));
        for (const row of storedMarkers) {
            const at_ms = Number(row.at_ms);
            if (!Number.isSafeInteger(at_ms) || at_ms < 0 || at_ms > 9007199254740991) continue;
            if (!['highlight', 'chapter', 'restart'].includes(row.kind)) continue;
            byId.set(row.marker_id, { id: row.marker_id, at_ms, kind: row.kind });
        }
        const markers = [...byId.values()].sort((a, b) => a.at_ms - b.at_ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const summaryWithMarkers = { ...summary, markers };
        const origin = new URL(config.publicUrl);
        const url = (leaf) => origin.protocol === 'https:' ? new URL('/v1/timelines/' + id + '/' + leaf, origin).href : null;
        const manifestUrl = !state.physical && !state.private && state.groups.length ? url('hls.m3u8') : null;
        const preview = previews && !state.physical && !state.private
            ? await previews(state.object, principal, state).catch(() => null) : null;
        const index = frames && (state.frameRoot && !state.private
            ? frames.descriptor(id, state, summary) : { status: 'unavailable' });
        const revision = staleBound ? Number(state.observedRevision) : Number(h.revision);
        const snapshotAt = staleBound && state.observedSnapshotAt ? isoAt(state.observedSnapshotAt) : isoAt(h.snapshot_at);
        return { object_id: id, revision, snapshot_at: snapshotAt, ...summaryWithMarkers,
            hls: manifestUrl ? { url: manifestUrl } : null,
            // The pinned contract (Contracts media/timeline.v1.json, 08:48): an https
            // vtt_url and a 5-10 s nominal interval -- anything else is not advertised.
            thumbnails: preview?.vtt_url && /^https:\/\//.test(preview.vtt_url) && preview.interval_seconds >= 5 && preview.interval_seconds <= 10 ? preview : null,
            ...(index ? { frames: index } : {}) };
    }

    async function snapshot(id, principal) {
        let staleView = null;
        for (let attempt = 0; attempt < 4; attempt++) {
            // Only the JSON snapshot needs stored markers; the same verified view for HLS/clips skips that locked read.
            const state = await view(id, principal, { withMarkers: true, frameProjection: !!frames });
            const summary = describe(state.rows);
            // The physical frame projection shares its parent's read revision, but not its clock,
            // stored markers, or range events. Only a canonical snapshot can fingerprint writes.
            if (state.physical) return await snapshotResponse(id, principal, state, summary, state.frameHead, false);
            // Timeline changes fingerprint the derived rows/restarts only; stored markers are versioned by marker writes
            // and read inside the same transaction as the revision so a delayed GET cannot pair stale markers with a
            // newer revision (nor make a marker write bump revision again on the next GET).
            const input = fingerprintInput(state, summary);
            const h = await store.fingerprint(state.object, input.signature, { withMarkers: true,
                observedRevision: input.observedRevision, range: input.range });
            if (h?.stale) { staleView = { state, summary, h }; continue; }
            return await snapshotResponse(id, principal, state, summary, h, false);
        }
        if (staleView) return await snapshotResponse(id, principal, staleView.state, staleView.summary, staleView.h, true);
        throw unavailable();
    }

    async function frameObjectId(vod) {
        if (!config.enabled || !frames || vod?.app_id !== 'live' || Number(vod.is_recording) !== 1
            || vod.clips_only || vod.audio_only || vod.visibility !== 'public' || !isObjectId(vod.object_id)) return null;
        const actor = { type: 'anonymous' };
        try {
            const object = await access.objectFor(vod.object_id, actor);
            const scope = await frameScope(object, actor);
            return scope?.physical && Number(scope.physical.vod_id) === Number(vod.id) ? object.id : null;
        } catch { return null; } // link discovery is fail-closed without breaking the authoritative VOD detail
    }

    async function verifyFrameBytes(rootId, sample) {
        const key = rootId + '/' + sample.epoch + '/' + sample.name + '/' + sample.sha;
        if (proofs.has(key)) return proofs.get(key);
        if (proofs.size >= 4) throw unavailable();
        const proof = (async () => {
            const [row, init] = await Promise.all([store.asset(rootId, sample.epoch, sample.name), store.asset(rootId, sample.epoch, 'init.mp4')]);
            if (row?.vod_visibility !== 'public' || init?.vod_visibility !== 'public'
                || Number(row.file_length) + Number(init.file_length) > 4 * 1024 * 1024 || !matchesFrame(row, sample) || !(await publisher.bytes(init)) || !(await publisher.bytes(row))) throw missing();
        })().finally(() => proofs.delete(key));
        proofs.set(key, proof);
        return proof;
    }

    async function frameBytes(id, principal, { leaf, at } = {}) {
        if (!config.enabled || !frames) throw missing();
        const object = await access.objectFor(id, principal);
        const scope = await frameScope(object, principal);
        if (!scope) throw missing();
        const requested = at === undefined ? null : at + scope.offset;
        if (requested !== null && !Number.isSafeInteger(requested)) throw missing();
        const item = leaf ? frames.get(scope.rootId, leaf) : frames.at(scope.rootId, requested);
        if (!item || (scope.physical && item.samples.some((p) => p.sourceId !== id))) throw missing();
        if (item.kind === 's') {
            // Revalidate the bounded sheet envelope without rebuilding the viewer's full DVR index.
            const first = item.samples[0], last = item.samples.at(-1);
            if (first.epoch !== last.epoch || last.at - first.at > MAX_SHEET_MS) throw missing();
            const rows = await store.span(scope.rootId, first.epoch, first.at, last.at);
            const cache = new Map();
            let edge = first.at;
            for (const r of rows) {
                if (Number(r.from_ms) !== edge || r.source_id !== first.sourceId || r.vod_visibility !== 'public' ||
                    !(await publisher.tiers(r, cache)).length) throw missing();
                edge = Number(r.to_ms);
            }
            if (!(edge > last.at)) throw missing();
        }
        // A still is one bounded proof, never an index scan. Recheck each sheet sample sequentially
        // and coalesce equal concurrent byte witnesses after each request's own access check.
        for (const p of item.samples) await verifyFrameBytes(scope.rootId, p);
        const fresh = await frameScope(await access.objectFor(id, principal), principal);
        if (!fresh || fresh.rootId !== scope.rootId || fresh.offset !== scope.offset) throw missing();
        return item.bytes;
    }

    async function asset(id, epoch, leaf, principal) {
        if (!config.enabled) throw missing();
        // One indexed part is one exact byte object. Don't enumerate four
        // hours of DVR fragments for each one-second player request.
        if (leaf === 'init.mp4' || leaf.startsWith('part-')) {
            const obj = await access.objectFor(id, principal);
            await sourcePolicy(obj, principal);
            const row = await store.asset(id, epoch, leaf);
            if (row) {
                const src = await model.getObject(row.source_id);
                if (!src || (row.vod_visibility === 'private' && !access.owns(src, principal)) ||
                    !await access.allow({ object: src, principal, role: 'source', forObject: obj })) throw missing();
                const bytes = await publisher.bytes(row);
                if (!bytes) throw missing();
                return bytes;
            }
        }
        const state = await view(id, principal);
        let chosen = state.rows.filter(p => p.epoch_id === epoch && p.name === leaf && p.tiers.length);
        if (!chosen.length) {
            const init = [...state.inits.values()].find(i => i.epoch_id === epoch && i.name === leaf && i.tiers.length);
            if (init) chosen = [init];
        }
        if (!chosen.length) {
            const seg = state.groups.find(g => g.epoch === epoch && g.name === leaf && g.closed);
            if (seg) chosen = seg.parts;
        }
        if (!chosen.length || chosen.reduce((n, r) => n + Number(state.static ? r.byte_length : r.file_length), 0) > MAX_BYTES) throw missing();
        const out = [];
        for (const r of chosen) {
            const b = await (state.static ? readStatic(r) : publisher.bytes(r));
            if (!b) throw missing(); // state changed during the request
            out.push(b);
        }
        return Buffer.concat(out);
    }

    const MARKER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
    // The storyboard behind a snapshot's thumbnails, under the timeline's own access: the
    // sheet variant is a private object, so its bytes answer here, public exactly when the
    // timeline is (08:26).
    async function storyboard(id, principal) {
        if (!config.enabled) throw missing();
        const state = await view(id, principal);
        if (state.private) throw missing();
        const sp = await storyboardSource.spriteOf(state.object.id).catch(() => null);
        const plan = sp && storyboardSource.planOf(sp.layout);
        if (!sp || !plan) throw missing();
        if (!(await storyboardSource.spriteReadable(state.object.id))) throw missing();
        return storyboardSource.vttFor(state.object.id, sp.layout, plan);
    }
    async function sprite(id, principal) {
        if (!config.enabled) throw missing();
        const state = await view(id, principal);
        if (state.private) throw missing();
        const bytes = await storyboardSource.spriteBytes(state.object.id).catch(() => null);
        if (!bytes) throw missing();
        return bytes;
    }

    const MARKER_KINDS = new Set(['highlight', 'chapter', 'restart']);
    const markerError = (detail) => Object.assign(new Error(detail), { status: 400, code: 'timeline.invalid_marker' });
    function markerKey(actor) {
        if (actor.type === 'user') return 'user:' + actor.subject;
        return 'service:' + (actor.service?.sub || '') + ':' + (actor.forwarded ?? '');
    }
    async function markerAuthenticate(req) {
        const actor = await access.authenticate(req, { capability: access.CLIP, allowAnonymous: false });
        const obj = await access.objectFor(req.params.objectId, actor, access.CLIP);
        if (!access.owns(obj, actor)) throw missing();
        return actor;
    }
    async function setMarker(objectId, markerId, marker, actor) {
        if (!config.enabled) throw missing();
        if (!MARKER_ID.test(String(markerId || ''))) throw markerError('marker id must match [A-Za-z0-9][A-Za-z0-9_-]{0,127}');
        if (!marker || !Number.isSafeInteger(marker.at_ms) || marker.at_ms < 0 || marker.at_ms > 9007199254740991) {
            throw markerError('at_ms must be a nonnegative safe integer');
        }
        if (!MARKER_KINDS.has(marker.kind)) throw markerError('kind must be highlight, chapter or restart');
        const obj = await access.objectFor(objectId, actor, access.CLIP);
        if (!access.owns(obj, actor)) throw missing();
        const result = await store.upsertMarker(obj.id, markerId, { at_ms: marker.at_ms, kind: marker.kind }, markerKey(actor));
        return { marker: { id: markerId, at_ms: marker.at_ms, kind: marker.kind }, created: result.created, revision: result.revision };
    }
    async function removeMarker(objectId, markerId, actor) {
        if (!config.enabled) throw missing();
        if (!MARKER_ID.test(String(markerId || ''))) throw markerError('marker id must match [A-Za-z0-9][A-Za-z0-9_-]{0,127}');
        const obj = await access.objectFor(objectId, actor, access.CLIP);
        if (!access.owns(obj, actor)) throw missing();
        const result = await store.removeMarker(obj.id, markerId);
        return { marker_id: markerId, removed: result.removed, revision: result.revision };
    }

    // Persist only a verified actor pin, never the bearer or a supplied tenant.
    async function clipAuthenticate(req, { capability }) {
        const actor = await access.authenticate(req, { capability, allowAnonymous: false });
        const id = req.body?.object_id || req.params.clipObjectId;
        const obj = await access.objectFor(id, actor, capability === access.CLIP ? capability : undefined);
        if (!access.owns(obj, actor)) throw missing();
        if (actor.type === 'user') return { key: actor.subject, subject: actor.subject, tenant: obj.app_id };
        return { key: actor.service.sub + '@' + obj.namespace, userId: actor.forwarded, tenant: obj.app_id };
    }
    async function clipActor(objectId, principal) {
        if (!isObjectId(objectId)) throw missing();
        const obj = await model.getObject(objectId);
        if (!access.safe(obj) || (principal.tenant && principal.tenant !== obj.app_id) || await db.isSandboxTenant(obj.app_id)) throw missing();
        if (principal.subject && principal.subject === obj.owner_subject) return { type: 'user', subject: principal.subject };
        if (principal.key === 'svc:' + obj.app_id + '@' + obj.namespace && parseId(principal.userId) === Number(obj.owner_user_id) &&
            obj.owner_app === obj.app_id) {
            return { type: 'service', forwarded: Number(obj.owner_user_id), capability: access.READ,
                service: { sub: 'svc:' + obj.app_id, cap: [access.READ, 'media.object.upload'], ns: [obj.namespace] } };
        }
        throw missing();
    }
    async function authorize({ objectId, principal, clipObjectId }) {
        const actor = await clipActor(objectId, principal);
        const obj = await access.objectFor(objectId, actor);
        await sourcePolicy(obj, actor);
        if (clipObjectId) {
            const clip = await access.objectFor(clipObjectId, actor);
            if (clip.kind !== 'clip' || clip.namespace !== obj.namespace) throw missing();
            await sourcePolicy(clip, actor);
        }
        return access.resource(obj);
    }
    async function window({ objectId, principal, axis, fromMs, toMs }) {
        const actor = await clipActor(objectId, principal);
        let staleWindow = null;
        for (let attempt = 0; attempt < 4; attempt++) {
            const state = await view(objectId, actor);
            const poss = state.groups.filter(g => g.closed && g.part.independent && g.parts.length);
            let chosen = [];
            for (const g of poss) {
                const tail = g.parts.at(-1);
                const a = axis === 'utc' ? clockFor(g.part, Number(g.part.start_tick)) : Number(g.part.from_ms);
                const b = axis === 'utc' ? clockFor(tail, Number(tail.end_tick)) : Number(tail.to_ms);
                if (a == null || b == null || a < fromMs || b > toMs || b <= a) continue;
                if ((!chosen.length && a !== fromMs) || (chosen.length && (chosen.at(-1).b !== a || chosen[0].g.epoch !== g.epoch))) break;
                chosen.push({ g, a, b });
                if (b === toMs) break;
            }
            if (!chosen.length || chosen.at(-1).b !== toMs || chosen.length > 32) throw uncovered();
            const first = chosen[0].g, last = chosen.at(-1).g.parts.at(-1);
            if (state.static && (axis !== 'elapsed' || state.source.id !== objectId)) throw uncovered();
            if (state.static) exactRows(first.init, chosen.map(c => c.g.part), fromMs, toMs, packaged);
            const input = fingerprintInput(state, describe(state.rows));
            const head = await store.fingerprint(state.object, input.signature, { observedRevision: input.observedRevision, range: input.range });
            if (head?.stale) { staleWindow = { state, first, last, chosen, head }; continue; }
            return { objectId, appId: state.object.app_id, pinObjectId: state.static ? objectId : first.part.source_id,
                vodId: state.static ? null : Number(first.part.vod_id), format: state.static ? 'static-v1' : 'utc-v1',
                revision: Number(head.revision), epochId: first.epoch,
                startMs: Number(first.part.from_ms), endMs: Number(last.to_ms), chosen: chosen.map(c => c.g), actor };
        }
        if (staleWindow) {
            const { state, first, last, chosen, head } = staleWindow;
            return { objectId, appId: state.object.app_id, pinObjectId: state.static ? objectId : first.part.source_id,
                vodId: state.static ? null : Number(first.part.vod_id), format: state.static ? 'static-v1' : 'utc-v1',
                revision: state.observedRevision != null ? Number(state.observedRevision) : Number(head.revision),
                epochId: first.epoch, startMs: Number(first.part.from_ms), endMs: Number(last.to_ms),
                chosen: chosen.map(c => c.g), actor };
        }
        throw unavailable();
    }
    async function projectWindow({ source, request, clipObject }) {
        const current = await window(request);
        if (current.epochId !== source.epochId || current.pinObjectId !== source.pinObjectId || current.startMs !== source.startMs ||
            current.endMs !== source.endMs) throw uncovered();
        const segments = current.chosen;
        const root = packaged.localRoot();
        const refs = [];
        // Materialize only complete already-authorized fragments; no keyframe
        // tolerance silently adds frames beyond the requested window.
        for (const [i, g] of [null, ...segments].entries()) {
            const row = g ? g.part : segments[0].init;
            const leaf = g ? g.name : row.name;
            const bytes = await asset(request.objectId, row.epoch_id, leaf, current.actor);
            const digest = sha256(bytes);
            const name = i ? packaged.segmentName(i) : packaged.INIT_NAME;
            const file = packaged.localPathFor(clipObject, packaged.SOURCE, name, digest.slice(0, 20));
            await fs.mkdir(path.dirname(file), { recursive: true });
            if (!await within(root, path.dirname(file)).catch(() => false)) throw unavailable();
            const temporary = file + '.' + require('node:crypto').randomUUID() + '.tmp';
            try {
                const handle = await fs.open(temporary, 'wx', 0o640);
                try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
                try { await fs.link(temporary, file); }
                catch (err) { if (err.code !== 'EEXIST' || sha256(await fs.readFile(file)) !== digest) throw unavailable(); }
                const dir = await fs.open(path.dirname(file), 'r');
                try { await dir.sync(); } finally { await dir.close(); }
            } finally { await fs.unlink(temporary).catch(() => {}); }
            const from = g ? Number(g.part.from_ms) - source.startMs : 0;
            const to = g ? Number(g.parts.at(-1).to_ms) - source.startMs : 0;
            refs.push({ seq: i, name, start_ms: from, end_ms: to, keyframe_ms: i ? from : null,
                byte_length: bytes.length, byte_offset: 0, sha256: digest, local_path: file, durability: 'local',
                key: packaged.keyFor(clipObject.id, packaged.SOURCE, name, digest.slice(0, 20)), init_name: null });
        }
        return refs;
    }

    return { view, snapshot, manifest, asset, frameBytes, frameObjectId, storyboard, sprite, markerAuthenticate, setMarker, removeMarker, clipAuthenticate, authorize, resolveWindow: window, projectWindow,
        previewTimeline: view };
}

module.exports = { createTimelineService, describe, manifest, group, staticAsset };
