import { SCHEMA } from './schema.mjs';
import { buildSearchGrid, orderedLayers } from './search-grid.mjs';
import { noiseTables } from './noise-tables.mjs';
import { sampleRows } from './sample-rows.mjs';

const { opcodes: OP, primFlags: FLAG } = SCHEMA;
const OP_NAMES = Object.fromEntries(Object.entries(OP).map(([name, op]) => [op, name]));
const SMALLEST_LENGTH = 2 * SCHEMA.tileLayout.smallestHalf;
const FACET_SAG = SCHEMA.tileLayout.facetSag;

export const PARAM_BYTES = 256;

const MATERIAL_SKIP = 2;
const PRIM_WORDS = 40;
const SOURCE_WORDS = 8;
const SEGMENT_FLOATS = 11;
const VAULT_FLOATS = 21;
const DOME_FLOATS = 8;
const HEIGHTFIELD_FLOATS = 11;
const CHILD_FLOATS = 20;
const BEVEL_SLOPE = 0.577;
const LATHE_SLOPE = 0.8;
const HEIGHTFIELD_SLOPE = 0.7;
const LOOSE_SLOPE = 0.5;
const ENDLESS = 1e9;
export const NEAR_REACH = 0.1;
const LEAST_SKY_REACH = 0.43;
const NEAR_CELL = 0.5;
const SKY_CELL = 1;

export const FACE = { BOX: 0, EDGE: 1, CAP: 2, TUBE_SIDE: 3, TUBE_CAP: 4 };
export const FLIPPED = 8;

function openIr(packed) {
  const header = new Uint32Array(packed.buffer, packed.byteOffset, SCHEMA.headerStride);
  if (header[0] !== SCHEMA.magic || header[1] !== SCHEMA.version) throw new Error('GPU bake: this is not a current Bake IR');
  const u32 = (offset, length) => new Uint32Array(packed.buffer, packed.byteOffset + offset, length);
  const f32 = (offset, length) => new Float32Array(packed.buffer, packed.byteOffset + offset, length);
  const config = header[18];
  const settings = u32(config, SCHEMA.configHeaderStride);
  const paletteAt = config + SCHEMA.configHeaderStride * 4;
  return {
    primCount: header[4],
    layers: u32(header[3], header[2] * SCHEMA.layerStride),
    meta: u32(header[5], header[4] * SCHEMA.primMetaStride),
    floats: f32(header[6], header[4] * SCHEMA.primFloatStride),
    extras: f32(header[8], header[7]),
    maskPolys: u32(header[10], header[9] * SCHEMA.maskPolyStride),
    maskVerts: u32(header[12], header[11]),
    materials: u32(header[14], header[13] * SCHEMA.materialStride),
    materialFloats: u32(header[16], header[15]),
    palette: u32(paletteAt, settings[0]),
    paths: u32(paletteAt + settings[0] * 4, settings[1] * 5),
    settings,
    light: f32(config, SCHEMA.configHeaderStride)
  };
}

function readPrims(ir) {
  const { meta, floats, extras } = ir;
  const prims = [];
  const layerOf = index => meta[index * SCHEMA.primMetaStride + 2];
  for (let index = 0; index < ir.primCount; index++) {
    const m = index * SCHEMA.primMetaStride;
    const f = index * SCHEMA.primFloatStride;
    prims.push({
      op: meta[m], flags: meta[m + 1], layer: meta[m + 2], owner: meta[m + 3], mat: meta[m + 4],
      extra: meta[m + 5], extraCount: meta[m + 6], group: meta[m + 7],
      center: floats.subarray(f, f + 3), radius: floats[f + 3], res: floats[f + 4], k: floats[f + 5], maxThickness: floats[f + 6],
      bump: floats.subarray(f + 7, f + 10), box: floats.subarray(f + 10, f + 16), reach: floats[f + 16]
    });
  }
  for (let index = 0; index < ir.primCount; index++) {
    const cut = prims[index];
    if (cut.op !== OP.CUT) continue;
    cut.children = prims.length;
    cut.tools = extras[cut.extra + 2] - 1;
    let at = cut.extra + 3;
    for (let child = 0; child <= cut.tools; child++) {
      if (extras[at] === OP.CUT) throw new Error('GPU bake: a cut inside a cut is not supported');
      prims.push({
        op: extras[at], flags: extras[at + 1], layer: layerOf(index), owner: cut.owner, mat: extras[at + 2],
        extra: at + CHILD_FLOATS, extraCount: extras[at + 19], group: cut.group,
        center: extras.subarray(at + 3, at + 6), radius: extras[at + 6], k: extras[at + 7], res: extras[at + 8],
        box: extras.subarray(at + 9, at + 15), bump: extras.subarray(at + 15, at + 18), reach: extras[at + 18]
      });
      at += CHILD_FLOATS + extras[at + 19];
    }
  }
  return prims;
}

