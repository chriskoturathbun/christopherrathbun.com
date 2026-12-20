// Montage — QR-code photo collection with a live slideshow.
//
// A host (Clerk sign-in) makes a montage and shares its QR code. Guests open
// /m/<token>, upload photos and short videos with no account, and a slideshow
// at /m/<token>/show plays them as they arrive. A montage may be linked to a
// Party Plus One event, but it owns its own tables: the only things that cross
// the line are `montageForEvent` (read by parties.js) and a host-rights check
// against party_events/party_cohosts when linking.
import { verifyClerkJWT, getClerkUserEmail } from './reminders-clerk.js';
import {
  MAX_FILE_BYTES, MAX_DISPLAY_BYTES, checkFile, normalizeType, kindFor, extForType,
  isInlineType, cleanName,
} from '../public/montage/rules.js';

// Party-sized caps: far above any real party, low enough that a leaked link
// can't run up an unbounded R2 bill.
const MAX_ITEMS_PER_MONTAGE = 3000;
const MAX_BYTES_PER_MONTAGE = 25 * 1024 * 1024 * 1024;
const MAX_UPLOADS_PER_IP_PER_HOUR = 300;
const MAX_MONTAGES_PER_OWNER = 100;
const MAX_COOWNERS = 10;
const MAX_TITLE = 120;

export const MUSIC_TRACKS = ['glow', 'groove', 'dreamy', 'sunny'];
export const SLIDE_SECONDS = [4, 6, 8, 12];

// --- Pure helpers (unit-tested in test/montage.test.mjs) ---

export function normalizeEmail(s) {
  const e = typeof s === 'string' ? s.trim().toLowerCase() : '';
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && e.length <= 254 ? e : null;
}

export function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function mediaKey(montageId, itemId, part, ext) {
  return `montage/${montageId}/${itemId}/${part}.${ext}`;
}

// Parse a single-range `Range` header against an object size. Returns null
// for "no range / serve it all", 'invalid' for an unsatisfiable range, or
// { offset, length }. Multi-range requests are served whole (browsers never
// send them for media).
export function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m) return null;
  const [, a, b] = m;
  if (a === '' && b === '') return null;
  let start, end;
  if (a === '') {
    const suffix = parseInt(b, 10);
    if (!(suffix > 0)) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = parseInt(a, 10);
    end = b === '' ? size - 1 : Math.min(parseInt(b, 10), size - 1);
  }
  if (!(start >= 0) || start >= size || end < start) return 'invalid';
  return { offset: start, length: end - start + 1 };
}

// Validate the metadata a guest sends before any bytes move. Reuses the exact
// rule the browser already applied, so a file the page accepted is accepted
// here, and vice versa.
export function validateItemRequest(body) {
  if (!body || typeof body !== 'object') return { error: 'Bad request.' };
  const contentType = normalizeType(body.contentType, body.filename);
  const size = Number(body.bytes);
  const durationMs = body.durationMs == null ? null : Number(body.durationMs);
  const problem = checkFile({ type: contentType, size, durationMs });
  if (problem) return { error: problem };
  const dim = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 && Number(v) < 100000 ? Math.round(Number(v)) : null);
  return {
    item: {
      kind: kindFor(contentType),
      contentType,
      bytes: size,
      durationMs: kindFor(contentType) === 'video' ? Math.round(durationMs) : null,
      width: dim(body.width),
      height: dim(body.height),
      name: cleanName(body.name),
    },
  };
}

export function sanitizeMontageFields(body, { partial } = { partial: false }) {
  const out = {};
  if (!body || typeof body !== 'object') return { error: 'Bad request.' };
  if (!partial || 'title' in body) {
    const t = typeof body.title === 'string' ? body.title.trim().slice(0, MAX_TITLE) : '';
    if (!t) return { error: 'Give your montage a name.' };
    out.title = t;
  }
  if ('emoji' in body) {
    const e = typeof body.emoji === 'string' ? body.emoji.trim() : '';
    out.emoji = e && [...e].length <= 4 ? e : '📸';
  }
  if ('status' in body) {
    if (!['open', 'closed'].includes(body.status)) return { error: 'Bad status.' };
    out.status = body.status;
  }
  if ('music_on' in body) out.music_on = body.music_on ? 1 : 0;
  if ('music_track' in body) {
    if (!MUSIC_TRACKS.includes(body.music_track)) return { error: 'Unknown track.' };
    out.music_track = body.music_track;
  }
  if ('slide_seconds' in body) {
    const s = Number(body.slide_seconds);
    if (!SLIDE_SECONDS.includes(s)) return { error: 'Bad slide speed.' };
    out.slide_seconds = s;
  }
  return { fields: out };
}

