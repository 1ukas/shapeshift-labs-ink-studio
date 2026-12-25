import { createStage } from './stage.mjs';

const DIGIT_BITS = 5;
const BINS = 1 << DIGIT_BITS;
const LANES = 128;
const BLOCK = LANES * 4;
const WORDS = BLOCK / 32;
const MORTON_BITS = 30;
const MOST_PASSES = 14;
const PARAM_BYTES = 256;

export const ITEM_BYTES = 12;
export const itemWgsl = /* wgsl */ `
struct Item { morton: u32, group: u32, index: u32 }
`;
export const histogramBytes = capacity => (Math.ceil(capacity / BLOCK) + 1) * BINS * 4;

const radixWgsl = /* wgsl */ `
${itemWgsl}
struct Pass { shift: u32, count: u32, blocks: u32, stride: u32 }

@group(0) @binding(0) var<uniform> step: Pass;
@group(0) @binding(1) var<storage, read_write> source: array<Item>;
@group(0) @binding(2) var<storage, read_write> output: array<Item>;
@group(0) @binding(3) var<storage, read_write> histogram: array<u32>;

var<workgroup> counts: array<atomic<u32>, ${BINS}>;
var<workgroup> sums: array<u32, ${LANES}>;
var<workgroup> masks: array<atomic<u32>, ${BINS * WORDS}>;
var<workgroup> ranks: array<u32, ${BINS * WORDS}>;
var<workgroup> bases: array<u32, ${BINS}>;

fn digit(item: Item) -> u32 {
  if (step.shift < ${MORTON_BITS}u) { return (item.morton >> step.shift) & ${BINS - 1}u; }
  return (item.group >> (step.shift - ${MORTON_BITS}u)) & ${BINS - 1}u;
}

@compute @workgroup_size(${LANES})
fn countBins(@builtin(workgroup_id) block: vec3u, @builtin(local_invocation_index) lane: u32) {
  let first = block.x * ${BLOCK}u;
  for (var i = first + lane; i < min(first + ${BLOCK}u, step.count); i += ${LANES}u) { atomicAdd(&counts[digit(source[i])], 1u); }
  workgroupBarrier();
  if (lane < ${BINS}u) { histogram[lane * step.stride + block.x] = atomicLoad(&counts[lane]); }
}

@compute @workgroup_size(${LANES})
fn scanBins(@builtin(workgroup_id) bin: vec3u, @builtin(local_invocation_index) lane: u32) {
  let share = (step.blocks + ${LANES - 1}u) / ${LANES}u;
  let first = bin.x * step.stride;
  let start = min(lane * share, step.blocks);
  let stop = min(start + share, step.blocks);
  var total = 0u;
  for (var i = start; i < stop; i++) { total += histogram[first + i]; }
  sums[lane] = total;
  workgroupBarrier();
  for (var span = 1u; span < ${LANES}u; span *= 2u) {
    var prior = 0u;
    if (lane >= span) { prior = sums[lane - span]; }
    workgroupBarrier();
    sums[lane] += prior;
    workgroupBarrier();
  }
  var offset = sums[lane] - total;
  for (var i = start; i < stop; i++) {
    let size = histogram[first + i];
    histogram[first + i] = offset;
    offset += size;
  }
  if (lane == ${LANES - 1}u) { histogram[first + step.stride - 1u] = sums[lane]; }
}

@compute @workgroup_size(${LANES})
fn scatter(@builtin(workgroup_id) block: vec3u, @builtin(local_invocation_index) lane: u32) {
  let first = block.x * ${BLOCK}u;
  if (lane < ${BINS}u) {
    var offset = histogram[lane * step.stride + block.x];
    for (var bin = 0u; bin < lane; bin++) { offset += histogram[bin * step.stride + step.stride - 1u]; }
    bases[lane] = offset;
  }
  for (var i = lane; i < ${BLOCK}u && first + i < step.count; i += ${LANES}u) {
    atomicOr(&masks[digit(source[first + i]) * ${WORDS}u + i / 32u], 1u << (i % 32u));
  }
  workgroupBarrier();
  if (lane < ${BINS}u) {
    var sum = 0u;
    for (var word = lane * ${WORDS}u; word < (lane + 1u) * ${WORDS}u; word++) {
      ranks[word] = sum;
      sum += countOneBits(atomicLoad(&masks[word]));
    }
  }
  workgroupBarrier();
  for (var i = lane; i < ${BLOCK}u && first + i < step.count; i += ${LANES}u) {
    let item = source[first + i];
    let bin = digit(item);
    let word = bin * ${WORDS}u + i / 32u;
    let before = countOneBits(atomicLoad(&masks[word]) & ((1u << (i % 32u)) - 1u));
    output[bases[bin] + ranks[word] + before] = item;
  }
}
`;

// Sorts items by group and then by Morton code, and leaves the result in the first of the two buffers.
export const createSortStage = device => createStage(device, 'Item sort', radixWgsl, { countBins: [0, 1, 3], scanBins: [0, 3], scatter: [0, 1, 2, 3] });

export function createItemSorter(device, stage, items, spare, histogram) {
  const params = device.createBuffer({ label: 'Item sort passes', size: MOST_PASSES * PARAM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const groups = Array.from({ length: MOST_PASSES }, (_, i) => stage.bind([
    { buffer: params, offset: i * PARAM_BYTES, size: 16 }, ...(i % 2 ? [spare, items] : [items, spare]), histogram
  ]));

  // The passes stay in the queue until the next submit, so one submit holds at most one sort.
  function prepare(count, groupCount) {
    const digits = (MORTON_BITS + Math.max(1, Math.ceil(Math.log2(groupCount)))) / DIGIT_BITS;
    const passes = Math.ceil(digits / 2) * 2;
    if (passes > MOST_PASSES) throw new Error('GPU bake: too many level tiles for one sort');
    const blocks = Math.ceil(count / BLOCK);
    const words = new Uint32Array(params.size / 4);
    for (let i = 0; i < passes; i++) words.set([i * DIGIT_BITS, count, blocks, blocks + 1], i * PARAM_BYTES / 4);
    device.queue.writeBuffer(params, 0, words);
    return pass => {
      for (let i = 0; i < passes; i++) {
        stage.run(pass, groups[i], 'countBins', blocks);
        stage.run(pass, groups[i], 'scanBins', BINS);
        stage.run(pass, groups[i], 'scatter', blocks);
      }
    };
  }

  return { prepare, dispose: () => params.destroy() };
}
