export const SPLAT_BYTES = 32;
export const SPLAT_WORDS = 8;
export const REC_FLAG_TILE = 256;
export const REC_JOINT_SHIFT = 9;
export const REC_JOINT_MASK = 3;
export const REC_FLAG_EMISSIVE = 2048;
export const REC_FLAG_HAS_NORMAL = 4096;
export const REC_SHELL_SHIFT = 13;
export const REC_SHELL_MASK = 32767;
export const REC_OPACITY_MASK = 255;
export const REC_COLOR_MASK = 16777215;
export const REC_ALPHA_SOLID = 3.0;

const INV_SQRT2 = Math.SQRT1_2;
const SQRT2 = Math.SQRT2;
const bitsBuf = new ArrayBuffer(4);
const bitsF32 = new Float32Array(bitsBuf);
const bitsU32 = new Uint32Array(bitsBuf);

export const f32ToBits = v => { bitsF32[0] = v; return bitsU32[0]; };
export const bitsToF32 = u => { bitsU32[0] = u; return bitsF32[0]; };

export function f32ToUf16(v) {
  if (!(v > 0) || !Number.isFinite(v)) return 0;
  bitsF32[0] = v;
  const u = bitsU32[0];
  let e = ((u >>> 23) & 255) - 112;
  if (e <= 0) return Math.min(2047, Math.round(v * 33554432));
  if (e >= 31) return 65535;
  let m = ((u & 0x7fffff) + 2048) >>> 12;
  if (m === 2048) {
    e += 1;
    m = 0;
    if (e >= 31) return 65535;
  }
  return (e << 11) | m;
}

export function uf16ToF32(h) {
  const e = (h >>> 11) & 31;
  const m = h & 2047;
  if (e === 0) return m * 2.9802322387695312e-8;
  bitsU32[0] = ((e + 112) << 23) | (m << 12);
  return bitsF32[0];
}

export function encodeAlpha(a) {
  if (!(a > 0)) return 0;
  if (a < 1) return Math.max(1, Math.min(511, Math.round(a * 512)));
  if (a >= 3) return 1023;
  return Math.max(512, Math.min(1023, 512 + Math.round((a - 1) * (511 / 2))));
}

export function decodeAlpha(w6, w7) {
  const code = ((w6 >>> 24) & 255) | (((w7 >>> 28) & 3) << 8);
  if (code === 0) return 0;
  if (code < 512) return code * 0.001953125;
  return 1 + (code - 512) * 0.003913894324853229;
}

export const decodeColor = w6 => w6 & 16777215;
export const decodeOpacity = w7 => (w7 & 255) * 0.00392156862745098;
export const decodeShell = w7 => (w7 >>> 13) & 32767;
export const decodeFlags = w7 => w7;
export const isTileWord = w7 => (w7 & 256) !== 0;
export const isEmissiveWord = w7 => (w7 & 2048) !== 0;
export const hasNormalWord = w7 => (w7 & 4096) !== 0;
export const decodeJoint = w7 => (w7 >>> 9) & 3;

export function setRecordAlpha(u32, base, alpha) {
  const code = encodeAlpha(alpha);
  u32[base + 6] = (u32[base + 6] & 16777215) | ((code & 255) << 24);
  u32[base + 7] = (u32[base + 7] & ~(3 << 28)) | (((code >>> 8) & 3) << 28);
}

export function setRecordOpacity(u32, base, opacity) {
  const q = Math.max(0, Math.min(255, Math.round(opacity * 255)));
  u32[base + 7] = (u32[base + 7] & ~255) | q;
}

export function setRecordShell(u32, base, shellSlot) {
  u32[base + 7] = (u32[base + 7] & ~(32767 << 13)) | ((shellSlot & 32767) << 13);
}

export function setRecordColor(u32, base, color) {
  u32[base + 6] = (u32[base + 6] & ~16777215) | (color & 16777215);
}

