// Montage host app — create montages, share the QR, run the show, moderate,
// and take every original home. Routes: #/ (list), #/m/<id> (one montage).
import { qrSvg, qrPng } from './qr.js';
import { TRACKS, createMusic } from './music.js';
import { extForType, fmtBytes } from './rules.js';

const CLIENT_ZIP = 'https://cdn.jsdelivr.net/npm/client-zip@2.4.5/index.js';
const PART_BYTES = 500 * 1024 * 1024;
const EMOJIS = ['📸', '🎉', '🎂', '💍', '🥂', '🎓', '🏖', '🎄', '🪩', '🌸', '🍾', '❤️'];
const $ = (id) => document.getElementById(id);
const root = $('root');
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const state = { clerk: null, dev: null, list: [], m: null, items: [], version: 0, pollTimer: null, preview: null };

let toastTimer;
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 3000);
}

/* ---------- Auth + API ---------- */

function whenClerkReady() {
  if (window.__MONTAGE_DEV__) return Promise.resolve(null);
  return new Promise((resolve) => {
    if (window.Clerk) return resolve(window.Clerk);
    let n = 0;
    const iv = setInterval(() => {
      if (window.Clerk) { clearInterval(iv); resolve(window.Clerk); }
      else if (++n > 100) { clearInterval(iv); resolve(null); }
    }, 100);
  });
}

async function authHeaders() {
  if (state.dev) return {};
  const token = await state.clerk.session.getToken();
  return { authorization: `Bearer ${token}` };
}

async function api(path, opts = {}) {
  const headers = { ...(await authHeaders()), ...(opts.headers || {}) };
  if (opts.body && !headers['content-type']) headers['content-type'] = 'application/json';
  const res = await fetch(path, { ...opts, headers });
  if (res.status === 401 && state.clerk) { state.clerk.openSignIn({ afterSignInUrl: location.href }); throw new Error('Please sign in again.'); }
  let data = null; try { data = await res.json(); } catch {}
  if (!res.ok) throw new Error((data && data.error) || 'Something went wrong.');
  return data;
}

async function boot() {
  state.dev = window.__MONTAGE_DEV__ || null;
  if (!state.dev) {
    const Clerk = await whenClerkReady();
    if (!Clerk) return message("Couldn't load sign-in. Refreshing usually fixes it.");
    try { await Clerk.load(); } catch { return message('Sign-in failed to start. Refresh and try again.'); }
    state.clerk = Clerk;
    if (!Clerk.user) return renderSignedOut();
  }
  window.addEventListener('hashchange', route);
  route();
}

function message(text) {
  root.innerHTML = `<div class="glass gate-card"><p>${esc(text)}</p></div>`;
}

function renderSignedOut() {
  root.innerHTML = `
    <section class="glass intro">
      <div class="em">📸</div>
      <h1>Everyone's photos.<br>One live slideshow.</h1>
      <p>Put a QR code on the wall. Guests scan it and add their photos and videos — no app, no sign-up — and they play on the big screen as they arrive.</p>
      <button class="btn" id="signin">Make a montage</button>
      <div class="steps">
        <div><b>1</b>Make a montage and print its QR code.</div>
        <div><b>2</b>Guests scan and add photos and short videos.</div>
        <div><b>3</b>The slideshow plays them live, with music.</div>
        <div><b>4</b>Download every original afterwards.</div>
      </div>
    </section>`;
  $('signin').onclick = () => state.clerk.openSignIn({ afterSignInUrl: location.href, afterSignUpUrl: location.href });
}

/* ---------- Routing ---------- */

