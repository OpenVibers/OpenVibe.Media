# Changelog

## Unreleased

- **A site can ask whether a photo or clip is its person's own and open to people with the link (2027-01-02).**
  `POST /internal/objects/lookup`, loopback and a service token with its own grant `media.object.lookup`, for
  OpenVibe.Tours' trip diary: up to 100 refs, each naming its person. An item answers `found: true` with its type,
  that person and `public`/`link` only when it is theirs and the public routes would open it; anything else is
  `found: false` and nothing more. GET `/o/:id`, `/v` and `/c` now read the same rules from one place
  (`server/public/read-rules.js`). `test/object-lookup.test.js`.
- **The service an object belongs to can open or close it (2027-01-02).** `PUT /api/v2/:app/objects/:id/visibility`
  with `{ visibility }`, so Blog can make a draft's files public when the post is published and private again when it
  is taken back. Only the tenant's own key, its project's app token or `svc:<app>`; opening meets the upload rules, a
  review's closing stands and a picture is reviewed first; a closed object is 404 at `/o/:id` at once and purged from
  Cloudflare's cache (`/o/<id>` is now purged with an item's other addresses too). One `media.object.visibility_changed`
  a change. `test/object-visibility.test.js`.
- **Search hears about a private, renamed or deleted video or clip at once (2026-12-31).** `PUT` and `DELETE
  /api/v1/:app/vods/:id` and `/clips/:id` now queue the page's new Search document, or its
  `media.index_document.deleted` tombstone, before they answer, instead of at the next 10-minute sync. The same holds
  for the clips a VOD delete takes with it, for the other parts of a recording that follow a change to one part, for
  the videos admin storage's bulk delete removes, for a deleted account's videos and clips, and for a clip the app
  marks machine-made (never indexed). The share sheet's own Search sync never ran (it called a missing database helper) and works now too. Two syncs of one
  page take turns under a lock and decide from the row as it is then, so an older document never follows a tombstone.
  A Search sync that fails leaves the change done; the next sync catches up.

- **A VOD made private or unlisted takes its clips along (2026-12-31).** Until now only clips cut in recording time
  followed a recording's later change (#960). A clip of a one-part VOD stayed public after its owner made the VOD
  private, through Live's unpublish, its bulk actions, its agent-stream narrowing or the share sheet. Its watch page and
  bytes kept playing that footage. Every change that names a VOD's visibility (`PUT /vods/:id`, the share sheet, through
  `recordings.syncPart`) now lowers each clip whose `vod_id` is that VOD, or another part of its recording, to the VOD's
  visibility: the row, its object (`media.object.visibility_changed`) and its share row, then new picture names for one
  made private (`server/vod/vod-clip-caps.js`). It never raises: made public again, the clips stay as they are. A
  lowering that fails answers 500 and changes no clip, so the app's retry of the same change lowers them. On the share
  sheet the VOD's own clips are lowered in the sheet's transaction, so a failure there fails the save and saving again
  lowers them (the same audience saved again after a logged failure changed nothing). A part that joins a private
  recording (`setParts`, the boot sweep in `recording-part-caps.js`) takes its own clips along too. A clip made while its
  VOD is made private is capped under the VOD's lock and registered with its share row in the same transaction
  (`clips-routes.js`), so it is never born public nor registered public under a private VOD. Each clip lowered this way
  leaves Search as soon as the change commits, as the clips a recording lowers do (`search-documents.syncNow`). Clips
  of VODs made private before this release are left as they are.

- **Live's stream cards can tell a black recording too (2026-12-31).** `GET /vods/latest-thumbs` now carries
  `picture_dark` beside `audio_only` for each stream's newest public recording, said exactly as the VOD answer says it:
  true only while the row is marked and its picture is still the judged black frame. Rows made before migration `0054`
  and pictures written since read false; a failed lookup is still a 500. The field is new, so older readers ignore it.

- **New recordings get their hover pictures here while the work machine is away (2026-12-30).** The poster was
  already made here at finalize; the hover pictures waited in the heavy lane for the machine. While no machine takes a
  job and the host's headroom says run, this server now makes the hover pictures of new public and unlisted
  recordings (newest first, up to 8 h long) itself: one at a time, `ionice -c 3 nice -n 19`, one thread, key frames
  only, at most a quarter of one core on average. It stops at once on defer or when a machine is back, and puts the job
  back as it was with no half work kept; a job made here is never made again. `MEDIA_STAND_IN_PICTURES` (on),
  `_MAX_HOURS` (8; 0 = none here), `_CPU_SHARE` (0.25). It looks at the recording again while it runs (made private
  or deleted: put back), ends a hung run at the type's 3 h deadline, keeps sheets it already adopted when it is stopped
  while adopting, honours an owner's cancel that comes while a run fails or is put back (decided under the job's row lock, also for the
  worker's own retries), takes nothing once the service stops, reads only a file that is really on this disk (a stale
  local row is left to the machine), and reads the queue in pages. Measured: a 20-hour 28.7 GB recording would cost about 280 CPU-s and 19 GB
  read (its index at every seek), so it waits for the machine.

- **A work machine that is away is said once (2026-12-30).** On 12-30 the machine that takes Media's heavy jobs was off
  the network from 13:11; fifty jobs filled the heavy lane and every sweep and every new recording asked again, once per
  item. Media now notices it from `media_jobs`: a tenant's heavy lane is full, or a heavy job has been due for 10 min
  and no machine took one. One log line per change (`[Jobs] work machine away since …`, `… back after N min`),
  `/api/ready` lists `work_machine` as degraded with "work machine away since …", the system's own queueing asks nothing
  for a full tenant, the enrichment sweeps wait while no machine takes a job, and it looks again every 3 min. This
  server's own holds (a recording's hour, the host's headroom saying defer, asked before "away" is said) are not
  "away", and a job a machine started and put back for a retry counts as taken, also once its owner cancels it
  (migration 0077 adds `media_jobs.worked_at`, written only by the machine's own claims and results). When the machine comes back it takes
  what somebody opened first (oldest first), then the newest public recordings (their cut and sizes before their hover pictures), the
  old backfill last; the system's jobs of a deleted item and the hover pictures of a private recording leave the queue,
  said in one line. A master playlist fetch no longer logs a refused startup-tier move per fetch while the lane is
  full. No setting; one expand migration; nothing needs a quick deploy, and Media restarts only when nobody streams.

- **Popular recordings are copied to R2 again (2026-12-30).** Since #935 every copy to R2 sent `x-amz-checksum-sha256`
  on each UploadPart, and R2 answered 501 "Header 'x-amz-checksum-sha256' with value '…' not implemented" (358 times
  on 12-28, 0 promoted). R2 lists SHA-256 as a composite checksum only, and UploadPart's only checksum header is
  Content-MD5. Copies now send what they sent before #935, and are proved by R2's ETag against the MD5s Media
  computes over the bytes it sends, every part's too, plus the size. The receipt names its kind (`md5:…` or
  `md5:…-N`). Before reading from B2, a copy sends R2 a 5 MiB two-part probe, so a refused try now costs 0 B2 bytes
  (it cost about 197 MiB before). A refused recording waits 6 h, three same refusals in a row stop the round, and
  `/api/ready` marks `fast_copies` degraded ("fast copies: refused by the store"). A probe whose proof fails (a size
  short, a part's ETag) counts as a refusal like the 501, and so does any copy whose proof fails after R2 took it (a
  wrong ETag, or a HEAD that shows the copy short or not at all): it
  voids the probe's pass, from B2 or from a local file alike. Recordings waiting out a refusal no longer fill the
  sweep's limit, so the other popular ones are still tried.

