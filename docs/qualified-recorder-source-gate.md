# D17 dedicated recorder source (dark delta)

The authority keeps the existing native Media object's ID, owner, lifecycle,
part fence, expiry, journal proof and retry semantics. This change only adds a
separate attachment kind. It mounts no routes, starts no job, installs no
credentials or grants, and has no source issuer or worker integration. The
constructor still refuses dedicated requests unless an internal caller opts
in explicitly. Do not enable that option in a deploy, recorder, web unit or
config until the outstanding conditions below hold.

## Attachment and isolation

- The dedicated request uses an opaque source ID and must not have a legacy
  VOD ID. The part has the former and a SQL NULL for the latter. A canonical
  broadcast cannot silently switch member source kinds on resume. Sources
  and one-use receipts live only in the explicitly qualified private schema,
  never the legacy VOD, storage location, or legacy reservation namespace.
- Admission locks the native object and broadcast before the dedicated
  source and reservation. It checks exact Network subject, native object,
  individual Live row, logical source and current canonical visibility, then
  the reservation digest and deadline. Missing or unauthorized private
  infrastructure is unavailable, not a fallback. A part and its receipt commit
  together with the outbox; legacy receipt fingerprints are unchanged.
- The source/part stores no filesystem path, bucket key, credential or public
  locator. A fresh authorized heartbeat under the active epoch and actual
  recorder ownership still precedes any write. Historical replay cannot
  reauthorize writing. Playback and Chat remain outside this slice.
- Separate database roles and schema/row privileges must prevent legacy
  runtime DML from issuing or claiming dedicated receipts or changing bound
  private sources. Do not grant a general web/job role access to the private
  namespace. Restrict any shared lifecycle/table privileges to what the legacy
  guard actually reads; deploy no broad DDL permissions to a runtime role.
- Use a dedicated recorder OS identity and inaccessible State/Runtime
  directories, a separately credentialed private bucket, and no shared
  mounts, env secrets, inherited file handles or generic location entries.
  Prove denied list/read/write/delete at the installed provider, process and
  DB role boundaries. The local proof's DB role checks are real PostgreSQL;
  sibling spool and separate object-storage credential checks are fixtures,
  not production IAM verification.

## Deliberate deletion must still complete

Legacy boot health, tenant/admin deletion and retired VOD cleanup keep
working on legacy media; they cannot identify a dedicated part as a VOD
or delete its spool by that route. Legitimate Network account erasure must
still tombstone the canonical native object, which blocks reads, heartbeats
and appends immediately. Account tombstoning persists a dedicated recorder
revocation in the same native-object transaction. Account handling also
fences dedicated objects already tombstoned before it ran. Ordinary restore and a
later stale ready projection cannot reopen that authority; this does not
advance logical End. It does not acquire the private recorder's byte
ownership. Media therefore withholds final erasure confirmation, and the
regular native purge will not claim these bytes are gone. No generic
cleanup deletes the private source, receipts, or spool.

**Production gate:** Implement an authorized dedicated eraser before any
real source admission. It must persist a resumable idempotent erasure
request tied to the verified account/subject and immutable broadcast IDs;
revoke live grants and fence a real writer; respect holds; then obtain
verified private spool, index, cache, provider/replica and backup-retention
disposition. It needs an auditable safe tombstone/receipt so that a later
legacy confirmation knows which protected parts have actually been erased
or legitimately retained. The dark option has no such worker or completion
receipt: never set it true for a live account or treat repeat pending as
successful. Do not renew access to a tombstoned object or produce a logical
End notification from generic byte deletion.

## Non-stacked integration order

This local delta builds on the unpushed dark authority proof, not on
#658's code. Reapply it from fresh current main only after the first
authority PR and #658's exact 0039/0040 have landed and the numeric schema
ledger can advance through 0041 to 0042. Confirm those checksums and
dependency pins. Merge/deploy only with the usual release authority;
there is no production permission in this proof.

Numbered 0042 only adds the distinct part-ID column/check/index in Media's
usual schema and durable revocation marker, so named-schema CI and the restricted migrator do not
need CREATE SCHEMA. The reviewed, separately administered SQL at
deploy/sql/qualified-recorder-source-schema.sql would provision the private
namespace plus foreign keys on the real Media public schema. It is not
auto-discovered by the app or migrations, grants no role, and deliberately
rejects an existing namespace rather than trusting an unknown owner.
Before a separate rollout, verify database role grants and source issuer,
positive/negative Mixed-Mode compatibility, approved D18 storage and
operator erasure, real installed units, private storage policy, and that a
canonical deletion cannot falsely confirm completion. A prior binary that
does not know about the dedicated erasure barrier is not a safe rollback
once a dedicated part exists.
