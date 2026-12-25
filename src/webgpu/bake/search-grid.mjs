import { SCHEMA } from './schema.mjs';

export const BRICK = 8;
const MEMBER_WORDS = 9;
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
export function buildSearchGrid(wasm, layers, prims, reach, cell) {
  const box = levelBox(prims, reach);
  const dims = [0, 1, 2].map(i => Math.max(1, Math.ceil((box[i + 3] - box[i]) / cell / BRICK)));
  const limits = dims.map(count => count * BRICK - 1);
  const members = searchedLayers(layers, prims).flatMap(({ layer, positives, negatives }) => [
    ...positives.map(index => [index, layer, 0]), ...negatives.map(index => [index, layer, 1])
  ]);
  const words = new Int32Array(members.length * MEMBER_WORDS);
  members.forEach((member, at) => {
    const { world, slope, sag, k } = prims[member[0]];
    const pad = (reach + 2 * k + sag) / slope;
    const start = at * MEMBER_WORDS;
    words.set(member, start);
    for (let i = 0; i < 3; i++) {
      words[start + 3 + i] = Math.max(0, Math.floor((world[i] - pad - box[i]) / cell));
      words[start + 6 + i] = Math.min(limits[i], Math.floor((world[i + 3] + pad - box[i]) / cell));
    }
  });

  wasm.reset();
  const at = wasm.alloc(words.byteLength, 4);
  new Int32Array(wasm.memory.buffer, at, words.length).set(words);
  wasm.search_grid_build(at, members.length, ...dims);
  const copyOf = (pointer, length) => new Uint32Array(wasm.memory.buffer, pointer, length).slice();
  return {
    origin: box.slice(0, 3),
    cell,
    dims,
    bricks: copyOf(wasm.search_grid_bricks_ptr(), dims[0] * dims[1] * dims[2]),
    cells: copyOf(wasm.search_grid_cells_ptr(), wasm.search_grid_cells_len()),
    items: copyOf(wasm.search_grid_items_ptr(), wasm.search_grid_items_len())
  };
}
