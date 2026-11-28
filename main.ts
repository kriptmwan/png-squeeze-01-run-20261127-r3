// PNG Squeeze — lossless PNG minimiser for make.fun (round 3).
// Fresh implementation. Strategy: colour-type reduction (palette / grey /
// grey+alpha / RGB / RGBA, plus tRNS-key for binary-alpha images), per-row
// filter plans chosen by real deflate cost (fixed, per-row level-1 cost,
// MSAD, and a window-cost adaptive plan), full zlib level-9 candidates
// kept smallest, then a small re-deflate sweep on the winning stream.
// Deterministic by construction: fixed work, no clock, no randomness,
// total-order tie-breaks everywhere. Node built-ins only.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, deflateRawSync, inflateSync, constants as zc } from 'node:zlib';

const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// ---- CRC-32 (PNG) ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---- PNG decode (bit depth 8, non-interlaced, types 0/2/3/4/6) ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8 || SIG.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (len !== 13) throw new Error('bad IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { w: dv.getUint32(0), h: dv.getUint32(4), depth: data[8], ct: data[9], interlace: data[12] };
      if (header.depth !== 8) throw new Error('bit depth != 8');
      if (!(header.ct in CHANS)) throw new Error('colour type ' + header.ct);
      if (header.interlace !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended || !header || idat.length === 0) throw new Error('incomplete PNG');
  const { w, h, ct } = header;
  const bpp = CHANS[ct];
  const stride = w * bpp;
  const expected = h * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflate length ' + raw.length + ' != ' + expected);
  const samples = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('filter ' + ft);
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = w * h;
  const rgba = new Uint8Array(n * 4);
  if (ct === 6) {
    rgba.set(samples);
  } else if (ct === 2) {
    const key = trns ? (trns[1] << 16) | (trns[3] << 8) | trns[5] : -1;
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns ? trns[1] : -1;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index ' + e);
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { rgba, w, h };
}

// ---- PNG encode ----
function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = 8;
  for (const [type, d] of chunks) {
    v.setUint32(at, d.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(d, at + 8);
    v.setUint32(at + 8 + d.length, crc32(out, at + 4, at + 8 + d.length));
    at += 12 + d.length;
  }
  return out;
}
function ihdrOf(w, h, ct) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, w);
  new DataView(d.buffer).setUint32(4, h);
  d[8] = 8; d[9] = ct;
  return d;
}

// ---- Filtering ----
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (prev === null ? 0 : prev[i])) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1)) & 0xff;
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paeth(a, b, c)) & 0xff;
    }
  }
}
function filterImage(samples, w, h, bpp, plan) {
  const stride = w * bpp;
  const raw = new Uint8Array(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    raw[y * (stride + 1)] = plan[y];
    filterRow(plan[y], cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
  }
  return raw;
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function fixedPlan(h, f) { const p = new Uint8Array(h); p.fill(f); return p; }

// Per-row filter by level-1 deflate cost of the single row.
function costPlan(samples, w, h, bpp) {
  const stride = w * bpp;
  const plan = new Uint8Array(h);
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let best = Infinity, bt = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const c = deflateRawSync(trial[t], { level: 1 }).length;
      if (c < best) { best = c; bt = t; }
    }
    plan[y] = bt;
  }
  return plan;
}
// Per-row filter by minimum signed-absolute-sum of filtered bytes.
function msadPlan(samples, w, h, bpp) {
  const stride = w * bpp;
  const plan = new Uint8Array(h);
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let best = Infinity, bt = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const c = signedSum(trial[t]);
      if (c < best) { best = c; bt = t; }
    }
    plan[y] = bt;
  }
  return plan;
}
// Window-cost adaptive plan (Gate 1, option C): every 4th row, pick the
// filter minimising the level-6 deflate size of the 8-row window around it,
// with the other rows at the provisional (MSAD) plan. Skipped rows take the
// winner of the nearest evaluated row above. Fixed work, deterministic.
function windowPlan(samples, w, h, bpp, prov) {
  const stride = w * bpp;
  const plan = new Uint8Array(h);
  const winRows = 8, half = 4;
  const win = new Uint8Array(winRows * (stride + 1));
  const rowAt = (y) => samples.subarray(y * stride, (y + 1) * stride);
  const prevAt = (y) => y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
  for (let r = 0; r < h; r += 4) {
    const y0 = Math.max(0, r - half), y1 = Math.min(h, r + half);
    const rows = y1 - y0;
    for (let y = y0; y < y1; y++) {
      const o = (y - y0) * (stride + 1);
      win[o] = prov[y];
      filterRow(prov[y], rowAt(y), prevAt(y), bpp, win.subarray(o + 1, o + 1 + stride));
    }
    let bestF = prov[r], bestLen = Infinity;
    const ro = (r - y0) * (stride + 1);
    for (let f = 0; f < 5; f++) {
      win[ro] = f;
      filterRow(f, rowAt(r), prevAt(r), bpp, win.subarray(ro + 1, ro + 1 + stride));
      const len = deflateRawSync(win.subarray(0, rows * (stride + 1)), { level: 6 }).length;
      if (len < bestLen) { bestLen = len; bestF = f; }
    }
    plan[r] = bestF;
  }
  let last = plan[0];
  for (let r = 0; r < h; r++) {
    if (r % 4 === 0) last = plan[r];
    else plan[r] = last;
  }
  return plan;
}