function readOutline(prim, extras, derived) {
  const [depth, round, skipCaps, loopCount] = extras.subarray(prim.extra, prim.extra + 4);
  let at = prim.extra + 4 + (prim.flags & FLAG.HAS_AXES ? 9 : 0);
  const lo = [Infinity, Infinity];
  const hi = [-Infinity, -Infinity];
  prim.data = extras.length + derived.length;
  prim.count = 0;
  prim.edgeLengths = [];
  for (let loop = 0; loop < loopCount; loop++) {
    const count = extras[at++];
    for (let i = 0; i < count; i++) {
      const from = at + i * 2;
      const to = at + ((i + 1) % count) * 2;
      const [x, y] = [extras[from], extras[from + 1]];
      const ex = Math.fround(extras[to] - x);
      const ey = Math.fround(extras[to + 1] - y);
      const squared = Math.fround(Math.fround(ex * ex) + Math.fround(ey * ey));
      derived.push(x, y, ex, ey, squared ? 1 / squared : 0, ey ? ex / ey : 0, extras[to + 1], 0);
      prim.edgeLengths.push(Math.hypot(ex, ey));
      lo[0] = Math.min(lo[0], x); lo[1] = Math.min(lo[1], y);
      hi[0] = Math.max(hi[0], x); hi[1] = Math.max(hi[1], y);
    }
    prim.count += count;
    at += count * 2;
  }
  derived.push(...lo, ...hi);
  prim.hasCaps = !skipCaps;
  prim.shape = [depth, round];
  prim.local = [lo[0], lo[1], -depth / 2, hi[0], hi[1], depth / 2];
}

const centered = (x, y, z) => [-x, -y, -z, x, y, z];

function tubeBox(extras, first, count) {
  const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let s = first; s < first + count * SEGMENT_FLOATS; s += SEGMENT_FLOATS) {
    const radius = Math.max(extras[s + 7], extras[s + 7] + extras[s + 10]);
    for (let i = 0; i < 3; i++) {
      const [from, to] = [extras[s + i], extras[s + i] + extras[s + 3 + i]];
      box[i] = Math.min(box[i], Math.min(from, to) - radius);
      box[i + 3] = Math.max(box[i + 3], Math.max(from, to) + radius);
    }
  }
  return box;
}

