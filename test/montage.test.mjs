// Node sanity test for montage helpers. Run: node test/montage.test.mjs
import { readFileSync } from 'node:fs';
import {
  checkFile, normalizeType, kindFor, extForType, isInlineType, cleanName, fmtBytes,
  MAX_FILE_BYTES,
} from '../public/montage/rules.js';
import {
  parseRange, validateItemRequest, sanitizeMontageFields, feedItem, mediaKey, isLocalDev, escapeHtml, normalizeEmail,
} from '../src/montage.js';

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; } else { fail++; console.error('FAIL:', msg); } }
function eq(a, b, msg) { ok(JSON.stringify(a) === JSON.stringify(b), `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }

// --- checkFile: one file at a time, plain-language reasons ---
eq(checkFile({ type: 'image/jpeg', size: 3_000_000 }), null, 'ordinary photo accepted');
eq(checkFile({ type: 'image/heic', size: 12_000_000 }), null, 'big HEIC accepted');
eq(checkFile({ type: 'image/x-weird', size: 10 }), null, 'any image type accepted');
eq(checkFile({ type: 'video/quicktime', size: 20_000_000, durationMs: 9_800 }), null, '9.8 s video accepted');
eq(checkFile({ type: 'video/mp4', size: 20_000_000, durationMs: 10_300 }), null, '10.3 s (container rounding) accepted');
ok(/10 seconds — this one is 14 s/.test(checkFile({ type: 'video/mp4', size: 5e6, durationMs: 14_000 })), '14 s video rejected with its length');
ok(/10 seconds/.test(checkFile({ type: 'video/mp4', size: 5e6, durationMs: 10_600 })), '10.6 s video rejected');
ok(/length/.test(checkFile({ type: 'video/mp4', size: 5e6, durationMs: NaN })), 'unreadable video length rejected');
ok(/photos and videos/.test(checkFile({ type: 'application/pdf', size: 100 })), 'PDF rejected');
ok(/empty/.test(checkFile({ type: 'image/png', size: 0 })), 'empty file rejected');
ok(/100 MB/.test(checkFile({ type: 'image/png', size: MAX_FILE_BYTES + 1 })), 'over-cap file rejected');
eq(checkFile({ type: 'image/png', size: MAX_FILE_BYTES }), null, 'exactly the cap is accepted');

// A batch is judged file by file — one bad file never decides another.
const batch = [
  { type: 'image/jpeg', size: 4e6 },
  { type: 'video/mp4', size: 3e7, durationMs: 31_000 },
  { type: 'image/heic', size: 2e6 },
  { type: 'video/quicktime', size: 1e7, durationMs: 6_000 },
];
eq(batch.map(f => checkFile(f) === null), [true, false, true, true], 'only the long video in a mixed batch is refused');

// --- types ---
eq(normalizeType('', 'IMG_0001.HEIC'), 'image/heic', 'empty type falls back to extension');
eq(normalizeType('application/octet-stream', 'clip.mov'), 'video/quicktime', 'octet-stream falls back to extension');
eq(normalizeType('image/JPEG; q=1', 'x'), 'image/jpeg', 'type lowercased and params dropped');
eq(kindFor('image/png'), 'photo', 'image is photo');
eq(kindFor('video/webm'), 'video', 'video is video');
eq(kindFor('text/plain'), null, 'text is neither');
eq(extForType('video/quicktime'), 'mov', 'mov extension');
eq(extForType('image/x-weird'), 'x-weird', 'unknown subtype kept when safe');
eq(extForType('image/../../etc'), 'bin', 'unsafe subtype becomes bin');
ok(isInlineType('image/jpeg') && !isInlineType('image/heic'), 'HEIC is not inline-paintable');
eq(cleanName('  Sam\n\t  Lee  '), 'Sam Lee', 'name whitespace collapsed');
eq(cleanName('x'.repeat(80)).length, 40, 'name clamped');
eq(cleanName('   '), null, 'blank name is null');
eq(fmtBytes(150 * 1024 * 1024), '150 MB', 'bytes formatted');

// --- validateItemRequest mirrors the browser ---
const v1 = validateItemRequest({ contentType: '', filename: 'a.heic', bytes: 5e6, width: 4032, height: 3024, name: 'Ana' });
eq(v1.item && v1.item.kind, 'photo', 'server accepts HEIC by extension');
eq(v1.item && v1.item.width, 4032, 'dimensions kept');
const v2 = validateItemRequest({ contentType: 'video/mp4', bytes: 5e6, durationMs: 25_000 });
ok(v2.error && /10 seconds/.test(v2.error), 'server refuses declared long video');
const v3 = validateItemRequest({ contentType: 'video/mp4', bytes: 5e6, durationMs: 4_000, width: -3 });
eq(v3.item && v3.item.width, null, 'bad dimensions dropped');
ok(validateItemRequest(null).error, 'missing body refused');

// --- parseRange ---
eq(parseRange(null, 100), null, 'no header serves whole');
eq(parseRange('bytes=0-', 100), { offset: 0, length: 100 }, 'open range');
eq(parseRange('bytes=0-1', 100), { offset: 0, length: 2 }, 'Safari probe range');
eq(parseRange('bytes=90-200', 100), { offset: 90, length: 10 }, 'end clamped to size');
eq(parseRange('bytes=-10', 100), { offset: 90, length: 10 }, 'suffix range');
eq(parseRange('bytes=100-', 100), 'invalid', 'start past end is unsatisfiable');
eq(parseRange('bytes=5-2', 100), 'invalid', 'reversed range is unsatisfiable');
eq(parseRange('bytes=0-1,5-6', 100), null, 'multi-range served whole');

// --- sanitizeMontageFields ---
ok(sanitizeMontageFields({ title: '   ' }).error, 'blank title refused');
eq(sanitizeMontageFields({ title: ' Ana turns 30 ', emoji: '🎂' }).fields, { title: 'Ana turns 30', emoji: '🎂' }, 'create fields');
eq(sanitizeMontageFields({ music_on: false, slide_seconds: 8 }, { partial: true }).fields, { music_on: 0, slide_seconds: 8 }, 'partial update');
ok(sanitizeMontageFields({ music_track: 'nope' }, { partial: true }).error, 'unknown track refused');
ok(sanitizeMontageFields({ status: 'deleted' }, { partial: true }).error, 'unknown status refused');
ok(sanitizeMontageFields({ slide_seconds: 1 }, { partial: true }).error, 'odd slide speed refused');

// --- feedItem ---
const row = { id: 'i1', kind: 'photo', content_type: 'image/heic', original_key: 'k/o', display_key: null };
eq(feedItem(row, 'm1').display, null, 'HEIC with no display copy has nothing to paint');
eq(feedItem({ ...row, content_type: 'image/jpeg' }, 'm1').display, '/montage/media/m1/i1/original', 'JPEG original stands in for display');
eq(feedItem({ ...row, display_key: 'k/d' }, 'm1').display, '/montage/media/m1/i1/display', 'display copy preferred');
const vid = feedItem({ id: 'v', kind: 'video', content_type: 'video/quicktime', original_key: 'k', display_key: 'p' }, 'm1');
eq([vid.video, vid.display], ['/montage/media/m1/v/original', '/montage/media/m1/v/display'], 'video carries poster and source');
eq(mediaKey('m', 'i', 'display', 'jpg'), 'montage/m/i/display.jpg', 'R2 key layout');
eq(escapeHtml('<a "b">'), '&lt;a &quot;b&quot;&gt;', 'escapeHtml');

// --- co-owner emails ---
eq(normalizeEmail('  Sam@Example.COM '), 'sam@example.com', 'email trimmed and lowercased');
eq(normalizeEmail('nope'), null, 'not an email');
eq(normalizeEmail('a b@c.co'), null, 'spaces rejected');
eq(normalizeEmail(null), null, 'null rejected');

// --- dev gate ---
const req = (h) => ({ headers: new Map(Object.entries(h)) });
ok(isLocalDev(req({}), { MONTAGE_DEV_USER: 'u|Dev' }), 'local request with var is dev');
ok(!isLocalDev(req({ 'cf-ray': 'abc' }), { MONTAGE_DEV_USER: 'u|Dev' }), 'edge request is never dev');
ok(!isLocalDev(req({}), {}), 'no var is never dev');
const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
ok(!/MONTAGE_DEV_USER/.test(toml), 'dev user var never lives in wrangler.toml');
ok(/"\/montage"/.test(toml) && /"\/m\/\*"/.test(toml), 'montage routes run the worker first');

console.log(`montage: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