// ---- Forms ----
function overhead(form) {
  let o = 8 + 25 + 12 + 12; // sig + IHDR + IDAT + IEND
  if (form.plte) o += 12 + form.plte.length;
  if (form.trns) o += 12 + form.trns.length;
  return o;
}
function assemble(form, comp) {
  const chunks = [['IHDR', ihdrOf(form.w, form.h, form.ct)]];
  if (form.plte) chunks.push(['PLTE', form.plte]);
  if (form.trns) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', comp]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Evaluate one form: build the filter plans, full-deflate each plan at
// level 9 under DEFAULT and FILTERED strategies, keep the smallest PNG.
// Then a small re-deflate sweep on the winning filtered stream. Returns
// { png, size, planName, strategy }.
function evaluateForm(form, fixed0) {
  const { samples, w, h, bpp } = form;
  const plans = [
    ['fixed0', fixedPlan(h, 0)],
    ['fixed4', fixedPlan(h, 4)],
    ['cost', costPlan(samples, w, h, bpp)],
    ['msad', msadPlan(samples, w, h, bpp)],
  ];
  plans.push(['window', windowPlan(samples, w, h, bpp, plans[3][1])]);
  let best = null;
  const consider = (filtered, planName, strategy, comp) => {
    const size = overhead(form) + comp.length;
    if (best === null || size < best.size) best = { filtered, planName, strategy, comp, size };
  };
  // Fixed-0 candidate reuses the prune deflate (already computed by caller).
  consider(fixed0.filtered, 'fixed0', zc.Z_DEFAULT_STRATEGY, fixed0.comp);
  consider(fixed0.filtered, 'fixed0', zc.Z_FILTERED, deflateSync(fixed0.filtered, { level: 9, strategy: zc.Z_FILTERED }));
  // Runtime trim (measured on the practice set): the msad plan and the
  // window plan never win a full-deflate candidate, and their FILTERED
  // variants never win anywhere — dropping just those two filtered
  // deflates saves ~2-4 s with no score change on practice. The
  // DEFAULT variants stay as scored-redraw hedges.
  const skipFiltered = new Set(['msad', 'window']);
  for (let i = 1; i < plans.length; i++) {
    const filtered = filterImage(samples, w, h, bpp, plans[i][1]);
    consider(filtered, plans[i][0], zc.Z_DEFAULT_STRATEGY, deflateSync(filtered, { level: 9 }));
    if (!skipFiltered.has(plans[i][0])) {
      consider(filtered, plans[i][0], zc.Z_FILTERED, deflateSync(filtered, { level: 9, strategy: zc.Z_FILTERED }));
    }
  }
  // Re-deflate sweep on the winning filtered stream. MEASURED (/tmp
  // wide sweep, 405 combos per image on the practice set): the best
  // cell is always level 8/9, memLevel 5/6, strategy DEFAULT/FILTERED —
  // smaller memLevel beats memLevel 9 by 187-903 B per image. The
  // Z_FIXED / Z_HUFFMAN_ONLY / Z_RLE / level-6 cells never win; dropped.
  const extra = [];
  for (const level of [8, 9]) {
    for (const memLevel of [5, 6]) {
      for (const strategy of [zc.Z_DEFAULT_STRATEGY, zc.Z_FILTERED]) {
        extra.push({ level, memLevel, strategy });
      }
    }
  }
  for (const opts of extra) {
    const comp = deflateSync(best.filtered, opts);
    const size = overhead(form) + comp.length;
    if (size < best.size) best = { filtered: best.filtered, planName: best.planName, strategy: opts.strategy, comp, size };
  }
  return { png: assemble(form, best.comp), size: best.size, planName: best.planName, strategy: best.strategy };
}

// ---- Analysis + form building ----
function analyse(rgba, w, h) {
  const n = w * h;
  let allGrey = true, allOpaque = true, hasPartial = false;
  let firstTransRgb = -1, transRgbKinds = 0, transRgbBad = false;
  let firstTransGrey = -1, transGreyKinds = 0, transGreyBad = false;
  const uniq = new Map(); // rgba key -> {count, first}
  let over256 = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) {
      allOpaque = false;
      if (a !== 0) hasPartial = true;
    }
    if (a === 0) {
      const rgb = (r << 16) | (g << 8) | b;
      if (firstTransRgb === -1) { firstTransRgb = rgb; transRgbKinds = 1; }
      else if (rgb !== firstTransRgb) transRgbKinds = 2;
      if (allGrey) {
        if (firstTransGrey === -1) { firstTransGrey = r; transGreyKinds = 1; }
        else if (r !== firstTransGrey) transGreyKinds = 2;
      }
    }
    if (!over256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      const e = uniq.get(key);
      if (e) e.count++;
      else if (uniq.size < 256) uniq.set(key, { count: 1, first: i, r, g, b, a });
      else over256 = true;
    }
  }
  // tRNS-key validity: binary alpha, exactly one transparent RGB, and no
  // opaque pixel shares that RGB (second pass over the pixels).
  let keyRgb = -1, keyGrey = -1;
  if (!hasPartial && transRgbKinds === 1) {
    let bad = false;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const rgb = (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (rgb === firstTransRgb && rgba[d + 3] !== 0) { bad = true; break; }
    }
    if (!bad) keyRgb = firstTransRgb;
  }
  if (!hasPartial && allGrey && transGreyKinds === 1) {
    let bad = false;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      if (rgba[d] === firstTransGrey && rgba[d + 3] !== 0) { bad = true; break; }
    }
    if (!bad) keyGrey = firstTransGrey;
  }
  return { allGrey, allOpaque, hasPartial, over256, uniq, keyRgb, keyGrey };
}

