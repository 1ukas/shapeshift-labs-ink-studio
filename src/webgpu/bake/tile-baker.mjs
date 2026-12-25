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
// Reading back one part takes about half as long as baking the next, so the GPU has work to do meanwhile.
const LANES = 2;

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
    readback: allocate('readback', capacity.readable * (SCHEMA.splatBytes + 4), COPY_DST | MAP_READ),
    report: allocate('report', COUNTERS.length * 4, COPY_DST | MAP_READ),
    memory: allocate('working memory', Math.max(tileWork.size, sampleWork.size, levelMemory(capacity.splats).size), STORAGE | COPY_SRC)
  };
  const [forTiles, forSamples] = [tileWork, sampleWork].map(({ ranges }) => mapValues(ranges, range => ({ buffer: buffers.memory, ...range })));
  return { ...buffers, forTiles, forSamples, tileGroups: new WeakMap(), dispose: () => Object.values(buffers).forEach(buffer => buffer.destroy()) };
}

// `capacity` says how much of everything fits, `readable` how many splats `readLevel` hands out at once.
// The working memory exists from the first bake after a `rest` until the next one.
export async function createTileBaker(device, capacity) {
  const { STORAGE, COPY_DST } = GPUBufferUsage;
  const shared = schemaWgsl + countersWgsl + fieldWgsl + splatRecordWGSL + splatRecordWriterWGSL + shadeWgsl;
  const [tileStage, sampleStage, levelStages] = await Promise.all([
    createStage(device, 'Tile bake', shared + tilesWgsl, TILE_KERNELS),
    createStage(device, 'Sample bake', shared + samplesWgsl, SAMPLE_KERNELS),
    createLevelStages(device)
  ]);
  const workspaces = [];

  function workspaceOf(lane) {
    if (!workspaces[lane]) {
      const space = createWorkspace(device, capacity);
      const { memory, counters, splats, owners } = space;
      const submitHere = (...pass) => submit(space, ...pass);
      workspaces[lane] = { ...space, levelTiles: createLevelTiles(device, levelStages, { capacity: capacity.splats, memory, counters, splats, owners, submit: submitHere }) };
    }
    return workspaces[lane];
  }

  function tileGroupsOf({ params, tiles, counters, splats, owners, forTiles, tileGroups }, scene) {
    if (!tileGroups.has(scene)) {
      const { prims, world, sources } = scene.buffers;
      const { faces, patches, next, samples, sights, touching, mixed } = forTiles;
      tileGroups.set(scene, [[patches, next], [next, patches]].map(sides => tileStage.bind(
        [params, prims, world, faces, ...sides, samples, sights, touching, mixed, tiles, counters, sources, splats, owners]
      )));
    }
    return tileGroups.get(scene);
  }

  const allocateFor = (label, byteLength) => device.createBuffer({ label: `Tile bake ${label}`, size: Math.max(ROW_WORDS * 4, byteLength), usage: STORAGE | COPY_DST });

  function upload(label, words) {
    const buffer = allocateFor(label, words.byteLength);
    device.queue.writeBuffer(buffer, 0, words);
    return buffer;
  }

  // Takes what `prepareScene` made of a level. `opacities` lists an opacity from 0 to 255 for every owner.
  // `pause` runs before each step of the upload, and the load is given up when it throws.
  async function load(scene, { opacities = null, pause = () => {} } = {}) {
    const fade = opacities && upload('owner opacities', opacities);
    const contents = [[scene.prims], scene.world, [scene.sources]];
    const [prims, world, sources] = ['shapes', 'world', 'face sources'].map((label, i) => (
      allocateFor(label, contents[i].reduce((sum, piece) => sum + piece.byteLength, 0))
    ));
    const buffers = [prims, world, sources, fade];
    const release = () => buffers.forEach(buffer => buffer?.destroy());
    try {
      for (const [i, pieces] of contents.entries()) {
        let start = 0;
        for (const words of pieces) {
          for (let first = 0; first < words.length; first += UPLOAD_WORDS) {
            await pause();
            device.queue.writeBuffer(buffers[i], (start + first) * 4, words, first, Math.min(UPLOAD_WORDS, words.length - first));
          }
          start += words.length;
        }
      }
    } catch (error) {
      release();
      throw error;
    }
    return { ...scene, buffers: { prims, world, sources }, opacities: fade, dispose: release };
  }

  async function submit({ counters, report }, label, encodePass, encodeBefore, encodeAfter) {
    const encoder = device.createCommandEncoder({ label });
    encodeBefore?.(encoder);
    const pass = encoder.beginComputePass({ label });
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

  // Repeats rounds until nothing is left to do, in submits so short that frames find room between them.
  async function submitPaced(space, label, left, encodeFirst, encodeRound, encodeBefore) {
    let done = 0;
    let rounds = 1;
    let state;
    do {
      const from = performance.now();
      const isFirst = done === 0;
      state = await submit(space, label, pass => {
        if (isFirst) encodeFirst(pass);
        for (const end = done + rounds; done < end; done++) encodeRound(pass, done);
      }, isFirst ? encodeBefore : undefined);
      rounds = performance.now() - from > PACED_SUBMIT_MS ? Math.max(1, rounds >> 1) : Math.min(ROUNDS_PER_SUBMIT, rounds * 2);
    } while (state[left] && done < MOST_ROUNDS);
    if (state[left]) throw new Error(`GPU bake: ${label} is not done after ${done} rounds`);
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

  // Points the stages at the splats whose centers lie inside bounds [x0, y0, z0, x1, y1, z1].
  function aim(space, scene, bounds) {
    const { prims, world } = scene.buffers;
    const { params, heads, counters, splats, owners, forSamples } = space;
    const { words, ...sizes } = rowsWithin(scene, bounds);
    device.queue.writeBuffer(params, 0, writeParams(scene, bounds, capacity, sizes));
    const rows = upload('sample rows', words);
    const { candidates, settled, dabs, links, states } = forSamples;
    const groups = sampleStage.bind([params, prims, world, rows, candidates, settled, dabs, links, heads, states, , counters, , splats, owners]);
    return {
      groups,
      tileGroups: tileGroupsOf(space, scene),
      sampleCount: sizes.sampleCount,
      clear: encoder => { encoder.clearBuffer(counters); encoder.clearBuffer(heads); },
      release: () => rows.destroy()
    };
  }

  // Bakes the splats inside the bounds into `splats`, which the next bake overwrites, in many short submits.
  async function bakePaced(space, scene, bounds) {
    const { groups, tileGroups, sampleCount, clear, release } = aim(space, scene, bounds);
    await submitPaced(space, 'Sample bake', 'open', ...samplePasses(groups, sampleCount), clear);
    await submit(space, 'Pack samples', pass => sampleStage.run(pass, groups, 'packSamples'));
    await submitPaced(space, 'Tile bake', 'next', ...tilePasses(tileGroups));
    const { splats: count } = await submit(space, 'Pack tiles', pass => tileStage.run(pass, tileGroups[0], 'packSplats'));
    release();
    return count;
  }

  async function withEnoughRounds(bakeWith) {
    for (let rounds = ROUNDS_PER_SUBMIT; rounds <= MOST_ROUNDS; rounds *= 4) {
      const baked = await bakeWith(rounds);
      if (baked !== null) return baked;
    }
    throw new Error(`GPU bake: not done after ${MOST_ROUNDS} rounds`);
  }

  // Bakes the splats inside the bounds with one wait for the GPU. Gives their number, or null if that needs more rounds.
  async function bakeAtOnce(space, scene, bounds, rounds, encodeAfter) {
    const { groups, tileGroups, sampleCount, clear, release } = aim(space, scene, bounds);
    const [placeSamples, resolveDabs] = samplePasses(groups, sampleCount);
    const [openFaces, divideTiles] = tilePasses(tileGroups);
    const { open, next, splats } = await submit(space, 'Bake at once', pass => {
      placeSamples(pass);
      for (let round = 0; round < rounds; round++) resolveDabs(pass);
      sampleStage.run(pass, groups, 'packSamples');
      openFaces(pass);
      for (let round = 0; round < rounds; round++) divideTiles(pass, round);
      tileStage.run(pass, tileGroups[0], 'packSplats');
    }, clear, encodeAfter).finally(release);
    return open || next ? null : splats;
  }

  // The same, with the splats in plain memory.
  async function readAtOnce(space, scene, bounds, rounds) {
    const { readback, splats, owners } = space;
    const ownersAt = capacity.readable * SCHEMA.splatBytes;
    const baking = bakeAtOnce(space, scene, bounds, rounds, encoder => {
      encoder.copyBufferToBuffer(splats, 0, readback, 0, ownersAt);
      encoder.copyBufferToBuffer(owners, 0, readback, ownersAt, capacity.readable * 4);
    });
    const [baked] = await Promise.allSettled([baking, readback.mapAsync(GPUMapMode.READ)]);
    try {
      if (baked.reason) throw baked.reason;
      const count = baked.value;
      if (count === null) return null;
      if (count > capacity.readable) throw new NoRoomError('GPU bake: no room to read all splats');
      return {
        count,
        data: new Uint32Array(readback.getMappedRange(0, ownersAt), 0, count * SCHEMA.splatBytes / 4).slice(),
        owners: new Uint32Array(readback.getMappedRange(ownersAt), 0, count).slice()
      };
    } finally {
      readback.unmap();
    }
  }

  // Bakes everything inside bounds in the order of the tiles of `grid`: runs of splats, and bounds for each of their pages.
  async function bakeTiles(space, scene, bounds, grid, { isPaced, level }) {
    const { splats, levelTiles } = space;
    const count = isPaced ? await bakePaced(space, scene, bounds) : await withEnoughRounds(rounds => bakeAtOnce(space, scene, bounds, rounds));
    return { splats, ...await levelTiles.arrange(grid, count, scene.opacities, level) };
  }

  // Bakes a box of tiles in as few parts as have room. Every lane works on one part at a time.
  async function inParts(scene, grid, box, { lanes, mostSamples }, bakePart) {
    const parts = [box];
    const level = boundsOf(grid, wholeGrid(grid));

    function nextPart() {
      for (;;) {
        const part = parts.pop();
        const halves = part && halve(part);
        if (!halves || samplesWithin(scene, boundsOf(grid, part), level) <= mostSamples) return part;
        parts.push(...halves);
      }
    }

    async function work(space) {
      for (let part = nextPart(); part; part = nextPart()) {
        try {
          await bakePart(space, boundsOf(grid, part));
        } catch (error) {
          const halves = halve(part);
          if (!(error instanceof NoRoomError) || !halves) throw error;
          parts.push(...halves);
        }
      }
    }

    await Promise.all(Array.from({ length: lanes }, (_, lane) => work(workspaceOf(lane))));
  }

  // Bakes a level, or a box of its tiles, at full detail or at a coarse `level`. `take` has to copy each part before its promise resolves.
  const bakeLevel = (scene, grid, take, { box = wholeGrid(grid), isPaced = false, level = 0 } = {}) => (
    inParts(scene, grid, box, isPaced ? { lanes: 1, mostSamples: PACED_SAMPLES } : { lanes: LANES, mostSamples: capacity.dabs * SAMPLES_PER_DAB },
      async (space, bounds) => take(await bakeTiles(space, scene, bounds, grid, { isPaced, level })))
  );

  // Bakes a box of tiles and hands its splats out in plain memory, in no particular order.
  const readLevel = (scene, grid, take, box) => (
    inParts(scene, grid, box, { lanes: 1, mostSamples: capacity.readable * SAMPLES_PER_DAB },
      async (space, bounds) => take(await withEnoughRounds(rounds => readAtOnce(space, scene, bounds, rounds))))
  );

  function rest() {
    for (const { levelTiles, dispose } of workspaces.splice(0)) {
      levelTiles.dispose();
      dispose();
    }
  }

  return { load, bakeLevel, readLevel, rest };
}