function route() {
  clearInterval(state.pollTimer);
  stopPreview();
  const m = location.hash.match(/^#\/m\/([a-z0-9]+)/);
  if (m) return openMontage(m[1]);
  return renderList();
}

function topbar() {
  const signout = state.clerk ? '<button class="btn btn-ghost btn-sm" id="signout">Sign out</button>' : '<span class="muted" style="font-size:13px">local dev</span>';
  return `<div class="topbar"><a class="brand" href="#/">📸 Montage</a>${signout}</div>`;
}
function bindTopbar() {
  const b = $('signout');
  if (b) b.onclick = () => state.clerk.signOut().then(() => location.reload());
}

/* ---------- List ---------- */

async function renderList() {
  root.innerHTML = topbar() + '<p class="muted">Loading…</p>';
  bindTopbar();
  let data;
  try { data = await api('/montage/api/montages'); } catch (e) { return message(e.message); }
  state.list = data.montages;
  let emoji = EMOJIS[0];
  root.innerHTML = topbar() + `
    <h1>Your montages</h1>
    <p class="muted" style="margin-top:0">Each one gets its own QR code, upload page and live slideshow.</p>
    <form class="glass create" id="create">
      <button type="button" class="emoji-btn" id="emoji" title="Pick an emoji">${emoji}</button>
      <input type="text" id="title" maxlength="120" placeholder="Name it — e.g. Ana's 30th" required />
      <button class="btn" type="submit">Create</button>
    </form>
    <div class="mlist">${state.list.map(card).join('') || ''}</div>
    ${state.list.length ? '' : '<p class="empty">No montages yet — name your first one above.</p>'}`;
  bindTopbar();
  $('emoji').onclick = () => {
    emoji = EMOJIS[(EMOJIS.indexOf(emoji) + 1) % EMOJIS.length];
    $('emoji').textContent = emoji;
  };
  $('create').onsubmit = async (e) => {
    e.preventDefault();
    const title = $('title').value.trim();
    if (!title) return;
    try {
      const d = await api('/montage/api/montages', { method: 'POST', body: JSON.stringify({ title, emoji }) });
      location.hash = `#/m/${d.montage.id}`;
    } catch (err) { toast(err.message); }
  };
}

function card(m) {
  return `<a class="glass mcard" href="#/m/${esc(m.id)}">
    <div class="em">${esc(m.emoji)}</div>
    <h3>${esc(m.title)}</h3>
    <div class="meta">${m.stats.items} item${m.stats.items === 1 ? '' : 's'} · ${fmtBytes(m.stats.bytes)}${m.event ? ` · 🎉 ${esc(m.event.title)}` : ''}</div>
    <span class="pill ${m.status}">${m.status === 'open' ? 'Taking uploads' : 'Uploads closed'}</span>
    ${m.role === 'coowner' ? '<span class="pill">Shared with you</span>' : m.owners && m.owners.length ? `<span class="pill">+${m.owners.length} co-owner${m.owners.length === 1 ? '' : 's'}</span>` : ''}
  </a>`;
}

/* ---------- One montage ---------- */

async function openMontage(id) {
  root.innerHTML = topbar() + '<p class="muted">Loading…</p>';
  bindTopbar();
  try {
    const d = await api(`/montage/api/montages/${id}`);
    state.m = devLinks(d.montage); state.items = []; state.version = 0;
  } catch (e) { return message(e.message); }
  renderDetail();
  await loadItems();
  state.pollTimer = setInterval(() => { if (!document.hidden) loadItems(); }, 5000);
}

function renderDetail() {
  const m = state.m;
  const trackOpts = Object.entries(TRACKS).map(([k, t]) => `<option value="${k}"${k === m.music_track ? ' selected' : ''}>${esc(t.label)}</option>`).join('');
  const speedOpts = [4, 6, 8, 12].map(s => `<option value="${s}"${s === m.slide_seconds ? ' selected' : ''}>${s} seconds</option>`).join('');
  root.innerHTML = topbar() + `
    <a class="back" href="#/">← All montages</a>
    <section class="glass dhead">
      <div class="em">${esc(m.emoji)}</div>
      <div class="grow">
        <h1 id="m-title" contenteditable="true" spellcheck="false">${esc(m.title)}</h1>
        <div class="stats" id="stats"></div>
        ${m.event ? `<div class="muted" style="font-size:13px;margin-top:4px">🎉 Part of <a href="/parties">${esc(m.event.title)}</a> on Party Plus One</div>` : ''}
      </div>
      <a class="btn" href="${esc(m.links.show)}" target="_blank" rel="noopener">▶ Open slideshow</a>
    </section>

    <div class="cols">
      <div>
        <section class="glass card">
          <h2>Guests scan this</h2>
          <div class="qrbox" id="qr"></div>
          <div class="linkrow"><input type="text" readonly value="${esc(m.links.guest)}" id="guest-link" /><button class="btn btn-ghost btn-sm" id="copy-guest">Copy</button></div>
          <div class="btnrow">
            <button class="btn btn-ghost btn-sm" id="dl-qr">Download QR</button>
            <button class="btn btn-ghost btn-sm" id="print-qr">Print a sign</button>
          </div>
        </section>
        <section class="glass card" style="margin-top:14px">
          <h2>Settings</h2>
          <div class="setting"><span>Taking uploads</span><label class="switch"><input type="checkbox" id="s-open" ${m.status === 'open' ? 'checked' : ''}><span></span></label></div>
          <div class="setting"><span>Music on the slideshow</span><label class="switch"><input type="checkbox" id="s-music" ${m.music_on ? 'checked' : ''}><span></span></label></div>
          <div class="setting"><span>Track <button class="btn btn-ghost btn-sm" id="s-preview" type="button" style="margin-left:6px;padding:4px 10px">▶ Hear it</button></span><select id="s-track">${trackOpts}</select></div>
          <div class="setting"><span>Each photo shows for</span><select id="s-speed">${speedOpts}</select></div>
          <div class="setting"><span>Slideshow link</span><button class="btn btn-ghost btn-sm" id="copy-show">Copy</button></div>
        </section>
        <section class="glass card" style="margin-top:14px" id="owners-card"></section>
      </div>
      <section class="glass card">
        <div class="uploads-head">
          <h2 id="up-title">Uploads</h2>
          <div class="btnrow" style="margin:0">
            <label class="muted" style="font-size:13px;display:flex;gap:6px;align-items:center"><input type="checkbox" id="z-hidden" /> include hidden</label>
            <button class="btn btn-sm" id="dl-all">Download album</button>
          </div>
        </div>
        <div class="progress-line" id="zip-progress" hidden></div>
        <div class="hgrid" id="hgrid"></div>
        <p class="empty" id="h-empty">Nothing yet. Share the QR — uploads show up here live, and you can hide anything with one tap.</p>
      </section>
    </div>
    <div class="danger">${m.role === 'owner' ? '<button id="del-m">Delete this montage and everything in it</button>' : ''}</div>`;
  bindTopbar();
  renderStats();

  qrSvg(m.links.guest).then(svg => { $('qr').innerHTML = svg; }).catch(() => { $('qr').innerHTML = '<p class="muted" style="padding:20px;color:#333">QR unavailable offline — use the link.</p>'; });
  renderOwners();
  $('copy-guest').onclick = () => copy(m.links.guest);
  $('copy-show').onclick = () => copy(m.links.show);
  $('dl-qr').onclick = downloadQr;
  $('print-qr').onclick = printSign;

  const title = $('m-title');
  title.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); title.blur(); } };
  title.onblur = () => {
    const t = title.textContent.trim();
    if (!t) { title.textContent = m.title; return; }
    if (t !== m.title) save({ title: t }, 'Renamed.');
  };
  $('s-open').onchange = (e) => save({ status: e.target.checked ? 'open' : 'closed' }, e.target.checked ? 'Taking uploads again.' : 'Uploads closed — the gallery stays up.');
  $('s-music').onchange = (e) => save({ music_on: e.target.checked }, e.target.checked ? 'Music on.' : 'Music off.');
  $('s-track').onchange = (e) => { save({ music_track: e.target.value }, 'Track changed.'); if (state.preview?.on) state.preview.setTrack(e.target.value); };
  $('s-speed').onchange = (e) => save({ slide_seconds: Number(e.target.value) }, 'Slide speed saved.');
  $('s-preview').onclick = togglePreview;
  $('dl-all').onclick = downloadAlbum;
  const del = $('del-m');
  if (del) del.onclick = deleteMontage;
}

