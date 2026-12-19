// Montage guest page — pick or drop photos/videos, upload each one on its
// own, and browse everyone's. A file that fails a rule (a video over ten
// seconds, a PDF, something over 100 MB) is refused alone; the rest of the
// batch carries on.
import { checkFile, normalizeType, kindFor, fmtBytes, cleanName } from './rules.js';

const $ = (id) => document.getElementById(id);
const token = (location.pathname.match(/^\/m\/([a-z0-9]+)/) || [])[1];
const API = `/montage/api/m/${token}`;
const CONCURRENCY = 3;
const DISPLAY_MAX = 2048;
const HEIC2ANY = 'https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js';

const state = { montage: null, open: false, items: [], version: 0, queue: [], active: 0, lbIndex: -1 };

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg; t.classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 3200);
}
const el = (tag, cls, txt) => { const n = document.createElement(tag); if (cls) n.className = cls; if (txt != null) n.textContent = txt; return n; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/* ---------- Boot ---------- */

async function boot() {
  if (!token) { $('title').textContent = 'This link is not valid.'; return; }
  let data;
  try {
    const res = await fetch(API);
    data = await res.json();
    if (!res.ok) throw new Error(data.error || 'not found');
  } catch (e) {
    $('title').textContent = 'This montage link is not valid.';
    $('sub').textContent = 'Check the QR code or ask the host for the link.';
    return;
  }
  const m = data.montage;
  state.montage = m; state.open = m.open;
  $('emoji').textContent = m.emoji || '📸';
  $('title').textContent = m.title;
  if (m.party) {
    $('party').hidden = false;
    $('party').innerHTML = '';
    $('party').append('Part of ', Object.assign(el('a', null, `${m.party.emoji || '🎉'} ${m.party.title}`), { href: m.party.link }));
  }
  setOpen(m.open);
  $('name').value = localStorage.getItem('montage:name') || '';
  $('name').addEventListener('change', () => localStorage.setItem('montage:name', $('name').value.trim()));
  bindPicking();
  await refreshGallery();
  setInterval(() => { if (!document.hidden) refreshGallery(); }, 10_000);
}

function setOpen(open) {
  state.open = open;
  $('add-card').hidden = !open;
  $('closed').hidden = open;
}

/* ---------- Picking ---------- */

function bindPicking() {
  $('pick-btn').addEventListener('click', () => $('picker').click());
  $('picker').addEventListener('change', () => {
    addFiles([...$('picker').files]);
    $('picker').value = '';
  });
  let depth = 0;
  const drop = $('drop');
  window.addEventListener('dragenter', (e) => { if (hasFiles(e)) { depth++; drop.classList.add('over'); } });
  window.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) drop.classList.remove('over'); });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); depth = 0; drop.classList.remove('over');
    if (!state.open) { toast("This montage isn't taking uploads."); return; }
    addFiles([...e.dataTransfer.files]);
  });
  window.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length && state.open) addFiles(files);
  });
  $('qclear').addEventListener('click', () => {
    state.queue = state.queue.filter(j => j.status !== 'done' && j.status !== 'rejected');
    renderQueue();
  });
  window.addEventListener('beforeunload', (e) => {
    if (state.queue.some(j => ['waiting', 'preparing', 'queued', 'uploading'].includes(j.status))) {
      e.preventDefault(); e.returnValue = '';
    }
  });
}

function hasFiles(e) { return [...(e.dataTransfer?.types || [])].includes('Files'); }

let seq = 0;
function addFiles(files) {
  if (!files.length) return;
  for (const file of files) {
    const job = { id: ++seq, file, type: normalizeType(file.type, file.name), status: 'waiting', progress: 0, msg: 'Waiting…', thumb: null, row: null };
    state.queue.push(job);
  }
  renderQueue();
  keepAwake();
  runPrep();
}

