// Squeeze screenshots into the smallest PNG (make.fun png-squeeze-01-run-20261127).
// Node 22, stdlib only, deterministic. Reads /input/<id>/image.png (1280x720 RGBA),
// writes /output/<id>/image.png losslessly.
// Strategy: pick the best colour type per instance (palette / grey / grey+alpha / RGB / RGBA),
// then pick PNG row filters per 90-row band (best of the 5 fixed filters, ranked by a
// level-6 deflate, which ranks the same as level 9) and also as one whole-image filter,
// deflate the better of the two at zlib level 9 and keep the smallest output. All work
// is fixed, never clock-based.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { inflateSync, deflateSync, constants } from 'node:zlib';

const W = 1280;
const H = 720;
// The harness mounts the input/output trees here; in the sandbox they are /input
// and /output, and the process driver passes the same mounts as these variables.
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const IDS = ['i001', 'i002', 'i003', 'i004', 'i005', 'i006', 'i007', 'i008'];
const BAND_ROWS = 90;

// ---- PNG helpers (CRC-32, chunk assembly) ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(b, s, e) {
  let c = -1;
  for (let i = s; i < e; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  const v = new DataView(out.buffer);
  let at = 8;
  for (const [type, data] of chunks) {
    v.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    v.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdr(ct) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, W);
  v.setUint32(4, H);
  d[8] = 8;
  d[9] = ct;
  return d;
}