- **Media answers at once, also while a long recording is finished (2026-12-30).** On 12-30 /api/ready went unanswered
  three times after a 20-hour recording (28.7 GB) was finished; `SELECT 1` took 5,136 ms on an idle database. A finished
  job's work directory (a 20-hour cut is tens of thousands of segments) was removed with `rmSync`, and the hourly sweep
  walked and removed leftovers with `readdirSync`/`statSync`/`rmSync`: on a filled copy that held the event loop 920 ms
  for 36,000 small files, more for real segment sizes on a busy disk. The directory is now renamed aside at once and
  removed off the loop 64 entries at a time; the sweep is async too. The preview, thumbnail and enrichment backfills
  stop at the first "queue is full" and take that item first next run, and the lazy HLS queue asks a full tenant
  nothing until the refusal's retry-after has passed (it was one refusal per item, a burst in one minute). /api/ready's
  details carry `event_loop`: the longest pause of the last minute and the work that ran; a pause of a second or more
  is logged with the jobs and sweeps it fell in. A job's room check (`checkRoom`, and `segments.checkDisk` for
  object.cmaf, rendition.create and the clip cut) that comes up short while such a removal is under way waits for it
  (at most a minute) and measures again, as rmSync had freed the bytes before the next job started. An aside directory
  that cannot be removed is warned about by the sweep and listed by the storage orphan report an hour after it last
  changed. The loop's pauses are trimmed to the last minute as they are recorded, not only when /api/ready is read.
  Nothing needs a quick deploy.

- **A storage download that stops being read no longer holds up everything else to that storage (2026-12-29).** On
  12-29 /api/ready said `remote_b2` "timeout" every minute, so B2 read as down and no recording left the disk: B2
  answers sat unread on sockets of the one connection pool every B2 request shared, and the HeadBucket waited there.
  The capability probe now destroys its two range answers (it destroyed `r.body`, which the SDK never sets; a day of
  hourly probes can fill the 50 sockets). Each provider has three pools: `background` (16) for the GETs of moves, copy
  checks, packing, previews, rebuilds and drills, `probe` (2) for HeadBucket, `main` for uploads, HEADs, deletes,
  lists and foreground GETs. Every GET body is destroyed once its reader has taken no byte for five minutes
  (`MEDIA_STORAGE_BODY_IDLE_MS`), an answer that has not started in a minute gives its socket back, and a copy that
  fails part way destroys its source. The probe gives up after 4 s and says why: `no answer in 4 s`, `waiting for a
  free connection`, or uploads waiting for one; its `detail` counts each pool's sockets. No read is added: the daily
  cap and the background share apply as before.

- **Watch pages play in the one shared player (2026-12-28).** `/v/:id` and `/c/:id` call openvibe-shared's
  `OVPlayer.create` (4.565.0) with the preset by kind (`recording`, `clip`, `audio` for an audio-only item) instead of
  wiring player.js, ov-timeline, player-prefs and ov-captions by hand. The seek bar with its hover pictures now sits in
  the player's bar; ?t= links, Share, gaps, chapters, the remembered place, the saved volume and speed and the keys work
  as before. Captions load at the first press. On a narrow player the volume slider gives way, so Fullscreen stays in
  the bar at 390 px.

- **The older recordings get their hover pictures gently, within the B2 budget (2026-12-28).** The enrichment backfill
  (`MEDIA_ENRICH_BACKFILL_MIN`, still off) now takes older objects with a copy on this disk first (no store read), then
  by views per day since made (the newer and the more watched first), one at a time and at most
  `MEDIA_ENRICH_BACKFILL_PER_HOUR` (30) queued in any hour, counted from the jobs table so a restart keeps the pace; `0`
  pauses them. None is queued while somebody records or the host's headroom says defer. Once today's B2 reads reach the
  background share of the daily cap (`b2BackgroundShare`) only objects on this disk go and the rest wait for the next
  UTC day; a seek-path job over a remote copy waits too. Their ffmpeg runs at nice 15 on one thread. Every
  `object.sprite` and `object.frames` result now says `read { store_bytes, seconds }` (`uncounted: true` when ffmpeg
  also read a presigned link, whose bytes are not counted yet). A tenant's own request and new recordings keep full
  speed.

- **Hover pictures are made for every new recording and clip of 20 s or more, up to 240, on several small sheets
  (2026-12-28).** `MEDIA_ENRICH_ON_READY` is now on by default (`0` turns it off): a finished recording, a cut clip or a
  completed video upload queues its `object.sprite` job, unless it is known to be shorter than 20 s. One the queueing
  left out (its room of `MEDIA_ENRICH_BACKFILL_BATCH` was full, its read failed, the process stopped between) is queued by
  the worker's catch-up every 5 min once room opens, so no new video stays `pending` for good. In the heavy lane
  every enrichment job now waits while any other job of the lane is due, so a recording's own work always goes first.
  The default sheet: up to 240 pictures, evenly spaced and never closer than 5 s (`min_gap_s`; a caller that names
  `frames` keeps the old 2 s floor), 160 px wide, 10 across and at most 6 rows a sheet (`sheet_rows`). Each sheet is the
  smaller of a JPEG and a WebP, made again smaller once if it passes 400 KB. Sheet 1 is the `sprite` variant and is
  adopted last; the others are its own private assets, named in its metadata (`sprite_sheets`). `GET
  /v1/timelines/<id>` lists every sheet with its own tile indexes, and serves each one under its own name. An older
  single-sheet sprite still answers, and a set with a sheet missing answers `pending`. The service's one-sheet
  storyboard VTT is made only for a one-sheet sprite, and `sprite.jpg` names the type its bytes are.

