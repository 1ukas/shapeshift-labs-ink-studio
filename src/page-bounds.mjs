import { SPLAT_WORDS, decodeAlpha, decodeBasis, decodeScales, isTileWord } from './splat-record.mjs';

export const CULL_MARGIN = 1.15;
export const CULL_EXTENT_SIGMAS = 3;
export const TEXTURE_ROW = 512;
export const CHUNK = 64;
export const CHUNK_FIELDS = 13;
const CHUNK_EXTENT = 7;
const CHUNK_SIGMA = 10;
export const CHUNKS_PER_ROW = TEXTURE_ROW / CHUNK;
export const PAGE_FIELDS = 18;
export const PAGE_KINDS = 8;
export const PAGE_KINDS_OPAQUE = 6;
const PAGE_BOX = 9;
const PAGE_SIGMA = 15;
export const PAGE_OUTSIDE = 0;
const PAGE_STRADDLING = 1;
export const PAGE_INSIDE = 2;

export function needsAlphaBlend(kraw) {
  if (kraw % 1 !== 0) return true;
  const kind = (kraw | 0) & 15;
  return kind === 1 || kind === 2 || kind === 3 || kind === 7 || kind === 15;
}

export function isSoftStyle(styles, i, coverageStride, softMode) {
  return Math.floor(styles[i * 4] / coverageStride) - 1 === softMode;
}

const tmpBasis = new Float32Array(9);
const tmpScales = new Float32Array(3);
const f32Views = new WeakMap();
function f32Of(data) {
  let view = f32Views.get(data);
  if (!view) {
    view = new Float32Array(data.buffer, data.byteOffset, data.length);
    f32Views.set(data, view);
  }
  return view;
}

function chunkBounds(data, chunk, bounds, radii, styles, coverageStride, softMode) {
  const isPacked = data instanceof Uint32Array;
  const stride = isPacked ? SPLAT_WORDS : 16;
  const f32 = isPacked ? f32Of(data) : data;
  const start = chunk * CHUNK, end = Math.min(start + CHUNK, Math.floor(data.length / stride));
  let lx = Infinity, ly = Infinity, lz = Infinity, hx = -Infinity, hy = -Infinity, hz = -Infinity, xx = 0, yy = 0, zz = 0, trace = 0, live = false, trans = 0, opaque = 0;
  for (let i = start, o = start * stride; i < end; i++, o += stride) {
    let alpha, t, cxx, cyy, czz, alphaBlend;
    if (isPacked) {
      const w6 = data[o + 6], w7 = data[o + 7];
      alpha = decodeAlpha(w6, w7);
      decodeScales(data[o + 4], data[o + 5], tmpScales);
      const div = isTileWord(w7) ? 3 : 1;
      const s0 = tmpScales[0] * tmpScales[0] / div;
      const s1 = tmpScales[1] * tmpScales[1] / div;
      const s2 = tmpScales[2] * tmpScales[2] / div;
      t = s0 + s1 + s2;
      if (radii) radii[i] = t > 0 ? Math.sqrt(t) : 0;
      if (!(alpha > 0)) continue;
      decodeBasis(data[o + 3], data[o + 4], tmpBasis);
      cxx = s0 * tmpBasis[0] * tmpBasis[0] + s1 * tmpBasis[3] * tmpBasis[3] + s2 * tmpBasis[6] * tmpBasis[6];
      cyy = s0 * tmpBasis[1] * tmpBasis[1] + s1 * tmpBasis[4] * tmpBasis[4] + s2 * tmpBasis[7] * tmpBasis[7];
      czz = s0 * tmpBasis[2] * tmpBasis[2] + s1 * tmpBasis[5] * tmpBasis[5] + s2 * tmpBasis[8] * tmpBasis[8];
      alphaBlend = (w7 & 255) < 255;
    } else {
      alpha = data[o + 3];
      cxx = data[o + 4]; cyy = data[o + 8]; czz = data[o + 10];
      t = cxx + cyy + czz;
      if (radii) radii[i] = t > 0 ? Math.sqrt(t) : 0;
      if (!(alpha > 0)) continue;
      alphaBlend = needsAlphaBlend(data[o + 11]);
    }
    live = true;
    if (alpha < 1 || alphaBlend || styles && isSoftStyle(styles, i, coverageStride, softMode)) trans = 1;
    else opaque = 1;
    const x = f32[o], y = f32[o + 1], z = f32[o + 2];
    if (x < lx) lx = x; if (x > hx) hx = x;
    if (y < ly) ly = y; if (y > hy) hy = y;
    if (z < lz) lz = z; if (z > hz) hz = z;
    if (cxx > xx) xx = cxx;
    if (cyy > yy) yy = cyy;
    if (czz > zz) zz = czz;
    if (t > trace) trace = t;
  }
  const b = chunk * CHUNK_FIELDS;
  if (!live) {
    bounds.fill(0, b, b + CHUNK_FIELDS);
    bounds[b + 4] = -1;
    return;
  }
  bounds[b] = (lx + hx) / 2;
  bounds[b + 1] = (ly + hy) / 2;
  bounds[b + 2] = (lz + hz) / 2;
  bounds[b + 3] = Math.hypot(hx - lx, hy - ly, hz - lz) / 2;
  bounds[b + 4] = Math.sqrt(trace);
  bounds[b + 5] = trans;
  bounds[b + 6] = opaque;
  bounds[b + CHUNK_EXTENT] = (hx - lx) / 2;
  bounds[b + CHUNK_EXTENT + 1] = (hy - ly) / 2;
  bounds[b + CHUNK_EXTENT + 2] = (hz - lz) / 2;
  bounds[b + CHUNK_SIGMA] = Math.sqrt(xx);
  bounds[b + CHUNK_SIGMA + 1] = Math.sqrt(yy);
  bounds[b + CHUNK_SIGMA + 2] = Math.sqrt(zz);
}

