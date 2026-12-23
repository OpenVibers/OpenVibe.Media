/**
 * OpenVibe.Media — Stream Recorder (RTMP pull + MPEG-TS pull + RTP ingest)
 *
 * Adapted from the predecessor's ffmpeg recorder, keyed by vodId (tenant apps
 * own their stream state and point ingest at a VOD they created):
 *
 *   RTMP:  POST ingest/rtmp { rtmp_url }   → ffmpeg pulls the URL (allow-listed RTMP servers
 *          only: MEDIA_RTMP_PULL_ALLOW, default Live's and OpenRestream's on this host), lossless
 *          stream-copy into a fragmented MP4 (H.264/AAC passthrough — near-zero
 *          CPU, live-seekable, kill-tolerant, and IS its own lossless master).
 *   MPEG-TS: POST ingest/mpegts { url, audio_url? } → Media GETs the http:// URL(s) (allow-listed only:
 *          MEDIA_MPEGTS_PULL_ALLOW, default Live's JSMPEG relay ports) and pipes the bytes into ffmpeg, which
 *          encodes the MPEG-1/MP2 (not playable in a browser) to H.264 + AAC in the same fragmented MP4.
 *   RTP:   POST ingest/rtp/start { video, audio } → allocates a UDP port pair
 *          from the pool (RTP_PORT_MIN..MAX on 127.0.0.1), writes an SDP and
 *          starts ffmpeg listening. Codec passthrough (no decode → no re-encode):
 *          H.264 → fragmented .mp4 (video copy, audio→AAC); VP8/VP9 → .webm
 *          (video + Opus copied). Anything exotic falls back to a libvpx
 *          re-encode (with an H.264 lossless master when applicable).
 *
 * Do NOT hardcode .webm — the served extension follows the copied container.
 *
 * A periodic remux writes a .seekable sidecar every 60s so DVR viewers can
 * seek into the growing recording (see media-tools.remuxForLiveSeeking).
 */
'use strict';

const { wantsTimeline, fmp4MuxArgs } = require('./recorder-mux');

const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db/database');
const config = require('../config');
const tools = require('./media-tools');

// Grace period for ffmpeg to flush the trailer/cues after SIGINT before we
// force-kill. Generous on purpose — a long recording's trailer flush must not
// be cut short (that truncates the VOD). Cleared the instant ffmpeg exits.
const STOP_GRACE_MS = parseInt(process.env.VOD_STOP_GRACE_MS, 10) || 60000;

/**
 * Is this an RTMP URL ffmpeg may pull? Only rtmp:// or rtmps:// with a plain host (a name, IPv4 or
 * [IPv6]), an optional port and a plain path/query: no user info, no backslash, no whitespace or
 * control characters, nothing ffmpeg and a URL parser could read differently. The host:port (default
 * 1935 / 443) must be in `allow` (config.rtmpPull.allow): an exact host:port, or host:low-high for a range of ports.
 * Returns { ok, host, port, url } or { ok: false, error }.
 */
function allows(entries, host, port) {
    for (const raw of entries || []) {
        const a = String(raw).toLowerCase();
        const m = /^(.+):(\d{1,5})-(\d{1,5})$/.exec(a);
        if (m ? m[1] === host && port >= Number(m[2]) && port <= Number(m[3]) : a === `${host}:${port}`) return true;
    }
    return false;
}

function checkRtmpUrl(url, allow = config.rtmpPull.allow) {
    const u = String(url == null ? '' : url);
    if (!u || u.length > 2048) return { ok: false, error: 'rtmp_url must be an rtmp:// or rtmps:// URL' };
    const m = /^(rtmps?):\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::(\d{1,5}))?(\/[A-Za-z0-9._~\/=+%-]*)?(\?[A-Za-z0-9._~\/=+%&-]*)?$/i.exec(u);
    if (!m) return { ok: false, error: 'rtmp_url must be an rtmp:// or rtmps:// URL with a plain host, port and path' };
    const host = m[2].toLowerCase();
    const port = m[3] ? Number(m[3]) : (m[1].toLowerCase() === 'rtmps' ? 443 : 1935);
    if (!(port > 0 && port < 65536)) return { ok: false, error: 'rtmp_url has an invalid port' };
    if (!allows(allow, host, port)) return { ok: false, error: `rtmp_url host ${host}:${port} is not an allowed RTMP ingest (MEDIA_RTMP_PULL_ALLOW)` };
    // ffmpeg matches protocol names case-sensitively: hand it the scheme in lower case.
    return { ok: true, host, port, url: `${m[1].toLowerCase()}${u.slice(m[1].length)}` };
}

/**
 * Is this an MPEG-TS URL Media may pull? Only http:// with a plain host, an optional port (default 80) and a plain
 * path: no user info, query, fragment, backslash or whitespace. The host:port must be in `allow`
 * (config.mpegtsPull.allow, MEDIA_MPEGTS_PULL_ALLOW). `field` names the body field in the answer.
 * Returns { ok, host, port, path } or { ok: false, error }. The path holds the stream key: never log it.
 */
