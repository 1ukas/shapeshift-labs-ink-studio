import { SCHEMA } from './schema.mjs';

const { opcodes: OP } = SCHEMA;
const TURN = Math.fround(2 * Math.PI);
const ROW_SPACING = Math.fround(0.87);
const EDGE_FLOATS = 8;
const SEGMENT_FLOATS = 11;
const POLY_FACE_FLOATS = 11;
const STRAIGHT_JOINT = 0.95;
const SMALLEST_ACROSS = 1e-4;

const ROWS_AT_FIRST = 1 << 14;
const NOWHERE = [];

export const ROW_WORDS = 12;
export const SPAN_WORDS = 3;
export const ROW = {
  BALL: 0, SPHERE: 1, BOX: 2, RING: 3, TORUS: 4, TUBE_RING: 5, EDGE: 6, CAP: 7, VAULT: 8, ARC: 9, GROUND: 10, FACE: 11
};
export const OUTSIDE_TOOLS = 16;
export const INSIDE_BASE = 32;

// The counts decide how many samples a shape gets, so every step is rounded to 32 bits like in Rust.
const single = Math.fround;
const product = (a, b) => single(single(a) * single(b));
const quotient = (a, b) => single(single(a) / single(b));
const stepsIn = (length, res, fewest = 1) => Math.max(fewest, Math.ceil(quotient(length, res)));
const ringSteps = (radius, res, fewest) => stepsIn(product(TURN, radius), res, fewest);

function radiusAt(extras, { data, count }, t) {
  if (count === 0) return 0;
  const along = Math.min(Math.max(product(t, count - 1), 0), count - 1);
  const i = Math.floor(along);
  const start = extras[data + i];
  const end = extras[data + Math.min(i + 1, count - 1)];
  return single(start + product(single(end - start), single(along - i)));
}

// Rust adds up the steps of a cap, and joints of a pattern can lie closer to a step than that sum drifts.
function stepsUpTo(from, to, step) {
  const steps = [];
  for (let at = from; at <= to; at = single(at + step)) steps.push(at);
  return steps;
}

function ballRows({ shape: [rx, ry, rz] }, res, add) {
  const power = (a, b) => (a * b) ** 1.6;
  const area = 1.3 * 4 * Math.PI * ((power(rx, ry) + power(rx, rz) + power(ry, rz)) / 3) ** 0.625;
  add(ROW.BALL, { n: Math.ceil(area / (res * res)) });
}

function boxRows({ shape }, res, add) {
  const across = axis => Math.max(1, Math.round(quotient(2 * shape[axis % 3], res)));
  for (let axis = 0; axis < 3; axis++) {
    const [n, m] = [across(axis + 1), across(axis + 2)];
    add(ROW.BOX, { item: axis, n, m, count: 2 * n * m });
  }
}

function latheRows(prim, res, add, { extras }) {
  const height = prim.shape[0];
  const rings = Math.ceil(single(quotient(height, res) * 1.25));
  for (let ring = 0; ring < rings; ring++) {
    const t = quotient(ring + 0.5, rings);
    const radius = radiusAt(extras, prim, t);
    add(ROW.RING, { n: ringSteps(radius, res, 3), at: [radius, product(single(t - 0.5), height), ring * 0.5] });
  }
  for (const end of [0, 1]) {
    for (let radius = single(radiusAt(extras, prim, end) - single(res * 0.5)); radius > 0; radius = single(radius - res)) {
      add(ROW.RING, { n: ringSteps(radius, res), at: [radius, (end - 0.5) * height, 0] });
    }
  }
}

function torusRows({ shape: [major, minor] }, res, add) {
  const [n, m] = [ringSteps(single(major + minor), res, 0), ringSteps(minor, res, 4)];
  add(ROW.TORUS, { n, m, count: n * m });
}

function tubeRows({ data, count }, res, add, { extras }) {
  const sphere = at => add(ROW.SPHERE, { n: Math.ceil(quotient(product(product(12.6, at[3]), at[3]), product(res, res))), at });
  for (let segment = 0; segment < count; segment++) {
    const s = data + segment * SEGMENT_FLOATS;
    const [x, y, z, ax, ay, az, squared, start, end] = extras.subarray(s, s + SEGMENT_FLOATS);
    const length = single(Math.sqrt(squared));
    const rings = stepsIn(length, res);
    for (let ring = 0; ring < rings; ring++) {
      const t = quotient(ring + 0.5, rings);
      const radius = single(start + product(single(end - start), t));
      add(ROW.TUBE_RING, { item: s, n: ringSteps(radius, res, 3), at: [t, radius, ring * 0.5] });
    }
    if (segment === 0) continue;
    const [bx, by, bz, before] = extras.subarray(s - SEGMENT_FLOATS + 3, s - SEGMENT_FLOATS + 7);
    if ((bx * ax + by * ay + bz * az) / (Math.sqrt(before) * length) < STRAIGHT_JOINT) sphere([x, y, z, start]);
  }
  const caps = data + count * SEGMENT_FLOATS;
  sphere(extras.subarray(caps, caps + 4));
  sphere(extras.subarray(caps + 4, caps + 8));
}

