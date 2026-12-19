// Montage slideshow — full screen on a TV or laptop. Polls the feed every few
// seconds; anything new jumps the queue, anything the host hides drops out
// (immediately, if it is on screen). Music is generated in the browser.
import { createMusic, TRACKS } from './music.js';
import { qrSvg } from './qr.js';

const $ = (id) => document.getElementById(id);
const token = (location.pathname.match(/^\/m\/([a-z0-9]+)/) || [])[1];
const FEED = `/montage/api/m/${token}/feed`;
const POLL_MS = 4000;
const MAX_VIDEO_MS = 12_000;
const guestUrl = `${location.origin}/m/${token}`;

const music = createMusic();
const s = {
  started: false, paused: false, version: 0,
  items: new Map(), order: [],   // id → item, upload order
  fresh: [], loop: [], history: [],
  current: null, timer: null, layer: 0,
  slideMs: 6000, hostMusicOn: true, musicOverride: null, track: 'glow',
};

/* ---------- Feed ---------- */

async function poll() {
  let data;
  try {
    const res = await fetch(`${FEED}?v=${s.version}`, { cache: 'no-store' });
    if (!res.ok) return;
    data = await res.json();
  } catch { return; }
  applySettings(data);
  if (data.unchanged) return;
  s.version = data.version;
  const incoming = new Map(data.items.map(i => [i.id, i]));
  const added = data.items.filter(i => !s.items.has(i.id) && (i.display || i.video));
  // Gone (hidden or deleted): forget it everywhere, and leave the screen now
  // if it's what is showing.
  for (const id of [...s.items.keys()]) {
    if (!incoming.has(id)) s.items.delete(id);
  }
  s.fresh = s.fresh.filter(id => incoming.has(id));
  s.loop = s.loop.filter(id => incoming.has(id));
  // An item whose preview just arrived (display copy landed after the original
  // started) refreshes in place.
  for (const [id, it] of incoming) if (s.items.has(id)) s.items.set(id, it);
  for (const it of added) s.items.set(it.id, it);
  s.order = data.items.filter(i => s.items.has(i.id)).map(i => i.id);

  if (s.started && added.length && s.version > 0 && s.primed) {
    s.fresh.push(...added.map(i => i.id));
    const last = added[added.length - 1];
    ribbon(added.length > 1 ? `${added.length} new photos!` : last.by ? `New from ${last.by}!` : 'New photo!');
  }
  s.primed = true;

  if (s.current && !s.items.has(s.current)) next();
  else if (s.started && !s.current && s.items.size) next();
  renderEmpty();
}

function applySettings(d) {
  document.title = `${d.emoji || '📸'} ${d.title || 'Slideshow'}`;
  s.slideMs = (d.slide_seconds || 6) * 1000;
  if (d.music_track && d.music_track !== s.track && TRACKS[d.music_track]) {
    s.track = d.music_track; music.setTrack(s.track); $('c-track').value = s.track;
  }
  s.hostMusicOn = !!d.music_on;
  if (!s.started) { $('gate-music').checked = s.hostMusicOn; }
  else if (s.musicOverride === null && music.on !== s.hostMusicOn) { music.setOn(s.hostMusicOn); renderMusic(); }
  for (const [id, text] of [['gate-title', d.title], ['empty-title', d.title]]) $(id).textContent = text || 'Montage';
  for (const id of ['gate-emoji', 'empty-emoji']) $(id).textContent = d.emoji || '📸';
}

/* ---------- Choosing what's next ---------- */

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

function pickNext() {
  while (s.fresh.length) {
    const id = s.fresh.shift();
    if (s.items.has(id)) return id;
  }
  if (!s.loop.length) {
    s.loop = shuffle([...s.order]);
    if (s.loop.length > 1 && s.loop[0] === s.current) s.loop.push(s.loop.shift());
  }
  while (s.loop.length) {
    const id = s.loop.shift();
    if (s.items.has(id)) return id;
  }
  return null;
}

