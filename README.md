# QR-file-transfer2

One-page app (`index.html`): sends a file as an animated QR code grid, or as the
test colour grid, and rebuilds it on a second device from the camera. No server
is involved in a transfer.

## Tests

    node test/roundtrip.mjs
    node test/render-decode.mjs

`test/roundtrip.mjs` needs Node 18 or newer and no npm packages. It runs the
real app script from `index.html` with a stub page, makes droplets, corrupts
one, decodes, and compares SHA-256 hashes. It also covers the per-droplet CRC,
the long/non-ASCII colour name, foreign droplets, the 60 s idle takeover, the
colour cell warning, the two failed-checksum cases, and recovery.

`test/render-decode.mjs` renders real frames (the app's own `drawCode` and
`drawColour` on Node canvases), turns each frame into a fake camera image with
one transform at a time (15° rotation, 2 px Gaussian blur, ±30% brightness,
1 px offset), and calls the app's real `scanFrame()` with a stub context whose
`getImageData()` returns those pixels. The app's `jsQR` global in this test is
the npm copy. It prints the pass rate per transform and the elapsed time. It
exits 0 unless the script itself throws; a failed transform is printed in the
table. It needs the dev packages first:

    npm install

The packages in `package.json` (`@napi-rs/canvas`, `jsqr`, `qrcode-generator`)
are for tests only. The app has no build step, loads its two libraries from
pinned CDNs with SRI, and does not use any of them.

## Render-and-decode results

Last run of `node test/render-decode.mjs` (about 82 s). File 1200 bytes
(k: QR 10, colour 5). Camera frames 640 x 640 and 1280 x 1280. The sender card
is centred in the guide box and scales with the frame: 500 px at 640 and
1000 px at 1280. For the 15° rotation the card is smaller, so the turned card
fits inside the guide box of that exact frame size: 445 px at 640 and 894 px
at 1280. Pass means the file arrived and the SHA-256 matched.

| Transform | 640 x 640 | 1280 x 1280 |
|---|---|---|
| plain | QR PASS (18 droplets, 15 frames), colour PASS (8, 8) | QR PASS (18, 15), colour PASS (8, 8) |
| rotate 15° | QR FAIL (7 droplets from 60 frames), colour PASS (8, 8) | QR FAIL (0 droplets from 60 frames), colour PASS (8, 8) |
| blur 2 px Gaussian | QR FAIL (0 droplets from 60 frames), colour PASS (8, 8) | QR PASS (18, 15), colour PASS (8, 8) |
| brightness +30% | QR PASS (18, 15), colour PASS (8, 8) | QR PASS (18, 15), colour PASS (8, 8) |
| brightness -30% | QR PASS (18, 15), colour PASS (8, 8) | QR PASS (18, 15), colour PASS (8, 8) |
| offset 1 px | QR PASS (18, 15), colour PASS (8, 8) | QR PASS (18, 15), colour PASS (8, 8) |

3 of 24 checks fail, all in the QR grid. The 2 px blur fails at 640 but passes
at 1280: the blur is a fixed 2 px, so it is milder for the bigger code modules.
The 15° rotation still fails at 1280, where it read no droplets from 60 frames.
The colour grid passed every transform at both camera sizes, so the cell-size
sweep did not run. These are results from the pixel test, not from a real
camera.

## Colour grid cell size

The colour grid has 48 x 48 cells in a 211-unit square frame. It needs one cell
to be at least 6 CSS pixels wide on the sender's screen. The sender computes
the cell width from the real laid-out stage width and shows a visible warning
when a cell is under 6 CSS pixels. It does not shrink the grid.

The screen estimate in `test/render-decode.mjs` uses the page CSS: on phones
(viewport 700 px or less) the send panel is one column, so the stage width is
the viewport width minus 38 px (body padding 8 px and card padding plus border
11 px a side), and the stage is also capped by `calc(100vh - 150px)`. Above
700 px the stage is the second column of the 1000 px-wide layout (230 px
column, 12 px gap), again capped by `calc(100vh - 150px)`. The colour canvas is
the stage width minus 8 px (stage padding 4 px a side), and one cell is
`3 / 211` of that canvas width. The area slider is 100%.

| Viewport (assumed height) | Stage width | Canvas width | One colour cell |
|---|---|---|---|
| 360 x 800 | 322 px | 314 px | 4.46 px, under 6 px: warning |
| 390 x 844 | 352 px | 344 px | 4.89 px, under 6 px: warning |
| 430 x 932 | 392 px | 384 px | 5.46 px, under 6 px: warning |
| 1280 x 800 | 650 px | 642 px | 9.13 px |

On the three phone widths the colour grid needs a larger stage on that device.
The stage width is an estimate from the CSS, not a measurement on a real
device; the sender's own warning uses the real laid-out stage width.

## Foreign droplets and checksum failures

While a transfer is in progress, a valid droplet with a different key is not
used and does not reset progress. The receiver counts it ("Foreign droplets
seen"), keeps the first one, and shows a "Switch to new file" button. The new
file takes over when the button is tapped or when the current transfer has had
no codes for more than 60 s. The counter resets on Clear, on a switch, and when
a transfer finishes; with no transfer active, or after a finished transfer, a
new key starts at once and nothing is counted as foreign. Droplets are checked
for their own CRC before the key check, so a corrupt foreign droplet is not
counted as foreign.

If the final checksum fails and no bad droplets were discarded, every droplet
passed its CRC, so the message blames the sender:
"All codes read correctly, but the file did not match its checksum. The sender
may have a bug. Try sending again." Only "Start again" is offered. "Keep
scanning" is offered only when some droplets were discarded as bad.

## Dependencies (CDN, pinned with SRI)

- `qrcode-generator` 1.4.4 (cdnjs, MIT). Maintained: the project still
  releases (2.0.4, 2025). 1.4.4 is older, so a later update is worth a look.
- `jsQR` 1.4.0 (jsDelivr, Apache-2.0). Unmaintained: no release since April 2021.
  Its open bug for QR version 23 does not touch this app (the codes here stay
  below version 23). Suggested replacement: `zxing-wasm` (active, WebAssembly)
  or the browser's native `BarcodeDetector` where it exists.

Scanning still runs on the main thread. Moving it to a Web Worker and using
`BarcodeDetector` were considered but not added, because this change could not
be checked with a real camera here.

## Changes to the transfer format

Each droplet starts with `LT2` instead of `LT1` and carries its own CRC32
(`LT2|seed|k|bs|len|compressed|file-crc|name|data-crc|base64`). The `LT1`
format is not read any more. The wire format did not change in this round.