/* ---------- Co-owners ---------- */

// Same model as Party Plus One co-hosts: add an email; when that person signs
// in with it, the montage is in their list. No email is sent — tell them.
function renderOwners() {
  const m = state.m;
  const card = $('owners-card');
  if (!card) return;
  const mine = m.role === 'owner';
  const rows = (m.owners || []).map(e => `<div class="owner-row"><span>${esc(e)}</span>${
    mine ? `<button class="owner-x" data-email="${esc(e)}" title="Remove">✕</button>` : ''}</div>`).join('');
  card.innerHTML = `
    <h2>Co-owners</h2>
    <p class="muted" style="font-size:13px;margin:-4px 0 10px">${mine
      ? 'They can do everything you can except delete the montage. They sign in at christopherrathbun.com/montage with this email — no invite email is sent, so let them know.'
      : m.role === 'coowner' ? 'This montage was shared with you.' : 'You manage this as a host of the party.'}</p>
    ${rows || '<p class="muted" style="font-size:14px;margin:0 0 10px">Just you so far.</p>'}
    ${mine ? `<form class="linkrow" id="owner-form"><input type="text" inputmode="email" autocomplete="email" id="owner-email" placeholder="friend@example.com" /><button class="btn btn-ghost btn-sm" type="submit">Add</button></form>` : ''}
    ${m.role === 'coowner' ? '<div class="btnrow"><button class="btn btn-ghost btn-sm" id="owner-leave">Leave this montage</button></div>' : ''}`;
  card.querySelectorAll('.owner-x').forEach(b => { b.onclick = () => removeOwner(b.dataset.email); });
  const f = $('owner-form');
  if (f) f.onsubmit = async (e) => {
    e.preventDefault();
    const email = $('owner-email').value.trim();
    if (!email) return;
    try {
      const d = await api(`/montage/api/montages/${m.id}/owners`, { method: 'POST', body: JSON.stringify({ email }) });
      m.owners = d.owners; renderOwners(); toast(`Added ${email}. Tell them to sign in with that email.`);
    } catch (err) { toast(err.message); }
  };
  const leave = $('owner-leave');
  if (leave) leave.onclick = async () => {
    if (!confirm('Leave this montage? You will lose access until the owner adds you again.')) return;
    const me = await myEmail();
    if (!me) return toast("Couldn't tell which email you're signed in with.");
    try { await api(`/montage/api/montages/${m.id}/owners`, { method: 'DELETE', body: JSON.stringify({ email: me }) }); location.hash = '#/'; }
    catch (err) { toast(err.message); }
  };
}

