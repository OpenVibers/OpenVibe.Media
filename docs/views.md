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
- **Developer-app tokens** (including sandbox tokens) are public-read only here; they cannot record views.
  Anonymous browser sessions and signed-in people still use the normal beacon.
- **`seconds`** is cumulative for the session and item, so a heartbeat resends the growing number. Send `start: true` on each play or replay.
- **Limits:** up to 20 events a call; a person 180 events a minute; an address 600.
- **The answer:** `{ results: [{ accepted, public, counted, engaged, reason? }] }`, where `counted` is a real view. It never says whether an item exists.

## Every `how` at a glance

The numbers in this table are the constants in `server/views/unified.js` (`PUBLIC_GAP_MS`, `BOT_GAP_MS`,
`REAL_SECONDS`). `seconds` is cumulative for the session and item. A `watch` or `live` event with `start: true` (a
play or replay) adds a public view under its gap; without `start`, it adds one only after the 30-minute view window
(`WINDOW_MS`). `of_seconds` is the item's length, needed for `completed` and the shortened engagement threshold.

| `how` | What counts | Public gap | Real seconds | Example POST body |
|---|---|---|---|---|
| `impression` | A card at least half on screen for a second (`seconds: 1`) | 5 min | — (never real) | `{"events":[{"ref":{"service":"live","kind":"clip","id":"123","site":"live","creator":"usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W"},"how":"impression","seconds":1,"session":"anon_event_01"}]}` |
| `preview` | A hover or muted preview started; `seconds` is preview time watched | 60 s | 10 s | `{"events":[{"ref":{"service":"live","kind":"clip","id":"123","site":"live","creator":"usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W"},"how":"preview","seconds":12,"of_seconds":42,"session":"anon_event_01"}]}` |
| `open` | A page or room opened; `seconds` is time on it | 60 s | 5 s | `{"events":[{"ref":{"service":"live","kind":"clip","id":"123","site":"live","creator":"usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W"},"how":"open","seconds":5,"session":"anon_event_01"}]}` |
| `watch` | A VOD, clip or recording played or replayed (`start: true`); `seconds` is cumulative played time (a seek does not add) | 10 s | 3 s | `{"events":[{"ref":{"service":"live","kind":"clip","id":"123","site":"live","creator":"usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W"},"how":"watch","start":true,"seconds":3,"of_seconds":42,"session":"anon_event_01"}]}` |
| `live` | A live stream played (`start: true`); `seconds` is cumulative played time | 60 s | 5 s | `{"events":[{"ref":{"service":"live","kind":"stream","id":"456","site":"live","creator":"usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W"},"how":"live","start":true,"seconds":5,"session":"anon_event_01"}]}` |
| `bot` | A crawler fetched the item's page (or the request's user agent says bot), sent from a first-party server with its service token; `agent` is the crawler's name | 60 min, per bot and item (`BOT_GAP_MS`) | — (never real) | `{"events":[{"ref":{"service":"media","kind":"vod","id":"42"},"how":"bot","agent":"Googlebot","seconds":0}]}` |

## Read

```http
GET /api/v1/views/counts?service=live&kind=clip&id=123            → { ref, counts: { views, peak_concurrent } }
GET /api/v1/views/counts?service=live&kind=clip&ids=1,2,3          → { counts: { "live:clip:1": … } }
GET /api/v1/views/counts?…&real=1   (creator's or admin's token, or a service token) → counts.real { … , by_site }
GET /api/v1/views/aggregate?scope=item|creator|site&id=&days=30&real=1
GET /api/v1/views/aggregate?…&creator=<subject>&by_day=1&item_id=&offset_days=
```

