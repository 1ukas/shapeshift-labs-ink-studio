#!/usr/bin/env node
// Compare two built Node bundles via the public record API. The candidate
// selection and three half-size passes follow engma-linguistics' issue #999.
const assert = require('node:assert/strict');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const gallery = require('../examples/inkwell-rebirth/gallery.js');
const [, , baseline, ...selected] = process.argv;
if (!baseline || !global.gc)
  throw new Error('Use node --expose-gc scripts/benchmark-splat-lod.js path/to/baseline.cjs [scene ...]');
const current = require('../dist/ink-studio.node.cjs');
const before = require(path.resolve(baseline)).KIT.procedural.lod;
const after = current.KIT.procedural.lod;
const scenes = [...gallery(current), ...current.SCENES.map(scene => ({ file: scene.id, scene }))];

// This measures a bake workload on static samples from animated worlds.
// Live worlds have external state and are not inputs to reduceWorld.
function samples(scene) {
  const built = scene.build(scene.seed, {});
  built.id = scene.id;
  const world = scene.animate?.(built, scene.seed) ?? built;
  const { data, renderMetadata: meta } = world;
  const rows = [];
  let sigma = 0;
  for (let i = 0; i < world.count; i++) {
    const p = 16 * i;
    if (data[p + 3] < 1 || data[p + 11]) continue;
    const normal = Array.from(meta.normals.subarray(i * 3, i * 3 + 3));
    const length = Math.hypot(...normal);
    if (!(length > 1e-6)) continue;
    const [a, b, c, d, e, f] = [4, 5, 6, 8, 9, 10].map(k => data[p + k] + ([4, 8, 10].includes(k) ? 1e-9 : 0));
    const determinant = a * (d * f - e * e) - b * (b * f - e * c) + c * (b * e - d * c);
    if (a <= 0 || d <= 0 || f <= 0 || a * d <= b * b || determinant <= 0) continue;
    const rgb = Math.round(data[p + 7]);
    rows.push({
      id: String(i), position: [data[p], data[p + 1], data[p + 2]],
      normal: normal.map(v => v / length), covariance: [a, b, c, d, e, f],
      opacity: 1, color: [rgb & 255, rgb >> 8 & 255, rgb >> 16 & 255].map(v => v / 255),
      owner: String(meta.objectIds?.[i] || 0), material: String(meta.materialIds?.[i] || 0)
    });
    sigma += Math.sqrt((a + d + f) / 2);
  }
  assert(rows.length > 0);
  return { rows, spacing: 2.1 * sigma / rows.length };
}

function cascade(lod, { rows, spacing }, reference) {
  let ms = 0, passes = 0;
  // Both versions use identical slabs below the API's 250,000-record limit.
  for (let start = 0; start < rows.length; start += 240000) {
    let input = rows.slice(start, start + 240000);
    const initial = input.length;
    for (let pass = 0; pass < 3; pass++) {
      const options = {
        target: Math.ceil(input.length / 2), lockSeams: false, maxPairs: 10000000,
        maxDistance: 1.7 * spacing * Math.sqrt(initial / input.length)
      };
      const t = performance.now();
      const result = lod.mergeSplats(input, options);
      ms += performance.now() - t;
      if (reference) assert.deepStrictEqual(result, reference.mergeSplats(input, options));
      input = result.splats;
      passes++;
    }
  }
  return { ms, passes };
}

function benchmark({ file, scene }) {
  const input = samples(scene);
  const { passes } = cascade(after, input, before);
  const trials = [[], []];
  for (let run = 0; run < 3; run++) {
    for (const index of run % 2 ? [1, 0] : [0, 1]) {
      global.gc();
      trials[index].push(cascade(index ? after : before, input).ms);
    }
  }
  const [oldMs, newMs] = trials.map(times => times.slice().sort((a, b) => a - b)[1]);
  console.log(JSON.stringify({ file, records: input.rows.length, passes, oldMs, newMs, speedup: oldMs / newMs, trials }));
}

for (const id of selected) assert(scenes.some(s => s.file === id), 'Unknown scene ' + id);
for (const entry of scenes) {
  if (!selected.length || selected.includes(entry.file)) benchmark(entry);
}
