# Timeline markers

A Media timeline snapshot (`GET /v1/timelines/:objectId`, `media.timeline@1`) carries two kinds of markers in one
time-ordered `markers` array:

- `restart` markers derived from verified capture epochs (existing behavior).
- Stored creator/service markers (`highlight`, `chapter`) in `media_timeline_markers`.

Stored markers are written through the same named-object authority as timeline clips (`media.timeline.clip.create`
for a service token in the object's namespace, or a verified owner session), and every write bumps the object's
timeline `revision` so consumers reconcile with an authorized read:

| Request | Answer |
| --- | --- |
| `PUT /v1/timelines/:objectId/markers/:markerId` with `{ at_ms, kind }` | 201 on create, 200 on update: `{ marker, created, revision }` |
| `DELETE /v1/timelines/:objectId/markers/:markerId` | 200: `{ marker_id, removed, revision }` (deleting a missing marker is idempotent) |

`:markerId` matches `[A-Za-z0-9][A-Za-z0-9_-]{0,127}`; `at_ms` is a nonnegative safe integer offset in the object's
elapsed timeline; `kind` is `highlight`, `chapter` or `restart`. Both `/v1/timelines` and `/api/v1/timelines` are
served. Writes are private/no-store, denied and missing objects answer alike, and marker bodies are validated before
storage. A stored marker with the same id as a derived marker replaces it in the snapshot.