async function myEmail() {
  if (state.dev) return state.dev.email || null;
  return state.clerk?.user?.primaryEmailAddress?.emailAddress?.toLowerCase() || null;
}

async function removeOwner(email) {
  if (!confirm(`Remove ${email}? They lose access to this montage.`)) return;
  try {
    const d = await api(`/montage/api/montages/${state.m.id}/owners`, { method: 'DELETE', body: JSON.stringify({ email }) });
    state.m.owners = d.owners; renderOwners(); toast('Removed.');
  } catch (e) { toast(e.message); }
}

function renderStats() {
  const st = state.m.stats;
  const shown = st.items - st.hidden;
  $('stats').innerHTML = `<span><b>${st.items}</b> uploaded</span><span><b>${fmtBytes(st.bytes)}</b></span>${st.hidden ? `<span><b>${st.hidden}</b> hidden</span>` : ''}<span>${state.m.status === 'open' ? '🟢 Taking uploads' : '🟡 Uploads closed'}</span>`;
  $('up-title').textContent = shown || st.hidden ? `Uploads · ${st.items}` : 'Uploads';
}

async function save(fields, msg) {
  try {
    const d = await api(`/montage/api/montages/${state.m.id}`, { method: 'PATCH', body: JSON.stringify(fields) });
    state.m = { ...state.m, ...devLinks(d.montage) };
    renderStats();
    if (msg) toast(msg);
  } catch (e) { toast(e.message); }
}

function copy(text) {
  navigator.clipboard?.writeText(text).then(() => toast('Link copied.'), () => toast(text));
}

// `wrangler dev` reports the production hostname to the worker, so links it
// builds point at the live site. When this page is served from the dev
// server, rebase them onto it.
function devLinks(m) {
  if (!/^(localhost|127\.0\.0\.1)$/.test(location.hostname) || !m?.links) return m;
  const rebase = (u) => location.origin + new URL(u).pathname;
  return { ...m, links: { guest: rebase(m.links.guest), show: rebase(m.links.show) } };
}

/* ---------- Uploads grid ---------- */

async function loadItems() {
  if (!state.m) return;
  const id = state.m.id;
  let d;
  try { d = await api(`/montage/api/montages/${id}/items`); } catch { return; }
  if (!state.m || state.m.id !== id) return;
  state.items = d.items;
  state.m.stats.items = d.items.length;
  state.m.stats.hidden = d.items.filter(i => i.hidden).length;
  state.m.stats.bytes = d.items.reduce((a, i) => a + (i.bytes || 0), 0);
  renderStats();
  renderGrid();
}