// One slideshow/gallery entry. `display` is what an <img> paints (a phone-made
// JPEG, or the original when the browser can paint it as-is); videos carry
// the original as `video` and the display JPEG as their poster.
export function feedItem(row, montageId) {
  const base = `/montage/media/${montageId}/${row.id}`;
  const display = row.display_key ? `${base}/display`
    : (row.original_key && row.kind === 'photo' && isInlineType(row.content_type) ? `${base}/original` : null);
  return {
    id: row.id,
    kind: row.kind,
    display,
    video: row.kind === 'video' && row.original_key ? `${base}/original` : null,
    original: row.original_key ? `${base}/original` : null,
    w: row.width || null,
    h: row.height || null,
    by: row.uploader_name || null,
    at: row.created_at,
  };
}

// Local development only — the same double gate Dreamlist uses: a var that
// lives in no config file, and a request without Cloudflare's cf-ray header
// (which every request through the edge carries).
export function isLocalDev(request, env) {
  return !!env.MONTAGE_DEV_USER && !request.headers.get('cf-ray');
}

function shortId(len = 12) {
  const a = 'abcdefghjkmnpqrstuvwxyz23456789';
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  return [...buf].map(b => a[b % a.length]).join('');
}

function hexToken(bytes = 16) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Short(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)));
  return [...new Uint8Array(d)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
}

