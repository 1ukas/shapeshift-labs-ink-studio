import { SCHEMA } from './schema.mjs';

export const PARAM_BYTES = 256;

// Both lists name the buffers in the order in which `GpuScene::buffers` hands them out.
const BUFFERS = {
  prims: Uint32Array, sources: Uint32Array, rows: Uint32Array, spans: Uint32Array, boxes: Float64Array,
  light: Float32Array, nearPlace: Uint32Array, skyPlace: Uint32Array
};
const WORLD = [
  'floats', 'derived', 'materials', 'materialFloats', 'palette', 'paths', 'maskPolys', 'maskVerts', 'noiseOrder', 'noiseValues',
  'nearBricks', 'nearCells', 'nearItems', 'skyBricks', 'skyCells', 'skyItems'
];
const PATH_WORDS = 5;

function viewsAt(wasm, places, types) {
  const { buffer } = wasm.memory;
  const spans = new Uint32Array(buffer, places >>> 0, types.length * 2);
  return types.map((Type, i) => new Type(buffer, spans[i * 2], spans[i * 2 + 1] / Type.BYTES_PER_ELEMENT));
}

function joinWorld(parts) {
  const world = new Uint32Array(parts.reduce((sum, { length }) => sum + length, 0));
  const offsets = {};
  let end = 0;
  parts.forEach((part, i) => {
    offsets[WORLD[i]] = end;
    world.set(part, end);
    end += part.length;
  });
  return { world, offsets };
}

// Everything the GPU needs to bake the scene that is loaded in `wasm`. The world buffer holds what a shader looks up while it measures shapes.
export function prepareScene(wasm) {
  const places = wasm.gpu_scene_build();
  if (!places) throw new Error('The GPU cannot bake a shape of this level');
  const views = viewsAt(wasm, places, [...Object.values(BUFFERS), ...WORLD.map(() => Uint32Array)]);
  const names = Object.keys(BUFFERS);
  const { rows, spans, boxes, nearPlace, skyPlace, ...own } = Object.fromEntries(names.map((name, i) => [name, views[i].slice()]));
  const parts = views.slice(names.length);
  const lengthOf = name => parts[WORLD.indexOf(name)].length;
  return {
    ...own,
    ...joinWorld(parts),
    pathCount: lengthOf('paths') / PATH_WORDS,
    paletteCount: lengthOf('palette'),
    maskCount: lengthOf('maskPolys') / SCHEMA.maskPolyStride,
    samples: { rows, spans, boxes },
    grids: { near: nearPlace, sky: skyPlace }
  };
}

export function writeTablePlaces(words, { offsets, pathCount, paletteCount, maskCount }) {
  words.set([
    offsets.materials, offsets.materialFloats, offsets.palette, offsets.paths,
    offsets.maskPolys, offsets.maskVerts, offsets.noiseOrder, offsets.noiseValues,
    pathCount, paletteCount, maskCount
  ], 40);
}

function place(wasm, values) {
  const at = wasm.alloc(values.byteLength, values.BYTES_PER_ELEMENT) >>> 0;
  new values.constructor(wasm.memory.buffer, at, values.length).set(values);
  return at;
}

// What throws a moon shadow in the scene that is loaded in `wasm`, inside boxes [x0, y0, z0, x1, y1, z1].
export function prepareMoonCasters(wasm, boxes) {
  wasm.reset();
  const places = wasm.moon_casters_build(place(wasm, Float64Array.from(boxes.flat())), boxes.length);
  const [casters, members] = viewsAt(wasm, places, [Uint32Array, Uint32Array]).map(view => view.slice());
  return { casters, members };
}

// Lays the casters out on the moon map of `frame`.
export function aimCasters(wasm, casters, { origin, right, up, rayDir, texel, width, height, maxDepth }) {
  wasm.reset();
  const frame = place(wasm, Float64Array.of(...origin, ...right, ...up, ...rayDir, texel, width, height, maxDepth));
  const places = wasm.moon_casters_aim(place(wasm, casters), casters.length, frame);
  const [words, [blocks]] = viewsAt(wasm, places, [Uint32Array, Uint32Array]);
  return { words: words.slice(), count: words.length / SCHEMA.casterStride, blocks };
}