export function packQuatFromBasis(ux, uy, uz, vx, vy, vz, nx, ny, nz, out) {
  const tr = ux + vy + nz;
  let qx, qy, qz, qw;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    qw = 0.25 * s; qx = (vz - ny) / s; qy = (nx - uz) / s; qz = (uy - vx) / s;
  } else if (ux > vy && ux > nz) {
    const s = Math.sqrt(1 + ux - vy - nz) * 2;
    qw = (vz - ny) / s; qx = 0.25 * s; qy = (vx + uy) / s; qz = (nx + uz) / s;
  } else if (vy > nz) {
    const s = Math.sqrt(1 + vy - ux - nz) * 2;
    qw = (nx - uz) / s; qx = (vx + uy) / s; qy = 0.25 * s; qz = (ny + vz) / s;
  } else {
    const s = Math.sqrt(1 + nz - ux - vy) * 2;
    qw = (uy - vx) / s; qx = (nx + uz) / s; qy = (ny + vz) / s; qz = 0.25 * s;
  }
  const len = Math.hypot(qx, qy, qz, qw) || 1;
  qx /= len; qy /= len; qz /= len; qw /= len;
  const q = [qx, qy, qz, qw];
  let maxI = 0;
  let maxA = Math.abs(q[0]);
  for (let i = 1; i < 4; i++) {
    const a = Math.abs(q[i]);
    if (a > maxA) { maxA = a; maxI = i; }
  }
  const sign = q[maxI] < 0 ? -1 : 1;
  const enc = c => Math.max(0, Math.min(32766, Math.round(c * sign * SQRT2 * 16383) + 16383));
  const c0 = enc(q[(maxI + 1) & 3]);
  const c1 = enc(q[(maxI + 2) & 3]);
  const c2 = enc(q[(maxI + 3) & 3]);
  out[0] = (maxI | (c0 << 2) | (c1 << 17)) >>> 0;
  out[1] = c2 >>> 0;
}

export function decodeQuat(w3, w4, out) {
  const maxI = w3 & 3;
  const scale = INV_SQRT2 / 16383;
  const c0 = (((w3 >>> 2) & 32767) - 16383) * scale;
  const c1 = (((w3 >>> 17) & 32767) - 16383) * scale;
  const c2 = ((w4 & 32767) - 16383) * scale;
  const m = Math.sqrt(Math.max(0, 1 - c0 * c0 - c1 * c1 - c2 * c2));
  if (maxI === 0) { out[0] = m; out[1] = c0; out[2] = c1; out[3] = c2; }
  else if (maxI === 1) { out[0] = c2; out[1] = m; out[2] = c0; out[3] = c1; }
  else if (maxI === 2) { out[0] = c1; out[1] = c2; out[2] = m; out[3] = c0; }
  else { out[0] = c0; out[1] = c1; out[2] = c2; out[3] = m; }
}

export function quatToBasis(qx, qy, qz, qw, out) {
  const xx = qx * qx, yy = qy * qy, zz = qz * qz;
  const xy = qx * qy, xz = qx * qz, yz = qy * qz;
  const wx = qw * qx, wy = qw * qy, wz = qw * qz;
  out[0] = 1 - 2 * (yy + zz); out[1] = 2 * (xy + wz); out[2] = 2 * (xz - wy);
  out[3] = 2 * (xy - wz); out[4] = 1 - 2 * (xx + zz); out[5] = 2 * (yz + wx);
  out[6] = 2 * (xz + wy); out[7] = 2 * (yz - wx); out[8] = 1 - 2 * (xx + yy);
}

const tmpQ = new Uint32Array(2);
const tmpQ4 = new Float32Array(4);
const tmpBasis = new Float32Array(9);

export function decodeScales(w4, w5, out) {
  out[0] = uf16ToF32((w4 >>> 16) & 65535);
  out[1] = uf16ToF32(w5 & 65535);
  out[2] = uf16ToF32((w5 >>> 16) & 65535);
}

export function decodeBasis(w3, w4, out) {
  decodeQuat(w3, w4, tmpQ4);
  quatToBasis(tmpQ4[0], tmpQ4[1], tmpQ4[2], tmpQ4[3], out);
}

export function decodeNormal(w3, w4, w7, out) {
  if (!hasNormalWord(w7)) { out[0] = 0; out[1] = 0; out[2] = 0; return; }
  decodeBasis(w3, w4, tmpBasis);
  out[0] = tmpBasis[6]; out[1] = tmpBasis[7]; out[2] = tmpBasis[8];
}

export function writeRecord(u32, base, x, y, z, ux, uy, uz, vx, vy, vz, nx, ny, nz, sx, sy, sz, color, alpha, opacity, flags, shellSlot = 0) {
  packQuatFromBasis(ux, uy, uz, vx, vy, vz, nx, ny, nz, tmpQ);
  const aCode = encodeAlpha(alpha);
  const oCode = Math.max(0, Math.min(255, Math.round(opacity * 255)));
  u32[base + 0] = f32ToBits(x);
  u32[base + 1] = f32ToBits(y);
  u32[base + 2] = f32ToBits(z);
  u32[base + 3] = tmpQ[0];
  u32[base + 4] = tmpQ[1] | (f32ToUf16(sx) << 16);
  u32[base + 5] = f32ToUf16(sy) | (f32ToUf16(sz) << 16);
  u32[base + 6] = (color & 16777215) | ((aCode & 255) << 24);
  u32[base + 7] = oCode | (flags & 7936) | ((shellSlot & 32767) << 13) | (((aCode >>> 8) & 3) << 28);
}