// --- Schema ---

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  const db = env.DB;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS montages (
      id TEXT PRIMARY KEY,
      owner_clerk_id TEXT NOT NULL,
      owner_name TEXT,
      title TEXT NOT NULL,
      emoji TEXT,
      event_id TEXT,
      token TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      music_on INTEGER NOT NULL DEFAULT 1,
      music_track TEXT NOT NULL DEFAULT 'glow',
      slide_seconds INTEGER NOT NULL DEFAULT 6,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')))`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_montages_owner ON montages (owner_clerk_id)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_montages_event ON montages (event_id)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS montage_items (
      id TEXT PRIMARY KEY,
      montage_id TEXT NOT NULL,
      upload_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      content_type TEXT NOT NULL,
      declared_bytes INTEGER NOT NULL,
      original_key TEXT,
      original_bytes INTEGER,
      display_key TEXT,
      display_bytes INTEGER,
      width INTEGER,
      height INTEGER,
      duration_ms INTEGER,
      uploader_name TEXT,
      uploader_ip TEXT,
      hidden INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now')))`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_montage_items_m ON montage_items (montage_id, created_at)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_montage_items_ip ON montage_items (montage_id, uploader_ip, created_at)`),
    // Co-owners, by the email they sign in with — same model as party co-hosts.
    db.prepare(`CREATE TABLE IF NOT EXISTS montage_owners (
      montage_id TEXT NOT NULL,
      email TEXT NOT NULL,
      added_by TEXT,
      added_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (montage_id, email))`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_montage_owners_email ON montage_owners (email)`),
  ]);
  schemaReady = true;
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});

// Party-linked montages hand guests a partyplusone.com link so the whole
// party lives on one domain; standalone ones live on christopherrathbun.com.
function guestBase(env, m) {
  if (m.event_id && env.PARTY_BASE_URL) return env.PARTY_BASE_URL;
  return env.PUBLIC_BASE_URL || 'https://christopherrathbun.com';
}

function links(env, m) {
  const b = guestBase(env, m);
  return { guest: `${b}/m/${m.token}`, show: `${b}/m/${m.token}/show` };
}

async function bump(env, montageId) {
  await env.DB.prepare(`UPDATE montages SET version = version + 1, updated_at = datetime('now') WHERE id = ?`)
    .bind(montageId).run();
}

// --- Identity ---

async function requireUser(request, env) {
  if (isLocalDev(request, env)) {
    const [clerkId, name, email] = String(env.MONTAGE_DEV_USER).split('|');
    if (clerkId) return { clerkId, name: name || null, email: (email || '').toLowerCase() || null, dev: true };
  }
  const auth = request.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;
  const payload = await verifyClerkJWT(auth.slice(7), env);
  if (!payload?.sub) return null;
  const name = [payload.first_name, payload.last_name].filter(Boolean).join(' ') || payload.name || null;
  return { clerkId: payload.sub, name, email: (payload.email || '').toLowerCase() || null };
}

// Clerk's session token carries no email, so it comes from the Backend API —
// once per user per isolate.
const emailCache = new Map();
async function emailOf(user, env) {
  if (user.email || user.dev) return user.email;
  if (emailCache.has(user.clerkId)) return (user.email = emailCache.get(user.clerkId));
  user.email = await getClerkUserEmail(user.clerkId, env);
  if (user.email) emailCache.set(user.clerkId, user.email);
  return user.email;
}

// May this user manage this party event? Its creator or a co-host may. The
// party tables are read, never written.
async function partyEventFor(env, eventId, user) {
  let ev;
  try {
    ev = await env.DB.prepare('SELECT id, title, emoji, host_clerk_id FROM party_events WHERE id = ?').bind(eventId).first();
  } catch { return null; }   // Parties never initialized on this database
  if (!ev) return null;
  if (ev.host_clerk_id === user.clerkId) return ev;
  const email = await emailOf(user, env);
  if (!email) return null;
  const co = await env.DB.prepare('SELECT 1 AS ok FROM party_cohosts WHERE event_id = ? AND email = ?')
    .bind(eventId, email).first().catch(() => null);
  return co ? ev : null;
}

// Who may manage a montage: its creator, anyone it was shared with by email,
// and — for a party montage — the party's host and co-hosts. Sets m.role.
async function loadHostMontage(env, id, user) {
  const m = await env.DB.prepare('SELECT * FROM montages WHERE id = ?').bind(id).first();
  if (!m) return null;
  if (m.owner_clerk_id === user.clerkId) return Object.assign(m, { role: 'owner' });
  const email = await emailOf(user, env);
  if (email) {
    const co = await env.DB.prepare('SELECT 1 AS ok FROM montage_owners WHERE montage_id = ? AND email = ?').bind(m.id, email).first();
    if (co) return Object.assign(m, { role: 'coowner' });
  }
  if (m.event_id && await partyEventFor(env, m.event_id, user)) return Object.assign(m, { role: 'cohost' });
  return null;
}

async function ownersOf(env, montageId) {
  const r = await env.DB.prepare('SELECT email FROM montage_owners WHERE montage_id = ? ORDER BY added_at').bind(montageId).all();
  return (r.results || []).map(x => x.email);
}

async function handleAddOwner(request, env, m, user) {
  let body = {};
  try { body = await request.json(); } catch {}
  const email = normalizeEmail(body.email);
  if (!email) return json({ error: 'Enter a valid email address.' }, 400);
  if (email === (await emailOf(user, env))) return json({ error: "That's you — you already own this montage." }, 400);
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM montage_owners WHERE montage_id = ?').bind(m.id).first();
  if ((n?.n || 0) >= MAX_COOWNERS) return json({ error: `A montage can have up to ${MAX_COOWNERS} co-owners.` }, 400);
  await env.DB.prepare('INSERT OR IGNORE INTO montage_owners (montage_id, email, added_by) VALUES (?, ?, ?)')
    .bind(m.id, email, user.clerkId).run();
  return json({ owners: await ownersOf(env, m.id) });
}

async function handleRemoveOwner(request, env, m, user) {
  let body = {};
  try { body = await request.json(); } catch {}
  const email = normalizeEmail(body.email);
  if (!email) return json({ error: 'Enter a valid email address.' }, 400);
  // The creator removes anyone; a co-owner may only remove themselves.
  if (m.role !== 'owner' && email !== (await emailOf(user, env))) {
    return json({ error: 'Only the person who made this montage can remove co-owners.' }, 403);
  }
  await env.DB.prepare('DELETE FROM montage_owners WHERE montage_id = ? AND email = ?').bind(m.id, email).run();
  return json({ owners: await ownersOf(env, m.id) });
}

async function stats(env, montageId) {
  const r = await env.DB.prepare(
    `SELECT COUNT(*) AS n,
            COALESCE(SUM(COALESCE(original_bytes, declared_bytes) + COALESCE(display_bytes, 0)), 0) AS bytes,
            COALESCE(SUM(hidden), 0) AS hidden
       FROM montage_items WHERE montage_id = ?`
  ).bind(montageId).first();
  return { items: r?.n || 0, bytes: r?.bytes || 0, hidden: r?.hidden || 0 };
}

async function hostView(env, m, role) {
  let event = null;
  if (m.event_id) {
    event = await env.DB.prepare('SELECT id, title, emoji FROM party_events WHERE id = ?')
      .bind(m.event_id).first().catch(() => null);
  }
  return {
    id: m.id, title: m.title, emoji: m.emoji || '📸', status: m.status,
    music_on: !!m.music_on, music_track: m.music_track, slide_seconds: m.slide_seconds,
    event, links: links(env, m), version: m.version, created_at: m.created_at,
    stats: await stats(env, m.id),
    role: role || m.role || 'owner',
    owners: await ownersOf(env, m.id),
  };
}

// --- Exported for Party Plus One ---

// The montage attached to a party event, as the party's guest page needs it,
// or null. Safe to call before Montage has ever been used.
export async function montageForEvent(env, eventId) {
  try {
    await ensureSchema(env);
    const m = await env.DB.prepare(`SELECT * FROM montages WHERE event_id = ? ORDER BY created_at LIMIT 1`)
      .bind(eventId).first();
    if (!m) return null;
    return { open: m.status === 'open', ...links(env, m) };
  } catch {
    return null;
  }
}

// The newest visible photos of each event's montage, for the Party Plus One
// dashboard tiles. { [eventId]: { count, photos: [url…], guest } }. Hidden
// items never appear. Safe to call before Montage has ever been used.
export async function montagePreviewsForEvents(env, eventIds, perEvent = 4) {
  const out = {};
  const ids = [...new Set((eventIds || []).filter(Boolean))].slice(0, 200);
  if (!ids.length) return out;
  try {
    await ensureSchema(env);
    const ms = await env.DB.prepare(
      `SELECT * FROM montages WHERE event_id IN (${ids.map(() => '?').join(',')})`
    ).bind(...ids).all();
    for (const m of ms.results || []) {
      if (out[m.event_id]) continue;
      const [rows, n] = await Promise.all([
        env.DB.prepare(
          `SELECT id, kind, content_type, original_key, display_key FROM montage_items
            WHERE montage_id = ? AND hidden = 0 AND (display_key IS NOT NULL OR original_key IS NOT NULL)
            ORDER BY rowid DESC LIMIT ?`
        ).bind(m.id, perEvent * 2).all(),
        env.DB.prepare(
          `SELECT COUNT(*) AS n FROM montage_items WHERE montage_id = ? AND hidden = 0 AND (display_key IS NOT NULL OR original_key IS NOT NULL)`
        ).bind(m.id).first(),
      ]);
      const photos = (rows.results || []).map(r => feedItem(r, m.id).display).filter(Boolean).slice(0, perEvent);
      out[m.event_id] = { count: n?.n || 0, photos, ...links(env, m) };
    }
  } catch { /* previews are decoration — never fail the dashboard */ }
  return out;
}

// --- Host API ---

async function handleListMontages(env, url, user) {
  const eventId = url.searchParams.get('event_id');
  if (eventId) {
    const ev = await partyEventFor(env, eventId, user);
    if (!ev) return json({ error: 'not found' }, 404);
    const m = await env.DB.prepare('SELECT * FROM montages WHERE event_id = ? ORDER BY created_at LIMIT 1')
      .bind(eventId).first();
    return json({ montage: m ? await hostView(env, m, m.owner_clerk_id === user.clerkId ? 'owner' : 'cohost') : null });
  }
  // Mine, plus any shared with the email I sign in with.
  const email = await emailOf(user, env);
  const rows = await env.DB.prepare(
    `SELECT m.*, CASE WHEN m.owner_clerk_id = ?1 THEN 'owner' ELSE 'coowner' END AS role
       FROM montages m
      WHERE m.owner_clerk_id = ?1
         OR (?2 IS NOT NULL AND m.id IN (SELECT montage_id FROM montage_owners WHERE email = ?2))
      ORDER BY m.created_at DESC LIMIT 200`
  ).bind(user.clerkId, email || null).all();
  const out = [];
  for (const m of rows.results || []) out.push(await hostView(env, m));
  return json({ montages: out, me: { name: user.name || null } });
}

async function handleCreateMontage(request, env, user) {
  let body = {};
  try { body = await request.json(); } catch {}
  let event = null;
  if (body.event_id) {
    event = await partyEventFor(env, String(body.event_id), user);
    if (!event) return json({ error: 'You can only add a montage to a party you host.' }, 403);
    const existing = await env.DB.prepare('SELECT * FROM montages WHERE event_id = ?').bind(event.id).first();
    if (existing) return json({ montage: await hostView(env, existing) });
    if (!body.title) body.title = event.title;
    if (!body.emoji) body.emoji = event.emoji || '📸';
  }
  const { fields, error } = sanitizeMontageFields(body, { partial: false });
  if (error) return json({ error }, 400);
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM montages WHERE owner_clerk_id = ?')
    .bind(user.clerkId).first();
  if ((count?.n || 0) >= MAX_MONTAGES_PER_OWNER) return json({ error: 'You have a lot of montages already — delete an old one first.' }, 429);

  const id = shortId(12);
  const token = shortId(10);
  await env.DB.prepare(
    `INSERT INTO montages (id, owner_clerk_id, owner_name, title, emoji, event_id, token)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, user.clerkId, user.name || null, fields.title, fields.emoji || '📸', event ? event.id : null, token).run();
  const m = await env.DB.prepare('SELECT * FROM montages WHERE id = ?').bind(id).first();
  return json({ montage: await hostView(env, m) }, 201);
}

