import { Engine } from './engine.js';
import { parseCube, guessInput, builtIns, libraries, fetchLook } from './looks.js';
import { store, addExif, tiff16, saveFiles } from './files.js';

const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const inFrame = window.top !== window;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
const calm = matchMedia('(prefers-reduced-motion: reduce)');

/* ---------- settings, remembered on this phone ---------- */

const ADJ = [
  ['flat', 'Flat tone', 0], ['soft', 'Soften sharpening', 0], ['contrast', 'Contrast', -100], ['highlights', 'Highlights', -100],
  ['shadows', 'Shadows', -100], ['saturation', 'Saturation', -100], ['grain', 'Grain', 0], ['halation', 'Halation', 0], ['vignette', 'Vignette', 0],
];
const S = {
  mode: 'photo', lens: 'wide', ids: {}, photoAspect: '3:2', videoAspect: '16:9',
  ev: 0, shutter: 0, wb: 0, card: null, tint: 0, fps: 30, look: 'soft-negative', lookMix: 100,
  adj: Object.fromEntries(ADJ.map(a => [a[0], 0])),
  peak: false, peakColor: 'red', zebra: 0, falseColor: false, scope: 'histogram', grid: false, level: false,
  save: 'look', format: 'jpeg', timer: 0, video: '1080', sound: true, body: 'silver', count: 0, started: false,
};
try {
  const old = JSON.parse(localStorage.getItem('satin') || '{}');
  for (const k in S) if (k in old && typeof old[k] === typeof S[k]) S[k] = k === 'adj' ? { ...S.adj, ...old.adj } : old[k];
} catch { /* first launch, or storage is blocked */ }
if (S.lens === 'front') S.lens = 'wide';
let saveTimer;
const remember = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => { try { localStorage.setItem('satin', JSON.stringify(S)); } catch { /* fine */ } }, 200); };

/* ---------- small helpers ---------- */

let toastTimer;
function toast(text, ms = 2600) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, ms);
}
function radio(box, options, get, set) {
  const paint = () => [...box.children].forEach((b, i) => b.setAttribute('aria-checked', options[i][0] === get()));
  box.setAttribute('role', 'radiogroup');
  box.replaceChildren(...options.map(([v, label]) => {
    const b = el('button', { type: 'button', textContent: label, onclick: () => { set(v); remember(); paint(); } });
    b.setAttribute('role', 'radio');
    return b;
  }));
  paint();
  return paint;
}

/* ---------- white balance and exposure as linear gains ---------- */

function whiteOf(K) {
  const a = 1e3 / K, x = K <= 4000 ? -0.2661239 * a ** 3 - 0.2343589 * a ** 2 + 0.8776956 * a + 0.17991 : -3.0258469 * a ** 3 + 2.1070379 * a ** 2 + 0.2226347 * a + 0.24039;
  const y = K <= 2222 ? -1.1063814 * x ** 3 - 1.3481102 * x ** 2 + 2.18555832 * x - 0.20219683
    : K <= 4000 ? -0.9549476 * x ** 3 - 1.37418593 * x ** 2 + 2.09137015 * x - 0.16748867
    : 3.081758 * x ** 3 - 5.8733867 * x ** 2 + 3.75112997 * x - 0.37001483;
  const X = x / y, Z = (1 - x - y) / y;
  return [3.2406 * X - 1.5372 - 0.4986 * Z, -0.9689 * X + 1.8758 + 0.0415 * Z, 0.0557 * X - 0.204 + 1.057 * Z].map(v => Math.max(v, 0.02));
}
const even = g => { const l = 0.2126 * g[0] + 0.7152 * g[1] + 0.0722 * g[2]; return g.map(v => v / l); };
function gains() {
  let g = [1, 1, 1];
  if (S.card) g = S.card;
  else if (S.wb) { const ref = whiteOf(5600), w = whiteOf(S.wb); g = even(ref.map((v, i) => v / w[i])); }
  if (S.tint) { const t = 2 ** (S.tint * 0.02); g = even([g[0] * t, g[1] / t, g[2] * t]); }
  return g.map(v => v * 2 ** S.ev);
}

/* ---------- looks ---------- */

let looks = [...builtIns];
const currentLook = () => looks.find(l => l.id === S.look) || null;
const PEAK = { red: [1, 0.13, 0.1], yellow: [1, 0.9, 0.1], blue: [0.2, 0.5, 1], white: [1, 1, 1] };

function develop({ clean = false } = {}) {
  const p = { gain: gains() };
  if (clean) return p;
  for (const [k] of ADJ) p[k] = S.adj[k] / 100;
  p.look = currentLook();
  p.lookMix = S.lookMix / 100;
  return p;
}
function viewParams() {
  const p = develop();
  p.peak = S.peak ? 0.16 : 0;
  p.peakColor = PEAK[S.peakColor];
  p.zebra = S.zebra / 100;
  p.falseColor = S.falseColor;
  return p;
}

/* ---------- camera ---------- */

const video = $('video');
let view, out, stream, track, caps = {}, lenses = [], torchOn = false, opening = 0, seed = 1, magnify = null, expo = null, rec = null, mic = null, counting = null;

const SIZES = { photo: () => [4032, 3024, 30], video: () => S.video === '4k' ? [3840, 2160, S.fps] : [1920, 1080, S.fps] };
function wants() {
  const [width, height, frameRate] = SIZES[S.mode]();
  const id = lenses.find(l => l.key === S.lens)?.id || S.ids[S.lens];
  return {
    ...(id ? { deviceId: { exact: id } } : { facingMode: { ideal: S.lens === 'front' ? 'user' : 'environment' } }),
    width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: frameRate },
  };
}

async function openCamera() {
  const mine = ++opening;
  stopCamera();
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('nocamera');
  let s;
  try {
    s = await navigator.mediaDevices.getUserMedia({ video: wants(), audio: false });
  } catch (e) {
    if (!['OverconstrainedError', 'NotFoundError', 'NotReadableError'].includes(e.name)) throw e;
    S.ids = {};
    s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: S.lens === 'front' ? 'user' : 'environment' } }, audio: false });
  }
  if (mine !== opening) { s.getTracks().forEach(t => t.stop()); return; }
  stream = s;
  track = s.getVideoTracks()[0];
  caps = track.getCapabilities?.() || {};
  video.srcObject = s;
  await video.play().catch(() => {});
  const first = !lenses.length;
  if (first) await findLenses();
  const lens = lenses.find(l => l.key === S.lens), now = track.getSettings?.().deviceId;
  if (first && lens?.id && now && lens.id !== now) return openCamera();
  await applyTrack(true);
  // Give automatic white balance a moment on a fresh camera before locking it.
  if (S.wb || S.card) setTimeout(() => { if (mine === opening) applyTrack(); }, 1200);
  $('torch').hidden = !caps.torch;
  drawLenses();
  layout();
  loop();
}
function stopCamera() {
  stream?.getTracks().forEach(t => t.stop());
  stream = track = null;
  torchOn = false;
  $('torch').setAttribute('aria-pressed', false);
}
// Safari replaces every earlier request on each call, so size and rate always go along with light and white balance.
async function applyTrack(settling = false) {
  if (!track) return;
  const c = { ...wants() };
  delete c.deviceId; delete c.facingMode;
  if (caps.whiteBalanceMode?.includes('manual')) c.whiteBalanceMode = (S.wb || S.card) && !settling ? 'manual' : 'continuous';
  if (caps.torch) c.torch = torchOn;
  try { await track.applyConstraints(c); } catch { /* keep going with what the camera gives */ }
}