// Fills in the data offsets, the axes and a box outside which the distance is at least `slope` times the way to the box.
function describe(prim, extras, derived) {
  const e = prim.extra;
  const axesAfter = {
    [OP.BOX]: 4, [OP.BALL]: 3, [OP.TORUS]: 2, [OP.EXTRUDE]: 4, [OP.LATHE]: 2 + extras[e + 1],
    [OP.VAULT]: VAULT_FLOATS, [OP.VAULT_DOME]: DOME_FLOATS
  }[prim.op];
  if (prim.flags & FLAG.HAS_AXES && axesAfter !== undefined) prim.axes = extras.subarray(e + axesAfter, e + axesAfter + 9);
  prim.data = e;
  prim.count = 0;
  prim.shape = [];
  prim.slope = 1;
  switch (prim.op) {
    case OP.BOX:
      prim.shape = extras.subarray(e, e + 4);
      prim.local = centered(...extras.subarray(e, e + 3));
      if (prim.flags & FLAG.TILE) prim.slope = BEVEL_SLOPE;
      break;
    case OP.BALL:
      prim.shape = extras.subarray(e, e + 3);
      prim.local = centered(...prim.shape);
      prim.slope = Math.min(...prim.shape) / Math.max(...prim.shape);
      break;
    case OP.LATHE: {
      prim.data = e + 2;
      prim.count = extras[e + 1];
      prim.shape = [extras[e]];
      const radius = Math.max(0, ...extras.subarray(prim.data, prim.data + prim.count));
      prim.local = centered(radius, extras[e] / 2, radius);
      prim.slope = LATHE_SLOPE;
      break;
    }
    case OP.TUBE:
      prim.data = e + 1;
      prim.count = extras[e];
      prim.world = tubeBox(extras, prim.data, prim.count);
      break;
    case OP.TORUS:
      prim.shape = extras.subarray(e, e + 2);
      prim.local = centered(extras[e] + extras[e + 1], extras[e + 1], extras[e] + extras[e + 1]);
      break;
    case OP.EXTRUDE:
      readOutline(prim, extras, derived);
      break;
    case OP.HEIGHTFIELD: {
      const first = e + HEIGHTFIELD_FLOATS + extras[e + 6] * 4;
      let top = extras[e + 5];
      for (let i = first; i < first + extras[e + 3] * extras[e + 4]; i++) top = Math.max(top, extras[i]);
      prim.world = [-ENDLESS, -ENDLESS, -ENDLESS, ENDLESS, top, ENDLESS];
      prim.slope = HEIGHTFIELD_SLOPE;
      break;
    }
    case OP.POLY:
      prim.data = e + 2;
      prim.count = extras[e + 1];
      prim.shape = [extras[e]];
      prim.world = prim.box;
      prim.slope = LOOSE_SLOPE;
      break;
    case OP.VAULT:
    case OP.VAULT_DOME:
      prim.world = prim.box;
      prim.slope = LOOSE_SLOPE;
      break;
    case OP.CUT:
      prim.data = prim.children;
      prim.count = prim.tools;
      prim.shape = [extras[e]];
      break;
    default:
      throw new Error(`GPU bake: shape kind ${OP_NAMES[prim.op] ?? prim.op} is not supported`);
  }
}

export function boxInWorld({ center, axes, local }) {
  const box = [];
  for (let i = 0; i < 3; i++) {
    let low = center[i];
    let high = center[i];
    for (let axis = 0; axis < 3; axis++) {
      const along = axes ? axes[axis * 3 + i] : +(axis === i);
      low += Math.min(along * local[axis], along * local[axis + 3]);
      high += Math.max(along * local[axis], along * local[axis + 3]);
    }
    box[i] = low;
    box[i + 3] = high;
  }
  return box;
}

function bound(prim, prims) {
  if (prim.op === OP.CUT) {
    const base = prims[prim.children];
    Object.assign(prim, { world: base.world, slope: base.slope, sag: base.sag + prim.bump[0] });
    return;
  }
  prim.world ??= boxInWorld(prim);
  prim.sag = prim.bump[0];
}

function hasFlatFaces(prim, prims) {
  if (prim.bump[0] !== 0) return false;
  if (prim.op === OP.BOX || prim.op === OP.TUBE) return true;
  if (prim.op === OP.EXTRUDE) return prim.shape[1] === 0;
  if (prim.op !== OP.CUT || prim.shape[0] !== 0) return false;
  return prims.slice(prim.children, prim.children + prim.tools + 1).every(child => hasFlatFaces(child, prims));
}

const isTiled = (prim, prims) =>
  (prim.flags & FLAG.TILE) !== 0 && (prim.flags & FLAG.WHOLE) === 0 && prim.k === 0 && prim.reach === 0 && hasFlatFaces(prim, prims);

const facetsOfCircle = radius => Math.max(6, Math.ceil(Math.PI / Math.acos(radius / (radius + FACET_SAG))));

