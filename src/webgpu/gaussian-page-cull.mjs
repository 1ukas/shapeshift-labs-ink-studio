import { TEXTURE_ROW as pageSplats } from '../page-bounds.mjs';
import { splatRecordWGSL } from '../splat-record-wgsl.mjs';

const cullLanes = 64;
export const surfaceGroupSplats = 128;
export const markWords = surfaceGroupSplats / 32;
export const drawnGroupBit = 2 ** 31;
export const retestGroupBit = 2 ** 30;
const pageGroups = pageSplats / surfaceGroupSplats;
const boxBytes = 32;
export const sides = 6;
const sideBytes = 48;
const settingsBytes = 16;
const nowhere = '1e30';
// A drawn splat that got hidden is noticed within this many frames.
const retestFrames = 8;
// Seen from beyond this distance the stones of a wall grow over their joints, by this much at most.
const jointReach = { from: '17.0', grown: '0.16' };

const seenBit = 1;
const listedBit = 2;
const padPixels = 1.5;
// The projection of a disc is linear around its centre, up to this far beyond the edge of the screen.
const slopeReach = 1.3;
// A gap between tiles is drawn a few pixels behind the distance it stores, and that distance is a half float.
const gapPixels = 6;
const storedPrecision = 1 / 512;

export const coveredWgsl = binding => /* wgsl */ `
@group(0) @binding(${binding}) var pyramid: texture_2d<f32>;

fn isCovered(center: vec3f, extent: vec3f) -> bool {
  let nearest = -center.z - extent.z;
  if (!(nearest > camera.clip.x)) { return false; }
  let farthest = -center.z + extent.z;
  let focal = camera.viewport.z;
  let screen = camera.viewport.xy;
  var lo = center.xy - extent.xy;
  var hi = center.xy + extent.xy;
  lo /= select(vec2f(nearest), vec2f(farthest), lo >= vec2f(0.0));
  hi /= select(vec2f(farthest), vec2f(nearest), hi >= vec2f(0.0));
  let low = max(vec2f(0.0), vec2f(lo.x, -hi.y) * focal + screen - ${padPixels});
  let high = min(2.0 * screen - 1.0, vec2f(hi.x, -lo.y) * focal + screen + ${padPixels});
  if (!all(low <= high)) { return false; }
  let toTexel = vec2f(textureDimensions(pyramid)) / (2.0 * screen);
  let first = vec2u(low * toTexel);
  let last = vec2u(high * toTexel);
  var level = 0u;
  let coarsest = textureNumLevels(pyramid) - 1u;
  while (level < coarsest && any((last >> vec2u(level)) - (first >> vec2u(level)) > vec2u(3u))) { level++; }
  let edge = textureDimensions(pyramid, level) - 1u;
  let start = min(first >> vec2u(level), edge);
  let stop = min(last >> vec2u(level), edge);
  let limit = nearest * (1.0 - ${gapPixels}.0 / focal - ${storedPrecision});
  for (var y = start.y; y <= stop.y; y++) {
    for (var x = start.x; x <= stop.x; x++) {
      if (textureLoad(pyramid, vec2u(x, y), level).x >= limit) { return false; }
    }
  }
  return true;
}
`;

const sideStruct = `struct Side { low: vec3f, offset: f32, high: vec3f, spare: f32, splats: vec4u }
struct Sides { center: vec3f, sides: array<Side, ${sides}> }`;

// The splats of a group are sorted by the side they face. A side is unseen when the eye lies behind the planes of all its splats.
export const unseenSideWgsl = binding => /* wgsl */ `
${sideStruct}
@group(0) @binding(${binding}) var<storage, read> facings: array<Sides>;
fn unseenSide(group: u32, index: u32, eye: vec3f) -> vec4u {
  let center = facings[group].center;
  let side = facings[group].sides[index];
  let toCenter = center - eye;
  let nearest = dot(min(side.low * toCenter, side.high * toCenter), vec3f(1.0)) + side.offset;
  return select(vec4u(0u), side.splats, nearest > 1e-4 * (1.0 + length(toCenter)));
}
`;

