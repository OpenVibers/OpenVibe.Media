# Canonical timeline clips

The legacy clip APIs still use source-relative time. `POST /v1/clips` instead takes a canonical Media `object_id` and exactly one coordinate pair: verified UTC `from,to` or elapsed object milliseconds `from_ms,to_ms`. A normal upload may have elapsed coverage and no capture clock. Creation requires `media.timeline.clip.create`, current access to the real object and one `Idempotency-Key` (8–200 non-space printable ASCII characters). The receipt's `Location` uses the reserved `clip_object_id`; its final component is never a numeric legacy ID. Status requires `media.timeline.read`, the receipt's original principal and current source and clip access; the owner MCP surface exposes the same read as the read-only `media.timeline.clip.status` tool.

The create transaction reserves the private clip object, accepted response and queued job together. Repeating the same normalized interval and coordinate axis with the same key in the same principal/tenant/object scope returns the original receipt, including after completion or deletion. Reusing that key for a different interval or axis returns a conflict. Authorization is checked again before returning an old receipt.

## Publication and safe limits

- Missing verified continuity, missing UTC anchors or an uncertified seam gets 422. A temporary inability to check otherwise eligible media gets 503. A 202 receipt can still end in `failed`.
- The worker independently rechecks current permission, tenant, namespace, canonical source, pinned Media object, decoder epoch, visibility and the exact coordinate mapping. It pins full adjacent Media-indexed CMAF segments and their matching init, atomically with the ready state and job lease checkpoint. It does not re-encode the clip; where needed the recording integrator makes a durable reference to its verified bytes.
- This first worker does not widen a request. A clip may fail to materialize if its range is only in RAM, if the durable bytes disappear or if either requested boundary falls inside a segment. HLS must be on before publishing a clip.
- When a timeline-created clip's own refs go missing, it never falls back to a changing source timeline. Timeline-created clips cannot enter the legacy re-cut, retry sweep, trim or public-visibility paths.

Run `npm test -- utc-timeline-clips` and existing clip/timeline and jobs suites. The regression uses synthetic private fixtures, proves acceptance/job rollback, lease fencing, canonical ownership, both time axes and exact pinning, and calls no external services. Measure capture CPU, ring retention, live-edge lag, seek first-frame latency and origin requests per viewer separately before claiming a runtime performance result.
