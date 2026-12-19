# Media API, SDK, MCP and event coverage (recorded 2026-12-19)

Media brain item 165: what exists for a canonical Media object across REST, the SDK, MCP and
events, and what is still missing. This is a record of the state on `main` plus the open PRs named
below — it is not a promise that an open PR is merged.

| Capability | REST | SDK (`openvibe-sdk`) | MCP | Events / webhooks |
|---|---|---|---|---|
| Object timeline snapshot (ranges, gaps, markers, live edge) | `GET /v1/timelines/:objectId` | PR `cc/sdk-media-1219`: `client.media(id).timeline().get()` + `openvibe-sdk/timeline` (this item) | `media.timeline.snapshot` (owner/read-only) | `media.timeline.marker`, `media.timeline.range` invalidation (internal, no keys/URLs/user data) |
| Timeline markers / owner markers | `POST/DELETE` owner marker routes | not wrapped | `media.timeline.at`, `media.timeline.range`, marker tools (open PR `cc/oc-media-timeline-marker-tools`) | `media.timeline.marker` |
| Retained frames: at / strip / image / search | `GET /v1/frames/:objectId`, `/strip`, `/image`; `POST /v1/frames/:objectId/search` | `client.frames(id)` (`openvibe-sdk/frames`); `client.media(id).frames` (PR `cc/sdk-media-1219`) | `media.frame.at`, `media.frame.strip`, `media.frame.search` | `media.object.visibility_changed` / `deleted` invalidate caches |
| Transcript, captions, stored translations, sound events, audio events | `GET /v1/transcripts/:objectId` (JSON/VTT/SRT, `?lang=`), `/translations/:lang`, `/api/v1/audio-events/:objectId` | `client.transcript(id)` (`openvibe-sdk/transcript`); `client.media(id).transcript` (PR `cc/sdk-media-1219`) | transcript segments via `media.timeline.at` / `media.timeline.range`; no standalone transcript MCP tool yet | `media.vod.ready` (MediaHub imports recordings); no `media.transcript.ready` contract event yet |
| Timeline clip and clip status | `POST /v1/clips`, `GET /v1/clips/:clipObjectId` | `recordings.clip` in `openvibe-sdk/media` (recording clips); no generic `media(id).clip()` yet | `media.timeline.clip`, `media.timeline.clip.status` | `media.job.*` transitions |
| Saved moments (highlights) | not a Media v1 read route | not wrapped | not exposed | no `media.moment.created` contract event yet |
| Translation of captions (write) | OpenVibe.AI `POST /v1/audio/translate` (stored track read back by Media `/translations/:lang`) | `speech.translate` (`openvibe-sdk/speech`); `transcript.translation` reads the stored track | not exposed as one tool yet | — |

Known gaps kept honest here: generic SDK `.clip()` / `.moments` helpers, a standalone transcript MCP
tool, and the contract events `media.transcript.ready` / `media.moment.created` (OpenVibe.Contracts
has no payload contracts for them yet, so Media must not emit them).
