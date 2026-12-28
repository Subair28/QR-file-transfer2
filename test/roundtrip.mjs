#!/usr/bin/env node
// Round-trip test for index.html.  Run: node test/roundtrip.mjs
//
// It loads the real app script from index.html with a stub page, encodes a
// random file into droplets, corrupts one droplet, decodes through the app's
// own receiver path (ingest -> resolve -> finish) and compares the SHA-256
// hash of the input with the SHA-256 hash of the output. It also checks the
// per-droplet CRC counter, the long/non-ASCII colour name, foreign droplets,
// the 60 s idle takeover, the colour cell warning, and recovery after a
// failed final checksum. No npm packages and no browser are needed.
import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const picked = html.match(/<script>([\s\S]*?)<\/script>/);   // the inline app script
assert.ok(picked, 'inline script not found in index.html');
const SRC = picked[1];

/* ---------- stub page ---------- */
const els = {};
const DEFAULTS = { grid: '2', area: '100', fps: '4', gridR: '0', areaV: '100', fpsV: '4' };
let nowMs = 10000;              // fake clock: the tests control performance.now()
let stageWidth = 400;
function makeEl(tag, id) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(), id: id || '',
    value: DEFAULTS[id] ?? '', textContent: '', hidden: false, disabled: false,
    className: '', style: {}, childNodes: [], href: '', download: '',
    classList: { add() {}, remove() {}, toggle() {} },
    appendChild(c) { el.childNodes.push(c); return c; },
    replaceChildren(...c) { el.childNodes = c; },
    getBoundingClientRect() { return { width: el.id === 'stage' ? stageWidth : 400, height: 400 }; },
    getContext() { return {}; },
    addEventListener() {},
    get clientWidth() { return 400; },
    get clientHeight() { return 400; },
  };
  return el;
}
const document = {
  getElementById(id) { return els[id] || (els[id] = makeEl('div', id)); },
  createElement(tag) { return makeEl(tag); },
};
let lastBlob = null;
const sandbox = {
  console, TextEncoder, TextDecoder, Blob, Response, CompressionStream, DecompressionStream,
  atob, btoa, performance: { now: () => nowMs },
  URL: { createObjectURL(b) { lastBlob = b; return 'blob:test'; } },
  document, window: { addEventListener() {}, devicePixelRatio: 1 },
  navigator: {}, screen: { width: 1024, height: 768 },
  localStorage: (() => {
    const s = new Map();
    return { getItem: k => (s.has(k) ? s.get(k) : null), setItem: (k, v) => s.set(k, String(v)) };
  })(),
  setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1, clearTimeout: () => {},
  requestAnimationFrame: () => 1,
  qrcode: () => ({ addData() {}, make() {}, getModuleCount() { return 25; }, isDark() { return false; } }),
};
vm.createContext(sandbox);
vm.runInContext(SRC, sandbox);
const run = code => vm.runInContext(code, sandbox);