function checkMpegtsUrl(url, allow = config.mpegtsPull.allow, field = 'url') {
    const u = String(url == null ? '' : url);
    const m = u.length <= 2048 && /^http:\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::(\d{1,5}))?(\/[A-Za-z0-9._~\/=+%-]*)?$/i.exec(u);
    if (!m) return { ok: false, error: `${field} must be an http:// URL with a plain host, port and path` };
    const host = m[1].toLowerCase();
    const port = m[2] ? Number(m[2]) : 80;
    if (!(port > 0 && port < 65536)) return { ok: false, error: `${field} has an invalid port` };
    if (!allows(allow, host, port)) return { ok: false, error: `${field} host ${host}:${port} is not an allowed MPEG-TS source (MEDIA_MPEGTS_PULL_ALLOW)` };
    return { ok: true, host, port, path: m[3] || '/' };
}

// A pull that gets no byte for this long ends (the source is gone): ffmpeg sees the end of its input and finalizes.
const MPEGTS_IDLE_MS = parseInt(process.env.MEDIA_MPEGTS_IDLE_MS, 10) || 15000;

/**
 * GET an MPEG-TS source and write its body into `sink` (an ffmpeg input pipe). Media makes the request itself so
 * nothing can redirect it: anything but a 200 ends the input. The sink is ended when the source ends, fails or
 * stalls. Logs name host:port only. → { stop() }, and onEnd() once when this input is over.
 */
function _pullMpegts(target, sink, label, onEnd) {
    let done = false;
    const finish = (why) => {
        if (done) return;
        done = true;
        if (why) console.warn(`[VOD] ${label}: MPEG-TS source ${target.host}:${target.port} ${why}`);
        try { sink.end(); } catch { /* ffmpeg is gone */ }
        if (onEnd) onEnd();
    };
    sink.on('error', () => finish(null));   // EPIPE when ffmpeg exits first
    const req = http.request({ host: target.host.replace(/^\[|\]$/g, ''), port: target.port, path: target.path, method: 'GET', agent: false,
        headers: { Accept: 'video/mp2t', 'User-Agent': 'OpenVibe.Media recorder' } }, (res) => {
        if (res.statusCode !== 200) { res.resume(); req.destroy(); return finish(`answered ${res.statusCode} (not followed)`); }
        res.pipe(sink, { end: false });
        res.on('end', () => finish('ended'));
        res.on('error', () => finish('broke off'));
        res.on('close', () => finish(res.complete ? 'ended' : 'broke off'));
    });
    req.setTimeout(MPEGTS_IDLE_MS, () => { req.destroy(); finish(`sent nothing for ${Math.round(MPEGTS_IDLE_MS / 1000)} s`); });
    req.on('error', (err) => finish(`failed (${err.code || 'error'})`));
    req.end();
    return { stop: () => { req.destroy(); finish(null); } };
}

// Disk guardian thresholds (free bytes on the VOD volume).
const DISK_WARN_BYTES = (parseFloat(process.env.VOD_DISK_WARN_GB) || 15) * 1024 * 1024 * 1024;
const DISK_CRIT_BYTES = (parseFloat(process.env.VOD_DISK_CRIT_GB) || 5) * 1024 * 1024 * 1024;
// The last resort: under this, the largest running recording is stopped (checkDisk), because a full disk stops
// PostgreSQL and every service on the host with it.
const DISK_STOP_BYTES = (parseFloat(process.env.VOD_DISK_STOP_GB) || 3) * 1024 * 1024 * 1024;

function _isControlledFfmpegError(line, expectedShutdown) {
    if (!line || !expectedShutdown) return false;
    const normalized = line.toLowerCase();
    return /demux.*timeout|timeout|broken pipe|connection.*reset|closed|end of file|sigterm|sigint|error while reading/i.test(normalized);
}

function _isFfmpegCorruptionLine(line) {
    if (!line) return false;
    const normalized = line.toLowerCase();
    return /error while decoding|concealing|non[- ]monotonically increasing dts|missing picture in access unit|invalid .* header|invalid .* nal unit|could not find codec parameters|moov atom|invalid packet/i.test(normalized);
}

function _trackFfmpegDiagnostics(line, recording) {
    if (!recording || !_isFfmpegCorruptionLine(line)) return;
    recording.ffmpegCorruptionWarnings = (recording.ffmpegCorruptionWarnings || 0) + 1;
    if (recording.ffmpegCorruptionWarnings >= 5) {
        recording._ffmpegCorrupted = true;
    }
}

// ── RTP port pool (UDP 12000-12199 on 127.0.0.1 per CONTRACTS) ──

const _usedPorts = new Set();

/** Allocate an even base port with base+1 free (RTP + RTCP). */
function allocatePortPair() {
    let start = config.rtp.portMin;
    if (start % 2 !== 0) start += 1;
    for (let p = start; p + 1 <= config.rtp.portMax; p += 2) {
        if (!_usedPorts.has(p) && !_usedPorts.has(p + 1)) {
            _usedPorts.add(p);
            _usedPorts.add(p + 1);
            return p;
        }
    }
    return null;
}

function releasePortPair(basePort) {
    if (!basePort) return;
    _usedPorts.delete(basePort);
    _usedPorts.delete(basePort + 1);
}

// ── SDP for ffmpeg receiving RTP (PlainRtpTransport senders) ──

function _formatFmtpParameters(params) {
    return Object.entries(params || {}).map(([k, v]) => `${k}=${v}`).join(';');
}

