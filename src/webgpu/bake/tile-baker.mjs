import { fieldWgsl } from './field.wgsl.mjs';
import { prepareScene } from './scene.mjs';
import { schemaWgsl } from './schema.mjs';
import { shadeWgsl } from './shade.wgsl.mjs';
import { COUNTERS, DIVIDE_GROUPS, GROUPS, tilesWgsl } from './tiles.wgsl.mjs';

const ROUNDS_PER_SUBMIT = 32;
const MOST_SUBMITS = 16;
const PARAM_BYTES = 256;
const SPLAT_BYTES = 80;
const OVERFLOWS = ['faces', 'patches', 'tiles'];

// Which of the shader's bindings each kernel uses, in the order of `buffers` below.
const KERNELS = {
  advance: [0, 11],
  openFaces: [0, 1, 2, 3, 11, 12],
  cutStrips: [0, 1, 2, 3, 5, 11],
  cutPatches: [0, 3, 4, 5, 11],
  spreadSamples: [0, 3, 4, 5, 6, 11],
  lookAtFields: [0, 1, 2, 3, 4, 6, 7, 8, 11],
  paintTouching: [0, 1, 2, 3, 4, 6, 7, 8, 11],
  judge: [0, 3, 4, 7, 9, 10, 11],
  divide: [0, 1, 2, 3, 4, 5, 9, 10, 11],
  packSplats: [0, 1, 3, 10, 11, 13]
};

const ROUND = ['spreadSamples', 'lookAtFields', 'paintTouching', 'judge'];

export const DEFAULT_CAPACITY = { faces: 1 << 19, patches: 1 << 20, samples: 1 << 23, tiles: 1 << 19 };

function writeParams({ offsets, grids, light, hasSun, pathCount, paletteCount, maskCount, sources, sourceWords }, bounds, capacity) {
  const words = new Uint32Array(PARAM_BYTES / 4);
  const floats = new Float32Array(words.buffer);
  floats.set(bounds.slice(0, 3), 0);
  words[3] = capacity.samples;
  floats.set(bounds.slice(3, 6), 4);
  words[7] = capacity.patches;
  if (hasSun) floats.set(light.subarray(2, 6), 8);
  floats.set(light.subarray(6, 9), 12);
  for (const [at, grid, name] of [[16, grids.near, 'near'], [28, grids.sky, 'sky']]) {
    floats.set([...grid.origin, 1 / grid.cell], at);
    words.set([...grid.dims, offsets[`${name}Bricks`], offsets[`${name}Cells`], offsets[`${name}Items`]], at + 4);
  }
  words.set([
    offsets.materials, offsets.materialFloats, offsets.palette, offsets.paths,
    offsets.maskPolys, offsets.maskVerts, offsets.noiseOrder, offsets.noiseValues,
    pathCount, paletteCount, maskCount, sources.length / sourceWords,
    capacity.faces, capacity.tiles
  ], 40);
  return words;
}

