import { SCHEMA } from './schema.mjs';

export const BRICK = 8;
const BRICK_CELLS = BRICK ** 3;
const RUN_HEADER = 2;
const NEGATIVE_STEP = 1 << 16;
const FAR = 1e8;
const LAYER_STRIDE = SCHEMA.layerStride;

const range = (from, to) => Array.from({ length: to - from }, (_, i) => from + i);

export function orderedLayers(layers, prims) {
  const ordered = [];
  for (let layer = 0; layer * LAYER_STRIDE < layers.length; layer++) {
    const [from, to, negativeFrom, negativeTo] = layers.subarray(layer * LAYER_STRIDE);
    const positives = range(from, to).sort((a, b) => prims[a].group - prims[b].group);
    if (positives.length) ordered.push({ layer, positives, negatives: range(negativeFrom, negativeTo) });
  }
  return ordered;
}

// Blends depend on the order inside a group, and a shape without end comes last unless it shares a group.
function searchedLayers(layers, prims) {
  return orderedLayers(layers, prims).map(({ layer, positives, negatives }) => {
    const isEndless = index => prims[index].radius > FAR;
    const endless = positives.filter(isEndless);
    const local = positives.filter(index => !isEndless(index));
    const isApart = !endless.some(a => local.some(b => prims[a].group === prims[b].group));
    return { layer, positives: isApart ? [...local, ...endless] : positives, negatives };
  });
}

function levelBox(prims, reach) {
  const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const { world } of prims) {
    for (let i = 0; i < 3; i++) {
      if (world[i] > -FAR) box[i] = Math.min(box[i], world[i] - reach);
      if (world[i + 3] < FAR) box[i + 3] = Math.max(box[i + 3], world[i + 3] + reach);
    }
  }
  return box;
}

// For every cell: the shapes whose distance can drop below `reach` inside it, in runs per layer.
export function buildSearchGrid(layers, prims, reach, cell) {
  const box = levelBox(prims, reach);
  const dims = [0, 1, 2].map(i => Math.max(1, Math.ceil((box[i + 3] - box[i]) / cell / BRICK)));
  const limits = dims.map(count => count * BRICK - 1);
  const ranges = new Int32Array(prims.length * 6);
  const ordered = searchedLayers(layers, prims);
  const members = ordered.flatMap(({ positives, negatives }) => [...positives, ...negatives]);
  const bricks = new Int32Array(dims[0] * dims[1] * dims[2]).fill(-1);
  let brickCount = 0;
  for (const index of members) {
    const { world, slope, sag, k } = prims[index];
    const pad = (reach + 2 * k + sag) / slope;
    for (let i = 0; i < 3; i++) {
      ranges[index * 6 + i] = Math.max(0, Math.floor((world[i] - pad - box[i]) / cell));
      ranges[index * 6 + 3 + i] = Math.min(limits[i], Math.floor((world[i + 3] + pad - box[i]) / cell));
    }
    const [x0, y0, z0, x1, y1, z1] = ranges.subarray(index * 6, index * 6 + 6).map(v => v >> 3);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) {
      const brick = (x * dims[1] + y) * dims[2] + z;
      if (bricks[brick] < 0) bricks[brick] = brickCount++;
    }
  }

  const cellCount = brickCount * BRICK_CELLS;
  const cells = new Uint32Array(cellCount + 1);
  const lastLayer = new Int32Array(cellCount).fill(-1);
  const forEachCell = (index, visit) => {
    const [x0, y0, z0, x1, y1, z1] = ranges.subarray(index * 6, index * 6 + 6);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
      const column = ((x >> 3) * dims[1] + (y >> 3)) * dims[2];
      const inner = ((x & 7) * BRICK + (y & 7)) * BRICK;
      for (let z = z0; z <= z1; z++) visit(bricks[column + (z >> 3)] * BRICK_CELLS + inner + (z & 7));
    }
  };
  for (const { layer, positives, negatives } of ordered) {
    for (const index of positives) forEachCell(index, at => {
      cells[at + 1] += lastLayer[at] === layer ? 1 : 1 + RUN_HEADER;
      lastLayer[at] = layer;
    });
    for (const index of negatives) forEachCell(index, at => { if (lastLayer[at] === layer) cells[at + 1]++; });
  }
  for (let at = 0; at < cellCount; at++) cells[at + 1] += cells[at];

  const items = new Uint32Array(cells[cellCount]);
  const cursor = cells.slice(0, cellCount);
  const header = new Uint32Array(cellCount);
  lastLayer.fill(-1);
  for (const { layer, positives, negatives } of ordered) {
    for (const index of positives) forEachCell(index, at => {
      if (lastLayer[at] !== layer) {
        lastLayer[at] = layer;
        header[at] = cursor[at];
        items[cursor[at]] = layer;
        cursor[at] += RUN_HEADER;
      }
      items[header[at] + 1]++;
      items[cursor[at]++] = index;
    });
    for (const index of negatives) forEachCell(index, at => {
      if (lastLayer[at] !== layer) return;
      items[header[at] + 1] += NEGATIVE_STEP;
      items[cursor[at]++] = index;
    });
  }
  return { origin: box.slice(0, 3), cell, dims, bricks, cells, items };
}
