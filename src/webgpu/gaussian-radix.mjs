import { dispatchShader } from './gaussian-shaders.mjs';

const digitBits = 5;
const bins = 1 << digitBits;
const lanes = 128;
const rows = lanes * 4;
const words = rows / 32;
// Seven passes alternate between the sparse source buffer and the draw order.
const passes = Math.ceil(32 / digitBits);
const dispatchStride = 3 * 4;
export const radixInputMinimum = 32768;
export const radixVisibleMinimum = 8192;

const radixShader = /* wgsl */ `
struct Stage { shift: u32, sourceCount: u32, padding: vec2u }
@group(0) @binding(0) var<storage, read> source: array<vec4u>;
@group(0) @binding(1) var<storage, read_write> output: array<vec4u>;
@group(0) @binding(2) var<storage, read> draw: array<u32, 4>;
@group(0) @binding(3) var<storage, read_write> histogram: array<u32>;
@group(0) @binding(4) var<uniform> stage: Stage;

var<workgroup> counts: array<atomic<u32>, ${bins}>;
var<workgroup> sums: array<u32, ${lanes}>;
var<workgroup> masks: array<atomic<u32>, ${bins * words}>;
var<workgroup> ranks: array<u32, ${bins * words}>;
var<workgroup> bases: array<u32, ${bins}>;

fn count() -> u32 { return select(draw[1], stage.sourceCount, stage.shift == 0u); }
fn blockCount() -> u32 { return (count() + ${rows - 1}u) / ${rows}u; }
fn rowSize() -> u32 { return arrayLength(&histogram) / ${bins}u; }
// Depths are positive. Complement the bits for back-to-front order.
fn digit(depth: u32) -> u32 { return ((~depth) >> stage.shift) & ${bins - 1}u; }

// Sparse source keys are written at their original row positions. For a
// heavily culled draw, their ellipse indices bring them back into a dense run.
@compute @workgroup_size(${lanes})
fn compact(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let first = group.x * ${rows}u;
  for (var i = lane; i < ${rows}u; i += ${lanes}u) {
    if (first + i < stage.sourceCount) {
      let key = source[first + i];
      if (key.x != 0u) { output[key.w] = key; }
    }
  }
}

@compute @workgroup_size(${lanes})
fn countBins(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  if (group.x >= blockCount()) { return; }
  if (lane < ${bins}u) { atomicStore(&counts[lane], 0u); }
  workgroupBarrier();
  let first = group.x * ${rows}u;
  for (var i = lane; i < ${rows}u; i += ${lanes}u) {
    if (first + i < count()) {
      let depth = source[first + i].x;
      if (depth != 0u) { atomicAdd(&counts[digit(depth)], 1u); }
    }
  }
  workgroupBarrier();
  if (lane < ${bins}u) { histogram[lane * rowSize() + group.x] = atomicLoad(&counts[lane]); }
}

@compute @workgroup_size(${lanes})
fn scanBins(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let blocks = blockCount();
  let stride = (blocks + ${lanes - 1}u) / ${lanes}u;
  let start = lane * stride;
  let stop = min(start + stride, blocks);
  let first = group.x * rowSize();
  var total = 0u;
  for (var i = start; i < stop; i++) { total += histogram[first + i]; }
  sums[lane] = total;
  workgroupBarrier();
  for (var span = 1u; span < ${lanes}u; span *= 2u) {
    var prior = 0u;
    if (lane >= span) { prior = sums[lane - span]; }
    workgroupBarrier();
    sums[lane] += prior;
    workgroupBarrier();
  }
  // Compute each tile's exclusive prefix for this digit bucket.
  var offset = sums[lane] - total;
  for (var i = start; i < stop; i++) {
    let size = histogram[first + i];
    histogram[first + i] = offset;
    offset += size;
  }
  if (lane == ${lanes - 1}u) { histogram[first + rowSize() - 1u] = sums[lane]; }
}

@compute @workgroup_size(${lanes})
fn scatter(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  if (group.x >= blockCount()) { return; }
  let first = group.x * ${rows}u;
  let stride = rowSize();
  for (var i = lane; i < ${bins * words}u; i += ${lanes}u) { atomicStore(&masks[i], 0u); }
  if (lane < ${bins}u) {
    var offset = histogram[lane * stride + group.x];
    for (var b = 0u; b < lane; b++) { offset += histogram[b * stride + stride - 1u]; }
    bases[lane] = offset;
  }
  workgroupBarrier();
  var keys: array<vec4u, ${rows / lanes}>;
  for (var i = lane; i < ${rows}u; i += ${lanes}u) {
    if (first + i < count()) {
      let key = source[first + i];
      keys[i / ${lanes}u] = key;
      if (key.x != 0u) {
        let word = digit(key.x) * ${words}u + i / 32u;
        atomicOr(&masks[word], 1u << (i % 32u));
      }
    }
  }
  workgroupBarrier();
  // The bit masks retain source order within each tile and digit.
  if (lane < ${bins}u) {
    var sum = 0u;
    for (var word = lane * ${words}u; word < (lane + 1u) * ${words}u; word++) {
      ranks[word] = sum;
      sum += countOneBits(atomicLoad(&masks[word]));
    }
  }
  workgroupBarrier();
  for (var i = lane; i < ${rows}u; i += ${lanes}u) {
    let key = keys[i / ${lanes}u];
    if (key.x != 0u) {
      let bin = digit(key.x);
      let word = bin * ${words}u + i / 32u;
      let lower = (1u << (i % 32u)) - 1u;
      output[bases[bin] + ranks[word] + countOneBits(atomicLoad(&masks[word]) & lower)] = key;
    }
  }
}
`;