function buildForms(rgba, w, h) {
  const n = w * h;
  const a = analyse(rgba, w, h);
  const forms = [];
  // Palette forms (only when the image is not all-grey: a grey image is
  // already 1 byte/px as type 0, and palette indices would scramble the
  // neighbourhood). Keyed by full RGBA tuple; tRNS array carries alpha.
  if (!a.over256 && !a.allGrey) {
    const entries = [...a.uniq.values()]; // first-occurrence order
    const firstId = new Uint8Array(n);
    const keyToFirst = new Map();
    entries.forEach((e, idx) => keyToFirst.set((e.r << 24) | (e.g << 16) | (e.b << 8) | e.a, idx));
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      firstId[i] = keyToFirst.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
    }
    const orderings = [];
    orderings.push({ name: 'pal-first', perm: entries.map((_, i) => i) });
    orderings.push({ name: 'pal-freq', perm: entries.map((_, i) => i).sort((x, y) => entries[y].count - entries[x].count || entries[x].first - entries[y].first) });
    orderings.push({ name: 'pal-lum', perm: entries.map((_, i) => i).sort((x, y) => {
      const lx = 0.299 * entries[x].r + 0.587 * entries[x].g + 0.114 * entries[x].b;
      const ly = 0.299 * entries[y].r + 0.587 * entries[y].g + 0.114 * entries[y].b;
      return lx - ly || entries[x].first - entries[y].first;
    }) });
    // Greedy nearest neighbour in RGB, seeded at the most frequent entry.
    {
      const used = new Uint8Array(entries.length);
      const perm = [];
      let cur = orderings[1].perm[0];
      for (let k = 0; k < entries.length; k++) {
        perm.push(cur); used[cur] = 1;
        if (k === entries.length - 1) break;
        let bestJ = -1, bestD = Infinity;
        for (let j = 0; j < entries.length; j++) {
          if (used[j]) continue;
          const dr = entries[cur].r - entries[j].r, dg = entries[cur].g - entries[j].g, db = entries[cur].b - entries[j].b;
          const dd = dr * dr + dg * dg + db * db;
          if (dd < bestD || (dd === bestD && entries[j].first < entries[bestJ].first)) { bestD = dd; bestJ = j; }
        }
        cur = bestJ;
      }
      orderings.push({ name: 'pal-nn', perm });
    }
    for (const o of orderings) {
      const m = entries.length;
      const plte = new Uint8Array(m * 3);
      const trnsFull = new Uint8Array(m);
      const newId = new Uint8Array(m);
      let anyTrans = false;
      o.perm.forEach((oldIdx, pos) => {
        newId[oldIdx] = pos;
        const e = entries[oldIdx];
        plte[pos * 3] = e.r; plte[pos * 3 + 1] = e.g; plte[pos * 3 + 2] = e.b;
        trnsFull[pos] = e.a;
        if (e.a !== 255) anyTrans = true;
      });
      let trns = null;
      if (anyTrans) {
        let tlen = m;
        while (tlen > 0 && trnsFull[tlen - 1] === 255) tlen--;
        trns = trnsFull.subarray(0, tlen);
      }
      const samples = new Uint8Array(n);
      for (let i = 0; i < n; i++) samples[i] = newId[firstId[i]];
      forms.push({ name: o.name, ct: 3, bpp: 1, w, h, samples, plte, trns });
    }
  }
  if (a.allGrey) {
    const grey = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) grey[i] = rgba[d];
    if (a.allOpaque) forms.push({ name: 'grey', ct: 0, bpp: 1, w, h, samples: grey, plte: null, trns: null });
    if (a.keyGrey >= 0) {
      const trns = new Uint8Array([0, a.keyGrey]);
      forms.push({ name: 'grey-key', ct: 0, bpp: 1, w, h, samples: grey, plte: null, trns });
    }
    if (!a.allOpaque) {
      const ga = new Uint8Array(n * 2);
      for (let i = 0, d = 0; i < n; i++, d += 4) { ga[i * 2] = rgba[d]; ga[i * 2 + 1] = rgba[d + 3]; }
      forms.push({ name: 'grey-alpha', ct: 4, bpp: 2, w, h, samples: ga, plte: null, trns: null });
    }
  } else {
    if (a.allOpaque) {
      const rgb = new Uint8Array(n * 3);
      for (let i = 0, d = 0; i < n; i++, d += 4) { rgb[i * 3] = rgba[d]; rgb[i * 3 + 1] = rgba[d + 1]; rgb[i * 3 + 2] = rgba[d + 2]; }
      forms.push({ name: 'rgb', ct: 2, bpp: 3, w, h, samples: rgb, plte: null, trns: null });
    }
    if (a.keyRgb >= 0) {
      const rgb = new Uint8Array(n * 3);
      for (let i = 0, d = 0; i < n; i++, d += 4) { rgb[i * 3] = rgba[d]; rgb[i * 3 + 1] = rgba[d + 1]; rgb[i * 3 + 2] = rgba[d + 2]; }
      const trns = new Uint8Array([0, (a.keyRgb >> 16) & 0xff, 0, (a.keyRgb >> 8) & 0xff, 0, a.keyRgb & 0xff]);
      forms.push({ name: 'rgb-key', ct: 2, bpp: 3, w, h, samples: rgb, plte: null, trns });
    }
  }
  forms.push({ name: 'rgba', ct: 6, bpp: 4, w, h, samples: rgba, plte: null, trns: null });
  return forms;
}