async function handleUpdateMontage(request, env, m) {
  let body = {};
  try { body = await request.json(); } catch {}
  const { fields, error } = sanitizeMontageFields(body, { partial: true });
  if (error) return json({ error }, 400);
  const keys = Object.keys(fields);
  if (keys.length) {
    await env.DB.prepare(
      `UPDATE montages SET ${keys.map(k => `${k} = ?`).join(', ')}, version = version + 1, updated_at = datetime('now') WHERE id = ?`
    ).bind(...keys.map(k => fields[k]), m.id).run();
  }
  const fresh = await env.DB.prepare('SELECT * FROM montages WHERE id = ?').bind(m.id).first();
  return json({ montage: await hostView(env, fresh, m.role) });
}

async function deleteObjects(env, keys) {
  const list = keys.filter(Boolean);
  for (let i = 0; i < list.length; i += 1000) {
    await env.PARTY_UPLOADS.delete(list.slice(i, i + 1000));
  }
}

async function handleDeleteMontage(env, m) {
  const rows = await env.DB.prepare('SELECT original_key, display_key FROM montage_items WHERE montage_id = ?')
    .bind(m.id).all();
  await deleteObjects(env, (rows.results || []).flatMap(r => [r.original_key, r.display_key]));
  await env.DB.batch([
    env.DB.prepare('DELETE FROM montage_items WHERE montage_id = ?').bind(m.id),
    env.DB.prepare('DELETE FROM montage_owners WHERE montage_id = ?').bind(m.id),
    env.DB.prepare('DELETE FROM montages WHERE id = ?').bind(m.id),
  ]);
  return json({ ok: true });
}

