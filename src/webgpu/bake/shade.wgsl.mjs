import { sineWgsl } from './sine.wgsl.mjs';

export const shadeWgsl = /* wgsl */ `
const MATERIAL_EMISSIVE: u32 = 1u;
const MATERIAL_SKIP: u32 = 2u;

const HIDDEN: u32 = 0u;
const SHOWN: u32 = 0x80000000u;
const EMISSIVE: u32 = 0x1000000u;
const UNKNOWN_SHADE: f32 = -1e9;

struct Ramp { first: u32, count: u32 }

// The hash below needs its inputs and every step rounded like Rust. The unknown zero keeps the compiler from fusing steps.
fn rounded(x: f32) -> f32 { return bitcast<f32>(bitcast<u32>(x) ^ params.zero); }

struct Halves { high: f32, low: f32 }

fn halvesOf(x: f32) -> Halves {
  let scaled = rounded(x * 4097.0);
  let high = rounded(scaled - rounded(scaled - x));
  return Halves(high, rounded(x - high));
}

// Division may be a few steps off here but not in Rust, and joints of a pattern often lie exactly on a sample.
fn quotient(a: f32, b: f32) -> f32 {
  let near = rounded(a / b);
  let product = rounded(near * b);
  let n = halvesOf(near);
  let d = halvesOf(b);
  let crossed = rounded(rounded(rounded(n.high * d.high) - product) + rounded(n.high * d.low));
  let lost = rounded(rounded(crossed + rounded(n.low * d.high)) + rounded(n.low * d.low));
  return rounded(near + rounded(rounded(rounded(a - product) - lost) / b));
}

${sineWgsl}
fn hash(argument: f32) -> f32 {
  let scaled = rounded(sine(argument) * 43758.5453);
  return scaled - floor(scaled);
}

fn hash2(a: f32, b: f32) -> f32 {
  return hash(rounded(rounded(rounded(a) * 127.1) + rounded(rounded(b) * 311.7)));
}

fn hash3(at: vec3f) -> f32 {
  return hash(rounded(rounded(rounded(rounded(at.x) * 127.1) + rounded(rounded(at.y) * 311.7)) + rounded(rounded(at.z) * 74.7)));
}

fn kitNoise(at: vec3f) -> f32 {
  let base = floor(at);
  let t = at - base;
  let s = t * t * (3.0 - 2.0 * t);
  var corners: array<f32, 8>;
  for (var i = 0u; i < 8u; i++) { corners[i] = hash3(base + vec3f(vec3u(i, i >> 1u, i >> 2u) & vec3u(1u))); }
  let near = mix(mix(corners[0], corners[1], s.x), mix(corners[2], corners[3], s.x), s.y);
  let far = mix(mix(corners[4], corners[5], s.x), mix(corners[6], corners[7], s.x), s.y);
  return mix(near, far, s.z);
}

fn rampAt(at: u32) -> Ramp { return Ramp(at + 1u, u32(f(at))); }
fn rampAfter(ramp: Ramp) -> Ramp { return rampAt(ramp.first + ramp.count); }

fn brickTones(brick: u32) -> u32 { return brick + 5u + u32(f(brick + 4u)); }

fn brickRamp(brick: u32, at: vec2f) -> Ramp {
  let block = f(brick);
  let course = f(brick + 1u);
  let joint = f(brick + 2u);
  let mortar = rampAt(brick + 4u);
  let tones = brickTones(brick);
  let toneCount = u32(f(tones));
  let courses = quotient(at.y, course);
  let row = floor(courses);
  let shifted = quotient(at.x, block) + f32(i32(row) & 1) * 0.5;
  let column = floor(shifted);
  if (toneCount == 0u || (shifted - column) * block < joint || (courses - row) * course < joint) { return mortar; }
  let pick = min(u32(hash2(column, row) * f32(toneCount)), toneCount - 1u);
  var ramp = rampAt(tones + 1u);
  for (var tone = 0u; tone < pick; tone++) { ramp = rampAfter(ramp); }
  return ramp;
}

fn afterBrick(brick: u32) -> u32 {
  let tones = brickTones(brick);
  var next = tones + 1u;
  for (var tone = 0u; tone < u32(f(tones)); tone++) { next += 1u + u32(f(next)); }
  return next;
}

fn isInMask(first: u32, count: u32, x: f32, z: f32) -> bool {
  var inside = false;
  var before = first + count * 2u - 2u;
  for (var i = first; i < first + count * 2u; i += 2u) {
    let a = vec2f(f(i), f(i + 1u));
    let b = vec2f(f(before), f(before + 1u));
    if ((a.y > z) != (b.y > z) && x < (b.x - a.x) * (z - a.y) / (b.y - a.y) + a.x) { inside = !inside; }
    before = i;
  }
  return inside;
}

fn isIndoors(at: vec3f) -> bool {
  for (var i = params.maskCount; i > 0u; i--) {
    let mask = params.maskPolys + (i - 1u) * MASK_POLY_STRIDE;
    if (at.x < f(mask + 3u) || at.z < f(mask + 4u) || at.x > f(mask + 5u) || at.z > f(mask + 6u)) { continue; }
    if (isInMask(params.maskVerts + world[mask], world[mask + 1u], at.x, at.z)) {
      return at.y <= f(mask + 7u) && world[mask + 2u] == 1u;
    }
  }
  return false;
}

fn pathGap(at: vec3f) -> f32 {
  var nearest = 1e30;
  for (var path = params.paths; path < params.paths + params.pathCount * 5u; path += 5u) {
    let start = vec2f(f(path), f(path + 1u));
    let along = vec2f(f(path + 2u), f(path + 3u)) - start;
    let squared = dot(along, along);
    let t = select(clamp(dot(at.xz - start, along) / max(squared, 1e-30), 0.0, 1.0), 0.0, squared == 0.0);
    nearest = min(nearest, distance(at.xz, start + along * t) - f(path + 4u));
  }
  return nearest - (kitNoise(vec3f(at.x * MEADOW_FREQ, 3.1, at.z * MEADOW_FREQ)) - 0.5);
}

fn grassRamp(grass: Ramp, at: vec3f) -> Ramp {
  let isLush = kitNoise(vec3f(at.x * MEADOW_FREQ, 0.0, at.z * MEADOW_FREQ)) > MEADOW_THRESHOLD;
  return Ramp(grass.first, select(min(grass.count, 1u), grass.count, isLush));
}

fn rippleRamp(shadow: Ramp, sand: Ramp, at: vec3f) -> Ramp {
  let drift = kitNoise(vec3f(at.x * RIPPLE_WARP_FREQ, 0.0, at.z * RIPPLE_WARP_FREQ)) * RIPPLE_WARP;
  let phase = quotient(rounded(at.x + rounded(at.z * RIPPLE_SLANT)) + drift, RIPPLE_SPACING);
  if (phase - floor(phase) < RIPPLE_SHADOW) { return shadow; }
  return sand;
}

fn pathRamp(open: Ramp, bare: Ramp, path: Ramp, gap: f32, at: vec3f) -> Ramp {
  if (gap >= 0.0) { return open; }
  let grain = hash2(floor(quotient(at.x, PATH_GRAIN_CELL)), floor(quotient(at.z, PATH_GRAIN_CELL)));
  if (gap > -PATH_REACH_BAND && grain < PATH_EDGE_SPLIT) { return open; }
  if (grain < PATH_BARE_SPLIT) { return bare; }
  return path;
}

// Edges are worn, the foot of a wall and the runs below a ledge are dark.
fn agedRamp(layer: u32, start: u32, at: vec3f, normal: vec3f) -> Ramp {
  let foot = f(start);
  let streak = f(start + 1u);
  let dark = rampAt(start + 3u);
  let worn = rampAfter(dark);
  let blot = kitNoise(at * 1.7);
  let wear = f(start + 2u) * (0.45 + 0.8 * blot);
  let reach = streak * (kitNoise(vec3f(at.x * 3.4 + 9.0, 0.5, at.z * 3.4)) * 1.25 - 0.1);
  let isWall = abs(normal.y) < 0.5;
  var isEdge = true;
  var h = 0.12;
  while (isEdge || (isWall && h < streak)) {
    let probe = select(at + vec3f(normal.x * LEDGE_OUT, h, normal.z * LEDGE_OUT), at - normal * EDGE_PROBE, isEdge);
    let depth = nearField(layer, probe);
    if (isEdge) {
      if ((EDGE_PROBE + depth) / EDGE_PROBE * wear > 0.42) { return worn; }
      isEdge = false;
      continue;
    }
    if (depth < 0.0) {
      if (h < reach || h < LEDGE_NEAR) { return dark; }
      break;
    }
    h += LEDGE_STEP;
  }
  if (at.y + (blot - 0.5) * 0.9 < foot && normal.y < 0.5) { return dark; }
  return rampAfter(worn);
}

fn rampOf(layer: u32, material: u32, at: vec3f, normal: vec3f) -> Ramp {
  let start = params.materialFloats + world[material + 4u];
  switch (world[material + 3u]) {
    case PAT_PATCHY: {
      let patchy = rampAt(start + 2u);
      if (kitNoise(at * f(start)) > f(start + 1u)) { return patchy; }
      return rampAfter(patchy);
    }
    case PAT_BRICK: {
      return brickRamp(start, select(vec2f(at.x + at.z, at.y), at.xz, f(start + 3u) != 0.0));
    }
    case PAT_WALL: {
      let along = vec2f(rounded(at.x * f(start)) + rounded(at.z * f(start + 1u)), at.y);
      if (isIndoors(at)) { return brickRamp(start + 2u, along); }
      return brickRamp(afterBrick(start + 2u), along);
    }
    case PAT_MEADOW: {
      let grass = rampAt(start);
      return pathRamp(grassRamp(grass, at), grass, rampAfter(grass), pathGap(at), at);
    }
    case PAT_SAND: {
      let shadow = rampAt(start);
      let sand = rampAfter(shadow);
      return pathRamp(rippleRamp(shadow, sand, at), sand, shadow, pathGap(at), at);
    }
    case PAT_CRACKED: {
      let crack = rampAt(start + 2u);
      if (abs(kitNoise(at * f(start)) - 0.5) < f(start + 1u)) { return crack; }
      return rampAfter(crack);
    }
    case PAT_AGED: { return agedRamp(layer, start, at, normal); }
    default: { return Ramp(params.materialFloats + world[material], world[material + 1u]); }
  }
}

fn openSky(layer: u32, at: vec3f, normal: vec3f) -> f32 {
  var hidden = 0.0;
  var weight = 1.0;
  for (var i = 1u; i <= 3u; i++) {
    let h = AO_R * f32(i);
    hidden += max(h - skyField(layer, at + normal * h), 0.0) * weight / h;
    weight *= 0.6;
  }
  return clamp(1.0 - AO_K * hidden / 1.96, 0.0, 1.0);
}

fn shadeOf(layer: u32, at: vec3f, normal: vec3f) -> f32 {
  let sunlight = params.sunStrength * max(dot(normal, params.sunDir), 0.0);
  let light = openSky(layer, at, normal) * (params.ambient + params.sky * (0.5 + 0.5 * normal.y)) + sunlight;
  return light + params.wobble * (noise(vec3f(at.x * 3.1 + 7.0, at.y * 3.1, at.z * 3.1)) - 0.5);
}

fn materialOf(id: u32) -> u32 { return params.materials + (id - 1u) * MATERIAL_STRIDE; }

fn isPainted(prim: u32) -> bool {
  let mat = prims[prim].mat;
  return mat != 0u && world[materialOf(mat) + 1u] > 0u;
}

fn sourceOf(hit: Hit) -> u32 {
  if (hit.ownNegative != NONE && isPainted(hit.ownNegative)) { return hit.ownNegative; }
  return hit.own;
}

fn shownMaterial(source: u32, at: vec3f) -> u32 {
  let mat = cutMaterial(source, at);
  if (mat == 0u) { return NONE; }
  let material = materialOf(mat);
  if (world[material + 1u] == 0u || (world[material + 2u] & MATERIAL_SKIP) != 0u) { return NONE; }
  return material;
}

fn paintedBy(hit: Hit, at: vec3f) -> u32 { return shownMaterial(sourceOf(hit), at); }

// The flat shade is that of a whole face, which holds for materials without a pattern.
fn toneOf(layer: u32, material: u32, at: vec3f, normal: vec3f, flatShade: f32) -> u32 {
  let ramp = rampOf(layer, material, at, normal);
  if (ramp.count == 0u) { return HIDDEN; }
  let isEmissive = (world[material + 2u] & MATERIAL_EMISSIVE) != 0u;
  var shade = flatShade;
  if (isEmissive) { shade = f(material + 7u); }
  else if (world[material + 3u] != PAT_FLAT || flatShade == UNKNOWN_SHADE) { shade = shadeOf(layer, at, normal); }
  let index = u32(clamp(floor(shade * f32(ramp.count)), 0.0, f32(ramp.count - 1u)));
  let colour = u32(f(ramp.first + index));
  var tone = SHOWN | select(0u, EMISSIVE, isEmissive);
  if (colour < params.paletteCount) { tone |= world[params.palette + colour]; }
  return tone;
}

fn emissiveFlag(tone: u32) -> u32 { return select(0u, REC_FLAG_EMISSIVE, (tone & EMISSIVE) != 0u); }
`;
