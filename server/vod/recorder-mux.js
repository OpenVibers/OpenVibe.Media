'use strict';

function wantsTimeline(vod, env = process.env) {
    if (env.MEDIA_TIMELINE_ENABLED !== '1' || !vod || vod.app_id !== 'live' || !Number.isSafeInteger(Number(vod.stream_id))
        || Number(vod.stream_id) <= 0 || !vod.object_id || vod.clips_only) return false;
    try {
        const raw = vod.meta_json ?? vod.meta;
        const meta = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return meta?.timeline_v1_requested === true;
    } catch { return false; }
}

function fmp4MuxArgs(enabled = false) {
    return ['-movflags', '+frag_keyframe+empty_moov+default_base_moof' + (enabled ? '+cmaf' : ''),
        ...(enabled ? ['-frag_duration', '1000000', '-flush_packets', '1'] : []), '-f', 'mp4'];
}

module.exports = { wantsTimeline, fmp4MuxArgs };
