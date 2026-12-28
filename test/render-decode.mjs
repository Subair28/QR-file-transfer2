#!/usr/bin/env node
// Render-and-decode test for index.html.  Run: node test/render-decode.mjs
//
// The app script runs in a stub page, as in test/roundtrip.mjs, but the sender
// canvases are real Node canvases (@napi-rs/canvas). The sender draws real QR
// and colour-grid frames; the test turns each frame into a fake camera image
// (plain, 15 deg rotation, 2 px Gaussian blur, +30% / -30% brightness, 1 px
// offset) and calls the app's own scanFrame() with a stub context whose
// getImageData() returns those pixels. scanFrame -> scanGrid / scanColour ->
// ingest -> finish is the real decode path. The jsQR reader is the npm copy.
//
// It prints pass rates per transform, the colour cell size in CSS pixels for
// four screen sizes, and, if colour mode fails a transform, a sweep of the
// colour cell size in camera pixels to find where it breaks.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { createCanvas } from '@napi-rs/canvas';
import qrcode from 'qrcode-generator';
import jsQR from 'jsqr';

const T0 = Date.now();
const elapsed = () => ((Date.now() - T0) / 1000).toFixed(1) + ' s';
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const picked = html.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(picked, 'inline script not found in index.html');
const SRC = picked[1];

/* ---------- stub page, with real canvases for the sender ---------- */
const els = {};
const DEFAULTS = { grid: '2', area: '100', fps: '4', gridR: '0', areaV: '100', fpsV: '4' };
const STAGE_W = 600;
function makeEl(tag, id) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(), id: id || '',
    value: DEFAULTS[id] ?? '', textContent: '', hidden: false, disabled: false,
    className: '', style: {}, childNodes: [], href: '', download: '',
    classList: { add() {}, remove() {}, toggle() {} },
    appendChild(c) { el.childNodes.push(c); return c; },
    replaceChildren(...c) { el.childNodes = c; },
    getBoundingClientRect() { return { width: STAGE_W, height: STAGE_W }; },
    getContext() { return {}; },
    addEventListener() {},
    get clientWidth() { return 400; },
    get clientHeight() { return 400; },
  };
  return el;
}
function makeCanvas() {
  const c = createCanvas(10, 10);
  c.style = {};
  return c;
}
const document = {
  getElementById(id) { return els[id] || (els[id] = makeEl('div', id)); },
  createElement(tag) { return String(tag).toLowerCase() === 'canvas' ? makeCanvas() : makeEl(tag); },
};
let lastBlob = null;
/* Camera pixels returned by the stub context's getImageData(). */
let camera = { data: new Uint8ClampedArray(4), width: 1, height: 1 };
const camCtx = {
  getImageData(x, y, w, h) {
    assert.ok(x >= 0 && y >= 0 && x + w <= camera.width && y + h <= camera.height,
      `getImageData crop ${x},${y} ${w}x${h} outside ${camera.width}x${camera.height}`);
    const out = new Uint8ClampedArray(w * h * 4);
    for (let r = 0; r < h; r++) {
      const from = ((y + r) * camera.width + x) * 4;
      out.set(camera.data.subarray(from, from + w * 4), r * w * 4);
    }
    return { data: out, width: w, height: h };
  },
};
els.cv = makeEl('canvas', 'cv');
els.cv.getContext = () => camCtx;
const sandbox = {
  console, TextEncoder, TextDecoder, Blob, Response, CompressionStream, DecompressionStream,
  atob, btoa, performance,
  URL: { createObjectURL(b) { lastBlob = b; return 'blob:test'; } },
  document, window: { addEventListener() {}, devicePixelRatio: 1 },
  navigator: {}, screen: { width: 1280, height: 800 },
  localStorage: (() => {
    const s = new Map();
    return { getItem: k => (s.has(k) ? s.get(k) : null), setItem: (k, v) => s.set(k, String(v)) };
  })(),
  setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1, clearTimeout: () => {},
  requestAnimationFrame: () => 1,
  qrcode,          // npm qrcode-generator, same version as the CDN script
  jsQR,            // npm jsqr, same version as the CDN script
};
vm.createContext(sandbox);
vm.runInContext(SRC, sandbox);
const run = code => vm.runInContext(code, sandbox);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha256 = buf => createHash('sha256').update(buf).digest('hex');

/* Camera frame sizes to test: 640 x 640 is the small frame, 1280 x 1280 is a
   realistic phone camera resolution. */
const CAMERA_SIZES = [640, 1280];

