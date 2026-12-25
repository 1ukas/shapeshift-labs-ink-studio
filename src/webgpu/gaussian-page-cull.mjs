import { TEXTURE_ROW as pageSplats } from '../page-bounds.mjs';
import { splatRecordWGSL } from '../splat-record-wgsl.mjs';
import { JOINT_CLOSES } from '../splat-tiles.mjs';
import { packedNormalWgsl } from './packed-normal-wgsl.mjs';

const cullLanes = 64;
export const surfaceGroupSplats = 128;
export const markWords = surfaceGroupSplats / 32;
export const drawnGroupBit = 2 ** 31;
const pageGroups = pageSplats / surfaceGroupSplats;
const boxBytes = 32;
const outlineBytes = 32 + surfaceGroupSplats * 8;
const settingsBytes = 16;
const nowhere = '1e30';
// Seen from beyond this distance the stones of a wall grow over their joints, by this much at most.
const jointReach = { from: '17.0', grown: '0.16' };

const seenBit = 1;
const listedBit = 2;
const padPixels = 1.5;
// The blur of a disc reaches 1.16 pixels past its outline, and only the centres of pixels count.
const coverPixels = 0.7;
// The projection of a disc is linear around its centre, up to this far beyond the edge of the screen.
const slopeReach = 1.3;
// The surface stores half floats.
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
  let low = max(vec2f(0.0), vec2f(lo.x, -hi.y) * focal + screen - ${coverPixels});
  let high = min(2.0 * screen - 1.0, vec2f(hi.x, -lo.y) * focal + screen + ${coverPixels});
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
  let limit = nearest * (1.0 - ${storedPrecision});
  for (var y = start.y; y <= stop.y; y++) {
    for (var x = start.x; x <= stop.x; x++) {
      if (textureLoad(pyramid, vec2u(x, y), level).x >= limit) { return false; }
    }
  }
  return true;
}
`;

// An outline tells in two words where a splat lies and which way it faces, or that its place is empty.
const outlineStruct = `struct Outlines { low: vec3f, size: vec3f, reach: f32, splats: array<vec2u, ${surfaceGroupSplats}> }
const EMPTY = 0u;
const FACES_ANYWHERE = 1u;
const FACING_STEPS = 253.0;
const PLACES = 256.0;`;

export const hiddenSplatWgsl = binding => /* wgsl */ `
${outlineStruct}
@group(0) @binding(${binding}) var<storage, read> outlines: array<Outlines>;