async function findLenses() {
  const all = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
  const pick = f => all.find(d => f(d.label.toLowerCase()));
  const virtual = l => /dual|triple|lidar|truedepth|desk view|depth/.test(l);
  const uw = pick(l => /back|rear/.test(l) && /ultra/.test(l) && !virtual(l)), tele = pick(l => /back|rear/.test(l) && /tele/.test(l) && !virtual(l));
  const wide = pick(l => /back|rear/.test(l) && !/ultra|tele/.test(l) && !virtual(l)), front = pick(l => /front/.test(l) && !virtual(l)) || pick(l => /front/.test(l));
  lenses = [];
  if (wide) {
    if (uw) lenses.push({ key: 'ultra', id: uw.deviceId, name: '13 mm', mm: 13 });
    lenses.push({ key: 'wide', id: wide.deviceId, name: tele ? '24 mm' : '26 mm', mm: tele ? 24 : 26 });
    if (tele) lenses.push({ key: 'tele', id: tele.deviceId, name: 'Tele', mm: 0 });
    if (front) lenses.push({ key: 'front', id: front.deviceId, name: 'Front', mm: 0 });
  } else if (all.length > 1) {
    lenses = all.slice(0, 4).map((d, i) => ({ key: 'cam' + i, id: d.deviceId, name: String(i + 1), mm: 0 }));
  } else lenses = [{ key: 'wide', id: '', name: 'Camera', mm: 0 }];
  if (!lenses.some(l => l.key === S.lens)) S.lens = (lenses.find(l => l.key === 'wide') || lenses.find(l => l.id === track?.getSettings?.().deviceId) || lenses[0]).key;
  S.ids = Object.fromEntries(lenses.map(l => [l.key, l.id]));
  remember();
}
function drawLenses() {
  const box = $('lenses');
  box.hidden = lenses.length < 2 || !!rec;
  box.replaceChildren(...lenses.map(l => {
    const b = el('button', { textContent: l.name, onclick: () => { if (l.key === S.lens || expo) return; S.lens = l.key; magnify = null; remember(); drawLenses(); restart(); } });
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', l.key === S.lens);
    return b;
  }));
}
async function restart() {
  try { await openCamera(); } catch (e) { cameraError(e); }
}

/* ---------- frame shape ---------- */

const ASPECTS = { '4:3': 4 / 3, '3:2': 3 / 2, '16:9': 16 / 9, '2.39:1': 2.39, '65:24': 65 / 24, '1:1': 1 };
const aspectKey = () => S.mode === 'photo' ? 'photoAspect' : 'videoAspect';
function crop() {
  const vw = video.videoWidth || 3, vh = video.videoHeight || 4, r = ASPECTS[S[aspectKey()]], a = vw >= vh ? r : 1 / r;
  const [cw, ch] = vw / vh > a ? [vh * a, vh] : [vw, vw / a];
  return { cw, ch, vw, vh, scale: [cw / vw, ch / vh] };
}
let box = { w: 0, h: 0 };
function layout() {
  const st = $('stage'), W = st.clientWidth, c = crop(), a = c.cw / c.ch;
  let H = st.clientHeight;
  if (sheet) {                                                         // stay fully visible above an open panel
    const s = $(sheet).getBoundingClientRect(), t = st.getBoundingClientRect();
    if (s.left < t.left + 1 && s.top > t.top + 60) H = Math.min(H, s.top - t.top);
  }
  if (!W || !H) return;
  const w = Math.round(Math.min(W, H * a)), h = Math.round(Math.min(H, W / a));
  Object.assign($('frame').style, { width: w + 'px', height: h + 'px', left: Math.round((W - w) / 2) + 'px', top: Math.round((H - h) / 2) + 'px' });
  const k = Math.min(devicePixelRatio || 1, 3);
  box = { w: Math.round(w * k), h: Math.round(h * k) };
  paintStatus();
}
function viewFrame() {
  const c = crop(), mirror = S.lens === 'front';
  if (!magnify) return { ...box, scale: c.scale, mirror };
  const z = 4, half = c.scale.map(v => v / z / 2);
  const center = [magnify.x, magnify.y].map((v, i) => { const d = (v - 0.5) * c.scale[i] * (i === 0 && mirror ? -1 : 1), lim = c.scale[i] / 2 - half[i]; return 0.5 + Math.max(-lim, Math.min(lim, d)); });
  return { ...box, scale: c.scale.map(v => v / z), center, mirror };
}
function photoFrame() {
  const c = crop(), turn = level.turn, side = turn === 90 || turn === 270;
  let k = Math.min(1, Math.sqrt(16.7e6 / (c.cw * c.ch)), out.maxTex / Math.max(c.cw, c.ch));
  const w = Math.floor(c.cw * k), h = Math.floor(c.ch * k);
  return { w: side ? h : w, h: side ? w : h, scale: c.scale, rot: turn };
}
function videoFrame() {
  const c = crop(), long = S.video === '4k' ? 3840 : 1920, k = Math.min(1, long / Math.max(c.cw, c.ch)), e = v => Math.round(v * k / 2) * 2;
  return { w: e(c.cw), h: e(c.ch), scale: c.scale };
}

/* ---------- the live loop ---------- */

let looping = 0, ticks = 0;
function loop() {
  const id = ++looping;
  const next = () => video.requestVideoFrameCallback ? video.requestVideoFrameCallback(step) : requestAnimationFrame(step);
  const step = () => {
    if (id !== looping || !stream) return;
    try { tick(); } catch (e) { console.error(e); }
    next();
  };
  next();
}
let lastSize = '';
function tick() {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || video.readyState < 2) return;
  if (lastSize !== vw + 'x' + vh) { lastSize = vw + 'x' + vh; layout(); }
  seed = seed % 100000 + 1;
  view.upload(video, vw, vh);
  view.render(viewParams(), viewFrame(), { seed });
  if (expo) stepExposure(vw, vh);
  if (rec) { out.upload(video, vw, vh); out.render(develop({ clean: S.save === 'clean' }), rec.frame, { seed }); if (ticks % 10 === 0) paintStatus(); }
  if (ticks++ % 3 === 0 && S.scope !== 'off') { const px = view.readStats(); if (px) drawScope(px); }
}