function renderGrid() {
  const grid = $('hgrid');
  if (!grid) return;
  $('h-empty').hidden = !!state.items.length;
  const known = new Map([...grid.children].map(n => [n.dataset.id, n]));
  const frag = document.createDocumentFragment();
  for (const it of state.items) {
    let tile = known.get(it.id);
    if (!tile) {
      tile = document.createElement('div');
      tile.className = 'htile';
      tile.dataset.id = it.id;
    }
    const sig = `${it.hidden}|${it.display}|${it.state}`;
    if (tile.dataset.sig !== sig) {
      tile.dataset.sig = sig;
      tile.classList.toggle('is-hidden', it.hidden);
      const media = it.display
        ? `<img loading="lazy" alt="" src="${esc(it.display)}">`
        : `<div class="noimg">${it.kind === 'video' ? '🎬' : '🖼'}</div>`;
      const tag = it.state !== 'ready' ? '<span class="tag">uploading…</span>' : it.kind === 'video' ? `<span class="tag">▶ ${Math.round((it.duration_ms || 0) / 1000)}s</span>` : '';
      tile.innerHTML = `${media}${tag}<div class="acts">
        <button class="hide-btn" data-act="hide">${it.hidden ? 'Show' : 'Hide'}</button>
        <button data-act="del" title="Delete for good">🗑</button></div>`;
      // A hidden item's public URL 404s, so preview it through the host route.
      const img = tile.querySelector('img');
      if (img && it.hidden) hostPreview(img, it);
      if (img) img.onclick = () => window.open(it.hidden ? '#' : (it.original || it.display), '_blank', 'noopener');
      tile.querySelector('[data-act=hide]').onclick = () => setHidden(it, !it.hidden);
      tile.querySelector('[data-act=del]').onclick = () => deleteItem(it);
    }
    frag.appendChild(tile);
  }
  grid.replaceChildren(frag);
}

async function hostPreview(img, it) {
  img.removeAttribute('src');
  try {
    const res = await fetch(`/montage/api/montages/${state.m.id}/items/${it.id}/original`, { headers: await authHeaders() });
    if (!res.ok || !/^image\/(jpeg|png|gif|webp)/.test(res.headers.get('content-type') || '')) return;
    img.src = URL.createObjectURL(await res.blob());
  } catch {}
}

async function setHidden(it, hidden) {
  it.hidden = hidden;
  renderGrid();
  try {
    await api(`/montage/api/montages/${state.m.id}/items/${it.id}`, { method: 'PATCH', body: JSON.stringify({ hidden }) });
    toast(hidden ? 'Hidden — gone from the slideshow within seconds.' : 'Back in the slideshow.');
    loadItems();
  } catch (e) { it.hidden = !hidden; renderGrid(); toast(e.message); }
}

async function deleteItem(it) {
  if (!confirm('Delete this for good? It cannot be recovered. (Hide keeps it in your album instead.)')) return;
  try {
    await api(`/montage/api/montages/${state.m.id}/items/${it.id}`, { method: 'DELETE' });
    state.items = state.items.filter(x => x.id !== it.id);
    renderGrid(); toast('Deleted.'); loadItems();
  } catch (e) { toast(e.message); }
}

async function deleteMontage() {
  const n = state.items.length;
  if (!confirm(`Delete "${state.m.title}" and all ${n} upload${n === 1 ? '' : 's'}? This cannot be undone.`)) return;
  try {
    await api(`/montage/api/montages/${state.m.id}`, { method: 'DELETE' });
    toast('Montage deleted.');
    location.hash = '#/';
  } catch (e) { toast(e.message); }
}

/* ---------- QR sign ---------- */

async function downloadQr() {
  try {
    const url = await qrPng(state.m.links.guest, 1400);
    const a = document.createElement('a');
    a.href = url; a.download = `${slug(state.m.title)}-qr.png`; a.click();
  } catch { toast("Couldn't make the QR image."); }
}

