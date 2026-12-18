# D17 Media broadcast authority (dark slice)

This slice uses released Contracts 0.472.0 for media.broadcast@1,
media.broadcast-write-result@1 and committed event payloads. It adds no
routes, flags, daemons, new public object IDs, follower notifications,
backfill, metrics, transcript handling or activation. The module requires an
injected Live ownership/intent authority and a trusted durable recorder
verifier; the default HTTP and recorder processes do not install it.

## Invariants and existing integration

- A canonical broadcast is the existing live-owned native media_objects
  med_ row. Each verified individual Live history row has one immutable
  alias. More than one verified Live row can belong to the same broadcast.
  Slot keys, mutable handles, process-local grace and mirror transport
  state are neither IDs nor permission to end it.
- One transaction locks the native object/ACL first, broadcast revision
  second, then its part. Creator End is deliberate; a separately scoped
  expiry wins at exactly the recorded interruption plus 30 minutes.
  Rejoin is strictly before that instant, including after waiting for source
  row/alias locks; it keeps the trusted logical source and advances
  generation. An orphaned writer's interruption uses its durable lease
  expiry or committed seal time, never a later scan time or a guessed
  transport timestamp. Missing retirement evidence cannot open a new grace.
  A heartbeat lapse is never a boot End.
- The durable operation receipt scopes a normalized fingerprint to the
  current authorized owner, object, action and key. Replay reauthorizes
  before lookup. Same intent returns the same receipt without another event;
  changed facts or stale revisions fail closed. An exact open/resume receipt
  can describe a retired generation: before spawning or writing any bytes,
  the dedicated runtime must hold actual local writer ownership and get a
  fresh authorized heartbeat with that same current generation and fence.
  An expired or ended part denies heartbeat and append even on exact replay.
  Existing Events outbox adds
  the internal schema-validated event in the same transaction.
- Writer and reconciliation tokens are hashed. Recovery uses a distinct
  fence and verified retirement of the old byte writer; expired recovery
  tokens cannot be recycled. A fragment proves exact object/epoch/sequence
  and a durable payload digest with positive duration and continuity. The
  first verified decoder receipt fixes the actual timescale and first tick;
  nothing guesses them before FFmpeg starts. A seal verifies the committed
  high-water and chained digest. Only sealed parts are in the replay-safe
  projection. Playback and calibrated UTC remain unknown until verified.
  Empty verified epochs do not publish empty parts.
- Legacy status is HTTP 503/unknown for a protected source until
  authoritative recorder RPC is wired. Both orphan scans, the job runner,
  queue, common legacy finalizer and recording cleanup protect it, even
  after the local writer disappears. Take the in-process legacy finalize
  reservation before asynchronously checking ownership. A seal and an End
  are not permission to discard a source or run the old finalizer; this slice
  has no release command. Only newly reserved Live source rows can start an epoch.
- This is an owner-only internal read and trusted alias lookup, not a
  public endpoint. Historical join/split, former VOD adoption, Chat,
  chapters, public playback and share/ACL parity remain separate.

## Integration gate

**Migration order:** This direct-main local slice reserves 0041. Do not merge
if it auto-deploys, and do not install/run 0041 ahead of D14's 0039 and 0040
(Media #658). The exact SDK migration runner records each numeric migration
and refuses an older missing version once a newer one applied. A numeric
source gap does not make it wait. Verify #658 and its exact checksums on
the target baseline/ledger, reconcile the package pin and rerun D14+17
compatibility checks. The disposable PG ordering rehearsal used the exact
#658 0039/0040 SQL only: correctly ascending 0039, 0040, 0041 applies once;
installing 0041 before those files then refuses the late 0039 as expected.
An older worker lacking the protection checks is not a safe rollback target
while canonical parts are admitted.

**D18 adapter not installed:** Admit a new part and reserve its canonical
fence only after authorizing the trusted individual Live alias/owner/source
intent. A native object with only a legacy owner_user_id (as #658 may issue)
is not sufficient. A trusted Network subject must already be verified and
bound to that same native object; this slice does not backfill ACLs, grant
owner rights, or infer a subject from a numeric row. Bind the returned
immutable journal lineage to the admitted source and actual O_SYNC spool inode. The verifier must attest post-fsync byte facts
from that fenced recorder, not a supplied hash or directory guess, and
must attest the prior writer has retired before granting recovery. The D18
publish callback maps to transactional append under the exact part fence.
Keep spool/ledger until a separately authorized D14 playback and retention
handoff has committed. Do not route a local-map false to the public API.
Require installed-unit, mixed-version, storage error, owner crash, healthy
explicit End, expiry and retry canaries before any production activation.

**Scope-bound admission:** A matching app, numeric Live/VOD IDs and an empty
legacy file are necessary but not source identity evidence. Each new part
requires an expiring, unconsumed reservation from a separately trusted issuer,
bound to the verified Network subject, native Media object, exact Live row,
exact VOD, logical source and current canonical visibility. The backing VOD
must itself stay private even when the canonical object is public. Only its
reservation digest is stored; the authority rechecks the scope while locking both rows,
then consumes it in the same transaction as part and alias admission. A
rollback leaves it unconsumed and an exact authorized idempotent replay does
not consume again. This patch deliberately has no issuer or backfill. Bind
the issuer to independent live-signature/owner/ACL proof and an exclusive,
non-public source namespace before activation. Ordinary legacy reservations
default public and zero-length and may be boot-junk targets; these heuristics
must never manufacture fresh authority.

**Cross-process admission:** No in-flight or existing legacy recording may
be adopted. Admission must have an exclusively reserved source and separate
spool before the source is exposed to a legacy writer. The registry and
in-process guard do not eject a legacy job already beyond its check. Before
allowing mixed writers, add a durable shared source claim acquired before
both admission and any legacy operation with external filesystem effects;
alternatively, keep the canonical source namespace unreachable by all legacy
writers/deleters. Cover health-job hard deletion and boot junk sweep, tenant
and admin VOD deletion, legacy recording binding, failed recorder cleanup and
web shutdown, as well as the guarded finalize and orphan sweeps. Rehearse stale/mixed workers and deletion races with
the real writer before enabling this integration; do not add global locks
to unchanged legacy paths as a substitute for source isolation.

### Review and deployment boundary

This is a draft for code review. Do not merge into an auto-deploying branch until an operator has verified the exact applied Media 0039 and 0040 checksums on the target. The feature switch does not stop boot-time expand migrations. A successful GitHub merge or a release SHA is not a ledger receipt. Keep the authority off until the trusted Live issuer, exclusive recorder ownership, and a current-access stitched playback and Chat proof have passed together.
