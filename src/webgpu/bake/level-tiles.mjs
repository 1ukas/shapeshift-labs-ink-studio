import { splatRecordWGSL, splatRecordWriterWGSL } from '../../splat-record-wgsl.mjs';
import { countersWgsl } from './counters.mjs';
import { CELL_SLOTS, LEVELS, PAGE_FIELDS, PAGE_SPLATS, levelTilesWgsl } from './level-tiles.wgsl.mjs';
import { ITEM_BYTES, createItemSorter, createSortStage, histogramBytes } from './radix.mjs';
import { SCHEMA } from './schema.mjs';
import { createStage, layOut, mapValues } from './stage.mjs';

const EXTENT_BYTES = 24;
const PARAM_BYTES = 256;
const TENTHS = SCHEMA.lodVoxels.map(voxel => Math.round(voxel * 10));

const KERNELS = {
  assignTiles: [0, 1, 6, 7],
  keyDetails: [0, 1, 5, 6],
  placeDetails: [0, 1, 2, 3, 4, 5],
  faceDetails: [0, 3, 9, 12],
  clearCells: [8],
  joinCells: [0, 3, 4, 7, 8, 9, 10, 12],
  foldCells: [0, 3, 4, 6, 7, 9, 10, 11, 13],
  keyCoarse: [0, 3, 5, 6, 11, 13],
  placeCoarse: [0, 1, 2, 3, 4, 5, 11],
  fadeOwners: [0, 1, 2, 11, 16],
  boundPages: [1, 14, 15]
};

// Sorting and folding take turns, so they share the end of the memory.
export function levelMemory(capacity) {
  const kept = layOut({ placed: capacity * SCHEMA.splatBytes, placedOwners: capacity * 4, coarseGroups: capacity * 4 });
  const sorting = layOut({ items: capacity * ITEM_BYTES, spare: capacity * ITEM_BYTES, histogram: histogramBytes(capacity) }, kept.size);
  const folding = layOut({ cells: CELL_SLOTS * 4, chains: capacity * 4, links: capacity * 4, facings: capacity * 4 }, kept.size);
  return { ranges: { ...kept.ranges, ...sorting.ranges, ...folding.ranges }, size: Math.max(sorting.size, folding.size) };
}

// The run of all splats. For a coarse level the run of what was joined, and runs of the tiles that this made no smaller. Every run starts a new page.
function listRuns(counts, detailCount, level) {
  const runs = level ? unjoinedRuns(counts, level) : [{ first: 0, count: detailCount }];
  const joined = level ? joinedCount(counts, level) : 0;
  if (joined) runs.push({ first: detailCount, count: joined });
  const pages = runs.flatMap(({ first, count }) => (
    Array.from({ length: Math.ceil(count / PAGE_SPLATS) }, (_, page) => [first + page * PAGE_SPLATS, Math.min(PAGE_SPLATS, count - page * PAGE_SPLATS)])
  ));
  return { runs, pages: new Uint32Array(pages.flat()) };
}

function joinedCount(counts, level) {
  let joined = 0;
  for (let group = 0; group < counts.length; group += LEVELS) if (counts[group + level] < counts[group]) joined += counts[group + level];
  return joined;
}

function unjoinedRuns(counts, level) {
  const runs = [];
  let first = 0;
  for (let group = 0; group < counts.length; group += LEVELS) {
    const count = counts[group];
    const last = runs.at(-1);
    if (count && counts[group + level] === count) {
      if (last && last.first + last.count === first) last.count += count;
      else runs.push({ first, count });
    }
    first += count;
  }
  return runs;
}

export async function createLevelStages(device) {
  const [stage, sortStage] = await Promise.all([
    createStage(device, 'Level tiles', splatRecordWGSL + splatRecordWriterWGSL + countersWgsl + levelTilesWgsl, KERNELS),
    createSortStage(device)
  ]);
  return { stage, sortStage };
}

