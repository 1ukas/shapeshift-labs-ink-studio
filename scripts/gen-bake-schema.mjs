import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA_PATH = join(ROOT, 'crates/ink-bake/schema.json');
const JS_OUT = join(ROOT, 'src/bake-schema.js');
const RS_OUT = join(ROOT, 'crates/ink-bake/src/schema.rs');
const WGSL_OUT = join(ROOT, 'src/webgpu/bake/schema.mjs');
const CONSTANT_GROUPS = [
  ['tileLayout', 'f32'], ['tileCounts', 'usize'], ['shading', 'f32'],
  ['gridReach', 'f64'], ['faceKinds', 'u32'], ['rowKinds', 'u32'], ['casterKinds', 'u32']
];
const isFloat = type => type.startsWith('f');
const RECORD_JS_OUT = join(ROOT, 'src/splat-record.mjs');
const RECORD_GLSL_OUT = join(ROOT, 'src/splat-record-glsl.mjs');
const RECORD_WGSL_OUT = join(ROOT, 'src/splat-record-wgsl.mjs');

const toScreamingSnake = name => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
const formatHex = n => `0x${n.toString(16).toUpperCase()}`;
const formatRsFloat = n => (Number.isInteger(n) ? `${n}.0` : String(n));

function renderJs(schema) {
  const freezeObj = obj => {
    const entries = Object.entries(obj).map(([k, v]) => `    ${k}: ${JSON.stringify(v)}`);
    return `Object.freeze({\n${entries.join(',\n')}\n  })`;
  };
  return [
    'const BAKE_SCHEMA = Object.freeze({',
    `  version: ${schema.version},`,
    `  magic: ${formatHex(schema.magic)},`,
    `  splatStride: ${schema.splatStride},`,
    `  splatBytes: ${schema.splatBytes},`,
    `  splatWords: ${schema.splatWords},`,
    `  splatRecord: ${freezeObj(schema.splatRecord)},`,
    `  lodVoxels: Object.freeze([${schema.lodVoxels.join(', ')}]),`,
    `  headerStride: ${schema.headerStride},`,
    `  layerStride: ${schema.layerStride},`,
    `  primMetaStride: ${schema.primMetaStride},`,
    `  primFloatStride: ${schema.primFloatStride},`,
    `  maskPolyStride: ${schema.maskPolyStride},`,
    `  materialStride: ${schema.materialStride},`,
    `  configHeaderStride: ${schema.configHeaderStride},`,
    `  opcodes: ${freezeObj(schema.opcodes)},`,
    `  patterns: ${freezeObj(schema.patterns)},`,
    `  primFlags: ${freezeObj(schema.primFlags)},`,
    `  surfaceClaims: ${freezeObj(schema.surfaceClaims)}`,
    '});',
    "if (typeof module !== 'undefined') module.exports = BAKE_SCHEMA; else globalThis[Symbol.for('ink-studio.bake-schema')] = BAKE_SCHEMA;",
    ''
  ].join('\n');
}