async function next(fromHistory) {
  clearTimeout(s.timer);
  const id = fromHistory || pickNext();
  if (!id) { s.current = null; renderEmpty(); return; }
  const it = s.items.get(id);
  const shown = await show(it);
  if (!shown) {
    // Couldn't load (e.g. a video codec the TV can't play) — skip it this lap.
    s.items.get(id) && (s.items.get(id).broken = (s.items.get(id).broken || 0) + 1);
    if ((s.items.get(id)?.broken || 0) >= 2) s.items.delete(id);
    s.timer = setTimeout(() => next(), 300);
    return;
  }
  if (!fromHistory) { s.history.push(id); if (s.history.length > 50) s.history.shift(); }
  s.current = id;
  if (!s.paused) s.timer = setTimeout(() => next(), shown.ms);
}

function prev() {
  if (s.history.length < 2) return;
  s.history.pop();
  next(s.history[s.history.length - 1]);
}

/* ---------- Drawing a slide ---------- */

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    const t = setTimeout(() => reject(new Error('timeout')), 15000);
    img.onload = () => { clearTimeout(t); (img.decode ? img.decode().catch(() => {}) : Promise.resolve()).then(() => resolve(img)); };
    img.onerror = () => { clearTimeout(t); reject(new Error('img')); };
    img.src = src;
  });
}

function loadVideo(src, poster) {
  return new Promise((resolve, reject) => {
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.setAttribute('playsinline', ''); v.preload = 'auto';
    if (poster) v.poster = poster;
    const t = setTimeout(() => { cleanup(); reject(new Error('timeout')); }, 15000);
    const cleanup = () => { v.oncanplay = null; v.onerror = null; };
    v.oncanplay = () => { clearTimeout(t); cleanup(); resolve(v); };
    v.onerror = () => { clearTimeout(t); cleanup(); reject(new Error('video')); };
    v.src = src;
  });
}

async function show(it) {
  if (!it) return null;
  let fg, ms;
  try {
    if (it.kind === 'video' && it.video) {
      fg = await loadVideo(it.video, it.display);
      ms = Math.min(MAX_VIDEO_MS, Math.max(2000, (fg.duration || 6) * 1000 + 400));
    } else if (it.display) {
      fg = await loadImage(it.display);
      ms = s.slideMs;
    } else return null;
  } catch {
    if (it.kind === 'video' && it.display) {
      // A video the screen can't play still shows as its poster.
      try { fg = await loadImage(it.display); ms = s.slideMs; } catch { return null; }
    } else return null;
  }
  const layers = [$('slide-a'), $('slide-b')];
  const incoming = layers[1 - s.layer];
  const outgoing = layers[s.layer];
  incoming.innerHTML = '';
  incoming.classList.remove('kb');
  const bg = document.createElement('div');
  bg.className = 'bg';
  if (it.display) bg.style.backgroundImage = `url("${it.display}")`;
  fg.className = 'fg';
  incoming.append(bg, fg);
  if (fg.tagName === 'IMG') {
    incoming.style.setProperty('--kb-dur', `${ms / 1000 + 1.5}s`);
    incoming.style.setProperty('--kb-origin', `${20 + Math.random() * 60}% ${20 + Math.random() * 60}%`);
    void incoming.offsetWidth;
    incoming.classList.add('kb');
  } else {
    fg.currentTime = 0;
    fg.play().catch(() => {});
  }
  incoming.classList.add('on');
  outgoing.classList.remove('on');
  s.layer = 1 - s.layer;
  setTimeout(() => {
    if (!outgoing.classList.contains('on')) {
      outgoing.querySelectorAll('video').forEach(v => { v.pause(); v.removeAttribute('src'); v.load(); });
      outgoing.innerHTML = '';
    }
  }, 1400);
  const cap = $('caption');
  cap.hidden = !it.by;
  cap.textContent = it.by ? `📸 ${it.by}` : '';
  return { ms };
}

/* ---------- Chrome ---------- */