// Files are prepared one at a time, in the order they were picked. A phone
// that picks twenty 12-megapixel photos would otherwise decode all twenty at
// once (about a gigabyte) and Safari would kill the tab. It also means files
// reach the server — and the gallery — in the order the guest chose them.
let prepping = false;
async function runPrep() {
  if (prepping) return;
  prepping = true;
  try {
    for (let job; (job = state.queue.find(j => j.status === 'waiting'));) {
      job.status = 'preparing'; job.msg = 'Checking…'; updateRow(job);
      await prepare(job);
    }
  } finally { prepping = false; }
}

/* ---------- Per-file preparation ---------- */

async function prepare(job) {
  // (called only from runPrep, one file at a time)
  const kind = kindFor(job.type);
  try {
    if (kind === 'video') {
      const v = await probeVideo(job.file);
      job.durationMs = v.durationMs; job.width = v.width; job.height = v.height; job.display = v.poster;
    }
    const problem = checkFile({ type: job.type, size: job.file.size, durationMs: job.durationMs });
    if (problem) return reject(job, problem);
    if (kind === 'photo') {
      job.msg = 'Getting ready…'; updateRow(job);
      const d = await makePhotoDisplay(job.file, job.type);
      if (d) { job.display = d.blob; job.width = d.width; job.height = d.height; }
    }
    if (job.display) job.thumb = URL.createObjectURL(job.display);
    else if (kind === 'photo' && /^image\/(jpeg|png|gif|webp)$/.test(job.type)) job.thumb = URL.createObjectURL(job.file);
    job.status = 'queued'; job.msg = 'Waiting…';
  } catch (e) {
    // A video we couldn't even open is refused; a photo we couldn't preview
    // still goes up — the original is what matters.
    if (kind === 'video') return reject(job, "Couldn't read this video's length.");
    if (!kind) return reject(job, checkFile({ type: job.type, size: job.file.size }) || 'Only photos and videos can be added.');
    job.status = 'queued'; job.msg = 'Waiting…';
  }
  updateRow(job);
  pump();
}

function reject(job, msg) {
  job.status = 'rejected'; job.msg = msg;
  updateRow(job); renderSummary();
}

function probeVideo(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.preload = 'metadata'; v.muted = true; v.playsInline = true;
    v.setAttribute('playsinline', ''); v.setAttribute('muted', '');
    let done = false;
    const finish = (val, err) => {
      if (done) return; done = true;
      clearTimeout(timer); v.removeAttribute('src'); v.load(); URL.revokeObjectURL(url);
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => {
      // Metadata came but no frame: keep the length, skip the poster.
      if (Number.isFinite(v.duration) && v.duration > 0) finish({ durationMs: v.duration * 1000, width: v.videoWidth, height: v.videoHeight, poster: null });
      else finish(null, new Error('timeout'));
    }, 9000);
    v.addEventListener('error', () => finish(null, new Error('unreadable')));
    v.addEventListener('loadedmetadata', () => {
      if (!Number.isFinite(v.duration)) {
        // Some WebM files report Infinity until you seek to the end.
        v.currentTime = 1e9;
        v.addEventListener('durationchange', () => {
          if (Number.isFinite(v.duration)) finish({ durationMs: v.duration * 1000, width: v.videoWidth, height: v.videoHeight, poster: null });
        }, { once: true });
        return;
      }
      // Too long? No need for a poster — say so right away.
      if (v.duration * 1000 > 10_500) return finish({ durationMs: v.duration * 1000, width: v.videoWidth, height: v.videoHeight, poster: null });
      v.currentTime = Math.min(0.2, v.duration / 2);
    });
    v.addEventListener('seeked', async () => {
      try {
        const poster = await frameToJpeg(v, v.videoWidth, v.videoHeight);
        finish({ durationMs: v.duration * 1000, width: v.videoWidth, height: v.videoHeight, poster });
      } catch {
        finish({ durationMs: v.duration * 1000, width: v.videoWidth, height: v.videoHeight, poster: null });
      }
    }, { once: true });
    v.src = url;
  });
}