function renderRust(schema) {
  const lines = [
    `pub const VERSION: u32 = ${schema.version};`,
    `pub const MAGIC: u32 = ${formatHex(schema.magic)};`,
    `pub const SPLAT_STRIDE: usize = ${schema.splatStride};`,
    `pub const SPLAT_BYTES: usize = ${schema.splatBytes};`,
    `pub const SPLAT_WORDS: usize = ${schema.splatWords};`,
    '',
    ...Object.entries(schema.splatRecord).map(([name, value]) => {
      const rsName = `REC_${toScreamingSnake(name)}`;
      return name === 'alphaSolid'
        ? `pub const ${rsName}: f32 = ${formatRsFloat(value)};`
        : `pub const ${rsName}: u32 = ${value};`;
    }),
    `pub const LOD_VOXELS: [f32; ${schema.lodVoxels.length}] = [${schema.lodVoxels.map(formatRsFloat).join(', ')}];`,
    `pub const LOD_VOXELS_F64: [f64; ${schema.lodVoxels.length}] = [${schema.lodVoxels.map(formatRsFloat).join(', ')}];`,
    `pub const HEADER_STRIDE: usize = ${schema.headerStride};`,
    `pub const LAYER_STRIDE: usize = ${schema.layerStride};`,
    `pub const PRIM_META_STRIDE: usize = ${schema.primMetaStride};`,
    `pub const PRIM_FLOAT_STRIDE: usize = ${schema.primFloatStride};`,
    `pub const MASK_POLY_STRIDE: usize = ${schema.maskPolyStride};`,
    `pub const MATERIAL_STRIDE: usize = ${schema.materialStride};`,
    `pub const CONFIG_HEADER_STRIDE: usize = ${schema.configHeaderStride};`,
    `pub const GPU_PRIM_STRIDE: usize = ${schema.gpuPrimStride};`,
    `pub const FACE_SOURCE_STRIDE: usize = ${schema.faceSourceStride};`,
    `pub const SAMPLE_ROW_STRIDE: usize = ${schema.sampleRowStride};`,
    `pub const SAMPLE_SPAN_STRIDE: usize = ${schema.sampleSpanStride};`,
    `pub const CASTER_STRIDE: usize = ${schema.casterStride};`,
    ''
  ];
  for (const [name, value] of Object.entries(schema.opcodes)) {
    lines.push(`pub const OP_${name}: u32 = ${value};`);
  }
  lines.push('');
  for (const [name, value] of Object.entries(schema.patterns)) {
    lines.push(`pub const PAT_${name}: u32 = ${value};`);
  }
  lines.push('');
  for (const [name, value] of Object.entries(schema.primFlags)) {
    lines.push(`pub const FLAG_${name}: u32 = ${value};`);
  }
  lines.push('');
  const floatKeys = new Set(['touch', 'probe', 'halfProbe', 'surfaceEps', 'dabCell', 'dabNormalDot', 'dabReachFactor']);
  for (const [name, value] of Object.entries(schema.surfaceClaims)) {
    const rsName = `CLAIM_${toScreamingSnake(name)}`;
    if (floatKeys.has(name)) lines.push(`pub const ${rsName}: f32 = ${formatRsFloat(value)};`);
    else if (name.startsWith('hashPrime')) lines.push(`pub const ${rsName}: i32 = ${value};`);
    else lines.push(`pub const ${rsName}: f32 = ${formatRsFloat(value)};`);
  }
  for (const [group, type] of CONSTANT_GROUPS) {
    lines.push('', `pub mod ${toScreamingSnake(group).toLowerCase()} {`);
    for (const [name, value] of Object.entries(schema[group])) {
      lines.push(`    pub const ${toScreamingSnake(name)}: ${type} = ${isFloat(type) ? formatRsFloat(value) : value};`);
    }
    lines.push('}');
  }
  lines.push('');
  return lines.join('\n');
}

function renderWgsl(schema) {
  const named = (prefix, group, type) => Object.entries(schema[group]).map(([name, value]) =>
    `const ${prefix}${toScreamingSnake(name)}: ${type} = ${type === 'f32' ? formatRsFloat(value) : `${value}u`};`);
  const strides = Object.fromEntries(Object.entries(schema).filter(([name]) => name.endsWith('Stride')));
  const lines = [
    `const MATERIAL_STRIDE: u32 = ${schema.materialStride}u;`,
    `const MASK_POLY_STRIDE: u32 = ${schema.maskPolyStride}u;`,
    ...named('OP_', 'opcodes', 'u32'),
    ...named('PAT_', 'patterns', 'u32'),
    ...named('FLAG_', 'primFlags', 'u32'),
    ...named('CLAIM_', 'surfaceClaims', 'f32').filter(line => !line.includes('HASH_PRIME')),
    `const REC_ALPHA_SOLID: f32 = ${formatRsFloat(schema.splatRecord.alphaSolid)};`,
    ...CONSTANT_GROUPS.flatMap(([group, type]) => named('', group, isFloat(type) ? 'f32' : 'u32'))
  ];
  const { magic, version, splatBytes, lodVoxels, opcodes, patterns, primFlags, tileLayout, tileCounts } = schema;
  return [
    `export const SCHEMA = ${JSON.stringify({ magic, version, splatBytes, lodVoxels, ...strides, opcodes, patterns, primFlags, tileLayout, tileCounts }, null, 2)};`,
    '',
    'export const schemaWgsl = /* wgsl */ `',
    ...lines,
    '`;',
    ''
  ].join('\n');
}

