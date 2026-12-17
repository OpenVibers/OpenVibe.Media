'use strict';

/**
 * Internal, disabled-by-construction D17 authority. No HTTP route, no
 * process/slot-driven End, and no legacy-object allocator. The caller must
 * supply its real Live intent/auth and durable D18 byte verifier before this
 * can be wired. All public-shaped state is an existing native med_ object.
 */
const { createHash, randomUUID } = require('node:crypto');
const contracts = require('openvibe-contracts');
const privateSource = require('./private-source');

const WINDOW_MS = 30 * 60 * 1000;
const LEASE_MS = 45 * 1000;
const MAX_PARTS = 256;
const MAX_SEQUENCE = 1_000_000;
const ZERO_DIGEST = '0'.repeat(64);
const MED = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const SID = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const OPAQUE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const HEX = /^[0-9a-f]{64}$/;
const IDEMPOTENCY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const REASONS = new Set(['restart', 'network', 'away', 'unknown']);
const VISIBILITIES = new Set(['private', 'unlisted', 'public']);
const sha = (s) => createHash('sha256').update(typeof s === 'string' ? s : JSON.stringify(s)).digest('hex');
const int = (value, min = 0) => Number.isSafeInteger(value) && value >= min;
const iso = (ms) => new Date(ms).toISOString();
const at = (v) => new Date(v).getTime();
const query = (t, sql, ...args) => t.prepare(sql).get(...args);
const rows = (t, sql, ...args) => t.prepare(sql).all(...args);
const run = (t, sql, ...args) => t.prepare(sql).run(...args);

function fail(status, message) {
    throw Object.assign(new Error(message), { status, code: `media.broadcast.${({
        400: 'invalid', 404: 'not_found', 409: 'conflict', 422: 'evidence', 503: 'unavailable',
    })[status]}` });
}
const invalid = (msg) => fail(400, msg);
const conflict = (msg) => fail(409, msg);
const missing = () => fail(404, 'Broadcast not found');

function requestSnapshot(req) {
    if (!req || typeof req !== 'object') invalid('Expected a broadcast command');
    const f = req.fragment;
    const fragment = f && Object.freeze({ sequence: f.sequence, fromTick: f.fromTick, toTick: f.toTick,
        length: f.length, timescale: f.timescale, digest: f.digest });
    return Object.freeze({ ...req, fragment });
}

function matches(pattern, value) { return typeof value === 'string' && pattern.test(value); }

function readScope(req) {
    if (!matches(MED, req?.objectId)) invalid('Expected native Media object ID');
    if (!matches(SID, req.actor)) missing();
}

function command(req) {
    readScope(req);
    if (!matches(IDEMPOTENCY, req.key) || !int(req.expectedRevision, 1)) invalid('Expected revision and idempotency key required');
}

function sourceKind(req) {
    return req.sourceKind ?? 'legacy-vod';
}

function startFacts(req, allowDedicatedSources) {
    const kind = sourceKind(req);
    const dedicated = kind === 'dedicated';
    if (dedicated && !allowDedicatedSources) missing();
    if (!matches(OPAQUE, req.sourceKey) || !matches(HEX, req.writerToken) || !int(req.generation, 1) ||
        !int(req.liveStreamId, 1) || !int(req.fromMs) || !matches(HEX, req.sourceReservation) ||
        !VISIBILITIES.has(req.visibility) ||
        (dedicated ? !matches(privateSource.SOURCE_ID, req.sourceId) || req.vodId != null
            : kind !== 'legacy-vod' || !int(req.vodId, 1) || req.sourceId != null)) invalid('Incomplete verified stream epoch');
    const common = [req.sourceKey, req.generation, req.liveStreamId, req.vodId, req.fromMs, sha(req.writerToken),
        sha(req.sourceReservation), req.visibility];
    // Preserve the first dark slice's legacy retry fingerprints verbatim.
    return dedicated ? ['dedicated', req.sourceId, ...common] : common;
}