function fit(w, h) {
  const s = Math.min(1, DISPLAY_MAX / Math.max(w, h));
  return [Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))];
}

function frameToJpeg(source, w, h) {
  if (!w || !h) return Promise.reject(new Error('no size'));
  const [cw, ch] = fit(w, h);
  const c = document.createElement('canvas');
  c.width = cw; c.height = ch;
  c.getContext('2d').drawImage(source, 0, 0, cw, ch);
  return new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('encode'))), 'image/jpeg', 0.85));
}

async function decodeImage(blob) {
  if ('createImageBitmap' in window) {
    try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch {}
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode')); };
    img.src = url;
  });
}

let heicLoader = null;
function loadHeic2any() {
  if (window.heic2any) return Promise.resolve(window.heic2any);
  heicLoader ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = HEIC2ANY; s.onload = () => resolve(window.heic2any); s.onerror = () => reject(new Error('heic2any'));
    document.head.appendChild(s);
  });
  return heicLoader;
}

// A screen-sized JPEG for the slideshow and gallery. The original is never
// touched. Animated GIFs keep their motion by skipping this step.
async function makePhotoDisplay(file, type) {
  if (type === 'image/gif') return null;
  let source;
  try {
    source = await decodeImage(file);
  } catch {
    if (!/heic|heif/.test(type)) return null;
    try {
      const h2a = await loadHeic2any();
      const out = await h2a({ blob: file, toType: 'image/jpeg', quality: 0.85 });
      source = await decodeImage(Array.isArray(out) ? out[0] : out);
    } catch { return null; }
  }
  const w = source.width || source.naturalWidth, h = source.height || source.naturalHeight;
  try {
    const blob = await frameToJpeg(source, w, h);
    return { blob, width: w, height: h };
  } finally {
    if (source.close) source.close();
  }
}

/* ---------- Uploading ---------- */

function pump() {
  while (state.active < CONCURRENCY) {
    const job = state.queue.find(j => j.status === 'queued');
    if (!job) break;
    state.active++;
    job.status = 'uploading';
    upload(job).finally(() => { state.active--; pump(); renderSummary(); maybeRelease(); });
  }
  renderSummary();
}

// Items are registered on the server one at a time, in queue order, so three
// parallel uploads can't race each other into the wrong gallery order.
let createChain = Promise.resolve();

class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

// Retry the flaky parts of the network, never a refusal: a 4xx (other than
// "slow down") is the server's answer, not an accident.
async function withRetry(fn, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      if (e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) throw e;
      await sleep(1000 * (i + 1) * (i + 1));
    }
  }
  throw last;
}

async function postJson(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let data = null; try { data = await res.json(); } catch {}
  if (!res.ok) throw new HttpError(res.status, (data && data.error) || 'Upload failed.');
  return data;
}

function putWithProgress(url, blob, headers, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let data = null; try { data = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new HttpError(xhr.status, (data && data.error) || 'Upload failed.'));
    };
    xhr.onerror = () => reject(new Error('network'));
    xhr.ontimeout = () => reject(new Error('timeout'));
    xhr.send(blob);
  });
}

