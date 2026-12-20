// Node sanity test for the Party Plus One MCP server. Run: node test/parties-mcp.test.mjs
import { readFileSync } from 'node:fs';
import {
  zonedToUtc, hasOffset, isAgentToken, hashToken, negotiateVersion, dispatch, TOOLS, PROTOCOL_VERSIONS,
} from '../src/parties-mcp.js';

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; } else { fail++; console.error('FAIL:', msg); } }
function eq(a, b, msg) { ok(JSON.stringify(a) === JSON.stringify(b), `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }

// --- local wall-clock time → UTC ---
eq(zonedToUtc('2026-12-31T20:00', 'America/New_York'), '2027-01-01T01:00:00.000Z', 'EST is UTC-5');
eq(zonedToUtc('2026-07-04T20:00', 'America/New_York'), '2026-07-05T00:00:00.000Z', 'EDT is UTC-4');
eq(zonedToUtc('2026-07-04T20:00', 'America/Los_Angeles'), '2026-07-05T03:00:00.000Z', 'PDT is UTC-7');
eq(zonedToUtc('2026-06-01 18:30', 'Europe/London'), '2026-06-01T17:30:00.000Z', 'space separator, BST');
eq(zonedToUtc('2026-03-08T03:30', 'America/New_York'), '2026-03-08T07:30:00.000Z', 'just after spring-forward');
eq(zonedToUtc('2026-11-01T12:00', 'America/Chicago'), '2026-11-01T18:00:00.000Z', 'day DST ends, afternoon is CST');
eq(zonedToUtc('2026-12-31', 'Asia/Tokyo'), '2026-12-30T15:00:00.000Z', 'date only means local midnight');
eq(zonedToUtc('2026-12-31T20:00:00Z', 'Asia/Tokyo'), '2026-12-31T20:00:00.000Z', 'explicit Z is kept');
eq(zonedToUtc('2026-12-31T20:00:00-06:00', 'America/New_York'), '2027-01-01T02:00:00.000Z', 'explicit offset wins over timezone');
eq(zonedToUtc('2026-12-31T20:00', 'Not/AZone'), '2026-12-31T20:00:00.000Z', 'bad timezone falls back to UTC');
eq(zonedToUtc('next friday', 'UTC'), 'next friday', 'unparseable passes through for the validator to reject');
ok(hasOffset('2026-01-01T00:00+0530') && !hasOffset('2026-01-01T00:00'), 'offset detection');

// --- tokens ---
ok(isAgentToken('ppo_' + 'a'.repeat(40)), 'well-formed token');
ok(!isAgentToken('ppo_short'), 'short token rejected');
ok(!isAgentToken('sk_' + 'a'.repeat(40)), 'wrong prefix rejected');
ok(!isAgentToken('ppo_' + 'a'.repeat(38) + '!!'), 'odd characters rejected');
const h1 = await hashToken('ppo_x'), h2 = await hashToken('ppo_x');
ok(h1 === h2 && /^[0-9a-f]{64}$/.test(h1), 'hash is stable SHA-256 hex');

// --- protocol ---
eq(negotiateVersion('2025-03-26'), '2025-03-26', 'supported version echoed');
eq(negotiateVersion('1999-01-01'), PROTOCOL_VERSIONS[0], 'unknown version gets the latest');
const host = { clerkId: 'u1' };
const init = await dispatch({}, host, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
eq(init.result.serverInfo.name, 'party-plus-one', 'initialize names the server');
ok(init.result.capabilities.tools && /Press Send|press Send/i.test(init.result.instructions), 'tools capability and send instructions');
eq(await dispatch({}, host, { jsonrpc: '2.0', method: 'notifications/initialized' }), null, 'notifications get no reply');
eq((await dispatch({}, host, { jsonrpc: '2.0', id: 2, method: 'ping' })).result, {}, 'ping');
const list = await dispatch({}, host, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
eq(list.result.tools.map(t => t.name), ['create_event', 'list_events', 'get_event', 'update_event', 'add_guests'], 'tool names');
ok(!list.result.tools.some(t => /send/i.test(t.name)), 'no tool sends invitations');
ok(TOOLS.every(t => t.inputSchema.type === 'object' && t.annotations), 'every tool has a schema and annotations');
eq((await dispatch({}, host, { jsonrpc: '2.0', id: 4, method: 'nope' })).error.code, -32601, 'unknown method');
eq((await dispatch({}, host, { id: 5, method: 'ping' })).error.code, -32600, 'missing jsonrpc field');
eq((await dispatch({}, host, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'launch_rocket' } })).error.code, -32602, 'unknown tool');
const missing = await dispatch({}, host, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_event', arguments: {} } });
ok(missing.result.isError && /event_id/.test(missing.result.content[0].text), 'tool errors come back as readable results');

// --- config ---
const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
ok(!/PARTIES_DEV_USER/.test(toml), 'dev user var never lives in wrangler.toml');
ok(/"\/mcp"/.test(toml), '/mcp runs the worker first');

console.log(`parties-mcp: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
