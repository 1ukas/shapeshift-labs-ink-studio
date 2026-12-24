import { boxInWorld, packShapes, readShapes } from './scene.mjs';
import { orderedLayers } from './search-grid.mjs';
import { SCHEMA } from './schema.mjs';

const { opcodes: OP } = SCHEMA;
const CASTS_NOTHING = 1 | 2 | 4;
const ENDLESS_RADIUS = 1e8;
const TOOL_PAD = 0.1;
const GROUND_PAD = 0.05;
const PIT_SLACK = 1;
const STEP_SCALE = 0.9;
const BUMP_STEP_SCALE = 0.8;
const SEGMENT_FLOATS = 11;
const DEPTH_SLICES = 1024;

export const CASTER_WORDS = 20;
export const CASTER = { MARCHED: 0, SHARP_BOX: 1, ROUND_BOX: 2, BALL: 3, SEGMENT: 4, OUTLINE: 5, GROUND: 6 };
export const BLOCK = 8;

const AXES = [0, 1, 2];
const grown = (box, pad) => box.map((v, i) => (i < 3 ? v - pad : v + pad));
const overlaps = (a, b) => AXES.every(i => a[i] <= b[i + 3] && a[i + 3] >= b[i]);
const shared = (a, b) => a.map((v, i) => (i < 3 ? Math.max(v, b[i]) : Math.min(v, b[i])));
const joined = (a, b) => a.map((v, i) => (i < 3 ? Math.min(v, b[i]) : Math.max(v, b[i])));
const EVERYWHERE = [-Infinity, -Infinity, -Infinity, Infinity, Infinity, Infinity];

function reachOf({ op, center, radius, box, k, bump }) {
  if (radius > ENDLESS_RADIUS) return EVERYWHERE;
  const pad = k + bump[0];
  if (op === OP.BOX || op === OP.CUT) return grown([...box], pad);
  return grown([...center, ...center], radius + pad);
}

function groundWithin({ extra }, extras, region) {
  const [x0, z0, cell, columns, rows, pitDepth, pitCount, ...edges] = extras.subarray(extra, extra + SEGMENT_FLOATS);
  const box = shared([edges[0], region[1], edges[1], edges[2], region[4], edges[3]], region);
  if (box[0] > box[3] || box[2] > box[5]) return null;
  const heights = extra + SEGMENT_FLOATS + pitCount * 4;
  const within = (value, count) => Math.min(Math.max(value, 0), count - 1);
  const [column0, column1] = [Math.floor((box[0] - x0) / cell), Math.ceil((box[3] - x0) / cell)].map(at => within(at, columns));
  const [row0, row1] = [Math.floor((box[2] - z0) / cell), Math.ceil((box[5] - z0) / cell)].map(at => within(at, rows));
  let low = Infinity;
  let high = -Infinity;
  for (let row = row0; row <= row1; row++) for (let column = column0; column <= column1; column++) {
    const height = extras[heights + row * columns + column];
    if (height <= pitDepth + PIT_SLACK) continue;
    low = Math.min(low, height);
    high = Math.max(high, height);
  }
  box[1] = Math.max(low - GROUND_PAD, region[1]);
  box[4] = Math.min(high + GROUND_PAD, region[4]);
  return box[1] <= box[4] ? box : null;
}

function segmentBox(extras, at) {
  const radius = Math.max(extras[at + 7], extras[at + 7] + extras[at + 10]);
  const ends = AXES.map(i => [extras[at + i], extras[at + i] + extras[at + 3 + i]]);
  return grown([...ends.map(([a, b]) => Math.min(a, b)), ...ends.map(([a, b]) => Math.max(a, b))], radius);
}

function kindOf({ op, bump, shape }) {
  if (bump[0] > 0) return CASTER.MARCHED;
  if (op === OP.BOX) return shape[3] === 0 ? CASTER.SHARP_BOX : CASTER.ROUND_BOX;
  if (op === OP.BALL) return CASTER.BALL;
  return op === OP.EXTRUDE ? CASTER.OUTLINE : CASTER.MARCHED;
}

function outlineBox(prim) {
  const [, round] = prim.shape;
  const [x0, y0, z0, x1, y1, z1] = prim.local;
  return boxInWorld({ ...prim, local: [x0 - round, y0 - round, z0, x1 + round, y1 + round, z1] });
}

// Neighbours in a layer that melt into each other are one caster, every other shape is its own.
function meltingGroups(positives, prims) {
  const groups = [];
  for (const index of positives) {
    const last = groups.at(-1);
    if (last && prims[last[0]].k > 0 && prims[last[0]].group === prims[index].group) last.push(index);
    else groups.push([index]);
  }
  return groups;
}