async function upload(job) {
  job.msg = 'Uploading…'; job.progress = 0.02; updateRow(job);
  try {
    if (!job.item) {
      const turn = createChain;
      let release; createChain = new Promise(r => { release = r; });
      try { await turn; job.item = await withRetry(() => postJson(`${API}/items`, {
        contentType: job.type, filename: job.file.name, bytes: job.file.size,
        durationMs: job.durationMs ?? null, width: job.width || null, height: job.height || null,
        name: cleanName($('name').value),
      })); } finally { release(); }
    }
    const headers = { 'x-upload-key': job.item.uploadKey };
    const displayShare = job.display ? Math.min(0.15, job.display.size / (job.display.size + job.file.size)) : 0;
    if (job.display && !job.displayDone) {
      await withRetry(() => putWithProgress(`${API}/items/${job.item.id}/display`, job.display,
        { ...headers, 'content-type': 'image/jpeg' }, (p) => { job.progress = p * displayShare; updateRow(job); }));
      job.displayDone = true;
      job.msg = 'On the big screen — finishing upload…';
    }
    await withRetry(() => putWithProgress(`${API}/items/${job.item.id}/original`, job.file,
      { ...headers, 'content-type': job.type || 'application/octet-stream' },
      (p) => { job.progress = displayShare + p * (1 - displayShare); updateRow(job); }));
    job.status = 'done'; job.progress = 1; job.msg = `Added · ${fmtBytes(job.file.size)}`;
    updateRow(job);
    refreshGallery();
  } catch (e) {
    if (e instanceof HttpError && e.status === 403) {
      // Montage closed or full while this was waiting.
      job.status = 'rejected'; job.msg = e.message;
      if (/stopped taking/.test(e.message)) setOpen(false);
    } else if (e instanceof HttpError && e.status >= 400 && e.status < 500) {
      job.status = 'rejected'; job.msg = e.message;
    } else {
      job.status = 'failed'; job.msg = navigator.onLine === false ? "You're offline — tap retry when you're back." : 'Upload failed — tap retry.';
    }
    updateRow(job);
  }
}

/* ---------- Queue UI ---------- */

function renderQueue() {
  const q = $('queue');
  $('qwrap').hidden = !state.queue.length;
  for (const job of state.queue) {
    if (!job.row) job.row = buildRow(job);
    if (job.row.parentNode !== q) q.appendChild(job.row);
  }
  for (const row of [...q.children]) {
    if (!state.queue.some(j => j.row === row)) row.remove();
  }
  state.queue.forEach(updateRow);
  renderSummary();
}

function buildRow(job) {
  const row = el('div', 'qrow');
  const thumb = el('div', 'qthumb');
  const mid = el('div');
  const name = el('div', 'qname', job.file.name || 'Photo');
  const msg = el('div', 'qmsg');
  const bar = el('div', 'bar'); bar.appendChild(el('i'));
  mid.append(name, msg, bar);
  const right = el('div', 'qstate');
  row.append(thumb, mid, right);
  row._parts = { thumb, msg, bar, right };
  return row;
}

function updateRow(job) {
  if (!job.row) return;
  const { thumb, msg, bar, right } = job.row._parts;
  if (job.thumb && thumb.tagName !== 'IMG') {
    const img = el('img', 'qthumb'); img.src = job.thumb; img.alt = '';
    thumb.replaceWith(img); job.row._parts.thumb = img;
  }
  msg.textContent = job.msg || '';
  msg.className = 'qmsg' + (job.status === 'rejected' || job.status === 'failed' ? ' bad' : job.status === 'done' ? ' good' : '');
  bar.hidden = !(job.status === 'uploading');
  bar.firstChild.style.width = `${Math.round((job.progress || 0) * 100)}%`;
  right.innerHTML = '';
  if (job.status === 'done') right.textContent = '✓';
  else if (job.status === 'rejected') right.textContent = '✕';
  else if (job.status === 'failed') {
    const b = el('button', 'qact', 'Retry');
    b.onclick = () => { job.status = 'queued'; job.msg = 'Waiting…'; updateRow(job); pump(); keepAwake(); };
    right.appendChild(b);
  } else if (job.status === 'uploading') right.textContent = `${Math.round((job.progress || 0) * 100)}%`;
}

function renderSummary() {
  const q = state.queue;
  if (!q.length) return;
  const done = q.filter(j => j.status === 'done').length;
  const bad = q.filter(j => j.status === 'rejected').length;
  const failed = q.filter(j => j.status === 'failed').length;
  const busy = q.length - done - bad - failed;
  const parts = [];
  if (busy) parts.push(`Uploading ${busy}`);
  if (done) parts.push(`${done} added`);
  if (bad) parts.push(`${bad} couldn't be added`);
  if (failed) parts.push(`${failed} to retry`);
  $('qsummary').textContent = parts.join(' · ');
  $('qclear').hidden = !(done || bad);
}

