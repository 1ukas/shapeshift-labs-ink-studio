import { createGaussianCloth } from './gaussian-cloth.mjs';
import { gaussianFilter } from '../webgl/gaussian-filter.mjs';
import { createSelectiveDraw, transparencySettings } from './selective-transparency.mjs';
import { makeCamera } from '../webgl/view.mjs';
import { opaqueDepthFormat, validateOpaqueDepth } from './opaque-depth.mjs';
import { createRadixSorter, radixInputMinimum } from './gaussian-radix.mjs';
import { createGaussianTiles, gaussianTileSize } from './gaussian-tiles.mjs';
import { createGaussianVisibility } from './gaussian-visibility.mjs';
import { createGaussianChunkArena } from './gaussian-chunk-arena.mjs';
import { decodePackedGaussianChunk, inspectPackedGaussianChunk } from '../gaussian-packed-chunk.mjs';
import { createGaussianDepthPyramid, gaussianGroupBounds, gaussianGroupBytes } from './gaussian-opaque-cull.mjs';
import { TEXTURE_ROW as pageSplats } from '../page-bounds.mjs';
import { createPageCull } from './gaussian-page-cull.mjs';
import { sortTile, mergeTile, instanceFloats, instanceBinding, listing, marksBinding, pagesBinding, projectionShader, pyramidBinding, surfaceGroupSplats, sortingShader, mergeDepthShader,
  rasterShader, resolveShader } from './gaussian-shaders.mjs';

const wordBytes = 4;
const splatBytes = 16 * wordBytes;
const ellipseBytes = 8 * wordBytes, rayEllipseBytes = 20 * wordBytes, surfaceEllipseBytes = 14 * wordBytes;
const keyBytes = 4 * wordBytes;
const drawBytes = 4 * wordBytes;
export const gaussianChunkBytes = count => count * splatBytes + 4 * wordBytes;
const instanceTableBytes = count => (Math.max(count, 1) * instanceFloats + 4) * wordBytes;
const cameraBytes = 24 * wordBytes;
const timestampCountMax = 8;
const previewSampleCount = 4;
const emptyUpload = Object.freeze({ bytes: 0, cpuMs: 0 });
const minRetainedSplats = 4096;
const ellipseRowStep = 65536;
const surfaceWorkers = 1024;
const surfaceTimestamps = 8;
const surfaceDrawBytes = 2 * drawBytes;
const surfaceCountBytes = surfaceDrawBytes + wordBytes;
const resolveAlignment = 256;

function sameHandles(before, next) {
  return before?.length === next.length && next.every((handle, i) => handle === before[i]);
}

function sortCapacity(count) {
  return count ? Math.max(sortTile, 2 ** Math.ceil(Math.log2(count))) : 0;
}

function ellipseCapacity(count, limit) {
  const grown = Math.ceil(Math.max(count, 1) * 1.25 / ellipseRowStep) * ellipseRowStep;
  return Math.min(grown, limit);
}

function stagesFor(capacity) {
  const stages = [{ entry: 'seed', width: sortTile, stride: 0 }];
  for (let width = sortTile * 2; width <= capacity; width *= 2) {
    for (let stride = width / 2; stride >= sortTile; stride /= 2) {
      stages.push({ entry: 'crossTile', width, stride });
    }
    stages.push({ entry: 'finishTile', width, stride: 0 });
  }
  return stages;
}

function stageCount(capacity) {
  if (!capacity) return 0;
  const merges = Math.log2(capacity / sortTile);
  return 1 + merges * (merges + 3) / 2;
}