- **Seek-bar hover pictures for finished recordings and clips, without the live timeline service (2026-12-28).**
  Every watch page (openvibe.video, `/v`, `/c`) asks `GET /v1/timelines/<med_ id>` for its frames index; with
  `MEDIA_TIMELINE_ENABLED` off (production) all 24 measured on 12-28 answered 404. A finished recording or clip now
  answers the index the players read (`frames { status, max_distance_ms, sheets [{ url, from_ms, to_ms, cols, rows,
  tile_w, tile_h, tiles [{ index, at_ms }] }], recent }`, `gaps`) from its `sprite` variant, and the sheet at
  `/v1/timelines/<id>/sheets/<name>`, a name that changes with the sheet. Without a sheet yet it answers status
  `pending` (200), so the bar shows the time and no error. A tile the sprite job filled black for missing footage is
  left out; there the bar shows the nearest picture, at most one interval away (5 to 30 s), as on a live stream.
  Access is the watch page's, asked on every read of the index
  and of each sheet: private, Specific people and sandbox items only for their owning app, owner, staff and share list;
  a refusal is the missing id's 404. A sandbox item stays closed whatever its share row says: a public or link share
  row no longer opens a closed item's pictures to every signed-in viewer (the SDK's `canView` grants those audiences
  to everybody, so `mayReadClosed` no longer asks it for them; also `/t/`). The pictures are cut from
  the item's own video, so whoever may watch its page may see them: a public clip of a closed recording has them, as
  it has its page. A source under review or gone still makes a clip's missing. Only public items may be cached (a ready
  index 60 s, a sheet 5 minutes under its content name; a pending index never); the rest
  is `private, no-store`. A public or unlisted sheet may be painted by another site (openvibe.video), a closed one
  only on this site. Made private, the item's index and sheets are purged at Cloudflare with its pictures. With the
  service on, its snapshot gains these frames when it has none, and where it has no timeline the sprite answers
  under the same rules. Every other timeline path stays 404 while the service is off
  (`server/timelines/sprite-frames.js`, `server/thumbnails/private-pictures.js`).

- **The preview and thumbnail backfills read each item's last job from an index, once per window (2026-12-28).**
  Finding the newest `preview.make` / `thumbnail.regenerate` job of a vod or clip was the database's busiest statement
  in production (11-18 to 12-28: 2.1 million reads, 22 ms each, 13 hours). Each read went through every job of the
  tenant and type. The backfills sent it again for every candidate in their window, every 2 to 5 minutes, and mostly
  about the same items. Migration `0071` adds an expand-only expression index on `(app_id, job_type, params kind,
  params id, created_at DESC, id DESC)` for those two job types. The sweeps now read the last job of every candidate
  in one statement (`server/jobs/attempts.js`), so each item is one index entry. An item that list calls due is asked
  again, alone, right before it is queued: a job of it that ended while the sweep checked the items before it (a
  stored copy's HEAD takes time) is seen, as the one-item read saw it, and is not queued a second time. Due times and
  what gets queued do not change.

- **A frame is decoded on one thread (2026-12-28).** Every frame Media builds on demand (`/v1/frames`, strips,
  batches, search, keep) runs ffmpeg with `-threads 1 -filter_threads 1`. Before this, ffmpeg started a thread for each
  CPU the machine shows. Under a CPU quota smaller than that (a systemd scope or a container), those threads fought for
  the quota, and one frame took about twice as long. A 60-frame batch then missed its 15 s budget. At most two such
  ffmpeg processes run at once, as before.

- **Pictures and clips follow who may see the recording they come from (2026-12-28).** The thumbnail object of a
  private VOD or clip is private too, so `/o/<id>` asks it for a signature as it asks the VOD (`/download` still signs
  it for the owner); public and unlisted ones are unchanged. A recording made unlisted or private later, on any part,
  through `PUT /vods/:id` or the share sheet, now lowers its clips cut in recording time in the same transaction: the
  row, its object and its share row, and a clip made private gets new picture names. Making the recording public
  again leaves its clips as they are. Before, only the one-time boot sweep lowered such clips.

- **A browser recording whose segments merge late keeps its order (2026-12-27).** When a MediaRecorder segment does
  not merge, the later segments now wait behind it, at the next segment switch, at finalize and on the `vod.finalize`
  retry. Once the merge works, they all go in, in the order they were recorded. Before this, a later segment could be
  merged ahead of the one that had failed. A segment folder that cannot be read now counts as "still waiting", not
  as "nothing to merge", so the retry keeps the recording hidden and does not publish only the part that merged. Two
  merge passes of one recording now run one after the other. A recording waiting for that retry stays on this disk,
  next to its segments: an admin's move to B2 and the R2 promotion now refuse it, as the storage sweep already did.

- **Each person clipping the same moment gets their own clip (2026-12-27, audit).** `POST /api/v1/:app/clips`, also
  with `recording_time=1`, reuses a clip of the same window made in the last 10 minutes only when it has the same
  maker: the person acting (a signed-in person, or the person the app names with `user_id`), or the app itself when it
  names none. A second person now gets a clip of their own that they can open and edit.
- **Distinct visitors stay distinct after 30 days (2026-12-27, audit).** `unique_views` counts a visitor once, ever:
  a new `content_visitors_seen` table (migration 0070) keeps a keyed hash of each visitor and item, with no user id,
  address or time, and is never pruned. The 12-hourly prune of `content_visits` marks each visitor seen before it
  deletes their row, so visitors counted by earlier releases are covered too. Two first visits at the same moment
  count once. A returning visit after the cooldown moves its visit time, marks the visitor seen and adds the view in
  one transaction: a refused write leaves nothing half-done and the retry counts, and two returning visits at the same
  moment count once.
- **The resource index reads only the page it returns (2026-12-27, audit).** `GET /api/v1/resources` puts the cursor
  (`o.id > ?`, byte order) and `limit + 1` in the query and selects only the columns a summary uses, so a page reads
  its own rows and one more instead of the whole `media_objects` table. Pages and their order are unchanged.
- **Sign-out everywhere ends every older session token here (2026-12-27, audit).** After Network moves a person's
  cutoff (`network.user.token_valid_after`), a session token issued before it is refused on every path that reads a
  Network user JWT: frames, transcripts, audio events, timelines and clips (`timelines/access.authenticate`), the
  view-count reader (`auth.viewerOf`, `viewerSubject`) and the attachment routes, as the site sign-in, share viewers
  and delegated tokens already were. Tokens issued after the cutoff keep working.
- **Admin storage lists show real figures (2026-12-27, audit).** `GET /api/v1/:app/admin/storage/vods` answers its
  list and per-user summary (largest first) again instead of 500, and `GET /api/v1/:app/admin/storage/tiers` counts
  the items and bytes in B2 and R2, for the app and service-wide (VODs and clips), instead of 0.
- **Clips cut in recording time before the cap are capped once (2026-12-25, audit).** Before #890 a clip cut with
  `recording_time=1` over a private multi-part recording was saved public. At the first boot of this release, every
  clip in recording time that is more visible than its recording (its first part, the recording's own object and every
  other part) is lowered to it, as an owner's `PUT` would: the row, its object and `media.object.visibility_changed`, and its share row
  in one transaction, then a private one's pictures get new names. Once no clip failed, `media_settings`
  `clips.recording_caps_swept` is set and later boots skip it, so a clip its owner opens again stays open; a clip whose
  change failed is tried again at the next boot. The boot log says how many were capped. A recording made before #886
  can have a later part made private on its own share sheet under a public first part and object; a clip across the
  join plays that part, so a new clip in recording time is capped by every part as well (`recordings.visibilityOf`).
- **An uploaded clip is never more visible than its VOD (2026-12-25, audit).** A clip uploaded as a file
  (`POST /api/v1/:app/clips` with a `video` part) that names a `vod_id` is now capped by that VOD, like a clip cut
  from it: a private VOD's clip is private and an unlisted one's at most unlisted, also when it asks for `public` or
  for nothing. The VOD is read right before the clip is saved, so one made private during the remux counts. A
  `vod_id` that names no VOD of this app, or someone else's private VOD for a call acting for a user, answers 404
  `VOD not found` and keeps no row or file. Without a `vod_id` nothing changes. Clips stored before this keep their
  visibility.
- **A live frame only of a public recording (2026-12-24, audit).** `/live/:sel/frame.jpg` now serves a picture only
  while the slot's newest in-progress recording is public (`is_public = 1` and visibility `public`; a row without a
  visibility goes by `is_public`). A private or unlisted one answers like an idle slot: 404 and the offline card, as
  the DVR route and the dev-data slot lookup already do. A recording made private while its frame is being cut, or
  while a cut frame is still in the 5 s cache, gets no frame either, and a failed visibility check answers 503, never
  the frame.