async function handleHostItems(env, m) {
  const rows = await env.DB.prepare(
    `SELECT * FROM montage_items WHERE montage_id = ? ORDER BY rowid DESC LIMIT ${MAX_ITEMS_PER_MONTAGE}`
  ).bind(m.id).all();
  return json({
    version: m.version,
    items: (rows.results || []).map(r => ({
      ...feedItem(r, m.id),
      hidden: !!r.hidden, state: r.state, bytes: r.original_bytes || r.declared_bytes,
      content_type: r.content_type, duration_ms: r.duration_ms,
    })),
  });
}

async function handleUpdateItem(request, env, m, itemId) {
  let body = {};
  try { body = await request.json(); } catch {}
  if (!('hidden' in body)) return json({ error: 'nothing to change' }, 400);
  const r = await env.DB.prepare('UPDATE montage_items SET hidden = ? WHERE id = ? AND montage_id = ?')
    .bind(body.hidden ? 1 : 0, itemId, m.id).run();
  if (!r.meta?.changes) return json({ error: 'not found' }, 404);
  await bump(env, m.id);
  return json({ ok: true, hidden: !!body.hidden });
}

async function handleDeleteItem(env, m, itemId) {
  const row = await env.DB.prepare('SELECT * FROM montage_items WHERE id = ? AND montage_id = ?').bind(itemId, m.id).first();
  if (!row) return json({ error: 'not found' }, 404);
  await deleteObjects(env, [row.original_key, row.display_key]);
  await env.DB.prepare('DELETE FROM montage_items WHERE id = ?').bind(itemId).run();
  await bump(env, m.id);
  return json({ ok: true });
}

// --- Public (token) API ---

async function montageByToken(env, token) {
  if (!token || !/^[a-z0-9]{6,32}$/.test(token)) return null;
  return env.DB.prepare('SELECT * FROM montages WHERE token = ?').bind(token).first();
}

