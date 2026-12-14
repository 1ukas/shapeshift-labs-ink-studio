/* Error-driven Gaussian splat merging with explicit ownership and silhouette guards. */
(function (K) {
  const P = K.procedural,
    V = K.V,
    EPS = 1e-10,
    integer = (n, a, b) => Number.isSafeInteger(n) && n >= a && n <= b,
    finite = (n, a, b) => Number.isFinite(n) && n >= a && n <= b,
    name = s => typeof s === 'string' && s.length <= 256,
    label = s => name(s) || Number.isSafeInteger(s),
    vector = p => components(p, 3, 1e6),
    covar = (n, r) => {
      const f = r * r,
        k = f * 0.9775,
        [x, y, z] = n;
      return [f - k * x * x, -k * x * y, -k * x * z, f - k * y * y, -k * y * z, f - k * z * z];
    },
    square = ([x, y, z]) => [x * x, x * y, x * z, y * y, y * z, z * z];

  function boxDistanceSquared(position, { min, max }) {
    let distance = 0;
    for (let axis = 0; axis < 3; axis++) {
      const gap = Math.max(0, min[axis] - position[axis], position[axis] - max[axis]);
      distance += gap * gap;
    }
    return distance;
  }

  // Array.every skips holes. A missing coordinate would otherwise become NaN
  // when copied into the spatial search columns.
  function components(values, length, limit) {
    if (!Array.isArray(values) || values.length !== length) return false;
    for (let i = 0; i < length; i++) if (!finite(values[i], -limit, limit)) return false;
    return true;
  }

  function covariance(raw) {
    if (!components(raw, 6, 1e12))
      throw new Error('Splat covariances need six finite symmetric components');
    const [a, b, c, d, e, f] = raw,
      peak = Math.max(a, d, f),
      determinant = a * (d * f - e * e) - b * (b * f - e * c) + c * (b * e - d * c);
    if (
      a <= 0 ||
      d <= 0 ||
      f <= 0 ||
      a * d < b * b - EPS * peak * peak ||
      d * f < e * e - EPS * peak * peak ||
      a * f < c * c - EPS * peak * peak ||
      determinant < -EPS * peak ** 3
    )
      throw new Error('Splat covariance must be positive semidefinite');
    return raw.slice();
  }
  const area = (c, n) => {
    const [x, y, z] = n,
      [a, b, d, e, f, g] = c;
    const projected =
      x * x * (e * g - f * f) +
      y * y * (a * g - d * d) +
      z * z * (a * e - b * b) +
      2 * (x * y * (d * f - b * g) + x * z * (b * f - d * e) + y * z * (b * d - a * f));
    return Math.max(Math.sqrt(Math.max(0, projected)), Number.EPSILON * Math.max(a, e, g));
  };

  const nativePartition = Symbol('native splat partition');

  // Store only candidates that pass scoring. Pages grow on demand up to the
  // pair budget and are reused across rounds. Two doubles per pair:
  // the score and the lexicographic key a.first * input.length + b.first
  // (at most 250000 ** 2, exactly representable).
  function pairQueue(limit) {
    const pages = [], shift = 12, pageSize = 1 << shift, mask = pageSize - 1;
    let size = 0;
    const score = i => pages[i >>> shift][(i & mask) * 2];
    const key = i => pages[i >>> shift][(i & mask) * 2 + 1];
    function write(i, s, k) {
      const page = pages[i >>> shift], offset = (i & mask) * 2;
      page[offset] = s;
      page[offset + 1] = k;
    }
    function append(s, k) {
      if (!pages[size >>> shift]) pages.push(new Float64Array(2 * Math.min(pageSize, limit - size)));
      write(size++, s, k);
    }
    function sift(i, s, k) {
      while (i * 2 + 1 < size) {
        let child = i * 2 + 1;
        if (child + 1 < size && (score(child + 1) < score(child) ||
            (score(child + 1) === score(child) && key(child + 1) < key(child)))) child++;
        const cs = score(child), ck = key(child);
        if (cs > s || (cs === s && ck >= k)) break;
        write(i, cs, ck);
        i = child;
      }
      write(i, s, k);
    }
    return {
      append,
      get size() { return size; },
      heapify() {
        for (let i = (size >>> 1) - 1; i >= 0; i--) sift(i, score(i), key(i));
      },
      score: () => score(0),
      pop() {
        const first = key(0);
        if (--size) sift(0, score(size), key(size));
        return first;
      },
      clear() { size = 0; }
    };
  }

  // Split at the same median as a full sort. Only leaves retain their
  // parent's order, which matters if the pair budget ends during a scan.
  function splitRange(group, first, end, middle, compare) {
    let lo = first, hi = end;
    // Fall back to sorting the remaining interval on skewed partitions.
    let budget = 3 * (end - first);
    while (hi - lo > 16 && (budget -= hi - lo) >= 0) {
      const pivot = group[(lo + hi) >>> 1];
      let i = lo, j = hi - 1;
      while (i <= j) {
        while (compare(group[i], pivot) < 0) i++;
        while (compare(group[j], pivot) > 0) j--;
        if (i <= j) {
          const tmp = group[i];
          group[i++] = group[j];
          group[j--] = tmp;
        }
      }
      if (middle <= j) hi = j + 1;
      else if (middle >= i) lo = i;
      else return;
    }
    if (hi - lo > 16) {
      group.subarray(lo, hi).sort(compare);
      return;
    }
    insertionSort(group, lo, hi, compare);
  }

  function insertionSort(group, lo, hi, compare) {
    for (let i = lo + 1; i < hi; i++) {
      const value = group[i];
      let j = i;
      while (j > lo && compare(value, group[j - 1]) < 0) {
        group[j] = group[j - 1];
        j--;
      }
      group[j] = value;
    }
  }

  function mergeSplats(
    input,
    {
      target,
      ratio = 0.5,
      maxDistance = 0.16,
      minNormal = 0.9,
      maxColor = 0.18,
      maxError = 1.4,
      maxRadius = maxDistance * 1.65,
      viewDirections = [],
      silhouette = 0.17,
      lockSeams = true,
      seamDistance = maxDistance,
      maxSeamPairs = 1900000,
      maxPairs = 1900000,
      candidateLimit = 8,
      guard
    } = {}
  ) {
    if (
      !Array.isArray(input) ||
      input.length > 250000 ||
      (target !== undefined && !integer(target, 0, input.length)) ||
      !finite(ratio, 0, 1) ||
      !finite(maxDistance, 1e-6, 1e4) ||
      !finite(seamDistance, 1e-6, 1e4) ||
      !finite(maxRadius, 1e-6, 1e5) ||
      !finite(minNormal, 0, 0.999999) ||
      !finite(maxColor, 1e-6, 3) ||
      !finite(maxError, 0, 1e6) ||
      !Array.isArray(viewDirections) ||
      viewDirections.length > 24 ||
      !viewDirections.every(v => vector(v) && V.len(v) > EPS) ||
      (guard !== undefined && typeof guard !== 'function') ||
      !finite(silhouette, 0, 1) ||
      typeof lockSeams !== 'boolean' ||
      !integer(maxSeamPairs, 1, 10000000) ||
      !integer(maxPairs, 1, 10000000) ||
      !integer(candidateLimit, 1, 64)
    )
      throw new Error('Splat LOD needs bounded samples, error and view controls');
    // Consecutive samples often have the same provenance. Keep only the last
    // key, including the native style partition and the full target selector.
    let lastGroup;
    function groupKey(owner, material, surface, binding, partition) {
      const targetKey = binding && SplatProvenance.targetKey(binding);
      if (lastGroup && owner === lastGroup.owner && material === lastGroup.material &&
          surface === lastGroup.surface && targetKey === lastGroup.targetKey && partition === lastGroup.partition)
        return lastGroup.key;
      const key = JSON.stringify([owner, material, surface, targetKey, partition]);
      lastGroup = { owner, material, surface, targetKey, partition, key };
      return key;
    }
    const views = viewDirections.map(v => V.norm(v)),
      goal = target ?? Math.floor(input.length * ratio),
      ids = new Set(),
      grid = new Map(),
      work = { pairs: 0, seamPairs: 0, seamUnverified: 0, merged: 0, protected: 0, maxError: 0 },
      nodes = Array.from(input, (raw, i) => {
        const {
          id = String(i),
          position,
          normal,
          radius,
          opacity = 1,
          color,
          owner = '',
          material = '',
          surface = '',
          target,
          [nativePartition]: partition,
          protect = false
        } = raw ?? {};
        if (
          !name(id) ||
          !id.length ||
          ids.has(id) ||
          !vector(position) ||
          !vector(normal) ||
          V.len(normal) < EPS ||
          !vector(color) ||
          !color.every(v => finite(v, 0, 1)) ||
          !finite(opacity, 1e-8, 1) ||
          ![owner, material].every(label) || !name(surface) ||
          typeof protect !== 'boolean' ||
          (raw?.covariance === undefined && !finite(radius, 1e-6, 1e5))
        )
          throw new Error('Splat LOD records need stable IDs, geometry and normalized color');
        const binding = target === undefined ? undefined : P.data.freeze(K.authoring.data.clone(TargetSelectors.describe(target)));
        ids.add(id);
        const n = V.norm(normal),
          c = raw.covariance === undefined ? covar(n, radius) : covariance(raw.covariance),
          projected = area(c, n),
          locked = protect || views.some(view => Math.abs(V.dot(view, n)) <= silhouette);
        return {
          id,
          position: position.slice(),
          normal: n,
          covariance: c,
          opacity,
          color: color.slice(),
          owner,
          material,
          surface, binding,
          weight: projected * opacity,
          group: groupKey(owner, material, surface, binding, partition),
          locked,
          alive: true,
          first: i
        };
      });
    ids.clear();
    // Allow for rounding between this squared bound and the exact distance check.
    const seamLimit = seamDistance ** 2 * (1 + 4 * Number.EPSILON),
      cell = p => p.map(v => Math.floor(v / seamDistance)),
      key = q => q.join('/');
    function put(n) {
      const slot = key(cell(n.position));
      let bucket = grid.get(slot);
      if (!bucket) grid.set(slot, (bucket = { groups: new Map(), min: n.position.slice(), max: n.position.slice() }));
      for (let axis = 0; axis < 3; axis++) {
        bucket.min[axis] = Math.min(bucket.min[axis], n.position[axis]);
        bucket.max[axis] = Math.max(bucket.max[axis], n.position[axis]);
      }
      let group = bucket.groups.get(n.group);
      if (!group) bucket.groups.set(n.group, (group = []));
      group.push(n);
    }
    function* otherGroups(n) {
      const [x, y, z] = cell(n.position);
      for (let c = -1; c <= 1; c++)
        for (let b = -1; b <= 1; b++)
          for (let a = -1; a <= 1; a++) {
            const bucket = grid.get(key([x + a, y + b, z + c]));
            if (!bucket || boxDistanceSquared(n.position, bucket) > seamLimit) continue;
            for (const [label, group] of bucket.groups) if (label !== n.group) yield group;
          }
    }
    let seamChecked = nodes.length;
    if (lockSeams && goal < nodes.length && nodes.some(n => n.group !== nodes[0].group)) {
      for (const n of nodes) put(n);
      scan: for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (n.locked) continue;
        neighbors: for (const group of otherGroups(n))
          for (const m of group) {
            if (work.seamPairs >= maxSeamPairs) {
              seamChecked = i;
              break scan;
            }
            work.seamPairs++;
            if (V.dist(n.position, m.position) <= seamDistance) {
              n.locked = m.locked = true;
              break neighbors;
            }
          }
      }
      grid.clear();
    }
    for (const node of nodes) {
      if (node.locked) work.protected++;
      else if (node.first >= seamChecked) work.seamUnverified++;
    }
    const count = nodes.length, distanceLimit = maxDistance ** 2;
    let mergeLimited = false;
    function enqueue(heap, a, b) {
      if (a.first > b.first) [a, b] = [b, a];
      if (work.pairs >= maxPairs) {
        mergeLimited = true;
        return;
      }
      work.pairs++;
      const d = V.dist(a.position, b.position),
        c = V.dist(a.color, b.color),
        alignment = V.dot(a.normal, b.normal);
      if (d > maxDistance || c > maxColor || alignment < minNormal) return;
      const score =
        (d / maxDistance) ** 2 + 0.45 * (c / maxColor) ** 2 + (0.65 * Math.max(0, 1 - alignment)) / (1 - minNormal);
      if (score <= maxError) heap.append(score, a.first * count + b.first);
    }

    function mergePair(a, b) {
      const weight = a.weight + b.weight,
        u = a.weight / weight,
        v = b.weight / weight,
        position = V.mad(a.position, V.sub(b.position, a.position), v),
        normal = V.norm(V.add(V.mul(a.normal, u), V.mul(b.normal, v))),
        da = square(V.sub(a.position, position)),
        db = square(V.sub(b.position, position)),
        covariance = a.covariance.map((q, i) => u * (q + da[i]) + v * (b.covariance[i] + db[i])),
        size = Math.sqrt(Math.max(covariance[0], covariance[3], covariance[5]));
      if (size > maxRadius) return null;
      return {
        position,
        normal,
        covariance,
        weight,
        opacity: Math.min(1, weight / area(covariance, normal)),
        color: V.mad(a.color, V.sub(b.color, a.color), v)
      };
    }

    // Keep validation, metadata, seam checks and the actual merge on the
    // original records. Only the hot spatial search uses numeric columns.
    let active = count;
    if (active > goal && count - work.protected - work.seamUnverified >= 2) mergeRounds();

    function mergeRounds() {
      // Each survivor has a unique first input index. Freeze this mapping for
      // the entire round so a new parent never consumes a child's queued pair.
      const byFirst = new Array(count), position = new Float64Array(3 * count);
      const peers = new Uint32Array(candidateLimit + 1), distances = new Float64Array(candidateLimit + 1);
      const cutoff = new Float64Array(count), tie = new Uint32Array(count);
      const queue = pairQueue(Math.min(maxPairs, count * candidateLimit, count * (count - 1) / 2));
      const compare = [0, 1, 2].map(axis => (a, b) => position[a * 3 + axis] - position[b * 3 + axis] || a - b);
      const leaf = 12;
      const group = new Uint32Array(count);
      let found = 0;

      function spatialTree(first, end) {
        const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
        let earliest = Infinity;
        for (let i = first; i < end; i++) {
          const index = group[i];
          earliest = Math.min(earliest, index);
          for (let axis = 0; axis < 3; axis++) {
            const value = position[3 * index + axis];
            min[axis] = Math.min(min[axis], value);
            max[axis] = Math.max(max[axis], value);
          }
        }
        if (end - first <= leaf) return { first, end, min, max, earliest };
        let axis = 0;
        for (let i = 1; i < 3; i++) if (max[i] - min[i] > max[axis] - min[axis]) axis = i;
        const middle = (first + end) >>> 1;
        splitRange(group, first, end, middle, compare[axis]);
        if (middle - first <= leaf) insertionSort(group, first, middle, compare[axis]);
        if (end - middle <= leaf) insertionSort(group, middle, end, compare[axis]);
        return {
          axis, split: position[group[middle] * 3 + axis], min, max, earliest,
          left: spatialTree(first, middle),
          right: spatialTree(middle, end)
        };
      }

      function closest(index, point, tree) {
        const bound = boxDistanceSquared(point, tree);
        if (bound > distanceLimit) return;
        if (found === candidateLimit) {
          const last = distances[found - 1];
          if (bound > last || (bound === last && tree.earliest >= peers[found - 1])) return;
        }
        if (tree.first !== undefined) {
          for (let j = tree.first; j < tree.end; j++) {
            const peer = group[j];
            if (peer === index) continue;
            const dx = position[peer * 3] - point[0],
              dy = position[peer * 3 + 1] - point[1],
              dz = position[peer * 3 + 2] - point[2],
              distance = dx * dx + dy * dy + dz * dz;
            if (distance > distanceLimit) continue;
            let slot = found;
            while (slot > 0 && (distance < distances[slot - 1] ||
                (distance === distances[slot - 1] && peer < peers[slot - 1]))) {
              distances[slot] = distances[slot - 1];
              peers[slot] = peers[slot - 1];
              slot--;
            }
            distances[slot] = distance;
            peers[slot] = peer;
            if (found < candidateLimit) found++;
          }
          return;
        }
        const left = point[tree.axis] < tree.split;
        closest(index, point, left ? tree.left : tree.right);
        closest(index, point, left ? tree.right : tree.left);
      }

      while (!mergeLimited && active > goal) {
        const groups = new Map();
        for (const node of nodes) {
          if (!node.alive || node.locked || node.first >= seamChecked) continue;
          let group = groups.get(node.group);
          if (!group) groups.set(node.group, (group = []));
          group.push(node.first);
          byFirst[node.first] = node;
          position.set(node.position, node.first * 3);
        }
        queue.clear();
        cutoff.fill(-1);
        search: for (const indices of groups.values()) {
          if (indices.length < 2) continue;
          group.set(indices);
          const tree = spatialTree(0, indices.length);
          for (let j = 0; j < indices.length; j++) {
            const index = group[j];
            found = 0;
            closest(index, byFirst[index].position, tree);
            for (let i = 0; i < found; i++) {
              const peer = peers[i], distance = distances[i];
              // Distance is symmetric. A previously visited peer already
              // offered this pair iff (distance, index) ranked within its
              // nearest list. This replaces a Set of every examined pair.
              if (distance < cutoff[peer] || (distance === cutoff[peer] && index <= tie[peer])) continue;
              enqueue(queue, byFirst[index], byFirst[peer]);
              if (mergeLimited) break search;
            }
            cutoff[index] = found === candidateLimit ? distances[found - 1] : Infinity;
            if (found === candidateLimit) tie[index] = peers[found - 1];
          }
        }
        if (!queue.size) break;
        queue.heapify();
        const before = active;
        while (active > goal && queue.size) {
          const score = queue.score(), key = queue.pop();
          const a = byFirst[Math.floor(key / count)], b = byFirst[key % count];
          if (!a.alive || !b.alive) continue;
          const hit = mergePair(a, b);
          if (!hit) continue;
          a.alive = b.alive = false;
          nodes.push({
            id: a.id,
            position: hit.position,
            normal: hit.normal,
            covariance: hit.covariance,
            opacity: hit.opacity,
            color: hit.color,
            owner: a.owner,
            material: a.material,
            surface: a.surface,
            binding: a.binding,
            group: a.group,
            weight: hit.weight,
            locked: false,
            alive: true,
            first: a.first,
            parts: [a, b]
          });
          active--;
          work.merged++;
          work.maxError = Math.max(work.maxError, score);
        }
        if (active === before) break;
      }
    }

    function records(selection) {
      const rows = selection
        .sort((a, b) => a.first - b.first)
        .map(n => {
          const { id, position, normal, covariance, opacity, color, owner, material, surface, binding, locked: protect } = n;
          // Most rows survive unchanged on protected or budget-limited bakes.
          const members = n.parts ? [] : [id];
          if (n.parts) {
            const pending = [n];
            while (pending.length) {
              const node = pending.pop();
              if (node.parts) pending.push(node.parts[1], node.parts[0]);
              else members.push(node.id);
            }
          }
          return Object.freeze({
            id, position: Object.freeze(position), normal: Object.freeze(normal), covariance: Object.freeze(covariance),
            opacity, color: Object.freeze(color), owner, material, surface, ...(binding && { target: binding }),
            protect, members: Object.freeze(members)
          });
        });
      return freezeProceduralContainer(rows);
    }
    function result(status, splats, work) {
      return freezeProceduralContainer({ status, splats, work: freezeProceduralContainer(work) });
    }
    const splats = records(nodes.filter(n => n.alive));
    if (guard && work.merged) {
      const accepted = guard(splats);
      if (typeof accepted !== 'boolean') throw new TypeError('Splat LOD guard must return a boolean');
      if (!accepted)
        return result('coverage', records(nodes.slice(0, input.length)), { ...work, attemptedMerges: work.merged, merged: 0 });
    }
    const limited = mergeLimited || work.seamUnverified > 0;
    return result(active <= goal ? 'ok' : limited ? 'budget' : 'constrained', splats, work);
  }

  function writeRow(data, i, p, alpha) {
    const [r, g, b] = p.color.map(v => Math.round(v * 255)), [x, y, z] = p.position;
    const [xx, xy, xz, yy, yz, zz] = p.covariance;
    data.set([x, y, z, alpha, xx, xy, xz, r + 256 * g + 65536 * b, yy, yz, zz, 0, 0, 0, 0, 0], i * 16);
  }

  function packSplats(input, { alphaScale = 3 } = {}) {
    const splats = Array.isArray(input) ? input : input?.splats;
    if (!Array.isArray(splats) || splats.length > 250000 || !finite(alphaScale, 1e-6, 10))
      throw new Error('Native splat packing needs a bounded static splat list');
    const data = new Float32Array(splats.length * 16);
    for (const [i, p] of splats.entries()) {
      if (!vector(p?.position) || !vector(p?.color) || !p.color.every(v => finite(v, 0, 1)) || !finite(p.opacity, 0, 1) ||
          (p.normal !== undefined && (!vector(p.normal) || V.len(p.normal) < EPS)) ||
          (p.owner !== undefined && !label(p.owner)) || (p.material !== undefined && !label(p.material)) ||
          (p.surface !== undefined && !name(p.surface)))
        throw new Error('Invalid native splat');
      covariance(p.covariance);
      if (p.target !== undefined) TargetSelectors.describe(p.target);
      writeRow(data, i, p, p.opacity * alphaScale);
    }
    return { count: splats.length, data, renderMetadata: SplatProvenance.fromRecords(splats),
      ...(splats.some(row => row.id !== undefined) && { splatIds: Object.freeze(splats.map(row => row.id ?? null)) }) };
  }

  function reduceWorld(world, options) {
    if (!world || !integer(world.count, 0, 250000) || !(world.data instanceof Float32Array) || world.data.length < world.count * 16 ||
        world.anim || world.rest || world.pixAnchors || world.effectParticles?.length || world.sortRanges?.length)
      throw new TypeError('Native LOD needs a baked world without external per-splat animation or draw ranges');
    const { data, count, renderMetadata: meta, materialAlbedo, materialPixelStyles, opticalSplats, surfaceData, pix, fine, attr } = world;
    const index = TargetSelectors.index(world);
    const samples = Array.from({ length: count }, (_, i) => {
      const q = i * 16, color = Math.round(data[q + 7]), metadata = index.row(i);
      const styleCode = materialPixelStyles?.[i * 4 + 1] || 0, shadeSteps = styleCode >> 3 & 127;
      const normal = Array.from(meta?.normals?.subarray(i * 3, i * 3 + 3) ?? []);
      const validNormal = normal.length === 3 && V.len(normal) > EPS;
      return { id: String(i), position: Array.from(data.subarray(q, q + 3)), normal: validNormal ? normal : [0, 1, 0],
        covariance: [4, 5, 6, 8, 9, 10].map(k => data[q + k]),
        opacity: Math.max(1e-8, Math.min(1, data[q + 3])),
        color: [color & 255, color >> 8 & 255, color >> 16].map(value => value / 255),
        owner: metadata.object ?? '', material: metadata.material ?? '', surface: metadata.surface ?? '',
        [nativePartition]: [meta?.objectIds?.[i] || 0, meta?.materialIds?.[i] || 0, meta?.targetIds?.[i] || 0,
          materialAlbedo?.[i] || 0, materialPixelStyles?.[i * 4] || 0, shadeSteps, shadeSteps ? color : 0].join('/'),
        protect: Boolean(world.splatLodProtected?.[i] || world.splatFootprints?.indices[i] || world.engraving?.indices[i]) || !validNormal || data[q + 3] < 1 || Boolean(data[q + 11] || opticalSplats?.[i * OpticalMaterials.STRIDE + 3] || surfaceData?.[i * 8] ||
          pix?.[i * 8] || fine?.[i * 12 + 11] || (styleCode & MaterialPixelStyle.PAIR) ||
          attr?.subarray(i * 4, i * 4 + 4).some(Boolean)) };
    });
    const reduced = mergeSplats(samples, options);
    const result = SplatProvenance.subset(world, reduced.splats.map(row => Number(row.id)));
    for (let i = 0; i < reduced.splats.length; i++) {
      const row = reduced.splats[i];
      if (row.members.length < 2) continue;
      // Merged dabs still cover the solid footprint of their original samples.
      writeRow(result.data, i, row, Math.max(data[Number(row.id) * 16 + 3], row.opacity * 3));
      result.renderMetadata.normals.set(row.normal, i * 3);
    }
    result.lod = P.data.freeze({ status: reduced.status, sourceCount: count, ...reduced.work });
    return result;
  }

  // Compare coverage arrays captured with the same camera and render settings.
  // Measure missing foreground as well as expanded silhouette.
  function compareCoverage(reference, preview, { threshold = 0.5, maxMissing = 0.001, maxExtra = 0.01 } = {}) {
    if (
      !(reference instanceof Float32Array) ||
      !(preview instanceof Float32Array) ||
      reference.length !== preview.length ||
      !finite(threshold, 1e-6, 1) ||
      !finite(maxMissing, 0, 1) ||
      !finite(maxExtra, 0, 1)
    )
      throw new TypeError('Coverage comparison needs matching Float32 frames and normalized thresholds');
    let foreground = 0,
      missing = 0,
      extra = 0;
    for (let i = 0; i < reference.length; i++) {
      const a = reference[i],
        b = preview[i];
      if (!finite(a, 0, 1) || !finite(b, 0, 1)) throw new TypeError('Invalid coverage sample');
      if (a >= threshold) {
        foreground++;
        if (b < threshold) missing++;
      } else if (b >= threshold) extra++;
    }
    const missingFraction = missing / Math.max(1, foreground),
      extraFraction = extra / Math.max(1, foreground);
    return {
      accepted: missingFraction <= maxMissing && extraFraction <= maxExtra,
      foreground,
      missing,
      extra,
      missingFraction,
      extraFraction
    };
  }

  P.splatProvenance = SplatProvenance;
  P.lod = { mergeSplats, packSplats, reduceWorld, compareCoverage };
})(KIT);