function drawScope(px) {
  const cv = $('scope'), c = cv.getContext('2d'), W = cv.width, H = cv.height;
  c.clearRect(0, 0, W, H);
  c.globalCompositeOperation = 'lighter';
  if (S.scope === 'waveform') {
    c.fillStyle = 'rgba(255,255,255,.16)';
    for (let i = 0; i < px.length; i += 4) {
      const x = (i / 4) % 128, l = (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255;
      c.fillRect(x * 2, H - 2 - l * (H - 4), 2, 2);
    }
    c.fillStyle = 'rgba(255,255,255,.35)';
    for (const v of [0, 0.5, 1]) c.fillRect(0, H - 2 - v * (H - 4), W, 1);
  } else {
    const n = 64, h = [0, 1, 2, 3].map(() => new Float32Array(n)), total = px.length / 4;
    let lo = 0, hi = 0;
    for (let i = 0; i < px.length; i += 4) {
      const r = px[i], g = px[i + 1], b = px[i + 2], l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      h[0][r >> 2]++; h[1][g >> 2]++; h[2][b >> 2]++; h[3][l >> 2]++;
      if (Math.max(r, g, b) >= 253) hi++;
      if (Math.max(r, g, b) <= 3) lo++;
    }
    let top = 1;
    for (const a of h) for (let i = 1; i < n - 1; i++) top = Math.max(top, a[i]);
    const ink = ['rgba(210,50,40,.75)', 'rgba(50,150,60,.75)', 'rgba(50,90,220,.75)', 'rgba(255,255,255,.34)'];
    h.forEach((a, k) => {
      c.fillStyle = ink[k];
      c.beginPath();
      c.moveTo(0, H);
      for (let i = 0; i < n; i++) c.lineTo((i + 0.5) / n * W, H - Math.min(1, a[i] / top) * (H - 6));
      c.lineTo(W, H);
      c.fill();
    });
    c.globalCompositeOperation = 'source-over';
    c.fillStyle = '#fff';
    if (lo / total > 0.005) c.fillRect(0, 0, 6, H);
    if (hi / total > 0.005) c.fillRect(W - 6, 0, 6, H);
  }
  c.globalCompositeOperation = 'source-over';
}

function paintStatus() {
  const s = $('status');
  if (rec) { const t = Math.floor((performance.now() - rec.start) / 1000); s.textContent = `Rec ${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; s.style.background = '#b81d13'; return; }
  s.style.background = '';
  if (!video.videoWidth) { s.textContent = ''; return; }
  const c = crop();
  let text;
  if (S.mode === 'photo') text = `${(c.cw * c.ch / 1e6).toFixed(1)} MP`;
  else { const f = videoFrame(), fps = Math.round(track?.getSettings?.().frameRate || S.fps); text = `${f.w}\u00d7${f.h}, ${fps} fps`; }
  s.textContent = magnify ? `4\u00d7, ${text}` : text;
}

/* ---------- level, and turning sideways shots upright ---------- */

const level = { on: false, x: 0, y: -9.8, turn: 0 };
async function startLevel() {
  if (level.on) return true;
  try {
    if (typeof DeviceMotionEvent === 'undefined') return false;
    if (DeviceMotionEvent.requestPermission && await DeviceMotionEvent.requestPermission() !== 'granted') return false;
  } catch { return false; }
  level.on = true;
  const sign = isIOS ? 1 : -1;
  addEventListener('devicemotion', e => {
    const g = e.accelerationIncludingGravity;
    if (!g || g.x == null || !S.level) return;
    level.x += (g.x * sign - level.x) * 0.2;
    level.y += (g.y * sign - level.y) * 0.2;
    if (Math.hypot(level.x, level.y) < 4) return;                      // lying flat: keep the last answer
    const page = window.orientation ?? screen.orientation?.angle ?? 0, roll = Math.atan2(level.x, -level.y) * 180 / Math.PI + page;
    const near = Math.round(roll / 90) * 90, off = roll - near;
    if (Math.abs(off) < 35) level.turn = ((near % 360) + 360) % 360;
    $('level').firstElementChild.style.transform = `rotate(${(-off - near).toFixed(1)}deg)`;
    $('level').classList.toggle('true', Math.abs(off) < 0.8);
  });
  return true;
}
addEventListener('click', () => { if (S.level && !level.on) startLevel(); }, { capture: true });

/* ---------- taking pictures ---------- */

const SPEEDS = [[0, 'Auto'], [1 / 15, '1/15'], [1 / 8, '1/8'], [1 / 4, '1/4'], [1 / 2, '1/2'], [1, '1s'], [2, '2s'], [4, '4s'], [8, '8s'], [15, '15s'], [30, '30s']];
const ring = f => { $('shoot').querySelector('circle + circle').style.strokeDashoffset = 226 * (1 - f); };

async function shoot() {
  if (!stream) return;
  if (S.mode === 'video') return rec ? stopRecording() : startRecording();
  if (expo) { expo.end = 0; return; }
  if (counting) { counting(); return; }
  if (S.timer && !await countdown(S.timer)) return;
  const [T] = SPEEDS[S.shutter];
  if (T) {
    const fps = track.getSettings?.().frameRate || 30;
    out.beginStack(Math.max(2, Math.round(T * fps)));
    expo = { T, start: 0, end: Infinity, turn: level.turn };
    ring(0);
    return;
  }
  blink();
  out.upload(video, video.videoWidth, video.videoHeight);
  await develop1(false, 0);
}
function countdown(n) {
  return new Promise(done => {
    const c = $('count');
    c.hidden = false;
    let left = n;
    c.textContent = left;
    const t = setInterval(() => { if (--left <= 0) finish(true); else c.textContent = left; }, 1000);
    const finish = ok => { clearInterval(t); c.hidden = true; counting = null; done(ok); };
    counting = () => finish(false);
  });
}
function blink() {
  const b = $('blackout');
  b.style.transition = 'none';
  b.style.opacity = 1;
  setTimeout(() => { b.style.transition = 'opacity .12s'; b.style.opacity = 0; }, 60);
}
function stepExposure(vw, vh) {
  const now = performance.now();
  if (!expo.start) { expo.start = now; if (expo.end) expo.end = now + expo.T * 1000; }
  out.upload(video, vw, vh);
  const n = out.addToStack();
  ring(Math.min(1, (now - expo.start) / (expo.T * 1000)));
  if (n >= 2 && now >= expo.end - 12) {
    const secs = Math.max((now - expo.start) / 1000, 1 / 30);
    expo = null;
    ring(0);
    blink();
    develop1(true, secs).finally(() => { if (!expo) out.endStack(); });
  }
}

const pad = (n, k = 2) => String(n).padStart(k, '0');
function fileName(d, ext, clean) {
  S.count = S.count % 9999 + 1;
  remember();
  return `Satin_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(S.count, 4)}${clean ? '_clean' : ''}.${ext}`;
}
function describe(clean, secs) {
  const a = [clean ? 'No look' : currentLook()?.name || 'No look'];
  if (S.ev) a.push(evText(S.ev) + ' EV');
  if (secs) a.push(secs >= 0.95 ? Math.round(secs * 10) / 10 + ' s' : '1/' + Math.round(1 / secs) + ' s');
  if (S.card) a.push('white card'); else if (S.wb) a.push(S.wb + 'K');
  const l = lenses.find(x => x.key === S.lens);
  if (l?.mm) a.push(l.name);
  return a.join(', ');
}
function smallCopy(size = 480) {
  const k = size / Math.max(out.canvas.width, out.canvas.height), c = el('canvas', { width: Math.max(1, Math.round(out.canvas.width * k)), height: Math.max(1, Math.round(out.canvas.height * k)) });
  c.getContext('2d').drawImage(out.canvas, 0, 0, c.width, c.height);
  return c;
}
const toBlob = (c, type, q) => new Promise((ok, no) => c.toBlob(b => b ? ok(b) : no(new Error('The photo could not be encoded')), type, q));

// Turns whatever is loaded in the full-size engine into one or two files in the roll.
async function develop1(stacked, secs) {
  const f = photoFrame(), date = new Date(), jobs = [], lens = lenses.find(l => l.key === S.lens);
  try {
    for (const clean of S.save === 'both' ? [false, true] : [S.save === 'clean']) {
      const note = describe(clean, secs), meta = { note, date, seconds: secs, focal: lens?.mm }, p = develop({ clean }), opts = { quality: true, stacked, seed };
      let main;
      if (S.format === 'tiff' && out.float) {
        out.render(p, f, { ...opts, float: true });
        const rgb = out.readRgb16(f.w, f.h);
        main = Promise.resolve(tiff16(rgb, f.w, f.h, meta));
      }
      out.render(p, f, opts);
      const small = smallCopy();
      main ||= S.format === 'png' ? toBlob(out.canvas, 'image/png') : toBlob(out.canvas, 'image/jpeg', 0.95).then(b => addExif(b, meta));
      jobs.push((async () => {
        const blob = await main, thumb = await toBlob(small, 'image/jpeg', 0.8), ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/tiff': 'tif' }[blob.type] || 'jpg';
        await keep({ kind: 'photo', name: fileName(date, ext, clean), blob, thumb, note, date, w: f.w, h: f.h, saved: false });
      })());
    }
    await Promise.all(jobs);
  } catch (e) { toast(keepError(e), 5000); }
}
const keepError = e => /quota|full/i.test(e.name + e.message) ? 'This phone is out of space for new shots. Save and delete some from the Roll.' : 'That shot was not kept. ' + (e.message || '');
async function keep(item) {
  await store.add('roll', item);
  showThumb(item.thumb);
}
let thumbUrl;
function showThumb(blob) {
  if (thumbUrl) URL.revokeObjectURL(thumbUrl);
  thumbUrl = blob ? URL.createObjectURL(blob) : null;
  $('rollthumb').style.backgroundImage = thumbUrl ? `url(${thumbUrl})` : '';
}

/* ---------- video ---------- */

async function getMic() {
  if (!S.sound || mic?.readyState === 'live') return;
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    mic = s.getAudioTracks()[0];
  } catch { mic = null; S.sound = false; remember(); toast('Recording without sound. The microphone is off.', 4000); }
}
function dropMic() { mic?.stop(); mic = null; }

async function startRecording() {
  if (typeof MediaRecorder === 'undefined' || !out.canvas.captureStream) return toast('This browser cannot record video from the camera view.', 4000);
  $('shoot').disabled = true;
  try {
    await getMic();
    const frame = videoFrame(), type = ['video/mp4;codecs=avc1.640033,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'].find(t => MediaRecorder.isTypeSupported(t));
    out.upload(video, video.videoWidth, video.videoHeight);
    out.render(develop({ clean: S.save === 'clean' }), frame, { seed });
    const small = smallCopy(), s = out.canvas.captureStream();
    if (S.sound && mic) s.addTrack(mic);
    const m = new MediaRecorder(s, { mimeType: type, videoBitsPerSecond: Math.min(1e8, Math.round(frame.w * frame.h * S.fps * 0.3)), audioBitsPerSecond: 192000 });
    const parts = [], date = new Date(), note = describe(S.save === 'clean', 0);
    m.ondataavailable = e => { if (e.data.size) parts.push(e.data); };
    m.onerror = () => { toast('Recording stopped. The phone could not keep up at this size.', 5000); stopRecording(); };
    m.onstop = async () => {
      s.getVideoTracks().forEach(t => t.stop());
      const blob = new Blob(parts, { type: type.split(';')[0] });
      if (!blob.size) return toast('Nothing was recorded.', 4000);
      try { await keep({ kind: 'video', name: fileName(date, type.includes('mp4') ? 'mp4' : 'webm', S.save === 'clean'), blob, thumb: await toBlob(small, 'image/jpeg', 0.8), note, date, w: frame.w, h: frame.h, saved: false }); }
      catch (e) { toast(keepError(e), 5000); }
    };
    m.start(1000);
    rec = { m, frame, start: performance.now() };
    document.body.classList.add('recording');
    $('shoot').setAttribute('aria-label', 'Stop recording');
    drawLenses();
    paintStatus();
  } catch (e) { toast('Recording did not start. ' + e.message, 5000); }
  $('shoot').disabled = false;
}
function stopRecording() {
  if (!rec) return;
  const { m } = rec;
  rec = null;
  if (m.state !== 'inactive') m.stop();
  document.body.classList.remove('recording');
  $('shoot').setAttribute('aria-label', 'Start recording');
  drawLenses();
  paintStatus();
}

/* ---------- dials ---------- */

const evText = v => (v > 0 ? '+' : v < 0 ? '\u2212' : '') + Math.abs(v).toFixed(1).replace('.0', '');
const range = (a, b, s) => Array.from({ length: Math.round((b - a) / s) + 1 }, (_, i) => Math.round((a + i * s) * 1000) / 1000);
const DIALS = {
  ev: { name: 'Exposure', gap: 20, stops: range(-9, 9, 1).map(i => i / 3), get: () => S.ev, set: v => { S.ev = v; }, major: v => Number.isInteger(v), text: evText, zero: 0 },
  shutter: { name: 'Shutter', gap: 58, stops: SPEEDS.map((_, i) => i), get: () => S.shutter, set: v => { S.shutter = v; }, major: () => true, text: v => SPEEDS[v][1], zero: 0 },
  wb: { name: 'White bal.', gap: 13, stops: [0, ...range(2500, 10000, 100)], get: () => S.wb, set: v => { const lock = !!(S.wb || S.card); S.wb = v; S.card = null; if (lock !== !!v) applyTrack(); }, major: v => v === 0 || (v > 2500 && v % 500 === 0), text: v => v ? String(v) : 'Auto', chip: () => S.card ? 'Card' : S.wb ? S.wb + 'K' : 'Auto', zero: 0 },
  tint: { name: 'Tint', gap: 14, stops: range(-20, 20, 1), get: () => S.tint, set: v => { S.tint = v; }, major: v => v % 5 === 0, text: v => v ? (v > 0 ? 'M' : 'G') + Math.abs(v) : '0', zero: 0 },
  fps: { name: 'Frame rate', gap: 84, stops: [24, 30, 60], get: () => S.fps, set: v => { S.fps = v; clearTimeout(fpsTimer); fpsTimer = setTimeout(async () => { await applyTrack(); paintStatus(); }, 350); }, major: () => true, text: String, zero: 30 },
};
let fpsTimer, active = 'ev', pos = 0, spin = 0;
const chipKeys = () => S.mode === 'photo' ? ['ev', 'shutter', 'wb', 'tint'] : ['ev', 'fps', 'wb', 'tint'];
const nearest = (d, v) => d.stops.reduce((b, s, i) => Math.abs(s - v) < Math.abs(d.stops[b] - v) ? i : b, 0);

function drawChips() {
  $('chips').replaceChildren(...chipKeys().map(k => {
    const d = DIALS[k], b = el('button', { onclick: () => pick(k) }, el('small', { textContent: d.name }), el('b', { textContent: d.chip ? d.chip() : d.text(d.get()) }));
    b.dataset.k = k;
    b.setAttribute('aria-pressed', k === active);
    return b;
  }));
}
function pick(k) {
  const d = DIALS[k];
  cancelAnimationFrame(spin);
  if (k === active) { if (d.get() !== d.zero || (k === 'wb' && S.card)) { d.set(d.zero); remember(); } }
  active = k;
  pos = nearest(d, d.get());
  drawChips();
  drawDial();
}
function turnTo(p) {
  const d = DIALS[active];
  pos = Math.max(0, Math.min(d.stops.length - 1, p));
  const v = d.stops[Math.round(pos)];
  if (v !== d.get()) {
    d.set(v);
    remember();
    const c = $('chips').querySelector(`[data-k=${active}] b`);
    if (c) c.textContent = d.chip ? d.chip() : d.text(v);
  }
  drawDial();
}
// The scale is drawn as if engraved on a lens barrel: marks bunch up and fade as they roll away.
function drawDial() {
  const cv = $('dial'), w = cv.clientWidth, h = cv.clientHeight, k = Math.min(devicePixelRatio || 1, 3);
  if (!w) return;
  if (cv.width !== Math.round(w * k) || cv.height !== Math.round(h * k)) { cv.width = Math.round(w * k); cv.height = Math.round(h * k); }
  const c = cv.getContext('2d'), css = getComputedStyle(document.documentElement), ink = css.getPropertyValue('--ink').trim(), index = css.getPropertyValue('--index').trim();
  const d = DIALS[active], R = w / 2 / Math.sin(1.32);
  c.setTransform(k, 0, 0, k, 0, 0);
  c.clearRect(0, 0, w, h);
  c.textAlign = 'center';
  c.font = '500 15px "Helvetica Neue", Helvetica, Arial, sans-serif';
  const y = Math.round(h * 0.24);
  d.stops.forEach((v, i) => {
    const a = (i - pos) * d.gap / R;
    if (Math.abs(a) > 1.4) return;
    const x = w / 2 + R * Math.sin(a), f = Math.cos(a), big = d.major(v);
    c.globalAlpha = Math.max(0, Math.min(1, f * 1.25 - 0.1));
    c.fillStyle = ink;
    const lw = Math.max(0.6, (big ? 2 : 1.25) * f);
    c.fillRect(x - lw / 2, y, lw, big ? 14 : 8);
    if (big) { c.save(); c.translate(x, y + 32); c.scale(Math.max(0.2, f), 1); c.fillText(d.text(v), 0, 0); c.restore(); }
  });
  c.globalAlpha = 1;
  c.fillStyle = index;
  c.beginPath(); c.moveTo(w / 2 - 6, 0); c.lineTo(w / 2 + 6, 0); c.lineTo(w / 2, y - 3); c.fill();
  const db = $('dialbox');
  db.setAttribute('aria-label', d.name);
  db.setAttribute('aria-valuemin', 0);
  db.setAttribute('aria-valuemax', d.stops.length - 1);
  db.setAttribute('aria-valuenow', Math.round(pos));
  db.setAttribute('aria-valuetext', d.chip ? d.chip() : d.text(d.get()));
}
function glide(target) {
  cancelAnimationFrame(spin);
  const n = DIALS[active].stops.length - 1, to = Math.max(0, Math.min(n, Math.round(target)));
  if (calm.matches) return turnTo(to);
  const go = () => { const d = to - pos; if (Math.abs(d) < 0.02) return turnTo(to); turnTo(pos + d * 0.22); spin = requestAnimationFrame(go); };
  go();
}
{
  const b = $('dialbox');
  let drag = null;
  b.addEventListener('pointerdown', e => { cancelAnimationFrame(spin); drag = { x: e.clientX, from: pos, v: 0, t: e.timeStamp, moved: false, last: e.clientX }; b.setPointerCapture(e.pointerId); });
  b.addEventListener('pointermove', e => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dt = Math.max(1, e.timeStamp - drag.t);
    if (Math.abs(dx) > 4) drag.moved = true;
    drag.v = 0.6 * drag.v + 0.4 * (e.clientX - drag.last) / dt;
    drag.last = e.clientX; drag.t = e.timeStamp;
    if (drag.moved) turnTo(drag.from - dx / DIALS[active].gap);
  });
  const up = e => {
    if (!drag) return;
    const g = DIALS[active].gap, dr = drag;
    drag = null;
    if (!dr.moved) { const r = b.getBoundingClientRect(), off = (e.clientX - r.left - r.width / 2) / g; return glide(Math.round(pos) + (Math.abs(off) < 0.5 ? 0 : Math.sign(off))); }
    glide(pos - (e.timeStamp - dr.t > 80 ? 0 : dr.v * 130 / g));
  };
  b.addEventListener('pointerup', up);
  b.addEventListener('pointercancel', up);
  b.addEventListener('keydown', e => { const s = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key]; if (s) { e.preventDefault(); glide(Math.round(pos) + s); } });
}

/* ---------- sheets ---------- */

let sheet = null;
function openSheet(id) {
  if (sheet) $(sheet).hidden = true;
  sheet = sheet === id ? null : id;
  if (!sheet) return layout();
  $(id).hidden = false;
  if (id === 's-looks') { drawLooks(); }
  if (id === 's-adjust') drawAdjust();
  if (id === 's-assist') drawAssist();
  if (id === 's-setup') drawSetup();
  layout();
  $(id).querySelector('[data-close]').focus({ preventScroll: true });
}
document.querySelectorAll('[data-close]').forEach(b => { b.onclick = () => openSheet(sheet); });
$('openlooks').onclick = () => openSheet('s-looks');
$('openadjust').onclick = () => openSheet('s-adjust');
$('openassist').onclick = () => openSheet('s-assist');
$('setup').onclick = () => openSheet('s-setup');

function slider(key, label, min, get, set) {
  const id = 'r-' + key, o = el('output'), i = el('input', { type: 'range', id, min, max: 100, step: 1, value: get() });
  const show = () => { const v = +i.value; o.textContent = (min < 0 && v > 0 ? '+' : v < 0 ? '\u2212' : '') + Math.abs(v); };
  i.oninput = () => { if (min < 0 && Math.abs(i.value) < 4) i.value = 0; set(+i.value); show(); remember(); };
  show();
  return el('div', { className: 'slider' }, el('label', { htmlFor: id, textContent: label }), o, i);
}
function drawAdjust() {
  $('adjust').replaceChildren(...ADJ.map(([k, label, min]) => slider(k, label, min, () => S.adj[k], v => { S.adj[k] = v; })),
    el('div', { className: 'row' }, el('span', { innerHTML: 'White balance from a card<br><small>Fill the middle of the frame with something white or gray</small>' }), el('button', { className: 'soft', textContent: 'Set', onclick: setCard })));
}
$('adjreset').onclick = () => { for (const k in S.adj) S.adj[k] = 0; remember(); drawAdjust(); };
async function setCard() {
  if (!stream || rec || expo) return;
  S.wb = 0;
  S.card = [1, 1, 1];
  await applyTrack();
  await new Promise(r => setTimeout(r, 250));
  out.upload(video, video.videoWidth, video.videoHeight);
  const a = out.sampleCenter(), top = Math.max(...a);
  if (top < 0.02 || Math.min(...a) > 0.96) { S.card = null; await applyTrack(); drawChips(); return toast('The middle of the frame is too dark or too bright. Try again.', 4000); }
  S.card = even(a.map(v => 1 / Math.max(v, 0.02)));
  remember();
  drawChips();
  toast('White balance set and locked');
}

const row = (label, note, control) => el('div', { className: 'row' }, el('span', {}, label, ...(note ? [el('br'), el('small', { textContent: note })] : [])), control);
const seg = (options, get, set) => { const b = el('div', { className: 'seg' }); radio(b, options, get, set); return b; };
const onoff = (key, after) => seg([[false, 'Off'], [true, 'On']], () => S[key], v => { S[key] = v; after?.(v); });
function drawAssist() {
  $('assist').replaceChildren(
    el('p', { className: 'hint', textContent: 'These show in the viewfinder only and are never saved in a photo. Tap the viewfinder to magnify 4\u00d7 and check focus.' }),
    row('Focus peaking', 'Outlines what is sharp', onoff('peak')),
    row('Peaking color', '', seg([['red', 'Red'], ['yellow', 'Yellow'], ['blue', 'Blue'], ['white', 'White']], () => S.peakColor, v => { S.peakColor = v; })),
    row('Zebra', 'Stripes at this brightness', seg([[0, 'Off'], [70, '70'], [95, '95'], [100, '100']], () => S.zebra === 99.5 ? 100 : S.zebra, v => { S.zebra = v === 100 ? 99.5 : v; })),
    row('False color', 'Green is mid gray, red is clipped', onoff('falseColor')),
    row('Scope', '', seg([['off', 'Off'], ['histogram', 'Histogram'], ['waveform', 'Wave']], () => S.scope, v => { S.scope = v; paintAssist(); })),
    row('Grid', '', onoff('grid', paintAssist)),
    ...(inFrame ? [] : [row('Level', 'Also turns sideways shots upright', seg([[false, 'Off'], [true, 'On']], () => S.level, async v => {
      S.level = v; level.turn = 0; paintAssist();
      if (v && !await startLevel()) { S.level = false; remember(); paintAssist(); drawAssist(); toast('Motion access is off, so the level cannot run.', 4000); }
    }))]),
  );
}
function paintAssist() {
  $('scope').hidden = S.scope === 'off';
  $('grid').hidden = !S.grid;
  $('level').hidden = !S.level;
}
function drawSetup() {
  const field = (label, note, options, get, set) => { const b = el('div', { className: 'seg wide' }); radio(b, options, get, set); return el('div', { className: 'field' }, el('span', {}, label, ...(note ? [el('br'), el('small', { className: 'hint', textContent: note })] : [])), b); };
  $('setupbody').replaceChildren(
    ...(isIOS && !standalone && !inFrame ? [el('p', { className: 'hint', textContent: 'To put Satin on your Home Screen, tap Share in Safari, then Add to Home Screen.' })] : []),
    field('Save', 'Clean keeps exposure and white balance but leaves out the look and adjustments. Both is for photos', [['look', 'With look'], ['clean', 'Clean'], ['both', 'Both']], () => S.save, v => { S.save = v; }),
    field('Photo file', 'TIFF holds 16 bits per color for editing. Save it to Files', [['jpeg', 'JPEG'], ['png', 'PNG'], ['tiff', 'TIFF']], () => S.format, v => { S.format = v; }),
    field('Video size', '', [['1080', '1080p'], ['4k', '4K']], () => S.video, v => { S.video = v; if (S.mode === 'video' && !rec) restart(); }),
    row('Record sound', '', onoff('sound', v => { if (!v) dropMic(); })),
    row('Body', '', seg([['silver', 'Silver'], ['black', 'Black']], () => S.body, v => { S.body = v; paintBody(); })),
  );
}
function paintBody() { document.documentElement.dataset.body = S.body; drawDial(); }

/* ---------- looks sheet ---------- */

const lookLabel = () => { $('lookname').textContent = currentLook()?.name || 'No look'; };
let thumbRun = 0;
function drawLooks() {
  const list = [{ id: '', name: 'No look' }, ...looks.filter(l => !l.builtIn).reverse(), ...builtIns];
  $('looks').replaceChildren(...list.map(l => {
    const b = el('button', { onclick: () => { S.look = l.id; remember(); mark(); } }, el('canvas', { width: 160, height: 160 }), el('span', { textContent: l.name }));
    b.setAttribute('role', 'radio');
    b.dataset.id = l.id;
    return b;
  }));
  mark();
  const mix = $('lookmix');
  mix.value = S.lookMix;
  $('lookmixv').textContent = S.lookMix;
  // Live previews of the current frame through every look.
  const run = ++thumbRun;
  if (!stream || rec || expo || !video.videoWidth) return;
  const vw = video.videoWidth, vh = video.videoHeight, c = Math.min(vw, vh), f = { w: 160, h: 160, scale: [c / vw, c / vh] }, buttons = [...$('looks').children];
  const base = { gain: gains() };
  let i = 0;
  const next = () => {
    if (run !== thumbRun || !sheet || rec || expo) return;
    out.upload(video, video.videoWidth, video.videoHeight);
    for (let n = 0; n < 4 && i < list.length; n++, i++) {
      out.render({ ...base, look: list[i].id ? list[i] : null }, f, {});
      buttons[i].firstChild.getContext('2d').drawImage(out.canvas, 0, 0);
    }
    if (i < list.length) requestAnimationFrame(next);
  };
  next();
}
let paintInput;
function mark() {
  for (const b of $('looks').children) b.setAttribute('aria-checked', b.dataset.id === (currentLook()?.id || ''));
  const l = currentLook(), mine = l && !l.builtIn;
  $('looktools').hidden = !mine;
  if (mine) paintInput = radio($('lookinput'), [['display', 'Normal'], ['applelog', 'Apple Log']], () => l.input, async v => { l.input = v; try { await store.put('looks', l); } catch { /* kept for this session */ } drawLooks(); });
  lookLabel();
}
$('lookmix').oninput = e => { S.lookMix = +e.target.value; $('lookmixv').textContent = S.lookMix; remember(); };
$('lookdel').onclick = async () => {
  const l = currentLook();
  if (!l || l.builtIn) return;
  looks = looks.filter(x => x !== l);
  S.look = '';
  remember();
  await store.del('looks', [l.id]).catch(() => {});
  drawLooks();
  toast(l.name + ' removed');
};
async function addLook(l) {
  looks = [...looks.filter(x => x.id !== l.id), l];
  S.look = l.id;
  remember();
  lookLabel();
  await store.put('looks', l);
}
$('importbtn').onclick = () => $('import').click();
$('import').onchange = async e => {
  const files = [...e.target.files], bad = [];
  let n = 0;
  for (const f of files) {
    try {
      if (f.size > 4e7) throw new Error('is too large');
      const name = f.name.replace(/\.cube$/i, '').replace(/[_]+/g, ' ').trim() || 'Untitled';
      await addLook({ ...parseCube(await f.text(), name), id: 'file:' + f.name, input: guessInput(f.name), source: 'file' });
      n++;
    } catch (err) { bad.push(`${f.name} ${err.message}`); }
  }
  e.target.value = '';
  drawLooks();
  toast(bad.length ? bad[0] + (bad.length > 1 ? `, and ${bad.length - 1} more did not load` : '') : n === 1 ? 'Look added' : `${n} looks added`, bad.length ? 5000 : 2600);
};
for (const t of document.querySelectorAll('.tabs button')) t.onclick = () => {
  document.querySelectorAll('.tabs button').forEach(b => b.setAttribute('aria-selected', b === t));
  $('mine').hidden = t.dataset.tab !== 'mine';
  $('library').hidden = t.dataset.tab !== 'library';
  if (t.dataset.tab === 'library') showLibrary(); else drawLooks();
  layout();
};

let lib = 'film', libShown = 40, libRun = 0;
const libCache = {};
async function showLibrary() {
  radio($('libsrc'), Object.entries(libraries).map(([k, v]) => [k, v.name]), () => lib, v => { lib = v; libShown = 40; showLibrary(); });
  const run = ++libRun, note = $('libnote'), src = libraries[lib];
  if (inFrame) { note.textContent = 'The online libraries only load in your own GitHub Pages copy. Here you can still add .cube files from the Looks tab.'; $('libsearch').hidden = true; return; }
  if (!libCache[lib]) {
    $('liblist').replaceChildren();
    $('libmore').hidden = true;
    note.textContent = 'Loading the list from GitHub';
    try { libCache[lib] = await src.load(); }
    catch (e) { if (run === libRun) note.textContent = navigator.onLine === false ? 'You are offline. Looks you already added still work.' : e.message + '. Try again in a minute.'; return; }
  }
  if (run !== libRun) return;
  drawLibrary();
}
function drawLibrary() {
  const words = $('libsearch').value.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = libCache[lib].filter(x => { const t = (x.name + ' ' + x.group).toLowerCase(); return words.every(w => t.includes(w)); });
  $('libnote').textContent = `${hits.length.toLocaleString()} ${hits.length === 1 ? 'look' : 'looks'} from ${libraries[lib].repo}. Added looks work offline.`;
  $('liblist').replaceChildren(...hits.slice(0, libShown).map(x => {
    const has = looks.some(l => l.id === x.id), b = el('button', { className: 'soft', textContent: has ? 'Use' : 'Add' });
    b.onclick = async () => {
      if (!looks.some(l => l.id === x.id)) {
        b.disabled = true;
        b.textContent = 'Adding';
        try { await addLook(await fetchLook(x)); } catch (e) { b.disabled = false; b.textContent = 'Add'; return toast(e.message.startsWith('is ') || e.message.startsWith('has ') || e.message.startsWith('uses ') ? 'This LUT ' + e.message : e.message, 4000); }
        b.disabled = false;
      } else { S.look = x.id; remember(); lookLabel(); }
      b.textContent = 'Use';
      toast(x.name + ' is on');
    };
    return el('li', {}, el('div', {}, x.name, el('small', { textContent: x.group })), b);
  }));
  $('libmore').hidden = hits.length <= libShown;
}
$('libsearch').oninput = () => { libShown = 40; if (libCache[lib]) drawLibrary(); };
$('libmore').onclick = () => { libShown += 60; drawLibrary(); };

/* ---------- roll ---------- */

let roll = [], chosen = new Set(), selecting = false, rollUrls = [], oneAt = 0, oneUrl = null;
const asFile = i => new File([i.blob], i.name, { type: i.blob.type, lastModified: +i.date });
async function openRoll() {
  if (rec || expo) return;
  if (sheet) openSheet(sheet);
  try { roll = (await store.all('roll')).reverse(); } catch { roll = []; toast('This browser is blocking storage, so the Roll is empty.', 5000); }
  selecting = false;
  chosen.clear();
  $('roll').hidden = false;
  drawRoll();
}
function drawRoll() {
  rollUrls.forEach(URL.revokeObjectURL);
  rollUrls = roll.map(i => URL.createObjectURL(i.thumb));
  $('empty').hidden = !!roll.length;
  $('sheetgrid').hidden = !roll.length;
  $('sheetgrid').replaceChildren(...roll.map((i, n) => {
    const b = el('button', { onclick: () => { if (!selecting) return openOne(n); if (!chosen.delete(i.id)) chosen.add(i.id); b.setAttribute('aria-pressed', chosen.has(i.id)); drawRollBar(); } });
    b.style.backgroundImage = `url(${rollUrls[n]})`;
    b.setAttribute('aria-label', `${i.kind === 'video' ? 'Video' : 'Photo'}, ${i.note}`);
    if (selecting) b.setAttribute('aria-pressed', chosen.has(i.id));
    const tag = [i.kind === 'video' ? 'Video' : '', i.saved ? 'Saved' : ''].filter(Boolean).join(', ');
    if (tag) b.append(el('span', { textContent: tag }));
    return b;
  }));
  drawRollBar();
  showThumb(roll[0]?.thumb);
}
const target = () => selecting ? roll.filter(i => chosen.has(i.id)) : roll.filter(i => !i.saved);
function drawRollBar() {
  const n = target().length, done = roll.filter(i => i.saved).length;
  $('rollbar').hidden = !roll.length;
  $('rollselect').hidden = !roll.length;
  $('rollselect').textContent = selecting ? 'Cancel' : 'Select';
  $('rollsave').disabled = !n;
  $('rollsave').style.opacity = n ? 1 : 0.4;
  $('rollsave').textContent = selecting ? `Save ${n} to Photos` : n ? `Save ${n} new to Photos` : 'All saved';
  $('rolldel').hidden = selecting ? !n : !done;
  $('rolldel').textContent = selecting ? `Delete ${n}` : `Clear ${done} saved`;
  delete $('rolldel').dataset.sure;
}
$('openroll').onclick = openRoll;
$('rollclose').onclick = () => { $('roll').hidden = true; rollUrls.forEach(URL.revokeObjectURL); rollUrls = []; };
$('rollselect').onclick = () => { selecting = !selecting; chosen.clear(); drawRoll(); };
async function saveItems(items) {
  let r;
  try { r = await saveFiles(items.map(asFile)); } catch (e) { return toast(e.message, 5000); }
  if (r !== 'saved') return;
  for (const i of items) { i.saved = true; await store.put('roll', i).catch(() => {}); }
}
$('rollsave').onclick = async () => { await saveItems(target()); selecting = false; chosen.clear(); drawRoll(); };
function sure(b, text, then) {
  if (b.dataset.sure) { delete b.dataset.sure; return then(); }
  const old = b.textContent;
  b.dataset.sure = 1;
  b.textContent = text;
  setTimeout(() => { if (b.dataset.sure) { delete b.dataset.sure; b.textContent = old; } }, 3000);
}
$('rolldel').onclick = () => sure($('rolldel'), 'Tap again to delete', async () => {
  const gone = selecting ? target() : roll.filter(i => i.saved);
  await store.del('roll', gone.map(i => i.id)).catch(() => {});
  roll = roll.filter(i => !gone.includes(i));
  selecting = false;
  chosen.clear();
  drawRoll();
});

function openOne(n) {
  oneAt = Math.max(0, Math.min(roll.length - 1, n));
  const i = roll[oneAt];
  if (oneUrl) URL.revokeObjectURL(oneUrl);
  oneUrl = URL.createObjectURL(i.blob);
  const m = i.kind === 'video' ? el('video', { src: oneUrl, controls: true, playsInline: true }) : el('img', { src: oneUrl, alt: i.note });
  m.onerror = () => { if (i.kind !== 'video') { m.onerror = null; m.src = rollUrls[oneAt]; } };
  $('onebox').replaceChildren(m);
  const mb = i.blob.size / 1e6;
  $('onenote').textContent = `${i.note}. ${i.w}\u00d7${i.h}, ${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  $('onesave').textContent = i.saved ? 'Save again' : 'Save to Photos';
  $('onedel').textContent = 'Delete';
  $('one').hidden = false;
}
function closeOne() { $('one').hidden = true; $('onebox').replaceChildren(); if (oneUrl) URL.revokeObjectURL(oneUrl); oneUrl = null; }
$('oneback').onclick = () => { closeOne(); drawRoll(); };
$('onecam').onclick = () => { closeOne(); $('rollclose').onclick(); };
$('onesave').onclick = async () => { await saveItems([roll[oneAt]]); if (roll[oneAt]?.saved) $('onesave').textContent = 'Saved'; };
$('onedel').onclick = () => sure($('onedel'), 'Tap again', async () => {
  const [i] = roll.splice(oneAt, 1);
  await store.del('roll', [i.id]).catch(() => {});
  drawRoll();
  if (roll.length) openOne(oneAt); else closeOne();
});
{
  let x = null;
  $('onebox').addEventListener('pointerdown', e => { x = e.target.tagName === 'VIDEO' ? null : e.clientX; });
  $('onebox').addEventListener('pointerup', e => { if (x !== null && Math.abs(e.clientX - x) > 50) { const n = oneAt + (e.clientX < x ? 1 : -1); if (n >= 0 && n < roll.length) openOne(n); } x = null; });
}

/* ---------- top strip and mode ---------- */

function setMode(m) {
  if (rec || expo || counting) return;
  const change = m !== S.mode;
  S.mode = m;
  document.querySelectorAll('#modes button').forEach(b => b.setAttribute('aria-checked', b.dataset.mode === m));
  document.body.classList.toggle('video', m === 'video');
  $('shoot').setAttribute('aria-label', m === 'video' ? 'Start recording' : 'Take photo');
  if (!chipKeys().includes(active)) active = 'ev';
  pos = nearest(DIALS[active], DIALS[active].get());
  $('timer').hidden = m === 'video';
  paintTop();
  drawChips();
  drawDial();
  remember();
  if (m === 'photo') dropMic();
  if (change && stream) restart();
}
document.querySelectorAll('#modes button').forEach(b => { b.onclick = () => setMode(b.dataset.mode); });
function paintTop() {
  $('aspect').textContent = S[aspectKey()];
  $('timer').innerHTML = S.timer ? `${S.timer}s` : '<svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="13" r="7.5"/><path d="M12 13V9 M10 2.5h4"/></svg>';
  $('timer').setAttribute('aria-label', S.timer ? `Self-timer, ${S.timer} seconds` : 'Self-timer, off');
}
$('timer').onclick = () => { S.timer = { 0: 3, 3: 10, 10: 0 }[S.timer] ?? 0; paintTop(); remember(); };
$('aspect').onclick = () => {
  if (rec || expo) return;
  const list = S.mode === 'photo' ? ['3:2', '4:3', '1:1', '16:9', '65:24'] : ['16:9', '2.39:1', '4:3', '1:1'];
  S[aspectKey()] = list[(list.indexOf(S[aspectKey()]) + 1) % list.length];
  magnify = null;
  paintTop(); layout(); remember();
};
$('torch').onclick = () => { torchOn = !torchOn; $('torch').setAttribute('aria-pressed', torchOn); applyTrack(); };
$('shoot').onclick = shoot;
$('view').onclick = e => {
  if (sheet) return openSheet(sheet);
  if (magnify) magnify = null;
  else { const r = $('view').getBoundingClientRect(); magnify = { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }; }
  paintStatus();
};
addEventListener('keydown', e => {
  if (e.key === 'Escape') { if (!$('one').hidden) $('oneback').click(); else if (!$('roll').hidden) $('rollclose').click(); else if (sheet) openSheet(sheet); }
  if ((e.key === ' ' || e.key === 'Enter') && e.target === document.body && $('roll').hidden && $('start').hidden) { e.preventDefault(); shoot(); }
});

/* ---------- start ---------- */

function cameraError(e) {
  console.error(e);
  const why = {
    NotAllowedError: inFrame ? 'The camera is blocked here. If you are in the Claude app, open this page in Safari instead, then allow the camera.' : 'Camera access is off. In Safari, tap the page menu beside the address, open Website Settings and allow Camera. Then try again.',
    NotFoundError: 'No camera was found on this device.',
    NotReadableError: 'Another app is using the camera. Close it and try again.',
  }[e.name] || (e.message === 'nocamera' ? 'The camera needs a secure https page in Safari.' : 'The camera did not start. ' + (e.message || ''));
  $('why').textContent = why;
  $('go').textContent = 'Try again';
  $('start').hidden = false;
}
let awake;
const stayAwake = async () => { try { awake = await navigator.wakeLock?.request('screen'); } catch { /* the screen may dim */ } };
async function start() {
  $('go').disabled = true;
  try {
    view ||= new Engine($('view'));
    out ||= new Engine($('out'));
    await openCamera();
    S.started = true;
    remember();
    $('start').hidden = true;
    layout();
    drawDial();
    stayAwake();
    navigator.storage?.persist?.().catch(() => {});
    // Build the full-size pipeline before the first shot so the shutter does not lag.
    setTimeout(() => { if (video.videoWidth && !rec && !expo) { out.upload(video, video.videoWidth, video.videoHeight); out.render(develop(), { w: 64, h: 64, scale: [0.5, 0.5] }, { quality: true }); } }, 700);
  } catch (e) { cameraError(e); }
  $('go').disabled = false;
}
$('go').onclick = start;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { if (rec) stopRecording(); return; }
  if (!S.started || !$('start').hidden) return;
  stayAwake();
  if (!track || track.readyState !== 'live' || track.muted || video.paused) restart();
});
new ResizeObserver(() => { layout(); drawDial(); }).observe($('stage'));
addEventListener('orientationchange', () => setTimeout(() => { layout(); drawDial(); }, 300));