async function publicView(env, m) {
  let party = null;
  if (m.event_id) {
    const ev = await env.DB.prepare('SELECT title, emoji, share_token FROM party_events WHERE id = ?')
      .bind(m.event_id).first().catch(() => null);
    if (ev) party = { title: ev.title, emoji: ev.emoji, link: `${guestBase(env, m)}/e/${ev.share_token}` };
  }
  return {
    title: m.title, emoji: m.emoji || '📸', open: m.status === 'open',
    music_on: !!m.music_on, music_track: m.music_track, slide_seconds: m.slide_seconds,
    links: links(env, m), party,
  };
}

async function handleFeed(env, m, url) {
  const v = parseInt(url.searchParams.get('v') || '0', 10);
  const base = { version: m.version, open: m.status === 'open', music_on: !!m.music_on, music_track: m.music_track, slide_seconds: m.slide_seconds, title: m.title, emoji: m.emoji || '📸' };
  if (v && v === m.version) return json({ ...base, unchanged: true });
  const rows = await env.DB.prepare(
    `SELECT id, kind, content_type, original_key, display_key, width, height, uploader_name, created_at
       FROM montage_items
      WHERE montage_id = ? AND hidden = 0 AND (display_key IS NOT NULL OR original_key IS NOT NULL)
      ORDER BY rowid ASC LIMIT ${MAX_ITEMS_PER_MONTAGE}`
  ).bind(m.id).all();
  const items = (rows.results || []).map(r => feedItem(r, m.id)).filter(i => i.display || i.video || i.original);
  return json({ ...base, items });
}

async function handleCreateItem(request, env, m) {
  if (m.status !== 'open') return json({ error: 'This montage has stopped taking uploads.' }, 403);
  if (!env.PARTY_UPLOADS) return json({ error: 'Uploads are not configured.' }, 500);
  let body = {};
  try { body = await request.json(); } catch {}
  const { item, error } = validateItemRequest(body);
  if (error) return json({ error }, 400);

  const s = await stats(env, m.id);
  if (s.items >= MAX_ITEMS_PER_MONTAGE) return json({ error: 'This montage is full.' }, 403);
  if (s.bytes + item.bytes > MAX_BYTES_PER_MONTAGE) return json({ error: 'This montage is out of space.' }, 403);

  const ip = await sha256Short(request.headers.get('cf-connecting-ip') || 'local');
  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM montage_items WHERE montage_id = ? AND uploader_ip = ? AND created_at > datetime('now', '-1 hour')`
  ).bind(m.id, ip).first();
  if ((recent?.n || 0) >= MAX_UPLOADS_PER_IP_PER_HOUR) {
    return json({ error: "That's a lot of uploads in an hour — try again a little later." }, 429);
  }

  const id = shortId(14);
  const uploadKey = hexToken(16);
  await env.DB.prepare(
    `INSERT INTO montage_items (id, montage_id, upload_key, kind, content_type, declared_bytes, width, height, duration_ms, uploader_name, uploader_ip)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, m.id, uploadKey, item.kind, item.contentType, item.bytes, item.width, item.height, item.durationMs, item.name, ip).run();
  return json({ id, uploadKey }, 201);
}

// Receive one part of an item. The body is streamed straight into R2; the
// length must be declared up front so R2 can accept a stream, and it is held
// to what the guest declared when the item was created.
async function handlePutPart(request, env, m, itemId, part) {
  const row = await env.DB.prepare('SELECT * FROM montage_items WHERE id = ? AND montage_id = ?').bind(itemId, m.id).first();
  if (!row) return json({ error: 'not found' }, 404);
  if ((request.headers.get('x-upload-key') || '') !== row.upload_key) return json({ error: 'not allowed' }, 403);
  if (m.status !== 'open' && row.state !== 'pending') return json({ error: 'This montage has stopped taking uploads.' }, 403);

  const len = parseInt(request.headers.get('content-length') || '', 10);
  if (!(len > 0)) return json({ error: 'empty upload' }, 411);
  const cap = part === 'display' ? MAX_DISPLAY_BYTES : Math.min(MAX_FILE_BYTES, row.declared_bytes + 1024);
  if (len > cap) return json({ error: part === 'display' ? 'Preview too large.' : 'This file is bigger than expected.' }, 413);

  let ext, contentType;
  if (part === 'display') {
    contentType = 'image/jpeg'; ext = 'jpg';
    if (row.display_key) return json({ ok: true, already: true });
  } else {
    contentType = row.content_type; ext = extForType(row.content_type);
    if (row.original_key) return json({ ok: true, already: true });
  }
  const key = mediaKey(m.id, row.id, part, ext);
  const obj = await env.PARTY_UPLOADS.put(key, request.body, {
    httpMetadata: { contentType, cacheControl: 'public, max-age=31536000, immutable' },
  });
  if (!obj) return json({ error: 'upload failed' }, 500);

  if (part === 'display') {
    await env.DB.prepare('UPDATE montage_items SET display_key = ?, display_bytes = ? WHERE id = ?')
      .bind(key, obj.size, row.id).run();
  } else {
    await env.DB.prepare(`UPDATE montage_items SET original_key = ?, original_bytes = ?, state = 'ready' WHERE id = ?`)
      .bind(key, obj.size, row.id).run();
  }
  await bump(env, m.id);
  return json({ ok: true });
}