// ---- Decode the stored RGBA input PNG ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let at = 8;
  const idat = [];
  while (at < buf.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(buf[at + 4], buf[at + 5], buf[at + 6], buf[at + 7]);
    const data = buf.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = W * 4;
  const rgba = new Uint8Array(H * stride);
  for (let y = 0; y < H; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) rgba.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++)
        rgba[o + i] = raw[src + i] + (((i >= 4 ? rgba[o + i - 4] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0;
        const b = y > 0 ? rgba[p + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[p + i - 4] : 0;
        rgba[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  return rgba;
}

// ---- Filter all 5 types in one pass; returns 5 raw buffers (filter byte + rows). ----
function filterAll(samples, bpp) {
  const stride = W * bpp;
  const rowLen = stride + 1;
  const raws = [];
  for (let t = 0; t < 5; t++) raws.push(new Uint8Array(H * rowLen));
  const o0 = raws[0], o1 = raws[1], o2 = raws[2], o3 = raws[3], o4 = raws[4];
  for (let y = 0; y < H; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const base = y * rowLen;
    o0[base] = 0; o1[base] = 1; o2[base] = 2; o3[base] = 3; o4[base] = 4;
    const b0 = base + 1, b1 = base + 1, b2 = base + 1, b3 = base + 1, b4 = base + 1;
    for (let i = 0; i < stride; i++) {
      const c = cur[i];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const u = prev ? prev[i] : 0;
      const ul = prev && i >= bpp ? prev[i - bpp] : 0;
      o0[b0 + i] = c;
      o1[b1 + i] = c - a;
      o2[b2 + i] = c - u;
      o3[b3 + i] = c - ((a + u) >> 1);
      o4[b4 + i] = c - paeth(a, u, ul);
    }
  }
  return raws;
}

function deflateLevel(raw, level) {
  return deflateSync(raw, { level, memLevel: 9 });
}

// Encode one instance's RGBA pixels into a PNG buffer.
function encode(rgba) {
  const n = W * H;
  let grey = true;
  let opaque = true;
  const map = new Map();
  let distinct = 0;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (distinct <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!map.has(key)) {
        map.set(key, distinct);
        distinct++;
      }
    }
  }

  let samples;
  let bpp;
  let colourType;
  let palette = null;
  let trns = null;
  if (distinct <= 256 && !grey) {
    // Palette (colour type 3). Order: first appearance.
    const entries = [...map.keys()];
    palette = new Uint8Array(entries.length * 3);
    trns = new Uint8Array(entries.length);
    let needTrns = false;
    for (let e = 0; e < entries.length; e++) {
      const k = entries[e];
      palette[e * 3] = k >>> 24;
      palette[e * 3 + 1] = (k >>> 16) & 255;
      palette[e * 3 + 2] = (k >>> 8) & 255;
      trns[e] = k & 255;
      if ((k & 255) !== 255) needTrns = true;
    }
    if (!needTrns) trns = null;
    samples = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const k = (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
      samples[i] = map.get(k);
    }
    bpp = 1;
    colourType = 3;
  } else if (grey) {
    if (opaque) {
      samples = new Uint8Array(n);
      for (let i = 0; i < n; i++) samples[i] = rgba[i * 4];
      bpp = 1;
      colourType = 0;
    } else {
      samples = new Uint8Array(n * 2);
      for (let i = 0; i < n; i++) {
        samples[i * 2] = rgba[i * 4];
        samples[i * 2 + 1] = rgba[i * 4 + 3];
      }
      bpp = 2;
      colourType = 4;
    }
  } else if (opaque) {
    samples = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      samples[i * 3] = rgba[i * 4];
      samples[i * 3 + 1] = rgba[i * 4 + 1];
      samples[i * 3 + 2] = rgba[i * 4 + 2];
    }
    bpp = 3;
    colourType = 2;
  } else {
    samples = rgba;
    bpp = 4;
    colourType = 6;
  }

  const raws = filterAll(samples, bpp);
  const rowLen = W * bpp + 1;

  // Candidate A: one fixed filter for the whole image (ranked by level-6 deflate,
  // which ranks the same as level 9 here; level 1 mis-ranks).
  let bestWhole = 0;
  let bestWholeSize = Infinity;
  for (let t = 0; t < 5; t++) {
    const s = deflateLevel(raws[t], 6).length;
    if (s < bestWholeSize) {
      bestWholeSize = s;
      bestWhole = t;
    }
  }

  // Candidate B: best fixed filter per 90-row band (ranked by level-6 deflate).
  const banded = new Uint8Array(H * rowLen);
  const nbands = Math.ceil(H / BAND_ROWS);
  for (let b = 0; b < nbands; b++) {
    const y0 = b * BAND_ROWS;
    const y1 = Math.min(H, y0 + BAND_ROWS);
    const from = y0 * rowLen;
    const to = y1 * rowLen;
    let bestT = 0;
    let bestS = Infinity;
    for (let t = 0; t < 5; t++) {
      const s = deflateLevel(raws[t].subarray(from, to), 6).length;
      if (s < bestS) {
        bestS = s;
        bestT = t;
      }
    }
    banded.set(raws[bestT].subarray(from, to), from);
  }

  // Final: level-9 deflate of both candidates, each under the default strategy and
  // the filtered strategy (filtered data sometimes wins); keep the smallest.
  let bestIdat = null;
  for (const cand of [raws[bestWhole], banded]) {
    const d = deflateSync(cand, { level: 9, memLevel: 9 });
    if (bestIdat === null || d.length < bestIdat.length) bestIdat = d;
    const dFilt = deflateSync(cand, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED });
    if (dFilt.length < bestIdat.length) bestIdat = dFilt;
  }

  const chunks = [['IHDR', ihdr(colourType)]];
  if (palette !== null) chunks.push(['PLTE', palette]);
  if (trns !== null) chunks.push(['tRNS', trns]);
  chunks.push(['IDAT', bestIdat], ['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

for (const id of IDS) {
  const buf = readFileSync(INPUT_DIR + '/' + id + '/image.png');
  const rgba = decodePng(new Uint8Array(buf));
  const out = encode(rgba);
  mkdirSync(OUTPUT_DIR + '/' + id, { recursive: true });
  writeFileSync(OUTPUT_DIR + '/' + id + '/image.png', out);
}
