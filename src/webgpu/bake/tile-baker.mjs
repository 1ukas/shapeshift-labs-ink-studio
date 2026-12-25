import { splatRecordWGSL, splatRecordWriterWGSL } from '../../splat-record-wgsl.mjs';
import { COUNTERS, LISTS, countersWgsl } from './counters.mjs';
import { fieldWgsl } from './field.wgsl.mjs';
import { createLevelStages, createLevelTiles, levelMemory } from './level-tiles.mjs';
import { ROW_WORDS, SPAN_WORDS } from './sample-rows.mjs';
import { BATCH, HASH_SLOTS, samplesWgsl } from './samples.wgsl.mjs';
import { PARAM_BYTES, writeTablePlaces } from './scene.mjs';
import { SCHEMA, schemaWgsl } from './schema.mjs';
import { shadeWgsl } from './shade.wgsl.mjs';
import { createStage, layOut, mapValues } from './stage.mjs';
import { DIVIDE_GROUPS, tilesWgsl } from './tiles.wgsl.mjs';

const ROUNDS_PER_SUBMIT = 32;
const MOST_ROUNDS = 512;
const PACED_SUBMIT_MS = 6;
const PACED_SAMPLES = 1 << 18;
const HALO = 1;
const SAMPLES_PER_DAB = 0.85;
const UPLOAD_WORDS = 1 << 20;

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
  const { offsets, grids, light, hasSun, sources, sourceWords } = scene;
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
  writeTablePlaces(words, scene);
  words.set([
    sources.length / sourceWords,
    capacity.faces, capacity.tiles, capacity.splats, capacity.dabs,
    sampleCount, rowCount
  ], 51);
  floats[58] = light[9];
  return words;
}

// About how many samples lie inside the bounds, as if every shape spread them evenly through its box in the level.
function samplesWithin({ samples: { spans, boxes } }, bounds, level) {
  let sum = 0;
  for (let span = 0; span * SPAN_WORDS < spans.length; span++) {
    let inside = spans[span * SPAN_WORDS + 2];
    for (let i = 0; i < 3; i++) {
      const [low, high] = [boxes[span * 6 + i], boxes[span * 6 + i + 3]];
      const overlap = Math.max(0, Math.min(high, bounds[i + 3]) - Math.max(low, bounds[i]));
      inside *= overlap / Math.max(1e-6, Math.min(high, level[i + 3]) - Math.max(low, level[i]));
    }
    sum += inside;
  }
  return sum;
}

