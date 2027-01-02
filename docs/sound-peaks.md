# Sound peaks

`GET /v1/sounds/:objectId/peaks?level=0..3&from_ms&to_ms` answers `media.sound-peaks@1` (openvibe-contracts): a slice
of an object's waveform for drawing. From `version` to `data` it is audiowaveform's v2 JSON, so outside tools read it
as is.

- **Off by default.** It is mounted only with `MEDIA_SOUND_PEAKS=1`, and never in a restore drill. Only `/v1` is
  mounted: `/api/v1/sounds/...` is the tenant path of an app named `sounds`.
- **Levels.** The first audio stream is decoded once to 8 kHz mono 16-bit and kept in memory (32 MB in all) as 8-bit
  `[min, max]` pairs at 20, 80, 320 and 1280 ms per point (`level` 0 to 3, default 1). A window is snapped outward to
  whole points and stops at the end of the sound. One answer holds at most 200000 points.
- **Access** is the frame routes' access: the same object rules, source policy and sandbox refusal, and private is
  answered as missing. It covers what frames serve and every ready audio object (an uploaded file, an attachment, a
  sound asset). An object lookup that fails is 503, never missing. It is checked before the decode and again after
  it. If the file changed meanwhile, the answer is 503 `sounds.source_changed` (retry).
- **Answers that are not peaks:** no audio stream is 422 `sounds.no_audio`, never an empty waveform. A running
  recording is 409 `sounds.recording_open`. A file only in cloud storage is 409 `sounds.peaks_cold`. A gone file is
  410. More than 24 hours of audio is 422. A busy decoder is 429. A failed lookup or decode is 503. Failures are
  never cached.
- **Browsers and caches.** The player on every site (`ov-audio.js`) asks as an anon, with credentials omitted. Every
  answer to an anon carries `Access-Control-Allow-Origin: *`, the 404s included, so a page reads a missing, private
  or switched-off sound as a plain 404 and its console stays clean. A private sound's 404 is the missing one's, byte
  for byte and header for header. Switched off, the answer is Media's own `{"error":"Not found"}` 404 plus that one
  header. Only a `public` sound answered to an anon is `Cache-Control: public, max-age=300` with `Vary: Authorization`,
  so the browser keeps its peaks across pages. An unlisted or private sound, a read with a token and every refusal
  stay `private, no-store`. A sound made private may still be drawn from a browser's cache for up to five minutes.
- **Work.** Two callers of the same file share one decode. One decode runs at a time and eight may wait.

Code: `server/sounds/peaks.js`, `server/sounds/peaks-routes.js`. Test: `test/sound-peaks.test.js`.
