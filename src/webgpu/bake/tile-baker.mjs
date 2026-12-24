import { splatRecordWGSL, splatRecordWriterWGSL } from '../../splat-record-wgsl.mjs';
import { COUNTERS, LISTS, countersWgsl } from './counters.mjs';
import { fieldWgsl } from './field.wgsl.mjs';
import { createLevelTiles, levelMemory } from './level-tiles.mjs';
import { ROW_WORDS } from './sample-rows.mjs';
import { BATCH, HASH_SLOTS, samplesWgsl } from './samples.wgsl.mjs';
import { SCHEMA, schemaWgsl } from './schema.mjs';
import { shadeWgsl } from './shade.wgsl.mjs';
import { createStage, layOut, mapValues } from './stage.mjs';
import { DIVIDE_GROUPS, tilesWgsl } from './tiles.wgsl.mjs';

const ROUNDS_PER_SUBMIT = 32;
const MOST_SUBMITS = 16;
const PARAM_BYTES = 256;
const HALO = 1;
const SAMPLES_PER_DAB = 0.85;

const TILE_KERNELS = {
  advance: [0, 11],
  openFaces: [0, 1, 2, 3, 11, 12],
  cutStrips: [0, 1, 2, 3, 5, 11],
  cutPatches: [0, 3, 4, 5, 11],
  spreadSamples: [0, 3, 4, 5, 6, 11],
  lookAtFields: [0, 1, 2, 3, 4, 6, 7, 8, 11],
  paintTouching: [0, 1, 2, 3, 4, 6, 7, 8, 11],
  judge: [0, 3, 4, 7, 9, 10, 11],
  divide: [0, 1, 2, 3, 4, 5, 9, 10, 11],
  packSplats: [0, 1, 3, 10, 11, 13, 14]
};
const ROUND = ['spreadSamples', 'lookAtFields', 'paintTouching', 'judge'];

const SAMPLE_KERNELS = {
  openBatch: [11],
  openRound: [11],
  placeSamples: [0, 1, 2, 3, 4, 11],
  approachOwnShape: [0, 1, 2, 4, 6, 11],
  settleSamples: [0, 1, 2, 4, 5, 11],
  dropClaimed: [0, 1, 2, 5, 6, 11],
  hashDabs: [0, 1, 6, 7, 8, 9, 11],
  resolveDabs: [0, 1, 6, 7, 8, 9, 11],
  packSamples: [0, 1, 2, 6, 9, 11, 13, 14]
};
const SAMPLE_BATCH = ['placeSamples', 'approachOwnShape', 'settleSamples', 'dropClaimed'];

export const DEFAULT_CAPACITY = { faces: 1 << 19, patches: 1 << 20, samples: 1 << 23, tiles: 1 << 19, dabs: 7 << 19, splats: 7 << 19 };

function writeParams(scene, bounds, capacity, { sampleCount, rowCount }) {
  const { offsets, grids, light, hasSun, pathCount, paletteCount, maskCount, sources, sourceWords } = scene;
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
    capacity.faces, capacity.tiles, capacity.splats, capacity.dabs,
    sampleCount, rowCount
  ], 40);
  floats[58] = light[9];
  return words;
}

function spansWithin({ samples: { spans }, boxes }, bounds) {
  const reaches = box => [0, 1, 2].every(i => box[i] <= bounds[i + 3] + HALO && box[i + 3] >= bounds[i] - HALO);
  return spans.filter(({ root }) => reaches(boxes[root]));
}

// About how many samples lie inside the bounds, as if every shape spread them evenly through its box in the level.
function samplesWithin({ samples: { spans }, boxes }, bounds, level) {
  const overlap = (box, i) => Math.max(0, Math.min(box[i + 3], bounds[i + 3]) - Math.max(box[i], bounds[i]));
  const extent = (box, i) => Math.max(1e-6, Math.min(box[i + 3], level[i + 3]) - Math.max(box[i], level[i]));
  return spans.reduce((sum, { root, samples }) =>
    sum + samples * [0, 1, 2].reduce((share, i) => share * overlap(boxes[root], i) / extent(boxes[root], i), 1), 0);
}

// The rows of the shapes that reach into the bounds, numbered through so that a sample's number is its place in Rust's order.
function rowsWithin(scene, bounds) {
  const { rows } = scene.samples;
  const near = spansWithin(scene, bounds);
  const words = new Uint32Array(near.reduce((sum, { first, end }) => sum + end - first, 0) * ROW_WORDS);
  let at = 0;
  let sampleCount = 0;
  for (const { first, end } of near) {
    words.set(rows.subarray(first * ROW_WORDS, end * ROW_WORDS), at);
    for (const last = at + (end - first) * ROW_WORDS; at < last; at += ROW_WORDS) {
      words[at + 3] = sampleCount;
      sampleCount += words[at + 7];
    }
  }
  return { words, sampleCount, rowCount: at / ROW_WORDS };
}