export async function createRadixSorter(device) {
  const usage = GPUBufferUsage;
  const alignment = Math.max(16, device.limits.minUniformBufferOffsetAlignment);
  const layout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 } }
  ] });
  const module = device.createShaderModule({ label: 'Gaussian radix sort', code: radixShader });
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
  const [compact, countBins, scanBins, scatter, dispatch] = await Promise.all(['compact', 'countBins', 'scanBins', 'scatter'].map(entryPoint =>
    device.createComputePipelineAsync({ label: 'Gaussian radix ' + entryPoint,
      layout: pipelineLayout, compute: { module, entryPoint } })).concat(
    device.createComputePipelineAsync({ label: 'Gaussian radix indirect counts', layout: 'auto',
      compute: { module: device.createShaderModule({ label: 'Gaussian radix dispatch',
        code: dispatchShader({ rows, bins, minimum: radixVisibleMinimum }) }), entryPoint: 'main' } })));

  function buffers(capacity, keys, draw, tiledDispatch, pool) {
    const { allocate } = pool;
    const seed = allocate('Gaussian radix source', capacity * 16, usage.STORAGE);
    const histogram = allocate('Gaussian radix histogram', (Math.ceil(capacity / rows) + 1) * bins * 4, usage.STORAGE);
    const settings = allocate('Gaussian radix stages', passes * alignment, usage.UNIFORM | usage.COPY_DST);
    const radixDispatch = allocate('Gaussian radix dispatch arguments', 4 * dispatchStride, usage.STORAGE | usage.INDIRECT);
    const dispatchGroup = device.createBindGroup({ layout: dispatch.getBindGroupLayout(0),
      entries: [draw, tiledDispatch, radixDispatch, settings].map((buffer, binding) => ({
        binding, resource: { buffer, ...(binding === 3 && { size: 16 }) }
      }))
    });
    const settingsData = new Uint32Array(settings.size / 4);
    for (let pass = 0; pass < passes; pass++) settingsData[pass * alignment / 4] = pass * digitBits;
    const groups = [[seed, keys], [keys, seed]].map(pair => device.createBindGroup({ layout,
      entries: [...pair, draw, histogram, settings].map((buffer, binding) => ({
        binding, resource: { buffer, ...(binding === 4 && { size: 16 }) }
      }))
    }));
    let placements, placementGroups, placementData, previous, previousCounts;
    const byChunk = new Map();
    function prepare(handles, countOf = handle => handle.count) {
      const counts = handles.map(countOf);
      if (previous?.length === handles.length &&
          handles.every((handle, i) => handle === previous[i] && counts[i] === previousCounts[i])) return;
      let index = 0, count = 0;
      // The least-significant-digit passes preserve this order at equal depth,
      // independent of the GPU workgroup order during projection.
      const live = handles
        .map((handle, i) => ({ handle, count: counts[i] }))
        .filter(entry => entry.count)
        .sort((a, b) => a.handle.order - b.handle.order);
      if (!placements || placements.size < live.length * alignment) {
        placements?.destroy();
        placements = device.createBuffer({ label: 'Gaussian radix source offsets',
          size: Math.max(1, live.length) * alignment, usage: usage.UNIFORM | usage.COPY_DST });
        placementData = new Uint32Array(placements.size / 4);
        placementGroups = new WeakMap();
      }
      byChunk.clear();
      for (const entry of live) {
        byChunk.set(entry.handle, index);
        placementData[index++ * alignment / 4] = count;
        count += entry.count;
      }
      if (index) device.queue.writeBuffer(placements, 0, placementData, 0, index * alignment / 4);
      settingsData[1] = count;
      device.queue.writeBuffer(settings, 0, settingsData);
      previous = handles.slice();
      previousCounts = counts;
    }
    return {
      capacity, seed, prepare, bindings: new WeakMap(),
      get bytes() { return pool.bytes + (placements?.size ?? 0); },
      dispose() { placements?.destroy(); pool.destroy(); },
      placement(pipeline, handle) {
        let groups = placementGroups.get(pipeline);
        if (!groups) { groups = []; placementGroups.set(pipeline, groups); }
        const index = byChunk.get(handle);
        return groups[index] ??= device.createBindGroup({ layout: pipeline.getBindGroupLayout(1),
          entries: [{ binding: 0, resource: { buffer: placements, offset: index * alignment, size: 16 } }]
        });
      },
      encodeDispatch(pass) {
        pass.setPipeline(dispatch);
        pass.setBindGroup(0, dispatchGroup);
        pass.dispatchWorkgroups(1);
      },
      encode(pass) {
        pass.setPipeline(compact);
        pass.setBindGroup(0, groups[0], [0]);
        pass.dispatchWorkgroupsIndirect(radixDispatch, 0);
        for (let step = 0; step < passes; step++) {
          pass.setBindGroup(0, groups[step % 2], [step * alignment]);
          const record = step === 0 ? dispatchStride : 2 * dispatchStride;
          pass.setPipeline(countBins);
          pass.dispatchWorkgroupsIndirect(radixDispatch, record);
          pass.setPipeline(scanBins);
          pass.dispatchWorkgroupsIndirect(radixDispatch, 3 * dispatchStride);
          pass.setPipeline(scatter);
          pass.dispatchWorkgroupsIndirect(radixDispatch, record);
        }
      }
    };
  }
  return { buffers };
}
