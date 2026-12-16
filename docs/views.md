# Views: one store, two counts

OpenVibe.Media counts views for anything on any OpenVibe site, and for community apps too: a recording, a clip, a
picture, a live stream, a chat server or channel, a feed card, a post. Every number has two sides:

| | **Views** (public) | **Real** (the creator, admins, first-party services) |
|---|---|---|
| Counts | Every time it was seen: a card half on screen for a second (`impression`), a hover `preview`, a page or room `open`, a play or replay (`watch`/`live` with `start: true`), or a bot | A person or anonymous session that actually watched: 3 s of play, 5 s live, 5 s on a page or in a room, 10 s of a preview. Once per 30 minutes; at most 3 anonymous people per address, item and day |
| Repeats | One per person and kind of seeing per gap (impression 5 min, preview and open 1 min, a replay 10 s); a bot once an hour per item | One per 30 minutes; **people** counts each person once, ever |
| Bots | Counted | Never |

The real side also has:
- **engaged**: 30 s or a third of the length; 60 s live or in a room;
- **completed**: 90 % of the length;
- **watch_seconds**: time spent, with the average per person;
- **click_through**: real views per impression;
- **real_share**: real views per public view;
- **bot_share**;
- **by_site**: every number split by the site that delivered it.

## Record

```http
POST https://openvibe.media/api/v1/views
Content-Type: application/json
Authorization: Bearer <a person's Network token>      (optional: without it, send `session`)

{ "events": [
  { "ref": { "service": "live", "kind": "clip", "id": "123", "site": "live", "creator": "<canonical subject>" },
    "how": "impression", "seconds": 1, "session": "<the page's random id>" },
  { "ref": { "service": "live", "kind": "clip", "id": "123", "site": "live" },
    "how": "watch", "start": true, "seconds": 0, "of_seconds": 42, "session": "…" }
] }
```

- **`ref`** names the item in its owner's space:
  - `service` and `kind` are lowercase ids;
  - `site` is the site that showed it;
  - `creator` is the owner's Network canonical subject, which lets the owner's own token read the real numbers.
- **`how`** is one of `impression`, `preview`, `open`, `watch` or `live`.
  - `bot` (with `agent`, the crawler's name) is accepted only with a first-party service token. A site server sends it when a crawler fetched the item's page.
- **`seconds`** is cumulative for the session and item, so a heartbeat resends the growing number. Send `start: true` on each play or replay.
- **Limits:** up to 20 events a call; a person 180 events a minute; an address 600.
- **The answer:** `{ results: [{ accepted, public, counted, engaged, reason? }] }`, where `counted` is a real view. It never says whether an item exists.

## Read

```http
GET /api/v1/views/counts?service=live&kind=clip&id=123            → { ref, counts: { views, peak_concurrent } }
GET /api/v1/views/counts?service=live&kind=clip&ids=1,2,3          → { counts: { "live:clip:1": … } }
GET /api/v1/views/counts?…&real=1   (creator's or admin's token, or a service token) → counts.real { … , by_site }
GET /api/v1/views/aggregate?scope=item|creator|site&id=&days=30&real=1
GET /api/v1/views/aggregate?…&creator=<subject>&by_day=1&item_id=&offset_days=
```

- **Aggregate filters:** `creator=<subject>` narrows to one creator's items — `scope=item&creator=…` is their top items
  (`limit`, default 20 by Report), `scope=site&creator=…` their views by site (the site-day rows carry the creator
  too). `scope=creator` without `id` lists every creator (a service or an admin only). `service`, `kind` and `item_id`
  narrow any scope (for example `scope=site&service=&kind=&item_id=` for one item's views by site). `offset_days=N`
  moves the window N days back (the period before). `by_day=1` adds `daily: [{ day, views, peak_concurrent, …real }]`,
  oldest first, for the same window and filters; `totals` sums every matching row, not only the `limit` returned.
- **Real with a creator filter:** a creator's site breakdown is not open stats — it needs the creator, an admin or a
  first-party service token, exactly like `scope=creator`.

- **Public answers** carry `views` and the live `peak_concurrent` only, and are cached for 30 s.
- **Real answers** are `private, no-store`.
- **Who gets the real numbers from `aggregate`:**
  - a service or an admin;
  - a person for their own `scope=creator`;
  - anyone for the site totals (`scope=site`, the open stats).

Apps that read Media's VOD, clip and recording routes add `?real=1` only after checking that their viewer is the creator
or staff.

## Privacy

- **The item's counters** keep no identifier.
- **The actor table** keeps a keyed hash of the person's canonical subject or the anonymous session id.
- **The per-address cap** hashes the address under a salt made from the secret and the UTC day. The salt is never stored, the rows are deleted after 2 days, and the same address cannot be matched across days or items.
- **No address, user agent or raw session id** is stored, logged or put in an event.

## Events

- `media.viewed@1`: one per real view.
- `views.milestone@1`: an item's real `people` total crossed 10, 100, 1,000 or 10,000 for the first time, once per item and milestone, ever (only for items with a creator; no viewer is named).
- `media.engaged@1`: the first engagement per person.
