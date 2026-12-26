/**
 * OpenVibe.Media — the job types the worker runs (docs/object-model.md#jobs).
 *
 *   thumbnail.regenerate   light   the thumbnail (re)generation the v1 thumbnail route used to do inline
 *   invariant.scan         light   the size-invariant validator: proposes object.split / object.remux
 *   tiering.oversize.scan  light   proposes object.split / object.remux for objects in demand over promoteMaxSizeMb
 *   object.split           heavy   stream-copy parts of a large vod/clip as new private objects
 *   object.remux           heavy   a stream-copy remux of a vod/clip as a new private object
 *   object.waveform        heavy   the audio waveform (PNG) of a vod/clip as the source's `waveform` variant
 *   object.sprite          heavy   a seek-preview sprite sheet (JPEG, layout in its metadata) as the `sprite` variant
 *   object.frames          heavy   the frames at given seconds, full size, as one JPEG sheet (the `frames` variant)
 *   preview.make          light   the 6 s muted hover preview (MP4 H.264 + WebM, 320 px) of a vod/clip
 *   object.cmaf            heavy   the source as CMAF/HLS segments on its own keyframes, indexed in media_timeline (MEDIA_HLS_ENABLED)
 *   object.pack            heavy   a timeline's durable segments packed into ~60 s chunk objects (byte ranges; MEDIA_HLS_ENABLED)
 *   rendition.create       heavy   an on-demand 720p H.264/AAC rendition of a media object, indexed in media_timeline (MEDIA_HLS_ENABLED + MEDIA_RENDITIONS)
 *   vod.finalize           finalize  finalize a recording whose finalize failed or never ran (orphans), with backoff
 *   clip.cut               clips   cut (or re-cut) a clip row from its VOD; retries with backoff (server/vod/clip-jobs.js)
 *   vod.duration.reconcile heavy   stored VOD durations vs a measurement of the real file (local or B2/R2), one batch
 *   object.hash            light   sha256 of local copies with no content hash yet, one bounded batch (or one object)
 *   storage.orphans.scan   light   the storage orphan report, service-wide (report only; never deletes)
 *   storage.move.cleanup   light   the alert for placement moves whose delete keeps failing (3+ failed decisions), service-wide
 *   attachment.playback    playback the web copy of a video attachment no browser can play (the composer's video)
 *   sound.render           sound   a sound recipe (cut, join, fade, loudness) rendered to one audio format (server/sounds/, docs/sounds.md)
 */
'use strict';

const queue = require('./queue');

queue.register('thumbnail.regenerate', require('./thumbnail').spec);
queue.register('invariant.scan', require('./invariant-scan').spec);
queue.register('tiering.oversize.scan', require('./oversize-scan').spec);
queue.register('object.split', require('./derive').split);
queue.register('object.remux', require('./derive').remux);
queue.register('object.waveform', require('./previews').waveform);
queue.register('object.sprite', require('./previews').sprite);
queue.register('object.frames', require('./previews').frames);
queue.register('preview.make', require('./preview').spec);
queue.register('object.cmaf', require('./cmaf').spec);
queue.register('object.pack', require('./pack').spec);
queue.register('object.startup-tier', require('./startup-tier').spec);
queue.register('storage.startup.cleanup', require('./startup-tier').cleanup);
queue.register('rendition.create', require('./rendition').spec);
queue.register('vod.finalize', require('./vod-finalize').spec);
queue.register('clip.cut', require('../vod/clip-jobs').spec);
queue.register('vod.duration.reconcile', require('./duration-reconcile').spec);
queue.register('object.hash', require('./content-hash').spec);
queue.register('storage.orphans.scan', require('./storage-orphans').spec);
queue.register('storage.move.cleanup', require('./move-cleanup').spec);
queue.register('storage.recordings.cleanup', require('./recording-cleanup').spec);
queue.register('attachment.playback', require('./attachment-playback').spec);
queue.register('sound.render', require('./sound-render').spec);

module.exports = { names: () => queue.typeNames() };