class NoRoomError extends Error {}

const wholeGrid = grid => ({ low: [0, 0, 0], high: [grid.columns, grid.layers, grid.rows] });

function boundsOf(grid, { low, high }) {
  const corner = at => [grid.x0, grid.y0, grid.z0].map((start, axis) => start + at[axis] * grid.tileSize);
  return [...corner(low), ...corner(high)];
}

function halve({ low, high }) {
  const sizes = high.map((end, axis) => end - low[axis]);
  const axis = sizes.indexOf(Math.max(...sizes));
  if (sizes[axis] < 2) return null;
  const middle = low[axis] + (sizes[axis] >> 1);
  const swap = corner => corner.with(axis, middle);
  return [{ low, high: swap(high) }, { low: swap(low), high }];
}

export async function createTileBaker(device, capacity = DEFAULT_CAPACITY) {
  const { STORAGE, UNIFORM, COPY_DST, COPY_SRC, MAP_READ } = GPUBufferUsage;
  const shared = schemaWgsl + countersWgsl + fieldWgsl + splatRecordWGSL + splatRecordWriterWGSL + shadeWgsl;
  const [tileStage, sampleStage] = await Promise.all([
    createStage(device, 'Tile bake', shared + tilesWgsl, TILE_KERNELS),
    createStage(device, 'Sample bake', shared + samplesWgsl, SAMPLE_KERNELS)
  ]);

  const allocate = (label, size, usage = STORAGE) => device.createBuffer({ label: `Tile bake ${label}`, size, usage });
  const params = allocate('params', PARAM_BYTES, UNIFORM | COPY_DST);
  const tiles = allocate('tiles', capacity.tiles * 24);
  const heads = allocate('dab heads', HASH_SLOTS * 4, STORAGE | COPY_DST);
  const counters = allocate('counters', COUNTERS.length * 4, STORAGE | COPY_DST | COPY_SRC);
  const splats = allocate('splats', capacity.splats * SCHEMA.splatBytes, STORAGE | COPY_SRC | COPY_DST);
  const owners = allocate('owners', capacity.splats * 4, STORAGE | COPY_SRC | COPY_DST);
  const report = allocate('report', COUNTERS.length * 4, COPY_DST | MAP_READ);
  // The stages run one after the other, so they work in the same memory.
  const tileWork = layOut({ faces: capacity.faces * 80, patches: capacity.patches * 24, next: capacity.patches * 24, mixed: capacity.patches * 24,
    samples: capacity.samples * 4, sights: capacity.samples * 4, touching: capacity.samples * 4 });
  const sampleWork = layOut({ candidates: BATCH * 32, settled: BATCH * 32, dabs: capacity.dabs * 32, links: capacity.dabs * 4, states: capacity.dabs * 4 });
  const memory = allocate('working memory', Math.max(tileWork.size, sampleWork.size, levelMemory(capacity.splats).size), STORAGE | COPY_SRC);
  const [forTiles, forSamples] = [tileWork, sampleWork].map(({ ranges }) => mapValues(ranges, range => ({ buffer: memory, ...range })));
  const owned = [params, tiles, heads, counters, splats, owners, report, memory];

  function upload(label, words) {
    const buffer = allocate(label, Math.max(ROW_WORDS * 4, words.byteLength), STORAGE | COPY_DST);
    device.queue.writeBuffer(buffer, 0, words);
    return buffer;
  }

  // Takes what `prepareScene` made of a level. `opacities` lists an opacity from 0 to 255 for every owner.
  function load(scene, { opacities = null } = {}) {
    const fade = opacities && upload('owner opacities', opacities);
    const buffers = [upload('shapes', scene.prims), upload('world', scene.world), upload('face sources', scene.sources)];
    const [prims, world, sources] = buffers;
    const { faces, patches, next, samples, sights, touching, mixed } = forTiles;
    const tileGroups = [[patches, next], [next, patches]].map(lists => tileStage.bind(
      [params, prims, world, faces, ...lists, samples, sights, touching, mixed, tiles, counters, sources, splats, owners]
    ));
    return { ...scene, buffers: { prims, world }, opacities: fade, tileGroups, dispose: () => [...buffers, fade].forEach(buffer => buffer?.destroy()) };
  }

  async function submit(label, timestampWrites, encodePass, encodeBefore, encodeAfter) {
    const encoder = device.createCommandEncoder({ label });
    encodeBefore?.(encoder);
    const pass = encoder.beginComputePass({ label, timestampWrites });
    encodePass(pass);
    pass.end();
    encodeAfter?.(encoder);
    encoder.copyBufferToBuffer(counters, 0, report, 0, report.size);
    device.queue.submit([encoder.finish()]);
    await report.mapAsync(GPUMapMode.READ);
    const values = [...new Uint32Array(report.getMappedRange())];
    report.unmap();
    const state = Object.fromEntries(COUNTERS.map((name, i) => [name, values[i]]));
    if (state.overflow) {
      const full = LISTS.filter((_, bit) => state.overflow & (1 << bit));
      throw new NoRoomError(`GPU bake: no room for all ${full.join(' and ')}`);
    }
    return state;
  }

  const levelTiles = await createLevelTiles(device, { capacity: capacity.splats, memory, counters, splats, owners, submit });

  // Repeats a pass of many rounds until nothing is left to do.
  async function submitRounds(label, left, timestampWrites, encodePass, encodeBefore) {
    let submits = 0;
    let state;
    do {
      const isFirst = submits++ === 0;
      state = await submit(label, timestampWrites, pass => encodePass(pass, isFirst), isFirst ? encodeBefore : undefined);
    } while (state[left] && submits < MOST_SUBMITS);
    if (state[left]) throw new Error(`GPU bake: ${label} is not done after ${submits * ROUNDS_PER_SUBMIT} rounds`);
    return submits;
  }

  function encodeSamples(pass, groups, sampleCount, isFirst) {
    const run = (name, count) => sampleStage.run(pass, groups, name, count);
    if (isFirst) {
      for (let first = 0; first < sampleCount; first += BATCH) {
        run('openBatch', 1);
        for (const name of SAMPLE_BATCH) run(name);
      }
      run('hashDabs');
    }
    for (let round = 0; round < ROUNDS_PER_SUBMIT; round++) {
      run('openRound', 1);
      run('resolveDabs');
    }
  }

  function encodeTiles(pass, tileGroups, isFirst) {
    let side = isFirst ? 0 : 1;
    const run = (name, count) => tileStage.run(pass, tileGroups[side], name, count);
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
  }

  // Bakes the splats whose centers lie inside bounds [x0, y0, z0, x1, y1, z1] into `splats`, which the next bake overwrites.
  async function bake(scene, bounds, { timestampWrites } = {}) {
    const { prims, world } = scene.buffers;
    const { words, ...sizes } = rowsWithin(scene, bounds);
    device.queue.writeBuffer(params, 0, writeParams(scene, bounds, capacity, sizes));
    const rows = upload('sample rows', words);
    const { candidates, settled, dabs, links, states } = forSamples;
    const groups = sampleStage.bind([params, prims, world, rows, candidates, settled, dabs, links, heads, states, , counters, , splats, owners]);
    const sampleSubmits = await submitRounds('Sample bake', 'open', timestampWrites?.samples,
      (pass, isFirst) => encodeSamples(pass, groups, sizes.sampleCount, isFirst),
      encoder => { encoder.clearBuffer(counters); encoder.clearBuffer(heads); });
    await submit('Pack samples', timestampWrites?.pack, pass => sampleStage.run(pass, groups, 'packSamples'));
    const tileSubmits = await submitRounds('Tile bake', 'next', timestampWrites?.tiles,
      (pass, isFirst) => encodeTiles(pass, scene.tileGroups, isFirst));
    const state = await submit('Pack tiles', timestampWrites?.finish, pass => tileStage.run(pass, scene.tileGroups[0], 'packSplats'));
    rows.destroy();
    return { count: state.splats, splats, owners, submits: sampleSubmits + tileSubmits + 2, state, sampleCount: sizes.sampleCount };
  }

  // Bakes everything inside bounds and hands it out by the tiles of `grid`: runs of splats per tile and level, and bounds per page.
  async function bakeTiles(scene, bounds, grid, { timestampWrites } = {}) {
    const { count } = await bake(scene, bounds, { timestampWrites });
    return { splats, owners, ...await levelTiles.arrange(grid, count, { opacities: scene.opacities, timestampWrites }) };
  }

  // Bakes a level, or a box of its tiles, in as few parts as fit into the buffers. `take` has to copy each part before its promise resolves.
  async function bakeLevel(scene, grid, take, box = wholeGrid(grid)) {
    const parts = [box];
    const level = boundsOf(grid, wholeGrid(grid));
    while (parts.length) {
      const part = parts.pop();
      const bounds = boundsOf(grid, part);
      const halves = halve(part);
      if (halves && samplesWithin(scene, bounds, level) > capacity.dabs * SAMPLES_PER_DAB) {
        parts.push(...halves);
        continue;
      }
      try {
        await take(await bakeTiles(scene, bounds, grid));
      } catch (error) {
        if (!(error instanceof NoRoomError) || !halves) throw error;
        parts.push(...halves);
      }
    }
  }

  function dispose() {
    levelTiles.dispose();
    owned.forEach(buffer => buffer.destroy());
  }

  return { load, bake, bakeTiles, bakeLevel, dispose };
}