// What throws a moon shadow: the shapes of a level, each with the shapes cut out of it and the box it lies in.
export function prepareMoonCasters(packed, regions) {
  const shapes = readShapes(packed);
  const { ir, prims } = shapes;
  const { extras, materials } = ir;
  const level = regions.reduce(joined);
  const words = [];
  const members = [];
  const castsShadow = index => {
    const { mat } = prims[index];
    return mat > 0 && (materials[(mat - 1) * SCHEMA.materialStride + 2] & CASTS_NOTHING) === 0;
  };

  function add(kind, shape, box, within, { positives = [], tools = [] } = {}) {
    const clip = shared(box, within);
    if (AXES.some(i => clip[i] > clip[i + 3])) return;
    const near = grown(clip, TOOL_PAD);
    const cutting = tools.filter(({ reach }) => overlaps(reach, near)).map(({ index }) => index);
    const isBumpy = positives.some(index => prims[index].bump[0] > 0);
    const scale = isBumpy ? BUMP_STEP_SCALE : STEP_SCALE;
    words.push({ kind, shape, first: members.length, positives: positives.length, negatives: cutting.length, blend: positives.length > 1 ? prims[positives[0]].k : 0, clip, scale });
    for (const index of positives) members.push(index);
    for (const index of cutting) members.push(index);
  }

  function addGround(index, tools) {
    for (const region of regions) {
      const box = groundWithin(prims[index], extras, region);
      if (!box) continue;
      const isCut = tools.some(({ reach }) => overlaps(reach, grown(region, TOOL_PAD)));
      add(isCut ? CASTER.MARCHED : CASTER.GROUND, index, box, region, { positives: [index], tools });
    }
  }

  function addShape(index, tools) {
    const prim = prims[index];
    if (prim.op === OP.HEIGHTFIELD) return addGround(index, tools);
    const box = reachOf(prim);
    if (prim.op === OP.TUBE && prim.bump[0] === 0 && !tools.some(({ reach }) => overlaps(reach, grown(shared(box, level), TOOL_PAD)))) {
      for (let segment = 0; segment < prim.count; segment++) {
        const at = prim.data + segment * SEGMENT_FLOATS;
        add(CASTER.SEGMENT, at, segmentBox(extras, at), level);
      }
      return;
    }
    const kind = kindOf(prim);
    add(kind, index, kind === CASTER.OUTLINE ? shared(box, outlineBox(prim)) : box, level, { positives: [index], tools });
  }

  for (const { positives, negatives } of orderedLayers(ir.layers, prims)) {
    const tools = negatives.map(index => ({ index, reach: reachOf(prims[index]) }));
    for (const group of meltingGroups(positives.filter(castsShadow), prims)) {
      if (group.length === 1) addShape(group[0], tools);
      else add(CASTER.MARCHED, group[0], group.map(index => reachOf(prims[index])).reduce(joined), level, { positives: group, tools });
    }
  }
  return { ...packShapes(shapes), casters: packCasters(words), members: Uint32Array.from(members) };
}

function packCasters(casters) {
  const words = new Uint32Array(casters.length * CASTER_WORDS);
  const floats = new Float32Array(words.buffer);
  casters.forEach(({ kind, shape, first, positives, negatives, blend, clip, scale }, i) => {
    const at = i * CASTER_WORDS;
    words.set([kind, shape, first, positives, negatives], at);
    floats[at + 5] = blend;
    floats.set(clip.slice(0, 3), at + 8);
    floats.set(clip.slice(3, 6), at + 12);
    floats[at + 15] = scale;
  });
  return words;
}

// Lays the casters out on the moon map as seen along its rays: nearer ones first, each with the blocks of texels it covers.
export function aimCasters(casters, { origin, right, up, rayDir, texel, width, height, maxDepth }) {
  const floats = new Float32Array(casters.buffer, casters.byteOffset, casters.length);
  const extent = (at, axis, bound) => {
    let sum = 0;
    for (let i = 0; i < 3; i++) sum += (floats[at + (axis[i] * bound > 0 ? 12 : 8) + i] - origin[i]) * axis[i];
    return sum;
  };
  const count = casters.length / CASTER_WORDS;
  const nearest = new Float32Array(count);
  const starts = new Uint32Array(DEPTH_SLICES + 1);
  const sliceOf = depth => Math.min(DEPTH_SLICES - 1, Math.max(0, Math.floor(depth / maxDepth * DEPTH_SLICES)));
  for (let i = 0; i < count; i++) {
    nearest[i] = extent(i * CASTER_WORDS, rayDir, -1);
    starts[sliceOf(nearest[i]) + 1]++;
  }
  for (let slice = 0; slice < DEPTH_SLICES; slice++) starts[slice + 1] += starts[slice];
  const order = new Uint32Array(count);
  for (let i = 0; i < count; i++) order[starts[sliceOf(nearest[i])]++] = i;

  const words = new Uint32Array(casters.length);
  const aimed = new Float32Array(words.buffer);
  let to = 0;
  let blocks = 0;
  for (const i of order) {
    const at = i * CASTER_WORDS;
    const x0 = Math.max(0, Math.floor(extent(at, right, -1) / texel));
    const x1 = Math.min(width - 1, Math.ceil(extent(at, right, 1) / texel));
    const y0 = Math.max(0, Math.floor(extent(at, up, -1) / texel));
    const y1 = Math.min(height - 1, Math.ceil(extent(at, up, 1) / texel));
    if (x0 > x1 || y0 > y1) continue;
    for (let word = 0; word < 16; word++) words[to + word] = casters[at + word];
    words[to + 7] = blocks;
    aimed[to + 11] = nearest[i];
    words[to + 16] = x0;
    words[to + 17] = y0;
    words[to + 18] = x1 - x0 + 1;
    words[to + 19] = y1 - y0 + 1;
    blocks += Math.ceil(words[to + 18] / BLOCK) * Math.ceil(words[to + 19] / BLOCK);
    to += CASTER_WORDS;
  }
  return { words: words.subarray(0, to), count: to / CASTER_WORDS, blocks };
}
