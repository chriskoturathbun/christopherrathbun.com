// Montage upload rules — shared by the guest's browser (instant per-file
// feedback) and the worker (the authority). Pure, no DOM, no env.

export const MAX_FILE_BYTES = 100 * 1024 * 1024;   // Workers request-body limit
export const MAX_DISPLAY_BYTES = 8 * 1024 * 1024;
export const MAX_VIDEO_MS = 10_000;
// Containers round duration up a hair; a "10 s" clip often reads 10.03 s.
export const VIDEO_TOLERANCE_MS = 500;
export const MAX_NAME = 40;

const EXT = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'image/gif': 'gif', 'image/heic': 'heic', 'image/heif': 'heif', 'image/avif': 'avif',
  'image/tiff': 'tiff', 'image/bmp': 'bmp', 'image/svg+xml': 'svg',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'video/3gpp': '3gp', 'video/x-m4v': 'm4v', 'video/mpeg': 'mpg',
};

// Types every browser can paint in an <img>/<video> as-is, so an original can
// stand in for a missing display copy.
const INLINE = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/webm']);

// Some phones hand over HEIC with an empty type; fall back on the extension.
const BY_EXT = {
  heic: 'image/heic', heif: 'image/heif', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
  webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', mov: 'video/quicktime', mp4: 'video/mp4',
  m4v: 'video/x-m4v', webm: 'video/webm', '3gp': 'video/3gpp',
};

export function normalizeType(type, filename) {
  const t = String(type || '').split(';')[0].trim().toLowerCase();
  if (t && t !== 'application/octet-stream') return t;
  const m = /\.([a-z0-9]+)$/i.exec(String(filename || ''));
  return (m && BY_EXT[m[1].toLowerCase()]) || t || '';
}

export function kindFor(type) {
  const t = String(type || '').toLowerCase();
  if (t.startsWith('image/')) return 'photo';
  if (t.startsWith('video/')) return 'video';
  return null;
}

export function extForType(type) {
  const t = String(type || '').toLowerCase();
  if (EXT[t]) return EXT[t];
  const sub = t.split('/')[1] || '';
  return /^[a-z0-9][a-z0-9-]{0,11}$/.test(sub) ? sub : 'bin';
}

export function isInlineType(type) {
  return INLINE.has(String(type || '').toLowerCase());
}

export function fmtSeconds(ms) {
  return `${Math.round(ms / 100) / 10} s`;
}

export function fmtBytes(n) {
  if (!(n > 0)) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${Math.round(n / 1024 / 1024 * 10) / 10} MB`;
  return `${Math.round(n / 1024 / 1024 / 1024 * 10) / 10} GB`;
}

// The one decision both sides make about a single file. Returns null when it
// may be uploaded, otherwise a short sentence a guest can act on. Rejecting a
// file never says anything about the rest of the batch.
export function checkFile({ type, size, durationMs }) {
  const kind = kindFor(type);
  if (!kind) return 'Only photos and videos can be added.';
  if (!(size > 0)) return 'This file is empty.';
  if (size > MAX_FILE_BYTES) return `This file is ${fmtBytes(size)} — the limit is 100 MB.`;
  if (kind === 'video') {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return "Couldn't read this video's length.";
    if (durationMs > MAX_VIDEO_MS + VIDEO_TOLERANCE_MS) {
      return `Videos can be up to 10 seconds — this one is ${fmtSeconds(durationMs)}.`;
    }
  }
  return null;
}

export function cleanName(s) {
  if (typeof s !== 'string') return null;
  const t = s.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, MAX_NAME) : null;
}
