// Party Plus One MCP server — lets an AI agent create and manage events for a
// host. Remote MCP over Streamable HTTP (stateless JSON-RPC, no SSE) at
// partyplusone.com/mcp, authenticated with a personal agent token the host
// makes on the dashboard. The token acts as that host and nothing more.
//
// Every tool calls the dashboard's own handlers in parties.js, so validation,
// limits and permissions are identical. Agents cannot send invitations:
// texting and emailing real people stays a host action on the dashboard.
import { verifyClerkJWT } from './reminders-clerk.js';
import {
  handleCreateEvent, handleListEvents, handleEventDetail, handleUpdateEvent, handleAddGuests,
  ensurePartySchema, COVER_THEMES,
} from './parties.js';

export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'party-plus-one', title: 'Party Plus One', version: '1.0.0' };
const TOKEN_PREFIX = 'ppo_';
const MAX_TOKENS_PER_HOST = 10;
const MAX_AGENT_EVENTS_PER_DAY = 50;
const DASHBOARD = 'https://christopherrathbun.com/parties';

// --- Pure helpers (unit-tested in test/parties-mcp.test.mjs) ---

// Does this ISO-ish string carry its own offset ("Z" or "+05:00")?
export function hasOffset(s) {
  return /(?:Z|[+-]\d{2}:?\d{2})$/i.test(String(s || '').trim());
}

// Interpret a wall-clock time ("2026-12-31T20:00") in an IANA timezone and
// return the UTC instant as ISO. Agents think in local time; the database
// stores UTC. Strings that already carry an offset pass through unchanged.
export function zonedToUtc(local, timeZone) {
  if (local == null || local === '') return local;
  const str = String(local).trim();
  if (hasOffset(str)) {
    const d = new Date(str);
    return isNaN(d.getTime()) ? str : d.toISOString();
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(str);
  if (!m) return str;   // let the event validator reject it with its own message
  const [, y, mo, d, h = '00', mi = '00', se = '00'] = m;
  const wall = Date.UTC(+y, +mo - 1, +d, +h, +mi, +se);
  let tz = timeZone || 'America/New_York';
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { tz = 'UTC'; }
  // Offset of the zone at a given instant, in ms.
  const offsetAt = (t) => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(t));
    const v = Object.fromEntries(parts.map(p => [p.type, p.value]));
    return Date.UTC(+v.year, +v.month - 1, +v.day, +v.hour, +v.minute, +v.second) - t;
  };
  // Two passes settle the offset across DST boundaries.
  let utc = wall - offsetAt(wall);
  utc = wall - offsetAt(utc);
  return new Date(utc).toISOString();
}

export function isAgentToken(s) {
  return typeof s === 'string' && s.startsWith(TOKEN_PREFIX) && /^ppo_[A-Za-z0-9]{32,64}$/.test(s);
}

export async function hashToken(token) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function newToken() {
  const a = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const buf = new Uint8Array(40);
  crypto.getRandomValues(buf);
  return TOKEN_PREFIX + [...buf].map(b => a[b % a.length]).join('');
}

function shortId(len = 12) {
  const a = 'abcdefghjkmnpqrstuvwxyz23456789';
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  return [...buf].map(b => a[b % a.length]).join('');
}

export function negotiateVersion(requested) {
  return PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0];
}

// --- Tools ---

const EVENT_FIELDS = {
  title: { type: 'string', description: 'Event name, e.g. "Ana\'s 30th". Up to 120 characters.' },
  starts_at: { type: 'string', description: 'When it starts. Local wall-clock time like "2026-12-31T20:00" (interpreted in `timezone`), or full ISO 8601 with offset. Omit if the date is not decided.' },
  timezone: { type: 'string', description: 'IANA timezone of the event, e.g. "America/Chicago". Defaults to America/New_York.' },
  location: { type: 'string', description: 'Address or place name.' },
  description: { type: 'string', description: 'Details shown on the invite. Up to 2000 characters.' },
  emoji: { type: 'string', description: 'One emoji for the event. Defaults to 🎉.' },
  capacity: { type: 'integer', minimum: 1, maximum: 1000, description: 'Max attendees including plus-ones; extra RSVPs go to a waitlist.' },
  rsvp_deadline: { type: 'string', description: 'RSVP cutoff, same format as starts_at.' },
  cover_theme: { type: 'string', enum: null, description: 'Color theme of the invite.' },
  dress_code: { type: 'string' },
  cost_text: { type: 'string', description: 'e.g. "$20 at the door" or "Free".' },
  host_nickname: { type: 'string', description: 'How the host is named on the invite, e.g. "The Rathbuns".' },
  host_name: { type: 'string', description: 'The host\'s name for "<name> invited you". Defaults to the name on their previous event.' },
  link_url: { type: 'string', description: 'https link shown on the invite.' },
  playlist_url: { type: 'string', description: 'https link to a playlist.' },
  registry_url: { type: 'string', description: 'https link to a registry.' },
  is_public: { type: 'boolean', description: 'true (default): anyone with the open link can RSVP. false: invite-only.' },
  show_guest_list: { type: 'boolean', description: 'Show who is going to guests. Default true.' },
  allow_comments: { type: 'boolean', description: 'Guests can post on the event wall. Default true.' },
  auto_reminder: { type: 'boolean', description: 'Text/email a reminder ~24h before. Default true.' },
};
EVENT_FIELDS.cover_theme.enum = COVER_THEMES;