// The start picture: a lens from the front, with its engraved scales.
{
  const P = (r, a) => { const t = (a - 90) * Math.PI / 180; return [200 + r * Math.cos(t), 200 + r * Math.sin(t)].map(v => v.toFixed(1)); };
  let s = '<circle cx="200" cy="200" r="194" fill="#0a0a0a" stroke="#3a3a3a"/>';
  for (let a = 0; a < 360; a += 4) { const [x1, y1] = P(193, a), [x2, y2] = P(180, a); s += `<path d="M${x1} ${y1}L${x2} ${y2}" stroke="#2f2f2f" stroke-width="5"/>`; }
  s += '<circle cx="200" cy="200" r="176" fill="#141414" stroke="#444"/>';
  const say = (t, a, r, size, fill = '#f1f1f0') => { const [x, y] = P(r, a); return `<text x="${x}" y="${y}" transform="rotate(${a} ${x} ${y})" text-anchor="middle" dominant-baseline="central" font-family="Helvetica Neue,Helvetica,Arial,sans-serif" font-weight="500" font-size="${size}" fill="${fill}">${t}</text>`; };
  ['1.6', '2', '2.8', '4', '5.6', '8', '11', '16'].forEach((t, i) => { const a = -70 + i * 20; s += say(t, a, 157, 17); const [x1, y1] = P(144, a), [x2, y2] = P(137, a); s += `<path d="M${x1} ${y1}L${x2} ${y2}" stroke="#f1f1f0" stroke-width="2"/>`; });
  [...'SATIN  26 mm  1:1.6'].forEach((t, i) => { if (t !== ' ') s += say(t, 236 - i * 6.2 + 0, 153, 14, '#c9c9c7').replace(/rotate\(([-\d.]+)/, (_, a) => 'rotate(' + (+a + 180)); });
  s += '<circle cx="200" cy="200" r="134" fill="#050505" stroke="#555"/><circle cx="200" cy="200" r="118" fill="#0d0d0d" stroke="#2b2b2b" stroke-width="6"/><circle cx="200" cy="200" r="96" fill="#1b1f2a"/>';
  for (let i = 0; i < 9; i++) { const a = i * 40, [x1, y1] = P(96, a), [x2, y2] = P(96, a + 58), [x3, y3] = P(50, a + 74), [x4, y4] = P(50, a + 34); s += `<path d="M${x1} ${y1}A96 96 0 0 1 ${x2} ${y2}L${x3} ${y3}L${x4} ${y4}Z" fill="#262626" stroke="#4a4a4a" stroke-width="1"/>`; }
  s += '<circle cx="200" cy="200" r="44" fill="#080a10"/><path d="M128 138A96 96 0 0 1 206 104A150 150 0 0 0 128 138Z" fill="#5a4f78" opacity=".75"/><path d="M262 274A96 96 0 0 1 214 295A130 130 0 0 0 262 274Z" fill="#8a6a3c" opacity=".7"/><circle cx="178" cy="172" r="6" fill="#dfe6ee" opacity=".85"/>';
  const [dx, dy] = P(185, 0); s += `<circle cx="${dx}" cy="${dy}" r="6" fill="#d23a2e"/>`;
  $('lensart').innerHTML = s;
}

(async () => {
  document.documentElement.dataset.body = S.body;
  setMode(S.mode);
  paintAssist();
  lookLabel();
  drawDial();
  try {
    const mine = await store.all('looks');
    looks = [...builtIns, ...mine];
    lookLabel();
    const shots = await store.all('roll');
    showThumb(shots.at(-1)?.thumb);
  } catch { /* storage blocked: built-in looks still work */ }
  if (inFrame) $('why').textContent = 'Works in Safari. The Claude app does not pass the camera through.';
  else if (isIOS && !standalone) $('why').textContent = 'To install it, tap Share in Safari, then Add to Home Screen. Open it from there and tap Start camera.';
  if (S.started && !inFrame) start();
  if (!inFrame && 'serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
