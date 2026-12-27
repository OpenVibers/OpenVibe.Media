# Owner-only broadcast reads (D21, default off)

Media's owner-only broadcast REST and MCP surface is intentionally dark. Both
`MEDIA_TIMELINE_ENABLED=1` and `MEDIA_BROADCAST_READ_ENABLED=1` are required,
and restore drill mode never mounts it. Leave both production values unchanged.
This does not enable the recorder authority or register a public agent descriptor.
REST and owner-token MCP calls use only a real Network person token explicitly
issued for audience `openvibe.media`. On `/mcp/broadcasts` only, a Network
Connect first-party delegated token for service `media` (actor present, audience
`openvibe.media`, read or write scope, ten-minute lifetime) is also accepted as
that person; Network mcp-all mints one per call. REST still refuses delegated
tokens except the read-only frame metadata/image/asset routes whose URLs the MCP
frame tools return (the same verified delegated owner token fetches those URLs).
MCP protocol discovery (`initialize`, `ping`, `server/discover`,
`tools/list`) is anonymous so the network MCP server can list these tool
declarations; every `tools/call` requires one of the two owner tokens. A
delegated token with read scope reaches only the read-only tools; the clip
request tool requires write scope.
There is no service authentication, subject forwarding, cookie authentication,
admin override, or anonymous data access.