async function printSign() {
  let svg;
  try { svg = await qrSvg(state.m.links.guest); } catch { return toast("Couldn't make the QR code."); }
  const w = window.open('', '_blank');
  if (!w) return toast('Allow pop-ups to print the sign.');
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(state.m.title)} — scan to add photos</title>
    <style>
      @page { size: letter portrait; margin: 0.6in; }
      body { font-family: -apple-system, "Segoe UI", system-ui, sans-serif; text-align: center; color: #140a1c; margin: 0; }
      .em { font-size: 80px; margin-top: 20px; }
      h1 { font-size: 46px; margin: 8px 0 6px; letter-spacing: -0.02em; }
      p { font-size: 24px; margin: 0 0 28px; color: #4b3a5c; }
      .qr { width: 5.2in; height: 5.2in; margin: 0 auto; }
      .qr svg { width: 100%; height: 100%; }
      .url { margin-top: 18px; font-size: 18px; color: #6a5a7a; }
    </style></head><body>
      <div class="em">${esc(state.m.emoji)}</div>
      <h1>${esc(state.m.title)}</h1>
      <p>Scan to add your photos &amp; videos to the slideshow</p>
      <div class="qr">${svg}</div>
      <div class="url">${esc(state.m.links.guest.replace(/^https?:\/\//, ''))}</div>
      <script>window.onload = () => setTimeout(() => window.print(), 300);<\/script>
    </body></html>`);
  w.document.close();
}

function slug(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'montage'; }

/* ---------- Music preview ---------- */

function togglePreview() {
  state.preview ||= createMusic();
  const p = state.preview;
  if (p.on) { stopPreview(); return; }
  p.unlock(); p.setTrack($('s-track').value); p.setOn(true);
  $('s-preview').textContent = '■ Stop';
}
function stopPreview() {
  if (state.preview?.on) state.preview.setOn(false);
  const b = $('s-preview'); if (b) b.textContent = '▶ Hear it';
}

/* ---------- Album download ---------- */

async function downloadAlbum() {
  const includeHidden = $('z-hidden').checked;
  const items = state.items.filter(i => (includeHidden || !i.hidden) && (i.original || i.display || i.hidden));
  if (!items.length) return toast('Nothing to download yet.');
  let downloadZip;
  try { ({ downloadZip } = await import(CLIENT_ZIP)); } catch { return toast("Couldn't load the zip tool — check your connection."); }

  const base = slug(state.m.title);
  const names = new Set();
  const entries = items.slice().reverse().map((it, i) => {
    const who = it.by ? `-${slug(it.by)}` : '';
    let name = `${String(i + 1).padStart(4, '0')}${who}.${extForType(it.content_type)}`;
    while (names.has(name)) name = `x${name}`;
    names.add(name);
    return { it, name, bytes: it.bytes || 0, at: new Date((it.at || '').replace(' ', 'T') + 'Z') };
  });
  const total = entries.reduce((a, e) => a + e.bytes, 0);
  const progress = $('zip-progress');
  progress.hidden = false;
  let done = 0;
  const id = state.m.id;

  async function* files(list) {
    for (const e of list) {
      const res = await fetch(`/montage/api/montages/${id}/items/${e.it.id}/original`, { headers: await authHeaders() });
      if (!res.ok) { done += e.bytes; continue; }
      done += e.bytes;
      progress.textContent = `Zipping… ${fmtBytes(done)} of ${fmtBytes(total)}`;
      yield { name: e.name, input: res, lastModified: isNaN(e.at) ? new Date() : e.at };
    }
  }

  $('dl-all').disabled = true;
  try {
    // Stream straight to disk where the browser allows it — no size limit.
    if ('showSaveFilePicker' in window) {
      let handle;
      try {
        handle = await window.showSaveFilePicker({ suggestedName: `${base}.zip`, types: [{ description: 'Zip archive', accept: { 'application/zip': ['.zip'] } }] });
      } catch { progress.hidden = true; return; }
      const writable = await handle.createWritable();
      await downloadZip(files(entries)).body.pipeTo(writable);
      progress.textContent = `Saved ${entries.length} files (${fmtBytes(total)}).`;
      return;
    }
    // Otherwise split into parts small enough to hold in memory.
    const parts = [];
    let cur = [], size = 0;
    for (const e of entries) {
      if (cur.length && size + e.bytes > PART_BYTES) { parts.push(cur); cur = []; size = 0; }
      cur.push(e); size += e.bytes;
    }
    if (cur.length) parts.push(cur);
    for (let p = 0; p < parts.length; p++) {
      const blob = await downloadZip(files(parts[p])).blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = parts.length > 1 ? `${base}-part-${p + 1}-of-${parts.length}.zip` : `${base}.zip`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    }
    progress.textContent = `Downloaded ${entries.length} files (${fmtBytes(total)})${parts.length > 1 ? ` in ${parts.length} parts` : ''}.`;
  } catch (e) {
    progress.textContent = 'The download stopped partway — try again.';
  } finally {
    $('dl-all').disabled = false;
  }
}

boot();