function firstDiff(expected, actual) {
  const a = expected.split('\n');
  const b = actual.split('\n');
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i++) {
    if (a[i] !== b[i]) {
      return `line ${i + 1}\n  expected: ${JSON.stringify(a[i])}\n  actual:   ${JSON.stringify(b[i])}`;
    }
  }
  return 'content differs';
}

function renderRecordJs(schema) {
  const r = schema.splatRecord;
  return `export const SPLAT_BYTES = ${r.bytes};
export const SPLAT_WORDS = ${r.words};
export const REC_FLAG_TILE = ${r.flagTile};
export const REC_JOINT_SHIFT = ${r.jointShift};
export const REC_JOINT_MASK = ${r.jointMask};
export const REC_FLAG_EMISSIVE = ${r.flagEmissive};
export const REC_FLAG_HAS_NORMAL = ${r.flagHasNormal};
export const REC_SHELL_SHIFT = ${r.shellShift};
export const REC_SHELL_MASK = ${r.shellMask};
export const REC_OPACITY_MASK = ${r.opacityMask};
export const REC_COLOR_MASK = ${r.colorMask};
export const REC_ALPHA_SOLID = ${formatRsFloat(r.alphaSolid)};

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
  if (a < 1) return Math.max(1, Math.min(${r.alphaMid - 1}, Math.round(a * ${r.alphaMid})));
  if (a >= ${r.alphaSolid}) return ${r.alphaMax};
  return Math.max(${r.alphaMid}, Math.min(${r.alphaMax}, ${r.alphaMid} + Math.round((a - 1) * (${r.alphaMax - r.alphaMid} / ${r.alphaSolid - 1}))));
}

export function decodeAlpha(w6, w7) {
  const code = ((w6 >>> ${r.alphaLoShift}) & ${r.alphaLoMask}) | (((w7 >>> ${r.alphaHiShift}) & ${r.alphaHiMask}) << 8);
  if (code === 0) return 0;
  if (code < ${r.alphaMid}) return code * ${1 / r.alphaMid};
  return 1 + (code - ${r.alphaMid}) * ${(r.alphaSolid - 1) / (r.alphaMax - r.alphaMid)};
}

export const decodeColor = w6 => w6 & ${r.colorMask};
export const decodeOpacity = w7 => (w7 & ${r.opacityMask}) * ${1 / r.opacityMask};
export const decodeShell = w7 => (w7 >>> ${r.shellShift}) & ${r.shellMask};
export const decodeFlags = w7 => w7;
export const isTileWord = w7 => (w7 & ${r.flagTile}) !== 0;
export const isEmissiveWord = w7 => (w7 & ${r.flagEmissive}) !== 0;
export const hasNormalWord = w7 => (w7 & ${r.flagHasNormal}) !== 0;
export const decodeJoint = w7 => (w7 >>> ${r.jointShift}) & ${r.jointMask};

export function setRecordAlpha(u32, base, alpha) {
  const code = encodeAlpha(alpha);
  u32[base + ${r.colorAlpha}] = (u32[base + ${r.colorAlpha}] & ${r.colorMask}) | ((code & ${r.alphaLoMask}) << ${r.alphaLoShift});
  u32[base + ${r.meta}] = (u32[base + ${r.meta}] & ~(${r.alphaHiMask} << ${r.alphaHiShift})) | (((code >>> 8) & ${r.alphaHiMask}) << ${r.alphaHiShift});
}

export function setRecordOpacity(u32, base, opacity) {
  const q = Math.max(0, Math.min(${r.opacityMask}, Math.round(opacity * ${r.opacityMask})));
  u32[base + ${r.meta}] = (u32[base + ${r.meta}] & ~${r.opacityMask}) | q;
}

export function setRecordShell(u32, base, shellSlot) {
  u32[base + ${r.meta}] = (u32[base + ${r.meta}] & ~(${r.shellMask} << ${r.shellShift})) | ((shellSlot & ${r.shellMask}) << ${r.shellShift});
}

export function setRecordColor(u32, base, color) {
  u32[base + ${r.colorAlpha}] = (u32[base + ${r.colorAlpha}] & ~${r.colorMask}) | (color & ${r.colorMask});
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
  const enc = c => Math.max(0, Math.min(${r.quatMax * 2}, Math.round(c * sign * SQRT2 * ${r.quatMax}) + ${r.quatMax}));
  const c0 = enc(q[(maxI + 1) & 3]);
  const c1 = enc(q[(maxI + 2) & 3]);
  const c2 = enc(q[(maxI + 3) & 3]);
  out[0] = (maxI | (c0 << ${r.quatC0Shift}) | (c1 << ${r.quatC1Shift})) >>> 0;
  out[1] = c2 >>> 0;
}

export function decodeQuat(w3, w4, out) {
  const maxI = w3 & ${r.quatIdxMask};
  const scale = INV_SQRT2 / ${r.quatMax};
  const c0 = (((w3 >>> ${r.quatC0Shift}) & ${r.quatMask}) - ${r.quatMax}) * scale;
  const c1 = (((w3 >>> ${r.quatC1Shift}) & ${r.quatMask}) - ${r.quatMax}) * scale;
  const c2 = ((w4 & ${r.quatMask}) - ${r.quatMax}) * scale;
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
  out[0] = uf16ToF32((w4 >>> ${r.sxShift}) & ${r.scaleMask});
  out[1] = uf16ToF32(w5 & ${r.scaleMask});
  out[2] = uf16ToF32((w5 >>> ${r.szShift}) & ${r.scaleMask});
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
  const oCode = Math.max(0, Math.min(${r.opacityMask}, Math.round(opacity * ${r.opacityMask})));
  u32[base + ${r.posX}] = f32ToBits(x);
  u32[base + ${r.posY}] = f32ToBits(y);
  u32[base + ${r.posZ}] = f32ToBits(z);
  u32[base + ${r.quatLo}] = tmpQ[0];
  u32[base + ${r.quatHiSx}] = tmpQ[1] | (f32ToUf16(sx) << ${r.sxShift});
  u32[base + ${r.sySz}] = f32ToUf16(sy) | (f32ToUf16(sz) << ${r.szShift});
  u32[base + ${r.colorAlpha}] = (color & ${r.colorMask}) | ((aCode & ${r.alphaLoMask}) << ${r.alphaLoShift});
  u32[base + ${r.meta}] = oCode | (flags & ${r.flagTile | (r.jointMask << r.jointShift) | r.flagEmissive | r.flagHasNormal}) | ((shellSlot & ${r.shellMask}) << ${r.shellShift}) | (((aCode >>> 8) & ${r.alphaHiMask}) << ${r.alphaHiShift});
}

export function writeRubbleRecord(u32, base, x, y, z, sx, sy, sz, color, alpha, deep, tag, index) {
  const aCode = encodeAlpha(alpha);
  u32[base + ${r.posX}] = f32ToBits(x);
  u32[base + ${r.posY}] = f32ToBits(y);
  u32[base + ${r.posZ}] = f32ToBits(z);
  u32[base + ${r.quatLo}] = ((index & ${r.rubbleIndexMask}) | ((tag & ${r.rubbleTagMask}) << ${r.rubbleTagShift})) >>> 0;
  u32[base + ${r.quatHiSx}] = f32ToUf16(deep) | (f32ToUf16(sx) << ${r.sxShift});
  u32[base + ${r.sySz}] = f32ToUf16(sy) | (f32ToUf16(sz) << ${r.szShift});
  u32[base + ${r.colorAlpha}] = (color & ${r.colorMask}) | ((aCode & ${r.alphaLoMask}) << ${r.alphaLoShift});
  u32[base + ${r.meta}] = ${r.opacityMask} | (((aCode >>> 8) & ${r.alphaHiMask}) << ${r.alphaHiShift});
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
  const dst = out ?? new Uint32Array(count * ${r.words});
  for (let i = 0; i < count; i++) {
    const s = i * 16;
    const d = i * ${r.words};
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
    const flags = (isTile ? ${r.flagTile} : 0) | (joint << ${r.jointShift}) | (isEmissive ? ${r.flagEmissive} : 0) | (hasNormal ? ${r.flagHasNormal} : 0);
    writeRecord(dst, d, data[s], data[s + 1], data[s + 2], ux, uy, uz, vx, vy, vz, nx, ny, nz, sx, sy, sz, Math.round(data[s + 7]), data[s + 3], opacity, flags, 0);
  }
  return dst;
}
`;
}