/* Deterministic pseudo-random bytes, so a run can be repeated. */
function seededBytes(n, seed) {
  let a = seed >>> 0;
  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    a = (Math.imul(a, 1664525) + 1013904223) >>> 0;
    out[i] = (a >>> 24) & 255;
  }
  return out;
}

async function prepare(mode, fileName, raw) {
  const comp = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  const c = comp.length < raw.length ? 1 : 0;
  els.grid.value = mode;
  lastBlob = null;
  sandbox.__in = { raw, data: c ? comp : Uint8Array.from(raw), rawLen: raw.length, c, name: encodeURIComponent(fileName) };
  run(`
    job = { data: __in.data, rawLen: __in.rawLen,
            meta: { c: __in.c, crc: crc32(__in.raw), name: __in.name } };
    build();
  `);
  assert.equal(els.start.disabled, false, 'sender must be ready: ' + els.sendInfo.textContent);
  return { k: run('job.meta.k'), mode };
}

/* ---------- render one sender frame to a square pixel canvas ---------- */
const CARD = STAGE_W - 8;          // stage content width (stage padding is 4 px a side)
function renderCard(mode) {
  const out = createCanvas(CARD, CARD);
  const c = out.getContext('2d');
  c.fillStyle = '#fff'; c.fillRect(0, 0, CARD, CARD);
  if (mode === 'c') {
    const src = run('canvases[0]');
    c.imageSmoothingEnabled = true;
    c.drawImage(src, 0, 0, CARD, CARD);
    return out;
  }
  const g = 2, gap = 4, colW = (CARD - gap) / 2;
  for (let i = 0; i < 4; i++) {
    const src = run(`canvases[${i}]`);
    const cw = parseFloat(src.style.width) || src.width;
    const x = (i % g) * (colW + gap) + (colW - cw) / 2;
    const y = Math.floor(i / g) * (colW + gap) + (colW - cw) / 2;
    c.drawImage(src, x, y, cw, cw);
  }
  return out;
}

/* ---------- fake camera image and the four transforms ---------- */
function gaussianBlur(data, w, h, sigma) {
  const r = Math.ceil(sigma * 2.5), k = [];
  let sum = 0;
  for (let i = -r; i <= r; i++) { const v = Math.exp(-(i * i) / (2 * sigma * sigma)); k.push(v); sum += v; }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  const tmp = new Float32Array(w * h * 3), out = new Uint8ClampedArray(data.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let R = 0, G = 0, B = 0;
    for (let d = -r; d <= r; d++) {
      const xx = Math.min(w - 1, Math.max(0, x + d)), o = (y * w + xx) * 4, f = k[d + r];
      R += data[o] * f; G += data[o + 1] * f; B += data[o + 2] * f;
    }
    const t = (y * w + x) * 3; tmp[t] = R; tmp[t + 1] = G; tmp[t + 2] = B;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let R = 0, G = 0, B = 0;
    for (let d = -r; d <= r; d++) {
      const yy = Math.min(h - 1, Math.max(0, y + d)), t = (yy * w + x) * 3, f = k[d + r];
      R += tmp[t] * f; G += tmp[t + 1] * f; B += tmp[t + 2] * f;
    }
    const o = (y * w + x) * 4;
    out[o] = R; out[o + 1] = G; out[o + 2] = B; out[o + 3] = 255;
  }
  return out;
}

function cameraImage(card, { F = 640, cardSide = 500, rotate = 0, offset = 0, blur = 0, bright = 1 } = {}) {
  const cv = createCanvas(F, F), ctx = cv.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, F, F);
  ctx.save();
  ctx.translate(F / 2 + offset, F / 2 + offset);
  if (rotate) ctx.rotate(rotate * Math.PI / 180);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(card, -cardSide / 2, -cardSide / 2, cardSide, cardSide);
  ctx.restore();
  const img = ctx.getImageData(0, 0, F, F);
  let data = img.data;
  if (blur) data = gaussianBlur(data, F, F, blur);
  if (bright !== 1) {
    const d = new Uint8ClampedArray(data);
    for (let i = 0; i < d.length; i += 4) {
      d[i] = d[i] * bright; d[i + 1] = d[i + 1] * bright; d[i + 2] = d[i + 2] * bright;
    }
    data = d;
  }
  return { data, width: F, height: F };
}