let ribbonTimer;
function ribbon(text) {
  const r = $('ribbon');
  r.hidden = false; r.textContent = text;
  r.style.animation = 'none'; void r.offsetWidth; r.style.animation = '';
  clearTimeout(ribbonTimer); ribbonTimer = setTimeout(() => { r.hidden = true; }, 4500);
}

function renderEmpty() {
  const empty = s.started && s.items.size === 0;
  $('empty').hidden = !empty;
  $('corner').hidden = empty || !s.started;
  if (empty) { $('slide-a').classList.remove('on'); $('slide-b').classList.remove('on'); $('caption').hidden = true; }
}

function renderMusic() {
  $('c-music').textContent = music.on ? '🔊' : '🔇';
  $('c-music').title = music.on ? 'Music on — press M to mute' : 'Music off — press M to play';
}

function toggleMusic() {
  s.musicOverride = !music.on;
  music.setOn(s.musicOverride);
  renderMusic();
}

function togglePause() {
  s.paused = !s.paused;
  $('c-pause').textContent = s.paused ? '▶' : '⏸';
  clearTimeout(s.timer);
  if (!s.paused) s.timer = setTimeout(() => next(), 1500);
  document.querySelectorAll('.slide.on video').forEach(v => (s.paused ? v.pause() : v.play().catch(() => {})));
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else document.documentElement.requestFullscreen?.().catch(() => {});
}

let idleTimer;
function wake() {
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => document.body.classList.add('idle'), 3000);
}

let wakeLock = null;
async function holdScreen() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch {}
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && s.started) holdScreen(); });

async function drawQrs() {
  const short = guestUrl.replace(/^https?:\/\//, '');
  $('corner-url').textContent = short;
  $('big-url').textContent = short;
  try {
    const svg = await qrSvg(guestUrl);
    $('corner-qr').innerHTML = svg;
    $('big-qr').innerHTML = svg;
  } catch {
    $('corner-qr').hidden = true;
    $('big-qr').hidden = true;
  }
}

async function start() {
  if (s.started) return;
  s.started = true;
  music.unlock();
  s.musicOverride = $('gate-music').checked === s.hostMusicOn ? null : $('gate-music').checked;
  music.setTrack(s.track);
  music.setOn($('gate-music').checked);
  renderMusic();
  toggleFullscreen();
  holdScreen();
  $('gate').hidden = true;
  wake();
  renderEmpty();
  s.loop = shuffle([...s.order]);
  next();
}

function boot() {
  if (!token) { $('gate-title').textContent = 'This link is not valid.'; return; }
  for (const [id, t] of Object.entries(TRACKS)) {
    const o = document.createElement('option'); o.value = id; o.textContent = t.label; $('c-track').appendChild(o);
  }
  $('c-track').onchange = () => { s.track = $('c-track').value; music.setTrack(s.track); };
  $('c-music').onclick = toggleMusic;
  $('c-pause').onclick = togglePause;
  $('c-next').onclick = () => next();
  $('c-fs').onclick = toggleFullscreen;
  $('start').onclick = start;
  document.addEventListener('mousemove', wake);
  document.addEventListener('touchstart', wake, { passive: true });
  document.addEventListener('keydown', (e) => {
    if (!s.started) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); start(); } return; }
    if (e.target.tagName === 'SELECT') return;
    if (e.key === ' ') { e.preventDefault(); togglePause(); }
    else if (e.key === 'm' || e.key === 'M') toggleMusic();
    else if (e.key === 'f' || e.key === 'F') toggleFullscreen();
    else if (e.key === 'ArrowRight') next();
    else if (e.key === 'ArrowLeft') prev();
    wake();
  });
  drawQrs();
  poll().then(() => {
    $('start').disabled = false;
    $('gate-sub').textContent = s.items.size
      ? `${s.items.size} photo${s.items.size === 1 ? '' : 's'} so far — new ones appear as guests add them.`
      : 'No photos yet — they appear here the moment guests add them.';
  });
  setInterval(poll, POLL_MS);
}

boot();
