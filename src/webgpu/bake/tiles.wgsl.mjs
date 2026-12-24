import { FACE, FLIPPED } from './scene.mjs';
import { SCHEMA } from './schema.mjs';

const LANES = 256;
export const GROUPS = 1024;
export const DIVIDE_GROUPS = 4096;
const BISECT_PHASES = 2;
const AXIS_LANES = 2 ** (SCHEMA.tileCounts.bisections / BISECT_PHASES);
const DIVIDE_LANES = 2 * AXIS_LANES;
export const COUNTERS = ['faces', 'patches', 'next', 'samples', 'touching', 'mixed', 'tiles', 'overflow'];

const FLOAT_STEP = 2 ** -23;
const SCAN_STEP = Math.fround(SCHEMA.tileLayout.scanStep);
// A shader may round a division either way, so the largest size that Rust scans in n steps is worked out here.
const scanLimits = Array.from({ length: SCHEMA.tileCounts.maxScan + 1 }, (_, steps) => {
  let size = Math.fround(steps * SCAN_STEP * (1 + 4 * FLOAT_STEP));
  while (Math.fround(size / SCAN_STEP) > steps) size = Math.fround(size * (1 - FLOAT_STEP / 2));
  return `${size}f`;
}).join(', ');

const counterNames = COUNTERS.map((name, i) => `const COUNT_${name.toUpperCase()}: u32 = ${i}u;`).join('\n');
const faceKinds = Object.entries(FACE).map(([name, kind]) => `const FACE_${name}: u32 = ${kind}u;`).join('\n');

// Chrome spends 0.35 ms on every indirect dispatch, so each pass runs the same lanes and they stride through its list.
const overEach = (kernel, item, count) => /* wgsl */ `
@compute @workgroup_size(${LANES})
fn ${kernel}(@builtin(global_invocation_id) id: vec3u) {
  let count = ${count};
  for (var index = id.x; index < count; index += ${LANES * GROUPS}u) { ${item}(index); }
}
`;

const kernels = [
  overEach('openFaces', 'openFace', 'params.sourceCount'),
  overEach('cutStrips', 'cutStrip', 'atomicLoad(&counters[COUNT_FACES])'),
  overEach('cutPatches', 'cutPatch', 'atomicLoad(&counters[COUNT_PATCHES])'),
  overEach('spreadSamples', 'spreadPatch', 'atomicLoad(&counters[COUNT_PATCHES])'),
  overEach('lookAtFields', 'lookAtSample', 'min(atomicLoad(&counters[COUNT_SAMPLES]), params.sampleCapacity)'),
  overEach('paintTouching', 'paintSample', 'atomicLoad(&counters[COUNT_TOUCHING])'),
  overEach('judge', 'judgePatch', 'atomicLoad(&counters[COUNT_PATCHES])'),
  overEach('packSplats', 'packTile', 'min(atomicLoad(&counters[COUNT_TILES]), params.tileCapacity)')
].join('');