function pageBounds(bounds, pages, row, chunks) {
  const first = row * CHUNKS_PER_ROW, last = Math.min(first + CHUNKS_PER_ROW, chunks), p = row * PAGE_FIELDS;
  let lx = Infinity, ly = Infinity, lz = Infinity, hx = -Infinity, hy = -Infinity, hz = -Infinity, half = 0, trace = -1;
  pages.fill(0, p + PAGE_BOX, p + PAGE_FIELDS);
  let hasTrans = 0, hasOpaque = 0, allLiveOpaque = 1;
  for (let b = first * CHUNK_FIELDS, end = last * CHUNK_FIELDS; b < end; b += CHUNK_FIELDS) {
    if (bounds[b + 4] < 0) { allLiveOpaque = 0; continue; }
    if (bounds[b + 5]) hasTrans = 1;
    if (bounds[b + 6]) hasOpaque = 1;
    else allLiveOpaque = 0;
    const x = bounds[b], y = bounds[b + 1], z = bounds[b + 2];
    if (x < lx) lx = x; if (x > hx) hx = x;
    if (y < ly) ly = y; if (y > hy) hy = y;
    if (z < lz) lz = z; if (z > hz) hz = z;
    if (bounds[b + 3] > half) half = bounds[b + 3];
    if (bounds[b + 4] > trace) trace = bounds[b + 4];
  }
  pages[p + 7] = trace;
  pages[p + PAGE_KINDS] = hasTrans | (hasOpaque << 1) | (allLiveOpaque << 2);
  if (trace < 0) return;
  for (let axis = 0; axis < 3; axis++) {
    let lo = Infinity, hi = -Infinity, sigma = 0;
    for (let b = first * CHUNK_FIELDS, end = last * CHUNK_FIELDS; b < end; b += CHUNK_FIELDS) {
      if (bounds[b + 4] < 0) continue;
      lo = Math.min(lo, bounds[b + axis] - bounds[b + CHUNK_EXTENT + axis]);
      hi = Math.max(hi, bounds[b + axis] + bounds[b + CHUNK_EXTENT + axis]);
      sigma = Math.max(sigma, bounds[b + CHUNK_SIGMA + axis]);
    }
    pages[p + PAGE_BOX + axis] = lo;
    pages[p + PAGE_BOX + 3 + axis] = hi;
    pages[p + PAGE_SIGMA + axis] = sigma;
  }
  // Pad so floating-point rounding never lets a page test reject a chunk its own test would keep.
  const pad = 1e-6 * (1 + Math.max(-lx, hx, -ly, hy, -lz, hz, half));
  pages[p] = lx; pages[p + 1] = ly; pages[p + 2] = lz;
  pages[p + 3] = hx; pages[p + 4] = hy; pages[p + 5] = hz;
  pages[p + 6] = half + pad;
}