- **Each user's identical file upload is their own (2026-12-24).** Two users of one app who uploaded the same bytes
  under the same file name shared one file: the second got the first one's row back (`deduplicated: true`), could not
  delete it, and lost it when the first user deleted theirs. A file uploaded for a user now has a tag of the app and
  the user in its key (`<sha256[0:12]>-<owner tag>-<name>`), so each user gets their own row and `/f/<key>`; the same
  user's repeat upload, also two at once, still answers `deduplicated: true` with their one file. A file stored before
  this keeps its key and is found again by its own owner only; another owner's file under a key answers **409**, never
  as the caller's.
- **A slow frame strip can answer the frames it finished (2026-12-24, plan 326, off by default).** With
  `MEDIA_FRAMES_STRIP_PENDING=1`, `GET /v1/frames/:id/strip` that runs out of its work budget answers `202` with
  `Retry-After` instead of `503`. The body is still `media.frames-strip-result@1`: the finished frames as a `ready`
  strip whose `to_ms` stops at the first sample not built yet, or a status-only `pending` strip when none finished
  or the strip was still queued. The cold rebuild now stops a little before the deadline, so there is time to
  recheck access, source and recording state before answering; access lost meanwhile is still 404. A retry reuses
  the finished frames. Failed work stays 503, and the MCP strip tool is unchanged.
- **The frame MCP tools say a frame is still being built (2026-12-24, plan 326).** When the frame service answers that
  a frame is pending (202 `frames.pending`: the build goes on and a retry joins it), `media.frame.at`, `.strip` and
  `.search` now say "The frame is still being built; try again shortly" instead of "Frame data is unavailable". The
  owner is checked again first, so access withdrawn during the build still answers "Broadcast not found". Failed work
  keeps its old message. The tools do not ask for pending answers yet, so nothing changes in production.
- **A thumbnail job checks the stored bytes, and remembers when it gives up (2026-12-24).** The too-small check for a
  B2 or R2 copy now uses the store's HEAD of the copy it chose, not the size the row recorded. That size was missing on
  some rows (a 526-byte copy went to ffmpeg every few hours) and out of date on others (a replaced full copy was rated
  empty). The recorded size is used only when the HEAD fails or gives no length. After three failed draws from the same
  bytes, the item saves their fingerprint in `thumbnail_gave_up` (migration `0060`). Before, only the week's failed
  jobs were counted, so after a week or a prune the same file was tried again. Now a later ask, a restart or the
  backfill makes no job for it, and a replaced file is tried again. A failed HEAD is never saved as given up. Only draws
  in which ffmpeg read the bytes and found no frame count toward it: a draw the store did not answer (a 5xx, a timeout),
  one that met another draw of the item, or one where ffmpeg did not start still counts for the week, as before, but is
  never saved (three such draws during a B2 outage had kept a healthy file from ever getting a picture).
- **The offload mode and the waiting uploads on `/me/ops` (2026-12-24, plan card 75).** Next to "VODs eligible to
  offload", two cards show how the VOD sweep offloads (Usual, Draining, Draining with the disk critical, Paused while
  B2 does not answer, Off) and how many uploads its last pass left waiting. Under Tiering they are split into uploads
  waiting after a failed upload and uploads waiting to be rebuilt for seeking first. The sweep's result now keeps that
  second count (`skippedWaiting`). It was only logged before. Before the first pass, while paused, after a pass that failed, or for a
  count a pass did not record, the page says "not known", never 0. When a pass left one count out, the total is "not
  known" too (`partial`, `missing` in the JSON) and the page names the missing count, never the sum of the ones it has. The JSON is `tiering.offload` in `/api/v2/me/ops` and
  `/api/v1/:app/admin/storage/ops`. Nothing changes what the sweep does.
- **A new video is queued for enrichment straight away (2026-12-24, off).** With `MEDIA_ENRICH_ON_READY=1` a
  recording that finalizes, a clip that is cut and a video upload that completes have their seek sprite queued at
  once, in the live or new lane, instead of waiting for the timed run. It uses the backfill's rules and its one key per
  object, so the timed run never queues it again. At most `MEDIA_ENRICH_BACKFILL_BATCH` (4) of these are queued or
  running; past that the timed run takes the object. No frames are drawn from an object under review (pending, hidden
  or quarantined), on either path, and a job whose object went under review after it was queued ends skipped.