/* ---------- run one transfer through the app's scanFrame ---------- */
const TRANSFORMS = [
  { name: 'plain', opts: {} },
  { name: 'rotate 15 deg', opts: { rotate: 15 } },
  { name: 'blur 2 px Gaussian', opts: { blur: 2 } },
  { name: 'brightness +30%', opts: { bright: 1.3 } },
  { name: 'brightness -30%', opts: { bright: 0.7 } },
  { name: 'offset 1 px', opts: { offset: 1 } },
];

async function waitResult() {
  for (let i = 0; i < 400; i++) {
    if (els.result.childNodes[0] && els.result.childNodes[0].textContent) return els.result.childNodes[0];
    await sleep(5);
  }
  return els.result.childNodes[0] || null;
}

async function trial(mode, raw, transform, opts = {}) {
  const t = Date.now();
  const { k } = await prepare(mode, 'render test.bin', raw);
  run('clearRecv()');
  run(`$('gridR').value = '0';`);
  run('lastG = 0; lastC = false; missStreak = 0;');
  const cardSide = opts.cardSide || 500;
  /* A 640 x 640 camera frame with the card centred leaves a 550 px guide box.
     For the 15 deg rotation the frame is made larger, so the turned card still
     fits inside the guide box and the test is not cut off by the box. */
  const F = opts.F || (transform.opts.rotate ? Math.ceil(cardSide * 1.25 / 0.86) : 640);
  const frameCap = (opts.frameCap || k * 5 + 10);
  let frames = 0;
  for (let s = 1; s <= frameCap; s++) {
    run(`seed = ${s}; renderFrame()`);
    const card = renderCard(mode);
    camera = cameraImage(card, { ...transform.opts, F, cardSide });
    run(`scanFrame(__ctx, ${F}, ${F})`);
    frames++;
    if (run('!!(st && st.done)')) break;
  }
  let msg = null;
  if (run('!!(st && st.done)')) msg = await waitResult();
  const droplets = run('st ? st.count : 0');
  let ok = false;
  if (msg && msg.className === 'good' && lastBlob) {
    const out = Buffer.from(await lastBlob.arrayBuffer());
    ok = sha256(out) === sha256(raw);
  }
  return { ok, frames, droplets, k, ms: Date.now() - t, msg: msg ? msg.textContent : 'no result' };
}

/* ---------- colour cell size on real screens (CSS pixels) ---------- */
function cellCss(vw, vh) {
  const bodyContent = Math.min(vw, 1000) - 16;          // body padding 8 px a side, max-width 1000
  const cardContent = bodyContent - 22;                 // .card padding 10 + border 1, a side
  /* .send: two columns (230px + 12px gap + 1fr) above 700 px, one column at or below.
     .stage is width 100% of its column and max-width calc(100vh - 150px). */
  const stageW = vw <= 700 ? cardContent : Math.min(cardContent - 230 - 12, vh - 150);
  const cssCanvasW = Math.max(160, Math.floor(stageW - 8));   // .stage padding 4 px a side, PAD_PX = 4
  const FW = run('FW'), CELL_U = run('CELL_U');
  return { stageW, cssCanvasW, cell: cssCanvasW * CELL_U / FW };
}

/* ---------- main ---------- */
run('__ctx = cv.getContext("2d");');
const FILE = seededBytes(1200, 20261228);
const results = [];
console.log(`render-and-decode test: file 1200 bytes (k: QR ${(await prepare('2', 'render test.bin', FILE)).k}, colour ${(await prepare('c', 'render test.bin', FILE)).k}); camera frames ${CAMERA_SIZES.join(' and ')}; sender card scaled to the frame and centred in the guide box (smaller for rotation so the turned card fits)`);

/* Camera frame sizes to test. 640 x 640 is the small frame, 1280 x 1280 is a
   realistic phone camera resolution. The card fills the same part of the frame
   at both sizes (500 px at 640, 1000 px at 1280). For the 15 deg rotation the
   card is smaller, so the turned card still fits inside the guide box of a
   frame of that exact size. */