- **When it was computed:** every aggregate answer carries `computed_at`, the ISO time Media computed it from. The
  window's `from`/`to`, the 48 hours of `by_hour=1` and the 90 s of `now=1` all come from that one clock, so an answer
  never mixes two days. A public answer may come from a cache (up to 60 s), so a reader that shows how fresh the
  numbers are (Report's "Updated …") should show `computed_at`, not the time it read the answer.
- **Aggregate filters:** `creator=<subject>` narrows to one creator's items — `scope=item&creator=…` is their top items
  (`limit`, default 20 by Report), `scope=site&creator=…` their views by site (the site-day rows carry the creator
  too). `scope=creator` without `id` lists every creator (a service or an admin only). `service`, `kind` and `item_id`
  narrow any scope (for example `scope=site&service=&kind=&item_id=` for one item's views by site). `offset_days=N`
  moves the window N days back (the period before). `by_day=1` adds `daily: [{ day, views, peak_concurrent, …real }]`,
  oldest first, for the same window and filters; `totals` sums every matching row, not only the `limit` returned.
- **Which crawlers looked:** `by_agent=1`, with `scope=item` for one item or `scope=creator&id=` for a creator's
  items, adds `bots: [{ agent, views }]`, most first, at most 20. The agent is the crawler's name from its user agent
  (Googlebot, GPTBot, ClaudeBot …) or the name a site server reported. Only real answers carry it (the creator, an admin
  or a service), never a whole site's. Each crawler counts once per item an hour, like `bot_views`.
- **By hour:** `by_hour=1`, with `scope=item` for one item or `scope=creator&id=` for a creator's items, adds
  `hours: [{ hour, views, engaged }]`, the last 48 UTC hours oldest first with zero hours included. `hour` is
  `YYYY-MM-DDTHH`. It counts real views only (never impressions, previews, opens or bots), and only real answers carry it.
- **By kind:** `by_kind=1` adds `by_kind: [{ service, kind, views, peak_concurrent, …real }]` grouped by `service` and `kind` for the same scope and filters (the creator's or an item's views split by what kind of thing they were); real fields appear only on real answers.
- **Network-wide people:** `people=1` with `scope=creator` and no id (a service or admin only, never public) answers the same new/returning split across every item, grouped by actor — the network total a home page may quote. Optional `service`/`kind`/`item_id` filters narrow it the same way.
- **Chat posts:** a `chat` event (a message posted in a chat room) adds no public view and no watch time. It counts the poster as a real person at once, engages them, and adds one to the real-only `chats` counter per actor per day. With `people=1` and `service=chat`, the people answer also carries `chat: {chatters, lurkers}` for the window — poster in the window vs opened-only — under the same under-5 floor.
- **Watching now:** `now=1` adds `totals.live_now` — distinct people with a live heartbeat (`live: true`) in the last 90 seconds (`LIVE_WINDOW_MS`, the same window the live peak is raised from), where a real play/replay starts a new page baseline and only live heartbeats showing further playback in that page renew a viewer (a first heartbeat at 0 s without a start is not playback: no watching-now and no live peak until real playback) — and `live_busiest`, the item with the most of them (`{service, kind, item_id, live_now}`, counts only, never a person). Bare site totals (`scope=site`, no filters) are open stats anyone may read; anything narrower (one item, one creator) is a real answer only, like `people=1`. Actors carry no delivering site, so a site filter cannot narrow the now count; service/kind/item filters and a creator (through their items) can.
- **New vs returning people:** `people=1`, with `scope=item` for one item or `scope=creator&id=` for a creator's items,
  adds `people: { total, new, returning }` for the window: people seen in it (`last_view_ms` inside it), where a new
  person's first watch (or earliest first watch across the creator's items) is inside the window and a returning
  person's is before it. "returning" means first seen earlier within the 30 days Media remembers a viewer; someone back
  after longer counts as new. Only counts are returned, never actor ids. Below 5 people it answers
  `people: { total, hidden: true }` (the same privacy floor as the retention curve), and only real answers carry it.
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

## Reading your numbers

Two numbers, two meanings:

- **`views`** is public and counts every time the item was seen — impressions, previews, page or room opens, plays and
  replays, and bots too. The same person can be counted again after a kind's gap, so `views` is sightings, not people.
- **`people`** is real and counts distinct real people (or anonymous sessions) only, once ever per item. A person
  becomes one after actually watching — 10 s of preview, 5 s on a page or in a room, 3 s of a play, 5 s live — and a
  real view counts at most once per 30 minutes per person and item. Anonymous people are capped at **3 per address,
  item and day** (`ADDR_PEOPLE = 3`), and bots are never people. The rest of the real side (`watched`, `engaged`,
  `completed`, `watch_seconds`, `avg_watch_seconds`, `click_through`, `real_share`, `bot_share`, `completion`,
  `by_site`) describes what those people did.

The real numbers are for the item's creator, an admin or a first-party service token — never show them publicly.

- **`/counts?real=1`** — one item's real numbers: `GET /api/v1/views/counts?service=live&kind=clip&id=123&real=1` with
  the creator's own Network token returns `{ ref, counts: { views, peak_concurrent, real: { people, watched, engaged,
  completed, watch_seconds, …, by_site } } }`. Several items at once: `?refs=<JSON [{service,kind,id}]>&real=1` (at
  most 50 refs a call).
- **`report.me`** — the creator's whole Report (OpenVibe.Report): signed-in totals, the period before and its change %,
  the funnel (impressions → views → watched → engaged → completed), the share by site, by day and the top 20 items:
  `GET https://openvibe.report/api/v1/views/me?days=7|30|90` with the person's token, or from the SDK:
  `await require('openvibe-sdk/views').report.me({ token, days: 30 })`.