function renderRecordGlsl(schema) {
  const r = schema.splatRecord;
  return `export const splatRecordGLSL = \`
const uint REC_FLAG_TILE = ${r.flagTile}u;
const uint REC_JOINT_SHIFT = ${r.jointShift}u;
const uint REC_JOINT_MASK = ${r.jointMask}u;
const uint REC_FLAG_EMISSIVE = ${r.flagEmissive}u;
const uint REC_FLAG_HAS_NORMAL = ${r.flagHasNormal}u;
const uint REC_SHELL_SHIFT = ${r.shellShift}u;
const uint REC_SHELL_MASK = ${r.shellMask}u;
const uint REC_OPACITY_MASK = ${r.opacityMask}u;
const uint REC_COLOR_MASK = ${r.colorMask}u;
const uint REC_RUBBLE_INDEX_MASK = ${r.rubbleIndexMask}u;
const uint REC_RUBBLE_TAG_SHIFT = ${r.rubbleTagShift}u;
const uint REC_RUBBLE_TAG_MASK = ${r.rubbleTagMask}u;
const uint REC_RUBBLE_DEEP_MASK = ${r.rubbleDeepMask}u;

float recUf16(uint h) {
  uint e = (h >> 11u) & 31u;
  uint m = h & 2047u;
  if (e == 0u) return float(m) * exp2(-25.0);
  return uintBitsToFloat(((e + 112u) << 23u) | (m << 12u));
}

float recAlpha(uint w6, uint w7) {
  uint code = ((w6 >> ${r.alphaLoShift}u) & ${r.alphaLoMask}u) | (((w7 >> ${r.alphaHiShift}u) & ${r.alphaHiMask}u) << 8u);
  if (code == 0u) return 0.0;
  if (code < ${r.alphaMid}u) return float(code) * ${1 / r.alphaMid};
  return 1.0 + float(code - ${r.alphaMid}u) * ${(r.alphaSolid - 1) / (r.alphaMax - r.alphaMid)};
}

mat3 recBasis(uint w3, uint w4) {
  uint maxI = w3 & ${r.quatIdxMask}u;
  float sc = 0.7071067811865476 / ${r.quatMax}.0;
  float c0 = (float((w3 >> ${r.quatC0Shift}u) & ${r.quatMask}u) - ${r.quatMax}.0) * sc;
  float c1 = (float((w3 >> ${r.quatC1Shift}u) & ${r.quatMask}u) - ${r.quatMax}.0) * sc;
  float c2 = (float(w4 & ${r.quatMask}u) - ${r.quatMax}.0) * sc;
  float m = sqrt(max(0.0, 1.0 - c0 * c0 - c1 * c1 - c2 * c2));
  vec4 q = maxI == 0u ? vec4(m, c0, c1, c2)
    : maxI == 1u ? vec4(c2, m, c0, c1)
    : maxI == 2u ? vec4(c1, c2, m, c0)
    : vec4(c0, c1, c2, m);
  float xx = q.x * q.x, yy = q.y * q.y, zz = q.z * q.z;
  float xy = q.x * q.y, xz = q.x * q.z, yz = q.y * q.z;
  float wx = q.w * q.x, wy = q.w * q.y, wz = q.w * q.z;
  return mat3(
    vec3(1.0 - 2.0 * (yy + zz), 2.0 * (xy + wz), 2.0 * (xz - wy)),
    vec3(2.0 * (xy - wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz + wx)),
    vec3(2.0 * (xz + wy), 2.0 * (yz - wx), 1.0 - 2.0 * (xx + yy))
  );
}

vec3 recScales(uint w4, uint w5) {
  return vec3(
    recUf16((w4 >> ${r.sxShift}u) & ${r.scaleMask}u),
    recUf16(w5 & ${r.scaleMask}u),
    recUf16((w5 >> ${r.szShift}u) & ${r.scaleMask}u)
  );
}

mat3 recCov(mat3 basis, vec3 s) {
  vec3 s2 = s * s;
  return basis * mat3(vec3(s2.x, 0.0, 0.0), vec3(0.0, s2.y, 0.0), vec3(0.0, 0.0, s2.z)) * transpose(basis);
}

float recOpacity(uint w7) {
  return float(w7 & REC_OPACITY_MASK) * ${1 / r.opacityMask};
}

uint recColor(uint w6) {
  return w6 & REC_COLOR_MASK;
}

uint recShell(uint w7) {
  return (w7 >> REC_SHELL_SHIFT) & REC_SHELL_MASK;
}

int recJoint(uint w7) {
  return int((w7 >> REC_JOINT_SHIFT) & REC_JOINT_MASK);
}
\`;
`;
}

