import { itemWgsl } from './radix.mjs';
import { SCHEMA } from './schema.mjs';
import { overEach } from './stage.mjs';

export const LEVELS = SCHEMA.lodVoxels.length + 1;
export const CELL_SLOTS = 1 << 22;
export const PAGE_SPLATS = 512;
export const PAGE_FIELDS = 18;

const kernels = [
  overEach('assignTiles', 'assignTile', 'params.count'),
  overEach('keyDetails', 'keyDetail', 'params.count'),
  overEach('placeDetails', 'placeDetail', 'params.count'),
  overEach('faceDetails', 'faceDetail', 'params.count'),
  overEach('clearCells', 'clearCell', `${CELL_SLOTS}u`),
  overEach('joinCells', 'joinCell', 'params.count'),
  overEach('foldCells', 'foldCell', 'params.count'),
  overEach('keyCoarse', 'keyCoarseSplat', 'atomicLoad(&counters[COUNT_COARSE])'),
  overEach('placeCoarse', 'placeCoarseSplat', 'atomicLoad(&counters[COUNT_COARSE])'),
  overEach('fadeOwners', 'fadeOwner', 'params.count + atomicLoad(&counters[COUNT_COARSE])'),
  overEach('boundPages', 'boundPage', 'arrayLength(&pages)')
].join('');

