export { TwistedChessGame } from './twisted-chess-do.js';
import { handleSentry } from './sentry-dashboard.js';
import { handleVighnaa } from './vighnaa.js';
import { handleUsers } from './users-dashboard.js';
import { handleReminders } from './reminders.js';
import { handleDishes } from './dishes.js';
import { handleParties, runPartyReminders } from './parties.js';
import { handleDreamlist } from './dreamlist.js';
import { handleMontage } from './montage.js';
import { handlePartiesMcp } from './parties-mcp.js';
import { runReconciler, runPreScheduler, runWebhookFallback } from './reminders.js';

function newGameId() {
  // short, URL-friendly id
  const a = 'abcdefghjkmnpqrstuvwxyz23456789';
  let s = '';
  const buf = new Uint8Array(8);
  crypto.getRandomValues(buf);
  for (const b of buf) s += a[b % a.length];
  return s;
}

// Fetch a static asset, following the assets server's trailing-slash /
// index.html redirects so we return the actual 200 HTML content.
async function fetchAssetFollow(env, origin, path) {
  let target = new URL(path, origin);
  for (let i = 0; i < 3; i++) {
    const res = await env.ASSETS.fetch(new Request(target.toString()));
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      target = new URL(loc, origin);
      continue;
    }
    return res;
  }
  return env.ASSETS.fetch(new Request(target.toString()));
}