// Prune each form with a fixed-0 / level-9 deflate, then run the full
// candidate sweep on the best form plus any form within 10% of it
// (at most 2 forms). Returns the smallest PNG bytes.
function processImage(rgba, w, h) {
  const forms = buildForms(rgba, w, h);
  const pruned = forms.map((form) => {
    const filtered = filterImage(form.samples, w, h, form.bpp, fixedPlan(h, 0));
    const comp = deflateSync(filtered, { level: 9 });
    return { form, filtered, comp, size: overhead(form) + comp.length };
  });
  pruned.sort((x, y) => x.size - y.size || (x.form.name < y.form.name ? -1 : 1));
  const best = pruned[0];
  const second = pruned.length > 1 && pruned[1].size <= best.size * 1.10 ? pruned[1] : null;
  let winner = evaluateForm(best.form, best);
  let winName = best.form.name;
  if (second) {
    const alt = evaluateForm(second.form, second);
    if (alt.size < winner.size) { winner = alt; winName = second.form.name; }
  }
  return { png: winner.png, size: winner.size, form: winName, plan: winner.planName, strategy: winner.strategy };
}

// Fallback: a stored (level-0) RGBA PNG is always valid and exact.
function fallbackPng(rgba, w, h) {
  const filtered = filterImage(rgba, w, h, 4, fixedPlan(h, 0));
  const comp = deflateSync(filtered, { level: 0 });
  return assemble({ ct: 6, w, h, plte: null, trns: null }, comp);
}

const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(IN).sort()) {
  let file;
  try { file = readFileSync(join(IN, id, 'image.png')); } catch { continue; }
  const { rgba, w, h } = decodePng(new Uint8Array(file));
  let png;
  try {
    png = processImage(rgba, w, h).png;
  } catch {
    png = fallbackPng(rgba, w, h);
  }
  mkdirSync(join(OUT, id), { recursive: true });
  writeFileSync(join(OUT, id, 'image.png'), png);
}