export const tilesWgsl = /* wgsl */ `
${counterNames}
${faceKinds}
const FACE_FLIPPED: u32 = ${FLIPPED}u;
const OVERFLOW_FACES: u32 = 1u;
const OVERFLOW_PATCHES: u32 = 2u;
const OVERFLOW_TILES: u32 = 4u;

const JOINT_NONE: u32 = 0u;
const JOINT_CLOSED: u32 = 1u;
const JOINT_SIDE: u32 = 2u;
const JOINT_COURSE: u32 = 3u;

const HIDDEN: u32 = 0u;
const OPEN: u32 = 1u;
const SHOWN: u32 = 0x80000000u;
const EMISSIVE: u32 = 0x1000000u;
const SKIP_STEP: u32 = 0x100u;
const UNUSED: u32 = 0xffffffffu;
const NO_CHANGE: u32 = 0u;
const SPLAT_WORDS: u32 = 20u;
const NO_EDGE: f32 = 1e9;
const AXIS_LANES: u32 = ${AXIS_LANES}u;
const EDGE_PROBES: u32 = 20u;
const PI: f32 = 3.14159265;
const SCAN_LIMITS = array<f32, MAX_SCAN + 1u>(${scanLimits});

struct Source { root: u32, shape: u32, kind: u32, item: u32, i: u32, n: u32, j: u32, m: u32 }
struct Face {
  center: vec3f, prim: u32,
  u: vec3f, halfU: f32,
  v: vec3f, halfV: f32,
  normal: vec3f, shade: f32,
  joint: u32, padA: u32, padB: u32, padC: u32,
}
struct Patch { face: u32, a: f32, b: f32, halfU: f32, halfV: f32, firstSample: u32 }
// A change packs the steps before it, at it and beside it as three bytes.
struct Mixed { patchIndex: u32, tone: u32, changeU: u32, changeV: u32, fromU: u32, fromV: u32 }
struct Tile { face: u32, a: f32, b: f32, halfU: f32, halfV: f32, tone: u32 }

@group(0) @binding(3) var<storage, read_write> faces: array<Face>;
@group(0) @binding(4) var<storage, read_write> patches: array<Patch>;
@group(0) @binding(5) var<storage, read_write> next: array<Patch>;
@group(0) @binding(6) var<storage, read_write> samples: array<u32>;
@group(0) @binding(7) var<storage, read_write> sights: array<u32>;
@group(0) @binding(8) var<storage, read_write> touching: array<u32>;
@group(0) @binding(9) var<storage, read_write> mixed: array<Mixed>;
@group(0) @binding(10) var<storage, read_write> tiles: array<Tile>;
@group(0) @binding(11) var<storage, read_write> counters: array<atomic<u32>, ${COUNTERS.length}>;
@group(0) @binding(12) var<storage, read> sources: array<Source>;
@group(0) @binding(13) var<storage, read_write> splats: array<f32>;

fn overflow(kind: u32) { atomicOr(&counters[COUNT_OVERFLOW], kind); }

@compute @workgroup_size(1)
fn advance() {
  atomicStore(&counters[COUNT_PATCHES], min(atomicLoad(&counters[COUNT_NEXT]), params.patchCapacity));
  atomicStore(&counters[COUNT_NEXT], 0u);
  atomicStore(&counters[COUNT_SAMPLES], 0u);
  atomicStore(&counters[COUNT_TOUCHING], 0u);
  atomicStore(&counters[COUNT_MIXED], 0u);
}

fn unit(axis: u32, size: f32) -> vec3f {
  var v = vec3f(0.0);
  v[axis] = size;
  return v;
}

fn boxJoint(flags: u32, axis: u32, side: f32) -> u32 {
  let isStone = (flags & FLAG_STONE) != 0u;
  if (axis == 2u && isStone) { return JOINT_CLOSED; }
  if (axis == 0u && (flags & select(FLAG_PIER_LOW, FLAG_PIER_HIGH, side > 0.0)) != 0u) { return JOINT_COURSE; }
  return select(JOINT_NONE, JOINT_SIDE, isStone);
}

fn localFace(center: vec3f, u: vec3f, v: vec3f, normal: vec3f, halfU: f32, halfV: f32, joint: u32) -> Face {
  return Face(center, 0u, u, halfU, v, halfV, normal, 0.0, joint, 0u, 0u, 0u);
}

fn placed(shape: u32, face: Face) -> Face {
  let axes = mat3x3f(prims[shape].u, prims[shape].v, prims[shape].w);
  var out = face;
  out.center = prims[shape].center + axes * face.center;
  out.u = axes * face.u;
  out.v = axes * face.v;
  out.normal = axes * face.normal;
  return out;
}

fn boxFace(shape: u32, item: u32) -> Face {
  let half = prims[shape].shape.xyz;
  let round = prims[shape].shape.w;
  let flags = prims[shape].flags;
  if (item < 6u) {
    let axis = item / 2u;
    let side = f32(item % 2u) * 2.0 - 1.0;
    let b = (axis + 1u) % 3u;
    let c = (axis + 2u) % 3u;
    return placed(shape, localFace(unit(axis, side * half[axis]), unit(b, 1.0), unit(c, 1.0), unit(axis, side),
      half[b] - round, half[c] - round, boxJoint(flags, axis, side)));
  }
  let edge = item - 6u;
  let axis = edge / 4u;
  let b = (axis + 1u) % 3u;
  let c = (axis + 2u) % 3u;
  let sb = f32((edge / 2u) % 2u) * 2.0 - 1.0;
  let sc = f32(edge % 2u) * 2.0 - 1.0;
  return placed(shape, localFace(
    unit(b, sb * (half[b] - round * 0.5)) + unit(c, sc * (half[c] - round * 0.5)),
    unit(axis, 1.0),
    unit(b, -sb * SQRT_HALF) + unit(c, sc * SQRT_HALF),
    unit(b, sb * SQRT_HALF) + unit(c, sc * SQRT_HALF),
    half[axis] - round * 0.5, round * SQRT_HALF, select(JOINT_NONE, JOINT_SIDE, (flags & FLAG_STONE) != 0u)));
}

fn edgeFace(shape: u32, item: u32) -> Face {
  let first = prims[shape].data;
  let e = first + item * EDGE_FLOATS;
  let along = vec2f(f(e + 2u), f(e + 3u));
  let size = length(along);
  let u = along / size;
  let middle = vec2f(f(e), f(e + 1u)) + along * 0.5;
  let isInward = outline(first, prims[shape].count, middle + vec2f(u.y, -u.x) * 0.01) < 0.0;
  let side = select(1.0, -1.0, isInward);
  return placed(shape, localFace(vec3f(middle, 0.0), vec3f(u, 0.0), vec3f(0.0, 0.0, 1.0), vec3f(u.y, -u.x, 0.0) * side,
    size * 0.5, prims[shape].shape.x * 0.5, JOINT_NONE));
}

fn capFace(shape: u32, item: u32) -> Face {
  let box = prims[shape].data + prims[shape].count * EDGE_FLOATS;
  let lo = vec2f(f(box), f(box + 1u));
  let hi = vec2f(f(box + 2u), f(box + 3u));
  let side = f32(item) * 2.0 - 1.0;
  return placed(shape, localFace(vec3f((lo + hi) * 0.5, side * prims[shape].shape.x * 0.5), vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0),
    vec3f(0.0, 0.0, side), (hi.x - lo.x) * 0.5, (hi.y - lo.y) * 0.5, JOINT_NONE));
}

fn tubeFace(shape: u32, source: Source) -> Face {
  let isCap = (source.kind & 7u) == FACE_TUBE_CAP;
  let s = prims[shape].data + select(source.item, source.item / 2u, isCap) * SEGMENT_FLOATS;
  let size = sqrt(f(s + 6u));
  let axis = f3(s + 3u) / size;
  let level = length(axis.xz);
  var u = vec3f(1.0, 0.0, 0.0);
  if (level >= 1e-3) { u = vec3f(-axis.z / level, 0.0, axis.x / level); }
  let v = cross(axis, u);
  let turn = f32(source.j) * 2.0 * PI / f32(source.m);
  let wedge = tan(PI / f32(source.m));
  let startRadius = f(s + 7u);
  let widening = f(s + 10u);
  let halfTilt = PI * 0.25 / f32(source.n);
  var tilt = 0.0;
  var pole = axis;
  var middle = (f32(source.i) + 0.5) / f32(source.n);
  if (isCap) {
    middle = f32(source.item % 2u);
    pole = axis * (middle * 2.0 - 1.0);
    tilt = f32(2u * source.i + 1u) * halfTilt;
  }
  let radius = startRadius + widening * middle;
  let halfU = select(size * 0.5 / f32(source.n), radius * tan(halfTilt), isCap);
  let halfV = select(radius, radius * cos(tilt - halfTilt), isCap) * wedge;
  let out = u * cos(turn) + v * sin(turn);
  let normal = out * cos(tilt) + pole * sin(tilt);
  return localFace(f3(s) + axis * (size * middle) + normal * radius, pole * cos(tilt) - out * sin(tilt),
    v * cos(turn) - u * sin(turn), normal, halfU, halfV, JOINT_NONE);
}

fn faceOf(source: Source) -> Face {
  var face: Face;
  switch (source.kind & 7u) {
    case FACE_BOX: { face = boxFace(source.shape, source.item); }
    case FACE_EDGE: { face = edgeFace(source.shape, source.item); }
    case FACE_CAP: { face = capFace(source.shape, source.item); }
    default: { face = tubeFace(source.shape, source); }
  }
  if ((source.kind & FACE_FLIPPED) != 0u) { face.normal = -face.normal; }
  face.prim = source.root;
  return face;
}

fn pointOn(face: u32, a: f32, b: f32) -> vec3f { return faces[face].center + faces[face].u * a + faces[face].v * b; }

fn isDropped(face: u32, a: f32, b: f32, halfU: f32, halfV: f32) -> bool {
  if (halfU < SMALLEST_HALF || halfV < SMALLEST_HALF) { return true; }
  let center = pointOn(face, a, b);
  let reach = abs(faces[face].u * halfU) + abs(faces[face].v * halfV);
  return any(center + reach < params.lo) || any(center - reach > params.hi);
}

fn emit(face: u32, a: f32, b: f32, halfU: f32, halfV: f32) {
  if (isDropped(face, a, b, halfU, halfV)) { return; }
  let slot = atomicAdd(&counters[COUNT_NEXT], 1u);
  if (slot >= params.patchCapacity) { overflow(OVERFLOW_PATCHES); return; }
  next[slot] = Patch(face, a, b, halfU, halfV, 0u);
}

fn openFace(index: u32) {
  let source = sources[index];
  if (any(prims[source.root].hi < params.lo) || any(prims[source.root].lo > params.hi)) { return; }
  let face = faceOf(source);
  let reach = abs(face.u * face.halfU) + abs(face.v * face.halfV);
  if (face.halfU < SMALLEST_HALF || face.halfV < SMALLEST_HALF || any(face.center + reach < params.lo) || any(face.center - reach > params.hi)) { return; }
  let slot = atomicAdd(&counters[COUNT_FACES], 1u);
  if (slot >= params.faceCapacity) { overflow(OVERFLOW_FACES); return; }
  faces[slot] = face;
}

fn partsOf(face: u32, half: f32) -> u32 {
  let largest = select(LARGEST_HALF, LARGEST_LEVEL_HALF, faces[face].normal.y > 0.9);
  return max(1u, u32(ceil(half / largest - 1e-3)));
}

struct Part { middle: f32, half: f32 }

fn quotient(a: f32, b: f32) -> f32 {
  let near = a / b;
  return near + fma(-near, b, a) / b;
}

// The last digit decides which side of a nearly square patch is longer, so the parts are rounded like Rust's.
fn partAt(half: f32, parts: u32, i: u32) -> Part {
  let step = rounded(quotient(2.0 * half, f32(parts)));
  let low = rounded(rounded(f32(i) * step) - half);
  let high = rounded(rounded(f32(i + 1u) * step) - half);
  return Part((low + high) * 0.5, (high - low) * 0.5);
}

fn cutStrip(index: u32) {
  let face = faces[index];
  faces[index].shade = shadeOf(prims[face.prim].layer, face.center, face.normal);
  let parts = partsOf(index, face.halfU);
  for (var i = 0u; i < parts; i++) {
    let part = partAt(face.halfU, parts, i);
    emit(index, part.middle, 0.0, part.half, face.halfV);
  }
}

fn cutPatch(index: u32) {
  let strip = patches[index];
  let parts = partsOf(strip.face, strip.halfV);
  for (var i = 0u; i < parts; i++) {
    let part = partAt(strip.halfV, parts, i);
    emit(strip.face, strip.a, part.middle, strip.halfU, part.half);
  }
}

fn stepsAcross(size: f32) -> u32 {
  let nearest = min(u32(round(size / SCAN_STEP)), MAX_SCAN);
  return clamp(nearest + select(0u, 1u, size > SCAN_LIMITS[nearest]), 2u, MAX_SCAN);
}

fn stepsOf(rect: Patch) -> vec2u { return vec2u(stepsAcross(rect.halfU * 2.0), stepsAcross(rect.halfV * 2.0)); }

fn scannedHalf(rect: Patch) -> vec2f {
  let half = vec2f(rect.halfU, rect.halfV);
  return max(half - EDGE_INSET, half * 0.6);
}

fn placeOf(rect: Patch, step: vec2u) -> vec2f {
  return (vec2f(step) / vec2f(stepsOf(rect)) * 2.0 - 1.0) * scannedHalf(rect);
}

// A patch that finds the sample buffer full waits for the next round.
fn spreadPatch(index: u32) {
  let rect = patches[index];
  let steps = stepsOf(rect) + 1u;
  let count = steps.x * steps.y;
  let first = atomicAdd(&counters[COUNT_SAMPLES], count);
  if (first + count > params.sampleCapacity) {
    for (var i = first; i < params.sampleCapacity; i++) { samples[i] = UNUSED; }
    patches[index].firstSample = UNUSED;
    emit(rect.face, rect.a, rect.b, rect.halfU, rect.halfV);
    return;
  }
  patches[index].firstSample = first;
  for (var i = 0u; i < count; i++) { samples[first + i] = (index << 10u) | ((i / steps.y) << 5u) | (i % steps.y); }
}

struct Spot { face: u32, at: vec3f }

fn spotOf(sample: u32) -> Spot {
  let rect = patches[sample >> 10u];
  let place = placeOf(rect, vec2u((sample >> 5u) & 31u, sample & 31u));
  return Spot(rect.face, pointOn(rect.face, rect.a + place.x, rect.b + place.y));
}

struct Look { sight: u32, isTouching: bool, hit: Hit }

fn lookAtField(prim: u32, at: vec3f) -> Look {
  let layer = prims[prim].layer;
  let hit = fieldIn(cellItems(params.near, at), layer, at);
  if (hit.own == NONE || hit.distance > ON_SURFACE) { return Look(OPEN, false, hit); }
  let owner = select(hit.ownNegative, hit.own, hit.ownNegative == NONE);
  return Look(HIDDEN, hit.distance >= -ON_SURFACE && owner == prim, hit);
}

fn materialOf(id: u32) -> u32 { return params.materials + (id - 1u) * MATERIAL_STRIDE; }

fn isPainted(prim: u32) -> bool {
  let mat = prims[prim].mat;
  return mat != 0u && world[materialOf(mat) + 1u] > 0u;
}

fn paint(face: u32, hit: Hit, at: vec3f) -> u32 {
  let layer = prims[faces[face].prim].layer;
  let normal = faces[face].normal;
  if (isClaimed(layer, at, normal)) { return HIDDEN; }
  var source = hit.own;
  if (hit.ownNegative != NONE && isPainted(hit.ownNegative)) { source = hit.ownNegative; }
  let mat = cutMaterial(source, at);
  if (mat == 0u) { return HIDDEN; }
  let material = materialOf(mat);
  let flags = world[material + 2u];
  if (world[material + 1u] == 0u || (flags & MATERIAL_SKIP) != 0u) { return HIDDEN; }
  let ramp = rampOf(layer, material, at, normal);
  if (ramp.count == 0u) { return HIDDEN; }
  let isEmissive = (flags & MATERIAL_EMISSIVE) != 0u;
  var shade = faces[face].shade;
  if (isEmissive) { shade = f(material + 7u); }
  else if (world[material + 3u] != PAT_FLAT) { shade = shadeOf(layer, at, normal); }
  let index = u32(clamp(floor(shade * f32(ramp.count)), 0.0, f32(ramp.count - 1u)));
  let colour = u32(f(ramp.first + index));
  var tone = SHOWN | select(0u, EMISSIVE, isEmissive);
  if (colour < params.paletteCount) { tone |= world[params.palette + colour]; }
  return tone;
}

fn lookAt(face: u32, a: f32, b: f32) -> u32 {
  let at = pointOn(face, a, b);
  let look = lookAtField(faces[face].prim, at);
  if (!look.isTouching) { return look.sight; }
  return paint(face, look.hit, at);
}

fn differs(a: u32, b: u32) -> bool { return a != HIDDEN && b != HIDDEN && a != b; }

// The sight cannot change before the nearest surface, so the scan of a row passes over the steps up to it.
fn skippedSteps(rect: Patch, hit: Hit) -> u32 {
  if (hit.own == NONE) { return 0u; }
  let step = 2.0 * scannedHalf(rect).y / f32(stepsOf(rect).y);
  return u32(max(abs(hit.distance) - ON_SURFACE, 0.0) / step);
}

fn lookAtSample(index: u32) {
  if (samples[index] == UNUSED) { return; }
  let spot = spotOf(samples[index]);
  let look = lookAtField(faces[spot.face].prim, spot.at);
  sights[index] = look.sight | (SKIP_STEP * skippedSteps(patches[samples[index] >> 10u], look.hit));
  if (look.isTouching) { touching[atomicAdd(&counters[COUNT_TOUCHING], 1u)] = index; }
}

fn paintSample(entry: u32) {
  let index = touching[entry];
  let spot = spotOf(samples[index]);
  let look = lookAtField(faces[spot.face].prim, spot.at);
  sights[index] = paint(spot.face, look.hit, spot.at);
}

fn layOne(face: u32, a: f32, b: f32, halfU: f32, halfV: f32, tone: u32) {
  let center = pointOn(face, a, b);
  if (center.x < params.lo.x || center.x >= params.hi.x || center.z < params.lo.z || center.z >= params.hi.z) { return; }
  let slot = atomicAdd(&counters[COUNT_TILES], 1u);
  if (slot >= params.tileCapacity) { overflow(OVERFLOW_TILES); return; }
  tiles[slot] = Tile(face, a, b, halfU, halfV, tone);
}

fn lay(rect: Patch, tone: u32) {
  if (abs(rect.halfU / rect.halfV - 1.0) < SQUARE_TOLERANCE) {
    let half = rect.halfU * 0.5;
    layOne(rect.face, rect.a - half, rect.b, half, rect.halfV, tone);
    layOne(rect.face, rect.a + half, rect.b, half, rect.halfV, tone);
    return;
  }
  layOne(rect.face, rect.a, rect.b, rect.halfU, rect.halfV, tone);
}

fn packedChange(near: u32, to: u32, beside: u32) -> u32 { return (near << 16u) | (to << 8u) | beside; }

fn judgePatch(index: u32) {
  let rect = patches[index];
  if (rect.firstSample == UNUSED) { return; }
  let steps = stepsOf(rect);
  var columnSight: array<u32, MAX_SCAN + 1u>;
  var columnStep: array<u32, MAX_SCAN + 1u>;
  var first = HIDDEN;
  var tone = HIDDEN;
  var isMixed = false;
  var found = Mixed(index, HIDDEN, NO_CHANGE, NO_CHANGE, HIDDEN, HIDDEN);
  for (var i = 0u; i <= steps.x; i++) {
    var rowSight = HIDDEN;
    var rowStep = 0u;
    var skipped = 0u;
    for (var j = 0u; j <= steps.y; j += 1u + skipped) {
      var sight = sights[rect.firstSample + i * (steps.y + 1u) + j];
      skipped = 0u;
      if (sight < SHOWN) {
        skipped = sight / SKIP_STEP;
        sight %= SKIP_STEP;
      }
      if (sight == HIDDEN) { continue; }
      if (tone == HIDDEN && sight != OPEN) { tone = sight; }
      if (first == HIDDEN) { first = sight; }
      isMixed = isMixed || first != sight;
      if (found.changeV == NO_CHANGE && differs(rowSight, sight)) {
        found.changeV = packedChange(rowStep, j, i);
        found.fromV = rowSight;
      }
      if (found.changeU == NO_CHANGE && differs(columnSight[j], sight)) {
        found.changeU = packedChange(columnStep[j], i, j);
        found.fromU = columnSight[j];
      }
      rowSight = sight;
      rowStep = j;
      columnSight[j] = sight;
      columnStep[j] = i;
    }
  }
  if (isMixed) {
    found.tone = tone;
    mixed[atomicAdd(&counters[COUNT_MIXED], 1u)] = found;
  } else if (tone != HIDDEN) {
    lay(rect, tone);
  }
}

struct Line { rect: Patch, isAlongV: bool }

fn split(line: Line, at: f32) {
  let rect = line.rect;
  if (line.isAlongV) {
    emit(rect.face, rect.a, rect.b + (at - rect.halfV) * 0.5, rect.halfU, (at + rect.halfV) * 0.5);
    emit(rect.face, rect.a, rect.b + (at + rect.halfV) * 0.5, rect.halfU, (rect.halfV - at) * 0.5);
  } else {
    emit(rect.face, rect.a + (at - rect.halfU) * 0.5, rect.b, (at + rect.halfU) * 0.5, rect.halfV);
    emit(rect.face, rect.a + (at + rect.halfU) * 0.5, rect.b, (rect.halfU - at) * 0.5, rect.halfV);
  }
}

// The place where a change happens, and the two steps around it that are bisected.
struct Search { low: f32, high: f32, beside: f32, start: u32 }

fn searchFor(line: Line, found: Mixed) -> Search {
  let change = select(found.changeU, found.changeV, line.isAlongV);
  let steps = vec3u(change >> 16u, (change >> 8u) & 255u, change & 255u);
  if (line.isAlongV) {
    let low = placeOf(line.rect, steps.zx);
    return Search(low.y, placeOf(line.rect, steps.zy).y, low.x, found.fromV);
  }
  let low = placeOf(line.rect, steps.xz);
  return Search(low.x, placeOf(line.rect, steps.yz).x, low.y, found.fromU);
}

var<workgroup> mixedCount: u32;
var<workgroup> seen: array<u32, ${DIVIDE_LANES}>;
var<workgroup> edges: array<f32, 2>;

// The sights at even places between low and high hold the outcome of several bisections at once.
fn narrowed(search: Search, first: u32) -> Search {
  var low = 0u;
  var high = AXIS_LANES;
  while (high - low > 1u) {
    let middle = (low + high) / 2u;
    if (differs(search.start, seen[first + middle])) { high = middle; } else { low = middle; }
  }
  let size = (search.high - search.low) / f32(AXIS_LANES);
  return Search(search.low + size * f32(low), search.low + size * f32(high), search.beside, search.start);
}

fn isStraight(first: u32) -> bool {
  for (var probe = first; probe < first + EDGE_PROBES; probe += 4u) {
    if (differs(seen[probe], seen[probe + 1u]) && !differs(seen[probe + 2u], seen[probe + 3u])) { return false; }
  }
  return true;
}

// One workgroup divides one patch, half of its lanes per axis: the first phases bisect, the last checks that the edge is straight.
@compute @workgroup_size(${DIVIDE_LANES})
fn divide(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  if (lane == 0u) { mixedCount = atomicLoad(&counters[COUNT_MIXED]); }
  let count = workgroupUniformLoad(&mixedCount);
  let axis = lane / AXIS_LANES;
  let slot = lane % AXIS_LANES;
  for (var index = group.x; index < count; index += ${DIVIDE_GROUPS}u) {
    let found = mixed[index];
    let rect = patches[found.patchIndex];
    let smallest = prims[faces[rect.face].prim].res * 0.5 + 1e-3;
    let isSmallest = rect.halfU <= smallest && rect.halfV <= smallest;
    let isLongerV = rect.halfV > rect.halfU;
    let line = Line(rect, isLongerV != (axis == 1u));
    let half = select(vec2f(rect.halfU, rect.halfV), vec2f(rect.halfV, rect.halfU), line.isAlongV);
    let hasChange = !isSmallest && select(found.changeU, found.changeV, line.isAlongV) != NO_CHANGE;
    var search = searchFor(line, found);
    for (var phase = 0u; phase <= ${BISECT_PHASES}u; phase++) {
      let middle = (search.low + search.high) * 0.5;
      var along = mix(search.low, search.high, f32(slot) / f32(AXIS_LANES));
      var beside = search.beside;
      var isLooking = hasChange && slot > 0u;
      if (phase == ${BISECT_PHASES}u) {
        let reach = select(STRAIGHT_PROBE, SCAN_STEP, slot % 4u < 2u);
        let limit = half.x * 0.99;
        along = select(min(middle + reach, limit), max(middle - reach, -limit), slot % 2u == 0u);
        beside = half.y * (f32(slot / 4u) * 0.45 - 0.9);
        isLooking = hasChange && slot < EDGE_PROBES;
      }
      if (isSmallest) {
        along = 0.0;
        beside = 0.0;
        isLooking = lane == 0u && phase == 0u;
      }
      var sight = HIDDEN;
      if (isLooking) {
        let place = select(vec2f(along, beside), vec2f(beside, along), line.isAlongV);
        sight = lookAt(rect.face, rect.a + place.x, rect.b + place.y);
      }
      seen[lane] = sight;
      workgroupBarrier();
      if (isSmallest) {
        let tone = select(sight, found.tone, sight == HIDDEN);
        if (isLooking && tone != OPEN) { lay(rect, tone); }
      } else if (phase < ${BISECT_PHASES}u) {
        search = narrowed(search, axis * AXIS_LANES);
      } else if (slot == 0u) {
        let isEdge = hasChange && half.x - abs(middle) >= SMALLEST_HALF && isStraight(axis * AXIS_LANES);
        edges[axis] = select(NO_EDGE, middle, isEdge);
      }
      workgroupBarrier();
    }
    if (lane == 0u && !isSmallest) {
      let isOther = edges[0] == NO_EDGE && edges[1] != NO_EDGE;
      let at = edges[select(0u, 1u, isOther)];
      split(Line(rect, isLongerV != isOther), select(at, 0.0, at == NO_EDGE));
    }
    workgroupBarrier();
  }
}

fn packTile(index: u32) {
  let tile = tiles[index];
  let face = faces[tile.face];
  let center = pointOn(tile.face, tile.a, tile.b);
  let u = face.u * (tile.halfU * tile.halfU / 3.0);
  let v = face.v * (tile.halfV * tile.halfV / 3.0);
  let spread = mat3x3f(
    u * face.u.x + v * face.v.x,
    u * face.u.y + v * face.v.y,
    u * face.u.z + v * face.v.z);
  let kind = TILE_FLAG + JOINT_FLAG * f32(face.joint) + select(0.0, EMISSIVE_FLAG, (tile.tone & EMISSIVE) != 0u);
  let splat = array<f32, SPLAT_WORDS>(
    center.x, center.y, center.z, SOLID_ALPHA,
    spread[0].x, spread[0].y, spread[0].z, f32(tile.tone & 0xffffffu),
    spread[1].y, spread[1].z, spread[2].z, kind,
    0.0, 0.0, 0.0, 0.0,
    face.normal.x, face.normal.y, face.normal.z, bitcast<f32>(prims[face.prim].owner));
  for (var i = 0u; i < SPLAT_WORDS; i++) { splats[index * SPLAT_WORDS + i] = splat[i]; }
}
${kernels}`;
