// Montage music — royalty-free by construction: every note is synthesized in
// the browser with Web Audio, from a chord progression, a drum pattern and a
// melody generated per run. Four moods; nothing is downloaded or licensed.

export const TRACKS = {
  glow:   { label: 'Glow — warm lo-fi',      bpm: 78,  key: 57, scale: 'major', prog: [3, 2, 1, 0], barsPerChord: 1, swing: 0.16 },
  groove: { label: 'Groove — dance floor',   bpm: 116, key: 50, scale: 'minor', prog: [0, 5, 3, 4], barsPerChord: 1, swing: 0 },
  dreamy: { label: 'Dreamy — slow and soft', bpm: 68,  key: 52, scale: 'major', prog: [0, 4, 5, 3], barsPerChord: 2, swing: 0 },
  sunny:  { label: 'Sunny — bright and bouncy', bpm: 104, key: 55, scale: 'major', prog: [0, 4, 5, 3], barsPerChord: 1, swing: 0.08 },
};

const SCALES = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10] };
const DRUMS = {
  glow:   { kick: [0, 7, 10], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14], hatVol: 0.10 },
  groove: { kick: [0, 4, 8, 12], snare: [4, 12], hat: [2, 6, 10, 14], hatVol: 0.16, ghost: [0, 1, 3, 5, 7, 9, 11, 13, 15] },
  dreamy: null,
  sunny:  { kick: [0, 8, 11], snare: [4, 12], hat: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], hatVol: 0.05 },
};

const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);
const rand = (a) => a[Math.floor(Math.random() * a.length)];

function degreeNote(key, scale, degree, octave = 0) {
  const s = SCALES[scale];
  const d = ((degree % 7) + 7) % 7;
  const o = Math.floor(degree / 7);
  return key + s[d] + 12 * (o + octave);
}

// Seventh chord built on a scale degree, as MIDI notes.
function chordNotes(t, degree) {
  return [0, 2, 4, 6].map(i => degreeNote(t.key, t.scale, degree + i));
}