/**
 * Build an SDP string for FFmpeg to receive RTP.
 * video/audio descriptors: { payloadType, codec, clockRate, channels?, parameters?, ssrc?, rtcpFeedback? }
 */
function buildRtpSdp(video, audio, videoPort, videoRtcpPort, audioPort, audioRtcpPort) {
    const lines = [
        'v=0',
        'o=- 0 0 IN IP4 127.0.0.1',
        's=OpenVibe.Media VOD Recording',
        'c=IN IP4 127.0.0.1',
        't=0 0',
    ];

    // An audio-only broadcast (a browser with no camera) has no video section (2026-10-31).
    if (video && videoPort) {
        const vPT = video.payloadType;
        const vCodecName = String(video.codec || 'VP8').split('/').pop();
        const vFeedback = Array.isArray(video.rtcpFeedback) ? video.rtcpFeedback : [];
        const videoProtocol = vFeedback.length > 0 ? 'RTP/AVPF' : 'RTP/AVP';
        lines.push(`m=video ${videoPort} ${videoProtocol} ${vPT}`);
        lines.push(`a=rtpmap:${vPT} ${vCodecName}/${video.clockRate || 90000}`);
        if (videoRtcpPort) lines.push(`a=rtcp:${videoRtcpPort} IN IP4 127.0.0.1`);
        if (video.ssrc) lines.push(`a=ssrc:${video.ssrc} cname:record-video`);
        if (video.parameters) {
            const fmtp = _formatFmtpParameters(video.parameters);
            if (fmtp) lines.push(`a=fmtp:${vPT} ${fmtp}`);
        }
        for (const fb of vFeedback) {
            if (!fb || !fb.type) continue;
            lines.push(`a=rtcp-fb:${vPT} ${fb.type}${fb.parameter ? ` ${fb.parameter}` : ''}`);
        }
        lines.push('a=recvonly');
    }

    if (audio && audioPort) {
        const aPT = audio.payloadType;
        const aCodecName = String(audio.codec || 'opus').split('/').pop();
        const channels = audio.channels || 2;
        const aFeedback = Array.isArray(audio.rtcpFeedback) ? audio.rtcpFeedback : [];
        const audioProtocol = aFeedback.length > 0 ? 'RTP/AVPF' : 'RTP/AVP';
        lines.push(`m=audio ${audioPort} ${audioProtocol} ${aPT}`);
        lines.push(`a=rtpmap:${aPT} ${aCodecName}/${audio.clockRate || 48000}/${channels}`);
        if (audioRtcpPort) lines.push(`a=rtcp:${audioRtcpPort} IN IP4 127.0.0.1`);
        if (audio.ssrc) lines.push(`a=ssrc:${audio.ssrc} cname:record-audio`);
        if (audio.parameters) {
            const fmtp = _formatFmtpParameters(audio.parameters);
            if (fmtp) lines.push(`a=fmtp:${aPT} ${fmtp}`);
        }
        for (const fb of aFeedback) {
            if (!fb || !fb.type) continue;
            lines.push(`a=rtcp-fb:${aPT} ${fb.type}${fb.parameter ? ` ${fb.parameter}` : ''}`);
        }
        lines.push('a=recvonly');
    }
    lines.push('');
    return lines.join('\r\n');
}

class StreamRecorder {
    constructor() {
        /** @type {Map<number, object>} vodId → recording state */
        this.activeRecordings = new Map();
        this._diskState = 'ok';   // 'ok' | 'warning' | 'critical'

        const vodDir = path.resolve(config.vod.path);
        // A restore drill (MEDIA_DRILL) records nothing and writes nothing, directories included.
        if (!require('../drill').enabled && !fs.existsSync(vodDir)) fs.mkdirSync(vodDir, { recursive: true });
    }

    isRecording(vodId) {
        return this.activeRecordings.has(Number(vodId));
    }

    activeCount() {
        return this.activeRecordings.size;
    }

    async _cleanupFailedVod(vodId, filePath) {
        if (!filePath || !fs.existsSync(filePath)) {
            try {
                await db.run('DELETE FROM vods WHERE id = ?', [vodId]);   // its object is marked deleted by the row-delete trigger
                console.log(`[VOD] Deleted stale failed VOD ${vodId}`);
            } catch (err) {
                console.warn(`[VOD] Failed to delete stale VOD ${vodId}:`, err.message);
            }
            return;
        }
        try {
            await require('../objects/model').withObject('vod', vodId, async () => await db.run(
                'UPDATE vods SET is_recording = 0, health_status = ?, health_issues_json = ?, quarantined_at = datetime(\'now\'), is_public = 0 WHERE id = ?',
                ['corrupt', JSON.stringify(['failed_recording_start']), vodId]
            ));
            console.log(`[VOD] Marked failed VOD ${vodId} as corrupt`);
        } catch (err) {
            console.warn(`[VOD] Failed to mark VOD ${vodId} as corrupt:`, err.message);
        }
    }

    _guardCanRecord(vod) {
        if (!vod) return { ok: false, error: 'VOD not found' };
        if (this.activeRecordings.has(vod.id)) return { ok: false, error: 'Already recording this VOD' };
        // Disk guardian: when the VOD volume is critically low, refuse to start
        // rather than risk filling the disk (which corrupts every active recording).
        if (this._diskState === 'critical') {
            return { ok: false, error: 'Disk critically low — recording refused' };
        }
        return { ok: true };
    }

