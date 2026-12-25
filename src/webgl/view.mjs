import { SPLAT_WORDS, decodeAlpha, decodeNormal, isTileWord, decodeScales, decodeBasis } from '../splat-record.mjs';
import { cameraLens } from './camera-lens.mjs';
import { cameraImpulses } from './camera-impulses.mjs';
import {
  CULL_MARGIN,
  CULL_EXTENT_SIGMAS,
  TEXTURE_ROW,
  CHUNK,
  CHUNK_FIELDS,
  CHUNKS_PER_ROW,
  PAGE_FIELDS,
  PAGE_KINDS,
  PAGE_KINDS_OPAQUE,
  PAGE_OUTSIDE,
  PAGE_INSIDE,
  createPageBounds,
  refreshRow,
  refreshRowFromPage,
  decodeTransRadius,
  unpackOct22,
  classifyPage,
  acceptsPage,
  acceptsChunk,
  needsAlphaBlend,
  isSoftStyle,
} from '../page-bounds.mjs';
const snapshots = new WeakMap();

export function captureCamera(world, frame, width, height) {
  if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1)
    throw new RangeError('Camera capture requires positive integer dimensions');
  const camera = makeCamera(world, frame, width, height);
  const pose = Object.freeze(Object.fromEntries(Object.entries(cameraPose(camera))
    .map(([key, value]) => [key, Object.freeze(value)])));
  const snapshot = Object.freeze({ pose, ortho:camera.ortho,
    yaw:Math.atan2(pose.back[0],pose.back[2]), pitch:Math.asin(Math.max(-1,Math.min(1,pose.back[1]))) });
  snapshots.set(snapshot,{camera,height});
  return snapshot;
}

export function captureStreamingCamera(world, frame, width, height) {
  const snapshot = captureCamera(world, frame, width, height);
  const { camera } = snapshots.get(snapshot);
  const { eye, back } = snapshot.pose;
  return { snapshot, camera: { ...snapshot.pose, ortho: camera.ortho, tangent: camera.tangent, aspect: camera.aspect,
    near: camera.clipNear, far: camera.clipFar, pixelHeight: height, observer: eye.map((v, i) => v - back[i] * camera.setback) } };
}

