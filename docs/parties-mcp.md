# Party Plus One MCP server

Lets an AI agent create and manage Party Plus One events for a host.

- **Endpoint:** `https://partyplusone.com/mcp` (also `christopherrathbun.com/parties/mcp`). Error messages point hosts to `partyplusone.com/app`.
- **Transport:** MCP Streamable HTTP, stateless: JSON-RPC over POST, JSON responses, no SSE stream (GET returns 405). Protocol versions 2025-06-18, 2025-03-26, 2024-11-05.
- **Auth:** `Authorization: Bearer ppo_…`, a personal agent token the host creates in the dashboard's **Connect an AI agent** panel. The token acts as that host. It is shown once; only its SHA-256 hash is stored. Hosts can have up to 10 tokens and revoke any of them.
- **Code:** `src/parties-mcp.js`; tests in `test/parties-mcp.test.mjs`.

## Connect

Claude Code:

```bash
claude mcp add --transport http party-plus-one https://partyplusone.com/mcp --header "Authorization: Bearer ppo_…"
```

Other clients: server URL `https://partyplusone.com/mcp` with the same header.
Claude.ai custom connectors need OAuth, which this server does not offer yet.

## Tools

| Tool | What it does |
|---|---|
| `create_event` | Creates an event; can also add `guests` and a `date_options` poll. Returns the event id and open invite link. |
| `list_events` | Hosted and co-hosted events with RSVP counts, plus events the host is attending. |
| `get_event` | Settings, RSVP totals, guest list with RSVPs, comments, and date-poll results. |
| `update_event` | Changes only the fields passed; `status: "cancelled"` cancels. |
| `add_guests` | Adds guests (phone or email each); reports duplicates and invalid entries as skipped. |

Every tool calls the dashboard's own handlers in `src/parties.js`, so validation, limits and co-host permissions are identical.

**Agents cannot send invitations, reminders or texts.** Messaging real people stays a host action: the host presses Send on the dashboard. Every result that changes a guest list says so in `next_step`.

Times can be local wall-clock (`"2027-01-15T20:00"`) with the event's IANA `timezone`; the server converts them to UTC. Strings that already carry an offset pass through unchanged.

## Safety

- 50 agent-created events per host per day (`party_agent_actions`).
- Browser requests from other origins are refused, which protects against CSRF and DNS rebinding. Agents send no Origin header.
- Tool failures come back as `isError` results that the model can read. Protocol errors use JSON-RPC error codes.

## Local development

`PARTIES_DEV_USER` (passed with `wrangler dev --var`, never in `wrangler.toml`) stands in for a Clerk session on the token endpoints, gated the same way as Montage and Dreamlist. Create a token with
`curl -X POST localhost:8793/parties/api/agent-tokens -d '{"name":"dev"}'`, then call `/parties/mcp`.
