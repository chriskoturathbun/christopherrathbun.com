# Montage — QR-code photo collection with a live slideshow

**Routes:** `christopherrathbun.com/montage` (host app), `/m/<token>` (guest page),
`/m/<token>/show` (slideshow). The `/m/*` guest routes also answer on
`partyplusone.com` for montages attached to a party.
**Date:** 2026-12-19

## What it is

A host makes a montage and gets a QR code. Guests scan it, land on a page with
no app and no sign-up, and add photos and short videos from their camera roll
(phone) or by drag-and-drop (desktop). During the party a slideshow runs on a
TV or laptop: new uploads join the rotation within seconds, over royalty-free
background music that can be switched off. Anyone with the link can browse the
gallery; afterwards the host downloads every original.

Montage stands on its own, and a Party Plus One host can switch it on for an
event. It is the same feature in both places.

## Goals

- Scan → upload in under ten seconds, with nothing to install or sign up for.
- Uploading feels smooth: pick 20 photos, see each one progress, walk away.
- The slideshow is fun at a party: instant, full-screen, music, no reload.
- The host keeps everything: full-resolution originals, downloadable.

## Non-goals

- Editing, filters, captions on photos, likes or comments.
- Guest accounts or guest identity beyond an optional first name.
- Long videos. Anything over 10 seconds is refused.
- Server-side transcoding.

## Anti-goals (failure even if it "works")

- One bad file stops a batch. Rejection is per file, never per batch.
- An embarrassing photo stays on the TV because the host can't remove it fast.
- Montage gets tangled into party tables so it can't stand alone or move to its
  own domain later.
- Strangers can create montages and fill storage.

## Decisions

| Decision | Call | Why |
|---|---|---|
| Moderation | Instant publish; host hides any item from their phone, and it drops off the slideshow and gallery on the next poll (≤ 5 s). | The user chose instant; hiding is the safety valve. |
| Who creates | Signed-in (Clerk, same as Parties/Dreamlist). Guests never sign in. | Stops strangers filling R2. |
| Music | Generated in the browser with Web Audio. Several moods, host picks one, on/off toggle on screen. | Royalty-free by construction, nothing to license or download. Real tracks can be added later as files. |
| Live updates | Slideshow polls a small feed every 4 s; unchanged feeds answer with a version match and no list. | Works on any TV browser; no Durable Object needed at party scale. |
| Upload transport | Through the worker straight into R2, streamed (`request.body` with a known length). 100 MB per file. | Matches the Workers request-size limit; no R2 S3 credentials needed for presigned URLs. |
| Display copies | Made on the guest's phone: images are resized to ≤ 2048 px JPEG; videos get a poster JPEG. Originals are kept untouched. | Slideshow and gallery stay fast; the album keeps full quality. |
| HEIC | If the browser can't decode it (desktop Chrome), lazy-load `heic2any` to make the display copy; the HEIC original is kept. If that fails too, the item is stored without a preview: it's in the album, not the slideshow. | iPhone Safari usually hands over JPEG anyway; this covers the rest. |
| Video length | Read on the guest's device from video metadata before upload; > 10 s is refused for that file only. The server also refuses a declared duration over 10.5 s. | Fast feedback; a determined user could lie, which is acceptable for party photos. |
| Album download | Built in the host's browser (`client-zip`), streamed to disk where the browser supports a save picker, otherwise split into ≤ 500 MB parts. | Server-side zipping of gigabytes would hit Worker CPU limits. |
| QR code | Generated in the browser (`qrcode-generator`), downloadable as PNG and as a printable card. | No server work, crisp at any size. |

## Data model (D1, created on demand)

```
montages
  id TEXT PK, owner_clerk_id, owner_name, title, emoji,
  event_id TEXT NULL          -- optional link to party_events.id; no FK, no party columns
  token TEXT UNIQUE           -- public guest/slideshow token
  status 'open' | 'closed'    -- closed refuses new uploads
  music_on INT, music_track TEXT, slide_seconds INT,
  version INT                 -- bumped on any change the slideshow must see
  created_at, updated_at

montage_items
  id TEXT PK, montage_id, upload_key TEXT   -- per-item secret the uploader uses to send parts
  kind 'photo' | 'video', content_type, original_key, original_bytes,
  display_key, display_type, width, height, duration_ms,
  uploader_name, hidden INT, state 'pending' | 'ready' | 'failed',
  created_at
```