const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const makeRng = seed => { let a = seed >>> 0; return () => (a = (Math.imul(a, 1664525) + 1013904223) >>> 0) / 4294967296; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* Put a job on the sender and build its blocks for the chosen mode ('2' or 'c'). */
async function prepare(mode, fileName, bytes, { badCrc = false } = {}) {
  const raw = Buffer.from(bytes);
  const comp = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  const c = comp.length < raw.length ? 1 : 0;
  els.grid.value = mode;
  lastBlob = null;
  sandbox.__in = { raw, data: c ? comp : Uint8Array.from(raw), rawLen: raw.length, c, name: encodeURIComponent(fileName), badCrc };
  run(`
    job = { data: __in.data, rawLen: __in.rawLen,
            meta: { c: __in.c, crc: (crc32(__in.raw) ^ (__in.badCrc ? 1 : 0)) >>> 0, name: __in.name } };
    build();
  `);
  return { raw, k: run('job.meta.k') };
}

const dropText = seed => run(`makeDrop(${seed})`);
const feed = (text, mode) => run(`ingest(${JSON.stringify(text)}, ${JSON.stringify(mode)})`);
const fitsColour = text => run(`colourBytes(${JSON.stringify(text)}) !== null`);
const stDone = () => run('!!(st && st.done)');

/* Flip one base64 character, so the droplet still parses but its data is wrong. */
function corrupt(text, rng) {
  const p = text.split('|');
  const b64 = p[9];
  const i = 5 + Math.floor(rng() * (b64.length - 10));
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  p[9] = b64.slice(0, i) + A[(A.indexOf(b64[i]) + 7) % 64] + b64.slice(i + 1);
  assert.notEqual(p.join('|'), text, 'corruption must change the droplet');
  return p.join('|');
}

async function waitForResult() {
  for (let i = 0; i < 600; i++) {
    if (stDone() && els.result.childNodes[0] && els.result.childNodes[0].textContent) return;
    await sleep(5);
  }
  throw new Error('no result after the transfer');
}

/* Feed random fountain droplets until the file is complete. */
async function drive(mode, k, rng, { injectBad }) {
  const used = new Set();
  const nextSeed = () => {
    for (;;) {
      const s = 1 + Math.floor(rng() * k * 30);
      if (!used.has(s)) { used.add(s); return s; }
    }
  };
  const first = [];
  for (let i = 0; i < Math.min(3, k); i++) first.push(nextSeed());
  for (const s of first) feed(dropText(s), mode);
  if (injectBad) {
    const badSeed = nextSeed();
    const bad = corrupt(dropText(badSeed), rng);
    if (mode === 'c') assert.ok(fitsColour(bad), 'corrupted droplet must still fit the colour frame');
    feed(bad, mode);
    assert.equal(run('st.bad'), 1, 'the corrupted droplet must be discarded and counted');
    used.delete(badSeed);                      // a clean copy of the same seed can arrive later
  }
  let fed = first.length, stall = 0, known = run('st.known');
  while (fed < k * 14 && !stDone()) {
    const text = dropText(nextSeed());
    if (mode === 'c') assert.ok(fitsColour(text), 'droplet must fit the colour frame');
    feed(text, mode);
    fed++;
    const now = run('st.known');
    if (now === known) stall++; else { stall = 0; known = now; }
    if (stall > 60) throw new Error(`decoder stalled at ${known} of ${k} blocks`);
  }
  assert.ok(stDone(), 'transfer must finish');
  await waitForResult();
  return fed;
}

async function testRoundTrip(mode, label) {
  const rng = makeRng(12345);
  const { raw, k } = await prepare(mode, 'round trip ' + label + '.bin', randomBytes(4000));
  assert.equal(els.start.disabled, false, 'sender must be ready: ' + els.sendInfo.textContent);
  const fed = await drive(mode, k, rng, { injectBad: true });
  const msg = els.result.childNodes[0];
  assert.equal(msg.className, 'good', 'transfer in ' + label + ' mode must pass the checksum: ' + msg.textContent);
  assert.equal(msg.textContent, 'Checksum OK. File received.');
  assert.equal(run('st.bad'), 1);
  assert.match(run('$("recvInfo").textContent'), /Bad droplets discarded: 1/);
  assert.equal(run('st.mode'), mode === 'c' ? 'c' : 'qr');
  const out = Buffer.from(await lastBlob.arrayBuffer());
  assert.equal(sha256(out), sha256(raw), 'SHA-256 of the received file must match the input');
  return { fed, k };
}

async function testLongName() {
  const longName = 'é😀文件-'.repeat(30) + 'report.txt';
  const rng = makeRng(777);
  const { raw, k } = await prepare('c', longName, randomBytes(2000));
  assert.equal(els.start.disabled, false, 'a long name must not stop the colour sender: ' + els.sendInfo.textContent);
  assert.match(els.sendInfo.textContent, /shortened/);
  const stored = run('job.meta.name');
  assert.notEqual(stored, encodeURIComponent(longName), 'name must be shortened');
  assert.doesNotThrow(() => decodeURIComponent(stored), 'shortened name must stay valid URI encoding');
  const shown = run('safeName(job.meta.name)');
  assert.ok(shown.endsWith('.txt'), 'extension must be kept: ' + shown);
  assert.ok(shown.length < longName.length);
  for (let s = 1; s <= k * 12; s++) {
    const text = dropText(s);
    assert.ok(text.length <= 570, 'droplet text exceeds the colour frame: ' + text.length);
    assert.ok(fitsColour(text), 'droplet must fit the colour frame');
  }
  await drive('c', k, rng, { injectBad: false });
  assert.equal(els.result.childNodes[0].className, 'good');
  const out = Buffer.from(await lastBlob.arrayBuffer());
  assert.equal(sha256(out), sha256(raw), 'long-name file must still arrive intact');
  assert.ok(els.result.childNodes[1].download.endsWith('.txt'));
  console.log('ok  long non-ASCII name is shortened safely and the file arrives, k=' + k +
    ', name "' + shown + '"');
}

/* A failed final checksum: no discarded droplets means the sender is blamed,
   and "Keep scanning" is offered only when bad droplets were discarded. */
async function testFailedChecksumRecovery() {
  const rng = makeRng(4242);

  // Case 1: every droplet passed its CRC. No "Keep scanning", only "Start again".
  const clean = await prepare('2', 'broken.bin', randomBytes(3000), { badCrc: true });
  await drive('2', clean.k, rng, { injectBad: false });
  assert.equal(run('st.bad'), 0);
  let msg = els.result.childNodes[0];
  assert.equal(msg.className, 'bad');
  assert.equal(msg.textContent,
    'All codes read correctly, but the file did not match its checksum. The sender may have a bug. Try sending again.');
  let row = els.result.childNodes[1];
  assert.equal(row.childNodes.length, 1, 'no Keep scanning when no bad droplets were discarded');
  assert.equal(row.childNodes[0].textContent, 'Start again');
  els.cam.textContent = 'Camera on';
  row.childNodes[0].onclick();
  assert.equal(run('st'), null);
  assert.equal(els.cam.textContent, 'Start camera', 'Start again must stop the camera');
  assert.equal(els.result.childNodes.length, 0);

  // Case 2: a bad droplet was discarded. Both buttons, and Keep scanning works.
  const bad = await prepare('2', 'broken with a bad droplet.bin', randomBytes(3000), { badCrc: true });
  await drive('2', bad.k, rng, { injectBad: true });
  assert.equal(run('st.bad'), 1);
  msg = els.result.childNodes[0];
  assert.equal(msg.className, 'bad');
  assert.match(msg.textContent, /Checksum failed\. The file is damaged/);
  row = els.result.childNodes[1];
  assert.equal(row.childNodes[0].textContent, 'Keep scanning');
  assert.equal(row.childNodes[1].textContent, 'Start again');
  row.childNodes[0].onclick();
  assert.equal(run('st'), null, 'Keep scanning must clear the bad transfer');
  assert.equal(els.result.childNodes.length, 0, 'the failure message must be removed');
  assert.equal(run('$("recvInfo").textContent'), run('TIP'));

  // A new transfer then arrives without a page reload.
  const good = await prepare('2', 'after failure.bin', randomBytes(3000));
  await drive('2', good.k, rng, { injectBad: true });
  assert.equal(els.result.childNodes[0].className, 'good');
  const out = Buffer.from(await lastBlob.arrayBuffer());
  assert.equal(sha256(out), sha256(good.raw));

  // Start again on the bad-droplet case also stops the camera and clears all.
  const again = await prepare('2', 'broken again.bin', randomBytes(3000), { badCrc: true });
  await drive('2', again.k, rng, { injectBad: true });
  els.result.childNodes[1].childNodes[1].onclick();
  assert.equal(run('st'), null);
  assert.equal(els.cam.textContent, 'Start camera');
  assert.equal(els.result.childNodes.length, 0);
  console.log('ok  failed checksum: sender-bug message with only Start again when clean; Keep scanning only when droplets were bad');
}

/* A new transfer key after a finished transfer resets the receiver by itself. */
async function testNewKeyResetsState() {
  const rng = makeRng(99);
  const first = await prepare('2', 'first.bin', randomBytes(2500));
  await drive('2', first.k, rng, { injectBad: false });
  assert.equal(els.result.childNodes[0].className, 'good');
  const oldKey = run('st.key');

  const second = await prepare('c', 'second.bin', randomBytes(3500));
  assert.ok(second.k > 0);
  feed(dropText(1), 'c');                    // first droplet of the new transfer
  assert.notEqual(run('st.key'), oldKey, 'the new key must replace the finished one');
  assert.equal(run('foreign'), 0, 'a finished transfer must not count the next file as foreign');
  assert.equal(els.result.childNodes.length, 0, 'the old result must be cleared');
  assert.equal(els.prog.value, 0);
  await drive('c', second.k, rng, { injectBad: true });
  assert.equal(els.result.childNodes[0].className, 'good');
  const out = Buffer.from(await lastBlob.arrayBuffer());
  assert.equal(sha256(out), sha256(second.raw));
  console.log('ok  a new transfer after a finished one resets the receiver automatically');
}

/* Return a droplet of another file (different key), leaving its job built. */
async function foreignDrop(bytes, seed = 1, mode = 'c') {
  await prepare(mode, 'other file.bin', bytes);
  return dropText(seed);
}

/* Half a transfer, one foreign droplet, then the rest: the first file arrives. */
async function testForeignDuringTransfer() {
  const rng = makeRng(2024);
  const orig = randomBytes(2500);
  const hot = await prepare('2', 'original.bin', orig);
  const other = randomBytes(3000);
  const foreignText = await foreignDrop(other, 7, 'c');
  await prepare('2', 'original.bin', orig);          // same file and key as before
  run('clearRecv()');

  const used = new Set();
  const nextSeed = () => { for (;;) { const s = 1 + Math.floor(rng() * hot.k * 30); if (!used.has(s)) { used.add(s); return s; } } };
  let half = 0;
  const need = Math.ceil(hot.k / 2);
  while (run('st ? st.count : 0') < need && half < hot.k * 10) { feed(dropText(nextSeed()), 'qr'); half++; }
  const key = run('st.key'), count = run('st.count'), known = run('st.known');
  assert.equal(run('st.done'), false, 'the original transfer must be unfinished at half way');
  assert.equal(known < hot.k, true, 'half the droplets must not solve every block');

  // A corrupt foreign droplet is checked first: not counted as foreign, no reset.
  feed(corrupt(foreignText, rng), 'c');
  assert.equal(run('st.key'), key); assert.equal(run('foreign'), 0); assert.equal(run('st.bad'), 0);
  assert.equal(run('st.count'), count);

  // A valid foreign droplet is counted and ignored.
  feed(foreignText, 'c');
  assert.equal(run('st.key'), key, 'a foreign droplet must not reset the transfer in progress');
  assert.equal(run('st.count'), count, 'a foreign droplet must not join the current transfer');
  assert.equal(run('st.known'), known);
  assert.equal(run('foreign'), 1);
  assert.match(els.recvInfo.textContent, /Foreign droplets seen: 1/);
  assert.equal(els.switchFile.hidden, false, 'Switch to new file must be shown');

  // The rest of the original transfer still arrives intact.
  let fed = 0, stall = 0, lastKnown = known;
  while (!stDone() && fed < hot.k * 14) {
    feed(dropText(nextSeed()), 'qr'); fed++;
    const now = run('st.known');
    if (now === lastKnown) stall++; else { stall = 0; lastKnown = now; }
    if (stall > 60) throw new Error(`original transfer stalled at ${lastKnown} of ${hot.k}`);
  }
  assert.ok(stDone(), 'the original transfer must finish');
  await waitForResult();
  assert.equal(els.result.childNodes[0].className, 'good');
  const out = Buffer.from(await lastBlob.arrayBuffer());
  assert.equal(sha256(out), sha256(orig), 'the original file must arrive intact after a foreign droplet');
  console.log(`ok  half a transfer + foreign droplet + the rest: original file arrives intact (${fed} more droplets, foreign=1)`);
}

/* An unfinished transfer ignores a foreign file until the switch button is tapped. */
async function testSwitchButton() {
  const rng = makeRng(313);
  const orig = randomBytes(2500), other = randomBytes(3000);
  await prepare('2', 'current.bin', orig);
  const foreignText = await foreignDrop(other, 3, 'c');
  await prepare('2', 'current.bin', orig);
  feed(dropText(1), 'qr'); feed(dropText(2), 'qr');
  const key = run('st.key'), count = run('st.count');
  feed(foreignText, 'c');
  assert.equal(run('st.key'), key);
  assert.equal(run('st.count'), count);
  assert.equal(run('foreign'), 1);
  assert.equal(els.switchFile.hidden, false);

  els.switchFile.onclick();                  // user taps Switch to new file
  assert.notEqual(run('st.key'), key, 'the switch must take over the new key');
  assert.equal(run('st.mode'), 'c');
  assert.equal(run('st.count'), 1, 'the kept foreign droplet must start the new transfer');
  assert.equal(run('st.done'), false);
  assert.equal(run('foreign'), 0, 'the counter must reset on a switch');
  assert.equal(els.switchFile.hidden, true);
  assert.equal(els.result.childNodes.length, 0);
  assert.equal(els.prog.value, 0);

  await prepare('c', 'other file.bin', other);
  await drive('c', run('st.k'), rng, { injectBad: true });
  assert.equal(els.result.childNodes[0].className, 'good');
  const out = Buffer.from(await lastBlob.arrayBuffer());
  assert.equal(sha256(out), sha256(other), 'the switched-to file must arrive intact');
  console.log('ok  unfinished transfer ignores a foreign droplet; Switch to new file takes it over');
}

/* The 60 s idle boundary: 59 s and 60 s ignore the foreign file, 61 s takes over. */
async function testIdleTakeover() {
  const rng = makeRng(717);
  const orig = randomBytes(2500), other = randomBytes(3000);
  await prepare('2', 'old.bin', orig);
  const foreignTexts = [];
  await prepare('c', 'new.bin', other);
  for (const seed of [1, 2, 3]) foreignTexts.push(dropText(seed));
  await prepare('2', 'old.bin', orig);
  feed(dropText(1), 'qr'); feed(dropText(2), 'qr');
  const key = run('st.key'), t = run('st.last');

  nowMs = t + 59000; feed(foreignTexts[0], 'c');
  assert.equal(run('st.key'), key, '59 s idle must not switch');
  assert.equal(run('foreign'), 1);
  nowMs = t + 60000; feed(foreignTexts[1], 'c');
  assert.equal(run('st.key'), key, 'exactly 60 s idle must not switch (only more than 60 s)');
  assert.equal(run('foreign'), 2);
  assert.equal(els.switchFile.hidden, false);
  nowMs = t + 61000; feed(foreignTexts[2], 'c');
  assert.notEqual(run('st.key'), key, '61 s idle must let the foreign file take over');
  assert.equal(run('st.mode'), 'c');
  assert.equal(run('st.count'), 1);
  assert.equal(run('foreign'), 0);
  assert.equal(els.switchFile.hidden, true);

  await prepare('c', 'new.bin', other);
  await drive('c', run('st.k'), rng, { injectBad: false });
  assert.equal(els.result.childNodes[0].className, 'good');
  const out = Buffer.from(await lastBlob.arrayBuffer());
  assert.equal(sha256(out), sha256(other), 'the file that took over after idle must arrive intact');
  console.log('ok  idle takeover: 59 s and 60 s keep the current transfer, 61 s lets the new file take over');
}

/* Colour warning: shown when a colour cell is under 6 CSS pixels, hidden above. */
async function testColourCellWarning() {
  await prepare('c', 'warn.bin', randomBytes(1000));
  stageWidth = 400; run('advice()');
  assert.equal(els.colWarn.hidden, false, 'a 400 px stage must show the colour cell warning');
  assert.match(els.colWarn.textContent, /Colour cells are only about 5\.6 CSS pixels wide/);
  assert.match(els.colWarn.textContent, /needs a larger stage/);
  stageWidth = 700; run('advice()');
  assert.equal(els.colWarn.hidden, true, 'a 700 px stage must not show the warning');
  els.grid.value = '2'; run('advice()');
  assert.equal(els.colWarn.hidden, true, 'the QR grid must not show the colour warning');
  els.grid.value = 'c';
  stageWidth = 400;
  console.log('ok  colour cell warning shows under 6 CSS pixels and hides on a larger stage');
}

/* The sender hint and the saved estimate keep one value per mode. */
async function testPerModeCodes() {
  const savedQr = sandbox.localStorage.getItem('qrCodesPerBlock');
  const savedC = sandbox.localStorage.getItem('qrCodesPerBlock-colour');
  assert.ok(savedQr && savedC, 'each mode must save its own codes-per-block value');
  assert.equal(savedQr, run('cpb.qr').toFixed(2));
  assert.equal(savedC, run('cpb.c').toFixed(2));
  run('cpb.qr = 1.5; cpb.c = 3.2; cpbMeasured.qr = cpbMeasured.c = true;');
  els.grid.value = '2'; run('advice()');
  assert.match(els.maxSize.textContent, /1\.5 codes per block/);
  els.grid.value = 'c'; run('advice()');
  assert.match(els.maxSize.textContent, /3\.2 codes per block/);
  console.log(`ok  codes per block is kept per mode (QR ${savedQr}, colour ${savedC})`);
}

/* A new transfer that starts while the old finish() awaits the unzip must win. */
async function testFinishRace() {
  const rng = makeRng(555);
  const original = Buffer.concat([Buffer.from('A'.repeat(3000)), randomBytes(200)]);
  const old = await prepare('2', 'old file.txt', original);
  assert.equal(run('job.meta.c'), 1, 'the test file must be compressed, so finish() awaits');
  els.cam.textContent = 'Camera on';
  const used = new Set();
  const seedOf = () => {
    for (;;) { const s = 1 + Math.floor(rng() * old.k * 30); if (!used.has(s)) { used.add(s); return s; } }
  };
  let fed = 0;
  while (!stDone() && fed < old.k * 14) { feed(dropText(seedOf()), 'qr'); fed++; }
  assert.ok(stDone(), 'the old transfer must reach finish()');
  // finish() is now suspended in await gunz(). Start a new transfer right away.
  const next = await prepare('c', 'new file.txt', randomBytes(3000));
  feed(dropText(1), 'c');
  assert.equal(run('st.done'), false);
  assert.equal(els.result.childNodes.length, 0, 'the old finish must not write into the new transfer');
  assert.equal(els.cam.textContent, 'Camera on', 'the old finish must not stop the camera');
  await sleep(100);                             // let the old unzip settle
  assert.equal(run('st.done'), false, 'the old finish must not mark the new transfer done');
  assert.equal(run('st.bad'), 0);
  assert.equal(els.result.childNodes.length, 0, 'the old finish must not show a result for the new transfer');
  assert.equal(els.cam.textContent, 'Camera on', 'the old finish must not stop the camera after the await');
  await drive('c', next.k, rng, { injectBad: true });
  assert.equal(els.result.childNodes[0].className, 'good');
  const out = Buffer.from(await lastBlob.arrayBuffer());
  assert.equal(sha256(out), sha256(next.raw), 'the new file must arrive intact');
  console.log('ok  a new transfer during the old finish() keeps its own state, result and camera');
}

const qr = await testRoundTrip('2', 'QR');
console.log(`ok  QR grid: random droplets, 1 corrupted droplet, SHA-256 matches (${qr.fed} droplets, k=${qr.k})`);
const col = await testRoundTrip('c', 'colour');
console.log(`ok  colour grid: random droplets, 1 corrupted droplet, SHA-256 matches (${col.fed} droplets, k=${col.k})`);
await testPerModeCodes();
await testLongName();
await testFailedChecksumRecovery();
await testNewKeyResetsState();
await testForeignDuringTransfer();
await testSwitchButton();
await testIdleTakeover();
await testColourCellWarning();
await testFinishRace();
console.log('all tests passed');