export function acceptsPage(accept, pages, p, reach, margin, row) {
  const box = p + PAGE_BOX, sigma = p + PAGE_SIGMA;
  const ex = reach * pages[sigma] + margin, ey = reach * pages[sigma + 1] + margin, ez = reach * pages[sigma + 2] + margin;
  return accept(pages[box] - ex, pages[box + 1] - ey, pages[box + 2] - ez, pages[box + 3] + ex, pages[box + 4] + ey, pages[box + 5] + ez, row);
}

export function acceptsChunk(accept, bounds, b, reach, margin, row) {
  const extent = b + CHUNK_EXTENT, sigma = b + CHUNK_SIGMA, x = bounds[b], y = bounds[b + 1], z = bounds[b + 2];
  const ex = bounds[extent] + reach * bounds[sigma] + margin;
  const ey = bounds[extent + 1] + reach * bounds[sigma + 1] + margin;
  const ez = bounds[extent + 2] + reach * bounds[sigma + 2] + margin;
  return accept(x - ex, y - ey, z - ez, x + ex, y + ey, z + ez, row);
}

export function refreshRow(cache, data, row, chunks, styles, coverageStride, softMode) {
  for (let chunk = row * CHUNKS_PER_ROW, end = Math.min(chunk + CHUNKS_PER_ROW, chunks); chunk < end; chunk++)
    chunkBounds(data, chunk, cache.bounds, cache.radii, styles, coverageStride, softMode);
  pageBounds(cache.bounds, cache.pages, row, chunks);
}

function refreshChunkBounds(cache, data, count, changedRows, activeRows, activeRowCount, styles, coverageStride, softMode, dynamicChangedRows, activeRowsChanged) {
  const chunks = Math.ceil(count / CHUNK);
  if (cache.data !== data || cache.count !== count || cache.styles !== styles ||
      cache.coverageStride !== coverageStride || cache.softMode !== softMode || !changedRows) {
    cache.data = data; cache.count = count; cache.styles = styles;
    cache.coverageStride = coverageStride; cache.softMode = softMode;
    const rows = Math.ceil(chunks / CHUNKS_PER_ROW);
    if (cache.bounds?.length !== chunks * CHUNK_FIELDS) cache.bounds = new Float32Array(chunks * CHUNK_FIELDS);
    else cache.bounds.fill(0);
    if (cache.withRadii && cache.radii?.length !== count) cache.radii = new Float32Array(count);
    if (cache.pages?.length !== rows * PAGE_FIELDS) cache.pages = new Float64Array(rows * PAGE_FIELDS);
    for (let p = 7; p < cache.pages.length; p += PAGE_FIELDS) cache.pages[p] = -1;
    for (let ri = 0; ri < activeRowCount; ri++) refreshRow(cache, data, activeRows[ri], chunks, styles, coverageStride, softMode);
    return;
  }
  for (const row of changedRows) refreshRow(cache, data, row, chunks, styles, coverageStride, softMode);
  if (dynamicChangedRows) for (const row of dynamicChangedRows) refreshRow(cache, data, row, chunks, styles, coverageStride, softMode);
  if (activeRowsChanged) for (let ri = 0; ri < activeRowCount; ri++) {
    const row = activeRows[ri];
    if (cache.pages[row * PAGE_FIELDS + 7] === -1) refreshRow(cache, data, row, chunks, styles, coverageStride, softMode);
  }
}

function spread(ax, ay, az, ex, ey, ez) {
  return Math.abs(ax) * ex + Math.abs(ay) * ey + Math.abs(az) * ez;
}