export const levelTilesWgsl = /* wgsl */ `
${itemWgsl}
const LEVELS: u32 = ${LEVELS}u;
const LEAST_FOOTPRINT: f32 = 1e-12;
const MOST_ALPHA: f32 = 0.99;
const LIKE_A_SQUARE: f32 = 0.04;
const FACING_BITS: u32 = 10u;
const CHUNKS: u32 = 8u;
const CHUNK_SPLATS: u32 = ${PAGE_SPLATS / 8}u;
const FAR_AWAY: f32 = 1e30;

struct Params { origin: vec3f, perTile: f32, dims: vec3u, count: u32, level: u32, tenths: i32, coarseCapacity: u32 }
struct Extent { below: array<atomic<u32>, 3>, above: array<atomic<u32>, 3> }
struct Page { first: u32, count: u32 }

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read_write> splats: array<array<u32, 8>>;
@group(0) @binding(2) var<storage, read_write> owners: array<u32>;
@group(0) @binding(3) var<storage, read_write> placed: array<array<u32, 8>>;
@group(0) @binding(4) var<storage, read_write> placedOwners: array<u32>;
@group(0) @binding(5) var<storage, read_write> items: array<Item>;
@group(0) @binding(6) var<storage, read_write> extents: array<Extent>;
@group(0) @binding(7) var<storage, read_write> counts: array<atomic<u32>>;
@group(0) @binding(8) var<storage, read_write> cells: array<atomic<u32>>;
@group(0) @binding(9) var<storage, read_write> chains: array<atomic<u32>>;
@group(0) @binding(10) var<storage, read_write> links: array<u32>;
@group(0) @binding(12) var<storage, read_write> facings: array<u32>;
@group(0) @binding(13) var<storage, read_write> coarseGroups: array<u32>;
@group(0) @binding(14) var<storage, read> pages: array<Page>;
@group(0) @binding(15) var<storage, read_write> bounds: array<array<f32, ${PAGE_FIELDS}>>;
@group(0) @binding(16) var<storage, read> opacities: array<u32>;

fn positionOf(record: array<u32, 8>) -> vec3f { return bitcast<vec3f>(vec3u(record[0], record[1], record[2])); }
fn isTile(record: array<u32, 8>) -> bool { return (record[7] & REC_FLAG_TILE) != 0u; }
fn hasNormal(record: array<u32, 8>) -> bool { return (record[7] & REC_FLAG_HAS_NORMAL) != 0u; }

fn tileOf(at: vec3f) -> u32 {
  // Scaled before the origin comes off, because a place just below a border would round onto it.
  let place = vec3i(floor(at * params.perTile) - params.origin * params.perTile);
  if (any(place < vec3i(0)) || any(place >= vec3i(params.dims))) { return params.dims.x * params.dims.y * params.dims.z; }
  let tile = vec3u(place);
  return (tile.y * params.dims.z + tile.z) * params.dims.x + tile.x;
}

// Unsigned numbers in the order of the floats, so that atomics can compare them.
fn ordered(value: f32) -> u32 {
  let bits = bitcast<u32>(value);
  return select(bits | 0x80000000u, ~bits, (bits >> 31u) != 0u);
}
fn unordered(code: u32) -> f32 { return bitcast<f32>(select(~code, code & 0x7fffffffu, (code >> 31u) != 0u)); }

fn widen(group: u32, at: vec3f) {
  for (var axis = 0u; axis < 3u; axis++) {
    atomicMax(&extents[group].below[axis], ~ordered(at[axis]));
    atomicMax(&extents[group].above[axis], ordered(at[axis]));
  }
}

fn spreadBits(value: u32) -> u32 {
  var v = value;
  v = (v | (v << 16u)) & 0x030000ffu;
  v = (v | (v << 8u)) & 0x0300f00fu;
  v = (v | (v << 4u)) & 0x030c30c3u;
  return (v | (v << 2u)) & 0x09249249u;
}

fn mortonIn(group: u32, at: vec3f) -> u32 {
  var code = 0u;
  for (var axis = 0u; axis < 3u; axis++) {
    let low = unordered(~atomicLoad(&extents[group].below[axis]));
    let span = unordered(atomicLoad(&extents[group].above[axis])) - low;
    let step = clamp(floor((at[axis] - low) * (1024.0 / select(1.0, span, span != 0.0))), 0.0, 1023.0);
    code |= spreadBits(u32(step)) << axis;
  }
  return code;
}

fn assignTile(index: u32) {
  let at = positionOf(splats[index]);
  let group = tileOf(at) * LEVELS;
  widen(group, at);
  atomicAdd(&counts[group], 1u);
}

fn keyDetail(index: u32) {
  let at = positionOf(splats[index]);
  let group = tileOf(at) * LEVELS;
  items[index] = Item(mortonIn(group, at), group, index);
}

fn placeDetail(index: u32) {
  placed[index] = splats[items[index].index];
  placedOwners[index] = owners[items[index].index];
}

fn faceDetail(index: u32) {
  let record = placed[index];
  atomicStore(&chains[index], 0u);
  facings[index] = 0u;
  if (!isTile(record)) { return; }
  let normal = select(vec3f(0.0), recBasis(record[3], record[4])[2], hasNormal(record));
  let steps = vec3u(sign(normal) * floor(abs(normal) * 2.0 + 0.5) + 2.0);
  facings[index] = ((512u + steps.x * 64u + steps.y * 8u + steps.z) & 1023u) | (recJoint(record[7]) << FACING_BITS) | (1u << 12u);
}

fn clearCell(slot: u32) { atomicStore(&cells[slot], 0u); }

// The whole tenths of a meter at or below a coordinate, without the rounding of a division by 0.1.
fn tenthsOf(value: f32) -> i32 {
  let whole = floor(value);
  let part = u32(min(value - whole, 0.99999994) * 4294967296.0);
  let tenth = ((part >> 16u) * 10u + (((part & 0xffffu) * 10u) >> 16u)) >> 16u;
  return i32(whole) * 10 + i32(tenth);
}

fn cellAt(at: vec3f) -> vec3i {
  let tenths = vec3i(tenthsOf(at.x), tenthsOf(at.y), tenthsOf(at.z));
  let size = params.tenths;
  return (tenths - ((tenths % size) + size) % size) / size;
}

fn cellHash(cell: vec3i, tile: u32, owner: u32, facing: u32) -> u32 {
  let place = bitcast<vec3u>(cell) * vec3u(73856093u, 19349663u, 83492791u);
  var h = place.x ^ place.y ^ place.z ^ (owner * 2654435761u) ^ (facing * 40503u) ^ (tile * 2246822519u);
  h = (h ^ (h >> 15u)) * 2654435769u;
  return h ^ (h >> 13u);
}

fn joinCell(index: u32) {
  let at = positionOf(placed[index]);
  let cell = cellAt(at);
  let tile = tileOf(at);
  let owner = placedOwners[index];
  let facing = facings[index];
  var slot = cellHash(cell, tile, owner, facing) & ${CELL_SLOTS - 1}u;
  var first: u32;
  loop {
    let found = atomicLoad(&cells[slot]);
    if (found == 0u) {
      let taken = atomicCompareExchangeWeak(&cells[slot], 0u, index + 1u);
      if (taken.exchanged) {
        first = index;
        atomicAdd(&counts[tile * LEVELS + params.level], 1u);
        break;
      }
      continue;
    }
    first = found - 1u;
    let there = positionOf(placed[first]);
    if (placedOwners[first] == owner && facings[first] == facing && all(cellAt(there) == cell) && tileOf(there) == tile) { break; }
    slot = (slot + 1u) & ${CELL_SLOTS - 1}u;
  }
  links[index] = atomicExchange(&chains[first], index + 1u);
}

// Cosine and sine of half the angle of (x, y).
fn halfAngle(x: f32, y: f32) -> vec2f {
  let long = length(vec2f(x, y));
  if (long == 0.0) { return vec2f(1.0, 0.0); }
  if (x >= 0.0) {
    let cosine = sqrt(0.5 + 0.5 * x / long);
    return vec2f(cosine, y / (2.0 * long * cosine));
  }
  let sine = sqrt(0.5 - 0.5 * x / long);
  return vec2f(abs(y) / (2.0 * long * sine), select(sine, -sine, y < 0.0));
}

struct Shape { basis: mat3x3f, scales: vec3f }

fn tileShape(cov: mat3x3f, normal: vec3f) -> Shape {
  let level = length(normal.xz);
  var u = vec3f(1.0, 0.0, 0.0);
  if (level >= 1e-3) { u = vec3f(normal.z, 0.0, -normal.x) / level; }
  let v = cross(normal, u);
  let uu = dot(u, cov * u);
  let uv = dot(u, cov * v);
  let vv = dot(v, cov * v);
  let turn = halfAngle(uu - vv, 2.0 * uv);
  let difference = length(vec2f(uu - vv, 2.0 * uv));
  let short = max((uu + vv - difference) * 0.5, LEAST_FOOTPRINT);
  let long = max((uu + vv + difference) * 0.5, short * (1.0 + LIKE_A_SQUARE));
  return Shape(mat3x3f(u * turn.x + v * turn.y, v * turn.x - u * turn.y, normal), vec3f(sqrt(3.0 * long), sqrt(3.0 * short), 0.0));
}

fn facingShape(cov: mat3x3f, normal: vec3f) -> Shape {
  let p = normalize(select(vec3f(0.0, normal.z, -normal.y), vec3f(-normal.z, 0.0, normal.x), abs(normal.y) < 0.9));
  let q = cross(normal, p);
  let turn = halfAngle(dot(p, cov * p) - dot(q, cov * q), 2.0 * dot(p, cov * q));
  let u = p * turn.x + q * turn.y;
  let v = cross(normal, u);
  return Shape(mat3x3f(u, v, normal), sqrt(max(vec3f(dot(u, cov * u), dot(v, cov * v), dot(normal, cov * normal)), vec3f(0.0))));
}

fn freeShape(cov: mat3x3f) -> Shape {
  var a = cov;
  var axes = mat3x3f(1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0);
  for (var turn = 0; turn < 12; turn++) {
    var p = 0u;
    var q = 1u;
    if (abs(a[0][2]) > abs(a[p][q])) { q = 2u; }
    if (abs(a[1][2]) > abs(a[p][q])) { p = 1u; q = 2u; }
    let mixed = a[p][q];
    if (abs(mixed) < 1e-12) { break; }
    let app = a[p][p];
    let aqq = a[q][q];
    let half = halfAngle(aqq - app, 2.0 * mixed);
    let k = 3u - p - q;
    let akp = a[k][p];
    let akq = a[k][q];
    a[k][p] = half.x * akp - half.y * akq;
    a[p][k] = a[k][p];
    a[k][q] = half.y * akp + half.x * akq;
    a[q][k] = a[k][q];
    a[p][p] = half.x * half.x * app - 2.0 * half.y * half.x * mixed + half.y * half.y * aqq;
    a[q][q] = half.y * half.y * app + 2.0 * half.y * half.x * mixed + half.x * half.x * aqq;
    a[p][q] = 0.0;
    a[q][p] = 0.0;
    let axisP = axes[p];
    let axisQ = axes[q];
    axes[p] = half.x * axisP - half.y * axisQ;
    axes[q] = half.y * axisP + half.x * axisQ;
  }
  let sizes = max(vec3f(a[0][0], a[1][1], a[2][2]), vec3f(0.0));
  var order = vec3u(0u, 1u, 2u);
  if (sizes[order.y] > sizes[order.x]) { order = order.yxz; }
  if (sizes[order.z] > sizes[order.y]) { order = order.xzy; }
  if (sizes[order.y] > sizes[order.x]) { order = order.yxz; }
  return Shape(mat3x3f(axes[order.x], axes[order.y], axes[order.z]), sqrt(vec3f(sizes[order.x], sizes[order.y], sizes[order.z])));
}

fn outer(d: vec3f) -> mat3x3f { return mat3x3f(d * d.x, d * d.y, d * d.z); }
fn traceOf(cov: mat3x3f) -> f32 { return cov[0][0] + cov[1][1] + cov[2][2]; }

// One splat for all splats of a cell, which hang on the chain of the cell's first arrival.
fn foldCell(index: u32) {
  var next = atomicExchange(&chains[index], 0u);
  if (next == 0u) { return; }
  let origin = positionOf(placed[index]);
  let tile = tileOf(origin) * LEVELS;
  let group = tile + params.level;
  if (atomicLoad(&counts[group]) == atomicLoad(&counts[tile])) { return; }
  var first = next - 1u;
  var leader = first;
  var most = -1.0;
  var weights = 0.0;
  var shift = vec3f(0.0);
  var cov = mat3x3f();
  var normals = vec3f(0.0);
  var thickness = 0.0;
  while (next != 0u) {
    let at = next - 1u;
    let record = placed[at];
    let scales = recScales(record[4], record[5]);
    let basis = recBasis(record[3], record[4]);
    let alpha = recAlpha(record[6], record[7]);
    let isFlat = isTile(record);
    let weight = select(1.0, max(scales.x * scales.y / 3.0, LEAST_FOOTPRINT), isFlat);
    let own = recCov(basis, scales) * select(1.0, 1.0 / 3.0, isFlat);
    let d = positionOf(record) - origin;
    let rank = select(alpha, weight, isFlat);
    if (rank > most || (rank == most && at < leader)) { most = rank; leader = at; }
    first = min(first, at);
    weights += weight;
    shift += weight * d;
    cov += weight * (own + outer(d));
    if (hasNormal(record)) { normals += weight * basis[2]; }
    thickness -= log(1.0 - clamp(alpha, 0.0, MOST_ALPHA)) * max(traceOf(own), LEAST_FOOTPRINT);
    next = links[at];
  }
  let slot = takeSlot(COUNT_COARSE, params.coarseCapacity, OVERFLOW_SPLATS);
  if (!slot.isFree) { return; }
  let mean = shift / weights;
  cov = cov * (1.0 / weights) - outer(mean);
  for (var axis = 0u; axis < 3u; axis++) { cov[axis][axis] = max(cov[axis][axis], 0.0); }
  let lead = placed[leader];
  let density = recAlpha(lead[6], lead[7]);
  let alpha = select(min(1.0 - exp(-thickness / max(traceOf(cov), LEAST_FOOTPRINT)), MOST_ALPHA), density, density >= 1.0);
  let facing = length(normals);
  let isFacing = facing > 1e-12;
  let normal = select(vec3f(0.0), normals / facing, isFacing);
  let start = placed[first];
  var shape: Shape;
  if (isTile(start)) { shape = tileShape(cov, normal); }
  else if (isFacing) { shape = facingShape(cov, normal); }
  else { shape = freeShape(cov); }
  let at = origin + mean;
  let flags = (start[7] & (REC_FLAG_TILE | (REC_JOINT_MASK << REC_JOINT_SHIFT) | REC_FLAG_EMISSIVE)) | select(0u, REC_FLAG_HAS_NORMAL, isFacing);
  let place = params.count + slot.index;
  placed[place] = recPack(at, shape.basis, shape.scales, recColor(lead[6]), alpha, flags);
  placedOwners[place] = placedOwners[first];
  coarseGroups[slot.index] = group;
  widen(group, at);
}

fn keyCoarseSplat(index: u32) {
  let group = coarseGroups[index];
  items[index] = Item(mortonIn(group, positionOf(placed[params.count + index])), group, index);
}

fn placeCoarseSplat(index: u32) {
  let source = params.count + items[index].index;
  splats[params.count + index] = placed[source];
  owners[params.count + index] = placedOwners[source];
}

fn fadeOwner(index: u32) {
  splats[index][7] = (splats[index][7] & ~REC_OPACITY_MASK) | opacities[owners[index]];
}

// The fields of a page in renderer/src/page-bounds.mjs.
fn boundPage(index: u32) {
  let page = pages[index];
  var centerLow = vec3f(FAR_AWAY);
  var centerHigh = vec3f(-FAR_AWAY);
  var low = vec3f(FAR_AWAY);
  var high = vec3f(-FAR_AWAY);
  var sigmas = vec3f(0.0);
  var half = 0.0;
  var trace = -1.0;
  var kinds = 4u;
  for (var chunk = 0u; chunk * CHUNK_SPLATS < page.count; chunk++) {
    let stop = min((chunk + 1u) * CHUNK_SPLATS, page.count);
    var chunkLow = vec3f(FAR_AWAY);
    var chunkHigh = vec3f(-FAR_AWAY);
    var chunkKinds = 0u;
    for (var i = chunk * CHUNK_SPLATS; i < stop; i++) {
      let record = splats[page.first + i];
      let alpha = recAlpha(record[6], record[7]);
      if (alpha <= 0.0) { continue; }
      let cov = recCov(recBasis(record[3], record[4]), recScales(record[4], record[5])) * select(1.0, 1.0 / 3.0, isTile(record));
      let at = positionOf(record);
      chunkLow = min(chunkLow, at);
      chunkHigh = max(chunkHigh, at);
      sigmas = max(sigmas, vec3f(cov[0][0], cov[1][1], cov[2][2]));
      trace = max(trace, traceOf(cov));
      chunkKinds |= select(2u, 1u, alpha < 1.0 || (record[7] & REC_OPACITY_MASK) < REC_OPACITY_MASK);
    }
    kinds |= chunkKinds;
    if ((chunkKinds & 2u) == 0u) { kinds &= 3u; }
    if (chunkKinds == 0u) { continue; }
    let center = (chunkLow + chunkHigh) * 0.5;
    centerLow = min(centerLow, center);
    centerHigh = max(centerHigh, center);
    low = min(low, chunkLow);
    high = max(high, chunkHigh);
    half = max(half, length(chunkHigh - chunkLow) * 0.5);
  }
  var fields: array<f32, ${PAGE_FIELDS}>;
  fields[8] = f32(kinds);
  if (trace < 0.0) {
    fields[7] = trace;
    bounds[index] = fields;
    return;
  }
  let reach = max(abs(centerLow), abs(centerHigh));
  sigmas = sqrt(sigmas);
  for (var axis = 0u; axis < 3u; axis++) {
    fields[axis] = centerLow[axis];
    fields[3u + axis] = centerHigh[axis];
    fields[9u + axis] = low[axis];
    fields[12u + axis] = high[axis];
    fields[15u + axis] = sigmas[axis];
  }
  fields[6] = half + 1e-6 * (1.0 + max(half, max(reach.x, max(reach.y, reach.z))));
  fields[7] = sqrt(trace);
  bounds[index] = fields;
}

${kernels}
`;