- **No black card when the video has a picture (2026-12-24, the owner: clip 604 on openvibe.live/clips was pure
  black, while 16.6–18.4 s of it showed the scene).** When the frame the picture job picks is nearly black (mean under
  about 2 %), it now tries 16 moments spread over the item's whole length (a virtual clip's own window in its VOD) and
  keeps the brightest. A clip took one frame at 0.5 s before, so it never tried another. A video black all the way keeps
  its frame and is marked `picture_dark: true` in the VOD and clip answers (migration `0054`; older rows read false). A
  dark night scene is not searched or marked, and a recording still live is never searched. A one-time pass
  (`MEDIA_THUMBNAIL_DARK_REDO`, off by default) redoes the black pictures of the last 30 days, one job at a time, each
  item once, then stops. A made picture is written only while the row still names the picture it replaces, so one the
  owner uploads during the search, or before a queued redo runs, stays; and `picture_dark` is said only while the
  picture is still the judged black frame (a picture the previous release writes does not clear the mark). Among the first seek points the brightest frame that
  decoded is kept, not the first (a night frame at 6 s of a black 24 s VOD was dropped for the black 3 s one); the redo
  is not done while another job has one of its items (that job may fail); and a jobs API call that names the item by
  `params` alone is checked against the item's own object, so a user cannot replace another user's card.
- **What is read from the paid store, by purpose (2026-12-23).** B2's daily download cap was reached on 12-23 and
  nobody could say from what: only reads through the shield were logged. Media now counts every read it makes of B2
  itself, by the bytes that came through the read's stream as they arrive, per UTC day and purpose
  (`media_b2_read_days`, migration `0052`): moves between stores, restores to the disk for a rebuild or a clip, copy
  checks, the shield's cache refresh, S3 reads and copies Media fetches to pass on, packed playback read through Media,
  packing, previews and the R2 eviction drill (which waits for both of its copy checks, writes its counts before it
  exits, and keeps them in `<dataDir>/b2-reads/` when that write fails, for the service to add once: migration `0053`). `GET
  /api/v1/:app/admin/storage/b2-reads` and `/me/ops` show today against the cap (`b2DailyReadCapGb`, 200 GB), by
  purpose, and the last 14 days. Viewers and crawlers through the shield and presigned reads by ffmpeg are not counted
  yet, and the page says so. Nothing pauses yet.
- **What each store costs a month (2026-12-23, the owner: use our own disk before paying a store).** `/me/ops`
  (Tiering) and `GET /api/v1/:app/admin/storage/tiers` (`storeCosts`, service-wide) show each store's storage bill for
  the copies the database records (our server, R2, B2), the total, and what every item would cost in one store only
  (each item once). The prices are one table in `media.cost_tiers` with the day each was read and its page
  (`sources`); `/admin/storage/buckets` carries the same table as `costs.prices`. A size that is not known shows
  "unknown", never $0: an item's size of 0 is the placeholder a remote-only clip is born with, so until verification
  measures its copy the store and the one-store totals say "unknown" and how many copies or items are not measured yet,
  and a measured copy's size counts for its store and its item. `/admin/storage/buckets` no longer sums only the
  buckets it could scan: when a scan fails, `costs.totalStorageMonthly` is null and `costs.unknown` names the bucket.
  Prices are unchanged; R2's page says Standard storage goes to $0.0185/GB-month on 2027-03-15.
- **S3 conditional writes (2026-12-23).** `PutObject`, `CompleteMultipartUpload` and the `CopyObject` target now honour
  `If-None-Match: *` (write only a new key) and `If-Match: <etag>` (write only over that object), as S3 does: 412
  `PreconditionFailed`, or 404 `NoSuchKey` for `If-Match` on a missing key. The check is made in the one commit path
  after the tenant's quota lock, and the key's current object is now read after that lock too. So of two writers
  racing on one ETag only one commits; before, the second could pass a stale read and end in a 500. A delete that
  lands between that read and the write (deletes do not take the lock) makes an `If-Match` write `NoSuchKey`, not a new
  object over the deleted one. A refused Complete keeps its upload. Nothing changes for a write without these headers.