export function createLevelTiles(device, { stage, sortStage }, { capacity, memory, counters, splats, owners, submit }) {
  const { STORAGE, UNIFORM, COPY_DST, COPY_SRC, MAP_READ } = GPUBufferUsage;
  const allocate = (label, size, usage) => device.createBuffer({ label: `Level tiles ${label}`, size, usage });
  const { ranges } = levelMemory(capacity);
  const shared = mapValues(ranges, range => ({ buffer: memory, ...range }));
  const sorter = createItemSorter(device, sortStage, shared.items, shared.spare, shared.histogram);
  const params = allocate('params', LEVELS * PARAM_BYTES, UNIFORM | COPY_DST);

  function writeParams(grid, count) {
    const words = new Uint32Array(params.size / 4);
    const floats = new Float32Array(words.buffer);
    for (let level = 0; level < LEVELS; level++) {
      const at = level * PARAM_BYTES / 4;
      floats.set([grid.x0, grid.y0, grid.z0, 1 / grid.tileSize], at);
      words.set([grid.columns, grid.layers, grid.rows, count, level, TENTHS[level - 1] ?? 1, capacity - count], at + 4);
    }
    device.queue.writeBuffer(params, 0, words);
  }

  // Sorts `count` baked splats into cubic tiles of `grid`, joins them if a coarse `level` above 0 is asked for, and bounds every page.
  // `splats` then holds the runs that make up that level. A GPU buffer with an opacity per owner fades the splats of its owners.
  async function arrange(grid, count, opacities, level) {
    if (!count) return { runs: [], bounds: new Float32Array(0) };
    writeParams(grid, count);
    const groupCount = (grid.columns * grid.rows * grid.layers + 1) * LEVELS;
    const extents = allocate('extents', groupCount * EXTENT_BYTES, STORAGE);
    const counts = allocate('counts', groupCount * 4, STORAGE | COPY_SRC);
    const countsReport = allocate('counts report', groupCount * 4, COPY_DST | MAP_READ);
    const groupsWith = (at, pages, bounds) => {
      const { placed, placedOwners, items, cells, chains, links, facings, coarseGroups } = shared;
      return [{ buffer: params, offset: at * PARAM_BYTES, size: PARAM_BYTES }, splats, owners, placed, placedOwners, items,
        extents, counts, cells, chains, links, counters, facings, coarseGroups, pages, bounds, opacities];
    };
    const groups = stage.bind(groupsWith(level), name => name !== 'boundPages' && (opacities || name !== 'fadeOwners'));

    const sortDetails = sorter.prepare(count, groupCount);
    const { coarse } = await submit('Tiles and levels', pass => {
      const run = name => stage.run(pass, groups, name);
      run('assignTiles');
      run('keyDetails');
      sortDetails(pass);
      run('placeDetails');
      if (level) for (const name of ['faceDetails', 'clearCells', 'joinCells', 'foldCells']) run(name);
    }, undefined, encoder => encoder.copyBufferToBuffer(counts, 0, countsReport, 0, counts.size));
    await countsReport.mapAsync(GPUMapMode.READ);
    const { runs, pages } = listRuns(new Uint32Array(countsReport.getMappedRange()), count, level);
    countsReport.unmap();

    const pageCount = pages.length / 2;
    const pageList = allocate('pages', pages.byteLength, STORAGE | COPY_DST);
    device.queue.writeBuffer(pageList, 0, pages);
    const bounds = allocate('page bounds', pageCount * PAGE_FIELDS * 4, STORAGE | COPY_SRC);
    const boundsReport = allocate('page bounds report', bounds.size, COPY_DST | MAP_READ);
    const bounding = stage.bind(groupsWith(0, pageList, bounds), name => name === 'boundPages');
    const sortCoarse = level && sorter.prepare(coarse, groupCount);
    await submit('Coarse order and page bounds', pass => {
      if (level) {
        stage.run(pass, groups, 'keyCoarse');
        sortCoarse(pass);
        stage.run(pass, groups, 'placeCoarse');
      }
      if (opacities) stage.run(pass, groups, 'fadeOwners');
      stage.run(pass, bounding, 'boundPages');
    }, encoder => {
      encoder.copyBufferToBuffer(memory, ranges.placed.offset, splats, 0, count * SCHEMA.splatBytes);
      encoder.copyBufferToBuffer(memory, ranges.placedOwners.offset, owners, 0, count * 4);
    }, encoder => encoder.copyBufferToBuffer(bounds, 0, boundsReport, 0, bounds.size));
    await boundsReport.mapAsync(GPUMapMode.READ);
    const pageBounds = new Float32Array(boundsReport.getMappedRange().slice());
    for (const buffer of [extents, counts, countsReport, pageList, bounds, boundsReport]) buffer.destroy();
    return { runs, bounds: pageBounds };
  }

  function dispose() {
    params.destroy();
    sorter.dispose();
  }

  return { arrange, dispose };
}
