import { fieldWgsl } from './field.wgsl.mjs';
import { maskWgsl } from './mask.wgsl.mjs';
import { BLOCK, CASTER } from './moon-casters.mjs';
import { schemaWgsl } from './schema.mjs';
import { overEach } from './stage.mjs';

export const BLOCK_COLUMNS = 256;

const kinds = Object.entries(CASTER).map(([name, kind]) => `const CASTER_${name}: u32 = ${kind}u;`).join('\n');

export const moonWgsl = /* wgsl */ `
${schemaWgsl}
${fieldWgsl}
${maskWgsl}
${kinds}
const BLOCK: u32 = ${BLOCK}u;
const HIT: f32 = 0.005;
const LEAST_STEP: f32 = 0.005;
const MOST_STEPS: u32 = 96u;
const PARALLEL: f32 = 1e-8;
const GROUND_BISECTIONS: u32 = 6u;
const PIT_SLACK: f32 = 1.0;
const MISS: f32 = FAR;

struct Caster {
  kind: u32, shape: u32, first: u32, positives: u32,
  negatives: u32, blend: f32, pad: u32, firstBlock: u32,
  lo: vec3f, nearest: f32,
  hi: vec3f, stepScale: f32,
  corner: vec2u, size: vec2u,
}

struct Plane {
  origin: vec3f, texel: f32,
  right: vec3f, maxDepth: f32,
  up: vec3f, stride: u32,
  dir: vec3f, texels: u32,
  casterCount: u32, firstBlock: u32, endBlock: u32, pad: u32,
}

@group(0) @binding(3) var<storage, read> casters: array<Caster>;
@group(0) @binding(4) var<storage, read> members: array<u32>;
@group(0) @binding(5) var<storage, read_write> depths: array<atomic<u32>>;
@group(0) @binding(6) var<uniform> plane: Plane;

fn clearTexel(texel: u32) { atomicStore(&depths[texel], bitcast<u32>(MISS)); }
${overEach('clear', 'clearTexel', 'plane.texels')}
struct Ray { origin: vec3f, dir: vec3f }
struct Span { start: f32, end: f32 }

fn isEmpty(span: Span) -> bool { return span.start > span.end; }

fn spanIn(ray: Ray, lo: vec3f, hi: vec3f, within: Span) -> Span {
  var span = within;
  for (var axis = 0u; axis < 3u; axis++) {
    if (abs(ray.dir[axis]) < PARALLEL) {
      if (ray.origin[axis] < lo[axis] || ray.origin[axis] > hi[axis]) { return Span(1.0, 0.0); }
      continue;
    }
    let a = (lo[axis] - ray.origin[axis]) / ray.dir[axis];
    let b = (hi[axis] - ray.origin[axis]) / ray.dir[axis];
    span.start = max(span.start, min(a, b));
    span.end = min(span.end, max(a, b));
  }
  return span;
}

fn turnedInto(prim: u32, way: vec3f) -> vec3f { return vec3f(dot(way, prims[prim].u), dot(way, prims[prim].v), dot(way, prims[prim].w)); }

fn localRay(prim: u32, ray: Ray) -> Ray { return Ray(turnedInto(prim, ray.origin - prims[prim].center), turnedInto(prim, ray.dir)); }

fn ballHit(prim: u32, ray: Ray, span: Span) -> f32 {
  let radii = prims[prim].shape.xyz;
  let local = localRay(prim, ray);
  let start = local.origin / radii;
  let way = local.dir / radii;
  let a = dot(way, way);
  let b = dot(start, way);
  let inner = b * b - a * (dot(start, start) - 1.0);
  if (inner < 0.0) { return MISS; }
  let root = sqrt(inner);
  if ((root - b) / a < span.start) { return MISS; }
  return max((-b - root) / a, span.start);
}

fn casterDistance(caster: Caster, at: vec3f) -> f32 {
  if (caster.kind == CASTER_SEGMENT) { return segments(caster.shape, 1u, at); }
  var solid = FAR;
  for (var i = 0u; i < caster.positives + caster.negatives; i++) {
    let prim = members[caster.first + i];
    let isTool = i >= caster.positives;
    if (exceeds(prim, at, select(solid + caster.blend, -solid, isTool))) { continue; }
    let distance = shapeDistance(prim, at);
    if (isTool) {
      solid = max(solid, -distance);
    } else if (caster.blend > 0.0 && solid < ENDLESS) {
      let h = max(caster.blend - abs(solid - distance), 0.0) / caster.blend;
      solid = min(solid, distance) - h * h * caster.blend * 0.25;
    } else {
      solid = min(solid, distance);
    }
  }
  return solid;
}

fn march(caster: Caster, ray: Ray, span: Span) -> f32 {
  var t = span.start;
  for (var step = 0u; step < MOST_STEPS; step++) {
    let distance = casterDistance(caster, ray.origin + ray.dir * t);
    if (distance <= HIT) { return t; }
    t += max(distance * caster.stepScale, LEAST_STEP);
    if (t > span.end) { break; }
  }
  return MISS;
}

fn isOutside(at: vec3f) -> bool {
  let mask = maskUnder(at);
  return mask != NONE && world[mask + 2u] == 0u;
}

fn groundHit(ground: u32, ray: Ray, span: Span) -> f32 {
  let data = prims[ground].data;
  let pitFloor = f(data + 5u) + PIT_SLACK;
  let step = max(f(data + 2u) * 0.5, 0.05);
  var t = span.start;
  var before = t;
  var wasAbove = false;
  loop {
    let at = ray.origin + ray.dir * t;
    let height = heightAt(data, at.x, at.z);
    let isAbove = at.y > height;
    if (!isAbove && height > pitFloor && isOutside(at)) { break; }
    if (t >= span.end) { return MISS; }
    before = t;
    wasAbove = isAbove;
    t = min(t + step, span.end);
  }
  if (!wasAbove) { return t; }
  for (var i = 0u; i < GROUND_BISECTIONS; i++) {
    let middle = 0.5 * (before + t);
    let at = ray.origin + ray.dir * middle;
    if (at.y <= heightAt(data, at.x, at.z)) { t = middle; } else { before = middle; }
  }
  return t;
}

fn hitOf(caster: Caster, ray: Ray, within: Span) -> f32 {
  var span = within;
  if (caster.kind == CASTER_GROUND) { return groundHit(caster.shape, ray, span); }
  if (caster.kind == CASTER_BALL && caster.negatives == 0u) { return ballHit(caster.shape, ray, span); }
  if (caster.kind == CASTER_SHARP_BOX || caster.kind == CASTER_ROUND_BOX) {
    let half = prims[caster.shape].shape.xyz;
    span = spanIn(localRay(caster.shape, ray), -half, half, span);
  }
  if (caster.kind == CASTER_OUTLINE) {
    let bounds = prims[caster.shape].data + prims[caster.shape].count * EDGE_FLOATS;
    let round = prims[caster.shape].shape.y;
    let halfDepth = prims[caster.shape].shape.x * 0.5;
    let lo = vec3f(f(bounds) - round, f(bounds + 1u) - round, -halfDepth);
    let hi = vec3f(f(bounds + 2u) + round, f(bounds + 3u) + round, halfDepth);
    span = spanIn(localRay(caster.shape, ray), lo, hi, span);
  }
  if (isEmpty(span)) { return MISS; }
  if (caster.kind == CASTER_SHARP_BOX && caster.negatives == 0u) { return span.start; }
  return march(caster, ray, span);
}

fn casterOf(block: u32) -> u32 {
  var low = 0u;
  var high = plane.casterCount;
  while (high - low > 1u) {
    let middle = (low + high) / 2u;
    if (casters[middle].firstBlock <= block) { low = middle; } else { high = middle; }
  }
  return low;
}

@compute @workgroup_size(BLOCK, BLOCK)
fn trace(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) lane: vec3u) {
  let block = plane.firstBlock + group.y * ${BLOCK_COLUMNS}u + group.x;
  if (block >= plane.endBlock) { return; }
  let caster = casters[casterOf(block)];
  let columns = (caster.size.x + BLOCK - 1u) / BLOCK;
  let index = block - caster.firstBlock;
  let inside = vec2u(index % columns, index / columns) * BLOCK + lane.xy;
  if (any(inside >= caster.size)) { return; }
  let texel = caster.corner + inside;
  let slot = texel.y * plane.stride + texel.x;
  let nearest = bitcast<f32>(atomicLoad(&depths[slot]));
  if (caster.nearest >= nearest) { return; }
  let at = (vec2f(texel) + 0.5) * plane.texel;
  let ray = Ray(plane.origin + plane.up * at.y + plane.right * at.x, plane.dir);
  let span = spanIn(ray, caster.lo, caster.hi, Span(0.0, min(plane.maxDepth, nearest)));
  if (isEmpty(span)) { return; }
  let hit = hitOf(caster, ray, span);
  if (hit < nearest) { atomicMin(&depths[slot], bitcast<u32>(hit)); }
}
`;
