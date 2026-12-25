export const fieldWgsl = /* wgsl */ `
const NONE: u32 = 0xffffffffu;
const FAR: f32 = 1e9;
const ENDLESS: f32 = 1e8;
const FIELD_LIMIT: f32 = 1.0;
const LATHE_SLOPE: f32 = 0.8;
const HEIGHTFIELD_SLOPE: f32 = 0.7;
const SQRT_HALF: f32 = 0.70710678;
const SEGMENT_FLOATS: u32 = 11u;
const EDGE_FLOATS: u32 = 8u;
const POLY_FACE_FLOATS: u32 = 11u;
const HEIGHTFIELD_FLOATS: u32 = 11u;

struct Prim {
  op: u32, flags: u32, layer: u32, owner: u32,
  mat: u32, group: u32, data: u32, count: u32,
  center: vec3f, k: f32,
  u: vec3f, slope: f32,
  v: vec3f, sag: f32,
  w: vec3f, res: f32,
  lo: vec3f, bumpAmp: f32,
  hi: vec3f, bumpFreq: f32,
  shape: vec4f,
  bumpPhase: f32, maxThickness: f32, reach: f32, radius: f32,
}

struct Grid { origin: vec3f, inverseCell: f32, dims: vec3i, bricks: u32, cells: u32, items: u32, padA: u32, padB: u32 }

struct Params {
  lo: vec3f, sampleCapacity: u32,
  hi: vec3f, patchCapacity: u32,
  sunDir: vec3f, sunStrength: f32,
  ambient: f32, sky: f32, wobble: f32, zero: u32,
  near: Grid,
  far: Grid,
  materials: u32, materialFloats: u32, palette: u32, paths: u32,
  maskPolys: u32, maskVerts: u32, noiseOrder: u32, noiseValues: u32,
  pathCount: u32, paletteCount: u32, maskCount: u32, sourceCount: u32,
  faceCapacity: u32, tileCapacity: u32, splatCapacity: u32, dabCapacity: u32,
  sampleCount: u32, rowCount: u32, fat: f32, padA: u32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> prims: array<Prim>;
@group(0) @binding(2) var<storage, read> world: array<u32>;

fn f(at: u32) -> f32 { return bitcast<f32>(world[at]); }
fn f3(at: u32) -> vec3f { return vec3f(f(at), f(at + 1u), f(at + 2u)); }

fn noise(at: vec3f) -> f32 {
  let base = floor(at);
  let t = at - base;
  let i = vec3u(vec3i(base) & vec3i(255));
  let s = t * t * (3.0 - 2.0 * t);
  let order = params.noiseOrder;
  let a = world[order + i.x] + i.y;
  let b = world[order + i.x + 1u] + i.y;
  let corners = vec4u(world[order + a], world[order + b], world[order + a + 1u], world[order + b + 1u]) + i.z;
  var near: vec4f;
  var far: vec4f;
  for (var c = 0u; c < 4u; c++) {
    near[c] = f(params.noiseValues + world[order + corners[c]]);
    far[c] = f(params.noiseValues + world[order + corners[c] + 1u]);
  }
  let low = mix(near.xz, near.yw, s.x);
  let high = mix(far.xz, far.yw, s.x);
  return mix(mix(low.x, low.y, s.y), mix(high.x, high.y, s.y), s.z);
}

fn boxGap(prim: u32, at: vec3f) -> f32 {
  let gap = max(max(prims[prim].lo - at, at - prims[prim].hi), vec3f(0.0));
  return dot(gap, gap);
}

fn exceeds(prim: u32, at: vec3f, limit: f32) -> bool {
  let reach = (max(limit, 0.0) + prims[prim].sag) / prims[prim].slope + 1e-4;
  return boxGap(prim, at) > reach * reach;
}

fn outline(first: u32, count: u32, at: vec2f) -> f32 {
  var nearest = 1e18;
  var inside = false;
  for (var e = first; e < first + count * EDGE_FLOATS; e += EDGE_FLOATS) {
    let way = at - vec2f(f(e), f(e + 1u));
    let edge = vec2f(f(e + 2u), f(e + 3u));
    let gap = way - edge * clamp(dot(way, edge) * f(e + 4u), 0.0, 1.0);
    nearest = min(nearest, dot(gap, gap));
    if ((f(e + 1u) <= at.y) != (f(e + 6u) <= at.y) && at.x < f(e) + way.y * f(e + 5u)) { inside = !inside; }
  }
  return select(1.0, -1.0, inside) * sqrt(nearest);
}

fn segments(first: u32, count: u32, at: vec3f) -> f32 {
  var nearest = FAR;
  for (var s = first; s < first + count * SEGMENT_FLOATS; s += SEGMENT_FLOATS) {
    let way = at - f3(s);
    let axis = f3(s + 3u);
    let t = clamp(dot(way, axis) * f(s + 9u), 0.0, 1.0);
    nearest = min(nearest, length(way - axis * t) - (f(s + 7u) + f(s + 10u) * t));
  }
  return nearest;
}

fn latheRadius(first: u32, count: u32, t: f32) -> f32 {
  if (count == 0u) { return 0.0; }
  let along = t * f32(count - 1u);
  let i = min(u32(along), count - 1u);
  let start = f(first + i);
  return start + (f(first + min(i + 1u, count - 1u)) - start) * (along - f32(i));
}

fn vault(e: u32, local: vec3f) -> f32 {
  let at = local + f3(e + 13u);
  let archX = length(vec2f(abs(at.x) + f(e + 3u), at.y)) - f(e + 4u);
  let archZ = length(vec2f(abs(at.z) + f(e + 6u), at.y)) - f(e + 7u);
  let arch = min(archX, archZ);
  let shell = max(max(-arch, arch - f(e + 16u)), -at.y - f(e + 17u));
  let sides = max(max(f(e + 9u) - at.x, at.x - f(e + 10u)), max(f(e + 11u) - at.z, at.z - f(e + 12u)));
  return max(max(shell, sides), max(abs(at.x) - f(e), abs(at.z) - f(e + 1u)));
}

fn vaultDome(e: u32, at: vec3f) -> f32 {
  let radial = length(at.xz);
  let arch = length(vec2f(radial + f(e + 2u), at.y)) - f(e + 3u);
  let foot = f(e + 6u);
  return max(max(max(-arch, arch - f(e + 5u)), -at.y - foot), max(radial - f(e), -at.x - foot));
}

fn isInPit(e: u32, x: f32, z: f32) -> bool {
  let first = e + HEIGHTFIELD_FLOATS;
  for (var pit = first; pit < first + u32(f(e + 6u)) * 4u; pit += 4u) {
    if (x >= f(pit) && x <= f(pit + 1u) && z >= f(pit + 2u) && z <= f(pit + 3u)) { return true; }
  }
  return false;
}

fn heightAt(e: u32, x: f32, z: f32) -> f32 {
  if (isInPit(e, x, z)) { return f(e + 5u); }
  let size = vec2f(f(e + 3u), f(e + 4u));
  if (size.x < 2.0 || size.y < 2.0) { return 0.0; }
  let at = clamp((vec2f(x, z) - vec2f(f(e), f(e + 1u))) / f(e + 2u), vec2f(0.0), size - 1.001);
  let cell = floor(at);
  let t = at - cell;
  let columns = u32(size.x);
  let i = e + HEIGHTFIELD_FLOATS + u32(f(e + 6u)) * 4u + u32(cell.y) * columns + u32(cell.x);
  return mix(mix(f(i), f(i + 1u), t.x), mix(f(i + columns), f(i + columns + 1u), t.x), t.y);
}

fn poly(first: u32, count: u32, round: f32, at: vec3f) -> f32 {
  var highest = -FAR;
  for (var face = first; face < first + count * POLY_FACE_FLOATS; face += POLY_FACE_FLOATS) {
    highest = max(highest, dot(f3(face), at) - (f(face + 3u) - round));
  }
  return highest - round;
}

fn boxDistance(prim: u32, local: vec3f) -> f32 {
  let shape = prims[prim].shape;
  let q = abs(local) - (shape.xyz - shape.w);
  let inner = max(max(q.x, q.y), q.z);
  if (shape.w > 0.0 && (prims[prim].flags & FLAG_TILE) != 0u) {
    let bevel = max(max(q.x + q.y, q.y + q.z), q.z + q.x) - shape.w;
    return max(inner - shape.w, bevel * SQRT_HALF);
  }
  return length(max(q, vec3f(0.0))) + min(inner, 0.0) - shape.w;
}

fn ball(radii: vec3f, local: vec3f) -> f32 {
  if (radii.x == radii.y && radii.y == radii.z) { return length(local) - radii.x; }
  let scaled = local / radii;
  let steep = length(scaled / radii);
  if (steep <= 1e-9) { return -min(min(radii.x, radii.y), radii.z); }
  let reach = length(scaled);
  return reach * (reach - 1.0) / steep;
}

fn lathe(prim: u32, local: vec3f) -> f32 {
  let height = prims[prim].shape.x;
  let radius = latheRadius(prims[prim].data, prims[prim].count, clamp(local.y / height + 0.5, 0.0, 1.0));
  let q = vec2f((length(local.xz) - radius) * LATHE_SLOPE, abs(local.y) - height * 0.5);
  return min(max(q.x, q.y), 0.0) + length(max(q, vec2f(0.0)));
}

fn extrude(prim: u32, local: vec3f) -> f32 {
  let round = prims[prim].shape.y;
  let q = vec2f(outline(prims[prim].data, prims[prim].count, local.xy), abs(local.z) - prims[prim].shape.x * 0.5) + round;
  return min(max(q.x, q.y), 0.0) + length(max(q, vec2f(0.0))) - round;
}

fn bumped(prim: u32, distance: f32, at: vec3f) -> f32 {
  let amp = prims[prim].bumpAmp;
  if (amp <= 0.0) { return distance; }
  if (distance > amp + 0.25) { return distance - amp; }
  return distance - amp * (noise(at * prims[prim].bumpFreq + vec3f(prims[prim].bumpPhase * 3.7, 0.0, 0.0)) * 1.5 - 0.75);
}

fn wholeShape(prim: u32, at: vec3f) -> f32 {
  let way = at - prims[prim].center;
  let local = vec3f(dot(way, prims[prim].u), dot(way, prims[prim].v), dot(way, prims[prim].w));
  let data = prims[prim].data;
  var distance = FAR;
  switch (prims[prim].op) {
    case OP_BOX: { distance = boxDistance(prim, local); }
    case OP_BALL: { distance = ball(prims[prim].shape.xyz, local); }
    case OP_LATHE: { distance = lathe(prim, local); }
    case OP_TUBE: { distance = segments(data, prims[prim].count, at); }
    case OP_TORUS: { distance = length(vec2f(length(local.xz) - prims[prim].shape.x, local.y)) - prims[prim].shape.y; }
    case OP_EXTRUDE: { distance = extrude(prim, local); }
    case OP_VAULT: { distance = vault(data, local); }
    case OP_VAULT_DOME: { distance = vaultDome(data, local); }
    case OP_HEIGHTFIELD: { distance = (at.y - heightAt(data, at.x, at.z)) * HEIGHTFIELD_SLOPE; }
    case OP_POLY: { distance = poly(data, prims[prim].count, prims[prim].shape.x, way); }
    default: {}
  }
  return bumped(prim, distance, at);
}

// Drivers inline every call, so the shape code is called from one place only here and in runDistance.
fn shapeDistance(prim: u32, at: vec3f) -> f32 {
  let isCut = prims[prim].op == OP_CUT;
  let base = select(prim, prims[prim].data, isCut);
  let last = select(prim, base + prims[prim].count, isCut);
  let round = select(0.0, prims[prim].shape.x, isCut);
  var solid = FAR;
  var tools = FAR;
  for (var part = base; part <= last; part++) {
    if (part != base && exceeds(part, at, max(round, -solid))) { continue; }
    let distance = wholeShape(part, at);
    if (part == base) { solid = distance; } else { tools = min(tools, distance); }
  }
  if (!isCut) { return solid; }
  var distance = max(solid, -tools);
  if (round > 0.0) { distance = min(-round, distance) + length(max(vec2f(round + solid, round - tools), vec2f(0.0))); }
  return bumped(prim, distance, at);
}

fn cutMaterial(prim: u32, at: vec3f) -> u32 {
  var mat = prims[prim].mat;
  if (prims[prim].op != OP_CUT) { return mat; }
  let base = prims[prim].data;
  var best = -FAR;
  for (var part = base; part <= base + prims[prim].count; part++) {
    if (part != base && exceeds(part, at, -best)) { continue; }
    let distance = wholeShape(part, at);
    if (part == base) { best = distance; }
    else if (-distance > best + 1e-7) {
      best = -distance;
      if (prims[part].mat != 0u) { mat = prims[part].mat; }
    }
  }
  return mat;
}

// The distance to an oval ball can be too short, so Rust's test against the enclosing ball decides whether it counts.
fn isWorthEvaluating(prim: u32, at: vec3f, limit: f32, best: f32) -> bool {
  let op = prims[prim].op;
  if (op == OP_BOX) { return true; }
  if (op == OP_BALL && distance(at, prims[prim].center) > best + prims[prim].k + prims[prim].radius + prims[prim].bumpAmp) { return false; }
  return !exceeds(prim, at, limit);
}

// The rival is the nearest other shape, or -FAR where a hollow is about as near as the surface.
struct Hit { distance: f32, own: u32, ownNegative: u32, rival: f32 }
struct Run { first: u32, positives: u32, negatives: u32 }

fn runAt(item: u32) -> Run {
  let counts = world[item + 1u];
  return Run(item + 2u, counts & 0xffffu, counts >> 16u);
}

fn runEnd(run: Run) -> u32 { return run.first + run.positives + run.negatives; }

fn cellItems(grid: Grid, at: vec3f) -> vec2u {
  let cell = vec3i(floor((at - grid.origin) * grid.inverseCell));
  if (any(cell < vec3i(0)) || any(cell >= grid.dims * 8)) { return vec2u(0u); }
  let brick = cell >> vec3u(3u);
  let slot = world[grid.bricks + u32((brick.x * grid.dims.y + brick.y) * grid.dims.z + brick.z)];
  if (slot == NONE) { return vec2u(0u); }
  let inner = vec3u(cell & vec3i(7));
  let index = grid.cells + slot * 512u + (inner.x * 8u + inner.y) * 8u + inner.z;
  let list = grid.items + world[index];
  return vec2u(list + 1u, list + 1u + world[list]);
}

// A rival is found when it is less than the margin farther than the surface.
fn runDistance(run: Run, at: vec3f, margin: f32) -> Hit {
  var hit = Hit(FAR, NONE, NONE, FAR);
  var nearest = FAR;
  var group = NONE;
  var blend = 0.0;
  var groupDistance = FAR;
  var groupOwn = NONE;
  let negativesFrom = run.first + run.positives;
  for (var i = run.first; i < runEnd(run); i++) {
    let prim = world[i];
    let isNegative = i >= negativesFrom;
    if (i == negativesFrom || (!isNegative && prims[prim].group != group)) {
      if (groupDistance < hit.distance) { hit.distance = groupDistance; hit.own = groupOwn; }
      if (isNegative) { hit.distance = min(hit.distance, FIELD_LIMIT); }
      group = prims[prim].group;
      blend = prims[prim].k;
      groupDistance = FAR;
      groupOwn = NONE;
    }
    var limit = min(min(groupDistance, hit.distance), FIELD_LIMIT);
    if (isNegative) { limit = -hit.distance; } else if (blend > 0.0) { limit = groupDistance + blend; }
    if (!isWorthEvaluating(prim, at, limit + margin, select(min(groupDistance, hit.distance), FAR, isNegative))) { continue; }
    let distance = shapeDistance(prim, at);
    if (isNegative) {
      if (-distance >= hit.distance - margin) { hit.rival = -FAR; }
      if (-distance > hit.distance) { hit.distance = -distance; hit.ownNegative = prim; }
      continue;
    }
    hit.rival = min(hit.rival, max(nearest, distance));
    nearest = min(nearest, distance);
    if (distance < groupDistance) { groupOwn = prim; }
    if (blend > 0.0 && groupDistance < ENDLESS) {
      let h = max(blend - abs(groupDistance - distance), 0.0) / blend;
      groupDistance = min(groupDistance, distance) - h * h * blend * 0.25;
    } else {
      groupDistance = min(groupDistance, distance);
    }
  }
  if (groupDistance < hit.distance) { hit.distance = groupDistance; hit.own = groupOwn; }
  hit.distance = min(hit.distance, FIELD_LIMIT);
  return hit;
}

fn fieldWithin(items: vec2u, layer: u32, at: vec3f, margin: f32) -> Hit {
  var item = items.x;
  while (item < items.y) {
    let run = runAt(item);
    if (world[item] == layer) { return runDistance(run, at, margin); }
    item = runEnd(run);
  }
  return Hit(FIELD_LIMIT, NONE, NONE, FAR);
}

fn fieldIn(items: vec2u, layer: u32, at: vec3f) -> Hit { return fieldWithin(items, layer, at, 0.0); }

fn nearField(layer: u32, at: vec3f) -> f32 { return fieldIn(cellItems(params.near, at), layer, at).distance; }
fn skyField(layer: u32, at: vec3f) -> f32 { return fieldIn(cellItems(params.far, at), layer, at).distance; }

fn isClaimed(layer: u32, at: vec3f, normal: vec3f) -> bool {
  let items = cellItems(params.near, at);
  let probe = at + normal * CLAIM_PROBE;
  var item = items.x;
  var isTouched = false;
  while (item < items.y) {
    let run = runAt(item);
    let isProbing = isTouched || world[item] == layer;
    let distance = runDistance(run, select(at, probe, isProbing), 0.0).distance;
    if (distance < select(-CLAIM_TOUCH, -CLAIM_HALF_PROBE, isProbing)) { return true; }
    isTouched = !isProbing && distance < CLAIM_HALF_PROBE;
    if (!isTouched) { item = runEnd(run); }
  }
  return false;
}
`;
