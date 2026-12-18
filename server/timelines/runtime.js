'use strict';

const { createStore } = require('./store');
const { Publisher } = require('./publisher');
const { Ring } = require('./ring');
const { FrameCache } = require('./frames');
const { createTimelineService } = require('./service');
const { createRoutes } = require('./routes');
const { createDefaultUtcClipService } = require('../clip/utc-routes');

function createRuntime({ config, recorder, enabled = process.env.MEDIA_TIMELINE_ENABLED === '1',
    framesEnabled = process.env.MEDIA_TIMELINE_FRAMES_ENABLED === '1' }) {
    const cfg = { enabled, publicUrl: config.publicUrl, vodRoot: config.vod.path };
    const store = createStore();
    const ring = new Ring({ root: process.env.MEDIA_TIMELINE_RAM_PATH || '/dev/shm/openvibe-media/timeline' });
    const frames = enabled && framesEnabled ? new FrameCache() : null;
    const publisher = new Publisher({ config: cfg, store, recorder, ring, frames });
    const service = createTimelineService({ config: cfg, publisher, store, frames, previews: (object) => require('./storyboard').spritePreview(object, cfg.publicUrl) });
    const clip = enabled && createDefaultUtcClipService(service);
    if (clip) require('../jobs/queue').register('clip.utc', clip.jobSpec);
    return { publisher, service, routes: createRoutes({ service, clip }) };
}
module.exports = { createRuntime };