async function handleTwistedChess(request, env, url) {
  const path = url.pathname;

  // Create a new game room.
  if (path === '/twistedchess/api/new' && request.method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch {}
    const gameId = newGameId();
    const stub = env.TWISTED_CHESS.get(env.TWISTED_CHESS.idFromName(gameId));
    const res = await stub.fetch('https://do/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseMinutes: body.baseMinutes,
        incrementSeconds: body.incrementSeconds,
        creatorId: body.creatorId,
        creatorName: body.creatorName,
      }),
    });
    if (!res.ok) return new Response('failed to create game', { status: 500 });
    return Response.json({ gameId });
  }

  // WebSocket connection to a game room.
  if (path === '/twistedchess/ws') {
    const gameId = url.searchParams.get('g');
    if (!gameId) return new Response('missing game id', { status: 400 });
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }
    const stub = env.TWISTED_CHESS.get(env.TWISTED_CHESS.idFromName(gameId));
    return stub.fetch(request);
  }

  // Does a game exist? (used by the client before connecting)
  if (path === '/twistedchess/api/exists') {
    const gameId = url.searchParams.get('g');
    if (!gameId) return Response.json({ exists: false });
    const stub = env.TWISTED_CHESS.get(env.TWISTED_CHESS.idFromName(gameId));
    const res = await stub.fetch('https://do/exists');
    return new Response(await res.text(), {
      headers: { 'content-type': 'application/json' },
    });
  }

  // Serve the game app for /twistedchess and any sub-path (invite links).
  const res = await fetchAssetFollow(env, url.origin, '/twistedchess/index.html');
  return new Response(res.body, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // Canonical redirect: www → non-www
    if (url.hostname === 'www.christopherrathbun.com') {
      url.hostname = 'christopherrathbun.com';
      return Response.redirect(url.toString(), 301);
    }

    // Party Plus One — the party app's own domain (partyplusone.com).
    if (url.hostname === 'www.partyplusone.com') {
      url.hostname = 'partyplusone.com';
      return Response.redirect(url.toString(), 301);
    }
    if (url.hostname === 'partyplusone.com') {
      // Montage guest pages, their API and media — party montages hand guests
      // a partyplusone.com link. Hosts manage montages on christopherrathbun.com.
      if (path.startsWith('/m/') || path.startsWith('/montage/api/m/') || path.startsWith('/montage/media/')) {
        return handleMontage(request, env, url);
      }
      // MCP server for AI agents (token-authenticated).
      if (path === '/mcp' || path === '/mcp/') return handlePartiesMcp(request, env, url);
      // Guest links + the app + its API keep their existing paths.
      if (path.startsWith('/e/') || path === '/parties' || path === '/parties/' || path.startsWith('/parties/')) {
        return handleParties(request, env, url);
      }
      // /app is the host dashboard. Clerk production keys are bound to the
      // christopherrathbun.com root domain, so sign-in only works there —
      // send hosts across. Guests never sign in, so everything guest-facing
      // stays on this domain. (Proper fix later: Clerk satellite domain.)
      if (path === '/app' || path === '/app/' || path.startsWith('/app/')) {
        return Response.redirect('https://christopherrathbun.com/parties' + url.search, 302);
      }
      // Montage's host app signs in on the main domain too (the #/m/<id>
      // fragment survives the redirect in the browser).
      if (path === '/montage' || path === '/montage/') {
        return Response.redirect('https://christopherrathbun.com/montage' + url.search, 302);
      }
      // Real static files (the landing bundle lives under /landing/).
      if (/\.(js|css|png|jpg|jpeg|svg|ico|webmanifest|map|webp|mp4|woff2?)$/.test(path)) {
        return env.ASSETS.fetch(request);
      }
      // Everything else on this domain is the cinematic landing page.
      const landing = await fetchAssetFollow(env, url.origin, '/landing/index.html');
      return new Response(landing.body, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }

    // Users dashboard (Clerk-authenticated)
    if (path === '/users' || path === '/users/' || path.startsWith('/users/') || path === '/api/users' || path.startsWith('/api/users/')) {
      return handleUsers(request, env, url);
    }

    // Dish Chooser — menu-photo scan API for /choosing-dishes
    if (path === '/api/menu-scan') {
      return handleDishes(request, env, url);
    }

    // Reminders — AI medication-reminder calls
    if (path === '/reminders' || path === '/reminders/' || path.startsWith('/reminders/')) {
      return handleReminders(request, env, url);
    }

    // Parties MCP server + agent tokens (before the Parties router)
    if (path === '/parties/mcp' || path.startsWith('/parties/api/agent-tokens')) {
      return handlePartiesMcp(request, env, url);
    }

    // Guest links belong to Party Plus One. Old christopherrathbun.com/e/…
    // and /m/… links (shared, texted, printed as QR codes) move permanently.
    // Only at the edge: under `wrangler dev` every request looks like this
    // host, and local testing needs these pages served here.
    if ((path.startsWith('/e/') || path.startsWith('/m/')) && request.headers.get('cf-ray')) {
      return Response.redirect(`${env.PARTY_BASE_URL || 'https://partyplusone.com'}${path}${url.search}`, 301);
    }

    // Parties — event invitations + RSVPs (/e/<token> is the short guest link)
    if (path === '/parties' || path === '/parties/' || path.startsWith('/parties/') || path.startsWith('/e/')) {
      return handleParties(request, env, url);
    }

    // Dreamlist — a shared dream list (/d/<token> is the short invite link)
    if (path === '/dreamlist' || path === '/dreamlist/' || path.startsWith('/dreamlist/') || path.startsWith('/d/')) {
      return handleDreamlist(request, env, url);
    }

    // Montage — QR photo collection + live slideshow (/m/<token> is the guest link)
    if (path === '/montage' || path === '/montage/' || path.startsWith('/montage/') || path.startsWith('/m/')) {
      return handleMontage(request, env, url);
    }

    // Sentry error dashboard (private, Google-auth gated)
    if (path === '/sentry' || path === '/sentry/' || path.startsWith('/sentry/')) {
      return handleSentry(request, env, url);
    }

    // Vighnaa Text LLM (fun text-style transformer)
    if (path === '/vighnaatextllm' || path === '/vighnaatextllm/' || path.startsWith('/vighnaatextllm/')) {
      // Real static assets pass through to ASSETS.
      if (/\.(js|css|png|jpg|jpeg|svg|ico|webmanifest|map)$/.test(path)) {
        return env.ASSETS.fetch(request);
      }
      const handled = await handleVighnaa(request, env, url);
      if (handled) return handled;
      // Serve the page for /vighnaatextllm and sub-paths.
      const res = await fetchAssetFollow(env, url.origin, '/vighnaatextllm/index.html');
      return new Response(res.body, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }

    // Twisted Chess (game + realtime backend)
    if (path === '/twistedchess' || path === '/twistedchess/' || path.startsWith('/twistedchess/')) {
      // Let real static assets (engine.js, app.js, style.css) pass through to ASSETS.
      if (/\.(js|css|png|svg|ico|webmanifest|map)$/.test(path)) {
        return env.ASSETS.fetch(request);
      }
      return handleTwistedChess(request, env, url);
    }

    // Stella in the Woods countdown → serve the dedicated page
    // Clean route /stella-in-the-woods, plus the original -countdown path.
    if (
      path === '/stella-in-the-woods' || path === '/stella-in-the-woods/' ||
      path === '/stella-in-the-woods-countdown' || path === '/stella-in-the-woods-countdown/'
    ) {
      const res = await fetchAssetFollow(env, url.origin, '/stella-in-the-woods-countdown/index.html');
      return new Response(res.body, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }

    // Redirect /mood-log and /mood-log/* to the dedicated subdomain
    if (path === '/mood-log' || path === '/mood-log/' || path.startsWith('/mood-log/')) {
      const dest = 'https://mood-log.christopherrathbun.com' + path.slice('/mood-log'.length) + url.search;
      return Response.redirect(dest, 301);
    }

    // /profile → serve profile.html (strip trailing slash for asset lookup)
    if (path === '/profile' || path === '/profile/') {
      const profileReq = new Request(new URL('/profile.html', url.origin), request);
      return env.ASSETS.fetch(profileReq);
    }

    // Everything else → landing page static assets
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    // '0 * * * *' (hourly) materializes the next 48h of calls; every other tick
    // (every minute) places any call that is due now. A failed tick is logged,
    // not thrown — the next minute's tick recovers.
    const job = event.cron === '0 * * * *'
      ? runPreScheduler
      : async (env) => { await runReconciler(env); await runWebhookFallback(env); };
    try {
      await job(env);
    } catch (e) {
      console.error('reminders scheduled error', (e && e.stack) || String(e));
    }
    // Party auto-reminders drain on the per-minute tick, isolated so a
    // failure here can never affect the medication-reminder pipeline.
    if (event.cron !== '0 * * * *') {
      try {
        await runPartyReminders(env);
      } catch (e) {
        console.error('party reminders scheduled error', (e && e.stack) || String(e));
      }
    }
  },
};