// Phones sleep mid-batch; hold the screen on while anything is moving.
let wakeLock = null;
async function keepAwake() {
  try { if (!wakeLock && 'wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch {}
}
function maybeRelease() {
  if (state.queue.some(j => ['waiting', 'preparing', 'queued', 'uploading'].includes(j.status))) return;
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}

/* ---------- Gallery ---------- */

async function refreshGallery() {
  try {
    const res = await fetch(`${API}/feed?v=${state.version}`);
    if (!res.ok) return;
    const data = await res.json();
    if (data.open !== state.open) setOpen(data.open);
    if (data.unchanged) return;
    state.version = data.version;
    state.items = data.items.slice().reverse();   // newest first
    renderGallery();
  } catch {}
}

function renderGallery() {
  const g = $('gallery');
  const items = state.items;
  $('gallery-empty').hidden = !!items.length;
  $('gallery-title').textContent = items.length ? `Everyone's photos · ${items.length}` : "Everyone's photos";
  const existing = new Map([...g.children].map(n => [n.dataset.id, n]));
  const frag = document.createDocumentFragment();
  items.forEach((it, i) => {
    let tile = existing.get(it.id);
    if (!tile) {
      tile = el('button', 'tile');
      tile.dataset.id = it.id;
      tile.setAttribute('aria-label', it.kind === 'video' ? 'Video' : 'Photo');
      if (it.display) {
        const img = el('img'); img.loading = 'lazy'; img.decoding = 'async'; img.alt = ''; img.src = it.display;
        tile.appendChild(img);
      } else {
        tile.classList.add('noprev'); tile.textContent = it.kind === 'video' ? '🎬' : '🖼';
      }
      if (it.kind === 'video') tile.appendChild(el('span', 'badge', '▶ video'));
    }
    tile.onclick = () => openLightbox(i);
    frag.appendChild(tile);
  });
  g.replaceChildren(frag);
}

function openLightbox(i) {
  state.lbIndex = i;
  const it = state.items[i];
  if (!it) return;
  const box = $('lb-media');
  box.innerHTML = '';
  if (it.kind === 'video' && it.video) {
    const v = el('video'); v.src = it.video; v.controls = true; v.autoplay = true; v.playsInline = true;
    if (it.display) v.poster = it.display;
    box.appendChild(v);
  } else if (it.display) {
    const img = el('img'); img.src = it.display; img.alt = '';
    box.appendChild(img);
  } else {
    box.appendChild(el('div', 'muted', 'No preview for this one — download it to see it.'));
  }
  $('lb-by').textContent = it.by ? `from ${it.by}` : '';
  $('lb-dl').href = (it.original || it.display) + '?dl=1';
  $('lightbox').hidden = false;
}

function closeLightbox() {
  $('lightbox').hidden = true;
  $('lb-media').innerHTML = '';
}

$('lb-close').onclick = closeLightbox;
$('lb-prev').onclick = () => openLightbox((state.lbIndex - 1 + state.items.length) % state.items.length);
$('lb-next').onclick = () => openLightbox((state.lbIndex + 1) % state.items.length);
$('lightbox').addEventListener('click', (e) => { if (e.target.id === 'lightbox') closeLightbox(); });
document.addEventListener('keydown', (e) => {
  if ($('lightbox').hidden) return;
  if (e.key === 'Escape') closeLightbox();
  if (e.key === 'ArrowLeft') $('lb-prev').click();
  if (e.key === 'ArrowRight') $('lb-next').click();
});
let touchX = null;
$('lightbox').addEventListener('touchstart', (e) => { touchX = e.touches[0].clientX; }, { passive: true });
$('lightbox').addEventListener('touchend', (e) => {
  if (touchX == null) return;
  const dx = e.changedTouches[0].clientX - touchX; touchX = null;
  if (Math.abs(dx) > 50) (dx > 0 ? $('lb-prev') : $('lb-next')).click();
});

boot();
