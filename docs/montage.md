# Montage

QR-code photo collection with a live slideshow. Hosts manage montages at
`christopherrathbun.com/montage`; guests use `/m/<token>`; the slideshow is
`/m/<token>/show`. Design: `docs/superpowers/specs/2026-12-19-montage-design.md`.

## How it works

- **Host** (Clerk sign-in) creates a montage and gets a QR code, a printable
  sign, an upload link and a slideshow link. They can close uploads, pick the
  music and slide speed, hide or delete any item, and download every original
  as a zip.
- **Co-owners**: the creator adds people by email (up to 10). When they sign
  in with that email the montage is in their list, and they can do everything
  except delete it or change who the co-owners are; they can leave. No email
  is sent — same model as Party Plus One co-hosts. Party montages are also
  managed by the party's host and co-hosts.
- **Guest** scans, optionally types a first name, and picks photos/videos (or
  drops them on desktop). Each file is checked on its own: any photo of any
  size, videos up to 10 seconds, 100 MB per file. A refused file never stops
  the rest of the batch.
- **Slideshow** polls every 4 s. New uploads jump the queue with a "New from …"
  banner; hidden items leave the screen within a couple of seconds. Music is
  generated in the browser (Web Audio), so it is royalty-free; the host sets
  the default and the screen has its own on/off.

## Party Plus One

A party host clicks **Turn on Montage** on the event page. The montage is a
separate record with `event_id` pointing at the party; party tables are never
written. The guest invite (`/e/<token>`) then shows **📸 Add your photos**.
Every montage — party or standalone — hands out `partyplusone.com/m/<token>`
links; old `christopherrathbun.com/m/…` links (printed QR codes) redirect there
permanently. The host app is linked as `partyplusone.com/montage`, which
forwards to christopherrathbun.com/montage for sign-in until Clerk runs on
partyplusone.com.

## Files

| What | Where |
|---|---|
| Worker module (API, uploads, media, pages) | `src/montage.js` |
| Upload rules shared by browser and worker | `public/montage/rules.js` |
| Guest page | `public/montage/up.html`, `up.js` |
| Slideshow + music | `public/montage/show.html`, `show.js`, `show.css`, `music.js` |
| Host app | `public/montage/index.html`, `host.js`, `host.css` |
| QR codes | `public/montage/qr.js` (loads `qrcode-generator` from jsDelivr) |
| Tests | `test/montage.test.mjs` |

Storage: D1 tables `montages`, `montage_items`, `montage_owners` (created on demand); files in the
`PARTY_UPLOADS` R2 bucket under `montage/<montageId>/<itemId>/`.

## Uploads, step by step

1. The phone reads each file (video length, image size) and makes a ≤ 2048 px
   JPEG preview, one file at a time in pick order. Phones would run out of
   memory decoding a whole batch at once. HEIC the browser can't read is
   converted with `heic2any`, loaded only when needed.
2. `POST /montage/api/m/<token>/items` registers the item, or refuses it with
   a reason.
3. `PUT …/items/<id>/display` sends the preview, so the item is on the slideshow
   right away. Then `PUT …/items/<id>/original` streams the untouched original
   into R2.

Each step retries on network errors; a file that still fails gets a Retry
button and resumes on the same item.

## Local development

```bash
npx wrangler dev --port 8793 --ip 127.0.0.1 --persist-to <some-dir> \
  --var "MONTAGE_DEV_USER:user_dev_chris|Chris Rathbun|chris@example.com"
node test/montage.test.mjs
```

`MONTAGE_DEV_USER` stands in for a Clerk session, only for requests without
Cloudflare's `cf-ray` header, so it can never work on the deployed worker. The
test suite fails if it is ever added to `wrangler.toml`.

## Known limits

- Video length is checked on the guest's device; the server enforces the
  declared length, so a modified client could lie. Acceptable for party photos.
- A video a TV browser can't decode (some iPhone HEVC `.mov` files on non-Apple
  TVs) plays as its still poster on the slideshow; the original is still in the
  gallery and album.
- Album zips are built in the host's browser: streamed straight to disk in
  Chrome/Edge, split into ≤ 500 MB parts elsewhere.
