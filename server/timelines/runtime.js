'use strict';

const { createStore } = require('./store');
const { Publisher } = require('./publisher');
const { Ring } = require('./ring');
const { createTimelineService } = require('./service');
const { createRoutes } = require('./routes');
const { createDefaultUtcClipService } = require('../clip/utc-routes');

function createRuntime({ config, recorder, enabled = process.env.MEDIA_TIMELINE_ENABLED === '1' }) {
    const cfg = { enabled, publicUrl: config.publicUrl, vodRoot: config.vod.path };
    const store = createStore();
    const ring = new Ring({ root: process.env.MEDIA_TIMELINE_RAM_PATH || '/dev/shm/openvibe-media/timeline' });
    const publisher = new Publisher({ config: cfg, store, recorder, ring });
    const service = createTimelineService({ config: cfg, publisher, store, previews: (object) => require('./storyboard').spritePreview(object, cfg.publicUrl) });
    const clip = enabled ? createDefaultUtcClipService(service) : null;
    if (clip) require('../jobs/queue').register('clip.utc', clip.jobSpec);
    return { publisher, service, clip, routes: createRoutes({ service, clip, enabled, sprites: require('./sprite-frames') }) };
}
module.exports = { createRuntime };