const GUESTS_SCHEMA = {
  type: 'array', maxItems: 200,
  items: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      phone: { type: 'string', description: 'Any common format; US numbers without a country code are assumed.' },
      email: { type: 'string' },
    },
    description: 'Each guest needs a phone or an email.',
  },
};

export const TOOLS = [
  {
    name: 'create_event',
    title: 'Create a Party Plus One event',
    description: 'Create an event hosted by the signed-in host. Returns the event id and its open invite link. Does NOT send any invitations — the host sends them from the dashboard. Pass `guests` to put people on the guest list at the same time, and `date_options` (2–8 times) to let guests vote on the date instead of fixing one.',
    inputSchema: {
      type: 'object',
      properties: {
        ...EVENT_FIELDS,
        date_options: { type: 'array', items: { type: 'string' }, maxItems: 8, description: 'Candidate start times for a date poll, same format as starts_at.' },
        guests: GUESTS_SCHEMA,
      },
      required: ['title'],
    },
    annotations: { title: 'Create event', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'list_events',
    title: 'List events',
    description: "List the host's events (hosted or co-hosted) with dates and RSVP counts, plus events they are attending as a guest.",
    inputSchema: { type: 'object', properties: {} },
    annotations: { title: 'List events', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_event',
    title: 'Get one event',
    description: 'Full details of one event: settings, RSVP totals, the guest list with each RSVP, wall comments, and date-poll results.',
    inputSchema: { type: 'object', properties: { event_id: { type: 'string' } }, required: ['event_id'] },
    annotations: { title: 'Get event', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'update_event',
    title: 'Update an event',
    description: 'Change any of an event\'s fields; only the fields you pass change. Set status to "cancelled" to cancel (guests are not notified automatically).',
    inputSchema: {
      type: 'object',
      properties: { event_id: { type: 'string' }, ...EVENT_FIELDS, status: { type: 'string', enum: ['active', 'cancelled'] } },
      required: ['event_id'],
    },
    annotations: { title: 'Update event', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'add_guests',
    title: 'Add guests',
    description: 'Add people to an event\'s guest list (up to 200 per event). Does NOT message them — the host sends invites from the dashboard. Duplicates and entries without a valid phone or email are reported back as skipped.',
    inputSchema: { type: 'object', properties: { event_id: { type: 'string' }, guests: GUESTS_SCHEMA }, required: ['event_id', 'guests'] },
    annotations: { title: 'Add guests', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

const INSTRUCTIONS = `Party Plus One hosts events with text/email invitations and RSVPs. You act as one host.
- create_event, then add_guests (or pass guests to create_event). Nothing is sent to guests by these tools: tell the host to open ${DASHBOARD} and press Send when they are ready.
- Times: give local wall-clock time ("2026-12-31T20:00") plus the event's IANA timezone.
- The open invite link in results can be shared anywhere; anyone with it can RSVP unless the event is invite-only.`;

// --- Calling the dashboard handlers ---

function innerRequest(method, body) {
  return new Request('https://internal.partyplusone/agent', {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function call(handler, ...args) {
  const res = await handler(...args);
  let data = null;
  try { data = await res.json(); } catch {}
  return { ok: res.ok && data && data.ok !== false, status: res.status, data: data || {} };
}

// Agents speak local time; the handlers want UTC.
function normalizeTimes(args) {
  const out = { ...args };
  const tz = out.timezone;
  for (const k of ['starts_at', 'rsvp_deadline']) if (typeof out[k] === 'string' && out[k]) out[k] = zonedToUtc(out[k], tz);
  if (Array.isArray(out.date_options)) out.date_options = out.date_options.map(d => zonedToUtc(d, tz));
  return out;
}

function pick(obj, keys) {
  const o = {};
  for (const k of keys) if (obj[k] !== undefined) o[k] = obj[k];
  return o;
}

class ToolError extends Error {}

async function agentEventsToday(env, host) {
  const r = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM party_agent_actions WHERE host_clerk_id = ? AND action = 'create_event' AND at > datetime('now', '-1 day')`
  ).bind(host.clerkId).first();
  return r?.n || 0;
}

async function runTool(env, host, name, args = {}) {
  args = args && typeof args === 'object' ? args : {};
  switch (name) {
    case 'create_event': {
      if (await agentEventsToday(env, host) >= MAX_AGENT_EVENTS_PER_DAY) {
        throw new ToolError(`Agents can create up to ${MAX_AGENT_EVENTS_PER_DAY} events a day per host.`);
      }
      const body = normalizeTimes(pick(args, [...Object.keys(EVENT_FIELDS), 'date_options']));
      // The invite says "<host_name> invited you". Agents rarely know it, so
      // reuse the name from the host's latest event unless one is given.
      const last = await env.DB.prepare('SELECT host_name FROM party_events WHERE host_clerk_id = ? ORDER BY created_at DESC LIMIT 1')
        .bind(host.clerkId).first();
      body.host_name = (typeof args.host_name === 'string' && args.host_name.trim()) || last?.host_name || undefined;
      const r = await call(handleCreateEvent, innerRequest('POST', body), env, host);
      if (!r.ok) throw new ToolError(r.data.error || `Could not create the event (${r.status}).`);
      await env.DB.prepare(`INSERT INTO party_agent_actions (host_clerk_id, token_id, action, ref) VALUES (?, ?, 'create_event', ?)`)
        .bind(host.clerkId, host.tokenId, r.data.event.id).run();
      const result = {
        event_id: r.data.event.id,
        open_invite_link: `${env.PARTY_BASE_URL || 'https://partyplusone.com'}/e/${r.data.event.share_token}`,
        dashboard: DASHBOARD,
        invitations_sent: false,
      };
      if (Array.isArray(args.guests) && args.guests.length) {
        const g = await call(handleAddGuests, innerRequest('POST', { guests: args.guests }), env, r.data.event.id, host);
        result.guests = g.ok ? { added: g.data.added.length, skipped: g.data.skipped } : { error: g.data.error };
      }
      result.next_step = 'Invitations have not been sent. The host sends them from the dashboard.';
      return result;
    }
    case 'list_events': {
      const r = await call(handleListEvents, innerRequest('GET'), env, host);
      if (!r.ok) throw new ToolError(r.data.error || 'Could not list events.');
      return {
        hosting: r.data.events.map(e => ({
          event_id: e.id, title: e.title, emoji: e.emoji, when: e.when_text || 'Date TBD', starts_at: e.starts_at,
          location: e.location, status: e.status, going: (e.yes_count || 0) + (e.plus_ones || 0), invited: e.guest_count,
          cohosted: !!e.cohosted, photos: e.montage ? e.montage.count : 0,
          open_invite_link: `${env.PARTY_BASE_URL || 'https://partyplusone.com'}/e/${e.share_token}`,
        })),
        attending: (r.data.attending || []).map(a => ({ title: a.title, when: a.when_text, host: a.host_name, your_rsvp: a.rsvp, link: a.link })),
      };
    }
    case 'get_event': {
      if (!args.event_id) throw new ToolError('event_id is required.');
      const r = await call(handleEventDetail, innerRequest('GET'), env, String(args.event_id), host);
      if (!r.ok) throw new ToolError(r.status === 404 ? 'No event with that id for this host.' : (r.data.error || 'Could not load the event.'));
      const counts = { yes: 0, maybe: 0, no: 0, pending: 0, waitlist: 0, plus_ones: 0 };
      for (const g of r.data.guests) { counts[g.rsvp] = (counts[g.rsvp] || 0) + 1; if (g.rsvp === 'yes') counts.plus_ones += g.plus_ones || 0; }
      return {
        event: r.data.event,
        rsvp_totals: counts,
        guests: r.data.guests.map(g => ({
          guest_id: g.id, name: g.name, phone: g.phone_e164, email: g.email, rsvp: g.rsvp, plus_ones: g.plus_ones,
          note: g.note, invited: !!g.invited_at, responded_at: g.responded_at,
        })),
        comments: r.data.comments, cohosts: r.data.cohosts, date_poll: r.data.date_poll,
      };
    }
    case 'update_event': {
      if (!args.event_id) throw new ToolError('event_id is required.');
      const fields = normalizeTimes(pick(args, [...Object.keys(EVENT_FIELDS), 'status']));
      if (!Object.keys(fields).length) throw new ToolError('Pass at least one field to change.');
      const r = await call(handleUpdateEvent, innerRequest('PATCH', fields), env, String(args.event_id), host);
      if (!r.ok) throw new ToolError(r.status === 404 ? 'No event with that id for this host.' : (r.data.error || 'Could not update the event.'));
      return { updated: Object.keys(fields), event_id: String(args.event_id) };
    }
    case 'add_guests': {
      if (!args.event_id) throw new ToolError('event_id is required.');
      if (!Array.isArray(args.guests) || !args.guests.length) throw new ToolError('guests must be a non-empty array.');
      const r = await call(handleAddGuests, innerRequest('POST', { guests: args.guests }), env, String(args.event_id), host);
      if (!r.ok) throw new ToolError(r.status === 404 ? 'No event with that id for this host.' : (r.data.error || 'Could not add guests.'));
      return {
        added: r.data.added.map(g => ({ guest_id: g.id, name: g.name })),
        skipped: r.data.skipped,
        invitations_sent: false,
        next_step: 'Guests are on the list but have not been messaged. The host sends invites from the dashboard.',
      };
    }
    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { rpc: -32602 });
  }
}

// --- JSON-RPC ---

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

export async function dispatch(env, host, msg) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg?.id, -32600, 'Invalid Request');
  const isNotification = msg.id === undefined || msg.id === null;
  if (isNotification) return null;   // notifications/initialized, cancelled, … need no answer
  const p = msg.params || {};
  try {
    switch (msg.method) {
      case 'initialize':
        return rpcResult(msg.id, {
          protocolVersion: negotiateVersion(p.protocolVersion),
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        });
      case 'ping':
        return rpcResult(msg.id, {});
      case 'tools/list':
        return rpcResult(msg.id, { tools: TOOLS });
      case 'tools/call': {
        try {
          const out = await runTool(env, host, p.name, p.arguments);
          return rpcResult(msg.id, { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out, isError: false });
        } catch (e) {
          if (e.rpc) return rpcError(msg.id, e.rpc, e.message);
          // Tool failures are results the model can read and act on.
          return rpcResult(msg.id, { content: [{ type: 'text', text: e instanceof ToolError ? e.message : 'Something went wrong on the server.' }], isError: true });
        }
      }
      case 'resources/list': return rpcResult(msg.id, { resources: [] });
      case 'prompts/list': return rpcResult(msg.id, { prompts: [] });
      default:
        return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  } catch (e) {
    console.error('mcp error', (e && e.stack) || String(e));
    return rpcError(msg.id, -32603, 'Internal error');
  }
}

// --- Tokens ---

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await ensurePartySchema(env);
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS party_agent_tokens (
      id TEXT PRIMARY KEY,
      host_clerk_id TEXT NOT NULL,
      name TEXT,
      token_hash TEXT UNIQUE NOT NULL,
      hint TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_used_at TEXT,
      revoked_at TEXT)`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_party_agent_tokens_host ON party_agent_tokens (host_clerk_id)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS party_agent_actions (
      host_clerk_id TEXT NOT NULL,
      token_id TEXT,
      action TEXT NOT NULL,
      ref TEXT,
      at TEXT NOT NULL DEFAULT (datetime('now')))`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_party_agent_actions ON party_agent_actions (host_clerk_id, action, at)`),
  ]);
  schemaReady = true;
}

async function hostForToken(env, token) {
  if (!isAgentToken(token)) return null;
  const row = await env.DB.prepare(
    'SELECT * FROM party_agent_tokens WHERE token_hash = ? AND revoked_at IS NULL'
  ).bind(await hashToken(token)).first();
  if (!row) return null;
  // Touch at most once a minute; it's for the dashboard's "last used", not auditing.
  if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at.replace(' ', 'T') + 'Z') > 60_000) {
    await env.DB.prepare(`UPDATE party_agent_tokens SET last_used_at = datetime('now') WHERE id = ?`).bind(row.id).run();
  }
  return { clerkId: row.host_clerk_id, tokenId: row.id };
}

const json = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
});

// Local development stand-in for a Clerk session — the same double gate as
// Montage and Dreamlist (a var in no config file, and no cf-ray header).
async function requireHost(request, env) {
  if (env.PARTIES_DEV_USER && !request.headers.get('cf-ray')) {
    const [clerkId] = String(env.PARTIES_DEV_USER).split('|');
    if (clerkId) return { clerkId };
  }
  const auth = request.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;
  const payload = await verifyClerkJWT(auth.slice(7), env);
  return payload?.sub ? { clerkId: payload.sub } : null;
}

// Dashboard (Clerk) endpoints: /parties/api/agent-tokens[/<id>]
async function handleTokens(request, env, url) {
  const host = await requireHost(request, env);
  if (!host) return json({ ok: false, error: 'unauthorized' }, 401);
  const id = url.pathname.split('/')[4];
  if (request.method === 'GET' && !id) {
    const r = await env.DB.prepare(
      `SELECT id, name, hint, created_at, last_used_at FROM party_agent_tokens
        WHERE host_clerk_id = ? AND revoked_at IS NULL ORDER BY created_at DESC`
    ).bind(host.clerkId).all();
    return json({ ok: true, tokens: r.results || [] });
  }
  if (request.method === 'POST' && !id) {
    let body = {};
    try { body = await request.json(); } catch {}
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM party_agent_tokens WHERE host_clerk_id = ? AND revoked_at IS NULL')
      .bind(host.clerkId).first();
    if ((n?.n || 0) >= MAX_TOKENS_PER_HOST) return json({ ok: false, error: `You can have up to ${MAX_TOKENS_PER_HOST} agent tokens — revoke one first.` }, 400);
    const token = newToken();
    const name = String(body.name || '').trim().slice(0, 60) || 'AI agent';
    const tid = shortId(12);
    await env.DB.prepare('INSERT INTO party_agent_tokens (id, host_clerk_id, name, token_hash, hint) VALUES (?, ?, ?, ?, ?)')
      .bind(tid, host.clerkId, name, await hashToken(token), token.slice(-4)).run();
    // The only time the token is ever returned. Only its hash is stored.
    return json({ ok: true, token, id: tid, name });
  }
  if (request.method === 'DELETE' && id) {
    await env.DB.prepare(`UPDATE party_agent_tokens SET revoked_at = datetime('now') WHERE id = ? AND host_clerk_id = ?`)
      .bind(id, host.clerkId).run();
    return json({ ok: true });
  }
  return json({ ok: false, error: 'not found' }, 404);
}

// Browsers must not be able to drive the endpoint from another site (DNS
// rebinding / CSRF); agents send no Origin at all.
function originAllowed(request, env) {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  const allowed = [env.PARTY_BASE_URL || 'https://partyplusone.com', env.PUBLIC_BASE_URL || 'https://christopherrathbun.com'];
  return allowed.includes(origin);
}

// The MCP endpoint: partyplusone.com/mcp (and /parties/mcp on the main domain).
async function handleMcp(request, env) {
  if (!originAllowed(request, env)) return json(rpcError(null, -32600, 'Origin not allowed'), 403);
  if (request.method === 'GET') {
    return new Response('This MCP server speaks Streamable HTTP over POST; there is no SSE stream.', { status: 405, headers: { allow: 'POST' } });
  }
  if (request.method === 'DELETE') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });

  const auth = request.headers.get('authorization') || '';
  const host = auth.startsWith('Bearer ') ? await hostForToken(env, auth.slice(7).trim()) : null;
  if (!host) {
    return json(rpcError(null, -32001, `Unauthorized. Create an agent token at ${DASHBOARD} and send it as "Authorization: Bearer ppo_…".`), 401,
      { 'www-authenticate': 'Bearer realm="Party Plus One", error="invalid_token"' });
  }

  let body;
  try { body = await request.json(); } catch { return json(rpcError(null, -32700, 'Parse error'), 400); }
  const batch = Array.isArray(body);
  const msgs = batch ? body : [body];
  if (!msgs.length) return json(rpcError(null, -32600, 'Invalid Request'), 400);
  const replies = [];
  for (const m of msgs.slice(0, 20)) {
    const r = await dispatch(env, host, m);
    if (r) replies.push(r);
  }
  if (!replies.length) return new Response(null, { status: 202 });
  const init = msgs.find(m => m && m.method === 'initialize');
  const headers = init ? { 'mcp-protocol-version': negotiateVersion(init.params?.protocolVersion) } : {};
  return json(batch ? replies : replies[0], 200, headers);
}

export async function handlePartiesMcp(request, env, url) {
  await ensureSchema(env);
  if (url.pathname.startsWith('/parties/api/agent-tokens')) return handleTokens(request, env, url);
  return handleMcp(request, env);
}