function writerFacts(req, recovery = false) {
    readScope(req);
    if (!matches(OPAQUE, req.partId) || !int(req.generation, 1) || !matches(HEX, recovery ? req.reconcilerToken : req.writerToken)) {
        invalid('Expected exact part and scoped fence');
    }
}

function checkContract(id, data) {
    if (!contracts.validate(id, data).valid) throw Error('Broadcast data failed its released wire schema: ' + id);
    return data;
}

function createBroadcastAuthority({
    db = require('../db/database').getDb(),
    authorize,
    verifyDurable,
    allowDedicatedSources = false,
    recordVerifiedTimelineEvents = false,
    publish = require('../events').publish,
    clock = async (t) => at((await query(t, 'SELECT clock_timestamp() AS now')).now),
} = {}) {
    if (typeof authorize !== 'function' || typeof verifyDurable !== 'function') {
        fail(503, 'No Live authority or durable recorder verifier installed');
    }

    // Stable lock order: native object/ACL, canonical lifecycle, then part
    // (and legacy source when admitting a fresh epoch). The DB clock is
    // read once AFTER the locks, not at start of a queued transaction.
    async function access(t, req, action) {
        const object = await query(t, `SELECT id, owner_subject, lifecycle_status, visibility, legacy_ref FROM media_objects
            WHERE id = ? AND app_id = 'live' AND kind IN ('vod','asset')
            AND lifecycle_status <> 'deleted' FOR UPDATE`, req.objectId);
        const admissions = action === 'open' || action === 'resume';
        if (!object || object.owner_subject !== req.actor ||
            (action === 'open' && !['uploading', 'ready'].includes(object.lifecycle_status)) ||
            (admissions && (object.visibility !== req.visibility ||
                (sourceKind(req) === 'dedicated' && object.legacy_ref != null))) ||
            await authorize({ actor: req.actor, objectId: req.objectId, action, visibility: object.visibility,
                // Source facts are proposals only at admission; the same
                // transaction binds them. Subsequent commands use the
                // authorized part/fence, not caller-supplied source labels.
                ...(admissions ? { liveStreamId: req.liveStreamId, sourceKey: req.sourceKey, vodId: req.vodId, fromMs: req.fromMs,
                    sourceKind: sourceKind(req), sourceId: req.sourceId } : {}),
                ...(action === 'resolve_alias' ? { liveStreamId: req.liveStreamId } : {}),
                partId: req.partId, generation: req.generation, intent: req.intent }) !== true) missing();
        const row = await query(t, 'SELECT * FROM media_broadcasts WHERE object_id = ? FOR UPDATE', req.objectId);
        if (row && (row.owner_subject !== object.owner_subject || row.dedicated_revoked_at != null)) missing();
        return row;
    }

    async function snapshot(t, row) {
        const sealed = await rows(t, `SELECT part_id, from_ms, to_ms, gap_reason FROM media_broadcast_parts
            WHERE object_id = ? AND state = 'sealed' ORDER BY generation`, row.object_id);
        const parts = sealed.map((p) => ({
            part_id: p.part_id, from_ms: Number(p.from_ms), to_ms: Number(p.to_ms), playback: null,
        }));
        const gaps = [];
        for (let i = 1; i < parts.length; i++) {
            if (parts[i].from_ms > parts[i - 1].to_ms) {
                gaps.push({ from_ms: parts[i - 1].to_ms, to_ms: parts[i].from_ms, reason: sealed[i].gap_reason });
            }
        }
        const lifecycle = row.state === 'interrupted'
            ? { state: 'interrupted', interrupted_at: iso(at(row.interrupted_at)), rejoin_until_at: iso(at(row.rejoin_until_at)),
                reason: row.interruption_reason }
            : row.state === 'ended'
                ? { state: 'ended', ended_at: iso(at(row.ended_at)), reason: row.end_reason }
                : { state: 'live' };
        // No calibrated UTC, compressed playback map, or lineage is
        // invented by this recorder ownership slice.
        return checkContract('media.broadcast@1', {
            object_id: row.object_id, revision: Number(row.revision), lifecycle, parts, gaps,
            lineage: { previous_object_id: null, next_object_id: null },
            started_at: null, snapshot_at: iso(at(row.changed_at)),
        });
    }

    async function emit(name, row, op, facts = {}) {
        const type = `media.broadcast.${name}`;
        const payload = checkContract(type + '@1', {
            object_id: row.object_id, revision: Number(row.revision), source_operation_id: op, ...facts,
        });
        const receipt = await publish({ event_type: type, actor: { type: 'service', id: 'media' },
            subject: { type: 'object', id: row.object_id }, payload });
        // Existing Events.publish shares this same Media DB transaction.
        // With its writer disabled, do not commit a lifecycle with no outbox.
        if (!receipt?.event_id) fail(503, 'Broadcast outbox is unavailable');
    }

    async function operation(req, action, facts, change) {
        if (action === 'open') {
            readScope(req);
            if (!matches(IDEMPOTENCY, req.key)) invalid('Idempotency key required');
        } else command(req);
        const actor = sha(req.actor), key = sha(req.key);
        const fingerprint = sha([req.expectedRevision ?? null, ...facts]);
        const op = 'op_' + sha([req.objectId, actor, action, key]);
        return await db.tx(async (t) => {
            const row = await access(t, req, action);
            if (row) {
                const prior = await query(t, `SELECT fingerprint, result FROM media_broadcast_operations
                    WHERE object_id = ? AND actor_digest = ? AND action = ? AND key_digest = ?`, req.objectId, actor, action, key);
                if (prior) {
                    if (prior.fingerprint !== fingerprint) conflict('Idempotency key names a different request');
                    // This is a historical commit receipt, not permission
                    // to spawn an encoder. A writer must freshly heartbeat
                    // with its authorized current generation and fence.
                    return typeof prior.result === 'string' ? JSON.parse(prior.result) : prior.result;
                }
            }
            if (action !== 'open' && !row) missing();
            if (action !== 'open' && Number(row.revision) !== req.expectedRevision) conflict('Broadcast revision changed');
            const result = await change(t, row, await clock(t), op);
            await run(t, `INSERT INTO media_broadcast_operations (object_id,actor_digest,action,key_digest,fingerprint,result)
                VALUES (?,?,?,?,?,?::jsonb)`, req.objectId, actor, action, key, fingerprint, JSON.stringify(result));
            return result;
        });
    }

    async function partOf(t, req, recovery = false) {
        const part = await query(t, 'SELECT * FROM media_broadcast_parts WHERE object_id = ? AND part_id = ? FOR UPDATE',
            req.objectId, req.partId);
        if (!part) missing();
        const saved = recovery ? part.reconciler_digest : part.owner_fence_digest;
        const supplied = recovery ? req.reconcilerToken : req.writerToken;
        if (Number(part.generation) !== req.generation || saved !== sha(supplied)) conflict('Part fence changed');
        return part;
    }

    function current(row, part, now, recovery = false) {
        if (recovery) {
            if (part.state !== 'fenced' || !part.reconcile_until_at || at(part.reconcile_until_at) <= now) conflict('Reconciliation fence is expired or not current');
            return;
        }
        if (row.state !== 'live' || part.state !== 'writing' || Number(row.generation) !== Number(part.generation) ||
            at(part.lease_until_at) <= now) conflict('Writer fence is expired or not current');
    }

    async function attachPart(t, req, gapReason, rejoinUntil = null) {
        const dedicated = sourceKind(req) === 'dedicated';
        // Private sources never resolve into a VOD id, even if a legacy
        // row with the same Live history id exists. The implementation
        // has no bucket key or filesystem locator.
        if (dedicated) {
            if (!await privateSource.lockSource(t, req)) missing();
        } else {
            const legacy = await query(t, `SELECT id FROM vods WHERE id=? AND stream_id=? AND app_id='live'
                AND COALESCE(is_recording,0)=0 AND COALESCE(clips_only,0)=0 AND file_path IS NULL
                AND visibility='private' AND COALESCE(is_public,0)=0 FOR UPDATE`, req.vodId, req.liveStreamId);
            if (!legacy) missing();
            if (await query(t, 'SELECT 1 FROM media_broadcast_parts WHERE legacy_vod_id = ?', req.vodId)) {
                conflict('Source VOD already belongs to a broadcast part');
            }
            if (await query(t, 'SELECT 1 FROM media_recording_parts WHERE vod_id = ? AND recording_object_id <> ?', req.vodId, req.objectId)) {
                conflict('Source VOD is already assigned to another recording');
            }
        }
        // Numeric IDs and a plausible row are not ACL proof. Only the
        // exact scoped reservation in the same source domain may be used.
        const reservationDigest = sha(req.sourceReservation);
        const reservation = dedicated ? await privateSource.lockReservation(t, req, reservationDigest)
            : await query(t, `SELECT expires_at FROM media_broadcast_source_reservations
                WHERE reservation_digest=? AND object_id=? AND owner_subject=? AND live_stream_id=? AND legacy_vod_id=?
                AND source_key=? AND visibility=? AND consumed_at IS NULL FOR UPDATE`, reservationDigest,
            req.objectId, req.actor, req.liveStreamId, req.vodId, req.sourceKey, req.visibility);
        if (!reservation) missing();
        await run(t, `INSERT INTO media_broadcast_live_aliases (live_stream_id,object_id) VALUES (?,?)
            ON CONFLICT (live_stream_id) DO NOTHING`, req.liveStreamId, req.objectId);
        const alias = await query(t, 'SELECT object_id FROM media_broadcast_live_aliases WHERE live_stream_id = ?', req.liveStreamId);
        if (!alias || alias.object_id !== req.objectId) conflict('Live source row is already assigned');
        const prior = await rows(t, `SELECT to_ms, state, dedicated_source_id FROM media_broadcast_parts WHERE object_id = ?
            ORDER BY generation`, req.objectId);
        if (prior.some(p => Boolean(p.dedicated_source_id) !== dedicated)) conflict('Broadcast source kind changed');
        if (prior.length >= MAX_PARTS) conflict('Broadcast part limit reached');
        if (prior.some((p) => !['sealed','abandoned'].includes(p.state))) fail(422, 'Previous epoch needs verified sealing');
        if (prior.some((p) => p.state === 'sealed' && Number(p.to_ms) > req.fromMs)) fail(422, 'Part would overlap sealed media');
        const partId = 'part_' + randomUUID().replaceAll('-', '');
        const journalLineage = 'epoch_' + randomUUID().replaceAll('-', '');
        // Rejoin may have waited for a source row or unique alias owned by
        // another transaction. Check the database clock after those waits
        // and immediately before admitting the part, not just at entry.
        const admittedAt = await clock(t);
        if (rejoinUntil !== null && admittedAt >= rejoinUntil) conflict('Broadcast is not rejoinable');
        if (at(reservation.expires_at) <= admittedAt) missing();
        if (dedicated) await privateSource.claimSource(t, req, reservationDigest, iso(admittedAt));
        else await run(t, 'UPDATE media_broadcast_source_reservations SET consumed_at=? WHERE reservation_digest=?',
            iso(admittedAt), reservationDigest);
        await run(t, `INSERT INTO media_broadcast_parts (object_id,part_id,live_stream_id,legacy_vod_id,dedicated_source_id,generation,
            owner_fence_digest,journal_lineage,lease_until_at,state,from_ms,gap_reason,manifest_digest)
            VALUES (?,?,?,?,?,?,?,?,?, 'writing',?,?,?)`, req.objectId, partId, req.liveStreamId,
        dedicated ? null : req.vodId, dedicated ? req.sourceId : null, req.generation, sha(req.writerToken), journalLineage,
        iso(admittedAt + LEASE_MS), req.fromMs, gapReason, ZERO_DIGEST);
        return { part: { part_id: partId, journal_lineage: journalLineage }, admittedAt };
    }

    async function open(req) {
        req = requestSnapshot(req);
        const facts = startFacts(req, allowDedicatedSources === true);
        return await operation(req, 'open', facts, async (t, row, now, op) => {
            if (row) conflict('Broadcast already assigned');
            const after = await query(t, `INSERT INTO media_broadcasts (object_id,owner_subject,source_key,revision,state,generation,changed_at)
                VALUES (?,?,?,1,'live',?,?) RETURNING *`, req.objectId, req.actor, req.sourceKey, req.generation, iso(now));
            if (recordVerifiedTimelineEvents === true) {
                await run(t, 'UPDATE media_broadcasts SET timeline_events_covered=true WHERE object_id=?', req.objectId);
            }
            const { part } = await attachPart(t, req, 'unknown');
            await emit('opened', after, op);
            // Internal writer receipt only. No writer bearer or source
            // locator in the released projection or the outbox.
            return { broadcast: await snapshot(t, after), ...part };
        });
    }

    async function heartbeat(req) {
        req = requestSnapshot(req);
        writerFacts(req);
        return await db.tx(async (t) => {
            const row = await access(t, req, 'heartbeat');
            if (!row) missing();
            const part = await partOf(t, req);
            const now = await clock(t);
            current(row, part, now);
            await run(t, 'UPDATE media_broadcast_parts SET lease_until_at = ? WHERE object_id = ? AND part_id = ?',
                iso(now + LEASE_MS), req.objectId, req.partId);
            return true;
        });
    }

    async function append(req) {
        req = requestSnapshot(req);
        const recovery = req.recovery === true;
        writerFacts(req, recovery);
        const f = req.fragment;
        if (!int(f?.sequence, 1) || f.sequence > MAX_SEQUENCE || !int(f.fromTick) || !int(f.toTick, f.fromTick + 1) ||
            !int(f.length, 1) || f.length > 268435456 || !int(f.timescale, 1) || f.timescale > 2147483647 || !matches(HEX, f.digest)) invalid('Invalid fragment receipt');
        return await db.tx(async (t) => {
            const row = await access(t, req, recovery ? 'reconcile_append' : 'append');
            if (!row) missing();
            const part = await partOf(t, req, recovery);
            current(row, part, await clock(t), recovery);
            if (f.sequence <= Number(part.sequence)) {
                const prior = await query(t, `SELECT * FROM media_broadcast_fragments WHERE object_id = ? AND part_id = ? AND sequence = ?`,
                    req.objectId, req.partId, f.sequence);
                if (!prior || Number(prior.from_tick) !== f.fromTick || Number(prior.to_tick) !== f.toTick ||
                    Number(prior.length) !== f.length || Number(prior.timescale) !== f.timescale || prior.digest !== f.digest) conflict('Fragment replay differs');
                return { sequence: Number(part.sequence), digest: part.manifest_digest };
            }
            if (f.sequence !== Number(part.sequence) + 1 ||
                (part.first_tick != null && (f.fromTick !== Number(part.next_tick) || f.timescale !== Number(part.timescale)))) {
                fail(422, 'Fragment sequence or clock does not continue the committed index');
            }
            if (await verifyDurable({ kind: 'fragment', objectId: req.objectId, partId: req.partId, generation: req.generation,
                journalLineage: part.journal_lineage, recovery, fragment: { ...f } }) !== true) fail(422, 'Verified durable fragment required');
            // Time may have passed during storage verification. Do not
            // authorize a late append under an expired writer lease.
            current(row, part, await clock(t), recovery);
            const digest = sha([part.manifest_digest, f.sequence, f.fromTick, f.toTick, f.length, f.timescale, f.digest]);
            await run(t, `INSERT INTO media_broadcast_fragments (object_id,part_id,sequence,from_tick,to_tick,length,timescale,digest)
                VALUES (?,?,?,?,?,?,?,?)`, req.objectId, req.partId, f.sequence, f.fromTick, f.toTick, f.length, f.timescale, f.digest);
            // The first verified decoder receipt binds the clock. Before
            // FFmpeg starts there is no authoritative moov timescale to guess.
            await run(t, `UPDATE media_broadcast_parts SET sequence=?, first_tick=COALESCE(first_tick,?),
                next_tick=?,timescale=COALESCE(timescale,?),manifest_digest=? WHERE object_id=? AND part_id=?`,
            f.sequence, f.fromTick, f.toTick, f.timescale, digest, req.objectId, req.partId);
            return { sequence: f.sequence, digest };
        });
    }

    async function interrupt(req) {
        req = requestSnapshot(req);
        if (!matches(OPAQUE, req.partId) || !int(req.generation, 1) || !REASONS.has(req.reason)) invalid('Invalid interruption');
        return await operation(req, 'interrupt', [req.partId, req.generation, req.reason], async (t, row, _now, op) => {
            if (row.state === 'ended') conflict('Broadcast is ended');
            if (Number(row.generation) !== req.generation) conflict('Source generation changed');
            if (row.state === 'interrupted') return await snapshot(t, row);
            const part = await query(t, `SELECT * FROM media_broadcast_parts WHERE object_id=? AND part_id=? FOR UPDATE`, req.objectId, req.partId);
            if (!part || Number(part.generation) !== req.generation || !['writing', 'sealed'].includes(part.state)) conflict('Current part changed');
            // Expiry of durable writer authority, or its committed seal,
            // is the known retirement boundary. A delayed orphan scan must
            // not grant itself a new 30-minute window. Do not pretend the
            // scan observed a transport disconnect or guess its wall time.
            const boundary = part.state === 'writing' ? part.lease_until_at : part.sealed_at;
            if (!boundary || !Number.isFinite(at(boundary))) fail(503, 'Writer retirement time is unverified');
            const interruptedAt = at(boundary);
            const observedAt = await clock(t);
            if (interruptedAt > observedAt) conflict('Writer lease is still current');
            const rejoinUntil = iso(interruptedAt + WINDOW_MS);
            if (part.state === 'writing') await run(t, `UPDATE media_broadcast_parts SET state='fenced' WHERE object_id=? AND part_id=?`, req.objectId, req.partId);
            const after = await query(t, `UPDATE media_broadcasts SET revision=revision+1,state='interrupted',interrupted_at=?,
                rejoin_until_at=?,interruption_reason=?,changed_at=? WHERE object_id=? RETURNING *`,
            iso(interruptedAt), rejoinUntil, req.reason, iso(observedAt), req.objectId);
            await emit('interrupted', after, op, { reason: req.reason, rejoin_until_at: rejoinUntil });
            return await snapshot(t, after);
        });
    }

    async function claimReconciliation(req) {
        req = requestSnapshot(req);
        readScope(req);
        if (!matches(OPAQUE, req.partId) || !int(req.generation, 1) || !matches(HEX, req.reconcilerToken)) invalid('Expected scoped reconciliation fence');
        return await db.tx(async (t) => {
            const row = await access(t, req, 'reconcile_claim');
            if (!row) missing();
            const part = await query(t, 'SELECT * FROM media_broadcast_parts WHERE object_id=? AND part_id=? FOR UPDATE', req.objectId, req.partId);
            if (!part) missing();
            const digest = sha(req.reconcilerToken);
            const now = await clock(t);
            if (part.state !== 'fenced' || Number(part.generation) !== req.generation || digest === part.owner_fence_digest) {
                conflict('Part cannot be claimed for recovery');
            }
            if (part.reconcile_until_at && at(part.reconcile_until_at) > now) {
                if (part.reconciler_digest !== digest) conflict('Part already has a recovery owner');
                return { part_id: part.part_id, journal_lineage: part.journal_lineage, sequence: Number(part.sequence), digest: part.manifest_digest };
            }
            // Proof of the old producer being unable to write its spool is
            // supplied by the dedicated owner. Database fencing by itself
            // cannot stop FFmpeg from continuing to write a local file.
            if (await verifyDurable({ kind: 'retired_writer', objectId: req.objectId, partId: req.partId,
                generation: req.generation, journalLineage: part.journal_lineage }) !== true) {
                fail(503, 'Prior writer retirement is unverified');
            }
            const issued = await query(t, `INSERT INTO media_broadcast_reconcile_fences (object_id,part_id,fence_digest)
                VALUES (?,?,?) ON CONFLICT DO NOTHING RETURNING fence_digest`, req.objectId, req.partId, digest);
            if (!issued) conflict('A retired reconciliation fence cannot be reused');
            await run(t, 'UPDATE media_broadcast_parts SET reconciler_digest=?,reconcile_until_at=? WHERE object_id=? AND part_id=?',
                digest, iso((await clock(t)) + LEASE_MS), req.objectId, req.partId);
            return { part_id: part.part_id, journal_lineage: part.journal_lineage, sequence: Number(part.sequence), digest: part.manifest_digest };
        });
    }

    async function seal(req) {
        req = requestSnapshot(req);
        const recovery = req.recovery === true;
        writerFacts(req, recovery);
        if (!int(req.sequence, recovery ? 0 : 1) || req.sequence > MAX_SEQUENCE || !matches(HEX, req.manifestDigest)) invalid('Expected exact durable seal');
        const action = recovery ? 'reconcile_seal' : 'seal';
        return await operation(req, action, [req.partId, req.generation, sha(recovery ? req.reconcilerToken : req.writerToken),
            req.sequence, req.manifestDigest], async (t, row, now, op) => {
            const part = await partOf(t, req, recovery);
            current(row, part, now, recovery);
            if (Number(part.sequence) !== req.sequence || part.manifest_digest !== req.manifestDigest) fail(422, 'Seal does not match committed fragment high-water');
            if (await verifyDurable({ kind: 'seal', objectId: req.objectId, partId: req.partId, generation: req.generation,
                recovery, journalLineage: part.journal_lineage, sequence: req.sequence, digest: req.manifestDigest }) !== true) {
                fail(422, 'Verified durable seal required');
            }
            const committedNow = await clock(t);
            current(row, part, committedNow, recovery);
            if (!req.sequence) {
                // An explicitly verified empty epoch has no public bytes
                // or part event. Keep its identity and never recycle it.
                await run(t, `UPDATE media_broadcast_parts SET state='abandoned',reconciler_digest=NULL,reconcile_until_at=NULL
                    WHERE object_id=? AND part_id=?`, req.objectId, req.partId);
                return await snapshot(t, row);
            }
            const elapsed = BigInt(part.from_ms) + ((BigInt(part.next_tick) - BigInt(part.first_tick)) * 1000n) / BigInt(part.timescale);
            if (elapsed > BigInt(Number.MAX_SAFE_INTEGER) || elapsed <= BigInt(part.from_ms)) fail(422, 'Sealed part requires positive bounded media time');
            // Sealing closes this part's writer, not the logical broadcast.
            await run(t, `UPDATE media_broadcast_parts SET state='sealed',to_ms=?,sealed_at=?,reconciler_digest=NULL,reconcile_until_at=NULL
                WHERE object_id=? AND part_id=?`, Number(elapsed), iso(committedNow), req.objectId, req.partId);
            const after = await query(t, `UPDATE media_broadcasts SET revision=revision+1,changed_at=? WHERE object_id=? RETURNING *`,
                iso(committedNow), req.objectId);
            if (row.timeline_events_covered === true) {
                await require('./verified-events').recordSealed(t, after, part);
            }
            await emit('part_attached', after, op, { part_id: req.partId });
            return await snapshot(t, after);
        });
    }

    async function resume(req) {
        req = requestSnapshot(req);
        const facts = startFacts(req, allowDedicatedSources === true);
        return await operation(req, 'resume', facts, async (t, row, now, op) => {
            const rejoinUntil = at(row.rejoin_until_at);
            if (row.state !== 'interrupted' || !Number.isFinite(rejoinUntil) || rejoinUntil <= now) conflict('Broadcast is not rejoinable');
            if (req.sourceKey !== row.source_key || req.generation <= Number(row.generation)) conflict('Logical source or generation changed');
            const { part, admittedAt } = await attachPart(t, req, row.interruption_reason, rejoinUntil);
            const after = await query(t, `UPDATE media_broadcasts SET revision=revision+1,state='live',interrupted_at=NULL,
                rejoin_until_at=NULL,interruption_reason=NULL,generation=?,changed_at=? WHERE object_id=? RETURNING *`,
            req.generation, iso(admittedAt), req.objectId);
            await emit('resumed', after, op, { part_id: part.part_id });
            return { broadcast: await snapshot(t, after), ...part };
        });
    }

    async function finish(req, expiry) {
        req = requestSnapshot(req);
        const reason = expiry ? 'grace_expired' : 'creator_end';
        return await operation(req, expiry ? 'expire' : 'end', [], async (t, row, now, op) => {
            if (row.state === 'ended') {
                return checkContract('media.broadcast-write-result@1', { broadcast: await snapshot(t, row), new_object_id: null });
            }
            if (expiry && (row.state !== 'interrupted' || at(row.rejoin_until_at) > now)) conflict('Broadcast grace has not expired');
            // Revoke the old epoch even if a copy-mux process exits later.
            // End is not evidence a recording exists or is ready to serve.
            await run(t, `UPDATE media_broadcast_parts SET state='fenced' WHERE object_id=? AND state='writing'`, req.objectId);
            const after = await query(t, `UPDATE media_broadcasts SET revision=revision+1,state='ended',ended_at=?,
                end_reason=?,changed_at=? WHERE object_id=? RETURNING *`, iso(now), reason, iso(now), req.objectId);
            await emit('ended', after, op, { reason });
            return checkContract('media.broadcast-write-result@1', { broadcast: await snapshot(t, after), new_object_id: null });
        });
    }

    async function read(req) {
        req = requestSnapshot(req);
        readScope(req);
        return await db.tx(async (t) => {
            const row = await access(t, req, 'read');
            if (!row) missing();
            return await snapshot(t, row);
        });
    }

    async function resolveLiveAlias({ liveStreamId, actor, intent }) {
        if (!int(liveStreamId, 1) || !matches(SID, actor)) missing();
        return await db.tx(async (t) => {
            const alias = await query(t, 'SELECT object_id FROM media_broadcast_live_aliases WHERE live_stream_id=?', liveStreamId);
            if (!alias) missing();
            const row = await access(t, { objectId: alias.object_id, actor, liveStreamId, intent }, 'resolve_alias');
            if (!row) missing();
            return { object_id: row.object_id, revision: Number(row.revision) };
        });
    }

    return { open, read, resolveLiveAlias, heartbeat, append, interrupt, claimReconciliation, seal, resume,
        end: (req) => finish(req, false), expire: (req) => finish(req, true) };
}

module.exports = { createBroadcastAuthority, WINDOW_MS, LEASE_MS };