// The rows of the shapes that reach into the bounds, numbered through so that a sample's number is its place in Rust's order.
function rowsWithin({ samples: { rows, spans, boxes } }, bounds) {
  const near = [];
  let rowCount = 0;
  for (let span = 0; span * SPAN_WORDS < spans.length; span++) {
    if (![0, 1, 2].every(i => boxes[span * 6 + i] <= bounds[i + 3] + HALO && boxes[span * 6 + i + 3] >= bounds[i] - HALO)) continue;
    const [first, end] = spans.subarray(span * SPAN_WORDS);
    near.push([first, end]);
    rowCount += end - first;
  }
  const words = new Uint32Array(rowCount * ROW_WORDS);
  let at = 0;
  let sampleCount = 0;
  for (const [first, end] of near) {
    words.set(rows.subarray(first * ROW_WORDS, end * ROW_WORDS), at);
    for (const last = at + (end - first) * ROW_WORDS; at < last; at += ROW_WORDS) {
      words[at + 3] = sampleCount;
      sampleCount += words[at + 7];
    }
  }
  return { words, sampleCount, rowCount };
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

function createWorkspace(device, capacity) {
  const { STORAGE, UNIFORM, COPY_DST, COPY_SRC, MAP_READ } = GPUBufferUsage;
  const allocate = (label, size, usage = STORAGE) => device.createBuffer({ label: `Tile bake ${label}`, size, usage });
  // The stages run one after the other, so they work in the same memory.
  const tileWork = layOut({ faces: capacity.faces * 80, patches: capacity.patches * 24, next: capacity.patches * 24, mixed: capacity.patches * 24,
    samples: capacity.samples * 4, sights: capacity.samples * 4, touching: capacity.samples * 4 });
  const sampleWork = layOut({ candidates: BATCH * 32, settled: BATCH * 32, dabs: capacity.dabs * 32, links: capacity.dabs * 4, states: capacity.dabs * 4 });
  const buffers = {
    params: allocate('params', PARAM_BYTES, UNIFORM | COPY_DST),
    tiles: allocate('tiles', capacity.tiles * 24),
    heads: allocate('dab heads', HASH_SLOTS * 4, STORAGE | COPY_DST),
    counters: allocate('counters', COUNTERS.length * 4, STORAGE | COPY_DST | COPY_SRC),
    splats: allocate('splats', capacity.splats * SCHEMA.splatBytes, STORAGE | COPY_SRC | COPY_DST),
    owners: allocate('owners', capacity.splats * 4, STORAGE | COPY_SRC | COPY_DST),
    report: allocate('report', COUNTERS.length * 4, COPY_DST | MAP_READ),
    memory: allocate('working memory', Math.max(tileWork.size, sampleWork.size, levelMemory(capacity.splats).size), STORAGE | COPY_SRC)
  };
  const [forTiles, forSamples] = [tileWork, sampleWork].map(({ ranges }) => mapValues(ranges, range => ({ buffer: buffers.memory, ...range })));
  return { ...buffers, forTiles, forSamples, tileGroups: new WeakMap(), dispose: () => Object.values(buffers).forEach(buffer => buffer.destroy()) };
}

// The working memory exists from the first bake after a `rest` until the next one.
export async function createTileBaker(device, capacity = DEFAULT_CAPACITY) {
  const { STORAGE, COPY_DST } = GPUBufferUsage;
  const shared = schemaWgsl + countersWgsl + fieldWgsl + splatRecordWGSL + splatRecordWriterWGSL + shadeWgsl;
  const [tileStage, sampleStage, levelStages] = await Promise.all([
    createStage(device, 'Tile bake', shared + tilesWgsl, TILE_KERNELS),
    createStage(device, 'Sample bake', shared + samplesWgsl, SAMPLE_KERNELS),
    createLevelStages(device)
  ]);
  let current = null;

  function workspace() {
    if (!current) {
      const space = createWorkspace(device, capacity);
      const { memory, counters, splats, owners } = space;
      current = { ...space, levelTiles: createLevelTiles(device, levelStages, { capacity: capacity.splats, memory, counters, splats, owners, submit }) };
    }
    return current;
  }

  function tileGroupsOf(scene) {
    const { params, tiles, counters, splats, owners, forTiles, tileGroups } = workspace();
    if (!tileGroups.has(scene)) {
      const { prims, world, sources } = scene.buffers;
      const { faces, patches, next, samples, sights, touching, mixed } = forTiles;
      tileGroups.set(scene, [[patches, next], [next, patches]].map(sides => tileStage.bind(
        [params, prims, world, faces, ...sides, samples, sights, touching, mixed, tiles, counters, sources, splats, owners]
      )));
    }
    return tileGroups.get(scene);
  }

  const allocateFor = (label, words) => device.createBuffer({ label: `Tile bake ${label}`, size: Math.max(ROW_WORDS * 4, words.byteLength), usage: STORAGE | COPY_DST });

  function upload(label, words) {
    const buffer = allocateFor(label, words);
    device.queue.writeBuffer(buffer, 0, words);
    return buffer;
  }

  // Takes what `prepareScene` made of a level. `opacities` lists an opacity from 0 to 255 for every owner.
  // `pause` runs before each step of the upload, and the load is given up when it throws.
  async function load(scene, { opacities = null, pause = () => {} } = {}) {
    const fade = opacities && upload('owner opacities', opacities);
    const lists = [scene.prims, scene.world, scene.sources];
    const [prims, world, sources] = ['shapes', 'world', 'face sources'].map((label, i) => allocateFor(label, lists[i]));
    const buffers = [prims, world, sources, fade];
    const release = () => buffers.forEach(buffer => buffer?.destroy());
    try {
      for (const [i, words] of lists.entries()) {
        for (let first = 0; first < words.length; first += UPLOAD_WORDS) {
          await pause();
          device.queue.writeBuffer(buffers[i], first * 4, words, first, Math.min(UPLOAD_WORDS, words.length - first));
        }
      }
    } catch (error) {
      release();
      throw error;
    }
    return { ...scene, buffers: { prims, world, sources }, opacities: fade, dispose: release };
  }

  async function submit(label, timestampWrites, encodePass, encodeBefore, encodeAfter) {
    const { counters, report } = workspace();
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

  // Repeats rounds until nothing is left to do. A paced bake keeps its submits short, so that frames find room between them.
  async function submitRounds(label, left, { timestampWrites, isPaced }, encodeFirst, encodeRound, encodeBefore) {
    let submits = 0;
    let done = 0;
    let rounds = isPaced ? 1 : ROUNDS_PER_SUBMIT;
    let state;
    do {
      const from = performance.now();
      state = await submit(label, timestampWrites, pass => {
        if (done === 0) encodeFirst(pass);
        for (const end = done + rounds; done < end; done++) encodeRound(pass, done);
      }, submits++ === 0 ? encodeBefore : undefined);
      if (isPaced) rounds = performance.now() - from > PACED_SUBMIT_MS ? Math.max(1, rounds >> 1) : Math.min(ROUNDS_PER_SUBMIT, rounds * 2);
    } while (state[left] && done < MOST_ROUNDS);
    if (state[left]) throw new Error(`GPU bake: ${label} is not done after ${done} rounds`);
    return submits;
  }

  function samplePasses(groups, sampleCount) {
    const run = (pass, name, count) => sampleStage.run(pass, groups, name, count);
    return [
      pass => {
        for (let first = 0; first < sampleCount; first += BATCH) {
          run(pass, 'openBatch', 1);
          for (const name of SAMPLE_BATCH) run(pass, name);
        }
        run(pass, 'hashDabs');
      },
      pass => {
        run(pass, 'openRound', 1);
        run(pass, 'resolveDabs');
      }
    ];
  }

  // Every round reads the patches that the one before it wrote, so the two lists swap sides.
  function tilePasses(tileGroups) {
    const run = (pass, side, name, count) => tileStage.run(pass, tileGroups[side], name, count);
    return [
      pass => {
        run(pass, 0, 'openFaces');
        run(pass, 0, 'cutStrips');
        run(pass, 0, 'advance', 1);
        run(pass, 1, 'cutPatches');
      },
      (pass, round) => {
        const side = round % 2;
        run(pass, 1 - side, 'advance', 1);
        for (const name of ROUND) run(pass, side, name);
        run(pass, side, 'divide', DIVIDE_GROUPS);
      }
    ];
  }

  // Bakes the splats whose centers lie inside bounds [x0, y0, z0, x1, y1, z1] into `splats`, which the next bake overwrites.
  async function bake(scene, bounds, { timestampWrites, isPaced = false } = {}) {
    const { prims, world } = scene.buffers;
    const { params, heads, counters, splats, owners, forSamples } = workspace();
    const tileGroups = tileGroupsOf(scene);
    const { words, ...sizes } = rowsWithin(scene, bounds);
    device.queue.writeBuffer(params, 0, writeParams(scene, bounds, capacity, sizes));
    const rows = upload('sample rows', words);
    const { candidates, settled, dabs, links, states } = forSamples;
    const groups = sampleStage.bind([params, prims, world, rows, candidates, settled, dabs, links, heads, states, , counters, , splats, owners]);
    const sampleSubmits = await submitRounds('Sample bake', 'open', { timestampWrites: timestampWrites?.samples, isPaced },
      ...samplePasses(groups, sizes.sampleCount),
      encoder => { encoder.clearBuffer(counters); encoder.clearBuffer(heads); });
    await submit('Pack samples', timestampWrites?.pack, pass => sampleStage.run(pass, groups, 'packSamples'));
    const tileSubmits = await submitRounds('Tile bake', 'next', { timestampWrites: timestampWrites?.tiles, isPaced }, ...tilePasses(tileGroups));
    const state = await submit('Pack tiles', timestampWrites?.finish, pass => tileStage.run(pass, tileGroups[0], 'packSplats'));
    rows.destroy();
    return { count: state.splats, splats, owners, submits: sampleSubmits + tileSubmits + 2, state, sampleCount: sizes.sampleCount };
  }

  // Bakes everything inside bounds and hands it out by the tiles of `grid`: runs of splats per tile and level, and bounds per page.
  async function bakeTiles(scene, bounds, grid, { timestampWrites, isPaced } = {}) {
    const { splats, owners, levelTiles } = workspace();
    const { count } = await bake(scene, bounds, { timestampWrites, isPaced });
    return { splats, owners, ...await levelTiles.arrange(grid, count, { opacities: scene.opacities, timestampWrites }) };
  }

  // Bakes a level, or a box of its tiles, in as few parts as fit into the buffers. `take` has to copy each part before its promise resolves.
  async function bakeLevel(scene, grid, take, { box = wholeGrid(grid), isPaced = false } = {}) {
    const mostSamples = isPaced ? PACED_SAMPLES : capacity.dabs * SAMPLES_PER_DAB;
    const parts = [box];
    const level = boundsOf(grid, wholeGrid(grid));
    while (parts.length) {
      const part = parts.pop();
      const bounds = boundsOf(grid, part);
      const halves = halve(part);
      if (halves && samplesWithin(scene, bounds, level) > mostSamples) {
        parts.push(...halves);
        continue;
      }
      try {
        await take(await bakeTiles(scene, bounds, grid, { isPaced }));
      } catch (error) {
        if (!(error instanceof NoRoomError) || !halves) throw error;
        parts.push(...halves);
      }
    }
  }

  function rest() {
    current?.levelTiles.dispose();
    current?.dispose();
    current = null;
  }

  return { load, bake, bakeTiles, bakeLevel, rest };
}