export async function createTileBaker(device, capacity = DEFAULT_CAPACITY) {
  const { STORAGE, UNIFORM, COPY_DST, COPY_SRC, MAP_READ } = GPUBufferUsage;
  const module = device.createShaderModule({ label: 'Tile bake', code: schemaWgsl + fieldWgsl + shadeWgsl + tilesWgsl });
  const pipelines = Object.fromEntries(await Promise.all(Object.keys(KERNELS).map(async entryPoint => [
    entryPoint,
    await device.createComputePipelineAsync({ label: `Tile bake ${entryPoint}`, layout: 'auto', compute: { module, entryPoint } })
  ])));

  const allocate = (label, size, usage = STORAGE) => device.createBuffer({ label: `Tile bake ${label}`, size, usage });
  const params = allocate('params', PARAM_BYTES, UNIFORM | COPY_DST);
  const faces = allocate('faces', capacity.faces * 80);
  const lists = ['patches', 'next patches'].map(label => allocate(label, capacity.patches * 24));
  const samples = allocate('samples', capacity.samples * 4);
  const sights = allocate('sights', capacity.samples * 4);
  const touching = allocate('touching samples', capacity.samples * 4);
  const mixed = allocate('mixed patches', capacity.patches * 24);
  const tiles = allocate('tiles', capacity.tiles * 24);
  const counters = allocate('counters', COUNTERS.length * 4, STORAGE | COPY_DST | COPY_SRC);
  const splats = allocate('splats', capacity.tiles * SPLAT_BYTES, STORAGE | COPY_SRC);
  const report = allocate('report', COUNTERS.length * 4, COPY_DST | MAP_READ);
  const owned = [params, faces, ...lists, samples, sights, touching, mixed, tiles, counters, splats, report];

  function upload(label, words) {
    const buffer = allocate(label, Math.max(16, words.byteLength), STORAGE | COPY_DST);
    device.queue.writeBuffer(buffer, 0, words);
    return buffer;
  }

  function bind(prims, world, sources, isSwapped) {
    const [patches, next] = isSwapped ? [lists[1], lists[0]] : lists;
    const buffers = [params, prims, world, faces, patches, next, samples, sights, touching, mixed, tiles, counters, sources, splats];
    return Object.fromEntries(Object.entries(KERNELS).map(([name, bindings]) => [name, device.createBindGroup({
      layout: pipelines[name].getBindGroupLayout(0),
      entries: bindings.map(binding => ({ binding, resource: { buffer: buffers[binding] } }))
    })]));
  }

  function load(packed) {
    const scene = prepareScene(packed);
    const buffers = [upload('shapes', scene.prims), upload('world', scene.world), upload('face sources', scene.sources)];
    const groups = [false, true].map(isSwapped => bind(...buffers, isSwapped));
    return { ...scene, groups, dispose: () => buffers.forEach(buffer => buffer.destroy()) };
  }

  function encodeRounds(pass, scene, isFirst) {
    let side = isFirst ? 0 : 1;
    const run = (name, groups = GROUPS) => {
      pass.setPipeline(pipelines[name]);
      pass.setBindGroup(0, scene.groups[side][name]);
      pass.dispatchWorkgroups(groups);
    };
    const swap = () => {
      run('advance', 1);
      side = 1 - side;
    };
    if (isFirst) {
      run('openFaces');
      run('cutStrips');
      swap();
      run('cutPatches');
    }
    for (let round = 0; round < ROUNDS_PER_SUBMIT; round++) {
      swap();
      for (const name of ROUND) run(name);
      run('divide', DIVIDE_GROUPS);
    }
    run('packSplats');
  }

  async function submitRounds(scene, isFirst, timestampWrites) {
    const encoder = device.createCommandEncoder({ label: 'Tile bake' });
    if (isFirst) encoder.clearBuffer(counters);
    const pass = encoder.beginComputePass({ label: 'Tile bake', timestampWrites });
    encodeRounds(pass, scene, isFirst);
    pass.end();
    encoder.copyBufferToBuffer(counters, 0, report, 0, report.size);
    device.queue.submit([encoder.finish()]);
    await report.mapAsync(GPUMapMode.READ);
    const values = [...new Uint32Array(report.getMappedRange())];
    report.unmap();
    return Object.fromEntries(COUNTERS.map((name, i) => [name, values[i]]));
  }

  // Bakes the flat tiles whose centers lie inside bounds [x0, y0, z0, x1, y1, z1] into `splats`, which the next bake overwrites.
  async function bake(scene, bounds, { timestampWrites } = {}) {
    device.queue.writeBuffer(params, 0, writeParams(scene, bounds, capacity));
    let state;
    let submits = 0;
    do {
      state = await submitRounds(scene, submits === 0, timestampWrites);
      submits++;
      if (state.overflow) {
        const full = OVERFLOWS.filter((_, bit) => state.overflow & (1 << bit));
        throw new Error(`GPU bake: no room for all ${full.join(' and ')}. Bake a smaller part of the level.`);
      }
    } while (state.next && submits < MOST_SUBMITS);
    if (state.next) throw new Error(`GPU bake: ${state.next} patches are still open after ${submits * ROUNDS_PER_SUBMIT} rounds`);
    return { count: state.tiles, splats, submits };
  }

  return { load, bake, dispose: () => owned.forEach(buffer => buffer.destroy()) };
}
