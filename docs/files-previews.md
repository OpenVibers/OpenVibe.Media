# Previews of files (`file-view@1`)

Step D of "Files everywhere" (ask 166): Media says what is in a file, once, for every site. The model is
`file-view@1` from `openvibe-shared/files` (its `docs/files.md`); sites draw it with `openvibe-shared/ov-files.js`.

```
GET  /api/v1/previews/:id          med_… or att_…  -> the model
POST /api/v1/previews  { ids }     at most 50      -> { previews: [model, …] }, only the ones this reader may open
```

**Who sees what** is the rule Media already has for the bytes:

| File | Who gets its preview |
|---|---|
| a `med_…` object, public or unlisted, ready, not in review, not in a sandbox tenant (`GET /o/:id`) | everyone |
| a `med_…` object that is private, or in a developer-project sandbox | its owner (`owner_subject`) only |
| an `att_…` attachment that has not expired (`GET /a/:id/:name`) | whoever holds its id |

Anything else is the same 404 as a missing id; `POST` leaves it out of the list. **Findings** (how many e-mail
addresses, IPs, phone numbers, cards and keys, and where, never a value) are in the answer for the file's owner only
and are left out of every other answer.

**Caching.** A public answer has an `ETag` (`If-None-Match` answers 304), `Cache-Control: public, max-age=300`, and
`Access-Control-Allow-Origin: *`. An answer with the owner's findings, a private file's answer and every `POST` answer
are `private, no-store`, with no ETag and CORS for OpenVibe's own origins only.

**Credentials** are optional: a Network user JWT, or a first-party service token holding `media.object.read` that
names its reader in `X-OV-Subject` (a site's server asking for the person in front of it). A token that is not one is 401.
The named person is only the service's word: it makes them the owner (a private or sandbox object, findings) of an
object only in a namespace the token was granted (`media.object.read` for the object's namespace, as every other Media
route), and of an attachment only one that service brought in itself. Anywhere else the service reads as an anon.

**Reading.** The bytes go only through `readSafe()`: a worker thread with a hard stop (8 s) and a memory limit, at
most 25 MB of the file. One object is read once at a time; an asker of newer bytes reads after the reading in flight,
never beside it. Two files are read at a time; an asker waits at most 9 s, then the answer says `pending: true` with "This file is
being read" (never cached) and the reading goes on for the next one who asks. A file that cannot be read still answers a model, with plain words in `problem`. A file whose bytes
are not on this host (only in cold storage) answers `problem` and is read once they are.

**Kept** in `media_file_previews` by (object, reader number) with what the bytes were (their hash). New bytes are read
again. A model from an older reader is answered at once and the file is read again in the background; the new model
replaces it, so a better reader in openvibe-shared renews every old preview by itself.
A model that could not read its file (the hard stop, a reader that failed: it says so in `problem`) is answered for
10 minutes, then the file is read again in the background the same way, so a slow moment does not stick to the file.
A kept model goes with its file: when the object is deleted or purged, the attachment deleted or expired, or the
person's account deleted; a reading that ends after the delete writes nothing.