const cullShader = /* wgsl */ `
struct Camera { view: mat4x4f, viewport: vec4f, clip: vec4f }
struct Box { lo: vec3f, hi: vec3f }
struct Settings { groups: u32, bank: u32, margin: f32, turn: u32 }
struct Listed { count: atomic<u32>, waiting: u32, groups: array<u32> }
@group(0) @binding(0) var<uniform> camera: Camera;
@group(0) @binding(1) var<uniform> settings: Settings;
@group(0) @binding(2) var<storage, read> boxes: array<Box>;
@group(0) @binding(3) var<storage, read_write> states: array<u32>;
@group(0) @binding(4) var<storage, read_write> listed: Listed;
@group(0) @binding(6) var<storage, read> banks: array<u32>;
${coveredWgsl(5)}

fn isOutside(center: vec3f, half: vec3f, plane: vec3f, reach: vec3f) -> bool {
  let turned = reach * mat3x3f(camera.view[0].xyz, camera.view[1].xyz, camera.view[2].xyz);
  return dot(plane, center) > dot(abs(turned), half);
}
fn isInFrustum(center: vec3f, half: vec3f, extent: vec3f) -> bool {
  if (-center.z + extent.z < camera.clip.x || -center.z - extent.z > camera.clip.y) { return false; }
  let focal = camera.viewport.z;
  let edge = camera.viewport.xy + ${padPixels};
  for (var side = -1.0; side <= 1.0; side += 2.0) {
    if (isOutside(center, half, vec3f(side * focal, 0.0, edge.x), vec3f(side * focal, 0.0, edge.x * ${slopeReach})) ||
        isOutside(center, half, vec3f(0.0, side * focal, edge.y), vec3f(0.0, side * focal, edge.y * ${slopeReach}))) { return false; }
  }
  return true;
}

fn listGroup(group: u32, isSecond: bool) {
  if (group >= settings.groups) { return; }
  let state = states[group];
  if (banks[group / ${pageGroups}u] != settings.bank) {
    states[group] = state & ${seenBit}u;
    return;
  }
  let box = boxes[group];
  var isListed = false;
  if (box.lo.x <= box.hi.x && (isSecond || (state & ${seenBit}u) != 0u)) {
    let center = (camera.view * vec4f((box.lo + box.hi) * 0.5, 1.0)).xyz;
    let size = (box.hi - box.lo) * 0.5;
    let half = size + settings.margin + select(0.0, ${jointReach.grown}, length(center) + length(size) > ${jointReach.from});
    let extent = abs(camera.view[0].xyz) * half.x + abs(camera.view[1].xyz) * half.y + abs(camera.view[2].xyz) * half.z;
    isListed = isInFrustum(center, half, extent) && !(isSecond && isCovered(center, extent));
  }
  let isDrawn = isSecond && (state & ${listedBit}u) != 0u;
  if (isListed) {
    let isRetested = (group + settings.turn) % ${retestFrames}u == 0u;
    listed.groups[atomicAdd(&listed.count, 1u)] = group | select(0u, ${drawnGroupBit}u, isDrawn) | select(0u, ${retestGroupBit}u, isRetested);
  }
  let isSeen = select((state & ${seenBit}u) != 0u, isListed, isSecond);
  states[group] = select(0u, ${seenBit}u, isSeen) | select(0u, ${listedBit}u, isListed);
}

@compute @workgroup_size(${cullLanes})
fn listSeen(@builtin(global_invocation_id) id: vec3u) { listGroup(id.x, false); }
@compute @workgroup_size(${cullLanes})
fn listUncovered(@builtin(global_invocation_id) id: vec3u) { listGroup(id.x, true); }
`;

const boxShader = /* wgsl */ `
${splatRecordWGSL}
struct Chunk { identity: vec4u, splats: array<array<u32, 8>> }
struct Box { lo: vec3f, hi: vec3f }
${sideStruct}
@group(0) @binding(0) var<storage, read> chunk: Chunk;
@group(0) @binding(1) var<storage, read> changed: array<u32>;
@group(0) @binding(2) var<storage, read_write> boxes: array<Box>;
@group(0) @binding(3) var<storage, read_write> facings: array<Sides>;

fn sideOf(normal: vec3f) -> u32 {
  let size = abs(normal);
  let axis = select(select(2u, 1u, size.y >= size.z), 0u, size.x >= size.y && size.x >= size.z);
  return axis * 2u + select(0u, 1u, normal[axis] < 0.0);
}
fn sortSides(group: u32, center: vec3f) {
  var found: array<Side, ${sides}>;
  for (var side = 0u; side < ${sides}u; side++) { found[side] = Side(vec3f(1.0), ${nowhere}, vec3f(-1.0), 0.0, vec4u(0u)); }
  for (var i = 0u; i < ${surfaceGroupSplats}u; i++) {
    let splat = chunk.splats[group * ${surfaceGroupSplats}u + i];
    if (recAlpha(splat[6], splat[7]) <= 0.0 || (splat[7] & REC_FLAG_HAS_NORMAL) == 0u) { continue; }
    let normal = recBasis(splat[3], splat[4])[2];
    let at = vec3f(bitcast<f32>(splat[0]), bitcast<f32>(splat[1]), bitcast<f32>(splat[2]));
    let radius = select(length(recScales(splat[4], splat[5])) * 1.001, 0.0, (splat[7] & REC_FLAG_TILE) != 0u);
    let side = sideOf(normal);
    found[side].low = min(found[side].low, normal);
    found[side].high = max(found[side].high, normal);
    found[side].offset = min(found[side].offset, dot(normal, at - center) - radius);
    found[side].splats[i / 32u] |= 1u << (i % 32u);
  }
  facings[group] = Sides(center, found);
}

@compute @workgroup_size(${pageGroups})
fn boxPage(@builtin(workgroup_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  let group = changed[id.x] * ${pageGroups}u + lane;
  var box = Box(vec3f(${nowhere}), vec3f(-${nowhere}));
  for (var i = group * ${surfaceGroupSplats}u; i < (group + 1u) * ${surfaceGroupSplats}u; i++) {
    let splat = chunk.splats[i];
    if (recAlpha(splat[6], splat[7]) <= 0.0) { continue; }
    let at = vec3f(bitcast<f32>(splat[0]), bitcast<f32>(splat[1]), bitcast<f32>(splat[2]));
    let basis = recBasis(splat[3], splat[4]);
    let scales = recScales(splat[4], splat[5]);
    let isTile = (splat[7] & REC_FLAG_TILE) != 0u;
    let disc = 3.0 * sqrt(mat3x3f(basis[0] * basis[0], basis[1] * basis[1], basis[2] * basis[2]) * (scales * scales));
    let reach = select(disc, abs(basis[0]) * scales.x + abs(basis[1]) * scales.y, isTile) * 1.001 + 1e-5 * (1.0 + abs(at));
    box.lo = min(box.lo, at - reach);
    box.hi = max(box.hi, at + reach);
  }
  boxes[group] = box;
  sortSides(group, (box.lo + box.hi) * 0.5);
}
`;

