# QR-file-transfer2

One-page app (`index.html`): sends a file as an animated QR code grid, or as the
test colour grid, and rebuilds it on a second device from the camera. No server
is involved in a transfer.

## Test

    node test/roundtrip.mjs

The script runs the real app script from `index.html` with a stub page, makes
droplets, corrupts one, decodes, and compares SHA-256 hashes. It needs Node 18
or newer and no npm packages.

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

Each droplet now starts with `LT2` instead of `LT1` and carries its own CRC32
(`LT2|seed|k|bs|len|compressed|file-crc|name|data-crc|base64`). The `LT1`
format is not read any more.