async function serveObject(request, env, key, { download, filename } = {}) {
  const head = await env.PARTY_UPLOADS.head(key);
  if (!head) return new Response('not found', { status: 404 });
  const range = parseRange(request.headers.get('range'), head.size);
  if (range === 'invalid') {
    return new Response('range not satisfiable', { status: 416, headers: { 'content-range': `bytes */${head.size}` } });
  }
  const obj = await env.PARTY_UPLOADS.get(key, range ? { range } : undefined);
  if (!obj) return new Response('not found', { status: 404 });
  const headers = new Headers({
    'content-type': head.httpMetadata?.contentType || 'application/octet-stream',
    'cache-control': download ? 'private, no-store' : 'public, max-age=31536000, immutable',
    'accept-ranges': 'bytes',
    etag: head.httpEtag,
  });
  if (download) headers.set('content-disposition', `attachment; filename="${String(filename || 'file').replace(/[^\w.-]/g, '_')}"`);
  if (range) {
    headers.set('content-range', `bytes ${range.offset}-${range.offset + range.length - 1}/${head.size}`);
    headers.set('content-length', String(range.length));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set('content-length', String(head.size));
  return new Response(obj.body, { status: 200, headers });
}

async function handleMedia(request, env, montageId, itemId, part) {
  const row = await env.DB.prepare(
    'SELECT i.*, m.id AS mid FROM montage_items i JOIN montages m ON m.id = i.montage_id WHERE i.id = ? AND i.montage_id = ?'
  ).bind(itemId, montageId).first();
  if (!row || row.hidden) return new Response('not found', { status: 404 });
  const key = part === 'display' ? row.display_key : row.original_key;
  if (!key) return new Response('not found', { status: 404 });
  const url = new URL(request.url);
  return serveObject(request, env, key, {
    download: url.searchParams.has('dl'),
    filename: `${row.id}.${extForType(part === 'display' ? 'image/jpeg' : row.content_type)}`,
  });
}

// --- Pages ---

async function asset(env, origin, path) {
  const res = await env.ASSETS.fetch(new Request(new URL(path, origin)));
  return res.text();
}

function devScript(request, env) {
  if (!isLocalDev(request, env)) return '';
  const [clerkId, name, email] = String(env.MONTAGE_DEV_USER).split('|');
  return `<script>window.__MONTAGE_DEV__=${JSON.stringify({ clerkId, name: name || 'Dev User', email: (email || '').toLowerCase() || null })}</script>`;
}

function html(body) {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

async function serveGuestPage(request, env, url, token, which) {
  await ensureSchema(env);
  const m = await montageByToken(env, token);
  const file = which === 'show' ? '/montage/show.html' : '/montage/up.html';
  let page = await asset(env, url.origin, file);
  if (m) {
    const title = `${m.emoji || '📸'} ${m.title}`;
    const desc = which === 'show' ? 'Live slideshow' : 'Add your photos and videos to the montage.';
    const meta = [
      `<meta property="og:title" content="${escapeHtml(title)}" />`,
      `<meta property="og:description" content="${escapeHtml(desc)}" />`,
      `<meta property="og:type" content="website" />`,
      `<meta name="twitter:card" content="summary" />`,
    ].join('\n  ');
    page = page.replace('<!--OG-->', meta).replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(title)}</title>`);
  }
  return html(page);
}

async function serveHostPage(request, env, url) {
  const page = await asset(env, url.origin, '/montage/index.html');
  return html(page.replace('</head>', `${devScript(request, env)}</head>`));
}

// --- Router: /montage*, /m/* ---

export async function handleMontage(request, env, url) {
  const path = url.pathname;
  // Under `wrangler dev`, links and QR codes should point at the dev server,
  // not production.
  if (isLocalDev(request, env)) {
    env = Object.create(env, {
      PUBLIC_BASE_URL: { value: url.origin }, PARTY_BASE_URL: { value: url.origin },
    });
  }
  const method = request.method;

  // Guest page and slideshow.
  let m0 = path.match(/^\/m\/([a-z0-9]+)\/?$/);
  if (m0) return serveGuestPage(request, env, url, m0[1], 'up');
  m0 = path.match(/^\/m\/([a-z0-9]+)\/show\/?$/);
  if (m0) return serveGuestPage(request, env, url, m0[1], 'show');

  // Media from R2 (before the static passthrough, which would match the extension-less path anyway).
  m0 = path.match(/^\/montage\/media\/([a-z0-9]+)\/([a-z0-9]+)\/(display|original)$/);
  if (m0 && (method === 'GET' || method === 'HEAD')) {
    if (!env.PARTY_UPLOADS) return new Response('not found', { status: 404 });
    await ensureSchema(env);
    return handleMedia(request, env, m0[1], m0[2], m0[3]);
  }

  if (/\.(js|mjs|css|png|jpg|jpeg|svg|ico|webmanifest|map|webp|woff2?)$/.test(path)) {
    return env.ASSETS.fetch(request);
  }

  if (!path.startsWith('/montage/api/')) return serveHostPage(request, env, url);

  await ensureSchema(env);
  const seg = path.slice('/montage/api/'.length).replace(/\/+$/, '').split('/').filter(Boolean);

  // Public, token-scoped.
  if (seg[0] === 'm' && seg[1]) {
    const m = await montageByToken(env, seg[1]);
    if (!m) return json({ error: 'This montage link is not valid.' }, 404);
    const tail = seg.slice(2);
    if (!tail.length && method === 'GET') return json({ montage: await publicView(env, m) });
    if (tail[0] === 'feed' && method === 'GET') return handleFeed(env, m, url);
    if (tail[0] === 'items' && tail.length === 1 && method === 'POST') return handleCreateItem(request, env, m);
    if (tail[0] === 'items' && tail.length === 3 && method === 'PUT' && (tail[2] === 'display' || tail[2] === 'original')) {
      return handlePutPart(request, env, m, tail[1], tail[2]);
    }
    return json({ error: 'not found' }, 404);
  }

  // Host, Clerk-gated.
  const user = await requireUser(request, env);
  if (!user) return json({ error: 'sign in required' }, 401);

  if (seg[0] === 'montages' && seg.length === 1) {
    if (method === 'GET') return handleListMontages(env, url, user);
    if (method === 'POST') return handleCreateMontage(request, env, user);
  }
  if (seg[0] === 'montages' && seg[1]) {
    const m = await loadHostMontage(env, seg[1], user);
    if (!m) return json({ error: 'not found' }, 404);
    const tail = seg.slice(2);
    if (!tail.length) {
      if (method === 'GET') return json({ montage: await hostView(env, m) });
      if (method === 'PATCH') return handleUpdateMontage(request, env, m);
      if (method === 'DELETE') {
        if (m.owner_clerk_id !== user.clerkId) return json({ error: 'Only the person who made this montage can delete it.' }, 403);
        return handleDeleteMontage(env, m);
      }
    }
    if (tail[0] === 'owners' && tail.length === 1) {
      if (method === 'GET') return json({ owners: await ownersOf(env, m.id) });
      if (method === 'POST') {
        if (m.role !== 'owner') return json({ error: 'Only the person who made this montage can add co-owners.' }, 403);
        return handleAddOwner(request, env, m, user);
      }
      if (method === 'DELETE') return handleRemoveOwner(request, env, m, user);
    }
    if (tail[0] === 'items' && tail.length === 1 && method === 'GET') return handleHostItems(env, m);
    if (tail[0] === 'items' && tail.length === 2) {
      if (method === 'PATCH') return handleUpdateItem(request, env, m, tail[1]);
      if (method === 'DELETE') return handleDeleteItem(env, m, tail[1]);
    }
    // Originals for the album download — includes hidden items.
    if (tail[0] === 'items' && tail.length === 3 && tail[2] === 'original' && method === 'GET') {
      const row = await env.DB.prepare('SELECT * FROM montage_items WHERE id = ? AND montage_id = ?').bind(tail[1], m.id).first();
      if (!row?.original_key && !row?.display_key) return json({ error: 'not found' }, 404);
      return serveObject(request, env, row.original_key || row.display_key, { download: true, filename: row.id });
    }
  }
  return json({ error: 'not found' }, 404);
}