function addFaces(root, shapeIndex, flip, { prims, extras }, sources) {
  const shape = prims[shapeIndex];
  const add = (kind, item, i = 0, n = 0, j = 0, m = 0) => sources.push(root, shapeIndex, kind | flip, item, i, n, j, m);
  if (shape.op === OP.BOX) {
    const count = shape.shape[3] === 0 ? 6 : 18;
    for (let item = 0; item < count; item++) add(FACE.BOX, item);
  } else if (shape.op === OP.EXTRUDE) {
    shape.edgeLengths.forEach((length, edge) => { if (length >= SMALLEST_LENGTH) add(FACE.EDGE, edge); });
    if (shape.hasCaps) [0, 1].forEach(side => add(FACE.CAP, side));
  } else if (shape.op === OP.TUBE) {
    for (let segment = 0; segment < shape.count; segment++) {
      const s = shape.data + segment * SEGMENT_FLOATS;
      if (Math.sqrt(extras[s + 6]) < SMALLEST_LENGTH) continue;
      const [start, widening] = [extras[s + 7], extras[s + 10]];
      const rings = Math.max(1, Math.ceil(Math.abs(widening) / (2 * FACET_SAG)));
      for (let ring = 0; ring < rings; ring++) {
        const sides = facetsOfCircle(start + widening * (ring + 0.5) / rings);
        for (let side = 0; side < sides; side++) add(FACE.TUBE_SIDE, segment, ring, rings, side, sides);
      }
      [start, start + widening].forEach((radius, end) => {
        const sides = facetsOfCircle(radius);
        const bands = Math.ceil(sides / 4);
        for (let band = 0; band < bands; band++) {
          for (let side = 0; side < sides; side++) add(FACE.TUBE_CAP, segment * 2 + end, band, bands, side, sides);
        }
      });
    }
  } else {
    addFaces(root, shape.children, flip, { prims, extras }, sources);
    for (let tool = 1; tool <= shape.tools; tool++) addFaces(root, shape.children + tool, flip ^ FLIPPED, { prims, extras }, sources);
  }
}

const isShown = ({ mat }, ir) => mat > 0 && (ir.materials[(mat - 1) * SCHEMA.materialStride + 2] & MATERIAL_SKIP) === 0;

function faceSources(ir, prims) {
  const sources = [];
  for (let index = 0; index < ir.primCount; index++) {
    const prim = prims[index];
    if (!isShown(prim, ir) || !isTiled(prim, prims)) continue;
    addFaces(index, index, prim.flags & FLAG.NEG ? FLIPPED : 0, { prims, extras: ir.extras }, sources);
  }
  return Uint32Array.from(sources);
}

// Which of two samples stays depends on the order in which Rust visits the shapes.
function sampledPrims(ir, prims) {
  return orderedLayers(ir.layers, prims).flatMap(({ positives, negatives }) => [...positives, ...negatives])
    .filter(index => isShown(prims[index], ir) && !isTiled(prims[index], prims));
}

function packPrims(prims) {
  const words = new Uint32Array(prims.length * PRIM_WORDS);
  const floats = new Float32Array(words.buffer);
  prims.forEach((prim, index) => {
    const at = index * PRIM_WORDS;
    words.set([prim.op, prim.flags, prim.layer, prim.owner, prim.mat, prim.group, prim.data, prim.count], at);
    const axes = prim.axes ?? [1, 0, 0, 0, 1, 0, 0, 0, 1];
    floats.set(prim.center, at + 8);
    floats[at + 11] = prim.k;
    floats.set(axes.slice(0, 3), at + 12);
    floats[at + 15] = prim.slope;
    floats.set(axes.slice(3, 6), at + 16);
    floats[at + 19] = prim.sag;
    floats.set(axes.slice(6, 9), at + 20);
    floats[at + 23] = prim.res;
    floats.set(prim.world.slice(0, 3), at + 24);
    floats[at + 27] = prim.bump[0];
    floats.set(prim.world.slice(3, 6), at + 28);
    floats[at + 31] = prim.bump[1];
    floats.set(prim.shape, at + 32);
    floats[at + 36] = prim.bump[2];
    floats[at + 37] = prim.flags & FLAG.HAS_MAX_THICKNESS ? prim.maxThickness : ENDLESS;
    floats[at + 38] = prim.reach;
    floats[at + 39] = prim.radius;
  });
  return words;
}

