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

// Runs of splats by tile and level, each of which starts a new page. A level as fine as the splats themselves is left out.
function listRuns(counts, detailCount) {
  const tiles = [];
  const pages = [];
  const addRun = (level, first, count) => {
    const run = { level, first, count, page: pages.length / 2 };
    for (let at = 0; at < count; at += PAGE_SPLATS) pages.push(first + at, Math.min(PAGE_SPLATS, count - at));
    return run;
  };
  let detail = 0;
  let coarse = detailCount;
  for (let group = 0; group < counts.length; group += LEVELS) {
    const count = counts[group];
    if (!count) continue;
    const runs = [addRun(0, detail, count)];
    detail += count;
    for (let level = 1; level < LEVELS; level++) {
      const size = counts[group + level];
      if (size === count) continue;
      runs.push(addRun(level, coarse, size));
      coarse += size;
    }
    tiles.push({ tile: group / LEVELS, runs });
  }
  return { tiles, pages: new Uint32Array(pages) };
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

  // Sorts `count` baked splats into cubic tiles of `grid`, adds the coarse levels behind them and bounds every page.
  // `splats` and `owners` then hold run after run. A GPU buffer with an opacity per owner fades the splats of its owners.
  async function arrange(grid, count, { opacities, timestampWrites } = {}) {
    if (!count) return { count, tiles: [], pageCount: 0, bounds: new Float32Array(0) };
    writeParams(grid, count);
    const groupCount = (grid.columns * grid.rows * grid.layers + 1) * LEVELS;
    const extents = allocate('extents', groupCount * EXTENT_BYTES, STORAGE);
    const counts = allocate('counts', groupCount * 4, STORAGE | COPY_SRC);
    const countsReport = allocate('counts report', groupCount * 4, COPY_DST | MAP_READ);
    const groupsWith = (level, pages, bounds) => {
      const { placed, placedOwners, items, cells, chains, links, facings, coarseGroups } = shared;
      return [{ buffer: params, offset: level * PARAM_BYTES, size: PARAM_BYTES }, splats, owners, placed, placedOwners, items,
        extents, counts, cells, chains, links, counters, facings, coarseGroups, pages, bounds, opacities];
    };
    const levels = Array.from({ length: LEVELS }, (_, level) => stage.bind(groupsWith(level), name => name !== 'boundPages' && (opacities || name !== 'fadeOwners')));

    const sortDetails = sorter.prepare(count, groupCount);
    const { coarse } = await submit('Tiles and levels', timestampWrites?.levels, pass => {
      const run = (name, level = 0) => stage.run(pass, levels[level], name);
      run('assignTiles');
      run('keyDetails');
      sortDetails(pass);
      run('placeDetails');
      run('faceDetails');
      for (let level = 1; level < LEVELS; level++) for (const name of ['clearCells', 'joinCells', 'foldCells']) run(name, level);
    }, undefined, encoder => encoder.copyBufferToBuffer(counts, 0, countsReport, 0, counts.size));
    await countsReport.mapAsync(GPUMapMode.READ);
    const { tiles, pages } = listRuns(new Uint32Array(countsReport.getMappedRange()), count);
    countsReport.unmap();

    const pageCount = pages.length / 2;
    const pageList = allocate('pages', pages.byteLength, STORAGE | COPY_DST);
    device.queue.writeBuffer(pageList, 0, pages);
    const bounds = allocate('page bounds', pageCount * PAGE_FIELDS * 4, STORAGE | COPY_SRC);
    const boundsReport = allocate('page bounds report', bounds.size, COPY_DST | MAP_READ);
    const bounding = stage.bind(groupsWith(0, pageList, bounds), name => name === 'boundPages');
    const sortCoarse = sorter.prepare(coarse, groupCount);
    await submit('Coarse order and page bounds', timestampWrites?.pages, pass => {
      stage.run(pass, levels[0], 'keyCoarse');
      sortCoarse(pass);
      stage.run(pass, levels[0], 'placeCoarse');
      if (opacities) stage.run(pass, levels[0], 'fadeOwners');
      stage.run(pass, bounding, 'boundPages');
    }, encoder => {
      encoder.copyBufferToBuffer(memory, ranges.placed.offset, splats, 0, count * SCHEMA.splatBytes);
      encoder.copyBufferToBuffer(memory, ranges.placedOwners.offset, owners, 0, count * 4);
    }, encoder => encoder.copyBufferToBuffer(bounds, 0, boundsReport, 0, bounds.size));
    await boundsReport.mapAsync(GPUMapMode.READ);
    const pageBounds = new Float32Array(boundsReport.getMappedRange().slice());
    for (const buffer of [extents, counts, countsReport, pageList, bounds, boundsReport]) buffer.destroy();
    return { count: count + coarse, tiles, pageCount, bounds: pageBounds };
  }

  function dispose() {
    params.destroy();
    sorter.dispose();
  }

  return { arrange, dispose };
}
