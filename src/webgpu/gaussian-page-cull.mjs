import { TEXTURE_ROW as pageSplats } from '../page-bounds.mjs';

const cullLanes = 64;
const boxFloats = 8;
const settingsBytes = 16;
const markWords = pageSplats / 32;
export const drawnPageBit = 0x80000000;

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
  while (any((last >> vec2u(level)) - (first >> vec2u(level)) > vec2u(3u))) { level++; }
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

const cullShader = /* wgsl */ `
struct Camera { view: mat4x4f, viewport: vec4f, clip: vec4f }
struct Box { lo: vec3f, bank: u32, hi: vec3f, spare: u32 }
struct Settings { pages: u32, bank: u32, margin: f32, spare: u32 }
struct Pages { count: atomic<u32>, list: array<u32> }
@group(0) @binding(0) var<uniform> camera: Camera;
@group(0) @binding(1) var<uniform> settings: Settings;
@group(0) @binding(2) var<storage, read> boxes: array<Box>;
@group(0) @binding(3) var<storage, read_write> states: array<u32>;
@group(0) @binding(4) var<storage, read_write> pages: Pages;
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

fn listPage(page: u32, isSecond: bool) {
  if (page >= settings.pages) { return; }
  let box = boxes[page];
  let state = states[page];
  if (box.bank != settings.bank) {
    states[page] = state & ${seenBit}u;
    return;
  }
  var isListed = false;
  if (isSecond || (state & ${seenBit}u) != 0u) {
    let half = (box.hi - box.lo) * 0.5 + settings.margin;
    let center = (camera.view * vec4f((box.lo + box.hi) * 0.5, 1.0)).xyz;
    let extent = abs(camera.view[0].xyz) * half.x + abs(camera.view[1].xyz) * half.y + abs(camera.view[2].xyz) * half.z;
    isListed = isInFrustum(center, half, extent) && !(isSecond && isCovered(center, extent));
  }
  let isDrawn = isSecond && (state & ${listedBit}u) != 0u;
  if (isListed) { pages.list[atomicAdd(&pages.count, 1u)] = page | select(0u, ${drawnPageBit}u, isDrawn); }
  let isSeen = select((state & ${seenBit}u) != 0u, isListed, isSecond);
  states[page] = select(0u, ${seenBit}u, isSeen) | select(0u, ${listedBit}u, isListed);
}

@compute @workgroup_size(${cullLanes})
fn listSeen(@builtin(global_invocation_id) id: vec3u) { listPage(id.x, false); }
@compute @workgroup_size(${cullLanes})
fn listUncovered(@builtin(global_invocation_id) id: vec3u) { listPage(id.x, true); }
`;

export async function createPageCull(device, camera, pyramid) {
  const usage = GPUBufferUsage;
  const buffer = (label, size, use) => device.createBuffer({ label, size, usage: use });
  const module = device.createShaderModule({ label: 'Gaussian page cull', code: cullShader });
  const layout = device.createBindGroupLayout({ label: 'Gaussian page cull', entries: [
    ...['uniform', 'uniform', 'read-only-storage', 'storage', 'storage'].map((type, binding) =>
      ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } })),
    { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } }
  ] });
  const [seen, uncovered] = await Promise.all(['listSeen', 'listUncovered'].map(entryPoint => device.createComputePipelineAsync({
    label: 'Gaussian ' + entryPoint, layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }), compute: { module, entryPoint } })));
  const settings = buffer('Gaussian page cull settings', settingsBytes, usage.UNIFORM | usage.COPY_DST);
  let capacity = 0, boxes, states, pages, marks, binding;
  const release = () => { for (const owned of [boxes, states, pages, marks]) owned?.destroy(); };

  return {
    settings,
    get pages() { return pages; },
    get marks() { return marks; },
    resize(pageCapacity) {
      release();
      capacity = pageCapacity;
      boxes = buffer('Gaussian page boxes', capacity * boxFloats * 4, usage.STORAGE | usage.COPY_DST);
      states = buffer('Gaussian page states', capacity * 4, usage.STORAGE);
      pages = buffer('Gaussian listed pages', (1 + capacity) * 4, usage.STORAGE | usage.COPY_SRC | usage.COPY_DST);
      marks = buffer('Gaussian seen splats', capacity * markWords * 4, usage.STORAGE);
      binding = device.createBindGroup({ layout, entries: [camera, settings, boxes, states, pages].map((entry, at) =>
        ({ binding: at, resource: { buffer: entry } })).concat({ binding: 5, resource: pyramid.view }) });
    },
    writeBoxes(firstPage, records) {
      device.queue.writeBuffer(boxes, firstPage * boxFloats * 4, records);
    },
    settingsOf: ({ bank, margin }) => {
      const words = new Uint32Array([capacity, bank, 0, 0]);
      new Float32Array(words.buffer)[2] = margin;
      return words;
    },
    encode(pass, isSecond) {
      pass.setPipeline(isSecond ? uncovered : seen);
      pass.setBindGroup(0, binding);
      pass.dispatchWorkgroups(Math.ceil(capacity / cullLanes));
    },
    dispose() {
      release();
      settings.destroy();
    }
  };
}