const RENDER_BUDGET_MS = 220000;
function cardFor(F, transform) {
  if (transform.opts.rotate) return Math.max(160, Math.floor(0.86 * F / 1.225) - 4);
  return Math.round(500 * F / 640);
}
for (const F of CAMERA_SIZES) {
  console.log(`\nCamera frame ${F} x ${F}:`);
  for (const tr of TRANSFORMS) {
    for (const mode of ['2', 'c']) {
      if (Date.now() - T0 > RENDER_BUDGET_MS) {
        results.push({ F, mode, transform: tr.name, ok: null, note: 'skipped (budget)' });
        continue;
      }
      const cardSide = cardFor(F, tr);
      const r = await trial(mode, FILE, tr, { F, cardSide });
      results.push({ F, mode, transform: tr.name, cardSide, ...r });
      console.log(`  ${mode === 'c' ? 'colour' : 'QR    '} | ${tr.name.padEnd(20)} | card ${String(cardSide).padStart(4)} px | ${r.ok ? 'PASS' : 'FAIL'} | droplets ${String(r.droplets).padStart(2)}/${r.k} | frames shown ${String(r.frames).padStart(3)} | ${(r.ms / 1000).toFixed(1)} s | ${r.msg}`);
    }
  }
  console.log(`  Pass rate per transform at ${F} x ${F} (QR grid + colour grid = 2 checks):`);
  for (const tr of TRANSFORMS) {
    const rs = results.filter(r => r.F === F && r.transform === tr.name);
    const pass = rs.filter(r => r.ok === true).length, fail = rs.filter(r => r.ok === false).length, skip = rs.filter(r => r.ok === null).length;
    console.log(`    ${tr.name.padEnd(20)} ${pass}/2 passed${fail ? `, ${fail} failed` : ''}${skip ? `, ${skip} skipped` : ''}`);
  }
}

console.log('\nPass rate per transform, 640 vs 1280 camera frame (each mode is one check):');
for (const tr of TRANSFORMS) {
  const row = CAMERA_SIZES.map(F => {
    const rs = results.filter(r => r.F === F && r.transform === tr.name);
    return `${F}: ${rs.map(r => r.mode === 'c' ? 'colour ' : 'QR ').join('') && rs.map(r => (r.mode === 'c' ? 'colour ' : 'QR ') + (r.ok ? 'PASS' : r.ok === false ? 'FAIL' : 'skip')).join(', ')}`;
  }).join(' | ');
  console.log(`  ${tr.name.padEnd(20)} ${row}`);
}

console.log('\nColour cell size on screen (CSS pixels, area slider 100%, assumed viewport heights):');
console.log('  width x height   stage width   canvas width   one colour cell');
for (const [vw, vh] of [[360, 800], [390, 844], [430, 932], [1280, 800]]) {
  const c = cellCss(vw, vh);
  console.log(`  ${String(vw).padStart(4)} x ${String(vh).padEnd(4)}     ${c.stageW.toFixed(0).padStart(5)} px      ${String(c.cssCanvasW).padStart(4)} px        ${c.cell.toFixed(2)} px${c.cell < 6 ? '  (< 6 px: sender shows a warning)' : ''}`);
}

/* If colour fails a transform, sweep the camera-pixel cell size to find where it breaks. */
const failedNames = [...new Set(results.filter(r => r.mode === 'c' && r.ok === false).map(r => r.transform))];
if (failedNames.length) {
  console.log('\nColour cell-size sweep (camera pixels per cell; card width = cell * FW / CELL_U; frame large enough to hold the card):');
  const SWEEP_BUDGET_MS = 45000, SWEEP_T0 = Date.now();
  const sizes = [9, 8, 7, 6, 5, 4];      // camera pixels per colour cell, at most 6 steps
  const FW = run('FW'), CELL_U = run('CELL_U');
  for (const name of failedNames) {
    const tr = TRANSFORMS.find(t => t.name === name);
    console.log(`  transform: ${name}`);
    for (const cellPx of sizes) {
      if (Date.now() - SWEEP_T0 > SWEEP_BUDGET_MS) { console.log(`    cell ${cellPx} px: skipped (sweep budget ${SWEEP_BUDGET_MS / 1000} s reached)`); continue; }
      const cardSide = Math.round(cellPx * FW / CELL_U);
      const F = Math.max(640, Math.ceil(cardSide * 1.25 / 0.86));
      const r = await trial('c', FILE, tr, { cardSide, F, frameCap: 60 });
      console.log(`    cell ${cellPx} px: ${r.ok ? 'PASS' : 'FAIL'} (droplets ${r.droplets}/${r.k}, frames shown ${r.frames}, ${(r.ms / 1000).toFixed(1)} s)`);
    }
  }
}

/* This script is a report: a harsh transform may fail and still be a useful
   result. The exit code is 0 unless the script itself throws. */
const failedCount = results.filter(r => r.ok === false).length;
console.log(`\nTotal time: ${elapsed()}`);
console.log(failedCount ? `${failedCount} of ${results.length} checks failed under a transform (see table above)` : 'all render-and-decode checks passed');