export function writeRubbleRecord(u32, base, x, y, z, sx, sy, sz, color, alpha, deep, tag, index) {
  const aCode = encodeAlpha(alpha);
  u32[base + 0] = f32ToBits(x);
  u32[base + 1] = f32ToBits(y);
  u32[base + 2] = f32ToBits(z);
  u32[base + 3] = ((index & 262143) | ((tag & 3) << 18)) >>> 0;
  u32[base + 4] = f32ToUf16(deep) | (f32ToUf16(sx) << 16);
  u32[base + 5] = f32ToUf16(sy) | (f32ToUf16(sz) << 16);
  u32[base + 6] = (color & 16777215) | ((aCode & 255) << 24);
  u32[base + 7] = 255 | (((aCode >>> 8) & 3) << 28);
}

export function writeDiscRecord(u32, base, x, y, z, radius, axis, length, color, alpha, opacity, flags, shellSlot = 0) {
  let ux = 1, uy = 0, uz = 0, vx = 0, vy = 1, vz = 0, nx = 0, ny = 0, nz = 1;
  let sx = radius, sy = radius, sz = radius;
  if (axis) {
    const al = Math.hypot(axis[0], axis[1], axis[2]) || 1;
    nx = axis[0] / al; ny = axis[1] / al; nz = axis[2] / al;
    if (Math.abs(ny) < 0.9) { ux = -nz; uy = 0; uz = nx; }
    else { ux = 0; uy = nz; uz = -ny; }
    const ul = Math.hypot(ux, uy, uz) || 1;
    ux /= ul; uy /= ul; uz /= ul;
    vx = ny * uz - nz * uy; vy = nz * ux - nx * uz; vz = nx * uy - ny * ux;
    sz = length;
  }
  writeRecord(u32, base, x, y, z, ux, uy, uz, vx, vy, vz, nx, ny, nz, sx, sy, sz, color, alpha, opacity, flags, shellSlot);
}

function jacobiEigen3(c00, c01, c02, c11, c12, c22, values, vecs) {
  const a = [c00, c01, c02, c01, c11, c12, c02, c12, c22];
  vecs[0] = 1; vecs[1] = 0; vecs[2] = 0;
  vecs[3] = 0; vecs[4] = 1; vecs[5] = 0;
  vecs[6] = 0; vecs[7] = 0; vecs[8] = 1;
  for (let iter = 0; iter < 12; iter++) {
    let p = 0, q = 1, best = Math.abs(a[1]);
    if (Math.abs(a[2]) > best) { best = Math.abs(a[2]); p = 0; q = 2; }
    if (Math.abs(a[5]) > best) { best = Math.abs(a[5]); p = 1; q = 2; }
    if (best < 1e-12) break;
    const app = a[p * 3 + p], aqq = a[q * 3 + q], apq = a[p * 3 + q];
    const phi = 0.5 * Math.atan2(2 * apq, aqq - app);
    const c = Math.cos(phi), s = Math.sin(phi);
    for (let k = 0; k < 3; k++) {
      if (k === p || k === q) continue;
      const akp = a[k * 3 + p], akq = a[k * 3 + q];
      a[k * 3 + p] = a[p * 3 + k] = c * akp - s * akq;
      a[k * 3 + q] = a[q * 3 + k] = s * akp + c * akq;
    }
    a[p * 3 + p] = c * c * app - 2 * s * c * apq + s * s * aqq;
    a[q * 3 + q] = s * s * app + 2 * s * c * apq + c * c * aqq;
    a[p * 3 + q] = a[q * 3 + p] = 0;
    for (let k = 0; k < 3; k++) {
      const vkp = vecs[k * 3 + p], vkq = vecs[k * 3 + q];
      vecs[k * 3 + p] = c * vkp - s * vkq;
      vecs[k * 3 + q] = s * vkp + c * vkq;
    }
  }
  values[0] = Math.max(0, a[0]);
  values[1] = Math.max(0, a[4]);
  values[2] = Math.max(0, a[8]);
}

const tmpVals = new Float64Array(3);
const tmpVecs = new Float64Array(9);

