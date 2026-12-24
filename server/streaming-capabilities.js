'use strict';

/**
 * Public streaming capability discovery for OpenVibe.Media (Streaming Core order step 8): what this server
 * serves, in the streaming.capabilities@1 shape. It is anonymous metadata only: no stream key, per-object
 * offer or access grant. Media serves direct MP4/file playback and DVR playlists of public/unlisted in-progress
 * recordings always, and HLS playlists when MEDIA_HLS_ENABLED is on. With HLS on, incompatible sources may be
 * transcoded to H.264/AAC when CMAF source transcoding (MEDIA_CMAF_TRANSCODE) or on-demand renditions
 * (MEDIA_RENDITIONS) are enabled. Its RTMP pull and uploads are recording inputs, not public streaming ingest.
 */
const PATH = '/api/v1/streaming/capabilities';
const REF = 'streaming.capabilities@1';
const OPTIONS_HEADERS = new Set(['accept', 'content-type']);
const OPTIONS_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Media's viewer surface capabilities from its runtime config, not claims about any single object's codecs. */
function capabilities(config) {
    const hlsOn = Boolean(config && config.hls && config.hls.enabled === true);
    const renditionsOn = hlsOn && Boolean(config && config.hls && config.hls.renditions === true);
    const transcodeOn = hlsOn && (Boolean(config && config.hls && config.hls.transcode === true) || renditionsOn);
    const egress = [{ tech: 'mp4', latency_class: 'standard', enabled: true }];
    if (hlsOn) egress.push({ tech: 'hls', latency_class: 'standard', enabled: true });
    // DVR playlists of public/unlisted recordings in progress do not need object HLS; they are always served.
    egress.push({ tech: 'dvr', latency_class: 'standard', enabled: true });
    return {
        service: 'media',
        ingest: [],
        egress,
        transcode: { allowed: transcodeOn, targets: transcodeOn ? ['h264', 'aac'] : [] },
    };
}

function contractRegistry(contracts) {
    try {
        const entry = contracts.resolve(REF);
        return entry && entry.id === 'streaming.capabilities' && /^1\./.test(entry.version) &&
            typeof contracts.validate === 'function' ? contracts : null;
    } catch { return null; }
}

function addPublicHeaders(res) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
}

/** Mount GET/HEAD/OPTIONS on the exact public resource before the credentialed API and page routes. */
function mountPublicCapabilities(app, { config, contracts = require('openvibe-contracts') }) {
    const registry = contractRegistry(contracts);
    const exact = (req, res, next, run) => req.path === PATH ? run() : next();
    function get(req, res, next) {
        return exact(req, res, next, () => {
            addPublicHeaders(res);
            const unavailable = () => res.set('Cache-Control', 'no-store').status(503)
                .json({ error: 'Streaming capabilities unavailable' });
            try {
                if (!registry) return unavailable();
                const doc = capabilities(config);
                if (registry.validate(REF, doc).valid !== true) return unavailable();
                return res.set('Cache-Control', 'public, max-age=60, must-revalidate').json(doc);
            } catch { return unavailable(); }
        });
    }
    app.route(PATH).get(get).options((req, res, next) => exact(req, res, next, () => {
        res.set('Cache-Control', 'no-store');
        const method = req.get('Access-Control-Request-Method');
        const headers = String(req.get('Access-Control-Request-Headers') || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
        if ((method && !OPTIONS_METHODS.has(method)) || headers.some((h) => !OPTIONS_HEADERS.has(h))) {
            return res.status(403).end();
        }
        addPublicHeaders(res);
        return res.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
            .set('Access-Control-Allow-Headers', 'Accept, Content-Type').status(204).end();
    }));
}

module.exports = { PATH, REF, capabilities, mountPublicCapabilities };