R2 (existing `PARTY_UPLOADS` bucket), under `montage/<montageId>/<itemId>/{original.<ext>, display.jpg}`.

Caps: 3,000 items and 25 GB per montage, 100 MB per file, 300 uploads per hour per montage from one IP.

## Upload protocol

1. `POST /montage/api/m/<token>/items` with JSON `{kind, contentType, bytes, durationMs, width, height, name}`: validates (type, size, duration, montage open, caps) and returns `{id, uploadKey}` or a per-file error.
2. `PUT /montage/api/m/<token>/items/<id>/display` (≤ 8 MB JPEG) with header `x-upload-key`. The item now appears in the slideshow and gallery.
3. `PUT /montage/api/m/<token>/items/<id>/original` with the original bytes. The item is `ready`.

Each step retries with backoff (3 tries). The client runs 3 files at once. Every file has its own row: queued → uploading (progress %) → done, or a plain-language error. Failed files can be retried and never block the others.

## Public API (token-scoped)

- `GET /montage/api/m/<token>` returns the montage's public face (title, emoji, open/closed, party title if any).
- `GET /montage/api/m/<token>/feed?v=<version>` returns `{version, music, slideSeconds, items:[{id, kind, display, original, w, h}]}`, or `{version, unchanged:true}`.
- `GET /montage/media/<montageId>/<itemId>/<display|original>` streams from R2 with Range support (Safari video needs it). Hidden items return 404.

## Host API (Clerk)

- `GET/POST /montage/api/montages` lists or creates. Create accepts `event_id`, and is allowed only for that event's host or a co-host. One montage per event.
- `GET/PATCH /montage/api/montages/<id>` gets or updates title, emoji, status, music, slide speed.
- `PATCH /montage/api/montages/<id>/items/<itemId>` sets `{hidden}`. `DELETE` removes the item (and its R2 objects).
- `GET /montage/api/montages/<id>/items/<itemId>/original` returns the original for album download, including hidden items.

## Pages

- `/montage` is the host app: sign in, your montages, create, and a montage's detail. Detail shows the QR (download/print), links (guest, slideshow), settings (music, speed, open/closed), a live grid of uploads with one-tap hide, and Download album.
- `/m/<token>` is the guest page: title, a big "Add photos & videos" button (camera roll on phones), a drop zone on desktop, an optional first name, per-file progress, and the gallery below. Includes Open Graph tags so the link unfurls.
- `/m/<token>/show` is the slideshow: full-screen, a "Tap to start" screen (needed for audio and fullscreen), crossfading slides, Ken Burns on photos, videos played muted under the music, newest uploads jump the queue, a corner QR so the room keeps uploading, and a music toggle.

## Party Plus One integration

- Party host detail gets a **Montage** card: "Turn on Montage" creates a montage linked to the event. Once on, it shows the QR, guest and slideshow links, and "Manage" (opens `/montage` on that montage).
- The guest invite page (`/e/<token>`) shows an "Add your photos" button when the event has an open montage.
- Parties touches Montage only through one exported function, `montageForEvent(env, eventId)`. Montage reads `party_events`/`party_cohosts` only to check host rights when linking. Nothing about montage lives in party tables.

## Testing

- `test/montage.test.mjs` unit-tests the pure helpers: validation (type, size, duration, per-file decisions), key building, Range parsing, feed shaping, and the dev-user gate.
- Browser verification under `wrangler dev` with `MONTAGE_DEV_USER`: phone viewport upload of a mixed batch (photos plus an over-length video, only the video rejected), slideshow on desktop picking up a new upload live, host hide removing it, party integration.

## Left to the builder

Visual details within the Party Plus One look (dark glass, purple/pink accent), music presets, and slide timing defaults.