- **A recording or clip that becomes private takes its pictures with it (2026-12-23, the owner's card).** `/t/<name>`
  of a thumbnail or hover preview answered anyone who had saved the address, and Cloudflare kept a public copy for a
  week (1,031 files were renamed by hand on 12-23). A change to private (a VOD's or clip's `PUT`, so Live's single and
  bulk changes, a recording's other parts, the share sheet and the retire script) now gives `thumbnail_url`,
  `preview_url` and `preview_webm_url` new random names (a hard link, the row only while it is still private and still
  names the old files, then the old file unlinked) and purges the old `/t/` and `/p/` addresses and their `?w=&fmt=`
  variants at Cloudflare (`MEDIA_CLOUDFLARE_PURGE_TOKEN`, `MEDIA_CLOUDFLARE_ZONE_ID`; unset = no purge). The old names
  are written down first (`media_picture_purges`), and a purge Cloudflare does not confirm (a 5xx, a timeout, a 200
  that is not a success, a restart) is sent again every 5 minutes, backing off to 6 hours, until it is confirmed or the
  old copy's 7-day max-age has run out at the edge. A missing file keeps its column and never fails the change. `/t/` of a private item's picture answers only its owning app,
  its owner or staff signed in to Media, its share list or the signed URL its own API answer and watch page carry,
  always `private, no-store`; anybody else gets a 404, and a lookup that fails answers 503, never the file.

- **A recording is rebuilt for seeking before it goes to B2, and a rebuild that fails is not tried every hour
  (2026-12-23).** Five fragmented recordings were moved to B2, fetched back, rebuilt and uploaded again (29.6 GB each
  way), and 7263, 7260 and 6436 were fetched and rebuilt four or five times that day with the same result, because
  the outcome lived in memory and each restart forgot it. Now the tier move checks a local MP4's layout first and
  rebuilds a fragmented one there (not while something records: without disk pressure it waits; under pressure, or
  critical, it goes up as it is). A rebuild that does not check out is kept on the row for that file version
  (migration `0051`): two tries, then the recording is left as it is and listed on `/me/ops` under "Not rebuilt for
  seeking". The check now measures the rebuilt copy against its source, stream by stream; it compared one container
  length with the row's, and refused those three as "141 s for 148 s" while their sound ends 5 to 7 s before the
  picture. A tier move and the rebuild never work on one file at once. Only a real verdict counts as a try: a rebuild
  killed at its time budget or by a restart, or one whose probe timed out, is asked again later, and a recording
  deleted while it is rebuilt is not brought back by the rebuilt copy.
- **Lower renditions are approved per video, after their cost is shown (2026-12-23, plan 327).** With
  `MEDIA_RENDITIONS=1`, every video anyone played was queued a 720p re-encode: CPU and storage nobody had approved.
  Source quality is now the default for every video. An administrator, through the app's key, reads
  `GET /api/v1/:app/admin/storage/renditions/:objectId` (the CPU seconds and storage bytes the rung would cost, and
  its readiness) and approves it with `PUT …/:objectId/720p { estimate_id, approved_by }`. A creator acting through
  the app cannot approve, and neither can a play request or analytics. Without an approval no job is queued or run,
  the master playlist lists only the source, and the rung's own playlist, init and segment URLs are 404. 720p rows
  made before this change stay stored but unlisted and unserved until someone approves them. A failed rung leaves the
  source playing. `DELETE` withdraws an approval: the rung leaves the playlist and its segments stop being served at
  once, a queued job is refused when it runs, and the source and stored rows stay. The startup tier copies a rung's
  opening minutes to R2 only while it is approved, so playing a video spends nothing on an unapproved rung either.
  `object.pack` of a rung is refused the same way (409 `media.rendition.not_approved` when posted, a failed job when
  it runs), so stored or withdrawn 720p rows cost no chunk upload. Migration `0072_rendition_grants`.
  Token-only tenants (Live) approve with their own Network service token (`svc:…`, read for `GET`, transform for
  `PUT`/`DELETE`); a call naming a creator in `X-OV-User-Id` or `X-OV-Subject` is 403 there and on the rest of admin
  storage. A rung's playlist and segments, and a master playlist listing a rung, are sent `Cache-Control: public,
  no-cache`, and a rung's B2 copy is passed on by Media rather than redirected to a presigned URL, so a withdrawal ends
  playback at the next request. A re-approval that joins a still queued job shows that job's progress and failure. An
  encode larger than its source is not stored (`media.rendition.over_source`), as the estimate promised.

- **An enrichment backfill that puts live and new videos first (2026-12-23, off).** `MEDIA_ENRICH_BACKFILL_MIN`
  (default `0`, never) runs `server/jobs/enrich-backfill.js`: it queues seek sprites (`object.sprite`) for ready videos
  that have none, a stream that just ended first, then new objects, then older ones, newest first, at most
  `MEDIA_ENRICH_BACKFILL_BATCH` (4) at a time. Each object gets one job ever, so running it twice queues nothing.
  The worker takes an older object's job only when no other job of its lane is due, so a backlog never delays new
  work. Audio (also an audio-only recording or clip kept as webm), virtual clips, held, deleted and developer-project
  objects are skipped, and so is an object whose sprite job already waits. A stream counts as just ended from its end,
  not its start. A job whose object was held or got its sprite after it was queued ends skipped when it runs. These
  jobs do not count against a tenant's 50 active jobs, so they never get the tenant's own work refused.

- **Recordings cost less to send (2026-12-23).** The paid store hit its daily download cap and refused every read until
  midnight UTC. The cache on our own disk grows from 5 GB to 60 GB (it gives way below 40 GB free) and keeps a slice
  30 days; a download goes through it like playback; replacing a file refreshes only the slices the cache holds, not
  the whole file. A public recording read from B2 moves to R2, where downloads are free, and a private one leaves R2.
  Each crawler gets a daily share of B2 (`MEDIA_CRAWLER_DAILY_GB` 10, all together `MEDIA_CRAWLERS_DAILY_GB` 40) and a
  429 with the time to come back past it; pages, pictures, files on our disk and in R2 have no share.
- **A list keeps one order (2026-12-23).** Clips made in the same second changed places between two pages: one was shown
  twice and another left out. Every vod, clip and asset list ends in the id.
- **A recording's repair copy stays until it is proven unneeded (2026-12-23).** A WebM recording's lossless
  `.master.mkv` was removed by finalize even when its length could not be measured, the decode check could not run,
  the merge failed or the recording was under a hold. The health job removed it after any clean probe, without
  comparing lengths, and the master sweep removed the master of a healthy VOD, or of a removed VOD that was still
  held, and did the same when it could not read the VOD rows at all. All three now ask one rule
  (`server/vod/master-retention.js`): a measured master, a served file as long (8 s slack), a passed decode, no
  finalize issue, no hold or broadcast-part protection. Otherwise the master stays and the log says why. The health
  job's clean scan only probes, so it decodes the served file's opening seconds itself before it reclaims a master (an
  offloaded file cannot be decoded here and keeps it). The sweep only takes masters of removed, unheld VODs.
- **A clip download with a missing piece fails instead of saving a broken file (2026-12-23).** A virtual clip is
  downloaded as its playlist remuxed by ffmpeg as it is sent. ffmpeg skips a segment it cannot read with only a
  warning and still exits 0, and a remux that failed or was stopped after its first bytes ended the answer normally,
  so the browser saved a clip with a hole or a missing end as a whole file. Now such a remux cuts the connection, and
  the browser marks the download failed; one that fails before its first bytes stays a 502. A segment whose answer
  breaks off part way counts as unread too: ffmpeg says only "Stream ends prematurely" of it, and nothing at all when
  the connection is reset, so the remux's own reads of a B2 copy now come through Media whole and checked (failing
  over to the next copy, or a 404 the remux stops on) instead of a redirect. Players keep the redirect. What those
  reads take from B2 counts against its daily cap as clip downloads (`download`), not as playback. Media also watches
  its own answers to the remux's reads: one that is an error or does not end whole (a file that failed while it was
  sent, a reset connection) stops the remux, whatever ffmpeg says of it.
- **A review queue for Network's review inbox (2026-12-22).** Images held by the unsafe-image review had no list a
  person could read, so Network's review inbox could not show them beside the publications. `GET
  /api/v1/review-queue` answers the pending and hidden images, oldest first, to staff holding
  `staff.content.moderate`: ids, tenant, type, state and the reason in words, never the image, a URL, a file name or
  the owner. It is read-only: Vision's operator route still decides. Quarantines stay with Vision's operator report.
- **A recording whose chunk segment did not merge is retried, not published short (2026-12-22).** Finalize noted
  `merge_failed` and still made the recording ready from the base file alone, so the tail was missing and no retry ran.
  Now it stays `needs_review` and hidden at the duration measured from what merged (never the wall clock), the
  segments stay on the disk, and `vod.finalize` merges again with backoff; once the merge works the recording is ready
  at its full measured length and the quarantine lifts. An empty base file with a segment still waiting is no longer
  deleted as zero-byte, and its segment becomes the recording (ffmpeg's concat cannot open an empty first file, so
  that merge failed on every retry). A recording waiting for its merge is not offloaded by the storage sweep, and a
  finalize never deletes a row whose recording is in B2/R2 (the retry used to delete an offloaded one as "no media").
  A chunk that arrives after the recording was finished no longer ends the retry: it waits while the late upload is
  written, then settles the recording. A segment that merges on finalize's second try is no longer flagged.
- **`/api/ready` asks the store it was given (2026-12-22).** The `db` check always went through the database module
  (`db.getDb().ready()`), so readiness built with the app's own openvibe-sdk/db handle (PGlite or PostgreSQL) failed
  `db` with "db.getDb is not a function" and answered 503 while the store worked. It now takes the store the caller
  supplies, the module or the handle, runs that store's `ready()` (or a real round trip when it has none), counts the
  tenants on it, and the gauges and the protected-session count read the same store. A broken store still fails `db`
  by name. `test/ready-store.test.js`.
- **A slow frame can answer "pending" (2026-12-22, off by default).** A cold single-frame rebuild that ran past its
  deadline answered 503, so a client could not tell work still going from work that failed. With
  `MEDIA_FRAMES_PENDING_AFTER_MS` above 0, `GET /v1/frames/:id` and `/image` wait at most that long, then answer 202
  `frames.pending` with `Retry-After` and no frame URL while the rebuild goes on; a retry joins the same build and the
  next read after it is a normal 200, or the build's error if it failed. Missing or denied objects stay 404, also when
  access ends during the wait. This wait covers only the single-frame routes: strips keep their own budget (pending
  only under `MEDIA_FRAMES_STRIP_PENDING`), and search and the MCP frame tools wait as before.
  Docs: `docs/on-demand-frames.md`.
- **MPEG-TS (JSMPEG) streams can be recorded (2026-12-22).** A JSMPEG stream had no VOD, no clips and no transcript,
  because Media had no MPEG-TS ingest. `POST /api/v1/:app/vods/:id/ingest/mpegts { url, audio_url? }` answers 202 like
  `/ingest/rtmp`. Media GETs the allow-listed `http://` source itself (`MEDIA_MPEGTS_PULL_ALLOW`, default
  `127.0.0.1:9710-9899`, Live's JSMPEG relay), follows no redirect and pipes the bytes into ffmpeg. MPEG-1 cannot be
  copied into anything a browser plays, so ffmpeg encodes H.264 + AAC into the same fragmented MP4 as RTMP. A source
  that joins mid-GOP starts at its next keyframe; sound alone records as audio only; the recording ends when the
  source ends or goes quiet for 15 s. ffmpeg never sees the URL, so the stream key in its path is in no log line and
  in no process list. Live starts it in a second PR.

- **Every video plays (2026-11-13, the owner's refused `7224.mp4` in a comment).** A video attachment is served
  as it was uploaded, so an MKV, an AVI, a WMV, a 3GP, an HEVC MOV or an MP4 whose index is at the end showed a
  black box. Media now sniffs every video container with its real type (`server/objects/content-type.js`: MP4,
  QuickTime, M4V, 3GP, 3G2, Matroska, WebM, AVI, ASF/WMV, FLV, MPEG-PS, MPEG-TS, Ogg), says whether a browser can
  play a file as it is (MP4 or WebM with H.264, VP8/VP9 or AV1 and AAC, Opus or Vorbis, and an MP4 with its index
  first — `server/attachments/playback.js`), and makes a web copy of the rest in the background: H.264 (yuv420p) +
  AAC in a faststart MP4, at most 1080 lines tall, the source frame rate up to 60, the rotation applied, inside
  the CMAF job's transcode budget (`server/jobs/attachment-playback.js`, the `playback` lane). The attachment
  answers `playback { url, mime, ready }`, `duration_s`, `width`, `height` (after the rotation) and `poster`;
  `GET /api/v1/attachments/:id` answers the state as it is now, a copy that cannot be made says why
  (`status`, `reason`) and the original is kept. A video longer than
  `MEDIA_ATTACHMENT_PLAYBACK_MAX_SECONDS` is refused as too long. Docs: `docs/attachments.md`.

- **The shared composer's attachments (2026-11-10, composer.attachment@1).** `POST /api/v1/attachments` takes one
  multipart `file` from a person (a Network user JWT, or a first-party site's service token naming the person in
  `X-OV-Subject`), sniffs the kind from the bytes — image, video, audio, file or code — and refuses an executable.
  Limits are image 20 MB, video 300 MB, audio 50 MB, anything else 25 MB; images get a 640 px JPEG thumbnail and a
  video its first frame (ffmpeg). `POST /api/v1/attachments/:id/keep` names the message it belongs to, `DELETE` removes
  the person's own file, and an unkept attachment is swept 24 hours after upload (migrations/0027_attachments.sql).
  Bytes are served at `/a/<id>/<name>`; CORS is the first-party origin list (server/attachments/origins.js).

- `scripts/orientation-backfill.js` inspects stored JPEG, PNG and WebP originals in batches (dry run by default), bakes
  any surviving EXIF orientation into pixels, removes the embedded details, updates object/location hashes and sizes,
  and rebuilds 320/640 WebP variants. Images without source orientation data are marked `orientation unknown` for the
  owner's later AI review. `--apply` writes one batch; `--all` walks the range.

- **A recording that does not decode is never published (2026-11-10).** A recording is a stream copy of a WebRTC
  ingest, and WebRTC does not retransmit to a recording consumer: a lost RTP fragment arrives as a truncated H.264
  access unit, the muxer writes it, ffprobe calls the file healthy, and Chrome stops the whole playback on it
  (MEDIA_ERR_DECODE; VODs 6297/6298, the robot phone's streams, each had a truncated IDR — the keyframe at 1.175 s / 3.120 s — which ffmpeg concealed until a later P-frame at 1.7 s / 3.6 s, while Chrome rejected the IDR).
  `finalize` now decodes the opening 10 s with `ffmpeg -xerror` (`server/vod/decode-check.js`): a decoder error line
  matters even when a single-threaded ffmpeg exits 0, while the null muxer's DTS warnings from variable frame timing
  do not. A failing recording is measured, marked `needs_repair`, quarantined and hidden; `server/vod/vod-repair.js`
  re-encodes it in place (H.264/AAC, original timing and duration, verified output), settles the row, lifts the
  quarantine, restores visibility, announces `vod.ready` and re-cuts its timeline so the streaming playlist serves the
  repaired bytes too. The health job repairs `needs_repair` rows first on its next idle pass, and a deep scan that
  finds a decode fault repairs it instead of quarantining it as corrupt. Operators can use
  `node scripts/repair-vod-decode.js --ids … [--full] [--apply]`. Tests: `test/decode-check.test.js` (a corrupt
  P-frame fixture generated with ffmpeg) and `test/vod-decode-repair.test.js` (finalize marks, repair publishes).
  The Media recorder also logs incomplete-RTP-frame warnings, so packet loss is visible at record time.

- Avatar ingestion, image variants, and the upload-time `POST /api/v2/:app/objects/normalize-image` operation share
  `server/images/orientation.js`. The operation applies EXIF orientation to pixels before Sharp drops the source
  metadata, for first-party uploaders such as Community. Test: `test/image-orientation.test.js` covers all eight values.

- A first-party `ai` tenant for OpenVibe.AI's shared image task (`image.picture`): found Commons/Openverse pictures
  and made illustrations are stored by Media reference in the blog or wiki tenant for the person the run acts for.
  Network grants AI `media.object.upload` there (the AI, blog and wiki namespaces). `server/auth.js`.

- **Watch ids (plan track U, 2026-11-07): every VOD and clip answers to an 11-character random id.** YouTube's
  `/watch?v=` shape, so a watch page cannot be found by counting: 8 random bytes as URL-safe base64
  (`crypto.randomBytes(8).toString('base64url')`), never derived from the numeric id. Media owns VODs and clips, so
  Media mints it (`server/watch-ids.js`): at insert for every new row, and in idempotent batches — only where
  `watch_id IS NULL` — for the rows that predate it, at boot. One id space across both tables (`mintUnique()` checks
  both), so a watch id has exactly one meaning. `watch_id` is on every VOD and clip Media serves (`vodPublic`,
  `clipPublic`, so every API read and list), and `GET /api/v1/:app/watch/:watch_id` → `{ kind, id }` resolves one; a
  private item still resolves, and its own read applies the visibility rule it always did. Migration
  `0024_watch_ids.sql` (expand: a nullable column and a partial unique index per table; no table rewrite). Tests:
  `test/watch-ids.test.js` (format, insert, the resolver, the backfill idempotent and leaving none NULL, uniqueness
  across both tables, the route).

- **Audio description on a watch page (X1, consent plan 2026-10-31, "AI and data")**: the player now carries a
  `<track kind="descriptions">` for Live's VODs and clips, served same-origin at `/v/:id/descriptions.vtt` (and
  `/c/:id/descriptions.vtt`) from the WebVTT Live builds out of its scene notes and speech timeline. Public and link
  items are cacheable; a private item's track answers the same 404 as a missing id unless the viewer's Network
  session asks for it (that session is forwarded to Live, which checks the owner). Other apps' media is not described: only Live has the scene-note timeline behind it. The **AD** control and
  its spoken cues are OpenVibe.Shared's player (openvibe-shared 4.126.0, a pin-round follow-up). Tests:
  `test/audio-description.test.js` (public, private-owner, other app; track markup).

- An avatar a person's profile points at cannot be deleted out from under them (incident 2026-11-06: a cleanup of
  public screenshot copies deleted eleven avatars). `media_avatar_refs` (migration `0020_avatar_refs.sql`) records
  each profile slot → object; `model.softDelete` refuses an avatar with an unreleased reference and `DELETE` answers
  409 `media.object.avatar_in_use`. The internal `POST /internal/avatar-adopt` and `/internal/avatar-release` routes
  write it, and `/internal/avatar-ingest` records it when given `product` and `ref`. Replacing a picture releases the
  previous reference in the same transaction; account deletion releases the person's references first. Ingest also
  reads our own `/o/<id>` and `/p/<slug>/screenshot` sources locally instead of fetching them, reuses an avatar the
  subject already owns, and stores a 1600×500 `shape: 'banner'` crop. Test: `test/avatar-guard.test.js`.

- Operator retirement for an object with no good copy (`scripts/no-good-copy-report.js --retire <med_id> [--apply]`):
  the dry run changes nothing; only an object in the report, not public and under 1 MiB is retired (a public v1 row, a
  native public object, good-copy, 1 MiB+ and held objects are refused with the reason). For a legacy VOD/clip the v1
  row decides: a delisted row (`is_public` 0, even with `visibility` still public after the health quarantine), or a
  private/unlisted one, makes the object not public even when its `media_objects` row still says public. The delete is
  the ordinary soft delete (bytes kept, retention, `media.object.deleted`, restorable), and a
  projected VOD/clip has its v1 row made private so the inherited route stops serving it. Test:
  `test/retire-no-good-copy.test.js`.

- A legacy Live paste screenshot can be retired for OpenVibe.Community (2026-11-06). The internal
  `POST /internal/community/legacy-paste-screenshots/:id/retire` route is loopback and service-token only
  (`media.object.delete`, principal `svc:community`) and soft-deletes exactly a `legacy:live:paste:<slug>`
  screenshot: 410 at `/o/:id`, the ordinary retention window and `media.object.deleted` event, and a repeat
  is a no-op. VODs, clips, files, thumbnails, avatars and native objects are refused, and so is any other principal.

- The legacy retire route also accepts a Community-era v1 file object (`app_id community`, kind `file`,
  `legacy_ref legacy:community:file:<key>`), for the same `svc:community` principal and with the same ordinary soft
  delete, retention, hold refusal and idempotence. Community's screenshot move calls it for old pastes whose bytes were
  stored before the Object API v2, after checking no other paste, post or attachment still references the id.
  Test: `test/legacy-paste-retire.test.js`.
- Review follow-up: a category-3 result places an `evidence` hold in the quarantine transaction, so owner delete and
  retention purge answer 409 held; an operator's overruling category releases it with who and when. Adds Vision's
  logged 60-second `operator-view` and service-only `review-decision` routes, a separate operator signature purpose,
  `media_review_views`, migration `0019_review_evidence.sql`, and Contracts v0.294.0.
- Unsafe-image review enforcement (VIS-6): a visible upload is pending until OpenVibe.Vision (`VISION_URL` plus
  Media's service principal) sorts it into `fine`, `sex_acts` or `minor_sexual`. Sex acts become private and leave
  every public surface; sexual content involving a minor is quarantined even from a signed read and keeps Vision's
  operator report id. A reviewer outage leaves the object pending, never public. Migration
  `0018_object_reviews.sql`, `server/objects/review.js`, `POST /api/v2/:app/objects/:id/review`, tests
  `test/object-review.test.js`.

- A tenant for the screenshot pass (plan L9, devblog §3.3): OpenVibe.Host stores the PNGs it captures (ovhost shots) in its own
  tenant, `host`, through the Object API v2. The tenant is created at boot like the other first-party ones, and reached only
  with a Network service token that holds the media.object.* verbs for the host namespace.

- A deleted recording's or clip's thumbnail goes with it (2026-10-20). Migration 0013 adds a trigger that marks an
  object's derivatives (`media_variants`) deleted whenever it is, and backfills the ones left behind; restoring a native
  object brings back the derivatives deleted with it. `/t/vod-<id>-…` and `/t/clip-<id>-…` answer the empty pixel once
  the item's row is gone (the file stays on disk). The reconcile found 57 such thumbnails still served, and the
  thumbnail folder held files for 1,336 recordings and 73 clips that no longer exist.
- Bound local CMAF and packed timeline copies with a configurable byte budget and free-space floor. The hourly sweep
  evicts least recently served copies only after durable size and SHA-256 verification, preserving all timeline rows
  and durable playback.
- Limit lazy HLS backfill to 20 VODs per hour by default while recording finalize remains immediate.
- Add timeline cache readiness and metrics, environment documentation and production enablement guidance.