export function packFromLegacy(data, normals, count, out) {
  const dst = out ?? new Uint32Array(count * 8);
  for (let i = 0; i < count; i++) {
    const s = i * 16;
    const d = i * 8;
    const kraw = data[s + 11];
    const withdrawal = kraw - Math.floor(kraw);
    const kint = Math.floor(kraw);
    const opacity = withdrawal > 0 ? Math.max(0, Math.min(1, 1 - withdrawal * 4)) : 1;
    const isTile = (kint & 8192) !== 0;
    const joint = isTile ? ((kint / 16384) | 0) & 3 : 0;
    const isEmissive = (kint & 32) !== 0;
    const nx0 = normals ? normals[i * 3] : 0;
    const ny0 = normals ? normals[i * 3 + 1] : 0;
    const nz0 = normals ? normals[i * 3 + 2] : 0;
    const nLen = Math.hypot(nx0, ny0, nz0);
    const hasNormal = nLen > 1e-6;
    const c00 = data[s + 4], c01 = data[s + 5], c02 = data[s + 6];
    const c11 = data[s + 8], c12 = data[s + 9], c22 = data[s + 10];
    let ux, uy, uz, vx, vy, vz, nx, ny, nz, v0, v1, v2;
    if (hasNormal) {
      nx = nx0 / nLen; ny = ny0 / nLen; nz = nz0 / nLen;
      let px = Math.abs(ny) < 0.9 ? -nz : 0, py = Math.abs(ny) < 0.9 ? 0 : nz, pz = Math.abs(ny) < 0.9 ? nx : -ny;
      const pl = Math.hypot(px, py, pz) || 1;
      px /= pl; py /= pl; pz /= pl;
      const qx = ny * pz - nz * py, qy = nz * px - nx * pz, qz = nx * py - ny * px;
      const spread = (ax, ay, az, bx, by, bz) =>
        ax * (c00 * bx + c01 * by + c02 * bz) +
        ay * (c01 * bx + c11 * by + c12 * bz) +
        az * (c02 * bx + c12 * by + c22 * bz);
      const pp = spread(px, py, pz, px, py, pz);
      const pq = spread(px, py, pz, qx, qy, qz);
      const qq = spread(qx, qy, qz, qx, qy, qz);
      const phi = 0.5 * Math.atan2(2 * pq, pp - qq);
      const cs = Math.cos(phi), sn = Math.sin(phi);
      ux = px * cs + qx * sn; uy = py * cs + qy * sn; uz = pz * cs + qz * sn;
      vx = ny * uz - nz * uy; vy = nz * ux - nx * uz; vz = nx * uy - ny * ux;
      v0 = Math.max(0, spread(ux, uy, uz, ux, uy, uz));
      v1 = Math.max(0, spread(vx, vy, vz, vx, vy, vz));
      v2 = Math.max(0, spread(nx, ny, nz, nx, ny, nz));
    } else {
      jacobiEigen3(c00, c01, c02, c11, c12, c22, tmpVals, tmpVecs);
      const cols = [0, 1, 2].sort((a, b) => tmpVals[b] - tmpVals[a]);
      const c0 = cols[0], c1 = cols[1], c2 = cols[2];
      ux = tmpVecs[c0]; uy = tmpVecs[3 + c0]; uz = tmpVecs[6 + c0];
      vx = tmpVecs[c1]; vy = tmpVecs[3 + c1]; vz = tmpVecs[6 + c1];
      nx = tmpVecs[c2]; ny = tmpVecs[3 + c2]; nz = tmpVecs[6 + c2];
      v0 = tmpVals[c0]; v1 = tmpVals[c1]; v2 = tmpVals[c2];
    }
    const det = ux * (vy * nz - vz * ny) - uy * (vx * nz - vz * nx) + uz * (vx * ny - vy * nx);
    if (det < 0) { ux = -ux; uy = -uy; uz = -uz; }
    const scaleFactor = isTile ? Math.sqrt(3) : 1;
    const sx = Math.sqrt(v0) * scaleFactor;
    const sy = Math.sqrt(v1) * scaleFactor;
    const sz = isTile ? 0 : Math.sqrt(v2);
    const flags = (isTile ? 256 : 0) | (joint << 9) | (isEmissive ? 2048 : 0) | (hasNormal ? 4096 : 0);
    writeRecord(dst, d, data[s], data[s + 1], data[s + 2], ux, uy, uz, vx, vy, vz, nx, ny, nz, sx, sy, sz, Math.round(data[s + 7]), data[s + 3], opacity, flags, 0);
  }
  return dst;
}