| MCP tool | Private REST equivalent | Result |
| --- | --- | --- |
| `media.broadcast.list` | `GET /v1/broadcasts?limit=20&before=med_…` | `broadcasts` summaries ordered by canonical object ID descending, with `next_before` when another page exists (max 50; no cross-owner count). Each item carries the same additive `lifecycle` object get returns — `{state:'live'}`, `{state:'interrupted', interrupted_at, rejoin_until_at, reason}` or `{state:'ended', ended_at, reason}` — so browsing shows why a broadcast ended (`creator_end` vs `grace_expired`, the distinction that decides whether two broadcasts can ever join) without a get per row; the plain `state` word stays for compatibility. |
| `media.broadcast.get` | `GET /v1/broadcasts/:objectId` | Released `media.broadcast@1`: current committed snapshot, only sealed parts. |
| `media.broadcast.parts` | `GET /v1/broadcasts/:objectId/parts` | Object ID and revision, with the same sealed parts and gaps as get. |
| `media.broadcast.health` | `GET /v1/broadcasts/:objectId/health` | Interruption health from the same snapshot: `interruptions.count`, `total_ms`, `longest_ms`, and `causes` (restart/network/away/unknown), plus object ID, revision, snapshot time and lifecycle. Read-only, private/no-store. |
| `media.broadcast.position` | `GET /v1/broadcasts/:objectId/position?at_ms=N` | Where an elapsed moment lands in the same snapshot, so a player or chat replay can seek, skip a gap or wait: `position` is `part` (with `part_id` and `part_elapsed_ms`; parts cover `[from_ms, to_ms)`), `gap` (the gap and its recorded reason, else `unknown`), `before` the first sealed part, `after` the last one only once the broadcast ended and every part is sealed or abandoned, or `unsealed` (still live or interrupted, no sealed parts, or past the sealed end while a part is still writing or fenced: Creator End and grace expiry fence the last part and reconciliation may still seal its recorded tail, so this is unknown, never an empty end). `resume` names the next sealed part and its `at_ms` for `before`/`gap`; `sealed_to_ms` is the end of sealed coverage. Elapsed time only: `playback` stays null until a verified stitched map exists. Same owner token, 404 and private/no-store rules; a missing or malformed `at_ms` is 400. |
| `media.broadcast.events` | `GET /v1/broadcasts/:objectId/events?limit=40&cursor=…` (and its timeline twin `GET /v1/timelines/:objectId/events`) | The durable verified part-boundary and gap event page (`media.timeline-event-list@1`), bounded by revision snapshot with an access-bound cursor. Advertised only when `MEDIA_BROADCAST_EVENTS_SECRET` (at least 32 bytes) is configured. |
| `media.broadcast.merge_dry_run` | `GET /v1/broadcasts/merge-dry-run?days=30&gap_minutes=30` | Read-only continuity dry run over the caller's sealed broadcasts in the 30-day seal window (`days` 1-90, default 30, as of `now`) whose verified shared-capture-UTC gaps (calibrated Media UTC anchors; missing clocks reported `unresolved`) are under `gap_minutes` (1-120, default 30). A chain continues only after a `grace_expired` broadcast with non-overlapping sealed parts, matching logical source (`source_key`), compatible visibility and source kind, and at most 256 epochs (all epochs counted); `creator_end`, unresolved/incomplete/partless/skipped/filtered rows share one lifecycle chronology as barriers (filtered details never exposed). Media duration is reported separately from elapsed span and gaps; `sealed_at` is commit time, never capture time. Scans and returned groups are bounded (`truncated`/`limits`) and legacy rows outside authority coverage are labeled. Returns candidate groups and part/join evidence, counts skipped broadcasts, and writes nothing. Leave both flags unchanged. |
| `media.timeline.clip` | `POST /v1/clips` | Request one clip in exactly one verified elapsed (`from_ms`, `to_ms`) or UTC (`from`, `to`) window for one of the owner's broadcasts. Advertised and accepted only when HLS publication is enabled. Requires write scope on a delegated token, accepts an optional `idempotency_key`, and enforces current broadcast ownership and non-revocation at durable acceptance and publication. |
| `media.timeline.clip.status` | `GET /v1/clips/:clipObjectId` | Read the publication status, accepted window and verified actual bounds of one of the caller's timeline clips. Read-only, advertised only when timeline clips are enabled; current source/clip access, the original principal and current broadcast ownership/non-revocation are checked on every read, and a read-scoped delegated token may call it. Missing, other-principal and revoked clips answer the same not-found message. |
| `media.frame.at` | (MCP-only; native Media frame) | Rebuild the frame at elapsed `at_ms` (optional `format`: webp, jpeg or avif) for a completed broadcast or another completed Media video or still image owned by the caller. Current object access and source generation are rechecked; active recordings answer unavailable. Read-only, private/no-store. |
| `media.frame.strip` | (MCP-only; native Media frame) | Deterministic thinned strip for one elapsed window (5 s baseline cadence, default 30 / max 60, at most four hours) of a completed broadcast or another owned completed Media video/still. Same access/generation checks; active recordings answer unavailable. Read-only. |
| `media.frame.search` | `POST /v1/frames/:objectId/search` (native Media frame search) | Search retained timeline-marker evidence (`timeline-markers@1`, partial coverage) in an elapsed window (at most 24 hours, query 1–400 code points, limit 1–30 default 10, access-bound cursor) of a completed broadcast or another owned completed Media video/still; same owner/access, active-recording and generation checks, read-only, private/no-store. |
| `media.timeline.at` | (MCP-only) | Verified markers and transcript around a wall-clock minute of one of the owner's broadcasts. The call requires current ownership and non-revocation, reads only the stored verified timeline without writing rows or journal events, and returns every verified overlap in the minute without bridging real gaps. Timeline access is read again after the transcript read: a source hidden, deleted or made private meanwhile answers not found, a failed recheck answers unavailable, and a changed minute mapping withholds the transcript. The owning app's transcript source accepts a verified, scoped Media delegated credential (read or write scope, ten-minute lifetime, actor present). |
| `media.timeline.range` | (MCP-only) | Verified markers and transcript between two wall-clock times (RFC 3339 or epoch ms, at most 24 hours) of one of the owner's broadcasts. Ownership and non-revocation are required before and after the final read; the stored verified timeline is read without writes and every overlapping verified range is returned without bridging gaps. Transcript segments are limited to 500 across the overlaps. |
| `media.timeline.marker.set` | `PUT /v1/timelines/:objectId/markers/:markerId` | Create or replace one of the caller's own timeline markers (`highlight`, `chapter` or `restart`) at an elapsed `at_ms` on any owned Media object. Requires write scope on a delegated token; ownership is rechecked on the object before the write and the marker revision is returned. |
| `media.timeline.marker.remove` | `DELETE /v1/timelines/:objectId/markers/:markerId` | Remove one of the caller's own timeline markers on any owned Media object. Requires write scope on a delegated token; ownership is rechecked on the object before the delete. |
| `media.timeline.snapshot` | (MCP-only; read-only owner variant of `GET /v1/timelines/:objectId`) | The current verified timeline snapshot (`media.timeline@1`) of one of the owner's broadcasts: ranges, gaps, markers, live edge, HLS and verified preview links (when a readable storyboard sheet exists). Ownership and non-revocation are required before and after the read; the stored verified timeline is read without writes so it cannot advance the revision or journal a range event. The REST timeline route is separately public to eligible viewers and may advance the stored revision or record a range event; this owner tool never does. Read-only, private/no-store. |
| `media.transcript.translate` | `GET /v1/transcripts/:objectId/translations/:lang` | The stored translated caption track of one Media object the caller owns, in an Intl-canonical language tag such as `es` or `pt-BR`: target-language segments and text with `language`, `source_language` and original `source_text` when it differs. Advertised only when the transcript API is enabled; ownership is checked before and after the read for direct and delegated tokens, and the same current object access, sharing, clip/recording source ACLs, source-plan checks and post-read revalidation as the REST translation route still apply (a reader of someone else's public or shared object is refused), answering missing, inaccessible or stale-plan tracks as missing (when the transcript service itself, after authorizing the caller as the object's owner and rechecking that after the read, finds no current stored track, that is "No translated captions are stored for this media in that language yet"; every other refusal, a sandbox object of the caller's included, is "Media object not found"). Read-only. |
| `media.transcript.translation` | `GET /v1/transcripts/:objectId/translations/:lang` | The stored translated caption track of one of the caller's media objects in one language: timed segments with the source language named. Stored tracks only — no stored track bound to the current authorised source plan answers not found ("No translated captions are stored for this media in that language yet" only when the transcript service authorized the caller to the object and its current source plan, rechecked after the read, and then found no current stored track; every other refusal, a sandbox, private, hidden or absent object or a denied source, is "Media object not found"); nothing is translated on demand. Two identities are involved, on MCP and REST alike: the caller's bearer (forwarded as-is) authorizes the source-transcript lookup to the owning app, while the stored AI track is read with Media's own service identity (`svc:media`, audience `openvibe.ai`) plus the exact object Media authorised and the verified viewer — never the caller's token. The callers still differ: REST also accepts an anonymous public read, a delegated service token with `X-OV-Viewer-Subject` viewer delegation, and staff principals (its `readerFor` shapes); MCP accepts none of those — an MCP caller rides a plain person principal (`{type:'user', subject: actor, staff:false}`) from the broadcast endpoint's authentication, so a read-scoped delegated MCP token acts as its actor person under the same object-access and sharing policy, never as a delegated service. Read-only, private/no-store. |

REST also accepts the existing Media API prefix `/api/v1`.
MCP is JSON-only Streamable HTTP `POST /mcp/broadcasts`: stateless legacy
initialize/tools list/call and SDK 0.217.0 header-checked stateless requests
are supported; no push stream or OAuth autodiscovery. An explicit Origin
must match Media's configured origin. The read endpoints send private,
no-store, and query the current native Media owner and object safety on
every call. No numeric source references, storage details, writer receipts
or credentials appear in the results. Playback timestamps are null until
the Media authority verifies them; an empty parts array means no sealed
parts, not that no media arrived.

## Event and activation gates

`media.broadcast.events` (REST and MCP) is available only when
`MEDIA_TIMELINE_ENABLED=1`, `MEDIA_BROADCAST_READ_ENABLED=1` and
`MEDIA_BROADCAST_EVENTS_SECRET` is set to a stable secret of at least 32 bytes.
Without the secret the reserved path returns unavailable for a verified owner
(and the same not-found for other or absent objects), and the MCP tool is not
advertised. The reader uses the committed durable part-boundary and gap event
projection (D21), same owner token and current ACL as the other reads, and
binds its 15-minute cursor to owner, object, observed ACL and fixed head
revision. Uncovered broadcasts return unavailable rather than looking empty;
hidden or inaccessible objects return not-found. The existing outbox stores
internal lifecycle invalidations and prunes them; it is never used as history.

Before any activation, validate canonical recorder admission and the
owner/audience token issuance flow in a disposable stack and check the
broader D17 gates in [broadcast-authority-gate.md](broadcast-authority-gate.md).