    async _registerCommon(vod, proc, filePath, masterPath, extra = {}) {
        const recording = {
            vodId: vod.id,
            appId: vod.app_id,
            process: proc,
            filePath,
            masterFilePath: masterPath || null,
            startTime: Date.now(),
            remuxTimer: null,
            _expectedShutdown: false,
            ffmpegCorruptionWarnings: 0,
            _ffmpegCorrupted: false,
            ...extra,
        };

        // Periodic live-seeking remux: .seekable sidecar every 60s so DVR viewers
        // can seek into the growing recording; first pass at 30s for early DVR.
        recording.remuxTimer = setInterval(() => this._periodicRemux(vod.id), 60000);
        setTimeout(() => {
            if (this.activeRecordings.has(vod.id)) this._periodicRemux(vod.id);
        }, 30000);

        this.activeRecordings.set(vod.id, recording);
        // The row and its object in one transaction. ffmpeg is already running, so the row must say
        // so even if the object cannot be written with it: withObjectOrRow then writes the row alone
        // and re-projects after it (the finalize that follows re-projects every outcome as well).
        await require('../objects/model').withObjectOrRow('vod', vod.id, async () => {
            // The recorder knows an RTP broadcast has no video before any probe: store it once, so the public shape can
            // say so while the recording is still growing (the finalize probe confirms it).
            await db.run('UPDATE vods SET is_recording = 1, file_path = ?, audio_only = CASE WHEN ? THEN true ELSE audio_only END WHERE id = ?',
                [filePath, extra.audioOnly ? 1 : 0, vod.id]);
            if (masterPath) await db.run('UPDATE vods SET master_file_path = ? WHERE id = ?', [masterPath, vod.id]);
        });
        return recording;
    }

    _wireProcess(recording, label) {
        const { process: proc, vodId } = recording;

        proc.stderr?.on('data', (data) => {
            const line = data.toString();
            const rec = this.activeRecordings.get(vodId);
            _trackFfmpegDiagnostics(line, rec);
            // A lost RTP fragment is not an ffmpeg "Error": ffmpeg's H.264 depacketizer reassembles what arrived and
            // the muxer copies it, so the file gets a truncated access unit that browsers refuse to play (VODs
            // 6297/6298, 2026-11-10). Keep the loss visible in the log; the finalize decode check decides what the
            // recording needs. Counted, so a lossy stream cannot flood the journal.
            if (rec && /missed \d+ packets|dropping old packet|packet too late|invalid nal unit size|RTP: missed/i.test(line)) {
                rec.rtpLossWarnings = (rec.rtpLossWarnings || 0) + 1;
                if (rec.rtpLossWarnings === 1 || rec.rtpLossWarnings % 10 === 0) {
                    console.warn(`[VOD] vod ${vodId}: ${rec.rtpLossWarnings} incomplete RTP frame warning(s) — last: ${line.trim().slice(0, 160)}`);
                }
            }
            if (line.includes('Error') || line.includes('error')) {
                if (_isControlledFfmpegError(line, rec?._expectedShutdown)) return;
                console.error(`[VOD] FFmpeg error (${label}, vod ${vodId}):`, line.trim());
            }
        });

        proc.on('exit', (code, signal) => {
            console.log(`[VOD] FFmpeg exited for vod ${vodId} (${label}, code: ${code}, signal: ${signal})`);
            const rec = this.activeRecordings.get(vodId);
            const finalizeOpts = {
                startTimeMs: rec?.startTime,
                ffmpegCorrupted: rec?._ffmpegCorrupted || false,
            };
            this._teardown(vodId);
            // Let finalizeVod handle remux, probe, thumbnail and outcome event.
            // Short delay to ensure the file is fully flushed to disk.
            setTimeout(() => {
                require('./finalize').finalizeVod(vodId, finalizeOpts).catch(err => {
                    console.error(`[VOD] Finalization failed for vod ${vodId}:`, err.message);
                });
            }, 2000);
        });

        proc.on('error', (err) => {
            console.error(`[VOD] FFmpeg spawn error (${label}, vod ${vodId}):`, err.message);
            const rec = this.activeRecordings.get(vodId);
            const filePath = rec?.filePath;
            this._teardown(vodId);
            require('./finalize').finalizeVod(vodId, { startTimeMs: rec?.startTime }).catch(async () => {
                // Never bare-mark a failed recording as ready — that published
                // 0:00 ghosts. Quarantine it out of listings instead.
                // The live duration updates were wall-clock estimates: none of it is kept. Row and object together.
                try {
                    await require('../objects/model').withObject('vod', vodId, async () => await db.run(`UPDATE vods SET is_recording = 0, duration_seconds = 0, duration_source = 'unknown', health_status = 'needs_review',
                            health_issues_json = ?, quarantined_at = datetime('now'), is_public = 0 WHERE id = ?`,
                        [JSON.stringify(['finalize_failed']), vodId]));
                } catch (e) { console.warn(`[VOD] Failed to quarantine vod ${vodId} after a failed finalize:`, e.message); }
            });
            if (filePath && !fs.existsSync(filePath)) this._cleanupFailedVod(vodId, filePath);
        });
    }

