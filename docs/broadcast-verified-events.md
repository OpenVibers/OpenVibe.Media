# D21 verified timeline event storage: dark rollout

This change adds a durable, bounded **part/gap** event projection, not a
complete stream event history. The Media authority can explicitly mark a new
broadcast covered only through the internal constructor option. The default
boot creates no authority instance and installs no reader. No HTTP/MCP tool,
service grant, environment switch, playback map, new producer, or data
backfill has been added.

A successful nonempty durable seal allocates stable event IDs at the same
revision and in the same transaction as the seal and lifecycle outbox. The
outbox is not a history store. A failed outbox write rolls back the IDs and
seal. Retrying the same operation preserves them. Once covered, subsequent
writers of this code keep recording the IDs even if the constructor option is
off. A genuinely older binary without the writer is not a safe rollback
target for covered broadcasts; missing/inconsistent coverage fails closed.
Previously existing broadcasts are uncovered and return unavailable rather
than looking empty. Events carry no original media source or network details,
assumed UTC, or inferred playable coordinates.

Reads take a single current native object/owner/ACL snapshot and sort by
committed revision then event ID. A single object can have at most 256 parts,
and each page is capped at 100 entries. A 15-minute HMAC cursor binds object,
verified owner, observed ACL/visibility, fixed head revision and position.
The reader must receive a stable per-service secret from authorized
configuration before mounting it. This does not authorize a caller or mint
tokens. Larger event families, splits/joins, current event tombstones and
producer consent must be designed before advertising a complete timeline.

## Review and rollout

[`0043_verified_broadcast_events.sql`](../migrations/0043_verified_broadcast_events.sql)
is an expand-only schema change. The operator confirmed the target ledger
ends at 0042 `qualified_recorder_sources` (expand, applied 2026-12-17
13:58:44 UTC) and reserved 0043. Recheck the ledger and outstanding
reservations before applying it. This migration leaves existing broadcasts
uncovered and performs no historical event reconstruction. Activating an
already covered writer requires rollback coordination even though applying
the schema alone does not.

The event reader is now constructed when `MEDIA_BROADCAST_EVENTS_SECRET`
(at least 32 bytes) is set alongside both read flags. `GET
/v1/broadcasts/:objectId/events` (and its timeline twin `/v1/timelines/:objectId/events`) and the MCP tool `media.broadcast.events`
serve only the verified part-boundary and gap event subset, with the same
owner token and current ACL as the other owner reads. Without the secret the
tool is not advertised and the REST path stays unavailable. Leave production
flags and the secret unset until authorized; test expiry, late arrivals,
unknown older streams and current ACL before activation. Do not reconstruct
elapsed positions from the internal lifecycle outbox.