export function makeCamera(world, frame, width, height) {
  if (frame.cameraSnapshot !== undefined) {
    const locked = snapshots.get(frame.cameraSnapshot);
    if (!locked) throw new TypeError('Use a camera snapshot from captureCamera');
    const {camera} = locked, aspect = width/height, scale = locked.height/height;
    if (aspect === camera.aspect && scale === 1) return camera;
    const projection = camera.projection.slice();
    projection[0] *= camera.aspect/aspect;
    return { ...camera,aspect,projection,footprint:camera.footprint*scale,shadowFootprint:camera.shadowFootprint*scale };
  }
  const staging = frame.cameraStaging ?? world.look?.cameraStaging;
  const sample = cameraLens.frame(world, frame, width, height, { orbit: staging?.orbit, impulse: cameraImpulses.frame });
  const { dist, distance, aspect, radius, ortho, tangent: tanFov, clipNear, clipFar: far, setback } = sample;
  const view = cameraLens.artView(sample, height, world.look?.stable, frame.stable);
  const eye = view === sample.view ? sample.pose.eye : cameraLens.fromView(view).eye;
  const viewHeight = dist * tanFov, near = Math.min(.4, clipNear), scale = 1 / tanFov;
  const projection = ortho
    ? new Float32Array([1 / (viewHeight * aspect), 0, 0, 0, 0, 1 / viewHeight, 0, 0,
      0, 0, -2 / (far - near), 0, 0, 0, -(far + near) / (far - near), 1])
    : new Float32Array([scale / aspect, 0, 0, 0, 0, scale, 0, 0, 0, 0,
      (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0]);
  const depthCenter = ortho ? distance : dist;
  return {
    view: Float32Array.from(view), projection, eye, aspect, ortho, radius, distance,
    lens: sample.lens, composition: frame.composition ?? sample.base.composition ?? [.5,.5], setback,
    tangent: ortho ? viewHeight : tanFov,
    footprint: dist * 2 * tanFov / height,
    shadowFootprint: 2 * viewHeight / height,
    clipNear,
    clipFar: far,
    depthRange: [depthCenter - radius, depthCenter + radius],
    ...(sample.motion && { cameraImpulse: sample.motion })
  };
}

export function cameraPose({ eye, view }) {
  return { eye: eye.slice(), right: [view[0], view[4], view[8]],
    up: [view[1], view[5], view[9]], back: [view[2], view[6], view[10]] };
}

export function withCameraPose(camera, pose, reflected = false) {
  // Validate a proper camera pose, then restore the handedness of the mirror.
  const checked = cameraLens.pose(reflected ? { ...pose, right: pose.right.map(x => -x) } : pose);
  const view = new Float32Array(cameraLens.matrix(checked));
  if (reflected) for (const column of [0, 4, 8, 12]) view[column] = -view[column];
  return { ...camera, eye: checked.eye, view };
}

const tmpNormal = new Float32Array(3);
const f32Views = new WeakMap();

function splatSource(data) {
  if (!(data instanceof Uint32Array)) return { data, packed: false, stride: 16, f32: data };
  let f32 = f32Views.get(data);
  if (!f32) {
    f32 = new Float32Array(data.buffer, data.byteOffset, data.length);
    f32Views.set(data, f32);
  }
  return { data, packed: true, stride: SPLAT_WORDS, f32 };
}

function placedDepth(row, i, project, f32) {
  const a = row.matrix, at = row.at;
  const x = f32[i], y = f32[i+1], z = f32[i+2], f = Math.fround;
  return f(project(f(a[0]*x + a[1]*y + a[2]*z + at[0]),
    f(a[3]*x + a[4]*y + a[5]*z + at[1]), f(a[6]*x + a[7]*y + a[8]*z + at[2])));
}

function depthBounds(row, view) {
  const a = row.matrix, at = row.at, { sortLo, sortHi } = row.asset;
  const x = view[2]*a[0] + view[6]*a[3] + view[10]*a[6];
  const y = view[2]*a[1] + view[6]*a[4] + view[10]*a[7];
  const z = view[2]*a[2] + view[6]*a[5] + view[10]*a[8];
  const mid = view[2]*at[0] + view[6]*at[1] + view[10]*at[2] + view[14];
  const largest = sortHi.reduce((sum,n,i)=>sum+Math.max(Math.abs(n),Math.abs(sortLo[i])),0);
  // Bound rounding in the three packed world coordinates and final sort depth.
  const slack = 1e-6 * (1+Math.abs(mid)+Math.abs(at[0])+Math.abs(at[1])+Math.abs(at[2])+largest*row.authored.scale);
  return [mid + Math.min(x*sortLo[0],x*sortHi[0]) + Math.min(y*sortLo[1],y*sortHi[1]) + Math.min(z*sortLo[2],z*sortHi[2]) - slack,
    mid + Math.max(x*sortLo[0],x*sortHi[0]) + Math.max(y*sortLo[1],y*sortHi[1]) + Math.max(z*sortLo[2],z*sortHi[2]) + slack];
}

function collectRowTransparent(cache, source, count, view, projection, splatScale, depth, chunkVisible, backfaces, rowStart, rowEnd, transVisible, styles, coverageStride, softMode, transCount = 0) {
  const { data, packed: isPacked, stride: dStride, f32 } = source;
  const transByRow = cache.transByRow;
  const v0 = view[0], v1 = view[1], v2 = view[2], v4 = view[4], v5 = view[5], v6 = view[6];
  const v8 = view[8], v9 = view[9], v10 = view[10], v12 = view[12], v13 = view[13], v14 = view[14];
  const px = projection[0], py = projection[5], margin = CULL_MARGIN;
  const reach = CULL_EXTENT_SIGMAS * splatScale, bounds = cache.bounds, radii = cache.radii;
  for (let row = rowStart; row < rowEnd; row++) {
    const sparseRow = transByRow?.[row];
    if (transByRow && !sparseRow) continue;
    for (let chunk = row * CHUNKS_PER_ROW, start = chunk * CHUNK, b = chunk * CHUNK_FIELDS, endRow = Math.min(start + TEXTURE_ROW, count); start < endRow; chunk++, b += CHUNK_FIELDS, start += CHUNK) {
      if (bounds[b + 4] < 0 || !bounds[b + 5]) continue;
      const cx = bounds[b], cy = bounds[b + 1], cz = bounds[b + 2], half = bounds[b + 3] + cache.margin, extent = reach * bounds[b + 4];
      const vx = v0*cx + v4*cy + v8*cz + v12, vy = v1*cx + v5*cy + v9*cz + v13, vz = v2*cx + v6*cy + v10*cz + v14;
      const far = margin * (half - vz), slack = half + extent;
      if (vz - slack > 0 || px * (Math.abs(vx) - slack) > far || py * (Math.abs(vy) - slack) > far || chunkVisible && !acceptsChunk(chunkVisible, bounds, b, reach, cache.margin, row)) {
        continue;
      }
      const end = Math.min(start + CHUNK, count);
      const inside = vz + half < 0 && px * (Math.abs(vx) + half) <= margin * (-vz - half) &&
        py * (Math.abs(vy) + half) <= margin * (-vz - half);
      if (transByRow) {
        const cLo = start - row * TEXTURE_ROW;
        const cHi = end - row * TEXTURE_ROW;
        const eye = backfaces?.eye;
        for (let t = 0; t < sparseRow.count; t++) {
          const code = sparseRow.meta[t];
          const local = code & 511;
          if (local < cLo || local >= cHi) continue;
          const x = sparseRow.xyz[t * 3], y = sparseRow.xyz[t * 3 + 1], z = sparseRow.xyz[t * 3 + 2];
          const depthZ = v2*x + v6*y + v10*z + v14;
          const baseRadius = decodeTransRadius(sparseRow.rad[t]);
          if (!inside) {
            const radius = reach * baseRadius + cache.margin;
            const edge = -depthZ * margin;
            if (depthZ > cache.margin || Math.abs((v0*x + v4*y + v8*z + v12) * px) > edge + radius * px ||
                Math.abs((v1*x + v5*y + v9*z + v13) * py) > edge + radius * py) continue;
          }
          if (eye && (code & 512)) {
            unpackOct22(code, tmpNormal);
            if (tmpNormal[0] * (eye[0] - x) + tmpNormal[1] * (eye[1] - y) + tmpNormal[2] * (eye[2] - z) < -splatScale * baseRadius) continue;
          }
          const i = row * TEXTURE_ROW + local;
          depth[i] = depthZ;
          transVisible[transCount++] = i;
        }
        continue;
      }
      for (let i = start, o = start * dStride; i < end; i++, o += dStride) {
        const alpha = isPacked ? decodeAlpha(data[o + 6], data[o + 7]) : data[o + 3];
        if (alpha <= 0) continue;
        const blend = isPacked ? (data[o + 7] & 255) < 255 : needsAlphaBlend(data[o + 11]);
        if (!(alpha < 1 || blend || styles && isSoftStyle(styles, i, coverageStride, softMode))) continue;
        const x = f32[o], y = f32[o + 1], z = f32[o + 2];
        const depthZ = v2*x + v6*y + v10*z + v14;
        const baseRadius = radii[i];
        if (!inside) {
          const radius = reach * baseRadius + cache.margin;
          const edge = -depthZ * margin;
          if (depthZ > cache.margin || Math.abs((v0*x + v4*y + v8*z + v12) * px) > edge + radius * px ||
              Math.abs((v1*x + v5*y + v9*z + v13) * py) > edge + radius * py) {
            continue;
          }
        }
        if (backfaces && facesAway(backfaces, i, x, y, z, splatScale * baseRadius)) continue;
        depth[i] = depthZ;
        transVisible[transCount++] = i;
      }
    }
  }
  return transCount;
}

function collectSpans(cache, source, count, view, projection, splatScale, depth, chunkVisible, backfaces, activeRows, activeRowCount, buffers, styles, coverageStride, softMode, frontRows, frontEnd, collected) {
  const { data, packed: isPacked, stride: dStride, f32 } = source;
  let spanCount = 0, spanSplatCount = 0, transCount = 0;
  let curStart = frontEnd > 0 ? 0 : -1, curEnd = frontEnd > 0 ? frontEnd : -1;
  if (frontEnd > 0) spanSplatCount = frontEnd;
  const v0 = view[0], v1 = view[1], v2 = view[2], v4 = view[4], v5 = view[5], v6 = view[6];
  const v8 = view[8], v9 = view[9], v10 = view[10], v12 = view[12], v13 = view[13], v14 = view[14];
  const px = projection[0], py = projection[5], margin = CULL_MARGIN;
  const reach = CULL_EXTENT_SIGMAS * splatScale, bounds = cache.bounds, radii = cache.radii, pages = cache.pages;
  const spans = buffers.spans;
  let transVisible = buffers.transVisible;
  for (let ri = 0; ri < activeRowCount; ri++) {
    const row = activeRows[ri];
    if (row < frontRows || ri > 0 && row === activeRows[ri - 1]) continue;
    const p = row * PAGE_FIELDS;
    if (pages[p + 7] < 0) continue;
    const pageClass = classifyPage(pages, p, view, px, py, reach, cache.margin);
    if (pageClass === PAGE_OUTSIDE || chunkVisible && !acceptsPage(chunkVisible, pages, p, reach, cache.margin, row)) continue;
    const pageInside = pageClass === PAGE_INSIDE;
    if (pageInside && pages[p + PAGE_KINDS] === PAGE_KINDS_OPAQUE) {
      const start = row * TEXTURE_ROW, end = Math.min(start + TEXTURE_ROW, count);
      if (start === curEnd) {
        curEnd = end;
      } else {
        if (curStart >= 0) {
          spans[spanCount * 2] = curStart;
          spans[spanCount * 2 + 1] = curEnd - curStart;
          spanCount++;
        }
        curStart = start;
        curEnd = end;
      }
      spanSplatCount += end - start;
      continue;
    }
    for (let chunk = row * CHUNKS_PER_ROW, start = chunk * CHUNK, b = chunk * CHUNK_FIELDS, rowEnd = Math.min(start + TEXTURE_ROW, count); start < rowEnd; chunk++, b += CHUNK_FIELDS, start += CHUNK) {
      if (bounds[b + 4] < 0) continue;
      const cx = bounds[b], cy = bounds[b + 1], cz = bounds[b + 2], half = bounds[b + 3] + cache.margin, extent = reach * bounds[b + 4];
      let vx = 0, vy = 0, vz = 0;
      if (!pageInside) {
        vx = v0*cx + v4*cy + v8*cz + v12; vy = v1*cx + v5*cy + v9*cz + v13; vz = v2*cx + v6*cy + v10*cz + v14;
        const far = margin * (half - vz), slack = half + extent;
        if (vz - slack > 0 || px * (Math.abs(vx) - slack) > far || py * (Math.abs(vy) - slack) > far) continue;
      }
      if (chunkVisible && !acceptsChunk(chunkVisible, bounds, b, reach, cache.margin, row)) continue;
      const end = Math.min(start + CHUNK, count);
      if (bounds[b + 6]) {
        if (start === curEnd) {
          curEnd = end;
        } else {
          if (curStart >= 0) {
            spans[spanCount * 2] = curStart;
            spans[spanCount * 2 + 1] = curEnd - curStart;
            spanCount++;
          }
          curStart = start;
          curEnd = end;
        }
        spanSplatCount += end - start;
      }
      if (bounds[b + 5]) {
        const inside = pageInside || vz + half < 0 && px * (Math.abs(vx) + half) <= margin * (-vz - half) &&
          py * (Math.abs(vy) + half) <= margin * (-vz - half);
        const sparseRow = cache.transByRow?.[row];
        if (cache.transByRow) {
          if (!sparseRow) continue;
          const cLo = start - row * TEXTURE_ROW;
          const cHi = end - row * TEXTURE_ROW;
          const eye = backfaces?.eye;
          for (let t = 0; t < sparseRow.count; t++) {
            const code = sparseRow.meta[t];
            const local = code & 511;
            if (local < cLo || local >= cHi) continue;
            const x = sparseRow.xyz[t * 3], y = sparseRow.xyz[t * 3 + 1], z = sparseRow.xyz[t * 3 + 2];
            const depthZ = v2*x + v6*y + v10*z + v14;
            const baseRadius = decodeTransRadius(sparseRow.rad[t]);
            if (!inside) {
              const radius = reach * baseRadius + cache.margin;
              const edge = -depthZ * margin;
              if (depthZ > cache.margin || Math.abs((v0*x + v4*y + v8*z + v12) * px) > edge + radius * px ||
                  Math.abs((v1*x + v5*y + v9*z + v13) * py) > edge + radius * py) continue;
            }
            if (eye && (code & 512)) {
              unpackOct22(code, tmpNormal);
              if (tmpNormal[0] * (eye[0] - x) + tmpNormal[1] * (eye[1] - y) + tmpNormal[2] * (eye[2] - z) < -splatScale * baseRadius) continue;
            }
            const i = row * TEXTURE_ROW + local;
            depth[i] = depthZ;
            if (transCount >= transVisible.length) transVisible = grownCopy(buffers, 'transVisible', Int32Array, transCount + 1);
            transVisible[transCount++] = i;
          }
          continue;
        }
        for (let i = start, o = start * dStride; i < end; i++, o += dStride) {
          const alpha = isPacked ? decodeAlpha(data[o + 6], data[o + 7]) : data[o + 3];
          if (alpha <= 0) continue;
          const blend = isPacked ? (data[o + 7] & 255) < 255 : needsAlphaBlend(data[o + 11]);
          if (!(alpha < 1 || blend || styles && isSoftStyle(styles, i, coverageStride, softMode))) continue;
          const x = f32[o], y = f32[o + 1], z = f32[o + 2];
          const depthZ = v2*x + v6*y + v10*z + v14;
          const baseRadius = radii[i];
          if (!inside) {
            const radius = reach * baseRadius + cache.margin;
            const edge = -depthZ * margin;
            if (depthZ > cache.margin || Math.abs((v0*x + v4*y + v8*z + v12) * px) > edge + radius * px ||
                Math.abs((v1*x + v5*y + v9*z + v13) * py) > edge + radius * py) {
              continue;
            }
          }
          if (backfaces && facesAway(backfaces, i, x, y, z, splatScale * baseRadius)) continue;
          depth[i] = depthZ;
          if (transCount >= transVisible.length) transVisible = grownCopy(buffers, 'transVisible', Int32Array, transCount + 1);
          transVisible[transCount++] = i;
        }
      }
    }
  }
  if (curStart >= 0) {
    spans[spanCount * 2] = curStart;
    spans[spanCount * 2 + 1] = curEnd - curStart;
    spanCount++;
  }
  collected.spanCount = spanCount;
  collected.spanSplatCount = spanSplatCount;
  collected.transCount = transCount;
}

function facesAway({ normals, packed, stride, eye }, i, x, y, z, size) {
  if (packed) {
    const base = i * SPLAT_WORDS;
    decodeNormal(packed[base + 3], packed[base + 4], packed[base + 7], tmpNormal);
    return tmpNormal[0] * (eye[0] - x) + tmpNormal[1] * (eye[1] - y) + tmpNormal[2] * (eye[2] - z) < -size;
  }
  const n = i * stride;
  return normals[n] * (eye[0] - x) + normals[n + 1] * (eye[1] - y) + normals[n + 2] * (eye[2] - z) < -size;
}

function projectCulled(cache, source, count, view, projection, splatScale, depth, visible, chunkVisible, backfaces, activeRows, activeRowCount) {
  const { data, packed: isPacked, stride: dStride, f32 } = source;
  let visibleCount = 0;
  const v0 = view[0], v1 = view[1], v2 = view[2], v4 = view[4], v5 = view[5], v6 = view[6];
  const v8 = view[8], v9 = view[9], v10 = view[10], v12 = view[12], v13 = view[13], v14 = view[14];
  const px = projection[0], py = projection[5], margin = CULL_MARGIN;
  const reach = CULL_EXTENT_SIGMAS * splatScale, bounds = cache.bounds, radii = cache.radii;
  for (let ri = 0; ri < activeRowCount; ri++) {
    const row = activeRows[ri];
    for (let chunk = row * CHUNKS_PER_ROW, start = chunk * CHUNK, b = chunk * CHUNK_FIELDS, rowEnd = Math.min(start + TEXTURE_ROW, count); start < rowEnd; chunk++, b += CHUNK_FIELDS, start += CHUNK) {
    const end = Math.min(start + CHUNK, count);
    if (bounds[b + 4] < 0) {
      depth.fill(NaN, start, end);
      continue;
    }
    const cx = bounds[b], cy = bounds[b + 1], cz = bounds[b + 2], half = bounds[b + 3] + cache.margin, extent = reach * bounds[b + 4];
    const vx = v0*cx + v4*cy + v8*cz + v12, vy = v1*cx + v5*cy + v9*cz + v13, vz = v2*cx + v6*cy + v10*cz + v14;
    const far = margin * (half - vz), slack = half + extent;
    if (vz - slack > 0 || px * (Math.abs(vx) - slack) > far || py * (Math.abs(vy) - slack) > far || chunkVisible && !acceptsChunk(chunkVisible, bounds, b, reach, cache.margin, row)) {
      depth.fill(NaN, start, end);
      continue;
    }
    const inside = vz + half < 0 && px * (Math.abs(vx) + half) <= margin * (-vz - half) &&
      py * (Math.abs(vy) + half) <= margin * (-vz - half);
    for (let i = start, o = start * dStride; i < end; i++, o += dStride) {
      const alpha = isPacked ? decodeAlpha(data[o + 6], data[o + 7]) : data[o + 3];
      if (alpha <= 0) {
        depth[i] = NaN;
        continue;
      }
      const x = f32[o], y = f32[o + 1], z = f32[o + 2];
      const depthZ = v2*x + v6*y + v10*z + v14;
      const baseRadius = radii[i];
      if (!inside) {
        const radius = reach * baseRadius + cache.margin;
        const edge = -depthZ * margin;
        if (depthZ > cache.margin || Math.abs((v0*x + v4*y + v8*z + v12) * px) > edge + radius * px ||
            Math.abs((v1*x + v5*y + v9*z + v13) * py) > edge + radius * py) {
          depth[i] = NaN;
          continue;
        }
      }
      if (backfaces && facesAway(backfaces, i, x, y, z, splatScale * baseRadius)) {
        depth[i] = NaN;
        continue;
      }
      depth[i] = depthZ;
      visible[visibleCount++] = i;
    }
  }
  }
  return visibleCount;
}

function fillInstanceTable({ instanceSource, instanceRef }, instances, count) {
  let n = 0;
  for (const row of instances)
    for (let m = 0; m < row.asset.count; m++, n++) {
      instanceSource[n] = count + row.start + m;
      instanceRef[n] = row.index + 1;
    }
}

const emptyOrder = new Int32Array(0);
const emptyInstances = [];

const kindsByData = new WeakMap();

// A prototype's splats never change, so they are told apart once and not on every frame.
function splatKinds({ data, count, materialPixelStyles: styles }, coverageStride, softMode) {
  const known = kindsByData.get(data);
  if (known?.coverageStride === coverageStride && known.softMode === softMode) return known;
  const { packed, stride } = splatSource(data);
  const live = [], opaque = [], soft = [];
  for (let m = 0, o = 0; m < count; m++, o += stride) {
    const alpha = packed ? decodeAlpha(data[o + 6], data[o + 7]) : data[o + 3];
    if (alpha <= 0) continue;
    const blend = packed ? (data[o + 7] & 255) < 255 : needsAlphaBlend(data[o + 11]);
    const isSoft = alpha < 1 || blend || styles && isSoftStyle(styles, m, coverageStride, softMode);
    live.push(m);
    (isSoft ? soft : opaque).push(m);
  }
  const kinds = { coverageStride, softMode, live: Int32Array.from(live), opaque: Int32Array.from(opaque), soft: Int32Array.from(soft) };
  kindsByData.set(data, kinds);
  return kinds;
}

// Its own function because the engine never fully optimizes a loop inside the large sort.
function appendInstance(order, count, splats, base, ref) {
  const { length } = splats;
  for (let k = 0, j = count * 2; k < length; k++, j += 2) {
    order[j] = base + splats[k];
    order[j + 1] = ref;
  }
  return count + length;
}

function instancedSplats(instances) {
  let total = 0;
  if (instances) for (let r = 0; r < instances.length; r++) total += instances[r].asset.count;
  return total;
}

function revive(depth, visible, visibleCount, i) {
  if (depth[i] !== depth[i]) visible[visibleCount++] = i;
  return visibleCount;
}

function radixOrder({ depth, visible, keys, byLow, lowKeys, order, counts, instanceSource, instanceRef },
    items, count, min, scale, rasterRows, stride, start = 0, srcVisible = visible, dstOrder = order, dstDepth = null) {
  counts.fill(0);
  // Keep even hidden rows in the depth range so that the quantized tie order
  // of visible rows matches the draw that discards those rows in the shader.
  let kept = 0;
  for (let k = 0; k < items; k++) {
    const i = srcVisible[k];
    if (rasterRows && rasterRows[i * 16 + 3] <= 0) continue;
    const key = (depth[i] - min) * scale | 0;
    keys[kept] = key;
    srcVisible[kept++] = i;
    counts[key & 255]++;
    counts[256 + (key >> 8)]++;
  }
  for (let digit = 0, next = 0; digit < 512; digit++) {
    if (digit === 256) next = 0;
    const size = counts[digit];
    counts[digit] = next;
    next += size;
  }
  for (let k = 0; k < kept; k++) {
    const at = counts[keys[k] & 255]++;
    byLow[at] = srcVisible[k];
    lowKeys[at] = keys[k];
  }
  for (let k = 0; k < kept; k++) {
    const i = byLow[k], at = start + counts[256 + (lowKeys[k] >> 8)]++, j = at * stride;
    if (dstDepth) dstDepth[at] = min + lowKeys[k] / scale;
    if (stride === 1) dstOrder[j] = i;
    else if (i < count) { dstOrder[j] = i; dstOrder[j + 1] = 0; }
    else { dstOrder[j] = instanceSource[i - count]; dstOrder[j + 1] = instanceRef[i - count]; }
  }
  return kept;
}

const GROWTH = 1.25;

function grown(buffers, name, Type, size) {
  const cur = buffers[name];
  if (!cur || cur.length < size) buffers[name] = new Type(Math.max(size, cur ? Math.ceil(cur.length * GROWTH) : 1024));
  return buffers[name];
}

function grownCopy(buffers, name, Type, size) {
  const cur = buffers[name];
  if (!cur || cur.length < size) {
    const next = new Type(Math.max(size, cur ? Math.ceil(cur.length * GROWTH) : 1024));
    if (cur) next.set(cur);
    buffers[name] = next;
  }
  return buffers[name];
}

function sortSet(buffers, items, src, count, worldBack, stride, dstOrder, dstDepth = null) {
  if (!items) return 0;
  grown(buffers, 'keys', Uint16Array, items);
  grown(buffers, 'byLow', Int32Array, items);
  grown(buffers, 'lowKeys', Uint16Array, items);
  const depth = buffers.depth;
  let min = Infinity, max = -Infinity;
  for (let k = 0; k < items; k++) {
    const z = depth[src[k]];
    if (z < min) min = z;
    if (z > max) max = z;
  }
  if (min === Infinity) min = max = 0;
  for (const i of worldBack ?? emptyOrder) if (i < count) depth[i] = min;
  return radixOrder(buffers, items, count, min, 65535 / (max - min || 1), null, stride, 0, src, dstOrder, dstDepth);
}

function copyEntries(src, from, to, dst, at, stride) {
  for (let k = from * stride, end = to * stride; k < end; k++) dst[at++] = src[k];
  return at;
}

function mergeByDepth(a, aDepth, aCount, b, bDepth, bCount, dst, stride) {
  let i = 0, j = 0, at = 0;
  while (i < aCount && j < bCount) {
    if (bDepth[j] < aDepth[i]) at = copyEntries(b, j, ++j, dst, at, stride);
    else at = copyEntries(a, i, ++i, dst, at, stride);
  }
  at = copyEntries(a, i, aCount, dst, at, stride);
  return copyEntries(b, j, bCount, dst, at, stride) / stride;
}

function sortStaticTransparent(buffers, cache, staticCount, frontTransCount, count, worldBack, stride) {
  const staticOrder = grown(buffers, 'staticOrder', Int32Array, staticCount * stride);
  const staticDepth = grown(buffers, 'staticDepth', Float32Array, staticCount);
  const frontOrder = grown(buffers, 'frontOrder', Int32Array, frontTransCount * stride);
  cache.staticKept = sortSet(buffers, staticCount, buffers.transVisible, count, worldBack, stride, staticOrder, staticDepth);
  cache.frontKept = sortSet(buffers, frontTransCount, cache.frontTrans, count, null, stride, frontOrder);
}

function composeTransparent(buffers, staticOrder, staticDepth, staticKept, dynamicCount, frontKept, count, worldBack, stride) {
  const dynamicOrder = grown(buffers, 'dynamicOrder', Int32Array, dynamicCount * stride);
  const dynamicDepth = grown(buffers, 'dynamicDepth', Float32Array, dynamicCount);
  const transOrder = grown(buffers, 'transOrder', Int32Array, (staticKept + dynamicCount + frontKept) * stride);
  const dynamicKept = sortSet(buffers, dynamicCount, buffers.dynamicVisible, count, worldBack, stride, dynamicOrder, dynamicDepth);
  const merged = mergeByDepth(staticOrder, staticDepth, staticKept, dynamicOrder, dynamicDepth, dynamicKept, transOrder, stride);
  return copyEntries(buffers.frontOrder, 0, frontKept, transOrder, merged * stride, stride) / stride;
}

export function createDepthSorter() {
  const buffers = { counts: new Uint32Array(512), activeRows: new Int32Array(0) }, chunkCache = createPageBounds({ radii: true });
  const collected = { spanCount: 0, spanSplatCount: 0, transCount: 0 };
  const backfaces = { normals: null, packed: null, stride: 3, eye: null };
  const lens = { view: null, eye: null };
  const viewDepth = (x, y, z) => { const v = lens.view; return v[2]*x + v[6]*y + v[10]*z + v[14]; };
  const eyeDistance = (x, y, z) => { const e = lens.eye; return -((x-e[0])**2 + (y-e[1])**2 + (z-e[2])**2); };
  function backfacesFor(metadata, eye, data) {
    if (data instanceof Uint32Array) {
      if (!eye) return undefined;
      backfaces.normals = null; backfaces.packed = data; backfaces.stride = SPLAT_WORDS; backfaces.eye = eye;
      return backfaces;
    }
    const normals = metadata?.normals ?? metadata?.normals4;
    if (!normals) return undefined;
    backfaces.normals = normals; backfaces.packed = null; backfaces.stride = metadata.normals ? 3 : 4; backfaces.eye = eye;
    return backfaces;
  }
  const activeRowsCache = { world: null, livePages: null, version: -1, count: 0, frontRows: 0, activeRowCount: 0 };
  const temporal = { valid: false, view: new Float32Array(16), data: null, count: 0, stride: 1, splatScale: 1, cullBackfaces: false, surfaceAccum: false, gpuCull: false, px: 0, py: 0, styles: null, coverageStride: 4, softMode: 2, front: 0, back: null, normals: null, kept: 0, transKept: 0, spanCount: 0 };
  const staticCull = {
    valid: false, view: new Float32Array(16), data: null, count: 0, stride: 1,
    livePages: null, livePagesVersion: undefined, fogReach: undefined, chunkVisible: null,
    splatScale: 1, cullBackfaces: false, px: 0, py: 0,
    styles: null, coverageStride: 4, softMode: 2, front: 0, back: null, normals: null,
    spanCount: 0, spanSplatCount: 0, staticWorldKept: 0,
  };
  const dynamicCache = { valid: false, data: null, count: 0, stride: 1, frontRows: 0, styles: null, coverageStride: 4, softMode: 2, normals: null, staticKept: 0, frontKept: 0, frontTrans: new Int32Array(0) };
  function viewClose(a, b) {
    for (let i = 0; i < 16; i++) if (Math.abs(a[i] - b[i]) > 1e-4) return false;
    return true;
  }
  function updateDynamic(world, view, projection, splatScale, dynamicChangedRows, chunkVisible, eye, coverageStride = 4, softMode = 2) {
    const styles = world.materialPixelStyles ?? null;
    const normals = (eye ? (world.renderMetadata?.normals ?? world.renderMetadata?.normals4) : null) ?? null;
    if (!dynamicCache.valid || dynamicCache.data !== world.data || dynamicCache.count !== world.count || !world.livePages
      || dynamicCache.styles !== styles || dynamicCache.coverageStride !== coverageStride
      || dynamicCache.softMode !== softMode || dynamicCache.normals !== normals) return false;
    const { frontRows, stride } = dynamicCache;
    for (let i = 0; i < dynamicChangedRows.length; i++) if (dynamicChangedRows[i] >= frontRows) return false;
    const { data, count } = world;
    if (chunkCache.transByRow) {
      for (const row of dynamicChangedRows) {
        const slice = data.subarray(row * TEXTURE_ROW * SPLAT_WORDS, (row + 1) * TEXTURE_ROW * SPLAT_WORDS);
        refreshRowFromPage(chunkCache, slice, row, styles, coverageStride, softMode);
      }
    } else {
      const chunks = Math.ceil(count / CHUNK);
      for (const row of dynamicChangedRows) refreshRow(chunkCache, data, row, chunks, styles, coverageStride, softMode);
    }
    const dynamicVisible = grown(buffers, 'dynamicVisible', Int32Array, Math.min(frontRows * TEXTURE_ROW, count));
    const dynamicCount = collectRowTransparent(chunkCache, splatSource(data), count, view, projection, splatScale, buffers.depth, chunkVisible,
      backfacesFor(eye && world.renderMetadata, eye, data), 0, frontRows, dynamicVisible, styles, coverageStride, softMode);
    const transKept = composeTransparent(buffers, buffers.staticWorldOrder, buffers.staticWorldDepth, dynamicCache.staticKept, dynamicCount, dynamicCache.frontKept, count, world.back, stride);
    sort.transparentOrder = transKept ? buffers.transOrder.subarray(0, transKept * stride) : emptyOrder;
    if (temporal.valid) temporal.transKept = transKept;
    return true;
  }
  function sort(world, view, time, instances, placements, stabilize, rainClocks = [time,time], rainWind = [0,0], eye, rasterRows, projection, splatScale = 1, changedRows, chunkVisible, cullBackfaces, surfaceAccum = false, coverageStride = 4, softMode = 2, allowGpuCull = false, dynamicChangedRows) {
    const { count, data } = world;
    const stride = instances ? 2 : 1;
    const accum = Boolean(surfaceAccum) && !stabilize;
    const culling = projection && !stabilize && projection[15] === 0 && !(eye && world.gaussianSort === 'cameraDistance');
    const gpuCull = accum && Boolean(allowGpuCull) && culling && !(world.moving && world.moving.length) && !world.anim?.bones && (!rasterRows || rasterRows === data);
    if (!gpuCull || !accum || !changedRows || changedRows.length > 0) staticCull.valid = false;
    const styles = world.materialPixelStyles ?? null;
    const front = world.front ?? 0;
    const back = world.back ?? null;
    const normals = (cullBackfaces && eye ? (world.renderMetadata?.normals ?? world.renderMetadata?.normals4) : null) ?? null;
    const hasDynamic = Boolean(dynamicChangedRows?.length);
    const { livePages, livePagesVersion } = world;
    const fogReach = world.fog?.range?.[1];
    const sameFogReach = (a, b) => a === b || (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 0.5);
    const canReuse = (!livePages || livePagesVersion !== undefined) && !stabilize && !rasterRows && changedRows?.length === 0 && !(instances && instances.length)
      && !(world.moving && world.moving.length) && !world.anim?.bones;
    const px = projection ? projection[0] : 0, py = projection ? projection[5] : 0;
    if (canReuse && temporal.valid && temporal.data === data && temporal.count === count && temporal.stride === stride
      && temporal.livePages === livePages && temporal.livePagesVersion === livePagesVersion
      && sameFogReach(temporal.fogReach, fogReach) && temporal.chunkVisible === chunkVisible
      && temporal.splatScale === splatScale && temporal.cullBackfaces === Boolean(cullBackfaces)
      && temporal.surfaceAccum === accum && temporal.gpuCull === gpuCull && temporal.px === px && temporal.py === py
      && temporal.styles === styles && temporal.coverageStride === coverageStride && temporal.softMode === softMode
      && temporal.front === front && temporal.back === back && temporal.normals === normals && viewClose(view, temporal.view)
      && (!hasDynamic || gpuCull && updateDynamic(world, view, projection, splatScale, dynamicChangedRows, chunkVisible, cullBackfaces ? eye : undefined, coverageStride, softMode))) {
      const { order, transOrder, spans } = buffers, kept = temporal.kept, transKept = temporal.transKept;
      sort.gpuCull = gpuCull;
      sort.staticSpans = gpuCull && temporal.spanCount ? spans.subarray(0, temporal.spanCount * 2) : emptyOrder;
      sort.transparentOrder = accum && transKept ? transOrder.subarray(0, transKept * stride) : emptyOrder;
      return order.length === kept * stride ? order : order.subarray(0, kept * stride);
    }
    if (canReuse) Object.assign(temporal, { livePages, livePagesVersion, fogReach, chunkVisible });
    const total = count + instancedSplats(instances);
    const frontEnd = livePages ? Math.min(front, count) : count;
    let activeCount = frontEnd + total - count;
    if (livePages) {
      for (let p = 0; p < livePages.length; p++) {
        const from = livePages[p] * TEXTURE_ROW;
        if (from < count) activeCount += Math.min(TEXTURE_ROW, count - from);
      }
    }
    const instanceCount = total - count;
    const depth = grown(buffers, 'depth', Float32Array, total);
    grown(buffers, 'instanceSource', Int32Array, instanceCount);
    grown(buffers, 'instanceRef', Int32Array, instanceCount);
    let visible = buffers.visible;
    let order;
    if (gpuCull) {
      order = grown(buffers, 'order', Int32Array, instanceCount * stride);
    } else {
      grown(buffers, 'keys', Uint16Array, activeCount);
      visible = grown(buffers, 'visible', Int32Array, activeCount);
      grown(buffers, 'byLow', Int32Array, activeCount);
      grown(buffers, 'lowKeys', Uint16Array, activeCount);
      order = grown(buffers, 'order', Int32Array, activeCount * stride);
    }
    const m2 = view[2], m6 = view[6], m10 = view[10], m14 = view[14];
    lens.view = view; lens.eye = eye;
    const project = eye && world.gaussianSort === 'cameraDistance' ? eyeDistance : viewDepth;
    let visibleCount = 0, spanCount = 0, gpuTransCount = 0, staticWorldKept = 0;
    const canStaticCull = gpuCull && (!livePages || livePagesVersion !== undefined) && !stabilize && !rasterRows && changedRows?.length === 0;
    let dynamicInFront = true;
    if (canStaticCull && hasDynamic) {
      const frontRows = livePages ? Math.ceil(frontEnd / TEXTURE_ROW) : 0;
      for (let i = 0; i < dynamicChangedRows.length; i++) if (dynamicChangedRows[i] >= frontRows) { dynamicInFront = false; break; }
    }
    const staticCullHit = canStaticCull && dynamicInFront && staticCull.valid
      && staticCull.data === data && staticCull.count === count && staticCull.stride === stride
      && staticCull.livePages === livePages && staticCull.livePagesVersion === livePagesVersion
      && sameFogReach(staticCull.fogReach, fogReach) && staticCull.chunkVisible === chunkVisible
      && staticCull.splatScale === splatScale && staticCull.cullBackfaces === Boolean(cullBackfaces)
      && staticCull.px === px && staticCull.py === py
      && staticCull.styles === styles && staticCull.coverageStride === coverageStride && staticCull.softMode === softMode
      && staticCull.front === front && staticCull.back === back && staticCull.normals === normals && viewClose(view, staticCull.view);
    if (!culling) {
      for (let i = 0; i < frontEnd; i++) visible[visibleCount++] = i;
      if (livePages) {
        for (let p = 0; p < livePages.length; p++) {
          const from = livePages[p] * TEXTURE_ROW, to = Math.min(from + TEXTURE_ROW, count);
          for (let i = from; i < to; i++) visible[visibleCount++] = i;
        }
      }
    }
    const source = splatSource(data);
    const { packed: isPacked, stride: dStride, f32 } = source;
    if (eye && world.gaussianSort === 'cameraDistance') {
      for (let i = 0, o = 0; i < frontEnd; i++, o += dStride) depth[i] = project(f32[o], f32[o + 1], f32[o + 2]);
      if (livePages) {
        for (let p = 0; p < livePages.length; p++) {
          const from = livePages[p] * TEXTURE_ROW, to = Math.min(from + TEXTURE_ROW, count);
          for (let i = from, o = from * dStride; i < to; i++, o += dStride) depth[i] = project(f32[o], f32[o + 1], f32[o + 2]);
        }
      }
    } else if (!culling) {
      for (let i = 0, o = 0; i < frontEnd; i++, o += dStride) depth[i] = m2*f32[o] + m6*f32[o + 1] + m10*f32[o + 2] + m14;
      if (livePages) {
        for (let p = 0; p < livePages.length; p++) {
          const from = livePages[p] * TEXTURE_ROW, to = Math.min(from + TEXTURE_ROW, count);
          for (let i = from, o = from * dStride; i < to; i++, o += dStride) depth[i] = m2*f32[o] + m6*f32[o + 1] + m10*f32[o + 2] + m14;
        }
      }
    } else if (staticCullHit) {
      if (hasDynamic) {
        if (chunkCache.transByRow) {
          for (const row of dynamicChangedRows) {
            const slice = data.subarray(row * TEXTURE_ROW * SPLAT_WORDS, (row + 1) * TEXTURE_ROW * SPLAT_WORDS);
            refreshRowFromPage(chunkCache, slice, row, styles, coverageStride, softMode);
          }
        } else {
          const chunks = Math.ceil(count / CHUNK);
          for (const row of dynamicChangedRows) refreshRow(chunkCache, data, row, chunks, styles, coverageStride, softMode);
        }
      }
      spanCount = staticCull.spanCount;
      sort.visibleCount = staticCull.spanSplatCount;
      staticWorldKept = staticCull.staticWorldKept;
    } else {
      const frontRows = Math.ceil(frontEnd / TEXTURE_ROW);
      let activeRows = buffers.activeRows;
      let activeRowCount;
      const reuseActiveRows = livePages && livePagesVersion !== undefined && activeRowsCache.world === world
        && activeRowsCache.livePages === livePages && activeRowsCache.version === livePagesVersion
        && activeRowsCache.count === count && activeRowsCache.frontRows === frontRows;
      if (reuseActiveRows) {
        activeRowCount = activeRowsCache.activeRowCount;
      } else {
        const neededRows = livePages ? frontRows + livePages.length : frontRows;
        activeRows = grown(buffers, 'activeRows', Int32Array, neededRows);
        activeRowCount = 0;
        for (let row = 0; row < frontRows; row++) activeRows[activeRowCount++] = row;
        if (livePages) {
          for (let p = 0; p < livePages.length; p++) {
            const row = livePages[p];
            if (row * TEXTURE_ROW < count) activeRows[activeRowCount++] = row;
          }
          if (activeRowCount > 1) activeRows.subarray(0, activeRowCount).sort();
        }
        activeRowsCache.world = livePages && livePagesVersion !== undefined ? world : null;
        activeRowsCache.livePages = livePages ?? null;
        activeRowsCache.version = livePagesVersion ?? -1;
        activeRowsCache.count = count;
        activeRowsCache.frontRows = frontRows;
        activeRowsCache.activeRowCount = activeRowCount;
      }
      if (!world.readPage) {
        chunkCache.transByRow = null;
        chunkCache.refresh(data, count, changedRows, activeRows, activeRowCount, styles, coverageStride, softMode, dynamicChangedRows, !reuseActiveRows);
      }
      const metadata = cullBackfaces && eye && world.renderMetadata;
      if (gpuCull) {
        const maxSpans = activeRowCount * CHUNKS_PER_ROW + 1;
        grown(buffers, 'spans', Int32Array, maxSpans * 2);
        grown(buffers, 'transVisible', Int32Array, Math.max(4096, instanceCount));
        collectSpans(chunkCache, source, count, view, projection, splatScale, depth, chunkVisible,
          backfacesFor(metadata, eye, data), activeRows, activeRowCount, buffers, styles, coverageStride, softMode,
          livePages ? frontRows : 0, livePages ? frontEnd : 0, collected);
        spanCount = collected.spanCount;
        gpuTransCount = collected.transCount;
        sort.visibleCount = collected.spanSplatCount + gpuTransCount;
        const staticWorldOrder = grown(buffers, 'staticWorldOrder', Int32Array, gpuTransCount * stride);
        const staticWorldDepth = grown(buffers, 'staticWorldDepth', Float32Array, gpuTransCount);
        staticWorldKept = sortSet(buffers, gpuTransCount, buffers.transVisible, count, world.back, stride, staticWorldOrder, staticWorldDepth);
        if (canStaticCull) {
          staticCull.valid = true; staticCull.view.set(view); staticCull.data = data; staticCull.count = count;
          staticCull.stride = stride; staticCull.livePages = livePages; staticCull.livePagesVersion = livePagesVersion;
          staticCull.fogReach = fogReach; staticCull.chunkVisible = chunkVisible; staticCull.splatScale = splatScale;
          staticCull.cullBackfaces = Boolean(cullBackfaces); staticCull.px = px; staticCull.py = py;
          staticCull.styles = styles; staticCull.coverageStride = coverageStride; staticCull.softMode = softMode;
          staticCull.front = front; staticCull.back = back; staticCull.normals = normals;
          staticCull.spanCount = spanCount; staticCull.spanSplatCount = collected.spanSplatCount + gpuTransCount;
          staticCull.staticWorldKept = staticWorldKept;
        } else staticCull.valid = false;
      } else {
        visibleCount = projectCulled(chunkCache, source, count, view, projection, splatScale, depth, visible, chunkVisible,
          backfacesFor(metadata, eye, data), activeRows, activeRowCount);
        sort.visibleCount = visibleCount;
      }
    }
    if (!isPacked) for (const i of world.moving ?? emptyOrder) {
      if (i >= count) continue;
      if (culling) visibleCount = revive(depth, visible, visibleCount, i);
      const o = i * 16, kind = (data[o + 11] | 0) & 15;
      const phase = data[o + 12], speed = data[o + 13], range = data[o + 14];
      let x = data[o], y = data[o + 1], z = data[o + 2];
      if (kind === 2 || kind === 3) {
        const clock = kind === 2 ? rainClocks[(Math.round(data[o + 11]) & 8192) ? 1 : 0] : time;
        const f = clock * speed / range + phase;
        const flight = (f - Math.floor(f)) * range;
        y += kind === 2 ? -flight : flight;
        if (kind === 2) {
          x += rainWind[0] * flight / Math.max(speed, .00001);
          z += rainWind[1] * flight / Math.max(speed, .00001);
        }
      } else if (kind === 5) {
        const theta = time * speed, c = Math.cos(theta), s = Math.sin(theta);
        const nx = c * x + s * z;
        z = -s * x + c * z;
        x = nx;
      } else y += Math.sin(time * speed + phase) * range;
      depth[i] = project(x, y, z);
    }
    const bones = world.anim?.bones;
    if (bones) for (const i of world.anim.boned ?? emptyOrder) {
      if (i >= count) continue;
      if (culling) visibleCount = revive(depth, visible, visibleCount, i);
      const o = i * 16, x = data[o], y = data[o + 1], z = data[o + 2];
      const weight = data[o + 14], primary = data[o + 12] * 12, secondary = data[o + 13] * 12;
      const axis = (b, a) => bones[b + a * 3] * x + bones[b + a * 3 + 1] * y +
        bones[b + a * 3 + 2] * z + bones[b + 9 + a];
      const position = a => {
        const p = axis(primary, a);
        return weight > 0 ? p + (axis(secondary, a) - p) * weight : p;
      };
      depth[i] = project(position(0), position(1), position(2));
    }
    let nextInstance = count;
    if (accum) {
      const { instanceSource, instanceRef } = buffers;
      let opaqueCount = 0, transCount = 0, frontTransCount = 0, instNonFrontTransCount = 0;
      let transVisible;
      if (!gpuCull) {
        transVisible = grown(buffers, 'transVisible', Int32Array, activeCount);
        for (let k = 0; k < visibleCount; k++) {
          const i = visible[k];
          if (rasterRows && (rasterRows instanceof Uint32Array ? decodeAlpha(rasterRows[i * SPLAT_WORDS + 6], rasterRows[i * SPLAT_WORDS + 7]) : rasterRows[i * 16 + 3]) <= 0) continue;
          const o = i * dStride;
          const alpha = isPacked ? decodeAlpha(data[o + 6], data[o + 7]) : data[o + 3];
          if (alpha <= 0) continue;
          const blend = isPacked ? (data[o + 7] & 255) < 255 : needsAlphaBlend(data[o + 11]);
          if (alpha < 1 || blend || styles && isSoftStyle(styles, i, coverageStride, softMode)) {
            transVisible[transCount++] = i;
          } else if (stride === 1) {
            order[opaqueCount++] = i;
          } else {
            const j = opaqueCount++ * 2;
            order[j] = i;
            order[j + 1] = 0;
          }
        }
      }
      for (const row of instances ?? emptyInstances) {
        const ref = row.index + 1, base = count + row.start, isFront = Boolean(row.authored.front);
        const { live, opaque, soft } = splatKinds(row.asset, coverageStride, softMode);
        const isOpaqueRow = row.authored.opacity >= 1;
        const rowSource = splatSource(row.asset.data);
        const blended = isOpaqueRow ? soft : live, solid = isOpaqueRow ? opaque : emptyOrder;
        for (let k = 0; k < blended.length; k++) {
          const m = blended[k], at = nextInstance + m;
          depth[at] = placedDepth(row, m * rowSource.stride, project, rowSource.f32);
          instanceSource[at - count] = base + m;
          instanceRef[at - count] = ref;
          if (isFront) {
            if (dynamicCache.frontTrans.length <= frontTransCount) {
              const next = new Int32Array(Math.max(64, frontTransCount * 2));
              next.set(dynamicCache.frontTrans);
              dynamicCache.frontTrans = next;
            }
            dynamicCache.frontTrans[frontTransCount++] = at;
          } else if (gpuCull) {
            const dynamicVisible = grownCopy(buffers, 'dynamicVisible', Int32Array, instNonFrontTransCount + 1);
            dynamicVisible[instNonFrontTransCount++] = at;
          } else transVisible[transCount++] = at;
        }
        opaqueCount = appendInstance(order, opaqueCount, solid, base, ref);
        nextInstance += row.asset.count;
      }
      const dynFrontRows = gpuCull && livePages ? Math.ceil(frontEnd / TEXTURE_ROW) : 0;
      let transKept;
      if (gpuCull) {
        const frontOrder = grown(buffers, 'frontOrder', Int32Array, frontTransCount * stride);
        const frontKept = sortSet(buffers, frontTransCount, dynamicCache.frontTrans, count, null, stride, frontOrder);
        let dynamicCount = instNonFrontTransCount;
        if (dynFrontRows > 0) {
          const dynamicCapacity = instNonFrontTransCount + Math.min(dynFrontRows * TEXTURE_ROW, count);
          const dynamicVisible = grownCopy(buffers, 'dynamicVisible', Int32Array, dynamicCapacity);
          const metadata = cullBackfaces && eye && world.renderMetadata;
          dynamicCount = collectRowTransparent(chunkCache, source, count, view, projection, splatScale, depth, chunkVisible,
            backfacesFor(metadata, eye, data), 0, dynFrontRows, dynamicVisible, styles, coverageStride, softMode, instNonFrontTransCount);
          sort.visibleCount += dynamicCount - instNonFrontTransCount;
        }
        transKept = composeTransparent(buffers, buffers.staticWorldOrder, buffers.staticWorldDepth, staticWorldKept, dynamicCount, frontKept, count, world.back, stride);
        dynamicCache.staticKept = staticWorldKept;
        dynamicCache.frontKept = frontKept;
        dynamicCache.valid = dynFrontRows > 0 && !instNonFrontTransCount;
      } else {
        sortStaticTransparent(buffers, dynamicCache, transCount, frontTransCount, count, world.back, stride);
        transKept = composeTransparent(buffers, buffers.staticOrder, buffers.staticDepth, dynamicCache.staticKept, 0, dynamicCache.frontKept, count, world.back, stride);
        dynamicCache.valid = false;
      }
      dynamicCache.data = data; dynamicCache.count = count; dynamicCache.stride = stride; dynamicCache.frontRows = dynFrontRows;
      dynamicCache.styles = styles; dynamicCache.coverageStride = coverageStride; dynamicCache.softMode = softMode; dynamicCache.normals = normals;
      if (canReuse) {
        temporal.valid = true; temporal.view.set(view); temporal.data = data; temporal.count = count;
        temporal.stride = stride; temporal.splatScale = splatScale; temporal.cullBackfaces = Boolean(cullBackfaces);
        temporal.surfaceAccum = true; temporal.gpuCull = gpuCull; temporal.px = px; temporal.py = py;
        temporal.styles = styles; temporal.coverageStride = coverageStride; temporal.softMode = softMode;
        temporal.front = front; temporal.back = back; temporal.normals = normals;
        temporal.kept = opaqueCount; temporal.transKept = transKept; temporal.spanCount = spanCount;
      } else temporal.valid = false;
      sort.gpuCull = gpuCull;
      sort.staticSpans = gpuCull && spanCount ? buffers.spans.subarray(0, spanCount * 2) : emptyOrder;
      sort.transparentOrder = transKept ? buffers.transOrder.subarray(0, transKept * stride) : emptyOrder;
      return opaqueCount ? (order.length === opaqueCount * stride ? order : order.subarray(0, opaqueCount * stride)) : emptyOrder;
    }
    sort.gpuCull = false;
    sort.staticSpans = emptyOrder;
    sort.transparentOrder = emptyOrder;
    const frontRanges = [];
    for (const row of instances ?? emptyInstances) {
      const first = nextInstance;
      const rowSource = splatSource(row.asset.data);
      for (let o = 0; o < row.asset.data.length; o += rowSource.stride) depth[nextInstance++] = placedDepth(row, o, project, rowSource.f32);
      if (row.authored.front) frontRanges.push([first, nextInstance]);
    }
    let min = Infinity, max = -Infinity;
    for (let k = 0; k < visibleCount; k++) {
      const z = depth[visible[k]];
      if (z < min) min = z;
      if (z > max) max = z;
    }
    for (let i = count, next = 0; i < total; i++) {
      if (i === frontRanges[next]?.[0]) { i = frontRanges[next++][1] - 1; continue; }
      const z = depth[i];
      if (z < min) min = z;
      if (z > max) max = z;
    }
    if (min === Infinity) min = max = 0;
    // Keep the same quantization as the fully expanded world. Most culled
    // placements cannot change the extrema and need only an AABB test.
    if (placements && instances.length < placements.length) {
      let visibleIndex = 0;
      for (const row of placements) {
        if (row === instances[visibleIndex]) { visibleIndex++; continue; }
        if (row.authored.front) continue;
        const [lo,hi] = depthBounds(row,view);
        if (lo >= min && hi <= max) continue;
        const rowSource = splatSource(row.asset.data);
        for (let o = 0; o < row.asset.data.length; o += rowSource.stride) {
          const z=placedDepth(row, o, project, rowSource.f32);
          if (z < min) min = z;
          if (z > max) max = z;
        }
      }
    }
    for (const i of world.back ?? emptyOrder) if (i < count) {
      if (culling) visibleCount = revive(depth, visible, visibleCount, i);
      depth[i] = min;
    }
    if (stabilize) {
      const sorted = order.subarray(0, count);
      for (let i = 0; i < count; i++) sorted[i] = i;
      sorted.sort((a, b) => depth[a] - depth[b]);
      return stabilize(sorted, depth);
    }
    for (let i = count, next = 0; i < total; i++) {
      if (i === frontRanges[next]?.[0]) { i = frontRanges[next++][1] - 1; continue; }
      visible[visibleCount++] = i;
    }
    if (instances) fillInstanceTable(buffers, instances, count);
    let kept = radixOrder(buffers, visibleCount, count, min, 65535 / (max - min || 1), rasterRows, stride);
    let frontCount = 0, nearest = -Infinity, farthest = Infinity;
    for (const [first, end] of frontRanges)
      for (let i = first; i < end; i++) {
        visible[frontCount++] = i;
        if (depth[i] > nearest) nearest = depth[i];
        if (depth[i] < farthest) farthest = depth[i];
      }
    if (frontCount) kept += radixOrder(buffers, frontCount, count, farthest, 65535 / (nearest - farthest || 1), rasterRows, stride, kept);
    if (canReuse) {
      temporal.valid = true; temporal.view.set(view); temporal.data = data; temporal.count = count;
      temporal.stride = stride; temporal.splatScale = splatScale; temporal.cullBackfaces = Boolean(cullBackfaces);
      temporal.surfaceAccum = false; temporal.gpuCull = false; temporal.px = px; temporal.py = py;
      temporal.styles = styles; temporal.coverageStride = coverageStride; temporal.softMode = softMode;
      temporal.front = front; temporal.back = back; temporal.normals = normals;
      temporal.kept = kept; temporal.transKept = 0; temporal.spanCount = 0;
    } else temporal.valid = false;
    return order.length === kept * stride ? order : order.subarray(0,kept * stride);
  }
  sort.updateDynamic = updateDynamic;
  sort.ensurePageCache = (count, styles, coverageStride, softMode) => {
    const chunks = Math.ceil(count / CHUNK);
    const rows = Math.ceil(chunks / CHUNKS_PER_ROW);
    const keepsPages = chunkCache.transByRow && chunkCache.pages && chunkCache.styles === styles &&
      chunkCache.coverageStride === coverageStride && chunkCache.softMode === softMode;
    if (keepsPages && chunkCache.count === count) return;
    const { bounds, pages, transByRow } = chunkCache;
    chunkCache.count = count;
    chunkCache.styles = styles;
    chunkCache.coverageStride = coverageStride;
    chunkCache.softMode = softMode;
    chunkCache.radii = null;
    chunkCache.bounds = new Float32Array(chunks * CHUNK_FIELDS);
    chunkCache.pages = new Float64Array(rows * PAGE_FIELDS);
    for (let p = 7; p < chunkCache.pages.length; p += PAGE_FIELDS) chunkCache.pages[p] = -1;
    chunkCache.transByRow = new Array(rows).fill(null);
    if (keepsPages) {
      const kept = Math.min(rows, transByRow.length);
      chunkCache.bounds.set(bounds.subarray(0, kept * CHUNKS_PER_ROW * CHUNK_FIELDS));
      chunkCache.pages.set(pages.subarray(0, kept * PAGE_FIELDS));
      for (let row = 0; row < kept; row++) chunkCache.transByRow[row] = transByRow[row];
    }
    temporal.valid = staticCull.valid = dynamicCache.valid = false;
  };
  sort.ingestPage = (row, pageData, styles, coverageStride, softMode) => {
    if (!chunkCache.transByRow || row < 0 || row >= chunkCache.transByRow.length) return;
    refreshRowFromPage(chunkCache, pageData, row, styles, coverageStride, softMode);
  };
  sort.invalidate = () => { chunkCache.data = null; temporal.valid = false; staticCull.valid = false; dynamicCache.valid = false; activeRowsCache.world = null; };
  sort.setCullMargin = margin => {
    if (chunkCache.margin === margin) return false;
    chunkCache.margin = margin;
    temporal.valid = staticCull.valid = dynamicCache.valid = false;
    return true;
  };
  return sort;
}