function extrudeRows(prim, res, add, { extras, derived }) {
  const m = stepsIn(prim.shape[0], res);
  prim.edgeLengths.forEach((length, edge) => {
    const n = stepsIn(length, res);
    add(ROW.EDGE, { item: prim.data + edge * EDGE_FLOATS, n, m, count: n * m });
  });
  if (!prim.hasCaps) return;
  const [x0, y0, , x1, y1] = prim.local;
  const [columns, rows] = [stepsUpTo(x0, x1, res), stepsUpTo(y0, y1, product(res, ROW_SPACING))];
  add(ROW.CAP, { item: extras.length + derived.length, n: columns.length, m: rows.length, count: 2 * columns.length * rows.length });
  for (const step of [...columns, ...rows]) derived.push(step);
}

const archSteps = (radius, apex, lift, res) => stepsIn(product(single(radius + lift), apex), res, 2);

function vaultRows({ data }, res, add, { extras }) {
  const e = i => extras[data + i];
  [[4, 5, 11], [7, 8, 9]].forEach(([radius, apex, across], axis) => {
    const n = archSteps(e(radius), e(apex), e(18), res);
    const m = stepsIn(single(e(across + 1) - e(across)), res, 0);
    add(ROW.VAULT, { item: axis, n, m, count: (2 * n + 1) * (m + 1) });
  });
}

function domeRows({ data }, res, add, { extras }) {
  const [half, , shift, radius, apex, , , lift] = extras.subarray(data, data + 8);
  const n = archSteps(radius, apex, lift, res);
  const reach = single(radius + lift);
  for (let step = 0; step <= n; step++) {
    const angle = apex * step / n;
    const [across, height] = [reach * Math.cos(angle) - shift, reach * Math.sin(angle)];
    if (across < res * 0.5 || across > half + SMALLEST_ACROSS) continue;
    const m = Math.ceil(Math.PI * across / res);
    add(ROW.ARC, { n: m, count: m + 1, at: [across, height] });
  }
}

function groundRows({ data }, res, add, { extras }) {
  const [x0, z0, x1, z1] = extras.subarray(data + 7, data + 11);
  const spacing = product(res, ROW_SPACING);
  for (let row = Math.ceil(quotient(z0, spacing)); product(row, spacing) < z1; row++) {
    const shift = Math.abs(row % 2) * res * 0.5;
    const first = Math.ceil(quotient(single(x0 - shift), res));
    let end = first;
    while (single(product(end, res) + shift) < x1) end++;
    if (end > first) add(ROW.GROUND, { n: end - first, at: [first, product(row, spacing), shift] });
  }
}

function polyRows({ data, count }, res, add, { extras }) {
  for (let face = data; face < data + count * POLY_FACE_FLOATS; face += POLY_FACE_FLOATS) {
    const n = stepsIn(product(extras[face + 10], 2.4), res, 0);
    add(ROW.FACE, { item: face, n, count: (2 * n + 1) ** 2 });
  }
}

const ROWS_OF = {
  [OP.BALL]: ballRows, [OP.BOX]: boxRows, [OP.LATHE]: latheRows, [OP.TORUS]: torusRows, [OP.TUBE]: tubeRows, [OP.EXTRUDE]: extrudeRows,
  [OP.VAULT]: vaultRows, [OP.VAULT_DOME]: domeRows, [OP.HEIGHTFIELD]: groundRows, [OP.POLY]: polyRows
};

function createRowList() {
  let words = new Uint32Array(ROWS_AT_FIRST * ROW_WORDS);
  let places = new Float32Array(words.buffer);
  let end = 0;
  return {
    get count() { return end / ROW_WORDS; },
    add(root, shape, kind, item, n, m, count, at) {
      if (end === words.length) {
        const longer = new Uint32Array(words.length * 2);
        longer.set(words);
        words = longer;
        places = new Float32Array(words.buffer);
      }
      words[end] = root;
      words[end + 1] = shape;
      words[end + 2] = kind;
      words[end + 4] = item;
      words[end + 5] = n;
      words[end + 6] = m;
      words[end + 7] = count;
      for (let i = 0; i < at.length; i++) places[end + 8 + i] = at[i];
      end += ROW_WORDS;
    },
    finish: () => words.slice(0, end)
  };
}

// The samples of a shape in runs that a shader can count through, in the order in which Rust takes them.
// Each shape has a span of rows with its number of samples, and the box it lies in.
export function sampleRows(order, prims, extras, derived) {
  const rows = createRowList();
  const spans = new Uint32Array(order.length * SPAN_WORDS);
  const boxes = new Float64Array(order.length * 6);
  order.forEach((root, span) => {
    const prim = prims[root];
    const res = prim.bump[0] > 0 ? single(prim.res * single(0.8)) : prim.res;
    const first = rows.count;
    let samples = 0;
    const isMasked = prim.op === OP.CUT && extras[prim.extra + 1] !== 0;
    const parts = prim.op === OP.CUT ? prim.tools + 1 : 1;
    for (let part = 0; part < parts; part++) {
      const shape = prim.op === OP.CUT ? prim.children + part : root;
      const mask = isMasked ? (part === 0 ? OUTSIDE_TOOLS : INSIDE_BASE) : 0;
      const add = (kind, { item = 0, n = 0, m = 0, count = n, at = NOWHERE }) => {
        if (!count) return;
        rows.add(root, shape, kind | mask, item, n, m, count, at);
        samples += count;
      };
      ROWS_OF[prims[shape].op](prims[shape], res, add, { extras, derived });
    }
    spans.set([first, rows.count, samples], span * SPAN_WORDS);
    boxes.set(prim.world, span * 6);
  });
  return { rows: rows.finish(), spans, boxes };
}