- **The SDK's `views.counts`** — the same read for servers and community apps:
  `const views = require('openvibe-sdk/views'); const map = await views.counts(refs, { token, real: true });` (up to
  50 refs a call, split automatically) returns `{ counts: { "service:kind:id": counts } }`. Without `real` (and a
  token) it returns the public side only.

## Privacy

- **The item's counters** keep no identifier.
- **The actor table** keeps a keyed hash of the person's canonical subject or the anonymous session id. Its detailed
  windows, including times, watch progress and the new/returning split, still expire after 30 days.
- **Lifetime membership** keeps only an item-scoped digest of that already keyed actor, plus three yes/no qualifications:
  counted as a person, engaged, completed. No address, raw session, subject, delivering site, timestamp or reusable
  cross-item actor key is stored there. These bits last with the item’s aggregate counts and prevent those three totals
  from increasing for the same remembered viewer after the detailed window expires. Account erasure removes the signed-in
  viewer's membership; deleting an item's aggregate removes its membership. Existing aggregate numbers are not decremented.
  Anonymous sessions remain sessions, not durable identities of people across browsers. Previously pruned identities
  cannot be reconstructed; existing totals are preserved, and the guarantee applies to qualifications still present at
  migration or remembered afterwards. An old serving version does not use the new membership when counting; the new
  guarantee begins when the new writer is in use.
- **The per-address cap** hashes the address under a salt made from the secret and the UTC day. The salt is never stored, the rows are deleted after 2 days, and the same address cannot be matched across days or items.
- **No address, user agent or raw session id** is stored, logged or put in an event.

## Events

- `media.viewed@1`: one per real view.
- `views.milestone@1`: an item's real `people` total crossed 10, 100, 1,000 or 10,000 for the first time, once per item and milestone, ever (only for items with a creator; no viewer is named).
- `media.engaged@1`: the first engagement per person.

## Watch-time curve

`GET /api/v1/views/retention?service=&kind=&id=` → `{ "buckets": [people … 20] }`

- Each bucket is 5 % of the item's length (`of_seconds`): bucket 0 is 0–5 %, bucket 19 is 95–100 % (the furthest point reached is clamped to the last bucket).
- A real viewer sits in exactly one bucket per item — their furthest point on a `watch` event with `of_seconds`. When they go further they move from the old bucket to the new one in the same transaction as the count. Live streams, previews, opens and events without `of_seconds` are never bucketed.
- Only the item's creator, an admin or a first-party service reads it (the same rule as `real=1`); anyone else gets 403.