export async function createPageCull(device, camera, pyramid) {
  const usage = GPUBufferUsage;
  const buffer = (label, size, use) => device.createBuffer({ label, size, usage: use });
  const module = device.createShaderModule({ label: 'Gaussian group cull', code: cullShader });
  const layout = device.createBindGroupLayout({ label: 'Gaussian group cull', entries: [
    ...['uniform', 'uniform', 'read-only-storage', 'storage', 'storage', null, 'read-only-storage'].flatMap((type, binding) =>
      (type ? [{ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } }] : [])),
    { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } }
  ] });
  const [seen, uncovered, box] = await Promise.all([
    ...['listSeen', 'listUncovered'].map(entryPoint => device.createComputePipelineAsync({
      label: 'Gaussian ' + entryPoint, layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }), compute: { module, entryPoint } })),
    device.createComputePipelineAsync({ label: 'Gaussian group boxes', layout: 'auto', compute: {
      module: device.createShaderModule({ label: 'Gaussian group boxes', code: boxShader }), entryPoint: 'boxPage' } })
  ]);
  const settings = buffer('Gaussian group cull settings', settingsBytes, usage.UNIFORM | usage.COPY_DST);
  const changed = new Set();
  let capacity = 0, turn = 0, boxes, states, listed, marks, banks, facings, changedPages, binding;
  const release = () => { for (const owned of [boxes, states, listed, marks, banks, facings, changedPages]) owned?.destroy(); };

  return {
    settings,
    get listed() { return listed; },
    get marks() { return marks; },
    get facings() { return facings; },
    resize(pageCapacity) {
      release();
      changed.clear();
      capacity = pageCapacity;
      const groups = capacity * pageGroups;
      boxes = buffer('Gaussian group boxes', groups * boxBytes, usage.STORAGE);
      states = buffer('Gaussian group states', groups * 4, usage.STORAGE);
      listed = buffer('Gaussian listed groups', (2 + groups) * 4, usage.STORAGE | usage.COPY_DST);
      marks = buffer('Gaussian seen splats', groups * markWords * 4, usage.STORAGE);
      facings = buffer('Gaussian group sides', groups * (16 + sides * sideBytes), usage.STORAGE);
      banks = buffer('Gaussian page banks', capacity * 4, usage.STORAGE | usage.COPY_DST);
      changedPages = buffer('Gaussian changed pages', capacity * 4, usage.STORAGE | usage.COPY_DST);
      binding = device.createBindGroup({ layout, entries: [
        ...[camera, settings, boxes, states, listed, null, banks].flatMap((entry, at) => (entry ? [{ binding: at, resource: { buffer: entry } }] : [])),
        { binding: 5, resource: pyramid.view }] });
    },
    refreshPages(pages) { for (const page of pages) changed.add(page); },
    writeBanks(firstPage, words) { device.queue.writeBuffer(banks, firstPage * 4, words); },
    settingsOf({ bank, margin }) {
      const words = new Uint32Array([capacity * pageGroups, bank, 0, turn++]);
      new Float32Array(words.buffer)[2] = margin;
      return words;
    },
    encodeBoxes(pass, splats) {
      if (!changed.size) return;
      device.queue.writeBuffer(changedPages, 0, Uint32Array.from(changed));
      pass.setPipeline(box);
      pass.setBindGroup(0, device.createBindGroup({ layout: box.getBindGroupLayout(0),
        entries: [splats, changedPages, boxes, facings].map((entry, at) => ({ binding: at, resource: { buffer: entry } })) }));
      pass.dispatchWorkgroups(changed.size);
      changed.clear();
    },
    encode(pass, isSecond) {
      pass.setPipeline(isSecond ? uncovered : seen);
      pass.setBindGroup(0, binding);
      pass.dispatchWorkgroups(Math.ceil(capacity * pageGroups / cullLanes));
    },
    dispose() {
      release();
      settings.destroy();
    }
  };
}