export async function createGaussianSplatRenderer(device, { format = 'rgba8unorm', pointAdapter,
  contours = pointAdapter?.contours ?? false, surface = pointAdapter?.surface ?? false, chunkArenaBytes = 0, opaqueDepthCull = false, depthPyramid } = {}) {
  if (!device?.createComputePipelineAsync || !globalThis.GPUBufferUsage)
    throw new TypeError('A WebGPU device is required');
  const splatWords = surface ? 8 : 16;
  const splatBytes = splatWords * wordBytes;
  const chunkBytes = count => count * splatBytes + 4 * wordBytes;
  const SplatArray = surface ? Uint32Array : Float32Array;
  if (typeof opaqueDepthCull!=='boolean') throw new TypeError('Opaque depth culling must be a boolean');
  if (surface && !depthPyramid) throw new TypeError('Surface mode needs a depth pyramid');
  if (surface && contours) throw new TypeError('Surface and contour modes cannot both be enabled');
  const usage = GPUBufferUsage;
  const { limits, queue } = device;
  if (!Number.isSafeInteger(chunkArenaBytes) || chunkArenaBytes < 0 || chunkArenaBytes % 4 || chunkArenaBytes > limits.maxBufferSize)
    throw new RangeError('Gaussian chunk arena must fit the WebGPU device buffer limit');
  const arena = chunkArenaBytes ? createGaussianChunkArena(device, chunkArenaBytes) : undefined;
  const canTile = (format === 'rgba8unorm' || format === 'bgra8unorm') && !pointAdapter &&
    limits.maxComputeInvocationsPerWorkgroup >= gaussianTileSize ** 2 &&
    limits.maxComputeWorkgroupSizeX >= gaussianTileSize && limits.maxComputeWorkgroupSizeY >= gaussianTileSize;
  const adapterBytes = pointAdapter?.bytes ?? 0;
  const adapterTextures = pointAdapter?.textureViews ?? [];
  if (pointAdapter && (typeof pointAdapter.shader !== 'string' || !Number.isInteger(adapterBytes) ||
      adapterBytes < 0 || adapterBytes % wordBytes || adapterBytes > limits.maxUniformBufferBindingSize ||
      (adapterBytes && typeof pointAdapter.uniforms !== 'function') || !Array.isArray(adapterTextures) ||
      adapterTextures.length > limits.maxSampledTexturesPerShaderStage || adapterTextures.some(view => !view) ||
      (pointAdapter.variance !== undefined &&
        (!Number.isFinite(pointAdapter.variance) || pointAdapter.variance < 0 || pointAdapter.variance > 4))))
    throw new TypeError('Gaussian point adapters need WGSL and matching uniform data and texture views');
  const adapterBindings = adapterTextures.map((resource, index) => ({ binding: index + 6, resource }));
  const artCamera = Boolean(contours || (pointAdapter && !surface));
  const uniformBytes = cameraBytes + (artCamera ? 32 : 0);
  const timed = device.features.has('timestamp-query');
  const alignment = Math.max(16, limits.minUniformBufferOffsetAlignment);
  const sorterLayout = device.createBindGroupLayout({
    label: 'Gaussian sort bindings',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 } }
    ]
  });
  const sorterPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [sorterLayout] });
  const shader = (label, code) => device.createShaderModule({ label, code });
  function compute(label, module, entryPoint = 'main', layout = 'auto') {
    return device.createComputePipelineAsync({ label, layout, compute: { module, entryPoint } });
  }
  const sortModule = shader('Gaussian depth merge', sortingShader);
  const blend = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' };
  function drawSettings(label, module, targetFormat, translucent, grid, withSurface = false) {
    const contour = grid !== undefined && !withSurface;
    const constants = contour ? { nativeGrid: +grid } : undefined;
    return {
      label, layout: 'auto',
      vertex: { module, entryPoint: 'vertex', constants },
      fragment: { module, entryPoint: 'fragment', constants, targets: withSurface ? [
        { format: 'rgba16float' },
        { format: 'rg8unorm' }
      ] : [{ format: targetFormat,
        ...(translucent && { blend: { color: blend, alpha: blend } }) }, ...(contour ?
          [{ format: grid ? 'rgba16float' : 'rgba8unorm', blend: { color: blend, alpha: blend } }] : []), ...(grid ?
          [{ format: 'r8unorm', blend: { color: blend, alpha: blend } }] : [])] },
      ...(withSurface && { depthStencil: { format: 'depth32float', depthCompare: 'greater', depthWriteEnabled: true } }),
      primitive: { topology: translucent ? 'triangle-strip' : 'triangle-list' }
    };
  }
  function tileSettings(module) {
    const settings = drawSettings('Gaussian surface tiles', module, format, true, undefined, true);
    return {
      ...settings,
      vertex: { module, entryPoint: 'tileVertex' },
      fragment: { ...settings.fragment, entryPoint: 'tileFragment' }
    };
  }
  const drawPipeline = (...args) => device.createRenderPipelineAsync(drawSettings(...args));
  const opaqueDraw = [];
  let opaqueProjectionBuffer, opaquePyramid;
  const opaqueProjects = [];
  const opaqueProjection = new Float32Array(4);
  function opaqueDepthPipelines(ray) {
    const index = Number(ray);
    if (!opaqueDraw[index]) {
      const label = ray ? 'Gaussian ray blend with opaque depth' : 'Gaussian ellipse blend with opaque depth';
      const module = shader(label, rasterShader(ray, false, false, artCamera, false, false, false, true));
      opaqueDraw[index] = [device.createRenderPipeline({
        ...drawSettings(label, module, format, true),
        depthStencil: { format: opaqueDepthFormat, depthCompare: 'less-equal', depthWriteEnabled: false }
      })];
    }
    return opaqueDraw[index];
  }
  let areaDraw;
  function pixelAreaPipelines() {
    if (!areaDraw) {
      const module = shader('Gaussian pixel area raster', rasterShader(false, false, false, artCamera, true));
      areaDraw = [
        device.createRenderPipeline(drawSettings('Gaussian pixel area blend', module, format, true)),
        format !== 'rgba16float' &&
          device.createRenderPipeline(drawSettings('Gaussian filtered pixel area blend', module, 'rgba16float', true))
      ];
    }
    return areaDraw;
  }

  const affineModule = shader('Gaussian ellipse raster', rasterShader(false, false, false, artCamera));
  const exactModule = shader('Gaussian ray raster', rasterShader(true, false, false, artCamera));
  const contourModule = contours && shader('Gaussian contour raster', rasterShader(false, false, true, true));
  const surfaceModule = surface && shader('Gaussian surface raster', rasterShader(false, false, false, false, false, false, false, false, true));
  const affinePipelines = Promise.all([
    drawPipeline('Gaussian back-to-front blend', affineModule, format, true),
    format !== 'rgba16float' && drawPipeline('Gaussian filtered blend', affineModule, 'rgba16float', true)
  ]);
  const exactPipelines = Promise.all([
    drawPipeline('Gaussian ray blend', exactModule, format, true),
    format !== 'rgba16float' && drawPipeline('Gaussian filtered ray blend', exactModule, 'rgba16float', true)
  ]);
  const contourPipelines = contours && Promise.all([
    drawPipeline('Gaussian supersampled contours', contourModule, format, true, false),
    drawPipeline('Gaussian native contours', contourModule, format, true, true)
  ]);
  const surfacePipeline = surface && drawPipeline('Gaussian surface buffer', surfaceModule, format, true, undefined, true);
  const projectPipeline = (label, ray, local, contour, radix = false, withSurface = false) =>
    compute(label, shader(label, projectionShader(ray, local, contour, pointAdapter?.surface && !withSurface ? undefined : pointAdapter, artCamera, false, radix, false, withSurface)));
  const packedProjects = new Map(), radixProjects = new Map();
  const maxRadixChunks = Math.floor(limits.maxBufferSize / alignment);
  const [projection, rayProjection, localProjection, localRayProjection, seed, crossTile, finishTile,
    affineDraw, exactDraw, resolve, selectiveDraw, contourProject, contourDraw, surfaceProject, surfaceDraw, tileDraw, mergeDepth, radix, radixProjection] = await Promise.all([
    projectPipeline('Gaussian project and compact', false, false, false),
    projectPipeline('Gaussian ray bounds and compact', true, false, false),
    projectPipeline('Selective affine projection', false, true, false),
    projectPipeline('Selective ray projection', true, true, false),
    compute('Gaussian sort tile', sortModule, 'seed', sorterPipelineLayout),
    compute('Gaussian compare across tiles', sortModule, 'crossTile', sorterPipelineLayout),
    compute('Gaussian finish tile', sortModule, 'finishTile', sorterPipelineLayout),
    affinePipelines, exactPipelines,
    format !== 'rgba16float' && drawPipeline('Gaussian float output', shader('Gaussian float resolve', resolveShader), format, false),
    createSelectiveDraw(device, format, rasterShader(false, true, false, artCamera), rasterShader(true, true, false, artCamera)),
    contours && projectPipeline('Gaussian high and native projection', false, false, true),
    contourPipelines,
    surface && projectPipeline('Gaussian surface projection', false, false, false, false, true),
    surfacePipeline,
    surface && device.createRenderPipelineAsync(tileSettings(surfaceModule)),
    !pointAdapter && compute('Gaussian stable depth merge', shader('Gaussian merge retained order', mergeDepthShader)),
    createRadixSorter(device),
    projectPipeline('Gaussian project radix keys', false, false, false, true)
  ]);
  radixProjects.set(projection, [radixProjection]);
  const sorter = { seed, crossTile, finishTile };
  const buffer = (label, size, usage, mappedAtCreation = false) =>
    device.createBuffer({ label, size, usage, mappedAtCreation });
  const camera = buffer('Gaussian camera', uniformBytes, usage.UNIFORM | usage.COPY_DST);
  const adapterUniforms = adapterBytes && buffer('Gaussian point adapter', adapterBytes, usage.UNIFORM | usage.COPY_DST);
  const query = timed ? device.createQuerySet({ type: 'timestamp', count: timestampCountMax }) : null;
  const resolved = timed ? buffer('Gaussian resolved timestamps', Math.max(timestampCountMax * 8, surfaceTimestamps / 2 * resolveAlignment),
    usage.QUERY_RESOLVE | usage.COPY_SRC) : null;
  const uniform = new Float32Array(uniformBytes / wordBytes);
  const uniformWords = new Uint32Array(uniform.buffer);
  const pageCull = surface && await createPageCull(device, camera, depthPyramid);
  let uniformSource = buffer('Gaussian staged uniforms', uniformBytes + adapterBytes, usage.COPY_SRC | usage.COPY_DST);
  let recording, stagedBytes = 0;
  const retired = [], readbacks = [];
  const attachmentViews = new WeakMap();
  const countWord = new Uint32Array(1);
  const instanceHeader = new Uint32Array(4);
  let scene, work, accumulation, surfaceDepth, tileRaster, disposed = false, cloudUpload = emptyUpload;
  let previewTarget, previewPipeline, visibilityProbe;
  const chunks = new Map(), atlases = new Map();
  let clothPipeline;
  const emptyAtlas=buffer('Empty Gaussian footprint atlas',(64*8+4)*4,usage.STORAGE);
  const emptyDraw = buffer('Empty Gaussian draw arguments', drawBytes, usage.COPY_SRC, true);
  new Uint32Array(emptyDraw.getMappedRange()).set([4, 0, 0, 0]);
  emptyDraw.unmap();
  const emptySurfaceDraw = surface && buffer('Empty Gaussian surface draw arguments', surfaceDrawBytes, usage.COPY_SRC, true);
  if (surface) {
    new Uint32Array(emptySurfaceDraw.getMappedRange()).set([4, 0, 0, 0, 4, 0, 0, 0]);
    emptySurfaceDraw.unmap();
  }
  const phases = surface && Object.values(listing).map(phase => {
    const uniforms = buffer('Gaussian surface phase', 16, usage.UNIFORM, true);
    new Uint32Array(uniforms.getMappedRange())[0] = phase;
    uniforms.unmap();
    return device.createBindGroup({ layout: surfaceProject.getBindGroupLayout(1), entries: [{ binding: 0, resource: { buffer: uniforms } }] });
  });
  const noInstances = buffer('Empty Gaussian instance table', instanceTableBytes(0), usage.STORAGE);
  const noPages = buffer('Empty Gaussian page selection', 2 * wordBytes, usage.STORAGE);
  const noMarks = surface && buffer('Empty Gaussian marks', wordBytes, usage.STORAGE);

  const maxStorage = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
  const maxSplats = Math.min(4_000_000, Math.floor((maxStorage - chunkBytes(0)) / splatBytes),
    limits.maxComputeWorkgroupsPerDimension * (sortTile / 2));

  function assertOpen() {
    if (disposed) throw new Error('Gaussian renderer is disposed');
  }
  function group(pipeline, ...buffers) {
    return device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: buffers.map((entry, binding) => entry.resource === undefined
        ? { binding, resource: entry.buffer ? entry : { buffer: entry } } : entry)
    });
  }

  function pointStorage(label, bytes, shared) {
    const pooled = shared && arena?.allocate(bytes);
    if (pooled) return pooled;
    const points = buffer(label, bytes, usage.STORAGE | usage.COPY_DST | usage.COPY_SRC);
    return { points, buffer:points, offset:0, release:() => points.destroy() };
  }

  const chunkBoundsBytes = (count, footprints) => opaqueDepthCull && !pointAdapter && !footprints ? gaussianGroupBytes(count) : 0;
  function groupBounds(data, slot) {
    if (slot.transient || !chunkBoundsBytes(slot.count,slot.footprints)) return null;
    const values = gaussianGroupBounds(slot.packed ? decodePackedGaussianChunk(data,slot.count) : data);
    const bounds = buffer('Gaussian occlusion group bounds', values.byteLength, usage.STORAGE, true);
    new Float32Array(bounds.getMappedRange()).set(values);
    bounds.unmap();
    return bounds;
  }

  function createFootprintAtlas(styles,api) {
    assertOpen();
    if (!Array.isArray(styles) || styles.length>64 || !api?.prepare || !api.field || api.resolution!==128)
      throw new TypeError('Gaussian footprint atlas needs 128² profiles from the Ink toolkit');
    const data=new Float32Array(64*8+Math.max(4,styles.length*128*128));
    for (const [i,style] of styles.entries()) if (style) {
      const p=api.prepare(style);
      if (!p || p.depth==='plane') throw new TypeError('Gaussian streaming needs center-depth footprints');
      data.set([...p.matrix,p.softness,p.reach,0,0],i*8);
      data.set(api.field(p),64*8+i*128*128);
    }
    const atlas=buffer('Gaussian footprint profiles',data.byteLength,usage.STORAGE|usage.COPY_DST);
    try {
      queue.writeBuffer(atlas,0,data);
      const handle=Object.freeze({bytes:data.byteLength,dispose() {
        if (atlases.delete(handle)) atlas.destroy();
      }});
      atlases.set(handle,atlas);
      return handle;
    } catch (error) {
      atlas.destroy();
      throw error;
    }
  }

  function uploadChunk(data, { order = 0, footprints = false, capacity = data?.length / splatWords, transient = false, pageBase = 0 } = {}) {
    assertOpen();
    const count = data?.length / splatWords;
    if (!(data instanceof SplatArray) || !Number.isInteger(count) || count < 0 ||
        !Number.isInteger(order) || order < 0 || order > 0xffffffff || typeof footprints !== 'boolean' ||
        !Number.isInteger(capacity) || capacity < 1 || capacity < count || typeof transient !== 'boolean')
      throw new TypeError('Supply packed Gaussian records and an unsigned chunk order');
    if (capacity > maxSplats)
      throw new RangeError('Gaussian cloud exceeds this WebGPU device limit of ' + maxSplats + ' splats');
    const bytes = chunkBytes(capacity);
    const began = performance.now();
    const storage = pointStorage('Gaussian resident chunk', bytes, !transient);
    try {
      queue.writeBuffer(storage.buffer, storage.offset, Uint32Array.of(order, Number(footprints), count, pageBase >>> 0));
      if (count) queue.writeBuffer(storage.buffer, storage.offset + chunkBytes(0), data);
      return attachChunk({ ...storage, footprints, capacity, count, transient, selectedCount: null, selectedPageCount: -1 }, order, bytes, began, data);
    } catch (error) {
      storage.release();
      throw error;
    }
  }

  function attachChunk(slot, order, bytes, began, data) {
    if (data) slot.bounds=groupBounds(data,slot);
    const handle = Object.freeze({ get count() { return slot.count; }, order,
      bytes:bytes+(slot.bounds?.size??0), cpuMs: performance.now() - began, dispose() {
      if (chunks.delete(handle)) {
        invalidateProjection(handle);
        for (const [other, shared] of chunks) if (shared.instances && shared.points === slot.points) other.dispose();
        slot.cloth?.dispose();
        slot.bounds?.destroy();
        slot.pages?.destroy();
        slot.release();
      }
    } });
    chunks.set(handle, slot);
    return handle;
  }

  function uploadClothChunk(panel, positions, { order = 0 } = {}) {
    assertOpen();
    const began = performance.now();
    if (typeof panel?.splatBinding !== 'function' || !Number.isInteger(order) || order < 0 || order > 0xffffffff)
      throw new TypeError('Supply a fixed-grid cloth panel and an unsigned chunk order');
    const binding = panel.splatBinding(), count = binding?.dabs?.length;
    if (!Number.isInteger(count) || count < 1 || count > maxSplats)
      throw new RangeError('Cloth Gaussian count exceeds this WebGPU device limit or is empty');
    const bytes = gaussianChunkBytes(count);
    const storage = pointStorage('Resident cloth Gaussian rows', bytes, false);
    const { points } = storage;
    let cloth;
    try {
      clothPipeline ??= createGaussianCloth(device);
      cloth = clothPipeline.prepare(binding, points);
      queue.writeBuffer(points, 0, Uint32Array.of(order, 0, count, 0));
      cloth.update(positions);
      return attachChunk({ ...storage, count, transient: true, cloth }, order, bytes + cloth.bytes, began);
    } catch (error) {
      cloth?.dispose();
      storage.release();
      throw error;
    }
  }

  function updateClothChunk(handle, positions) {
    assertOpen();
    const slot = chunks.get(handle);
    if (!slot?.cloth) throw new TypeError('Supply a resident cloth chunk');
    const bytes = slot.cloth.update(positions);
    invalidateProjection(handle);
    return bytes;
  }

  function uploadPackedChunk(data, { count, order = 0, footprints = false } = {}) {
    assertOpen();
    const began = performance.now();
    if (!Number.isInteger(order) || order < 0 || order > 0xffffffff || typeof footprints !== 'boolean')
      throw new TypeError('Supply an unsigned packed Gaussian chunk order');
    const { shapes } = inspectPackedGaussianChunk(data,count);
    const bytes = data.byteLength;
    if (count > maxSplats || bytes > maxStorage) throw new RangeError('Packed Gaussian chunk exceeds the WebGPU device limit');
    const storage = pointStorage('Packed resident Gaussian chunk', bytes, true);
    try {
      queue.writeBuffer(storage.buffer, storage.offset, data);
      queue.writeBuffer(storage.buffer, storage.offset, Uint32Array.of(order, Number(footprints), count, shapes));
      return attachChunk({ ...storage, footprints, count, packed:true }, order, bytes, began,data);
    } catch (error) {
      storage.release();
      throw error;
    }
  }

  function invalidateProjection(handle) {
    const points = chunks.get(handle)?.points;
    const stale = (retained) => retained?.some((other) => other === handle || (points && chunks.get(other)?.points === points));
    if (stale(work?.projected)) work.projected = null;
    if (stale(work?.split?.retained)) work.split.retained = null;
  }

  function updateChunk(handle, data) {
    assertOpen();
    const slot = chunks.get(handle);
    const count = data?.length / splatWords;
    if (!slot || slot.packed || slot.cloth || slot.instances || !(data instanceof SplatArray) || !Number.isInteger(count) || count > slot.capacity)
      throw new TypeError('Supply packed Gaussian records that fit the resident allocation');
    invalidateProjection(handle);
    if (count) queue.writeBuffer(slot.buffer, slot.offset + chunkBytes(0), data);
    slot.bounds?.destroy();
    slot.bounds = null;
    if (count !== slot.count) writeCount(slot, count);
    return data.byteLength;
  }

  function forgetBindings(cache, handle) {
    if (!cache) return;
    cache.bindings?.delete(handle);
    cache.radix?.bindings.delete(handle);
    cache.occlusionBindings?.delete(handle);
    cache.occlusionRadixBindings?.delete(handle);
  }

  function drawnCount(handle) {
    const slot = chunks.get(handle);
    return slot.selectedCount ?? slot.count;
  }

  function selectedSplatCount({ pagesData, selectedPageCount }, residentCount) {
    let total = 0;
    for (let i = 1; i <= selectedPageCount; i++) total += Math.min(pageSplats, Math.max(0, residentCount - pagesData[i] * pageSplats));
    return total;
  }

  function sameSelectedPages(slot, pages) {
    if (slot.selectedPageCount !== pages.length) return false;
    const prev = slot.pagesData;
    for (let i = 0; i < pages.length; i++) if (prev[1 + i] !== pages[i]) return false;
    return true;
  }

  function selectPages(handle, pages) {
    assertOpen();
    const slot = chunks.get(handle);
    if (!slot || slot.packed || slot.cloth || slot.instances)
      throw new TypeError('Supply a resident unpacked Gaussian chunk');
    if (pages === null) {
      if (slot.selectedCount === null) return;
      slot.selectedCount = null;
      slot.selectedPageCount = -1;
      if (slot.pages) {
        slot.pagesData[0] = 0;
        countWord[0] = 0;
        queue.writeBuffer(slot.pages, 0, countWord);
      }
      invalidateProjection(handle);
      return;
    }
    if (!(pages instanceof Uint32Array))
      throw new TypeError('Supply a Uint32Array of ascending page numbers or null');
    const maxPages = Math.ceil(slot.capacity / pageSplats);
    for (let i = 0; i < pages.length; i++) {
      if (pages[i] >= maxPages)
        throw new RangeError('Selected page exceeds chunk capacity');
      if (i > 0 && pages[i] <= pages[i - 1])
        throw new TypeError('Selected pages must be strictly ascending');
    }
    if (sameSelectedPages(slot, pages)) return;
    if (!pages.length) {
      slot.selectedPageCount = 0;
      slot.selectedCount = 0;
      invalidateProjection(handle);
      return;
    }
    if (!slot.pages) {
      slot.pagesData = new Uint32Array(1 + maxPages);
      slot.pages = buffer('Gaussian page selection', slot.pagesData.byteLength, usage.STORAGE | usage.COPY_DST);
      forgetBindings(work, handle);
      forgetBindings(work?.split?.scenery, handle);
      forgetBindings(work?.split?.moving, handle);
    }
    slot.pagesData.set(pages, 1);
    slot.selectedPageCount = pages.length;
    slot.selectedCount = slot.pagesData[0] = selectedSplatCount(slot, slot.count);
    queue.writeBuffer(slot.pages, 0, slot.pagesData, 0, 1 + pages.length);
    invalidateProjection(handle);
  }

  function writeCount(slot, count) {
    countWord[0] = count;
    queue.writeBuffer(slot.buffer, slot.offset + 8, countWord);
    slot.count = count;
    if (slot.selectedPageCount > 0) {
      const next = selectedSplatCount(slot, count);
      if (next !== slot.selectedCount) {
        slot.selectedCount = next;
        slot.pagesData[0] = next;
        countWord[0] = next;
        queue.writeBuffer(slot.pages, 0, countWord);
      }
    }
  }

  function updateChunkRange(handle, offsetSplats, data, nextCount) {
    assertOpen();
    const slot = chunks.get(handle);
    const count = data?.length / splatWords;
    const finalCount = nextCount ?? Math.max(slot?.count ?? 0, offsetSplats + count);
    if (!slot || slot.packed || slot.cloth || slot.instances || !(data instanceof SplatArray) || !Number.isInteger(count) ||
        !Number.isInteger(offsetSplats) || offsetSplats < 0 || offsetSplats + count > slot.capacity ||
        !Number.isInteger(finalCount) || finalCount < 0 || finalCount > slot.capacity)
      throw new TypeError('Supply packed Gaussian records and range that fit the resident allocation');
    invalidateProjection(handle);
    if (count) queue.writeBuffer(slot.buffer, slot.offset + chunkBytes(offsetSplats), data);
    slot.bounds?.destroy();
    slot.bounds = null;
    if (finalCount !== slot.count) writeCount(slot, finalCount);
    return data.byteLength;
  }

  function growChunk(handle, capacity) {
    assertOpen();
    const slot = chunks.get(handle);
    if (!slot || slot.packed || slot.cloth || slot.instances || !Number.isInteger(capacity) || capacity <= slot.capacity || capacity > maxSplats)
      throw new TypeError('Supply a resident chunk and a larger capacity this device can hold');
    const grown = pointStorage('Gaussian resident chunk', chunkBytes(capacity), !slot.transient);
    const encoder = device.createCommandEncoder({ label: 'Grow Gaussian chunk' });
    encoder.copyBufferToBuffer(slot.buffer, slot.offset, grown.buffer, grown.offset, chunkBytes(slot.capacity));
    queue.submit([encoder.finish()]);
    invalidateProjection(handle);
    forgetBindings(work, handle);
    slot.release();
    Object.assign(slot, grown, { capacity });
  }

  function openRange(handle, offsetSplats, countSplats) {
    assertOpen();
    const slot = chunks.get(handle);
    if (!slot || slot.packed || slot.cloth || slot.instances || offsetSplats < 0 || countSplats < 1 || offsetSplats + countSplats > slot.capacity)
      throw new TypeError('Supply a valid chunk range to write');
    invalidateProjection(handle);
    slot.bounds?.destroy();
    slot.bounds = null;
    return [slot.buffer, slot.offset + chunkBytes(offsetSplats)];
  }
  function writeChunkRange(encoder, handle, offsetSplats, countSplats, src, srcOffset) {
    encoder.copyBufferToBuffer(src, srcOffset, ...openRange(handle, offsetSplats, countSplats), countSplats * splatBytes);
  }
  function clearChunkRange(encoder, handle, offsetSplats, countSplats) {
    encoder.clearBuffer(...openRange(handle, offsetSplats, countSplats), countSplats * splatBytes);
  }
  function copyChunkRange(encoder, handle, offsetSplats, countSplats, dst, dstOffset = 0) {
    assertOpen();
    const slot = chunks.get(handle);
    if (!slot || slot.packed || slot.cloth || slot.instances ||
        !Number.isInteger(offsetSplats) || !Number.isInteger(countSplats) ||
        offsetSplats < 0 || countSplats < 0 || offsetSplats + countSplats > slot.capacity) {
      throw new TypeError('Supply a valid chunk range to copy');
    }
    if (countSplats > 0) encoder.copyBufferToBuffer(slot.buffer, slot.offset + chunkBytes(offsetSplats), dst, dstOffset, countSplats * splatBytes);
  }

  function createInstancedChunk(prototypes, { order = 0, capacity = 1 } = {}) {
    assertOpen();
    const source = chunks.get(prototypes);
    if (!source || source.packed || source.instances || !Number.isInteger(order) || order < 0 || order > 0xffffffff ||
        !Number.isInteger(capacity) || capacity < 1)
      throw new TypeError('Instanced chunks need resident prototypes, an unsigned order and an instance capacity');
    const instances = buffer('Gaussian instance table', instanceTableBytes(capacity), usage.STORAGE | usage.COPY_DST);
    const slot = { points: source.points, instances, footprints: false, capacity, count: 0, instanceCount: 0, order };
    const handle = Object.freeze({ get count() { return slot.count; }, order, bytes: instances.size, dispose() {
      if (chunks.delete(handle)) {
        invalidateProjection(handle);
        instances.destroy();
      }
    } });
    chunks.set(handle, slot);
    return handle;
  }

  function updateInstances(handle, records, count) {
    assertOpen();
    const slot = chunks.get(handle);
    const instanceCount = records?.length / instanceFloats;
    if (!slot?.instances || !(records instanceof Float32Array) || !Number.isInteger(instanceCount) ||
        instanceCount > slot.capacity || !Number.isInteger(count) || count < 0 || count > maxSplats)
      throw new TypeError('Supply packed Gaussian instances that fit the instanced chunk');
    invalidateProjection(handle);
    if (instanceCount) queue.writeBuffer(slot.instances, 4 * wordBytes, records);
    const total = instanceCount ? count : 0;
    if (total !== slot.count || instanceCount !== slot.instanceCount) {
      instanceHeader.set([slot.order, 0, total, instanceCount]);
      queue.writeBuffer(slot.instances, 0, instanceHeader);
      slot.count = total;
      slot.instanceCount = instanceCount;
    }
    return records.byteLength;
  }

  function setWorld(world) {
    assertOpen();
    const { count, data } = world ?? {};
    if (!Number.isInteger(count) || data?.length !== count * 16)
      throw new TypeError('Supply a packed Gaussian world from gaussianSplatWorld');
    const handle = uploadChunk(data);
    scene?.handle.dispose();
    scene = { world, handle };
    cloudUpload = { bytes: data.byteLength, cpuMs: handle.cpuMs };
    return { ...cloudUpload };
  }

  function storage() {
    const owned = [];
    let bytes = 0;
    function allocate(label, size, usage, mapped) {
      const value = buffer(label, size, usage, mapped);
      owned.push(value);
      bytes += size;
      return value;
    }
    return { allocate, get bytes() { return bytes; }, destroy: () => owned.forEach(value => value.destroy()) };
  }

  function sortBuffers(capacity, allocate) {
    const stages = stagesFor(capacity);
    const keys = allocate('Gaussian depth order', capacity * keyBytes, usage.STORAGE);
    const draw = allocate('Gaussian draw arguments', drawBytes,
      usage.STORAGE | usage.INDIRECT | usage.COPY_DST | usage.COPY_SRC);
    const settings = allocate('Gaussian merge spans', stages.length * alignment, usage.UNIFORM, true);
    const params = new Uint32Array(settings.getMappedRange());
    stages.forEach(({ width, stride }, i) => {
      params.set([width, stride], i * alignment / wordBytes);
    });
    settings.unmap();
    const sortSteps = stages.map(({ entry }, i) => ({ pipeline: sorter[entry], offsets: [i * alignment] }));
    return { capacity, draw, sortSteps, keys,
      sort: group(seed, keys, draw, { buffer: settings, size: 16 }), bindings: new WeakMap(),
      useRadix(count, handles) {
        if (count < radixInputMinimum || handles.length > maxRadixChunks) return null;
        if (this.radix?.capacity >= count) return this.radix;
        const needed = Math.max(count, (this.radix?.capacity ?? 0) * 1.25);
        const room = Math.min(capacity, Math.ceil(needed / radixInputMinimum) * radixInputMinimum);
        const pool = storage();
        try {
          const prev = this.radix;
          const next = radix.buffers(room, keys, draw, pool);
          if (prev) retired.push({ destroy: () => prev.dispose() });
          return this.radix = next;
        } catch (error) {
          pool.destroy();
          throw error;
        }
      },
      destroyRadix() { this.radix?.dispose(); }
    };
  }

  function workFor(count, ray, local, contour) {
    const stride = (ray ? rayEllipseBytes : ellipseBytes) + (local ? 16 : 0) + (contour ? 32 : 0);
    const maxRecords = Math.floor(maxStorage / stride);
    if (count > maxRecords) throw new RangeError('Gaussian projection exceeds the device workspace limit');
    const capacity = sortCapacity(Math.max(count, 1));
    if (work?.capacity >= capacity && work.ellipseRows >= count &&
        work.ray === ray && work.local === local && work.contour === contour) return work;
    const pool = storage();
    try {
      const rowsPerAlignment = Math.max(1, limits.minStorageBufferOffsetAlignment / (stride & -stride));
      const ellipseRows = ellipseCapacity(count, Math.min(capacity + rowsPerAlignment - 1, maxRecords));
      const ellipses = pool.allocate('Gaussian visible ellipses', ellipseRows * stride, usage.STORAGE);
      const drawModes = contour ? contourDraw : ray ? exactDraw : affineDraw;
      const buffers = sortBuffers(capacity, pool.allocate);
      const next = { ...buffers, stride, ellipseRows, rowsPerAlignment, get bytes() { return pool.bytes + (this.radix?.bytes ?? 0); }, ray, local, contour, ellipses, drawModes,
        destroy() { this.split?.destroy(); this.destroyRadix(); pool.destroy(); } };
      if (tileRaster) {
        const prevTiles = tileRaster;
        retired.push({ destroy: () => prevTiles.dispose() });
        tileRaster = null;
      }
      if (work) retired.push(work);
      work = next;
      return next;
    } catch (error) {
      pool.destroy();
      throw error;
    }
  }

  function surfaceWorkFor(splats) {
    if (work?.capacity >= splats) return work;
    const limit = Math.floor(maxStorage / surfaceEllipseBytes);
    if (splats > limit) throw new RangeError('Gaussian surface exceeds the device workspace limit');
    const capacity = ellipseCapacity(splats, limit);
    const pool = storage();
    try {
      const ellipses = pool.allocate('Gaussian visible ellipses', capacity * surfaceEllipseBytes, usage.STORAGE);
      const draw = pool.allocate('Gaussian surface draw arguments', surfaceDrawBytes, usage.STORAGE | usage.INDIRECT | usage.COPY_SRC | usage.COPY_DST);
      const next = { capacity, ellipses, draw, bindings: new WeakMap(), destroy: pool.destroy,
        surfaceBindings: device.createBindGroup({ layout: surfaceDraw.getBindGroupLayout(0),
          entries: [camera, ellipses, null, emptyAtlas].flatMap((entry, binding) => entry ? [{ binding, resource: { buffer: entry } }] : []) }),
        tileBindings: group(tileDraw, camera, ellipses) };
      if (work) retired.push(work);
      return work = next;
    } catch (error) {
      pool.destroy();
      throw error;
    }
  }

  function surfaceBinding(workspace, handle, isListed) {
    const known = workspace.bindings.get(handle);
    if (known) return known;
    const chunk = chunks.get(handle);
    const buffers = { 0: camera, 1: chunk.points, 2: workspace.ellipses, 3: workspace.draw,
      ...(adapterUniforms && { 5: adapterUniforms }),
      [instanceBinding(pointAdapter)]: chunk.instances ?? noInstances,
      [pagesBinding(pointAdapter)]: isListed ? pageCull.pages : noPages,
      [marksBinding(pointAdapter)]: isListed ? pageCull.marks : noMarks };
    const binding = device.createBindGroup({ layout: surfaceProject.getBindGroupLayout(0), entries: [
      ...Object.entries(buffers).map(([slot, buffer]) => ({ binding: Number(slot), resource: { buffer } })),
      { binding: pyramidBinding, resource: depthPyramid.view }, ...adapterBindings] });
    workspace.bindings.set(handle, binding);
    return binding;
  }

  function encodeSurfaceProjection(encoder, workspace, draws, phase, timing, beforeCull) {
    encoder.copyBufferToBuffer(emptySurfaceDraw, 0, workspace.draw, 0, surfaceDrawBytes);
    if (phase !== listing.none) encoder.clearBuffer(pageCull.pages, 0, wordBytes);
    const pass = encoder.beginComputePass({ label: 'Project and cull', ...timing });
    beforeCull?.(pass);
    if (phase !== listing.none) pageCull.encode(pass, phase === listing.uncovered);
    pass.setPipeline(surfaceProject);
    for (const { handle, splats, isListed } of draws) {
      pass.setBindGroup(0, surfaceBinding(workspace, handle, isListed));
      pass.setBindGroup(1, phases[isListed ? phase : listing.none]);
      pass.dispatchWorkgroups(Math.min(surfaceWorkers, Math.ceil(splats / surfaceGroupSplats)));
    }
    pass.end();
  }

  function drawSurface(encoder, workspace, target, normal, { clear, timing }) {
    const loadOp = clear.color ? 'clear' : 'load';
    const pass = encoder.beginRenderPass({
      label: 'Rasterize surface buffer', ...timing,
      colorAttachments: [target, normal].map(texture => ({ view: attachmentView(texture), clearValue: [0, 0, 0, 0], loadOp, storeOp: 'store' })),
      depthStencilAttachment: { view: surfaceDepthView(target.width, target.height), depthLoadOp: clear.depth ? 'clear' : 'load', depthClearValue: 0, depthStoreOp: 'store' }
    });
    pass.setPipeline(tileDraw);
    pass.setBindGroup(0, workspace.tileBindings);
    pass.drawIndirect(workspace.draw, 0);
    pass.setPipeline(surfaceDraw);
    pass.setBindGroup(0, workspace.surfaceBindings);
    pass.drawIndirect(workspace.draw, drawBytes);
    pass.end();
  }

  function copySurfaceCounts(encoder, workspace, isListed, target, offset) {
    encoder.copyBufferToBuffer(workspace.draw, 0, target, offset, surfaceDrawBytes);
    if (isListed) encoder.copyBufferToBuffer(pageCull.pages, 0, target, offset + surfaceDrawBytes, wordBytes);
  }

  async function readSurfaceProfile(staging, isListed, loose) {
    await null;
    try {
      await staging.mapAsync(GPUMapMode.READ);
      const bytes = staging.getMappedRange();
      const result = { visible: 0, sent: loose, gpuMs: null };
      for (let phase = 0; phase < (isListed ? 2 : 1); phase++) {
        const counts = new Uint32Array(bytes, surfaceTimestamps * 8 + phase * surfaceCountBytes, surfaceCountBytes / wordBytes);
        result.visible += counts[1] + counts[5];
        if (isListed) result.sent += counts[8] * pageSplats;
      }
      if (timed) {
        const ticks = new BigUint64Array(bytes, 0, surfaceTimestamps);
        const ms = at => Number(ticks[at + 1] - ticks[at]) / 1e6;
        const both = at => ms(at) + (isListed ? ms(at + 2) : 0);
        result.gpuMs = { projectionCull: both(0), raster: both(4) };
      }
      staging.unmap();
      if (disposed) staging.destroy();
      else readbacks.push(staging);
      return result;
    } catch (error) {
      staging.destroy();
      throw error;
    }
  }

  // The first half draws what the last frame saw. Its depth decides what the second half adds.
  function renderSurface(target, world, handles, frame) {
    assertOpen();
    const { normal, pages, profile } = frame;
    if (!validTarget(target, 'rgba16float') || !validTarget(normal, 'rg8unorm') ||
        normal.width !== target.width || normal.height !== target.height)
      throw new TypeError('Surface mode needs RGBA16F surface and RG8 normal targets of matching size');
    const { encoder, clear = true } = frame;
    beginCommands(encoder);
    const view = makeCamera(world, frame, target.width, target.height);
    uniform.set(view.view);
    uniform.set([target.width / 2, target.height / 2, target.height / (2 * view.tangent), +view.ortho,
      frame.clipNear ?? view.clipNear, view.clipFar, pointAdapter?.variance ?? .15, 0], 16);
    stageUniforms(encoder, adapterUniforms && pointAdapter.uniforms(frame));

    const loose = handles.filter(handle => chunks.get(handle).count > 0).map(handle => ({ handle, splats: chunks.get(handle).count, isListed: false }));
    const listed = pages && { handle: pages.handle, splats: pages.count * pageSplats, isListed: true };
    const isListed = pages?.count > 0;
    const first = isListed ? [listed, ...loose] : loose;
    const workspace = surfaceWorkFor(first.reduce((total, { splats }) => total + splats, 0));
    const staging = profile ? takeReadback(surfaceTimestamps * 8 + 2 * surfaceCountBytes) : null;
    const countsAt = surfaceTimestamps * 8;
    if (isListed) stage(encoder, pageCull.settings, pageCull.settingsOf(pages));

    encodeSurfaceProjection(encoder, workspace, first, isListed ? listing.seen : listing.none, timestamps(profile, 0));
    drawSurface(encoder, workspace, target, normal, { clear: { color: clear, depth: true }, timing: timestamps(profile, 4) });
    if (staging) copySurfaceCounts(encoder, workspace, isListed, staging, countsAt);
    if (isListed) {
      encodeSurfaceProjection(encoder, workspace, [listed], listing.uncovered, timestamps(profile, 2), pass => depthPyramid.encode(pass, target));
      drawSurface(encoder, workspace, target, normal, { clear: { color: false, depth: false }, timing: timestamps(profile, 6) });
      if (staging) copySurfaceCounts(encoder, workspace, isListed, staging, countsAt + surfaceCountBytes);
    }
    if (!staging) return null;
    if (timed) for (const at of isListed ? [0, 2, 4, 6] : [0, 4]) {
      encoder.resolveQuerySet(query, at, 2, resolved, at / 2 * resolveAlignment);
      encoder.copyBufferToBuffer(resolved, at / 2 * resolveAlignment, staging, at * 8, 16);
    }
    return readSurfaceProfile(staging, isListed, loose.reduce((total, { splats }) => total + splats, 0));
  }

  function resizePages(pageCapacity) {
    pageCull.resize(pageCapacity);
    if (work) work.bindings = new WeakMap();
  }

  function splitFor(workspace, sceneryCount, movingCount) {
    const { rowsPerAlignment, stride, ellipses, ellipseRows } = workspace;
    const start = Math.ceil(sceneryCount / rowsPerAlignment) * rowsPerAlignment;
    if (start + movingCount > ellipseRows) return null;
    const previous = workspace.split;
    if (previous?.start === start && previous.scenery.capacity >= sceneryCount && previous.moving.capacity >= movingCount)
      return previous;
    const pool = storage();
    try {
      const scenery = sortBuffers(sortCapacity(sceneryCount), pool.allocate);
      const moving = sortBuffers(sortCapacity(movingCount), pool.allocate);
      const offset = start * stride;
      scenery.ellipses = { buffer: ellipses, size: offset };
      moving.ellipses = { buffer: ellipses, offset, size: (ellipseRows - start) * stride };
      const settings = pool.allocate('Gaussian merge offsets', 16, usage.UNIFORM, true);
      new Uint32Array(settings.getMappedRange())[0] = start;
      settings.unmap();
      const merge = group(mergeDepth, scenery.keys, moving.keys, scenery.draw, moving.draw,
        workspace.keys, workspace.draw, settings);
      const next = { start, scenery, moving, merge,
        get bytes() { return pool.bytes + (scenery.radix?.bytes ?? 0) + (moving.radix?.bytes ?? 0); },
        destroy() { scenery.destroyRadix(); moving.destroyRadix(); pool.destroy(); }, retained: null };
      if (previous) retired.push(previous);
      workspace.split = next;
      return next;
    } catch (error) {
      pool.destroy();
      throw error;
    }
  }

  function floatTarget(width, height) {
    if (accumulation?.texture.width === width && accumulation.texture.height === height) return accumulation;
    const texture = device.createTexture({ label: 'Gaussian compensated color',
      size: [width,height], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const view = texture.createView();
    const binding = device.createBindGroup({ layout: resolve.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: view }] });
    if (accumulation) retired.push(accumulation.texture);
    accumulation = { texture, view, binding };
    return accumulation;
  }

  function surfaceDepthView(width, height) {
    if (surfaceDepth?.texture.width !== width || surfaceDepth.texture.height !== height) {
      if (surfaceDepth) retired.push(surfaceDepth.texture);
      const texture = device.createTexture({ label: 'Gaussian surface depth',
        size: [width, height], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT });
      surfaceDepth = { texture, view: texture.createView() };
    }
    return surfaceDepth.view;
  }

  function previewResources(width, height) {
    if (!previewPipeline) {
      const module = shader('Stochastic Gaussian preview', rasterShader(false, false, false, artCamera, false, true));
      previewPipeline = device.createRenderPipeline({
        label: 'Stochastic Gaussian preview', layout: 'auto',
        vertex: { module, entryPoint: 'vertex' },
        fragment: { module, entryPoint: 'fragment', targets: [{ format }] },
        primitive: { topology: 'triangle-strip' },
        multisample: { count: previewSampleCount },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less-equal' }
      });
    }
    if (previewTarget?.width === width && previewTarget?.height === height)
      return previewTarget;
    const texture = { size: [width, height], sampleCount: previewSampleCount, usage: GPUTextureUsage.RENDER_ATTACHMENT };
    let depth, color, next;
    try {
      depth = device.createTexture({ ...texture, format: 'depth32float', label: 'Gaussian preview depth' });
      color = device.createTexture({ ...texture, format, label: 'Gaussian preview multisample color' });
      next = { width, height, depth, depthView: depth.createView(), color, colorView: color.createView(),
        bytes: width * height * previewSampleCount * 8,
        destroy() { depth.destroy(); color.destroy(); } };
    } catch (error) {
      depth?.destroy();
      color?.destroy();
      throw error;
    }
    previewTarget?.destroy();
    previewTarget = next;
    return previewTarget;
  }

  function timestamps(profile, first, last = first + 1) {
    return profile && query && (first !== null || last !== null) ? {
      timestampWrites: { querySet: query, ...(first !== null && { beginningOfPassWriteIndex: first }),
        ...(last !== null && { endOfPassWriteIndex: last }) }
    } : {};
  }

  function encodeProjection(encoder, workspace, handles, count, selectPipeline, timing, preview = false, pyramid) {
    const radix = preview ? null : workspace.useRadix(count, handles);
    radix?.prepare(handles, drawnCount);
    encoder.copyBufferToBuffer(emptyDraw, 0, workspace.draw, 0, drawBytes);
    const visibility = encoder.beginComputePass({ label: 'Project and cull', ...timing });
    let pipeline;
    if (pyramid && workspace.pyramid!==pyramid) {
      workspace.pyramid=pyramid;
      workspace.occlusionBindings=new WeakMap();
    }
    if (pyramid && (workspace.occlusionRadixPyramid!==pyramid || workspace.occlusionRadix!==radix)) {
      workspace.occlusionRadixPyramid=pyramid;
      workspace.occlusionRadix=radix;
      workspace.occlusionRadixBindings=new WeakMap();
    }
    function dispatch(handle, chunk, standard, cull) {
      const occlusion = pyramid && chunk.bounds && chunk.selectedCount == null;
      const next = occlusion ? cull() : standard;
      if (next!==pipeline) { visibility.setPipeline(next); pipeline=next; }
      const bindings = occlusion ? (radix ? workspace.occlusionRadixBindings : workspace.occlusionBindings) :
        radix?.bindings ?? workspace.bindings;
      let binding = bindings.get(handle);
      if (!binding) {
        binding = group(pipeline, camera, chunk.points, workspace.ellipses, radix?.seed ?? workspace.keys, workspace.draw,
          ...(adapterUniforms ? [adapterUniforms] : []), ...adapterBindings,
          ...(occlusion ? [chunk.bounds,{binding:6,resource:pyramid},opaqueProjectionBuffer] : []),
          ...(chunk.packed ? [] : [
            { binding: instanceBinding(pointAdapter, Boolean(occlusion)), resource: { buffer: chunk.instances ?? noInstances } },
            { binding: pagesBinding(pointAdapter, Boolean(occlusion)), resource: { buffer: chunk.pages ?? noPages } }
          ]));
        bindings.set(handle, binding);
      }
      visibility.setBindGroup(0, binding);
      if (radix) visibility.setBindGroup(1, radix.placement(pipeline, handle));
      visibility.dispatchWorkgroups(Math.ceil((chunk.selectedCount ?? chunk.count) / (sortTile / 2)));
    }
    // Depth ties use source identities. Radix writes each chunk into a
    // disjoint source-ordered range, so packed and unpacked dispatches can
    // still be grouped by pipeline.
    function projectChunks(packed) {
      const standard = selectPipeline(packed,Boolean(radix));
      let occluded;
      const cull = () => occluded ??= selectPipeline(packed,Boolean(radix),true);
      for (const handle of handles) {
        const chunk = chunks.get(handle);
        if (drawnCount(handle) && Boolean(chunk.packed)===packed) dispatch(handle,chunk,standard,cull);
      }
    }
    projectChunks(false);
    if (handles.some(handle => drawnCount(handle) && chunks.get(handle).packed)) projectChunks(true);
    visibility.end();
    return radix;
  }

  function encodeSort(encoder, workspace, count, radix, timing) {
    const sort = encoder.beginComputePass({ label: 'Sort visible depths', ...timing });
    if (radix) radix.encode(sort, count);
    else {
      const capacity = sortCapacity(count);
      let pipeline;
      for (let i = 0; i < stageCount(capacity); i++) {
        const step = workspace.sortSteps[i];
        if (step.pipeline !== pipeline) sort.setPipeline(pipeline = step.pipeline);
        sort.setBindGroup(0, workspace.sort, step.offsets);
        sort.dispatchWorkgroups(capacity / sortTile);
      }
    }
    sort.end();
  }

  function attachmentView(texture) {
    let view = attachmentViews.get(texture);
    if (!view) attachmentViews.set(texture, view = texture.createView({ mipLevelCount: 1 }));
    return view;
  }

  function beginCommands(encoder) {
    if (encoder === recording) return;
    recording = encoder;
    stagedBytes = 0;
    for (const resource of retired) resource.destroy();
    retired.length = 0;
  }

  function stage(encoder, target, data) {
    const end = stagedBytes + data.byteLength;
    if (end > uniformSource.size) {
      retired.push(uniformSource);
      uniformSource = buffer('Gaussian staged uniforms', Math.max(end, uniformSource.size * 2), usage.COPY_SRC | usage.COPY_DST);
    }
    queue.writeBuffer(uniformSource, stagedBytes, data);
    encoder.copyBufferToBuffer(uniformSource, stagedBytes, target, 0, data.byteLength);
    stagedBytes = end;
  }

  function stageUniforms(encoder, adapterData) {
    stage(encoder, camera, uniform);
    if (adapterUniforms) stage(encoder, adapterUniforms, adapterData);
  }

  function takeReadback(size) {
    const spare = readbacks.pop();
    if (spare?.size >= size) return spare;
    spare?.destroy();
    return buffer('Gaussian profile readback', size, usage.COPY_DST | usage.MAP_READ);
  }

  async function readProfile(staging, report, selective, timestampCount, sampledVisibility) {
    await null;
    try {
      await staging.mapAsync(GPUMapMode.READ);
      const bytes = staging.getMappedRange();
      const offset = timestampCount * 8;
      const visible = new Uint32Array(bytes, offset, 1)[0];
      let gpuMs = null;
      if (timed) {
        const ticks = new BigUint64Array(bytes, 0, timestampCount);
        const ms = at => Number(ticks[at + 1] - ticks[at]) / 1e6;
        gpuMs = { projectionCull: report.projectionReused ? 0 : ms(0),
          sorting: report.projectionReused || report.stochasticPreview ? 0 : ms(2), raster: ms(4) };
        if (sampledVisibility) gpuMs.chunkVisibility = ms(6);
        else if (report.opaqueDepthCull) gpuMs.opaqueDepthPyramid = ms(6);
        else if (timestampCount === 8) {
          gpuMs.highRaster = ms(4);
          gpuMs.nativeRaster = ms(6);
          gpuMs.raster = Number(ticks[7] - ticks[4]) / 1e6;
        }
      }
      const result = { ...report, visible, culled: report.input - visible, sortCapacity: report.stochasticPreview ? 0 : sortCapacity(visible), gpuMs,
        ...(selective && { transparencyReport: selective.read(bytes, offset + wordBytes) }) };
      staging.unmap();
      if (disposed) staging.destroy();
      else readbacks.push(staging);
      return result;
    } catch (error) {
      staging.destroy();
      throw error;
    }
  }

  function validTarget(texture, expectedFormat) {
    return texture?.createView && texture.format === expectedFormat && texture.dimension === '2d' &&
      texture.sampleCount === 1 && texture.depthOrArrayLayers === 1 && (texture.usage & GPUTextureUsage.RENDER_ATTACHMENT);
  }

  function renderChunks(target, world, handles, frame = {}, upload = emptyUpload) {
    assertOpen();
    if (!Array.isArray(handles)) throw new TypeError('Expected an array of resident Gaussian chunks');
    const atlas = frame.footprintAtlas===undefined ? emptyAtlas : atlases.get(frame.footprintAtlas);
    if (!atlas) throw new TypeError('Draw needs a resident footprint atlas from this renderer');
    let input = 0, movingCount = 0, bounded = 0;
    const orders = new Set();
    for (const handle of handles) {
      const chunk = chunks.get(handle);
      if (!chunk || orders.has(handle.order))
        throw new TypeError('Draw chunks must be resident on this renderer with unique order IDs');
      if (chunk.footprints && atlas===emptyAtlas)
        throw new TypeError('Drawing custom footprints needs their atlas');
      orders.add(handle.order);
      const count = drawnCount(handle);
      input += count;
      if (chunk.bounds) bounded += count;
      if (chunk.transient) movingCount += count;
    }
    if (input > maxSplats) throw new RangeError('Draw exceeds this WebGPU Gaussian renderer’s splat limit');
    const { width, height } = target;
    const { depth, nativeColor, nativeDepth, nativeVeil, normal, opaqueDepth } = frame;
    const contour = nativeColor !== undefined || nativeDepth !== undefined || nativeVeil !== undefined;
    if (!validTarget(target, format)) throw new TypeError('Supply a single-sampled 2D render target in the renderer format');
    if (normal !== undefined) throw new TypeError('Enable surface mode when creating the Gaussian renderer');
    if (contour && !contours) throw new TypeError('Enable contours when creating the Gaussian renderer');
    if (contour && (!validTarget(depth, 'rgba8unorm') || !validTarget(nativeDepth, 'rgba16float') ||
        !validTarget(nativeColor, format) || !validTarget(nativeVeil, 'r8unorm') || depth.width !== width || depth.height !== height ||
        nativeColor.width * 2 !== width || nativeColor.height * 2 !== height ||
        [nativeDepth, nativeVeil].some(native => native.width !== nativeColor.width || native.height !== nativeColor.height) ||
        new Set([target, depth, nativeColor, nativeDepth, nativeVeil]).size !== 5))
      throw new TypeError('Contours need distinct color, RGBA8 depth and R8 veil targets at native and double resolution');
    const filter = frame.gaussianFilter ?? world.look?.gaussianFilter;
    const setting = gaussianFilter.prepare(filter);
    const view = makeCamera(world, frame, contour ? nativeColor.width : width, contour ? nativeColor.height : height);
    const automatic = setting?.automatic === true && !view.ortho;
    const ray = (setting?.ray === true || automatic) && !view.ortho;
    const local = (frame.splatOrder ?? world.look?.splatOrder) === 'selective';
    if (opaqueDepth !== undefined) {
      validateOpaqueDepth(opaqueDepth, target);
      if (frame.cameraSnapshot === undefined)
        throw new TypeError('Opaque depth needs the camera snapshot used to render it');
      if (contour || local || setting?.compensated || setting?.pixelArea)
        throw new TypeError('Opaque depth needs center-depth ordering and uncompensated coverage without contours');
    }
    if (contour && (ray || local || setting?.compensated || setting?.pixelArea))
      throw new TypeError('Contours use affine projection with center-depth ordering and uncompensated coverage');
    if (local && setting?.pixelArea)
      throw new TypeError('Pixel-area filtering requires center-depth ordering');
    const encoder = frame.encoder ?? device.createCommandEncoder({ label: 'Draw Gaussian splats' });
    beginCommands(encoder);
    const workspace = workFor(input, ray, local, contour);
    const { draw } = workspace;
    const project = contour ? contourProject : local ? (ray ? localRayProjection : localProjection) : (ray ? rayProjection : projection);
    function selectPipeline(packed, radix, cullOpaque) {
      if (cullOpaque) {
        const index = Number(packed)+2*Number(radix);
        return opaqueProjects[index] ??= device.createComputePipeline({ layout:'auto',compute:{
          module:shader('Project Gaussian groups with opaque depth',
            projectionShader(false,false,false,undefined,artCamera,packed,radix,true)),entryPoint:'main'
        }});
      }
      if (!packed && !radix) return project;
      const cache = radix ? radixProjects : packedProjects;
      let variants = cache.get(project);
      if (!variants) { variants = []; cache.set(project, variants); }
      const index = Number(packed);
      if (!variants[index]) {
        const label = radix ? 'Project Gaussian radix keys' : 'Project packed Gaussian scenery';
        const module = shader(label, projectionShader(ray, local, contour, pointAdapter, artCamera, packed, radix));
        variants[index] = device.createComputePipeline({ label, layout: 'auto', compute: { module, entryPoint: 'main' } });
      }
      return variants[index];
    }
    const pyramid = opaqueDepth && opaqueDepthCull && frame.opaqueDepthCull!==false && bounded >= sortTile/2 && !ray &&
      (opaqueDepth.usage & GPUTextureUsage.TEXTURE_BINDING) &&
      (opaquePyramid ??= createGaussianDepthPyramid(device)).prepare(width,height);
    const [r,g,b] = frame.background ?? world.bg;
    const background = [r/255,g/255,b/255,1];
    const rasterMode = frame.gaussianRaster ?? world.look?.gaussianRaster;
    const wantsPreview = !opaqueDepth && (frame.gaussianPreview ?? world.look?.gaussianPreview) === 'stochastic' &&
      frame.navigating === true && input > 0 &&
      !ray && !local && !contour && !pointAdapter && !setting?.compensated && !setting?.pixelArea &&
      (format === 'rgba8unorm' || format === 'bgra8unorm');
    const preview = wantsPreview ? previewResources(width, height) : null;
    const paired = rasterMode === 'tiles-paired';
    const row = rasterMode === 'tiles-row';
    const tiled = rasterMode === 'tiles' || paired || row;
    const tiles = !opaqueDepth && !preview && tiled && canTile && input > 0 && !ray && !local && !contour && !setting?.compensated && !setting?.pixelArea &&
      atlas === emptyAtlas && background.every(channel => channel >= 0 && channel <= 1) &&
      (tileRaster ??= createGaussianTiles(device, resolve, group)).prepare(workspace, input, width, height);
    if (tiles) tileRaster.setBackground(tiles, background);
    if (local && frame.opaqueSurface === target)
      throw new TypeError('Use a separate texture for the opaque transparency surface');
    const selective = local ? selectiveDraw.prepare(width,height,
      transparencySettings.prepare(frame.selectiveTransparency ?? world.look?.selectiveTransparency),
      frame.opaqueSurface,background,!!frame.profile) : null;
    uniform.set(view.view);
    const variance = contour ? filter?.variance ?? pointAdapter?.variance ?? .15 : setting?.pixelArea ? -1 : setting?.variance ?? -1;
    uniform.set([width / 2, height / 2, height / (2 * view.tangent), +view.ortho, frame.clipNear ?? view.clipNear, view.clipFar,
      variance, setting?.pixelArea ? 2 : 4 * Number(automatic) + Number(!!setting?.compensated)], 16);
    if (artCamera) {
      const [near, far] = view.depthRange;
      const art = frame.art ?? [0, near, Math.max(far - near, .00001), 0];
      if (art.length !== 4 || !Array.from(art).every(Number.isFinite) || art[2] <= 0)
        throw new TypeError('Gaussian art uniforms need four finite numbers and a positive depth span');
      uniform.set(art, 24);
      const sun = frame.sun ?? [0, 0, 0, 0];
      if (sun.length !== 4 || !Array.from(sun).every(Number.isFinite))
        throw new TypeError('Gaussian sun uniform needs four finite numbers');
      uniform.set(sun, 28);
    }
    const adapterData = adapterUniforms && pointAdapter.uniforms(frame);
    if (adapterUniforms && (!ArrayBuffer.isView(adapterData) || adapterData.byteLength !== adapterBytes))
      throw new TypeError('Gaussian point adapter returned the wrong uniform byte length');

    // The workspace owns one projection. Raster-only inputs do not affect it.
    // A custom point adapter may read textures written by the caller between draws.
    const sameView = workspace.view && uniformWords.every((word, i) => word === workspace.view[i]);
    const projectionReused = !pyramid && !!sameView && workspace.preview === Boolean(preview) && sameHandles(workspace.projected, handles);
    let cameraUpload, staticOrderReused = false, binned = false;
    const dirtyCloth = [];
    let depthUpload;
    if (opaqueDepth) {
      const matrix = view.projection;
      const coefficients = [matrix[10], matrix[14], matrix[11], matrix[15]];
      if (!opaqueProjectionBuffer || coefficients.some((value,i)=>value!==opaqueProjection[i])) {
        const time = performance.now();
        opaqueProjectionBuffer ??= buffer('Gaussian opaque depth projection',opaqueProjection.byteLength,usage.UNIFORM|usage.COPY_DST);
        opaqueProjection.set(coefficients);
        queue.writeBuffer(opaqueProjectionBuffer,0,opaqueProjection);
        depthUpload={bytes:opaqueProjection.byteLength,cpuMs:performance.now()-time};
      }
    }
    if (!projectionReused) {
      tileRaster?.invalidate();
      workspace.projected = null;
      const computeEncoder = pointAdapter || frame.encoder ? encoder : device.createCommandEncoder({ label: 'Gaussian visibility and depth order' });
      const time = performance.now();
      stageUniforms(computeEncoder, adapterData);
      cameraUpload = { bytes: uniformBytes, cpuMs: performance.now() - time };

      if (pyramid) opaquePyramid.encode(computeEncoder,opaqueDepth,timestamps(frame.profile,6));
      for (const handle of handles) {
        const cloth = chunks.get(handle).cloth;
        if (cloth?.dirty) dirtyCloth.push(cloth);
      }
      if (dirtyCloth.length) {
        const deformation = computeEncoder.beginComputePass({ label: 'Pose cloth Gaussian chunks',
          ...timestamps(frame.profile, 0, null) });
        for (const cloth of dirtyCloth) cloth.encode(deformation);
        deformation.end();
      }
      const startProjection = dirtyCloth.length ? null : 0;
      const sceneryCount = input - movingCount;
      const split = !pyramid && !preview && sameView && mergeDepth && !ray && !local && sceneryCount >= minRetainedSplats &&
        movingCount > 0 && movingCount * 4 <= sceneryCount && splitFor(workspace, sceneryCount, movingCount);
      let retained;
      if (split) {
        const scenery = [], moving = [];
        for (const handle of handles) (chunks.get(handle).transient ? moving : scenery).push(handle);
        staticOrderReused = sameHandles(split.retained, scenery);
        let sceneryRadix;
        if (!staticOrderReused) {
          split.retained = null;
          sceneryRadix = encodeProjection(computeEncoder, split.scenery, scenery, sceneryCount, selectPipeline,
            timestamps(frame.profile, startProjection, null));
        }
        const movingRadix = encodeProjection(computeEncoder, split.moving, moving, movingCount, selectPipeline,
          timestamps(frame.profile, staticOrderReused ? startProjection : null, 1));
        if (!staticOrderReused) encodeSort(computeEncoder, split.scenery, sceneryCount, sceneryRadix, timestamps(frame.profile, 2, null));
        encodeSort(computeEncoder, split.moving, movingCount, movingRadix, staticOrderReused ? timestamps(frame.profile, 2, null) : {});
        const merge = computeEncoder.beginComputePass({ label: 'Merge Gaussian depth runs', ...timestamps(frame.profile, null, 3) });
        merge.setPipeline(mergeDepth);
        merge.setBindGroup(0, split.merge);
        merge.dispatchWorkgroups(Math.ceil(input / mergeTile));
        merge.end();
        retained = scenery;
      } else {
        if (workspace.split) workspace.split.retained = null;
        const radix = encodeProjection(computeEncoder, workspace, handles, input, selectPipeline,
          timestamps(frame.profile, startProjection, 1), Boolean(preview), pyramid);
        if (!preview) encodeSort(computeEncoder, workspace, input, radix, timestamps(frame.profile, 2));
      }
      if (computeEncoder !== encoder) {
        if (tiles) tileRaster.bin(computeEncoder, tiles, input, timestamps(frame.profile, 4, null));
        queue.submit([computeEncoder.finish()]);
        for (const cloth of dirtyCloth) cloth.dirty = false;
        if (tiles) binned = tiles.ready = true;
        if (split) split.retained = retained;
        workspace.view ??= new Uint32Array(uniformWords.length);
        workspace.view.set(uniformWords);
        workspace.projected = pyramid ? null : handles.slice();
        workspace.preview = Boolean(preview);
      }
    }

    const output = attachmentView(target);
    if (preview) {
      if (workspace.previewAtlas !== atlas) {
        workspace.previewAtlas = atlas;
        workspace.previewBindings = group(previewPipeline, camera, workspace.ellipses, workspace.keys, atlas);
      }
      const pass = encoder.beginRenderPass({
        label: 'Rasterize stochastic Gaussian preview', ...timestamps(frame.profile, 4),
        colorAttachments: [{ view: preview.colorView, resolveTarget: output,
          loadOp: 'clear', clearValue: background, storeOp: 'discard' }],
        depthStencilAttachment: { view: preview.depthView, depthLoadOp: 'clear', depthClearValue: 1, depthStoreOp: 'discard' }
      });
      pass.setPipeline(previewPipeline);
      pass.setBindGroup(0, workspace.previewBindings);
      pass.drawIndirect(draw, 0);
      pass.end();
    } else if (tiles) {
      if (!tiles.ready) {
        const binEncoder = device.createCommandEncoder({ label: 'Bin Gaussian screen tiles' });
        tileRaster.bin(binEncoder, tiles, input, timestamps(frame.profile, 4, null));
        queue.submit([binEncoder.finish()]);
        binned = tiles.ready = true;
      }
      tileRaster.draw(encoder, tiles, output, binned ? {} : timestamps(frame.profile, 4, null),
        timestamps(frame.profile, null, 5), row ? 4 : paired ? 2 : 1);
    } else if (selective) {
      const rasterTimes = frame.profile && query ? {timestampWrites:{querySet:query,beginningOfPassWriteIndex:4}} : {};
      const finishTimes = frame.profile && query ? {timestampWrites:{querySet:query,endOfPassWriteIndex:5}} : {};
      selective.draw(encoder,workspace,camera,atlas,output,rasterTimes,finishTimes);
    } else if (contour) {
      if (workspace.atlas !== atlas) {
        workspace.atlas = atlas;
        workspace.contourBindings = workspace.drawModes.map(mode => group(mode, camera, workspace.ellipses, workspace.keys, atlas));
      }
      const loadOp = (frame.clear ?? true) ? 'clear' : 'load';
      const drawGrid = (color, depthTarget, grid, veilTarget) => {
        const pass = encoder.beginRenderPass({
          label: grid ? 'Rasterize native contours' : 'Rasterize supersampled contours',
          ...timestamps(frame.profile, 4 + grid * 2),
          colorAttachments: [
            { view: color, clearValue: background, loadOp, storeOp: 'store' },
            { view: attachmentView(depthTarget), clearValue: [1, 0, 0, 1], loadOp, storeOp: 'store' },
            ...(veilTarget ? [{ view: attachmentView(veilTarget), clearValue: [0, 0, 0, 0], loadOp, storeOp: 'store' }] : [])
          ]
        });
        pass.setPipeline(workspace.drawModes[grid]);
        pass.setBindGroup(0, workspace.contourBindings[grid]);
        pass.drawIndirect(draw, 0);
        pass.end();
      };
      drawGrid(output, depth, 0);
      drawGrid(attachmentView(nativeColor), nativeDepth, 1, nativeVeil);
    } else {
      const area = setting?.pixelArea;
      const modes = opaqueDepth ? opaqueDepthPipelines(ray) : area ? pixelAreaPipelines() : workspace.drawModes;
      const loadOp = opaqueDepth ? 'load' : (frame.clear ?? true) ? 'clear' : 'load';
      const floating = (setting?.compensated || area) && resolve ? floatTarget(width,height) : null;
      const pass = encoder.beginRenderPass({
        label: 'Rasterize visible ellipses', ...timestamps(frame.profile, 4),
        colorAttachments: [{
          view: floating?.view ?? output, storeOp: 'store',
          loadOp, ...(loadOp === 'clear' && { clearValue: background })
        }],
        ...(opaqueDepth && { depthStencilAttachment: {
          view: opaqueDepth.createView({ mipLevelCount: 1 }), depthReadOnly: true
        } })
      });
      if (workspace.atlas!==atlas || workspace.rasterModes!==modes) {
        workspace.atlas=atlas;
        workspace.rasterModes=modes;
        workspace.raster=opaqueDepth
          ? group(modes[0],camera,workspace.ellipses,workspace.keys,atlas,opaqueProjectionBuffer)
          : group(modes[0],camera,workspace.ellipses,workspace.keys,atlas);
        workspace.floating=modes[1]&&group(modes[1],camera,workspace.ellipses,workspace.keys,atlas);
      }
      pass.setPipeline(modes[floating ? 1 : 0]);
      pass.setBindGroup(0, floating ? workspace.floating : workspace.raster);
      pass.drawIndirect(draw, 0);
      pass.end();
      if (floating) {
        const finish = encoder.beginRenderPass({ label: 'Resolve Gaussian float color',
          colorAttachments: [{ view: output, loadOp: 'clear', storeOp: 'store' }] });
        finish.setPipeline(resolve);
        finish.setBindGroup(0, floating.binding);
        finish.draw(3);
        finish.end();
      }

    }

    const readVisibility = frame.visibilityFeedback && input > 0 && !opaqueDepth && !ray && !local && !contour && !pointAdapter &&
      !setting?.compensated && !setting?.pixelArea &&
      (visibilityProbe ??= createGaussianVisibility(device, camera, artCamera, group))
        .encode(encoder, workspace, atlas, width, height, timestamps(frame.profile, 6));
    let staging;
    const timestampCount = timed ? (contour || readVisibility || pyramid ? 8 : 6) : 0;
    if (frame.profile) {
      const offset = timestampCount * 8;
      staging = takeReadback(offset + wordBytes + (selective?.statBytes ?? 0));
      if (timed) {
        if (preview && !projectionReused) {
          encoder.resolveQuerySet(query, 0, 2, resolved, 0);
          encoder.copyBufferToBuffer(resolved, 0, staging, 0, 16);
        }
        const first = projectionReused || preview ? 4 : 0;
        encoder.resolveQuerySet(query, first, timestampCount - first, resolved, 0);
        encoder.copyBufferToBuffer(resolved, 0, staging, first * 8, offset - first * 8);
      }
      encoder.copyBufferToBuffer(draw, wordBytes, staging, offset, wordBytes);
      if (selective) encoder.copyBufferToBuffer(selective.stats,0,staging,offset+wordBytes,selective.statBytes);
    }
    if (!frame.encoder) queue.submit([encoder.finish()]);
    if (pointAdapter || frame.encoder) for (const cloth of dirtyCloth) cloth.dirty = false;
    if (depthUpload) {
      cameraUpload ??= { ...emptyUpload };
      cameraUpload.bytes+=depthUpload.bytes;
      cameraUpload.cpuMs+=depthUpload.cpuMs;
    }
    const report = { input, cloudUpload: { ...upload }, cameraUpload: cameraUpload ?? { ...emptyUpload },
      projectionReused, staticOrderReused,
      workBytes: workspace.bytes + (workspace.split?.bytes ?? 0) + (tileRaster?.bytes ?? 0) +
        (previewTarget?.bytes ?? 0) + (visibilityProbe?.bytes ?? 0) + (opaquePyramid?.bytes ?? 0),
      ...(pyramid && { opaqueDepthCull: true }),
      ...(preview && { stochasticPreview: true }),
      ...(frame.visibilityFeedback && { visibilityFeedback: readVisibility ? readVisibility() : Promise.resolve(null) }),
      ...(tiles && { tiledRaster: true, ...(paired && { pairedRaster: true }), ...(row && { rowRaster: true }) }),
      ...(setting && { gaussianFilter: setting }), ...(local && { transparencyUniformBytes:64 }) };
    return staging ? readProfile(staging, report, selective, timestampCount, Boolean(readVisibility)) : report;
  }

  function render(target, frame = {}) {
    assertOpen();
    if (!scene) throw new Error('Load a Gaussian world before rendering');
    const result = renderChunks(target, scene.world, [scene.handle], frame, cloudUpload);
    cloudUpload = emptyUpload;
    return result;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const handle of chunks.keys()) handle.dispose();
    arena?.dispose();
    for (const handle of atlases.keys()) handle.dispose();
    emptyAtlas.destroy();
    tileRaster?.dispose();
    visibilityProbe?.dispose();
    emptyDraw.destroy();
    noInstances.destroy();
    noPages.destroy();
    if (surface) {
      noMarks.destroy();
      emptySurfaceDraw.destroy();
      pageCull.dispose();
    }
    work?.destroy();
    opaquePyramid?.dispose();
    accumulation?.texture.destroy();
    surfaceDepth?.texture.destroy();
    previewTarget?.destroy();
    for (const resource of [...retired, ...readbacks]) resource.destroy();
    uniformSource.destroy();
    selectiveDraw.dispose();
    camera.destroy();
    opaqueProjectionBuffer?.destroy();
    if (adapterUniforms) adapterUniforms.destroy();
    query?.destroy();
    resolved?.destroy();
  }
  return Object.freeze({ setWorld, render, uploadChunk, uploadPackedChunk, updateChunk, updateChunkRange, writeChunkRange, clearChunkRange, copyChunkRange, selectPages, createInstancedChunk,
    ...(surface ? { renderSurface, growChunk, resizePages, writePageBoxes: pageCull.writeBoxes } : { renderChunks }),
    updateInstances, uploadClothChunk, updateClothChunk,
    ...(arena && { chunkArenaStats:arena.stats }),
    createFootprintAtlas, dispose, format, maxSplats, timestamps: timed, chunkVisibility: !pointAdapter,
    ...(opaqueDepthCull && !pointAdapter && {chunkBoundsBytes}) });
}
