import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA_PATH = join(ROOT, 'crates/ink-bake/schema.json');
const JS_OUT = join(ROOT, 'src/bake-schema.js');
const RS_OUT = join(ROOT, 'crates/ink-bake/src/schema.rs');
const WGSL_OUT = join(ROOT, 'src/webgpu/bake/schema.mjs');
const CONSTANT_GROUPS = [['tileLayout', 'f32'], ['tileCounts', 'usize'], ['shading', 'f32']];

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
    `  normalStride: ${schema.normalStride},`,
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
    `pub const NORMAL_STRIDE: usize = ${schema.normalStride};`,
    `pub const LOD_VOXELS: [f32; ${schema.lodVoxels.length}] = [${schema.lodVoxels.map(formatRsFloat).join(', ')}];`,
    `pub const LOD_VOXELS_F64: [f64; ${schema.lodVoxels.length}] = [${schema.lodVoxels.map(formatRsFloat).join(', ')}];`,
    `pub const HEADER_STRIDE: usize = ${schema.headerStride};`,
    `pub const LAYER_STRIDE: usize = ${schema.layerStride};`,
    `pub const PRIM_META_STRIDE: usize = ${schema.primMetaStride};`,
    `pub const PRIM_FLOAT_STRIDE: usize = ${schema.primFloatStride};`,
    `pub const MASK_POLY_STRIDE: usize = ${schema.maskPolyStride};`,
    `pub const MATERIAL_STRIDE: usize = ${schema.materialStride};`,
    `pub const CONFIG_HEADER_STRIDE: usize = ${schema.configHeaderStride};`,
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
      lines.push(`    pub const ${toScreamingSnake(name)}: ${type} = ${type === 'f32' ? formatRsFloat(value) : value};`);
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
    ...CONSTANT_GROUPS.flatMap(([group, type]) => named('', group, type === 'f32' ? 'f32' : 'u32'))
  ];
  const { magic, version, opcodes, patterns, primFlags, tileLayout, tileCounts } = schema;
  return [
    `export const SCHEMA = ${JSON.stringify({ magic, version, ...strides, opcodes, patterns, primFlags, tileLayout, tileCounts }, null, 2)};`,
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

const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
const targets = [
  [JS_OUT, renderJs(schema)],
  [RS_OUT, renderRust(schema)],
  [WGSL_OUT, renderWgsl(schema)]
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