function joinWords(parts) {
  const offsets = {};
  let length = 0;
  for (const [name, part] of Object.entries(parts)) {
    offsets[name] = length;
    length += part.length;
  }
  const words = new Uint32Array(Math.max(1, length));
  for (const [name, part] of Object.entries(parts)) words.set(new Uint32Array(part.buffer, part.byteOffset, part.length), offsets[name]);
  return { words, offsets };
}

// A shape with broken numbers has no box and leaves no splats in Rust either.
const hasPlace = ({ world }) => world[0] <= world[3];

// The farthest from the surface that a sample still starts its way to it.
const farthestStart = shapes => shapes.reduce((most, { res, bump, reach }) => Math.max(most, res * 0.7 + bump[0] + reach), LEAST_SKY_REACH);

export function readShapes(packed) {
  const ir = openIr(packed);
  const prims = readPrims(ir);
  const derived = [];
  for (const prim of prims) describe(prim, ir.extras, derived);
  for (const prim of prims.slice(ir.primCount)) bound(prim, prims);
  for (const prim of prims.slice(0, ir.primCount)) bound(prim, prims);
  return { ir, prims, derived };
}

// Everything a shader needs to measure the distance to a shape. The world buffer holds the pieces of `world` one after the other, the `tables` last.
function packShapes({ ir, prims, derived }, tables) {
  const { words, offsets } = joinWords({
    floats: ir.extras,
    derived: Float32Array.from(derived),
    materials: ir.materials,
    materialFloats: ir.materialFloats,
    palette: ir.palette,
    paths: ir.paths,
    maskPolys: ir.maskPolys,
    maskVerts: ir.maskVerts,
    ...noiseTables(ir.settings[10])
  });
  let end = words.length;
  for (const [name, table] of Object.entries(tables)) {
    offsets[name] = end;
    end += table.length;
  }
  return {
    prims: packPrims(prims),
    world: [words, ...Object.values(tables)],
    offsets,
    pathCount: ir.settings[1],
    paletteCount: ir.settings[0],
    maskCount: ir.maskPolys.length / SCHEMA.maskPolyStride
  };
}

export function writeTablePlaces(words, { offsets, pathCount, paletteCount, maskCount }) {
  words.set([
    offsets.materials, offsets.materialFloats, offsets.palette, offsets.paths,
    offsets.maskPolys, offsets.maskVerts, offsets.noiseOrder, offsets.noiseValues,
    pathCount, paletteCount, maskCount
  ], 40);
}

const placeOf = ({ origin, cell, dims }) => ({ origin, cell, dims });

export function prepareScene(shapes, wasm) {
  const { ir, prims } = shapes;
  const near = buildSearchGrid(wasm, ir.layers, prims, NEAR_REACH, NEAR_CELL);
  const sampled = sampledPrims(ir, prims).filter(shape => hasPlace(prims[shape]));
  const sky = buildSearchGrid(wasm, ir.layers, prims, farthestStart(sampled.map(shape => prims[shape])), SKY_CELL);
  const samples = sampleRows(sampled, prims, ir.extras, shapes.derived);
  return {
    ...packShapes(shapes, {
      nearBricks: near.bricks,
      nearCells: near.cells,
      nearItems: near.items,
      skyBricks: sky.bricks,
      skyCells: sky.cells,
      skyItems: sky.items
    }),
    sources: faceSources(ir, prims),
    sourceWords: SOURCE_WORDS,
    samples,
    grids: { near: placeOf(near), sky: placeOf(sky) },
    light: ir.light.slice(),
    hasSun: ir.settings[11] === 1
  };
}