export function classifyPage(pages, p, view, px, py, reach, margin = 0) {
  const ex = (pages[p + 3] - pages[p]) / 2, ey = (pages[p + 4] - pages[p + 1]) / 2, ez = (pages[p + 5] - pages[p + 2]) / 2;
  const mx = pages[p] + ex, my = pages[p + 1] + ey, mz = pages[p + 2] + ez;
  const half = pages[p + 6] + margin, slack = half + reach * pages[p + 7], m = CULL_MARGIN;
  const v0 = view[0], v1 = view[1], v2 = view[2], v4 = view[4], v5 = view[5], v6 = view[6], v8 = view[8], v9 = view[9], v10 = view[10];
  const vx = v0*mx + v4*my + v8*mz + view[12], vy = v1*mx + v5*my + v9*mz + view[13], vz = v2*mx + v6*my + v10*mz + view[14];
  const rz = spread(v2, v6, v10, ex, ey, ez);
  if (vz - rz - slack > 0) return PAGE_OUTSIDE;
  const xp = px*vx + m*vz, xpr = spread(px*v0 + m*v2, px*v4 + m*v6, px*v8 + m*v10, ex, ey, ez);
  const xn = m*vz - px*vx, xnr = spread(m*v2 - px*v0, m*v6 - px*v4, m*v10 - px*v8, ex, ey, ez);
  const yp = py*vy + m*vz, ypr = spread(py*v1 + m*v2, py*v5 + m*v6, py*v9 + m*v10, ex, ey, ez);
  const yn = m*vz - py*vy, ynr = spread(m*v2 - py*v1, m*v6 - py*v5, m*v10 - py*v9, ex, ey, ez);
  const xLimit = px*slack + m*half, yLimit = py*slack + m*half;
  if (xp - xpr > xLimit || xn - xnr > xLimit || yp - ypr > yLimit || yn - ynr > yLimit) return PAGE_OUTSIDE;
  const xInside = -(px + m) * half, yInside = -(py + m) * half;
  return vz + rz + half < 0 && xp + xpr <= xInside && xn + xnr <= xInside && yp + ypr <= yInside && yn + ynr <= yInside
    ? PAGE_INSIDE : PAGE_STRADDLING;
}

export function createPageBounds({ radii = false } = {}) {
  const state = {
    data: null,
    count: 0,
    styles: null,
    coverageStride: 4,
    softMode: 2,
    margin: 0,
    bounds: null,
    radii: null,
    pages: null,
    withRadii: Boolean(radii),
    refresh(data, count, changedRows, activeRows, activeRowCount, styles, coverageStride, softMode, dynamicChangedRows, activeRowsChanged) {
      refreshChunkBounds(state, data, count, changedRows, activeRows, activeRowCount, styles, coverageStride, softMode, dynamicChangedRows, activeRowsChanged);
    },
    classify(page, view, projection, reach) {
      const pages = state.pages;
      const p = page * PAGE_FIELDS;
      if (!pages || p < 0 || p + 7 >= pages.length || pages[p + 7] < 0) return PAGE_OUTSIDE;
      return classifyPage(pages, p, view, projection[0], projection[5], reach);
    },
  };
  return state;
}

export function selectVisiblePages({ bounds, pages, view, projection, splatScale = 1, margin = 0, accept, out }) {
  const pageData = bounds.pages;
  const pageSlots = pageData.length / PAGE_FIELDS;
  const px = projection[0], py = projection[5];
  const reach = CULL_EXTENT_SIGMAS * splatScale;
  let written = 0;
  for (let i = 0, len = pages.length; i < len; i++) {
    const row = pages[i];
    if (row < 0 || row >= pageSlots) continue;
    const p = row * PAGE_FIELDS;
    if (pageData[p + 7] < 0) continue;
    if (classifyPage(pageData, p, view, px, py, reach, margin) === PAGE_OUTSIDE) continue;
    if (accept && !acceptsPage(accept, pageData, p, reach, margin, row)) continue;
    out[written++] = row;
  }
  return written;
}