export function createMusic() {
  let ctx = null, master = null, verb = null, dry = null, noise = null;
  let track = 'glow', on = false, timer = null, step = 0, nextTime = 0, motif = null, bar = 0;

  function setup() {
    if (ctx) return;
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    master = ctx.createGain(); master.gain.value = 0;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -18; comp.ratio.value = 3;
    master.connect(comp).connect(ctx.destination);
    dry = ctx.createGain(); dry.gain.value = 0.85; dry.connect(master);
    verb = ctx.createConvolver(); verb.buffer = impulse(2.6);
    const wet = ctx.createGain(); wet.gain.value = 0.32;
    verb.connect(wet).connect(master);
    noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const d = noise.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }

  function impulse(seconds) {
    const len = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const ch = buf.getChannelData(c);
      for (let i = 0; i < len; i++) ch[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.6);
    }
    return buf;
  }

  function out(node, send = 0.5) {
    node.connect(dry);
    if (send) { const s = ctx.createGain(); s.gain.value = send; node.connect(s).connect(verb); }
  }

  function env(g, t, a, peak, hold, rel) {
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(peak, t + a);
    g.gain.setValueAtTime(peak, t + a + hold);
    g.gain.exponentialRampToValueAtTime(0.0001, t + a + hold + rel);
    return t + a + hold + rel + 0.05;
  }

  function osc(type, freq, t, end, detune = 0) {
    const o = ctx.createOscillator(); o.type = type; o.frequency.value = freq; o.detune.value = detune;
    o.start(t); o.stop(end); return o;
  }

  // --- Instruments ---

  function keys(m, t, dur, vel = 0.12) {   // soft electric piano
    const g = ctx.createGain(); const end = env(g, t, 0.01, vel, dur * 0.2, dur * 1.4);
    const f = mtof(m);
    osc('sine', f, t, end).connect(g);
    const o2 = osc('triangle', f * 2, t, end); const g2 = ctx.createGain(); g2.gain.value = 0.18; o2.connect(g2).connect(g);
    out(g, 0.45);
  }

  function pad(m, t, dur, vel = 0.05) {
    const g = ctx.createGain(); const end = env(g, t, Math.min(1.2, dur * 0.4), vel, dur * 0.5, 1.6);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 1100; lp.Q.value = 0.4;
    for (const dt of [-8, 7]) osc('sawtooth', mtof(m), t, end, dt).connect(lp);
    lp.connect(g); out(g, 0.7);
  }

  function pluck(m, t, vel = 0.09) {
    const g = ctx.createGain(); const end = env(g, t, 0.004, vel, 0.02, 0.35);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass';
    lp.frequency.setValueAtTime(4200, t); lp.frequency.exponentialRampToValueAtTime(700, t + 0.3);
    osc('square', mtof(m), t, end).connect(lp); lp.connect(g); out(g, 0.35);
  }

  function bell(m, t, vel = 0.05) {
    const g = ctx.createGain(); const end = env(g, t, 0.005, vel, 0.05, 2.2);
    osc('sine', mtof(m), t, end).connect(g);
    const o2 = osc('sine', mtof(m) * 2.76, t, end); const g2 = ctx.createGain(); g2.gain.value = 0.25; o2.connect(g2).connect(g);
    out(g, 0.8);
  }

  function bass(m, t, dur, vel = 0.22, type = 'triangle') {
    const g = ctx.createGain(); const end = env(g, t, 0.01, vel, dur * 0.6, 0.18);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 600;
    osc(type, mtof(m), t, end).connect(lp); lp.connect(g); out(g, 0.05);
  }

  function kick(t, vel = 0.7) {
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.frequency.setValueAtTime(140, t); o.frequency.exponentialRampToValueAtTime(42, t + 0.18);
    g.gain.setValueAtTime(vel, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.42);
    o.connect(g); out(g, 0); o.start(t); o.stop(t + 0.45);
  }

  function noiseHit(t, { type, freq, q = 1, vel, decay, send = 0.2 }) {
    const s = ctx.createBufferSource(); s.buffer = noise;
    const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q;
    const g = ctx.createGain(); g.gain.setValueAtTime(vel, t); g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
    s.connect(f).connect(g); out(g, send); s.start(t); s.stop(t + decay + 0.02);
  }
  const snare = (t, v = 0.32) => noiseHit(t, { type: 'bandpass', freq: 1800, q: 0.8, vel: v, decay: 0.2, send: 0.3 });
  const hat = (t, v = 0.1) => noiseHit(t, { type: 'highpass', freq: 7500, vel: v, decay: 0.05, send: 0.05 });

  // --- Composition ---

  // A short melody that repeats with small changes, so it sounds written
  // rather than random: chord tones on strong beats, scale steps between.
  function newMotif(t) {
    const steps = [];
    const density = track === 'dreamy' ? 0.18 : track === 'groove' ? 0.22 : 0.3;
    let deg = rand([2, 4, 7]);
    for (let s = 0; s < 32; s++) {
      const strong = s % 4 === 0;
      if (Math.random() < (strong ? density * 1.7 : density * 0.7)) {
        deg += rand([-2, -1, -1, 1, 1, 2, 0]);
        deg = Math.max(0, Math.min(11, deg));
        steps.push({ s, deg, len: rand([1, 2, 2, 3, 4]) });
      }
    }
    return steps;
  }

  function scheduleStep(st, t) {
    const T = TRACKS[track];
    const stepDur = 60 / T.bpm / 4;
    const s = st % 16;
    if (s === 0) bar++;
    const chordIdx = Math.floor((bar - 1) / T.barsPerChord) % T.prog.length;
    const degree = T.prog[chordIdx];
    const chord = chordNotes(T, degree);
    const root = degreeNote(T.key, T.scale, degree, -1);
    const chordStart = (bar - 1) % T.barsPerChord === 0 && s === 0;
    if (bar % 8 === 1 && s === 0) motif = newMotif(t);

    // Harmony
    if (track === 'glow') {
      if (s === 0 || s === 7) chord.forEach((n, i) => keys(n, t + i * 0.012, stepDur * 6, 0.07));
    } else if (track === 'groove') {
      if ([2, 6, 10, 14].includes(s)) chord.slice(0, 3).forEach(n => pluck(n + 12, t, 0.05));
      if (chordStart) chord.forEach(n => pad(n, t, stepDur * 16 * T.barsPerChord, 0.02));
    } else if (track === 'dreamy') {
      if (chordStart) chord.forEach(n => pad(n, t, stepDur * 16 * T.barsPerChord, 0.04));
      if (s % 4 === 2 && Math.random() < 0.6) bell(rand(chord) + 12, t, 0.035);
    } else if (track === 'sunny') {
      if (s % 2 === 0) pluck(chord[(s / 2) % 4] + 12, t, 0.06);
    }

    // Bass
    if (track === 'glow' && [0, 6, 8].includes(s)) bass(root, t, stepDur * 3);
    if (track === 'groove' && [0, 3, 6, 8, 11, 14].includes(s)) bass(s % 6 === 3 ? root + 12 : root, t, stepDur * 1.5, 0.24, 'sawtooth');
    if (track === 'sunny' && [0, 8, 10].includes(s)) bass(root, t, stepDur * 2, 0.2);
    if (track === 'dreamy' && chordStart) bass(root - 12, t, stepDur * 16 * T.barsPerChord - 0.2, 0.12, 'sine');

    // Drums
    const D = DRUMS[track];
    if (D) {
      if (D.kick.includes(s)) kick(t, track === 'glow' ? 0.55 : 0.75);
      if (D.snare.includes(s)) snare(t, track === 'glow' ? 0.18 : 0.3);
      if (D.hat.includes(s)) hat(t, D.hatVol * (s % 4 === 0 ? 1.2 : 1));
      if (D.ghost && D.ghost.includes(s)) hat(t, 0.035);
    }

    // Melody
    if (motif && track !== 'groove' || (motif && track === 'groove' && bar % 4 > 1)) {
      const pos = ((bar - 1) % 2) * 16 + s;
      for (const n of motif) {
        if (n.s !== pos) continue;
        const m = degreeNote(T.key, T.scale, n.deg, 1);
        if (track === 'dreamy') bell(m, t, 0.05);
        else if (track === 'sunny') pluck(m + 12, t, 0.07);
        else keys(m, t, stepDur * n.len, 0.08);
      }
    }
  }

  function tick() {
    const T = TRACKS[track];
    const stepDur = 60 / T.bpm / 4;
    while (nextTime < ctx.currentTime + 0.15) {
      const swing = step % 2 === 1 ? T.swing * stepDur : 0;
      scheduleStep(step, nextTime + swing);
      nextTime += stepDur;
      step++;
    }
  }

  function start() {
    setup();
    if (ctx.state === 'suspended') ctx.resume();
    if (timer) return;
    step = 0; bar = 0; motif = null;
    nextTime = ctx.currentTime + 0.1;
    timer = setInterval(tick, 30);
    master.gain.cancelScheduledValues(ctx.currentTime);
    master.gain.setValueAtTime(master.gain.value, ctx.currentTime);
    master.gain.linearRampToValueAtTime(0.55, ctx.currentTime + 2);
  }

  function stop(fade = 0.8) {
    if (!ctx || !timer) return;
    const t = ctx.currentTime;
    master.gain.cancelScheduledValues(t);
    master.gain.setValueAtTime(master.gain.value, t);
    master.gain.linearRampToValueAtTime(0, t + fade);
    const old = timer; timer = null;
    setTimeout(() => { clearInterval(old); }, fade * 1000);
  }

  return {
    get on() { return on; },
    get track() { return track; },
    // Must first be called from a user gesture (browsers block audio otherwise).
    setOn(v) { on = !!v; on ? start() : stop(); },
    setTrack(name) {
      if (!TRACKS[name] || name === track) return;
      track = name;
      if (on) { stop(0.4); setTimeout(() => { if (on) start(); }, 450); }
    },
    unlock() { setup(); if (ctx.state === 'suspended') ctx.resume(); },
  };
}