    _teardown(vodId) {
        const rec = this.activeRecordings.get(vodId);
        if (!rec) return;
        if (rec._killTimer) { clearTimeout(rec._killTimer); rec._killTimer = null; }
        if (rec.remuxTimer) { clearInterval(rec.remuxTimer); rec.remuxTimer = null; }
        if (rec.sdpPath) { try { fs.unlinkSync(rec.sdpPath); } catch { /* */ } }
        if (rec.rtpVideoPort) releasePortPair(rec.rtpVideoPort);
        if (rec.rtpAudioPort) releasePortPair(rec.rtpAudioPort);
        for (const pull of rec.pulls || []) pull.stop();
        this.activeRecordings.delete(vodId);
    }

    /**
     * Run periodic live-seeking remux and update DB duration/file size.
     */
    async _periodicRemux(vodId) {
        const rec = this.activeRecordings.get(vodId);
        if (!rec || !rec.filePath || !fs.existsSync(rec.filePath)) return;

        const elapsed = Math.round((Date.now() - rec.startTime) / 1000);
        try {
            const stat = fs.statSync(rec.filePath);
            // Progress estimate: the row and its object's size/duration together, or neither (next pass retries).
            await require('../objects/model').withObject('vod', rec.vodId, async () => await db.run('UPDATE vods SET duration_seconds = ?, file_size = ? WHERE id = ?',
                [elapsed, stat.size, rec.vodId]));
        } catch {}

        // An MP4's DVR is its playlist (/v/:id/dvr.m3u8): with VOD_DVR_SNAPSHOT_MP4=0 it gets no copy at all.
        if (rec.filePath.endsWith('.mp4') && !config.vod.dvrSnapshotMp4) return;
        tools.remuxForLiveSeeking(rec.filePath).catch(() => {});
    }

    // ── RTMP ingest ──────────────────────────────────────────

