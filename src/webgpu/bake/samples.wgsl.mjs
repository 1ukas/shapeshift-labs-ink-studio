import { INSIDE_BASE, OUTSIDE_TOOLS, ROW } from './sample-rows.mjs';
import { overEach } from './stage.mjs';

export const BATCH = 1 << 20;
export const HASH_SLOTS = 1 << 21;

const rowKinds = Object.entries(ROW).map(([name, kind]) => `const ROW_${name}: u32 = ${kind}u;`).join('\n');
const dabCount = 'min(atomicLoad(&counters[COUNT_DABS]), params.dabCapacity)';

const kernels = [
  overEach('placeSamples', 'placeSample', `${BATCH}u`),
  overEach('approachOwnShape', 'approachOwn', 'atomicLoad(&counters[COUNT_CANDIDATES])'),
  overEach('settleSamples', 'settle', 'atomicLoad(&counters[COUNT_CANDIDATES])'),
  overEach('dropClaimed', 'claim', 'atomicLoad(&counters[COUNT_SETTLED])'),
  overEach('hashDabs', 'hashDab', dabCount),
  overEach('resolveDabs', 'resolveDab', dabCount),
  overEach('packSamples', 'packSample', dabCount)
].join('');

export const samplesWgsl = /* wgsl */ `
${rowKinds}
const ROW_KIND: u32 = 15u;
const OUTSIDE_TOOLS: u32 = ${OUTSIDE_TOOLS}u;
const INSIDE_BASE: u32 = ${INSIDE_BASE}u;
const TURN: f32 = 6.28318531;
const HALF_TURN: f32 = 3.14159265;
const GOLDEN_ANGLE: f32 = 2.399963;
const ROW_SPACING: f32 = 0.87;
const HALO: f32 = 1.0;

const OWN_STEPS: u32 = 8u;
const WHOLE_STEPS: u32 = 6u;
const SETTLE_STEPS: u32 = 7u;
const SETTLED: f32 = 0.004;
const SLOPE_PROBE: f32 = 0.012;
const FLATTEST_SLOPE: f32 = 0.6;
const RIVAL_MARGIN: f32 = 0.06;

const UNDECIDED: u32 = 0u;
const ALIVE: u32 = 1u;
const COVERED: u32 = 2u;
const MATERIAL_FAT: u32 = 16u;

struct Row { root: u32, shape: u32, kind: u32, first: u32, item: u32, n: u32, m: u32, count: u32, at: vec4f }
struct Sample { at: vec3f, order: u32, normal: vec3f, root: u32 }

@group(0) @binding(3) var<storage, read> rows: array<Row>;
@group(0) @binding(4) var<storage, read_write> candidates: array<Sample>;
@group(0) @binding(5) var<storage, read_write> settled: array<Sample>;
@group(0) @binding(6) var<storage, read_write> dabs: array<Sample>;
@group(0) @binding(7) var<storage, read_write> links: array<u32>;
@group(0) @binding(8) var<storage, read_write> heads: array<atomic<u32>>;
@group(0) @binding(9) var<storage, read_write> states: array<atomic<u32>>;
@group(0) @binding(13) var<storage, read_write> splats: array<array<u32, 8>>;
@group(0) @binding(14) var<storage, read_write> owners: array<u32>;

@compute @workgroup_size(1)
fn openBatch() {
  atomicAdd(&counters[COUNT_BATCH], 1u);
  atomicStore(&counters[COUNT_CANDIDATES], 0u);
  atomicStore(&counters[COUNT_SETTLED], 0u);
}

@compute @workgroup_size(1)
fn openRound() { atomicStore(&counters[COUNT_OPEN], 0u); }

fn rowOf(order: u32) -> u32 {
  var low = 0u;
  var high = params.rowCount;
  while (high - low > 1u) {
    let middle = (low + high) / 2u;
    if (rows[middle].first <= order) { low = middle; } else { high = middle; }
  }
  return low;
}

struct Place { at: vec3f, isUsed: bool }

fn placed(shape: u32, local: vec3f) -> Place {
  return Place(prims[shape].center + mat3x3f(prims[shape].u, prims[shape].v, prims[shape].w) * local, true);
}

fn onCircle(angle: f32, radius: f32) -> vec2f { return vec2f(cosine(angle), sine(angle)) * radius; }

fn onBall(i: u32, count: u32) -> vec3f {
  let y = 1.0 - 2.0 * (f32(i) + 0.5) / f32(count);
  let ring = onCircle(rounded(f32(i) * GOLDEN_ANGLE), sqrt(max(1.0 - y * y, 0.0)));
  return vec3f(ring.x, y, ring.y);
}

fn onBox(shape: u32, row: Row, i: u32) -> Place {
  let half = prims[shape].shape.xyz;
  let b = (row.item + 1u) % 3u;
  let c = (row.item + 2u) % 3u;
  var local: vec3f;
  local[row.item] = half[row.item] * (f32(i % 2u) * 2.0 - 1.0);
  local[b] = ((f32(i / 2u / row.m) + 0.5) / f32(row.n) * 2.0 - 1.0) * half[b];
  local[c] = ((f32(i / 2u % row.m) + 0.5) / f32(row.m) * 2.0 - 1.0) * half[c];
  return placed(shape, local);
}

fn onTube(row: Row, i: u32) -> Place {
  let s = row.item;
  let way = f3(s + 3u);
  let axis = way / sqrt(f(s + 6u));
  let level = length(axis.xz);
  var u = vec3f(1.0, 0.0, 0.0);
  if (level >= 1e-4) { u = vec3f(-axis.z / level, 0.0, axis.x / level); }
  let ring = onCircle((f32(i) + row.at.z) / f32(row.n) * TURN, row.at.y);
  return Place(f3(s) + way * row.at.x + u * ring.x + cross(axis, u) * ring.y, true);
}

fn onEdge(shape: u32, row: Row, i: u32) -> Place {
  let along = (f32(i / row.m) + 0.5) / f32(row.n);
  let depth = prims[shape].shape.x;
  let e = row.item;
  return placed(shape, vec3f(f(e) + f(e + 2u) * along, f(e + 1u) + f(e + 3u) * along, ((f32(i % row.m) + 0.5) / f32(row.m) - 0.5) * depth));
}

fn onCap(shape: u32, row: Row, i: u32, res: f32) -> Place {
  let at = row.at.xy + vec2f(f32(i / 2u / row.m) * res, f32(i / 2u % row.m) * (res * ROW_SPACING));
  if (outline(prims[shape].data, prims[shape].count, at) >= 0.0) { return Place(vec3f(0.0), false); }
  return placed(shape, vec3f(at, (f32(i % 2u) - 0.5) * prims[shape].shape.x));
}

fn onVault(shape: u32, row: Row, i: u32) -> Place {
  let e = prims[shape].data;
  let isAcross = row.item == 1u;
  let own = e + select(3u, 6u, isAcross);
  let other = e + select(6u, 3u, isAcross);
  let ownRange = e + select(9u, 11u, isAcross);
  let otherRange = e + select(11u, 9u, isAcross);
  let lift = f(e + 18u);
  let slack = f(e + 19u);
  let step = i / (row.m + 1u);
  let isRising = step <= row.n;
  let angle = f(own + 2u) * (f32(select(2u * row.n - step, step, isRising)) / f32(row.n));
  let arch = onCircle(angle, f(own + 1u) + lift);
  let offset = select(1.0, -1.0, isRising) * (arch.x - f(own));
  let along = f(otherRange) + (f(otherRange + 1u) - f(otherRange)) * f32(i % (row.m + 1u)) / f32(max(row.m, 1u));
  let isUsed = offset >= f(ownRange) - slack && offset <= f(ownRange + 1u) + slack
    && length(vec2f(abs(along) + f(other), arch.y)) - f(other + 1u) >= lift - f(e + 20u);
  let local = select(vec3f(offset, arch.y, along), vec3f(along, arch.y, offset), isAcross) - f3(e + 13u);
  return Place(placed(shape, local).at, isUsed);
}

fn groundZone(at: vec2f) -> u32 {
  for (var i = params.maskCount; i > 0u; i--) {
    let mask = params.maskPolys + (i - 1u) * MASK_POLY_STRIDE;
    if (at.x < f(mask + 3u) || at.y < f(mask + 4u) || at.x > f(mask + 5u) || at.y > f(mask + 6u)) { continue; }
    if (isInMask(params.maskVerts + world[mask], world[mask + 1u], at.x, at.y)) { return world[mask + 2u]; }
  }
  return NONE;
}

fn onGround(shape: u32, row: Row, i: u32, res: f32) -> Place {
  let e = prims[shape].data;
  let at = vec2f(rounded((row.at.x + f32(i)) * res) + row.at.z, row.at.y);
  if (groundZone(at) != 0u || isInPit(e, at.x, at.y)) { return Place(vec3f(0.0), false); }
  return Place(vec3f(at.x, heightAt(e, at.x, at.y), at.y), true);
}

fn onFace(shape: u32, row: Row, index: u32, res: f32) -> Place {
  let face = row.item;
  let across = 2u * row.n + 1u;
  let i = i32(index / across) - i32(row.n);
  let j = i32(index % across) - i32(row.n);
  let local = f3(face) * f(face + 3u) + f3(face + 4u) * ((f32(i) + f32(j & 1) * 0.5) * res) + f3(face + 7u) * (f32(j) * res * ROW_SPACING);
  let first = prims[shape].data;
  for (var other = first; other < first + prims[shape].count * POLY_FACE_FLOATS; other += POLY_FACE_FLOATS) {
    if (other != face && dot(f3(other), local) - f(other + 3u) > res * 0.3) { return Place(vec3f(0.0), false); }
  }
  return Place(prims[shape].center + local, true);
}

fn spacingOf(root: u32) -> f32 { return prims[root].res * select(1.0, 0.8, prims[root].bumpAmp > 0.0); }

fn placeOf(row: Row, i: u32) -> Place {
  let shape = row.shape;
  let res = spacingOf(row.root);
  switch (row.kind & ROW_KIND) {
    case ROW_BALL: { return placed(shape, onBall(i, row.n) * prims[shape].shape.xyz); }
    case ROW_SPHERE: { return Place(row.at.xyz + onBall(i, row.n) * row.at.w, true); }
    case ROW_BOX: { return onBox(shape, row, i); }
    case ROW_RING: {
      let ring = onCircle((f32(i) + row.at.z) / f32(row.n) * TURN, row.at.x);
      return placed(shape, vec3f(ring.x, row.at.y, ring.y));
    }
    case ROW_TORUS: {
      let section = onCircle(f32(i % row.m) / f32(row.m) * TURN, prims[shape].shape.y);
      let ring = onCircle(f32(i / row.m) / f32(row.n) * TURN, prims[shape].shape.x + section.x);
      return placed(shape, vec3f(ring.x, section.y, ring.y));
    }
    case ROW_TUBE_RING: { return onTube(row, i); }
    case ROW_EDGE: { return onEdge(shape, row, i); }
    case ROW_CAP: { return onCap(shape, row, i, res); }
    case ROW_VAULT: { return onVault(shape, row, i); }
    case ROW_ARC: {
      let angle = HALF_TURN * (f32(i) / f32(row.n) - 0.5);
      let ring = onCircle(angle, row.at.x);
      return placed(shape, vec3f(ring.x, row.at.y, ring.y));
    }
    case ROW_GROUND: { return onGround(shape, row, i, res); }
    default: { return onFace(shape, row, i, res); }
  }
}

// Samples of a cut that lie far inside a tool, or samples of a tool far outside the base, cannot reach the surface.
fn isCutAway(row: Row, at: vec3f) -> bool {
  if (row.kind <= ROW_KIND) { return false; }
  let base = prims[row.root].data;
  let isTool = (row.kind & INSIDE_BASE) != 0u;
  let margin = spacingOf(row.root) + prims[row.shape].reach;
  let first = select(base + 1u, base, isTool);
  let last = select(base + prims[row.root].count, base, isTool);
  for (var part = first; part <= last; part++) {
    let isFar = exceeds(part, at, select(0.0, margin, isTool));
    if (isFar && !isTool) { continue; }
    let distance = select(wholeShape(part, at), FAR, isFar);
    if (select(-distance, distance, isTool) > margin) { return true; }
  }
  return false;
}

fn isInWindow(at: vec3f, halo: f32) -> bool {
  return at.x >= params.lo.x - halo && at.x < params.hi.x + halo && at.z >= params.lo.z - halo && at.z < params.hi.z + halo;
}

fn placeSample(index: u32) {
  let order = (atomicLoad(&counters[COUNT_BATCH]) - 1u) * ${BATCH}u + index;
  if (order >= params.sampleCount) { return; }
  let row = rows[rowOf(order)];
  let place = placeOf(row, order - row.first);
  if (!place.isUsed || !isInWindow(place.at, HALO)) { return; }
  if (place.at.y < params.lo.y - HALO || place.at.y >= params.hi.y + HALO || isCutAway(row, place.at)) { return; }
  candidates[atomicAdd(&counters[COUNT_CANDIDATES], 1u)] = Sample(place.at, order, vec3f(0.0), row.root);
}

struct Slope { normal: vec3f, steepness: f32 }

fn slopeFrom(rise: vec3f, probe: f32) -> Slope {
  let size = length(rise);
  return Slope(rise / select(size, 1.0, size == 0.0), max(size / probe, FLATTEST_SLOPE));
}

fn probeOffset(probe: u32, size: f32) -> vec3f {
  var offset = vec3f(0.0);
  if (probe > 0u) { offset[probe - 1u] = size; }
  return offset;
}

struct Surface { at: vec3f, normal: vec3f, distance: f32 }

fn onOwnSurface(prim: u32, start: vec3f, probeSize: f32, tolerance: f32, steps: u32) -> Surface {
  var surface = Surface(start, vec3f(0.0, 1.0, 0.0), 0.0);
  for (var step = 0u; step <= steps; step++) {
    var rise = vec3f(0.0);
    for (var probe = 0u; probe < 4u; probe++) {
      let distance = shapeDistance(prim, surface.at + probeOffset(probe, probeSize));
      if (probe > 0u) { rise[probe - 1u] = distance - surface.distance; continue; }
      surface.distance = distance;
      if (step == steps) { return surface; }
    }
    let slope = slopeFrom(rise, probeSize);
    surface.normal = slope.normal;
    if (abs(surface.distance) < tolerance) { return surface; }
    surface.at -= slope.normal * (surface.distance / slope.steepness);
  }
  return surface;
}

fn keepDab(sample: Sample) {
  let slot = takeSlot(COUNT_DABS, params.dabCapacity, OVERFLOW_DABS);
  if (slot.isFree) { dabs[slot.index] = sample; }
}

fn isWhole(prim: u32) -> bool { return (prims[prim].flags & FLAG_WHOLE) != 0u; }

fn approachOwn(index: u32) {
  let root = candidates[index].root;
  if (!isWhole(root) && prims[root].reach == 0.0) { return; }
  let start = candidates[index].at;
  let limits = select(vec2f(0.006, 0.002), vec2f(SLOPE_PROBE, SETTLED), isWhole(root));
  let surface = onOwnSurface(root, start, limits.x, limits.y, select(OWN_STEPS, WHOLE_STEPS, isWhole(root)));
  candidates[index].at = surface.at;
  if (!isWhole(root)) { return; }
  candidates[index].root = NONE;
  if (abs(surface.distance) > prims[root].res * 0.5 || shownMaterial(root, surface.at) == NONE) { return; }
  keepDab(Sample(surface.at, candidates[index].order, surface.normal, root));
}

fn boxSlope(prim: u32, local: vec3f) -> vec3f {
  let shape = prims[prim].shape;
  let q = abs(local) - (shape.xyz - shape.w);
  let side = select(vec3f(1.0), vec3f(-1.0), local < vec3f(0.0));
  if (any(q > vec3f(0.0))) {
    let way = max(q, vec3f(0.0));
    let size = length(way);
    if (size < 0.02) { return vec3f(0.0); }
    return side * way / size;
  }
  var axis = 2u;
  if (q.x >= q.y && q.x >= q.z) { axis = 0u; } else if (q.y >= q.z) { axis = 1u; }
  let rest = max(q[(axis + 1u) % 3u], q[(axis + 2u) % 3u]);
  if (q[axis] - rest < 0.02 || abs(local[axis]) < 0.02) { return vec3f(0.0); }
  return probeOffset(axis + 1u, side[axis]);
}

fn groundSlope(e: u32, at: vec3f) -> Slope {
  let none = Slope(vec3f(0.0), 0.0);
  let size = vec2f(f(e + 3u), f(e + 4u));
  let place = (at.xz - vec2f(f(e), f(e + 1u))) / f(e + 2u);
  let t = fract(place);
  if (any(size < vec2f(2.0)) || any(place <= vec2f(0.02)) || any(place >= size - 1.02) || any(t <= vec2f(0.02)) || any(t >= vec2f(0.98))) { return none; }
  if (isInPit(e, at.x, at.z) || isInPit(e, at.x + 0.015, at.z) || isInPit(e, at.x, at.z + 0.015)) { return none; }
  let columns = u32(size.x);
  let i = e + HEIGHTFIELD_FLOATS + u32(f(e + 6u)) * 4u + u32(place.y) * columns + u32(place.x);
  let near = vec2f(f(i), f(i + 1u));
  let far = vec2f(f(i + columns), f(i + columns + 1u));
  let rise = vec2f(mix(near.y - near.x, far.y - far.x, t.y), mix(far.x - near.x, far.y - near.y, t.x)) / f(e + 2u);
  let steepness = sqrt(dot(rise, rise) + 1.0);
  return Slope(vec3f(-rise.x, 1.0, -rise.y) / steepness, max(HEIGHTFIELD_SLOPE * steepness, FLATTEST_SLOPE));
}

// The slope of a shape that stands alone, with a steepness of 0 where it has to be probed.
fn exactSlope(prim: u32, at: vec3f) -> Slope {
  let axes = mat3x3f(prims[prim].u, prims[prim].v, prims[prim].w);
  let way = at - prims[prim].center;
  let local = way * axes;
  let shape = prims[prim].shape;
  var normal = vec3f(0.0);
  switch (prims[prim].op) {
    case OP_BALL: {
      let size = length(way);
      if (shape.x == shape.y && shape.y == shape.z && size > 1e-4) { return Slope(way / size, 1.0); }
    }
    case OP_BOX: {
      if (shape.w == 0.0 || (prims[prim].flags & FLAG_TILE) == 0u) { normal = axes * boxSlope(prim, local); }
    }
    case OP_TORUS: {
      let radius = length(local.xz);
      let q = radius - shape.x;
      let size = length(vec2f(q, local.y));
      if (radius > 1e-4 && size > 1e-4) { normal = axes * vec3f(local.x * q / (size * radius), local.y / size, local.z * q / (size * radius)); }
    }
    case OP_HEIGHTFIELD: { return groundSlope(prims[prim].data, at); }
    default: {}
  }
  return Slope(normal, select(0.0, 1.0, any(normal != vec3f(0.0))));
}

fn isAlone(hit: Hit) -> bool {
  return hit.own != NONE && prims[hit.own].k == 0.0 && prims[hit.own].bumpAmp == 0.0
    && hit.rival > hit.distance + RIVAL_MARGIN && hit.distance < FIELD_LIMIT - RIVAL_MARGIN;
}

fn settle(index: u32) {
  var sample = candidates[index];
  if (sample.root == NONE) { return; }
  let root = sample.root;
  let layer = prims[root].layer;
  let outward = prims[root].res * 0.7 + prims[root].bumpAmp + prims[root].reach;
  let inward = outward + prims[root].k * 0.4;
  for (var step = 0u; step <= SETTLE_STEPS; step++) {
    var distance = 0.0;
    var rise = vec3f(0.0);
    var slope = Slope(vec3f(0.0), 0.0);
    for (var probe = 0u; probe < 4u; probe++) {
      let at = sample.at + probeOffset(probe, SLOPE_PROBE);
      let hit = fieldWithin(cellItems(params.far, at), layer, at, select(0.0, RIVAL_MARGIN, probe == 0u));
      if (probe > 0u) { rise[probe - 1u] = hit.distance - distance; continue; }
      distance = hit.distance;
      if (step == 0u && (distance > outward || distance < -inward)) { return; }
      if (step == SETTLE_STEPS && abs(distance) > SETTLED && (abs(distance) > prims[root].res * 0.5 || abs(distance) >= CLAIM_SURFACE_EPS)) { return; }
      if (isAlone(hit)) { slope = exactSlope(hit.own, at); }
      if (slope.steepness > 0.0) { break; }
    }
    if (slope.steepness == 0.0) { slope = slopeFrom(rise, SLOPE_PROBE); }
    if (abs(distance) <= SETTLED || step == SETTLE_STEPS) {
      if (abs(distance) > prims[root].res * 0.5) { return; }
      sample.normal = slope.normal;
      settled[atomicAdd(&counters[COUNT_SETTLED], 1u)] = sample;
      return;
    }
    sample.at -= slope.normal * (distance / slope.steepness);
  }
}

fn claim(index: u32) {
  let sample = settled[index];
  let layer = prims[sample.root].layer;
  let hit = fieldIn(cellItems(params.near, sample.at), layer, sample.at);
  if (hit.own == NONE || paintedBy(hit, sample.at) == NONE) { return; }
  if (!isClaimed(layer, sample.at, sample.normal)) { keepDab(sample); }
}

fn reachOf(dab: u32) -> f32 { return CLAIM_DAB_REACH_FACTOR * prims[dabs[dab].root].res; }

// Dabs of similar reach share a grid whose cells are at least twice that reach.
fn gridOf(reach: f32) -> u32 { return u32(frexp(2.0 * (reach + 2.0 * CLAIM_TOUCH)).exp + 16); }
fn cellSize(grid: u32) -> f32 { return ldexp(1.0, i32(grid) - 16); }

fn headOf(cell: vec3i, grid: u32) -> u32 {
  let mixed = vec3u(cell) * vec3u(73856093u, 19349663u, 83492791u);
  return ((mixed.x ^ mixed.y ^ mixed.z) + grid * 2654435761u) % ${HASH_SLOTS}u;
}

fn hashDab(index: u32) {
  let grid = gridOf(reachOf(index));
  atomicOr(&counters[COUNT_REACHES], 1u << grid);
  let head = headOf(vec3i(floor(dabs[index].at / cellSize(grid))), grid);
  links[index] = atomicExchange(&heads[head], index + 1u);
  atomicStore(&states[index], select(UNDECIDED, ALIVE, isWhole(dabs[index].root)));
}

fn covers(dab: u32, sample: Sample) -> bool {
  if (dabs[dab].order >= sample.order || dot(dabs[dab].normal, sample.normal) < CLAIM_DAB_NORMAL_DOT) { return false; }
  let way = sample.at - dabs[dab].at;
  let along = dot(way, sample.normal);
  let reach = reachOf(dab);
  return abs(along) < 2.0 * CLAIM_TOUCH && dot(way, way) - along * along < reach * reach;
}

// A dab lives if no living dab that was laid earlier covers it, which is settled once all earlier ones around it are.
fn resolveDab(index: u32) {
  if (atomicLoad(&states[index]) != UNDECIDED) { return; }
  let sample = dabs[index];
  var isOpen = false;
  for (var reaches = atomicLoad(&counters[COUNT_REACHES]); reaches != 0u; reaches &= reaches - 1u) {
    let grid = firstTrailingBit(reaches);
    let size = cellSize(grid);
    let low = vec3i(floor(sample.at / size - 0.5));
    for (var corner = 0u; corner < 8u; corner++) {
      let cell = low + vec3i(vec3u(corner, corner >> 1u, corner >> 2u) & vec3u(1u));
      for (var link = atomicLoad(&heads[headOf(cell, grid)]); link != 0u; link = links[link - 1u]) {
        let state = atomicLoad(&states[link - 1u]);
        if (state == COVERED || !covers(link - 1u, sample)) { continue; }
        if (state == ALIVE) { atomicStore(&states[index], COVERED); return; }
        isOpen = true;
      }
    }
  }
  if (isOpen) { atomicAdd(&counters[COUNT_OPEN], 1u); } else { atomicStore(&states[index], ALIVE); }
}

fn uprightBasis(normal: vec3f) -> mat3x3f {
  let u = normalize(select(vec3f(0.0, normal.z, -normal.y), vec3f(-normal.z, 0.0, normal.x), abs(normal.y) < 0.9));
  return mat3x3f(u, cross(normal, u), normal);
}

fn packSample(index: u32) {
  if (atomicLoad(&states[index]) != ALIVE) { return; }
  let sample = dabs[index];
  if (!isInWindow(sample.at, 0.0)) { return; }
  let layer = prims[sample.root].layer;
  var source = sample.root;
  if (!isWhole(source)) { source = sourceOf(fieldIn(cellItems(params.near, sample.at), layer, sample.at)); }
  let material = shownMaterial(source, sample.at);
  let tone = toneOf(layer, material, sample.at, sample.normal, UNKNOWN_SHADE);
  if (tone == HIDDEN) { return; }
  let slot = takeSlot(COUNT_SPLATS, params.splatCapacity, OVERFLOW_SPLATS);
  if (!slot.isFree) { return; }
  let res = prims[sample.root].res;
  let radius = res * select(params.fat, f(material + 6u), (world[material + 2u] & MATERIAL_FAT) != 0u);
  let hasNormal = any(sample.normal != vec3f(0.0));
  let basis = uprightBasis(select(vec3f(0.0, 0.0, 1.0), sample.normal, hasNormal));
  let thickness = select(radius, min(res * 0.3, prims[source].maxThickness), hasNormal);
  splats[slot.index] = recPack(sample.at, basis, vec3f(radius, radius, thickness), tone, REC_ALPHA_SOLID,
    emissiveFlag(tone) | select(0u, REC_FLAG_HAS_NORMAL, hasNormal));
  owners[slot.index] = prims[source].owner;
}
${kernels}`;
