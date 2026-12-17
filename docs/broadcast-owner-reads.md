# Owner-only broadcast reads (D21, default off)

Media's read-only REST and MCP preview is intentionally dark. Both
`MEDIA_TIMELINE_ENABLED=1` and `MEDIA_BROADCAST_READ_ENABLED=1` are required,
and restore drill mode never mounts it. Leave both production values unchanged.
This does not enable the recorder authority or register a public agent descriptor.
Use only a real Network person token explicitly issued for audience
`openvibe.media`. There is no new service grant, subject forwarding, cookie
authentication, admin override, or anonymous access. If an MCP client cannot
supply that token, it cannot use this endpoint.

| MCP tool | Private REST equivalent | Result |
| --- | --- | --- |
| `media.broadcast.list` | `GET /v1/broadcasts?limit=20&before=med_…` | `broadcasts` summaries ordered by canonical object ID descending, with `next_before` when another page exists (max 50; no cross-owner count). |
| `media.broadcast.get` | `GET /v1/broadcasts/:objectId` | Released `media.broadcast@1`: current committed snapshot, only sealed parts. |
| `media.broadcast.parts` | `GET /v1/broadcasts/:objectId/parts` | Object ID and revision, with the same sealed parts and gaps as get. |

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

`media.broadcast.events` is **not** advertised or callable. The reserved REST
path returns unavailable for a verified owner (and the same not-found for
other or absent objects). The existing outbox stores internal lifecycle
invalidations and prunes them; it cannot back the bounded, durable
`media.timeline-event-list@1` projection. The follow-up needs the committed
elapsed-time event writer and current-ACL read in the same revisioned Media
authority; then bind a bounded cursor to owner, object, visibility, and fixed
head, test revocation and late arrivals, and add the MCP tool and discovery.

Before any activation, validate canonical recorder admission and the
owner/audience token issuance flow in a disposable stack and check the
broader D17 gates in [broadcast-authority-gate.md](broadcast-authority-gate.md).