fn facesAway(facing: u32, size: f32, toCenter: vec3f) -> bool {
  let step = facing & 255u;
  if (step == FACES_ANYWHERE) { return false; }
  let normal = unpackNormal(vec2f(f32(facing >> 20u), f32((facing >> 8u) & 4095u)) / 4095.0);
  let offset = (f32(step - 2u) / FACING_STEPS - 0.5) * size;
  return dot(normal, toCenter) + offset > 1e-3 * (length(toCenter) + size);
}
fn isOffScreen(center: vec3f, reach: f32) -> bool {
  let focal = camera.viewport.z;
  let edge = camera.viewport.xy;
  return -center.z + reach < camera.clip.x || -center.z - reach > camera.clip.y ||
    any(abs(center.xy) * focal + center.z * (edge + ${padPixels}) > reach * sqrt(focal * focal + ${slopeReach ** 2} * edge * edge));
}
fn isHiddenSplat(group: u32, lane: u32, staysInPlace: bool, eye: vec3f) -> bool {
  let outline = outlines[group].splats[lane];
  if ((outline.x & 255u) == EMPTY) { return true; }
  if (!staysInPlace) { return false; }
  let low = outlines[group].low;
  let size = outlines[group].size;
  if (facesAway(outline.x, length(size), low + size * 0.5 - eye)) { return true; }
  let place = (vec3f(vec3u(outline.y, outline.y >> 8u, outline.y >> 16u) & vec3u(255u)) + 0.5) / PLACES;
  let center = (camera.view * vec4f(low + size * place, 1.0)).xyz;
  let shut = ${JOINT_CLOSES.reach} * smoothstep(${JOINT_CLOSES.from}, ${JOINT_CLOSES.to}, length(center) + length(size) / PLACES);
  let grown = max(shut, select(0.0, ${JOINT_CLOSES.corner}, shut > ${JOINT_CLOSES.swallowed})) * 1.4143;
  let reach = f32(outline.y >> 24u) / 255.0 * outlines[group].reach + length(size) / PLACES + grown;
  return isOffScreen(center, reach) || isCovered(center, vec3f(reach));
}
`;

const cullShader = /* wgsl */ `
struct Camera { view: mat4x4f, viewport: vec4f, clip: vec4f }
struct Box { lo: vec3f, hi: vec3f }
struct Settings { groups: u32, margin: f32 }
struct Listed { count: atomic<u32>, waiting: u32, groups: array<u32> }
@group(0) @binding(0) var<uniform> camera: Camera;
@group(0) @binding(1) var<uniform> settings: Settings;
@group(0) @binding(2) var<storage, read> boxes: array<Box>;
@group(0) @binding(3) var<storage, read_write> states: array<u32>;
@group(0) @binding(4) var<storage, read_write> listed: Listed;
@group(0) @binding(6) var<storage, read> live: array<u32>;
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
  if (live[group / ${pageGroups}u] == 0u) {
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
    listed.groups[atomicAdd(&listed.count, 1u)] = group | select(0u, ${drawnGroupBit}u, isDrawn);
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
${packedNormalWgsl}
struct Chunk { identity: vec4u, splats: array<array<u32, 8>> }
struct Box { lo: vec3f, hi: vec3f }
${outlineStruct}
@group(0) @binding(0) var<storage, read> chunk: Chunk;
@group(0) @binding(1) var<storage, read> changed: array<u32>;
@group(0) @binding(2) var<storage, read_write> boxes: array<Box>;
@group(0) @binding(3) var<storage, read_write> outlines: array<Outlines>;

fn outlineOf(splat: array<u32, 8>, box: Box, farthest: f32) -> vec2u {
  if (recAlpha(splat[6], splat[7]) <= 0.0) { return vec2u(EMPTY); }
  let at = vec3f(bitcast<f32>(splat[0]), bitcast<f32>(splat[1]), bitcast<f32>(splat[2]));
  let size = box.hi - box.lo;
  let place = vec3u(clamp((at - box.lo) / size * PLACES, vec3f(0.0), vec3f(PLACES - 1.0)));
  let reach = u32(ceil(clamp(reachOf(splat) / farthest, 0.0, 1.0) * 255.0));
  var facing = FACES_ANYWHERE;
  if ((splat[7] & REC_FLAG_HAS_NORMAL) != 0u) {
    let normal = recBasis(splat[3], splat[4])[2];
    let radius = select(length(recScales(splat[4], splat[5])) * 1.001, 0.0, (splat[7] & REC_FLAG_TILE) != 0u);
    let offset = floor(((dot(normal, at - (box.lo + box.hi) * 0.5) - radius) / length(size) + 0.5) * FACING_STEPS);
    let packed = vec2u(round(packNormal(normal) * 4095.0));
    facing = select(FACES_ANYWHERE, (packed.x << 20u) | (packed.y << 8u) | (u32(max(offset, 0.0)) + 2u), offset >= 0.0);
  }
  return vec2u(facing, place.x | (place.y << 8u) | (place.z << 16u) | (reach << 24u));
}
fn reachOf(splat: array<u32, 8>) -> f32 {
  let scales = recScales(splat[4], splat[5]);
  return select(3.0 * length(scales), length(scales.xy), (splat[7] & REC_FLAG_TILE) != 0u);
}

@compute @workgroup_size(${pageGroups})
fn boxPage(@builtin(workgroup_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  let group = changed[id.x] * ${pageGroups}u + lane;
  var box = Box(vec3f(${nowhere}), vec3f(-${nowhere}));
  var farthest = 1e-6;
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
    farthest = max(farthest, reachOf(splat));
  }
  boxes[group] = box;
  outlines[group].low = box.lo;
  outlines[group].size = box.hi - box.lo;
  outlines[group].reach = farthest;
  for (var i = 0u; i < ${surfaceGroupSplats}u; i++) { outlines[group].splats[i] = outlineOf(chunk.splats[group * ${surfaceGroupSplats}u + i], box, farthest); }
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
  const kept = usage.STORAGE | usage.COPY_SRC | usage.COPY_DST;

  // What culling knows about the pages of one chunk.
  function createPageTable(pageCapacity) {
    const changed = new Set();
    let capacity = 0, buffers = {}, binding;

    function resize(nextCapacity) {
      const before = buffers;
      const groups = nextCapacity * pageGroups;
      const sizes = { boxes: groups * boxBytes, states: groups * 4, marks: groups * markWords * 4, outlines: groups * outlineBytes, live: nextCapacity * 4 };
      buffers = Object.fromEntries(Object.entries(sizes).map(([name, size]) => [name, buffer('Gaussian page ' + name, size, kept)]));
      if (capacity) {
        const encoder = device.createCommandEncoder({ label: 'Resize Gaussian pages' });
        for (const name of Object.keys(sizes)) encoder.copyBufferToBuffer(before[name], 0, buffers[name], 0, Math.min(before[name].size, buffers[name].size));
        device.queue.submit([encoder.finish()]);
      }
      buffers.listed = buffer('Gaussian listed groups', (2 + groups) * 4, usage.STORAGE | usage.COPY_DST);
      buffers.changedPages = buffer('Gaussian changed pages', nextCapacity * 4, usage.STORAGE | usage.COPY_DST);
      for (const owned of Object.values(before)) owned.destroy();
      capacity = nextCapacity;
      const { boxes, states, listed, live } = buffers;
      binding = device.createBindGroup({ layout, entries: [
        ...[camera, settings, boxes, states, listed, null, live].flatMap((entry, at) => (entry ? [{ binding: at, resource: { buffer: entry } }] : [])),
        { binding: 5, resource: pyramid.view }] });
    }

    resize(pageCapacity);
    return {
      get listed() { return buffers.listed; },
      get marks() { return buffers.marks; },
      get outlines() { return buffers.outlines; },
      resize,
      refresh(pages) { for (const page of pages) changed.add(page); },
      writeLive(firstPage, words) { device.queue.writeBuffer(buffers.live, firstPage * 4, words); },
      settingsWith(margin) {
        const words = new Uint32Array([capacity * pageGroups, 0, 0, 0]);
        new Float32Array(words.buffer)[1] = margin;
        return words;
      },
      encodeBoxes(pass, splats) {
        if (!changed.size) return;
        const { changedPages, boxes, outlines } = buffers;
        device.queue.writeBuffer(changedPages, 0, Uint32Array.from(changed));
        pass.setPipeline(box);
        pass.setBindGroup(0, device.createBindGroup({ layout: box.getBindGroupLayout(0),
          entries: [splats, changedPages, boxes, outlines].map((entry, at) => ({ binding: at, resource: { buffer: entry } })) }));
        pass.dispatchWorkgroups(changed.size);
        changed.clear();
      },
      encode(pass, isSecond) {
        pass.setPipeline(isSecond ? uncovered : seen);
        pass.setBindGroup(0, binding);
        pass.dispatchWorkgroups(Math.ceil(capacity * pageGroups / cullLanes));
      },
      dispose() { for (const owned of Object.values(buffers)) owned.destroy(); }
    };
  }

  return { settings, createPageTable, dispose: () => settings.destroy() };
}