    /**
     * Pull an RTMP URL into a fragmented MP4 via lossless stream-copy.
     * Exactly the predecessor's RTMP path — no re-encode, always real-time,
     * live-seekable, kill-tolerant, its own lossless master.
     */
    async startRtmp(vod, rtmpUrl) {
        const guard = this._guardCanRecord(vod);
        if (!guard.ok) return guard;
        // SSRF guard: ffmpeg connects only to an allow-listed RTMP server (config.rtmpPull.allow).
        const target = checkRtmpUrl(rtmpUrl);
        if (!target.ok) return { ok: false, error: target.error, status: 400 };

        const filename = `vod-${vod.app_id}-${vod.id}-${Date.now()}.mp4`;
        const filePath = path.resolve(config.vod.path, filename);

        const ffmpegArgs = [
            '-y',
            '-rw_timeout', '15000000',
            '-i', target.url,
            // ── Lossless stream-copy → fragmented MP4 ──
            // No re-encode (H.264/AAC pass straight through from the RTMP feed), so
            // this ALWAYS keeps real-time regardless of source resolution/bitrate.
            // Fragmented (frag_keyframe/empty_moov/default_base_moof) so the growing
            // file is seekable live for DVR and survives an abrupt kill without a
            // moov-atom rewrite.
            '-c', 'copy',
            '-fflags', '+genpts',
            '-max_muxing_queue_size', '1024',
            ...fmp4MuxArgs(wantsTimeline(vod)),
            filePath,
        ];

        let proc;
        try {
            proc = spawn('ffmpeg', ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (err) {
            return { ok: false, error: `ffmpeg spawn failed: ${err.message}` };
        }

        // Listeners first, then the row: _registerCommon puts the recording in the map before its first await,
        // so ffmpeg's exit is caught even if it comes while the row is being written. (Unawaited, this left every
        // recording "in progress" forever after ffmpeg ended, and nothing finalized it.)
        const persisted = this._registerCommon(vod, proc, filePath, null, { protocol: 'rtmp' });
        this._wireProcess(this.activeRecordings.get(vod.id), 'rtmp');
        await persisted;

        console.log(`[VOD] Recording started: vod ${vod.id} to ${filename} (rtmp pull)`);
        return { ok: true, filePath };
    }

    // ── MPEG-TS pull (JSMPEG) ────────────────────────────────

    /**
     * Pull an MPEG-TS stream (Live's JSMPEG relay: MPEG-1 video + MP2 audio) into a fragmented MP4. MPEG-1 cannot be
     * copied into anything a browser plays, so the picture is encoded to H.264 and the sound to AAC. `audioUrl` is a
     * second source carrying the sound alone; without it the sound comes from `url`. A source with no picture
     * records sound alone (finalize's probe marks it audio_only). The recording ends when `url` ends.
     */
    async startMpegts(vod, url, audioUrl) {
        const guard = this._guardCanRecord(vod);
        if (!guard.ok) return guard;
        const target = checkMpegtsUrl(url);
        if (!target.ok) return { ok: false, error: target.error, status: 400 };
        const audioTarget = audioUrl != null && audioUrl !== '' ? checkMpegtsUrl(audioUrl, undefined, 'audio_url') : null;
        if (audioTarget && !audioTarget.ok) return { ok: false, error: audioTarget.error, status: 400 };

        const filename = `vod-${vod.app_id}-${vod.id}-${Date.now()}.mp4`;
        const filePath = path.resolve(config.vod.path, filename);
        // ffmpeg reads pipes only: it never sees the URL (or the stream key in its path) and cannot open another.
        const input = (fd) => ['-thread_queue_size', '1024', '-fflags', '+genpts+discardcorrupt', '-protocol_whitelist', 'pipe', '-f', 'mpegts', '-i', `pipe:${fd}`];
        const ffmpegArgs = [
            '-y', '-nostdin',
            ...input(0),
            ...(audioTarget ? input(3) : []),
            '-map', '0:v:0?', '-map', audioTarget ? '1:a:0?' : '0:a:0?',
            // Even dimensions for yuv420p, a keyframe every 2 s (a source that joins mid-GOP starts at its next keyframe).
            '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
            '-force_key_frames', 'expr:gte(t,n_forced*2)',
            '-c:a', 'aac', '-b:a', '128k',
            '-max_muxing_queue_size', '1024',
            ...fmp4MuxArgs(wantsTimeline(vod)),
            filePath,
        ];

        let proc;
        try {
            proc = spawn('ffmpeg', ffmpegArgs, { stdio: audioTarget ? ['pipe', 'ignore', 'pipe', 'pipe'] : ['pipe', 'ignore', 'pipe'] });
        } catch (err) {
            return { ok: false, error: `ffmpeg spawn failed: ${err.message}` };
        }

        const persisted = this._registerCommon(vod, proc, filePath, null, { protocol: 'mpegts', pulls: [] });
        const rec = this.activeRecordings.get(vod.id);
        this._wireProcess(rec, 'mpegts');   // before the row write (see startRtmp)
        const label = `vod ${vod.id}`;
        if (proc.stdin) {
            // The picture's source ending ends the recording: the sound's source is stopped with it.
            rec.pulls.push(_pullMpegts(target, proc.stdin, label, () => { for (const p of rec.pulls) p.stop(); }));
            if (audioTarget && proc.stdio && proc.stdio[3]) rec.pulls.push(_pullMpegts(audioTarget, proc.stdio[3], `${label} (audio)`));
        }
        await persisted;

        console.log(`[VOD] Recording started: vod ${vod.id} to ${filename} (mpeg-ts pull from ${target.host}:${target.port}${audioTarget ? `, audio from ${audioTarget.host}:${audioTarget.port}` : ''})`);
        return { ok: true, filePath };
    }

    // ── RTP ingest ───────────────────────────────────────────

    /**
     * Allocate ports, write SDP, start ffmpeg listening for RTP.
     * @param {object} vod       vods row
     * @param {object} video     { payloadType, codec, clockRate, ssrc?, parameters?, rtcpFeedback? }
     * @param {object} [audio]   same shape (codec e.g. 'opus')
     * @returns {ok, videoPort, audioPort} — caller points PlainRtpTransports at 127.0.0.1
     */
    async startRtp(vod, video, audio) {
        const guard = this._guardCanRecord(vod);
        if (!guard.ok) return guard;
        // A browser broadcast with no camera sends only audio (stream 2827, 2026-10-30: moosely's stream had no VOD at
        // all because this refused it). Audio alone records to an Opus WebM; the thumbnail, preview and rendition jobs
        // already answer an audio-only source with a permanent `no_video`.
        const hasVideo = Boolean(video && video.payloadType != null && video.codec);
        const hasAudio = Boolean(audio && audio.payloadType != null);
        if (!hasVideo && !hasAudio) {
            return { ok: false, error: 'video { payloadType, codec, clockRate } or audio { payloadType, codec, clockRate } required' };
        }
        if (!hasVideo) video = null;

        const videoPort = hasVideo ? allocatePortPair() : null;
        if (hasVideo && videoPort == null) return { ok: false, error: 'RTP port pool exhausted' };
        const videoRtcpPort = videoPort ? videoPort + 1 : null;
        let audioPort = null;
        let audioRtcpPort = null;
        if (audio && audio.payloadType != null) {
            audioPort = allocatePortPair();
            if (audioPort == null) {
                releasePortPair(videoPort);
                return { ok: false, error: 'RTP port pool exhausted' };
            }
            audioRtcpPort = audioPort + 1;
        }

        const sdpContent = buildRtpSdp(video, audioPort ? audio : null, videoPort, videoRtcpPort, audioPort, audioRtcpPort);
        const sdpPath = path.join(os.tmpdir(), `openvibe-media-vod-${vod.id}-${Date.now()}.sdp`);
        try {
            fs.writeFileSync(sdpPath, sdpContent, 'utf8');
        } catch (err) {
            releasePortPair(videoPort);
            releasePortPair(audioPort);
            return { ok: false, error: `SDP write failed: ${err.message}` };
        }

        const ffmpegArgs = [
            '-y',
            '-use_wallclock_as_timestamps', '1',
            '-protocol_whitelist', 'file,rtp,udp',
            '-thread_queue_size', '2048',
            '-analyzeduration', '10000000',
            '-probesize', '5000000',
            '-avoid_negative_ts', 'make_zero',
            // Don't honor any rotation display-matrix the source may (mis)send
            // mid-stream — that flipped VODs 90° partway through.
            '-noautorotate',
            '-i', sdpPath,
            '-fflags', '+genpts+discardcorrupt+nobuffer+igndts',
            '-err_detect', 'ignore_err',
        ];

        // ── Codec-passthrough recording (no decode → no re-encode) ──────────
        // Copying the bitstream straight through (exactly like the proven RTMP
        // path) removes the decode entirely: zero re-encode CPU, no rotation/
        // shear/melt (there is no decode to desync), no separate .master.mkv
        // (the copied file IS lossless), kill-tolerant fragmented output.
        // Mapping: H.264 → fragmented .mp4 (video copy, audio → AAC for universal
        // browser support since Opus-in-MP4 is patchy); VP8/VP9 → .webm (video +
        // Opus copied, both native to WebM). Anything exotic falls back to the
        // legacy libvpx re-encode (+ lossless master when H.264/Opus).
        const vCodec = String((video && video.codec) || '').toLowerCase();
        const isH264 = vCodec.includes('h264');
        const isVpx = vCodec.includes('vp8') || vCodec.includes('vp9');
        const passthrough = isH264 || isVpx;
        const audioOnly = !video;

        const ext = isH264 ? '.mp4' : '.webm';
        const filename = `vod-${vod.app_id}-${vod.id}-${Date.now()}${ext}`;
        const filePath = path.resolve(config.vod.path, filename);
        let masterPath = null;

        const normalizeVod = process.env.VOD_NO_NORMALIZE !== '1';
        const VOD_SCALE_VF = 'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1';

        if (audioOnly) {
            // Audio only: Opus copied into WebM as it arrives; another codec is encoded to Opus.
            const aCodec = String((audio && audio.codec) || '').toLowerCase();
            ffmpegArgs.push('-map', '0:a:0', ...(aCodec.includes('opus') ? ['-c:a', 'copy'] : ['-c:a', 'libopus', '-b:a', '128k']), '-f', 'webm', filePath);
        } else if (passthrough) {
            ffmpegArgs.push('-map', '0:v:0', '-c:v', 'copy');
            if (audioPort) {
                ffmpegArgs.push('-map', '0:a?');
                if (isH264) {
                    ffmpegArgs.push('-c:a', 'aac', '-b:a', '160k');   // Opus → AAC (cheap, audio-only)
                } else {
                    ffmpegArgs.push('-c:a', 'copy');                  // Opus is native to WebM
                }
            } else {
                ffmpegArgs.push('-an');
            }
            if (isH264) {
                // Fragmented MP4: seekable while still growing (live DVR) and it
                // survives an abrupt kill without a moov rewrite — same rationale
                // as the RTMP path, which is why neither needs a lossless master.
                ffmpegArgs.push('-max_muxing_queue_size', '1024',
                    ...fmp4MuxArgs(wantsTimeline(vod)), filePath);
            } else {
                ffmpegArgs.push('-f', 'webm', filePath);
            }
        } else {
            // ── Legacy fallback: decode + re-encode to VP8/WebM, with a lossless
            //    stream-copy .master.mkv alongside (recovery fallback) unless the
            //    disk is under pressure. H.264/VP8/VP9 never reach this branch —
            //    they passthrough above — so this only handles exotic codecs.
            masterPath = this._diskState === 'ok' ? filePath.replace(/\.webm$/, '.master.mkv') : null;
            const libvpxVideo = [
                ...(normalizeVod ? ['-vf', VOD_SCALE_VF] : []),
                '-c:v', 'libvpx',
                '-b:v', '2000k',
                '-crf', '18',
                '-deadline', 'realtime',
                '-cpu-used', '4',
                // Keyframe every 2s → seekable WebM
                '-force_key_frames', 'expr:gte(t,n_forced*2)',
                '-g', '240',
            ];
            if (masterPath) {
                ffmpegArgs.push('-map', '0', '-c:v', 'copy', '-c:a', 'copy', '-f', 'matroska', masterPath, '-map', '0', ...libvpxVideo);
            } else {
                ffmpegArgs.push(...libvpxVideo);
            }
            if (audioPort) {
                ffmpegArgs.push('-c:a', 'libopus', '-b:a', '128k', '-application', 'audio');
            } else {
                ffmpegArgs.push('-an');
            }
            ffmpegArgs.push('-f', 'webm', filePath);
        }

        let proc;
        try {
            proc = spawn('ffmpeg', ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (err) {
            try { fs.unlinkSync(sdpPath); } catch { /* */ }
            releasePortPair(videoPort);
            releasePortPair(audioPort);
            return { ok: false, error: `ffmpeg spawn failed: ${err.message}` };
        }

        const persisted = this._registerCommon(vod, proc, filePath, masterPath, {
            protocol: 'rtp',
            audioOnly,
            sdpPath,
            rtpVideoPort: videoPort,
            rtpAudioPort: audioPort,
        });
        this._wireProcess(this.activeRecordings.get(vod.id), 'rtp');   // before the row write (see startRtmp)
        await persisted;

        const recMode = audioOnly ? 'audio only, Opus webm' : passthrough ? `passthrough ${isH264 ? 'H.264 in mp4' : 'VP8/9 in webm'} copy` : 'libvpx re-encode';
        console.log(`[VOD] RTP recording started: vod ${vod.id} to ${filename} [${recMode}] (${videoPort ? `video:${videoPort}` : 'no video'}${audioPort ? ` audio:${audioPort}` : ''})`);
        return { ok: true, videoPort, audioPort, filePath };
    }

    /**
     * Gracefully stop recording a VOD.
     * FFmpeg SIGINT triggers trailer write → exit handler → finalizeVod.
     */
    stopRecording(vodId) {
        vodId = Number(vodId);
        const recording = this.activeRecordings.get(vodId);
        if (!recording) return false;

        console.log(`[VOD] Stopping recording for vod ${vodId}`);
        recording._expectedShutdown = true;

        if (recording.remuxTimer) {
            clearInterval(recording.remuxTimer);
            recording.remuxTimer = null;
        }

        if (!recording.process) {
            this._teardown(vodId);
            this._cleanupFailedVod(vodId, recording.filePath);
            return true;
        }

        // An MPEG-TS pull's sources close when ffmpeg exits (_teardown). Should a stalled source keep ffmpeg waiting
        // on its pipe, they are closed after a few seconds: the end of its input lets it finish. (Closing them at once
        // cuts the last frame in half.)
        if (recording.pulls) setTimeout(() => { for (const pull of recording.pulls) pull.stop(); }, 5000).unref();
        try {
            // SIGINT lets FFmpeg write cues/trailer for seekability
            recording.process.kill('SIGINT');
        } catch {
            try { recording.process.kill('SIGTERM'); } catch { /* ignore */ }
        }

        // Safety net: force-kill only if FFmpeg is REALLY stuck. Force-killing too
        // early truncates the file and produces short/unseekable VODs.
        recording._killTimer = setTimeout(() => {
            try {
                if (recording.process && !recording.process.killed) {
                    console.warn(`[VOD] FFmpeg didn't exit within grace for vod ${vodId} — force-killing (VOD may be truncated)`);
                    recording.process.kill('SIGKILL');
                }
            } catch { /* ignore */ }
        }, STOP_GRACE_MS);
        return true;
    }

    /**
     * Disk guardian: sample free space on the VOD volume. Under 'critical' no
     * new recordings start (existing ones keep running); under VOD_DISK_STOP_GB the
     * largest running one is stopped too (_stopLargestForDisk). Called on an interval.
     */
    checkDisk() {
        let free = 0;
        try { free = this._freeBytes(); } catch { return; }
        if (!free) return;
        const prev = this._diskState;
        const state = free < DISK_CRIT_BYTES ? 'critical' : free < DISK_WARN_BYTES ? 'warning' : 'ok';
        this._diskState = state;
        if (state !== prev) {
            const gb = (free / 1024 / 1024 / 1024).toFixed(1);
            if (state === 'ok') console.log(`[VOD] Disk recovered — ${gb}GB free (recordings back to normal)`);
            else console.warn(`[VOD] Disk ${state.toUpperCase()} — only ${gb}GB free on the VOD volume`);
        }
        if (state === 'ok') return;
        if (free < DISK_STOP_BYTES) this._stopLargestForDisk(free);

        // Under pressure: nudge the storage sweep to offload cold VODs.
        try { const vs = require('./vod-storage'); if (typeof vs.runSweep === 'function') vs.runSweep().catch(() => {}); } catch { /* */ }
    }

    /** Free bytes on the VOD volume. */
    _freeBytes() {
        return require('./vod-storage').diskUsage(config.vod.path).available || 0;
    }

    /**
     * The last resort under VOD_DISK_STOP_GB free (default 3): stop the largest running recording, one per check.
     * Under 'critical' only new recordings are refused, and running ones keep writing: on 2026-10-23 two long
     * streams and their DVR copies grew the disk about 5 GB an hour. Unchecked, that fills the disk, and PostgreSQL
     * and every service on the host stop with it. The stopped recording finalizes as usual (its remux is skipped
     * when there is no room for the copy) and the storage sweep can then move it. → the vod id stopped, or null.
     */
    _stopLargestForDisk(free) {
        let pick = null;
        for (const [vodId, rec] of this.activeRecordings) {
            if (rec._expectedShutdown) continue;
            let size = 0;
            try { size = fs.statSync(rec.filePath).size; } catch { /* nothing written yet */ }
            if (!pick || size > pick.size) pick = { vodId, size };
        }
        if (!pick) return null;
        const gb = (n) => Number((n / 1024 / 1024 / 1024).toFixed(1));
        console.error(`[VOD] Disk at ${gb(free)} GB free (under VOD_DISK_STOP_GB): stopping the largest recording, vod ${pick.vodId} (${gb(pick.size)} GB), so the disk does not fill`);
        try {
            const vs = require('./vod-storage');
            if (typeof vs.emitStorageEvent === 'function') vs.emitStorageEvent('storage.alert', 'recording_stopped_disk', { vod_id: pick.vodId, free_gb: gb(free), size_gb: gb(pick.size) }).catch(() => {});
        } catch { /* the stop matters more than the alert */ }
        this.stopRecording(pick.vodId);
        return pick.vodId;
    }

    /** Stop all active recordings (for graceful shutdown). */
    stopAll() {
        for (const [vodId] of this.activeRecordings) {
            this.stopRecording(vodId);
        }
    }
}

module.exports = new StreamRecorder();
module.exports.buildRtpSdp = buildRtpSdp;
module.exports.checkRtmpUrl = checkRtmpUrl;
module.exports.checkMpegtsUrl = checkMpegtsUrl;
