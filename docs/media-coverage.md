# Media API, SDK, MCP and event coverage (recorded 2026-12-20)

Media brain item 165: what exists for a canonical Media object across REST, the SDK, MCP and
events, and what is still missing. This is a record of the state on `main` plus the open PRs named
below — it is not a promise that an open PR is merged. Closed-unmerged PRs are called out so their
surface is not counted as shipped.

| Capability | REST | SDK (`openvibe-sdk`) | MCP | Events / webhooks |
|---|---|---|---|---|
| Object timeline snapshot (ranges, gaps, markers, live edge) | `GET /v1/timelines/:objectId` | `client.timeline(id).get()` + `openvibe-sdk/timeline` (shipped; SDK #359 merged). SDK #365 media-object facade closed unmerged | `media.timeline.snapshot` (owner/read-only) | `media.timeline.marker`, `media.timeline.range` invalidation (internal, no keys/URLs/user data) |
| Timeline markers / owner markers | `PUT/DELETE /v1/timelines/:objectId/markers/:markerId` | `client.timeline(id).markers.set(id, { at_ms, kind })` / `.remove(id)` (`openvibe-sdk/timeline`, shipped) | `media.timeline.marker.set`, `media.timeline.marker.remove` (shipped; owner, write-scoped delegated token); marker reads through `media.timeline.at`, `media.timeline.range`, `media.timeline.snapshot` | `media.timeline.marker` |
| Timeline search (transcript, sound, markers; access rechecked before the answer; scene and vision reported `not_indexed`) | `GET /v1/timelines/:objectId/search` (and `/api/v1/...`; `q`, `kinds`, `from`, `to`, `limit`) — #729 merged | not wrapped | not exposed on Media MCP | — |
| Retained frames: at / strip / image / search | `GET /v1/frames/:objectId`, `/strip`, `/image`; `POST /v1/frames/:objectId/search` | `client.frames(id)` (`openvibe-sdk/frames`, shipped) | `media.frame.at`, `media.frame.strip`, `media.frame.search` | `media.object.visibility_changed` / `deleted` invalidate caches |
| Transcript, captions, stored translations, sound events, audio events | `GET /v1/transcripts/:objectId` (JSON/VTT/SRT), `/translations/:lang`, `/api/v1/audio-events/:objectId` (Media #736 caption-language negotiation closed unmerged) | `client.transcript(id)` (`openvibe-sdk/transcript`, shipped) | transcript segments via `media.timeline.at` / `media.timeline.range`; no standalone transcript MCP tool yet | `media.vod.ready` (MediaHub imports recordings); no `media.transcript.ready` contract event yet |
| Timeline clip and clip status | `POST /v1/clips`, `GET /v1/clips/:clipObjectId` | `recordings.clip` in `openvibe-sdk/media` (recording clips, shipped); typed clip client `client.clips` (`openvibe-sdk/clip`) remains open SDK PR #366 | `media.timeline.clip`, `media.timeline.clip.status` | `media.job.*` transitions, `media.clip.ready`, `media.clip.failed` |
| Saved moments (highlights) | not a Media v1 read route (Media #727 closed unmerged) | not shipped; typed moments client `client.moments` (`openvibe-sdk/moments`) remains open SDK PR #367 | not exposed | no `media.moment.created` contract event yet |
| Translation of captions (write) | OpenVibe.AI `POST /v1/audio/translate` (stored track read back by Media `/translations/:lang`) | `speech.translate` (`openvibe-sdk/speech`); `transcript.translation` reads the stored track | not hosted Media MCP; SDK-mountable `speech_translate` is in `openvibe-sdk/speech`'s `mcpTools` for an SDK-mounted MCP server, not a hosted Media tool | — |

Known gaps kept honest here: closed-unmerged SDK #365 media-object facade and Media #736
caption-language negotiation are not shipped; open SDK #366 (`client.clips`) and SDK #367
(`client.moments`) remain open; timeline search #729 is merged in REST only; generic SDK
`.clip()` / `.moments` helpers and a standalone transcript MCP tool are still missing; and the
contract events `media.transcript.ready` / `media.moment.created` have no payload contracts yet,
so Media must not emit them.
