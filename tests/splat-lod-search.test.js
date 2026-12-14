const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeSplats, packSplats, reduceWorld } = require('..').load().KIT.procedural.lod;

function sample(i, props = {}) {
  return {
    id: String(i), position: [0, 0, 0], normal: [0, 0, 1],
    radius: 0.01, color: [0.5, 0.5, 0.5], ...props
  };
}

test('partial tree traversal keeps the original budget prefix and surviving ID order', () => {
  const rows = Array.from({ length: 37 }, (_, i) =>
    sample(i, { position: [(i * 7 % 13) * .01, (i * 11 % 9) * .01, 0] }));
  const result = mergeSplats(rows, { target: 18, candidateLimit: 2, maxPairs: 12 });
  assert.equal(result.status, 'budget');
  assert.equal(result.work.pairs, 12);
  assert.deepEqual(result.splats.filter(s => s.members.length > 1).map(s => s.members),
    [['6', '19'], ['10', '23'], ['15', '28']]);
  const full = mergeSplats(rows, { target: 18, candidateLimit: 2 });
  assert.equal(full.status, 'ok');
  assert.equal(full.work.pairs, 76);
  assert.deepEqual(full.splats.find(s => s.id === '7').members, ['7', '20', '33']);
});

test('asymmetric nearest lists count a pair once even when it fails the colour test', () => {
  // A chooses B, B chooses A, C chooses B. No pair passes the colour test.
  const rows = [0, .01, .03].map((x, i) =>
    sample(i, { position: [x, 0, 0], color: [i % 2, 0, 0] }));
  const result = mergeSplats(rows, { candidateLimit: 1, maxPairs: 2 });
  assert.equal(result.status, 'constrained');
  assert.equal(result.work.pairs, 2);
  assert.equal(result.work.merged, 0);
});

test('equal-distance ties keep their order across queue pages and disjoint rounds', () => {
  const rows = Array.from({ length: 128 }, (_, i) => sample(i));
  const partial = mergeSplats(rows, { candidateLimit: 64, maxPairs: 4097 });
  assert.equal(partial.status, 'budget');
  assert.equal(partial.work.pairs, 4097);
  assert.equal(partial.work.merged, 32);
  assert.deepEqual(partial.splats.slice(0, 32).map(s => s.members),
    Array.from({ length: 32 }, (_, i) => [String(i * 2), String(i * 2 + 1)]));
  const complete = mergeSplats(rows, { candidateLimit: 64 });
  assert.equal(complete.status, 'ok');
  assert.equal(complete.work.pairs, 10176);
  assert.deepEqual(complete.splats[0].members, ['0', '1', '2', '3']);
  assert.deepEqual(complete.splats.flatMap(s => s.members), rows.map(s => s.id));
});

test('numeric search keys preserve typed labels, surface and target boundaries with unlocked seams', () => {
  const groups = [{}, { owner: '1' }, { material: '2' }, { surface: 'edge' }, { target: { entity: 'other' } }];
  const rows = groups.flatMap((group, i) => ['a', 'b'].map(suffix =>
    sample('ink/' + i + suffix, { owner: 1, material: 2, surface: 'face', target: { entity: 'coat' }, ...group })));
  const result = mergeSplats(rows, { target: 0, lockSeams: false });
  assert.equal(result.status, 'constrained');
  assert.equal(result.work.pairs, groups.length);
  assert.deepEqual(result.splats.map(s => s.members),
    groups.map((_, i) => ['ink/' + i + 'a', 'ink/' + i + 'b']));
  for (const [i, row] of result.splats.entries()) {
    for (const field of ['owner', 'material', 'surface', 'target'])
      assert.deepEqual(row[field], rows[i * 2][field]);
    assert(Object.isFrozen(row.members) && Object.isFrozen(row.target));
  }
});

test('invalid IDs and sparse sample components are rejected even for a no-op', () => {
  assert.throws(() => mergeSplats([sample(1), sample(1)]), /stable IDs/);
  for (const field of ['position', 'normal', 'color', 'covariance']) {
    const values = field === 'covariance' ? [1, 0, 0, 1, 0, 1] : [1, 0, 0];
    delete values[1];
    assert.throws(() => mergeSplats([sample(1, { [field]: values })], { ratio: 1 }),
      /stable IDs|symmetric components/);
  }
});

test('a single pair above the 32-bit key range keeps the original string IDs', () => {
  const n = 65540;
  const locked = sample(0, { protect: true });
  const rows = Array.from({ length: n }, (_, i) => ({ ...locked, id: 'dab-' + i, protect: i < n - 2 }));
  const result = mergeSplats(rows, { target: n - 1, candidateLimit: 64, maxPairs: 1 });
  assert.equal(result.status, 'ok');
  assert.equal(result.work.pairs, 1);
  assert.equal(result.work.protected, n - 2);
  assert.deepEqual(result.splats.at(-1).members, ['dab-65538', 'dab-65539']);
});

test('native albedo partitions survive consecutive rows with identical public labels', () => {
  const rows = Array.from({ length: 4 }, (_, i) => sample(i, { owner: 'panel', material: 'steel' }));
  const world = packSplats(mergeSplats(rows, { ratio: 1 }));
  world.materialAlbedo = Uint32Array.of(1, 2, 1, 2);
  const result = reduceWorld(world, { target: 1, lockSeams: false });
  assert.equal(result.count, 2);
  assert.deepEqual(result.splatIds, ['0', '1']);
  assert.deepEqual(Array.from(result.materialAlbedo), [1, 2]);
});