function renderRecordWgsl(schema) {
  const r = schema.splatRecord;
  return `export const splatRecordWGSL = /* wgsl */ \`
const REC_FLAG_TILE: u32 = ${r.flagTile}u;
const REC_JOINT_SHIFT: u32 = ${r.jointShift}u;
const REC_JOINT_MASK: u32 = ${r.jointMask}u;
const REC_FLAG_EMISSIVE: u32 = ${r.flagEmissive}u;
const REC_FLAG_HAS_NORMAL: u32 = ${r.flagHasNormal}u;
const REC_SHELL_SHIFT: u32 = ${r.shellShift}u;
const REC_SHELL_MASK: u32 = ${r.shellMask}u;
const REC_OPACITY_MASK: u32 = ${r.opacityMask}u;
const REC_COLOR_MASK: u32 = ${r.colorMask}u;
const REC_RUBBLE_INDEX_MASK: u32 = ${r.rubbleIndexMask}u;
const REC_RUBBLE_TAG_SHIFT: u32 = ${r.rubbleTagShift}u;
const REC_RUBBLE_TAG_MASK: u32 = ${r.rubbleTagMask}u;
const REC_RUBBLE_DEEP_MASK: u32 = ${r.rubbleDeepMask}u;

fn recUf16(h: u32) -> f32 {
  let e = (h >> 11u) & 31u;
  let m = h & 2047u;
  let sub = f32(m) * exp2(-25.0);
  let norm = bitcast<f32>(((e + 112u) << 23u) | (m << 12u));
  return select(norm, sub, e == 0u);
}

fn recAlpha(w6: u32, w7: u32) -> f32 {
  let code = ((w6 >> ${r.alphaLoShift}u) & ${r.alphaLoMask}u) | (((w7 >> ${r.alphaHiShift}u) & ${r.alphaHiMask}u) << 8u);
  if (code == 0u) { return 0.0; }
  if (code < ${r.alphaMid}u) { return f32(code) * ${1 / r.alphaMid}; }
  return 1.0 + f32(code - ${r.alphaMid}u) * ${(r.alphaSolid - 1) / (r.alphaMax - r.alphaMid)};
}

fn recBasis(w3: u32, w4: u32) -> mat3x3f {
  let maxI = w3 & ${r.quatIdxMask}u;
  let sc = 0.7071067811865476 / ${r.quatMax}.0;
  let c0 = (f32((w3 >> ${r.quatC0Shift}u) & ${r.quatMask}u) - ${r.quatMax}.0) * sc;
  let c1 = (f32((w3 >> ${r.quatC1Shift}u) & ${r.quatMask}u) - ${r.quatMax}.0) * sc;
  let c2 = (f32(w4 & ${r.quatMask}u) - ${r.quatMax}.0) * sc;
  let m = sqrt(max(0.0, 1.0 - c0 * c0 - c1 * c1 - c2 * c2));
  var q = vec4f(c0, c1, c2, m);
  if (maxI == 0u) { q = vec4f(m, c0, c1, c2); }
  else if (maxI == 1u) { q = vec4f(c2, m, c0, c1); }
  else if (maxI == 2u) { q = vec4f(c1, c2, m, c0); }
  let xx = q.x * q.x; let yy = q.y * q.y; let zz = q.z * q.z;
  let xy = q.x * q.y; let xz = q.x * q.z; let yz = q.y * q.z;
  let wx = q.w * q.x; let wy = q.w * q.y; let wz = q.w * q.z;
  return mat3x3f(
    vec3f(1.0 - 2.0 * (yy + zz), 2.0 * (xy + wz), 2.0 * (xz - wy)),
    vec3f(2.0 * (xy - wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz + wx)),
    vec3f(2.0 * (xz + wy), 2.0 * (yz - wx), 1.0 - 2.0 * (xx + yy))
  );
}

fn recScales(w4: u32, w5: u32) -> vec3f {
  return vec3f(
    recUf16((w4 >> ${r.sxShift}u) & ${r.scaleMask}u),
    recUf16(w5 & ${r.scaleMask}u),
    recUf16((w5 >> ${r.szShift}u) & ${r.scaleMask}u)
  );
}

fn recCov(basis: mat3x3f, s: vec3f) -> mat3x3f {
  let s2 = s * s;
  return basis * mat3x3f(vec3f(s2.x, 0.0, 0.0), vec3f(0.0, s2.y, 0.0), vec3f(0.0, 0.0, s2.z)) * transpose(basis);
}

fn recOpacity(w7: u32) -> f32 {
  return f32(w7 & REC_OPACITY_MASK) * ${1 / r.opacityMask};
}

fn recColor(w6: u32) -> u32 {
  return w6 & REC_COLOR_MASK;
}

fn recShell(w7: u32) -> u32 {
  return (w7 >> REC_SHELL_SHIFT) & REC_SHELL_MASK;
}

fn recJoint(w7: u32) -> u32 {
  return (w7 >> REC_JOINT_SHIFT) & REC_JOINT_MASK;
}
\`;

export const splatRecordWriterWGSL = /* wgsl */ \`
fn recNearest(x: f32) -> f32 { return floor(x + 0.5); }

fn recPackUf16(v: f32) -> u32 {
  if (!(v > 0.0)) { return 0u; }
  let bits = bitcast<u32>(v);
  if (bits < ${113 << 23}u) { return min(u32(recNearest(v * 33554432.0)), 2047u); }
  return min((bits - ${112 << 23}u + 2048u) >> 12u, ${r.scaleMask}u);
}

fn recPackAlpha(a: f32) -> u32 {
  if (!(a > 0.0)) { return 0u; }
  if (a < 1.0) { return u32(clamp(recNearest(a * ${r.alphaMid}.0), 1.0, ${r.alphaMid - 1}.0)); }
  return u32(min(recNearest(${r.alphaMid}.0 + (a - 1.0) * ${(r.alphaMax - r.alphaMid) / (r.alphaSolid - 1)}), ${r.alphaMax}.0));
}

fn recPackQuat(basis: mat3x3f) -> vec2u {
  let u = basis[0];
  let v = basis[1];
  let n = basis[2];
  var q: vec4f;
  if (u.x + v.y + n.z > 0.0) { q = vec4f(v.z - n.y, n.x - u.z, u.y - v.x, 1.0 + u.x + v.y + n.z); }
  else if (u.x > v.y && u.x > n.z) { q = vec4f(1.0 + u.x - v.y - n.z, v.x + u.y, n.x + u.z, v.z - n.y); }
  else if (v.y > n.z) { q = vec4f(v.x + u.y, 1.0 + v.y - u.x - n.z, n.y + v.z, n.x - u.z); }
  else { q = vec4f(n.x + u.z, n.y + v.z, 1.0 + n.z - u.x - v.y, u.y - v.x); }
  q = normalize(q);
  var largest = 0u;
  for (var i = 1u; i < 4u; i++) { if (abs(q[i]) > abs(q[largest])) { largest = i; } }
  let scale = select(1.0, -1.0, q[largest] < 0.0) * ${Math.SQRT2 * r.quatMax};
  let rest = vec3f(q[(largest + 1u) & 3u], q[(largest + 2u) & 3u], q[(largest + 3u) & 3u]);
  let code = vec3u(clamp(floor(rest * scale + ${r.quatMax}.5), vec3f(0.0), vec3f(${r.quatMax * 2}.0)));
  return vec2u(largest | (code.x << ${r.quatC0Shift}u) | (code.y << ${r.quatC1Shift}u), code.z);
}

fn recPack(at: vec3f, basis: mat3x3f, scales: vec3f, color: u32, alpha: f32, flags: u32) -> array<u32, ${r.words}> {
  let turn = recPackQuat(mat3x3f(basis[0], basis[1] * select(1.0, -1.0, determinant(basis) < 0.0), basis[2]));
  let code = recPackAlpha(alpha);
  var record: array<u32, ${r.words}>;
  record[${r.posX}] = bitcast<u32>(at.x);
  record[${r.posY}] = bitcast<u32>(at.y);
  record[${r.posZ}] = bitcast<u32>(at.z);
  record[${r.quatLo}] = turn.x;
  record[${r.quatHiSx}] = turn.y | (recPackUf16(scales.x) << ${r.sxShift}u);
  record[${r.sySz}] = recPackUf16(scales.y) | (recPackUf16(scales.z) << ${r.szShift}u);
  record[${r.colorAlpha}] = (color & REC_COLOR_MASK) | ((code & ${r.alphaLoMask}u) << ${r.alphaLoShift}u);
  record[${r.meta}] = REC_OPACITY_MASK | flags | ((code >> 8u) << ${r.alphaHiShift}u);
  return record;
}
\`;
`;
}

const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
const targets = [
  [JS_OUT, renderJs(schema)],
  [RS_OUT, renderRust(schema)],
  [WGSL_OUT, renderWgsl(schema)],
  [RECORD_JS_OUT, renderRecordJs(schema)],
  [RECORD_GLSL_OUT, renderRecordGlsl(schema)],
  [RECORD_WGSL_OUT, renderRecordWgsl(schema)]
];
const check = process.argv.includes('--check');

if (check) {
  let failed = false;
  for (const [file, expected] of targets) {
    if (!existsSync(file)) {
      console.error(`Missing generated file: ${file}`);
      failed = true;
      continue;
    }
    const actual = readFileSync(file, 'utf8');
    if (actual !== expected) {
      console.error(`Schema drift in ${file} (${firstDiff(expected, actual)})`);
      failed = true;
    }
  }
  if (failed) process.exit(1);
} else {
  for (const [file, content] of targets) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}
