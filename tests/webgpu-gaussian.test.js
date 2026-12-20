const assert = require('node:assert/strict');
const test = require('node:test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');

test('WebGPU keeps a multi-tile Gaussian order deterministic after offscreen culling', {
  skip: !process.env.INK_TEST_WEBGPU || typeof WebSocket !== 'function', timeout: 25000
}, async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ink-gaussian-gpu-'));
  const browser = path.join(temp, 'profile');
  const filename = path.join(temp, 'fixture.html');
  const url = pathToFileURL(filename).href;
  const moduleURL = pathToFileURL(path.resolve(__dirname, '../webgpu.mjs')).href;
  const shaderURL = pathToFileURL(path.resolve(__dirname, '../src/webgpu/gaussian-shaders.mjs')).href;
  const packedURL = pathToFileURL(path.resolve(__dirname, '../src/gaussian-packed-chunk.mjs')).href;
  const viewURL = pathToFileURL(path.resolve(__dirname, '../src/webgl/view.mjs')).href;
  fs.writeFileSync(filename, `<!doctype html><script type="module">
  import { createGaussianSplatRenderer, createGaussianWashRenderer, createGaussianContourResolve, decodeGaussianPly, gaussianSplatWorld } from ${JSON.stringify(moduleURL)};
  import { mergeDepthShader, mergeTile, instanceFloats } from ${JSON.stringify(shaderURL)};
  import { encodePackedGaussianChunk } from ${JSON.stringify(packedURL)};
  import { captureCamera, makeCamera } from ${JSON.stringify(viewURL)};
  const checkMerge = ${checkMerge.toString()};
  const checkRadixOrder = ${checkRadixOrder.toString()};
  const checkOpacityBounds = ${checkOpacityBounds.toString()};
  const checkOpaqueDepth = ${checkOpaqueDepth.toString()};
  const checkGaussianWash = ${checkGaussianWash.toString()};
  window.run = (${fixture.toString()})({ createGaussianSplatRenderer, createGaussianContourResolve, decodeGaussianPly,
    gaussianSplatWorld, checkMerge, checkRadixOrder, checkOpacityBounds, mergeDepthShader, mergeTile, instanceFloats, encodePackedGaussianChunk,
    checkOpaqueDepth, checkGaussianWash, createGaussianWashRenderer, captureCamera, makeCamera });
  </script>`);
  const chrome = spawn(process.env.INK_TEST_WEBGPU, ['--headless', '--no-first-run', '--disable-background-networking',
    '--allow-file-access-from-files', '--enable-unsafe-webgpu', '--remote-debugging-port=0',
    '--user-data-dir=' + browser, url], { stdio: 'ignore' });
  let socket;
  t.after(async () => {
    socket?.close();
    if (chrome.exitCode === null && chrome.signalCode === null) {
      const closing = once(chrome, 'exit');
      chrome.kill();
      await closing;
    }
    fs.rmSync(temp, { force: true, recursive: true });
  });
  const portFile = path.join(browser, 'DevToolsActivePort');
  let page;
  for (let i = 0; i < 120 && !page; i++) {
    if (fs.existsSync(portFile)) {
      const [port] = fs.readFileSync(portFile, 'utf8').split('\n');
      const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list', { signal: t.signal })).json();
      page = pages.find(row => row.url === url);
    }
    if (!page) await delay(30);
  }
  assert(page, 'Chrome did not open the WebGPU fixture');
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await once(socket, 'open', { signal: t.signal });
  const reply = once(socket, 'message', { signal: t.signal });
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
    expression: "(async()=>{while(!window.run) await new Promise(r=>setTimeout(r,20)); return await window.run})()",
    awaitPromise: true, returnByValue: true
  } }));
  const [event] = await reply;
  const response = JSON.parse(event.data);
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  assert.equal(response.result.exceptionDetails, undefined, JSON.stringify(response.result.exceptionDetails));
  const { first, empty, rasterOnly, edge, small, repeated, alternate, split, filtered, pixelArea, exact, automatic, projected, local, trimmed, resident,
    contours, merge, radix, opacityBounds, packed, tiles, preview, feedback, cloth, sharedDepth, occlusion, wash, validation } = response.result.result.value;
  assert.equal(validation, null);
  assert.deepEqual(wash.hidden, [0, 0, 0, 255]);
  assert.deepEqual(wash.empty, wash.hidden);
  assert.notEqual(wash.first[0], wash.moved[0]);
  assert(Math.abs(wash.first[0] - wash.expected[0]) <= 1);
  assert(Math.abs(wash.moved[0] - wash.expected[1]) <= 1);
  assert(wash.invalid && wash.disposed);
  for (const result of sharedDepth) {
    assert.deepEqual(result.hidden, [32, 64, 128, 255]);
    assert(result.open[0] > 210 && result.open[2] < 20, String(result.open));
    assert(result.foreground[1] > 210 && result.foreground[0] < 10, String(result.foreground));
    assert.deepEqual(result.empty, result.hidden);
    assert.equal(result.geometryReused, true);
    assert.equal(result.visible, 1);
  }
  assert.equal(occlusion.blocked.report.opaqueDepthCull,true);
  assert.equal(occlusion.blocked.report.visible,0);
  assert.deepEqual(occlusion.blocked.pixel,[32,64,128,255]);
  assert.equal(occlusion.revealed.report.visible,384);
  assert.deepEqual(occlusion.revealed.pixel,occlusion.ordinary.pixel);
  assert.equal(occlusion.ordinary.report.opaqueDepthCull,undefined);
  assert.equal(occlusion.forced.report.visible,384);
  assert.deepEqual(occlusion.forced.pixel,occlusion.blocked.pixel);
  assert.equal(occlusion.edited.report.visible,256);
  assert(occlusion.edited.pixel[2]>230);
  assert.deepEqual(feedback.covered.map(([owner]) => owner), [0xffffffff]);
  assert(feedback.covered[0][1] > 0);
  assert.deepEqual(feedback.revealed.map(([owner]) => owner), [0]);
  assert.equal(feedback.samePixels, true);
  assert.equal(feedback.unsupported, null);
  assert.equal(cloth.first.profile.visible, 1);
  assert.deepEqual(cloth.first.pixel, cloth.reference.pixel);
  assert(cloth.first.pixel[2] > 245);
  assert.equal(cloth.cached.profile.projectionReused, true);
  assert.equal(cloth.upload, 48);
  assert.equal(cloth.hidden.profile.projectionReused, false);
  assert.equal(cloth.hidden.profile.visible, 0);
  assert.deepEqual(cloth.restored.pixel, cloth.reference.pixel);
  assert.equal(cloth.invalid, true);
  assert.equal(cloth.disposed, true);
  assert.equal(first.profile.visible, 692);
  assert.equal(first.profile.sortCapacity, 1024);
  assert.equal(first.profile.culled, 3);
  assert(first.pixel[2] > 245 && first.pixel[0] < 12 && first.pixel[1] < 12, String(first.pixel));
  assert.equal(first.profile.cloudUpload.bytes, 695 * 64);
  assert.equal(first.profile.cameraUpload.bytes, 96);
  for (const value of Object.values(first.profile.gpuMs ?? {})) assert(value >= 0);
  assert.equal(empty.profile.visible, 0);
  assert.equal(empty.profile.sortCapacity, 0);
  assert.deepEqual(empty.pixel, [10, 20, 30, 255]);
  assert.equal(empty.profile.projectionReused, false);
  assert.equal(rasterOnly.profile.projectionReused, true);
  assert.equal(rasterOnly.profile.cameraUpload.bytes, 0);
  assert.deepEqual(rasterOnly.pixel, [32, 64, 128, 255]);
  if (rasterOnly.profile.gpuMs) {
    assert.equal(rasterOnly.profile.gpuMs.projectionCull, 0);
    assert.equal(rasterOnly.profile.gpuMs.sorting, 0);
    assert(rasterOnly.profile.gpuMs.raster >= 0);
  }
  assert.equal(small.profile.visible, 1);
  assert.equal(small.profile.sortCapacity, 256);
  assert(small.pixel[0] > 245, String(small.pixel));
  assert.equal(edge.profile.visible, 1);
  assert(edge.pixel[0] > 45, String(edge.pixel));
  assert.equal(repeated.profile.visible, 692);
  assert.equal(repeated.profile.cloudUpload.bytes, 0);
  assert.deepEqual(repeated.pixel, first.pixel);
  assert.equal(tiles.first.profile.tiledRaster, true);
  assert.equal(tiles.first.profile.visible, first.profile.visible);
  assert.equal(tiles.first.profile.projectionReused, true);
  assert(tiles.first.pixel.every((channel, index) => Math.abs(channel - first.pixel[index]) <= 1));
  assert.deepEqual(tiles.cached.pixel, tiles.first.pixel);
  assert.equal(tiles.cached.profile.projectionReused, true);
  assert.equal(tiles.clearedAfterPan, true);
  assert.equal(tiles.empty.profile.visible, 0);
  assert.deepEqual(tiles.empty.pixel, [32, 64, 128, 255]);
  assert.deepEqual(tiles.emptyRightHalf.pixel, [32, 64, 128, 255]);
  assert.equal(tiles.empty.profile.tiledRaster, true);
  assert.equal(tiles.empty.profile.projectionReused, false);
  assert.deepEqual(tiles.restored.pixel, tiles.first.pixel);
  assert.equal(tiles.compensated.profile.tiledRaster, undefined);
  assert.equal(preview.moving.profile.stochasticPreview, true);
  assert.equal(preview.moving.profile.visible, first.profile.visible);
  assert.equal(preview.moving.profile.sortCapacity, 0);
  assert.equal(preview.moving.profile.tiledRaster, undefined);
  if (preview.moving.profile.gpuMs) {
    assert.equal(preview.moving.profile.gpuMs.sorting, 0);
    assert(preview.moving.profile.gpuMs.projectionCull >= 0);
  }
  assert.equal(preview.repeated.profile.projectionReused, true);
  assert.deepEqual(preview.repeated.pixel, preview.moving.pixel);
  assert.equal(preview.stopped.profile.stochasticPreview, undefined);
  assert.equal(preview.stopped.profile.tiledRaster, true);
  assert.equal(preview.stopped.profile.projectionReused, false);
  assert.equal(preview.sameStoppedPixels, true);
  assert.equal(preview.empty.profile.visible, 0);
  assert.deepEqual(preview.empty.pixel, [32, 64, 128, 255]);
  assert.equal(preview.compensated.profile.stochasticPreview, undefined);
  assert.equal(tiles.paired.profile.tiledRaster, true);
  assert.equal(tiles.paired.profile.pairedRaster, true);
  assert.equal(tiles.paired.profile.projectionReused, true);
  assert.equal(tiles.paired.samePixels, true);
  assert.equal(tiles.pairedEmpty.profile.pairedRaster, true);
  assert.equal(tiles.pairedEmpty.profile.visible, 0);
  assert.deepEqual(tiles.pairedEmpty.pixel, [32, 64, 128, 255]);
  assert.equal(tiles.pairedFallback.profile.pairedRaster, undefined);
  assert.equal(tiles.pairedFallback.profile.tiledRaster, undefined);
  assert.equal(tiles.row.profile.rowRaster, true);
  assert.equal(tiles.row.profile.projectionReused, true);
  assert.equal(tiles.row.samePixels, true);
  assert.equal(tiles.rowEmpty.profile.rowRaster, true);
  assert.equal(tiles.rowEmpty.profile.visible, 0);
  assert.deepEqual(tiles.rowEmpty.pixel, [32, 64, 128, 255]);
  assert.equal(tiles.rowFallback.profile.rowRaster, undefined);
  assert.equal(tiles.rowFallback.profile.tiledRaster, undefined);
  for (const { reference, tiled, paintedPixels, maxDelta } of tiles.ellipseRows) {
    assert.equal(reference.visible, 1);
    assert.equal(tiled.visible, 1);
    assert.equal(tiled.tiledRaster, true);
    assert(paintedPixels > 20, 'The reference ellipse must cover visible pixels');
    assert(maxDelta <= 1, 'Tile bounds dropped visible coverage from a tilted ellipse');
  }

  assert.equal(alternate.profile.visible, 692);
  assert.deepEqual(alternate.pixel, first.pixel);
  assert.deepEqual(split.pixel, first.pixel);
  assert.equal(split.profile.visible, first.profile.visible);
  assert.equal(packed.profile.visible, split.profile.visible);
  assert.deepEqual(packed.pixel, split.pixel);
  assert(opacityBounds.faint > 0 && opacityBounds.faint < 1);
  assert(opacityBounds.threshold > 0 && opacityBounds.threshold < opacityBounds.faint);
  assert(opacityBounds.compensated > 0 && opacityBounds.compensated < 1);
  assert.equal(opacityBounds.opaque, 1);
  assert.equal(radix.dense, 39424);
  assert.equal(radix.split, 39423);
  assert.equal(radix.retained, 39422);
  assert.equal(radix.sparse, 6144);
  assert.equal(radix.empty, 0);
  assert.equal(radix.small, 17);
  assert.equal(merge.checkedKeys, 3639);
  assert.equal(merge.initial.profile.staticOrderReused, false);
  assert.equal(merge.cached.profile.staticOrderReused, true);
  assert.equal(merge.cached.profile.visible, merge.full.profile.visible);
  assert.deepEqual(merge.cached.pixel, merge.full.pixel);
  assert.equal(merge.sceneryEdit.profile.staticOrderReused, false);
  assert.equal(merge.hiddenTransient.profile.staticOrderReused, true);
  assert.equal(merge.hiddenTransient.profile.visible, merge.sceneryEdit.profile.visible - 1);
  assert.equal(merge.cameraMove.profile.staticOrderReused, false);
  assert.equal(resident.rejectedOverflow, true);
  assert.equal(resident.bytesWritten, 64);
  assert.equal(resident.initial.profile.visible, 2);
  assert.equal(resident.unrelatedEdit.profile.projectionReused, true);
  assert.deepEqual(resident.unrelatedEdit.pixel, resident.initial.pixel);
  assert.equal(resident.replaced.profile.projectionReused, false);
  assert(resident.replaced.pixel[0] > 245);
  assert.equal(resident.edited.profile.projectionReused, false);
  assert.equal(resident.edited.profile.visible, 2);
  assert(resident.edited.pixel[0] > 245);
  assert.equal(resident.shrunk.profile.visible, 1);
  assert(resident.shrunk.pixel[0] > 245);
  assert.equal(resident.empty.profile.input, 0);
  assert.deepEqual(resident.empty.pixel, [10, 20, 30, 255]);
  assert.deepEqual(resident.restored.pixel, resident.initial.pixel);
  assert.deepEqual(resident.restored.profile.input, resident.initial.profile.input);
  assert.equal(resident.rejectedTarget, true);
  assert.equal(resident.retry.profile.projectionReused, true);
  assert.deepEqual(resident.retry.pixel, resident.edited.pixel);
  assert.equal(resident.prototypeEdit.profile.projectionReused, false);
  assert.deepEqual(resident.prototypeEdit.pixel, resident.restored.pixel);
  assert.equal(resident.instanceGone, true);
  assert(filtered.pixel[0] > 12 && filtered.pixel[0] < 100, String(filtered.pixel));
  assert.equal(filtered.profile.gaussianFilter.footprint, 'compensated');
  assert.equal(pixelArea.profile.gaussianFilter.footprint, 'pixel-area');
  assert(pixelArea.pixel[0] > filtered.pixel[0], JSON.stringify({ pixelArea, filtered }));
  assert(exact.pixel[0] > projected.pixel[0] + 8, JSON.stringify({ exact, projected }));
  assert.equal(exact.profile.visible, 1);
  assert.deepEqual(automatic.close.pixel, exact.pixel);
  assert.deepEqual(automatic.distant.pixel, filtered.pixel);
  assert.deepEqual(automatic.ortho.pixel, automatic.affineOrtho.pixel);
  assert(local.sorted.pixel[0] > local.center.pixel[0]+15, JSON.stringify(local));
  assert(local.sorted.profile.transparencyReport.sortedPixels > 50);
  assert(local.sorted.profile.transparencyReport.culledFragments > 40);
  assert(local.opaque.pixel[1] > 195 && local.opaque.pixel[0] < 40, String(local.opaque.pixel));
  assert(local.over.profile.transparencyReport.layerBudgetPixels > 20);
  assert(local.capped.profile.transparencyReport.pixelBudgetPixels > 100);
  assert(local.capped.profile.transparencyReport.tiles.some(t=>t.pixelBudgetPixels>0));
  assert(local.ray.profile.transparencyReport.sortedPixels > 20);
  for (const sample of [trimmed.hole, trimmed.selectiveHole]) assert.deepEqual(sample.pixel, [10,20,30,255]);
  for (const sample of [trimmed.paint, trimmed.selectivePaint])
    assert(sample.pixel[1] > 205 && sample.pixel[0] < 60, String(sample.pixel));
  assert.equal(contours.report.visible, 1);
  assert.equal(contours.report.cameraUpload.bytes, 112);
  if (contours.report.gpuMs) {
    assert(contours.report.gpuMs.highRaster >= 0);
    assert(contours.report.gpuMs.nativeRaster >= 0);
  }
  assert(contours.high[1] > 230 && contours.high[0] < 16, String(contours.high));
  assert.deepEqual(contours.native, [0, 255, 0, 255]);
  for (const depth of [contours.highDepth, contours.nativeDepth])
    assert(depth[0] > 20 && depth[0] < 235, String(depth));
  assert(contours.singleGrid[0] > 230 && contours.singleGrid[1] < 16, String(contours.singleGrid));
  assert.equal(contours.textureUpdate.projectionReused, false);
  assert(contours.updatedNative[0] > 230 && contours.updatedNative[1] < 16, String(contours.updatedNative));
  assert.deepEqual(contours.resolved, [32, 64, 255, 255]);
  assert.deepEqual(contours.lookup, [[32, 64, 255, 255], [255, 64, 32, 255], [80, 96, 112, 255], [80, 96, 112, 255]]);
  assert.deepEqual(contours.lookupUploads, [1, 1, 1, 2]);
  assert(contours.rejectsMismatchedTargets);
});

async function fixture({ createGaussianSplatRenderer, createGaussianContourResolve, decodeGaussianPly, gaussianSplatWorld,
  checkMerge, checkRadixOrder, checkOpacityBounds, mergeDepthShader, mergeTile, instanceFloats, encodePackedGaussianChunk,
  checkOpaqueDepth, checkGaussianWash, createGaussianWashRenderer, captureCamera, makeCamera }) {
  const adapter = await navigator.gpu.requestAdapter();
  const requiredFeatures = adapter.features.has('timestamp-query') ? ['timestamp-query'] : [];
  const device = await adapter.requestDevice({ requiredFeatures });
  device.pushErrorScope('validation');
  const renderer = await createGaussianSplatRenderer(device);
  const fields = ['x', 'y', 'z', 'scale_0', 'scale_1', 'scale_2',
    'rot_0', 'rot_1', 'rot_2', 'rot_3', 'opacity', 'f_dc_0', 'f_dc_1', 'f_dc_2'];
  const red = '1.77 -1.77 -1.77', green = '-1.77 1.77 -1.77', blue = '-1.77 -1.77 1.77';
  const row = (x, z, color, alpha = 8, scale = 0) =>
    `${x} 0 ${z} ${scale} 0 0 1 0 0 0 ${alpha} ${color}`;
  const rows = [row(0, 2, red), ...Array.from({ length: 690 }, (_, i) =>
    row(0, ((i * 109) % 690) / 230 - 1.5, green)), row(0, 2, blue),
    row(-40, 0, red), row(40, 0, red), row(0, 2, green, -16)];
  function world(rows) {
    const ply = ['ply', 'format ascii 1.0', 'element vertex ' + rows.length,
      ...fields.map(name => 'property float ' + name), 'end_header', ...rows].join('\n');
    return gaussianSplatWorld(decodeGaussianPly(ply), { size: 12 });
  }
  const dense = world(rows);
  renderer.setWorld(dense);
  const size = 65, rowBytes = 512;
  const image = device.createTexture({ size: [size, size], format: renderer.format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const readback = device.createBuffer({ size: rowBytes * size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  async function capture(target, ortho = false, x = 32, chunks, patch, y = 32, fullFrame = false) {
    const frame = { profile: true, ortho, dist: 4, target, background: [10, 20, 30], ...patch };
    const profile = await (chunks ? renderer.renderChunks(image, dense, chunks, frame) : renderer.render(image, frame));
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: image }, { buffer: readback, bytesPerRow: rowBytes }, [size, size]);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8Array(readback.getMappedRange());
    let pixel;
    if (fullFrame) {
      pixel = new Uint8Array(size * size * 4);
      for (let row = 0; row < size; row++)
        pixel.set(bytes.subarray(row * rowBytes, row * rowBytes + size * 4), row * size * 4);
    } else pixel = Array.from(bytes.subarray(y * rowBytes + x * 4, y * rowBytes + x * 4 + 4));
    readback.unmap();
    return { profile, pixel };
  }
  const cameraTarget = [0, 0, 0];
  const pose = Float32Array.of(-.5,-.5,0, .5,-.5,0, -.5,.5,0, .5,.5,0);
  const panel = { splatBinding: () => ({ nu:2, nv:2, radius:.24, thickness:.05, sun:[0,0,1], ambient:0, sunGain:1,
    dabs:[{ corner:0, weights:[.25,.25,.25,.25], colors:[0xff,0xff0000] }] }) };
  const binding = renderer.uploadClothChunk(panel, pose, { order:1 });
  const referenceRows = Float32Array.of(0,0,0,3, .24**2,0,0,0xff0000, .24**2,0,.05**2,16, 0,0,0,0);
  const referenceChunk = renderer.uploadChunk(referenceRows, { order:1, transient:true });
  const cloth = { reference: await capture(cameraTarget,true,32,[referenceChunk]) };
  cloth.first = await capture(cameraTarget,true,32,[binding]);
  cloth.cached = await capture(cameraTarget,true,32,[binding]);
  cloth.upload = renderer.updateClothChunk(binding, pose.map((v,i)=>i%3 === 0 ? v+40 : v));
  cloth.hidden = await capture(cameraTarget,true,32,[binding]);
  try { renderer.updateClothChunk(binding, Float32Array.of(NaN)); }
  catch (error) { cloth.invalid = error instanceof TypeError; }
  renderer.updateClothChunk(binding, pose);
  cloth.restored = await capture(cameraTarget,true,32,[binding]);
  binding.dispose();
  referenceChunk.dispose();
  try { renderer.updateClothChunk(binding, pose); }
  catch (error) { cloth.disposed = error instanceof TypeError; }
  const first = await capture(cameraTarget);
  const offscreen = [40, 0, 0];
  const empty = await capture(offscreen);
  const rasterOnly = await capture(offscreen, false, 32, null, { background: [32, 64, 128] });
  const small = await capture([6, 0, 0]);
  const alternate = await capture(cameraTarget, true);
  const repeated = await capture(cameraTarget);
  const tileOptions = { gaussianRaster: 'tiles' };
  const tiles = { first: await capture(cameraTarget, false, 32, null, tileOptions) };
  tiles.cached = await capture(cameraTarget, false, 32, null, tileOptions);
  const background = [32, 64, 128, 255];
  const edgeTiles = { ...tileOptions, background: background.slice(0, 3) };
  tiles.empty = await capture(offscreen, false, 64, null, edgeTiles, 64);
  tiles.emptyRightHalf = await capture(offscreen, false, 8, null, edgeTiles, 64);
  tiles.restored = await capture(cameraTarget, false, 32, null, tileOptions);
  const pannedTileFrame = await capture(offscreen, false, 32, null, edgeTiles, 32, true);
  tiles.clearedAfterPan = !pannedTileFrame.profile.projectionReused &&
    pannedTileFrame.pixel.every((channel, i) => channel === background[i % 4]);
  tiles.compensated = await capture(cameraTarget, false, 32, null,
    { ...tileOptions, gaussianFilter: { footprint: 'compensated' } });
  const pairedOptions = { gaussianRaster: 'tiles-paired' };
  const normalTileFrame = await capture(cameraTarget, false, 32, null, tileOptions, 32, true);
  const pairedTileFrame = await capture(cameraTarget, false, 32, null, pairedOptions, 32, true);
  tiles.paired = { profile: pairedTileFrame.profile,
    samePixels: pairedTileFrame.pixel.every((v, i) => v === normalTileFrame.pixel[i]) };
  const rowOptions = { gaussianRaster: 'tiles-row' };
  const rowTileFrame = await capture(cameraTarget, false, 32, null, rowOptions, 32, true);
  tiles.row = { profile: rowTileFrame.profile,
    samePixels: rowTileFrame.pixel.every((channel, i) => channel === normalTileFrame.pixel[i]) };
  tiles.pairedEmpty = await capture(offscreen, false, 64, null, { ...edgeTiles, ...pairedOptions }, 64);
  tiles.pairedFallback = await capture(cameraTarget, false, 32, null,
    { ...pairedOptions, gaussianFilter: { footprint: 'compensated' } });

  tiles.rowEmpty = await capture(offscreen, false, 64, null, { ...edgeTiles, ...rowOptions }, 64);
  tiles.rowFallback = await capture(cameraTarget, false, 32, null,
    { ...rowOptions, gaussianFilter: { footprint: 'compensated' } });

  const motion = { ...tileOptions, gaussianPreview: 'stochastic', navigating: true };
  const preview = {};
  preview.moving = await capture(cameraTarget, false, 32, null, motion);
  preview.repeated = await capture(cameraTarget, false, 32, null, motion);
  const stopped = await capture(cameraTarget, false, 32, null, { ...motion, navigating: false }, 32, true);
  preview.stopped = { profile: stopped.profile };
  preview.sameStoppedPixels = stopped.pixel.every((v, i) => v === normalTileFrame.pixel[i]);
  preview.empty = await capture(offscreen, false, 64, null, { ...motion, background: [32, 64, 128] }, 64);
  preview.compensated = await capture(cameraTarget, false, 32, null,
    { ...motion, gaussianFilter: { footprint: 'compensated' } });

  const hiddenRow = Float32Array.of(0, 0, 0, .9, .02, 0, 0, 0xff0000, .02, 0, .01, 0, 0, 0, 0, 0);
  const coverRow = Float32Array.of(0, 0, .5, .99, .18, 0, 0, 0x0000ff, .18, 0, .01, 0, 0, 0, 0, 0);
  const coverRows = new Float32Array(coverRow.length * 20);
  for (let i = 0; i < 20; i++) coverRows.set(coverRow, i * coverRow.length);
  const hidden = renderer.uploadChunk(hiddenRow, { order: 0 });
  const cover = renderer.uploadChunk(coverRows, { order: 0xffffffff });
  const probe = { visibilityFeedback: true };
  const reference = await capture(cameraTarget, true, 32, [hidden, cover], {}, 32, true);
  const covered = await capture(cameraTarget, true, 32, [hidden, cover], probe, 32, true);
  const revealed = await capture(cameraTarget, true, 32, [hidden], probe);
  const unsupported = await capture(cameraTarget, true, 32, [hidden, cover],
    { ...probe, gaussianFilter: { footprint: 'compensated' } });
  const feedback = { covered: [...await covered.profile.visibilityFeedback], revealed: [...await revealed.profile.visibilityFeedback],
    samePixels: covered.pixel.every((v, i) => v === reference.pixel[i]), unsupported: await unsupported.profile.visibilityFeedback };
  cover.dispose();
  hidden.dispose();

  tiles.ellipseRows = [];
  for (const [angle, x, y, opacity] of [[.7, 0, 0, .88], [-.7, .67, -.54, .9], [.94, -.81, .54, .12], [-.9, -.76, -.41, .025]]) {
    const cos = Math.cos(angle), sin = Math.sin(angle), wide = 1.44, thin = .0016;
    const xx = wide*cos*cos + thin*sin*sin, yy = wide*sin*sin + thin*cos*cos, xy = (wide-thin)*cos*sin;
    const chunk = renderer.uploadChunk(Float32Array.of(x, y, 0, opacity, xx, xy, 0, 0xe2c1f6, yy, 0, .01, 0, 0, 0, 0, 0));
    const base = await capture(cameraTarget, true, 32, [chunk], {}, 32, true);
    const candidate = await capture(cameraTarget, true, 32, [chunk], tileOptions, 32, true);
    let maxDelta = 0, paintedPixels = 0;
    for (let i = 0; i < base.pixel.length; i += 4) {
      if (base.pixel[i] > 11) paintedPixels++;
      for (let c = 0; c < 4; c++) maxDelta = Math.max(maxDelta, Math.abs(base.pixel[i+c] - candidate.pixel[i+c]));
    }
    tiles.ellipseRows.push({ reference: base.profile, tiled: candidate.profile, paintedPixels, maxDelta });
    chunk.dispose();
  }

  const front = renderer.uploadChunk(dense.data.slice(0, 400 * 16), { order: 5 });
  const rear = renderer.uploadChunk(dense.data.slice(400 * 16), { order: 9 });
  const split = await capture(cameraTarget, false, 32, [rear, front]);
  const compressed = renderer.uploadPackedChunk(encodePackedGaussianChunk(dense.data.slice(400*16)), {
    count:dense.count-400, order:9
  });
  const packed = await capture(cameraTarget,false,32,[compressed,front]);
  compressed.dispose();
  front.dispose();
  rear.dispose();
  const sceneryRows = new Float32Array(4096 * 16);
  sceneryRows.set(dense.data);
  const scenery = renderer.uploadChunk(sceneryRows, { order: 3 });
  const transientRows = world([row(0, 2, red)]).data;
  const transient = renderer.uploadChunk(transientRows, { order: 9, transient: true });
  await capture(cameraTarget, false, 32, [transient, scenery]);
  renderer.updateChunk(transient, transientRows);
  const merge = { initial: await capture(cameraTarget, false, 32, [transient, scenery]) };
  transientRows[7] = 0x00ff00;
  renderer.updateChunk(transient, transientRows);
  merge.cached = await capture(cameraTarget, false, 32, [transient, scenery]);
  const unpartitioned = renderer.uploadChunk(transientRows, { order: 9 });
  merge.full = await capture(cameraTarget, false, 32, [scenery, unpartitioned]);
  unpartitioned.dispose();
  await capture(cameraTarget, false, 32, [scenery, transient]);
  sceneryRows[3] = 0;
  renderer.updateChunk(scenery, sceneryRows);
  merge.sceneryEdit = await capture(cameraTarget, false, 32, [scenery, transient]);
  transientRows[0] = 80;
  renderer.updateChunk(transient, transientRows);
  merge.hiddenTransient = await capture(cameraTarget, false, 32, [scenery, transient]);
  merge.cameraMove = await capture([.2, 0, 0], false, 32, [scenery, transient]);
  scenery.dispose();
  transient.dispose();
  merge.checkedKeys = await checkMerge(device, mergeDepthShader, mergeTile);
  const radix = await checkRadixOrder(device, createGaussianSplatRenderer, encodePackedGaussianChunk);
  const opacityBounds = await checkOpacityBounds(device, createGaussianSplatRenderer, encodePackedGaussianChunk);
  const colors = world([row(0, 2, red), row(0, 2, blue)]).data;
  const active = renderer.uploadChunk(colors, { order: 5, capacity: 512 });
  const other = renderer.uploadChunk(colors.slice(0, 16), { order: 5 });
  const selected = [active];
  const resident = { initial: await capture(cameraTarget, false, 32, selected) };
  renderer.updateChunk(other, colors.subarray(0, 16));
  resident.unrelatedEdit = await capture(cameraTarget, false, 32, selected);
  selected[0] = other;
  resident.replaced = await capture(cameraTarget, false, 32, selected);
  other.dispose();
  selected[0] = active;
  await capture(cameraTarget, false, 32, selected);
  const edited = colors.slice();
  edited[16 + 7] = colors[7];
  renderer.updateChunk(active, edited);
  resident.edited = await capture(cameraTarget, false, 32, selected);
  resident.bytesWritten = renderer.updateChunk(active, colors.subarray(0, 16));
  resident.shrunk = await capture(cameraTarget, false, 32, [active]);
  renderer.updateChunk(active, colors.subarray(0, 0));
  resident.empty = await capture(cameraTarget, false, 32, [active]);
  renderer.updateChunk(active, colors);
  resident.restored = await capture(cameraTarget, false, 32, [active]);
  try { renderer.updateChunk(active, new Float32Array(513 * 16)); }
  catch (error) { resident.rejectedOverflow = error instanceof TypeError; }
  const destroyedTarget = device.createTexture({ size: [size, size], format: renderer.format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT });
  destroyedTarget.destroy();
  renderer.updateChunk(active, edited);
  device.pushErrorScope('validation');
  renderer.renderChunks(destroyedTarget, dense, [active], { target: cameraTarget, dist: 4 });
  resident.rejectedTarget = Boolean(await device.popErrorScope());
  resident.retry = await capture(cameraTarget, false, 32, [active]);
  const instanced = renderer.createInstancedChunk(active);
  const identity = new Float32Array(instanceFloats);
  identity.set([0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 4);
  identity[39] = -1;
  renderer.updateInstances(instanced, identity, 2);
  await capture(cameraTarget, false, 32, [instanced]);
  renderer.updateChunk(active, colors);
  resident.prototypeEdit = await capture(cameraTarget, false, 32, [instanced]);
  active.dispose();
  try { await capture([.2, 0, 0], false, 32, [instanced]); }
  catch (error) { resident.instanceGone = error instanceof TypeError; }
  // The broad red Gaussian has its center just outside this frame.
  renderer.setWorld(world([row(0, 0, red, 8, 1)]));
  const edge = await capture([-1.6, 0, 0], false, 64);
  const subpixel = world([row(0, 0, red)]);
  subpixel.data.set([.0001,0,0,255,.0001,0,.0001],4);
  renderer.setWorld(subpixel);
  const filtered = await capture(cameraTarget,false,32,null,{gaussianFilter:{footprint:'compensated'}});
  const pixelArea = await capture(cameraTarget,false,32,null,{gaussianFilter:{footprint:'pixel-area'}});
  const autoFilter = {footprint:'compensated',projection:'auto'};
  const automatic = { distant: await capture(cameraTarget,false,32,null,{gaussianFilter:autoFilter}) };
  subpixel.data.set([.8,.2,0,.55,.251,.021,-.387,255,.104,-.044,.699]);
  renderer.setWorld(subpixel);
  const projected = await capture(cameraTarget,false,13,null,{dist:3.25});
  const exact = await capture(cameraTarget,false,13,null,{dist:3.25,gaussianFilter:{footprint:'compensated',projection:'ray'}});
  automatic.close = await capture(cameraTarget,false,13,null,{dist:3.25,gaussianFilter:autoFilter});
  automatic.ortho = await capture(cameraTarget,true,32,null,{gaussianFilter:autoFilter});
  automatic.affineOrtho = await capture(cameraTarget,true,32,null,{gaussianFilter:{footprint:'compensated'}});
  const cold = 255 << 16, warm = 255;
  const sheets = world([row(0,0,red),row(0,0,blue),row(0,0,green)]);
  sheets.data.set([0,0,-.03,.84,.34,0,-.31,warm,.20,0,.34],0);
  sheets.data.set([0,0,.04,.86,.34,0,.31,cold,.20,0,.34],16);
  sheets.data.set([.36,0,-.16,0,.11,0,0,0xbca078,.10,0,.015],32);
  renderer.setWorld(sheets);
  const layer = device.createTexture({ size:[size,size],format:'rgba32float',
    usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST });
  const plate = new Float32Array(size*size*4);
  for (let y=27;y<38;y++)for(let x=29;x<36;x++)
    plate.set([.08,.83,.18,1.4],(y*size+x)*4);
  device.queue.writeTexture({texture:layer},plate,{bytesPerRow:size*16},[size,size]);
  const settings = { splatOrder:'selective', opaqueSurface:layer, selectiveTransparency:{layers:2} };
  const center = await capture(cameraTarget,false,25);
  const sorted = await capture(cameraTarget,false,25,null,settings);
  const opaque = await capture(cameraTarget,false,32,null,settings);
  const capped = await capture(cameraTarget,false,25,null,{...settings,selectiveTransparency:{layers:2,maxPixels:4}});
  const ray = await capture(cameraTarget,false,25,null,{...settings,gaussianFilter:{projection:'ray'}});
  sheets.data[35]=.57;
  renderer.setWorld(sheets);
  const over = await capture(cameraTarget,false,45,null,settings);
  layer.destroy();
  const local={center,sorted,opaque,capped,ray,over};
  const reach = Math.sqrt(4 * Math.log(2));
  const atlas = renderer.createFootprintAtlas([{}], {
    resolution: 128,
    prepare: () => ({ matrix: [1,0,0,1], softness: 0, reach }),
    field: () => Float32Array.from({ length: 128 * 128 }, (_, i) => {
      const radius = Math.hypot((i % 128) / 127 * 3 - 1.5, Math.floor(i / 128) / 127 * 3 - 1.5);
      return Math.max(radius - .92, .35 - radius);
    })
  });
  const painted = renderer.uploadChunk(Float32Array.of(0,0,0,1,1,0,0,0x28e030,1,0,1,1,reach,0,0,0),
    { footprints: true });
  const paintFrame = { footprintAtlas: atlas };
  const selectiveFrame = { ...paintFrame, splatOrder: 'selective', gaussianFilter: { projection: 'ray' } };
  const trimmed = {
    hole: await capture(cameraTarget, false, 32, [painted], paintFrame),
    paint: await capture(cameraTarget, false, 42, [painted], paintFrame),
    selectiveHole: await capture(cameraTarget, false, 32, [painted], selectiveFrame),
    selectivePaint: await capture(cameraTarget, false, 42, [painted], selectiveFrame)
  };
  painted.dispose();
  atlas.dispose();
  const pigmentTexture = device.createTexture({ size: [1, 1], format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const setPigmentTexture = green => device.queue.writeTexture({ texture: pigmentTexture },
    Uint8Array.of(0, green, 0, 255), {}, [1, 1]);
  setPigmentTexture(255);
  const pointAdapter = {
    bytes: 16,
    textureViews: [pigmentTexture.createView()],
    uniforms: ({ pigment }) => Float32Array.of(pigment, 0, 0, 0),
    shader: `
@group(0) @binding(5) var<uniform> pigment: vec4f;
@group(0) @binding(6) var pigmentTexture: texture_2d<f32>;
fn adaptPoint(point: Point, order: u32) -> Point {
  var result = point;
  result.covariance0.w = select(point.covariance0.w, pigment.x, textureLoad(pigmentTexture,vec2i(0),0).g > .5);
  return result;
}`
  };
  const dual = await createGaussianSplatRenderer(device, { contours: true, pointAdapter });
  const texture = (width, height, format = dual.format) => device.createTexture({ size: [width, height], format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING });
  const [high, highDepth, native, nativeDepth, nativeVeil] =
    [texture(128, 96), texture(128, 96), texture(64, 48), texture(64, 48), texture(64, 48, 'r8unorm')];
  const dualChunk = dual.uploadChunk(Float32Array.of(0,0,0,1,.25,0,0,255,.25,0,.25,0,0,0,0,0));
  const dualFrame = { profile: true, target: cameraTarget, dist: 4, ortho: true, background: [10, 20, 30], pigment: 65280,
    depth: highDepth, nativeColor: native, nativeDepth, nativeVeil };
  const report = await dual.renderChunks(high, dense, [dualChunk], dualFrame);
  async function centerPixel(texture) {
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture, origin: [texture.width / 2, texture.height / 2] }, { buffer: readback }, [1, 1]);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const pixel = Array.from(new Uint8Array(readback.getMappedRange(), 0, 4));
    readback.unmap();
    return pixel;
  }
  const contours = { report, high: await centerPixel(high), native: await centerPixel(native),
    highDepth: await centerPixel(highDepth), nativeDepth: await centerPixel(nativeDepth) };
  const resolve = await createGaussianContourResolve(device);
  const resolved = texture(64, 48);
  resolve.resolve(resolved, { high, depth: highDepth, native, nativeDepth, nativeVeil }, {
    colors: [0x0a141e, 0x00ff00], grade: [10 / 255, 20 / 255, 30 / 255, 32 / 255, 64 / 255, 1], dither: 0
  });
  contours.resolved = await centerPixel(resolved);
  const palette = [0x0a141e, 0x00ff00, 0x00ff00, ...Array.from({ length: 13 }, (_, i) => 0x101010 * (i + 1))];
  const grade = new Float32Array(palette.length * 3);
  grade.set([32 / 255, 64 / 255, 1, 80 / 255, 96 / 255, 112 / 255], 3);
  const inputs = { high, depth: highDepth, native, nativeDepth, nativeVeil };
  contours.lookup = [];
  contours.lookupUploads = [];
  let lookupUploads = 0;
  const writeTexture = device.queue.writeTexture;
  device.queue.writeTexture = function (destination, ...args) {
    if (destination.texture.format === 'rgba8uint') lookupUploads++;
    return writeTexture.call(this, destination, ...args);
  };
  const gradeFrame = async count => {
    for (let i = 0; i < count; i++) resolve.resolve(resolved, inputs, { colors: palette, grade, dither: 0 });
    contours.lookup.push(await centerPixel(resolved));
    contours.lookupUploads.push(lookupUploads);
  };
  try {
    await gradeFrame(10);
    grade.set([1, 64 / 255, 32 / 255], 3);
    await gradeFrame(1);
    palette[1] = 0xff0000;
    await gradeFrame(1);
    await gradeFrame(10);
  } finally {
    device.queue.writeTexture = writeTexture;
  }
  resolve.dispose();
  try { dual.renderChunks(high, dense, [dualChunk], { ...dualFrame, nativeDepth: highDepth }); }
  catch (error) { contours.rejectsMismatchedTargets = error instanceof TypeError; }
  setPigmentTexture(0);
  contours.textureUpdate = await dual.renderChunks(high, dense, [dualChunk], dualFrame);
  contours.updatedNative = await centerPixel(native);
  await dual.renderChunks(high, dense, [dualChunk], { target: cameraTarget, dist: 4, ortho: true, pigment: 65280 });
  contours.singleGrid = await centerPixel(high);
  dual.dispose();
  for (const target of [high, highDepth, native, nativeDepth, nativeVeil, resolved, pigmentTexture]) target.destroy();
  const {sharedDepth,occlusion} = await checkOpaqueDepth(device, renderer, image, size, captureCamera, makeCamera,
    createGaussianSplatRenderer, encodePackedGaussianChunk);
  const wash = await checkGaussianWash(device, createGaussianWashRenderer);
  const error = await device.popErrorScope();
  renderer.dispose();
  readback.destroy();
  image.destroy();
  return { first, empty, rasterOnly, edge, small, repeated, alternate, split, filtered, pixelArea, exact, automatic, projected, local, trimmed, resident,
    contours, merge, radix, opacityBounds, packed, tiles, preview, feedback, cloth, sharedDepth, occlusion, wash,
    validation: error ? error.message : null };
}

async function checkGaussianWash(device, createGaussianWashRenderer) {
  const size = [16, 16];
  const wash = await createGaussianWashRenderer(device, {
    width: size[0], height: size[1], capacity: 16, sigma: [4, 5], opacity: 0.15, depthFormat: 'depth24plus'
  });
  const target = device.createTexture({ size, format: 'rgba8unorm',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const depth = device.createTexture({ size, format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT });
  const readback = device.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const view = target.createView(), depthView = depth.createView();
  async function sample(positions, layerDepth) {
    wash.update(positions, layerDepth);
    const encoder = device.createCommandEncoder();
    wash.prepare(encoder);
    const clear = encoder.beginRenderPass({
      colorAttachments: [{ view, loadOp: 'clear', clearValue: [0, 0, 0, 1], storeOp: 'store' }],
      depthStencilAttachment: { view: depthView, depthLoadOp: 'clear', depthClearValue: 0.4, depthStoreOp: 'store' }
    });
    clear.end();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view, loadOp: 'load', storeOp: 'store' }],
      depthStencilAttachment: { view: depthView, depthReadOnly: true }
    });
    wash.draw(pass);
    pass.end();
    encoder.copyTextureToBuffer({ texture: target, origin: [0, 8] }, { buffer: readback }, [1, 1]);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const pixel = Array.from(new Uint8Array(readback.getMappedRange()));
    readback.unmap();
    return pixel;
  }
  const centers = Array.from({ length: 12 }, (_, i) => [-3.21 + i * 0.17, 8.81 - i * 0.11]);
  const shifted = centers.map(([x, y]) => [x + 1.35, y - 0.45]);
  const positions = Float32Array.from(centers.flat());
  const expected = [centers, shifted].map(rows => Math.round(255 * (1 - rows.reduce((t, [x, y]) =>
    t * (1 - 0.15 * Math.exp(-0.5 * (((x - 0.5) / 4) ** 2 + ((y - 8.5) / 5) ** 2))), 1))));
  const hidden = await sample(positions, 0.6);
  const first = await sample(positions, 0.2);
  const moved = await sample(Float32Array.from(shifted.flat()), 0.2);
  const empty = await sample(new Float32Array(), 0.2);
  let invalid = false, disposed = false;
  try { wash.update(new Float32Array(33)); } catch (error) { invalid = error instanceof RangeError; }
  wash.dispose();
  wash.dispose();
  try { wash.update(positions); } catch { disposed = true; }
  for (const resource of [target, depth, readback]) resource.destroy();
  return { hidden, first, moved, empty, expected, invalid, disposed };
}

async function checkOpaqueDepth(device, renderer, color, size, captureCamera, makeCamera,
  createGaussianSplatRenderer, encodePackedGaussianChunk) {
  const world = { bg:[0,0,0], radius:4, cam:{ target:[0,0,0], dist:4, yaw:0, pitch:0 } };
  const opaqueDepth = device.createTexture({ size:[size,size], format:'depth24plus',
    usage:GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
  const buffer = device.createBuffer({ size:256, usage:GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const back = renderer.uploadChunk(Float32Array.of(0,0,-1,.92,.05,0,0,0xff,.05,0,.02,0,0,0,0,0));
  const front = renderer.uploadChunk(Float32Array.of(0,0,1,.97,.05,0,0,0xff00,.05,0,.02,0,0,0,0,0), { order:1 });
  async function sample(depth, rows, frame, draw = renderer) {
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments:[{ view:color.createView(), loadOp:'clear', storeOp:'store', clearValue:[32/255,64/255,128/255,1] }],
      depthStencilAttachment:{ view:opaqueDepth.createView(), depthLoadOp:'clear', depthClearValue:depth, depthStoreOp:'store' }
    });
    pass.end();
    device.queue.submit([encoder.finish()]);
    const report = await draw.renderChunks(color, world, rows, frame);
    const read = device.createCommandEncoder();
    read.copyTextureToBuffer({ texture:color, origin:[size >> 1,size >> 1] }, { buffer }, [1,1]);
    device.queue.submit([read.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const pixel = Array.from(new Uint8Array(buffer.getMappedRange(),0,4));
    buffer.unmap();
    return { report, pixel };
  }
  const sharedDepth = [];
  for (const [ortho, projection] of [[true,'affine'],[false,'affine'],[false,'ray'],[false,'auto']]) {
    const cameraSnapshot = captureCamera(world, { ortho }, size, size);
    const frame = { cameraSnapshot, opaqueDepth, profile:true, gaussianFilter:{ projection } };
    const view = makeCamera(world, frame, size, size);
    const { projection:matrix } = view;
    const z = view.view[14], w = matrix[11]*z + matrix[15];
    const stoneDepth = (matrix[10]*z + matrix[14] + w)*.5/w;
    const hidden = await sample(stoneDepth, [back], frame);
    const open = await sample(1, [back], frame);
    const foreground = await sample(stoneDepth, [back,front], frame);
    const empty = await sample(stoneDepth, [], frame);
    sharedDepth.push({ hidden:hidden.pixel, open:open.pixel, foreground:foreground.pixel, empty:empty.pixel,
      geometryReused:open.report.projectionReused, visible:hidden.report.visible });
  }
  back.dispose();
  front.dispose();
  const culling = await createGaussianSplatRenderer(device,{opaqueDepthCull:true});
  const rows = new Float32Array(256*16);
  for(let i=0;i<256;i++)
    rows.set([0,0,-1,.86,.026,0,0,0x0000ff,.026,0,.02,0,0,0,0,0],i*16);
  const changed = culling.uploadChunk(rows);
  const packed = culling.uploadPackedChunk(encodePackedGaussianChunk(rows.slice(0,128*16)),{ count:128,order:1 });
  const handles = [changed,packed];
  const cameraSnapshot = captureCamera(world,{ortho:true},size,size);
  const frame = {cameraSnapshot,opaqueDepth,profile:true,gaussianFilter:{projection:'auto',variance:4}};
  const {projection,view} = makeCamera(world,frame,size,size);
  const wall = (projection[10]*view[14]+projection[14]+1)*.5;
  const blocked = await sample(wall,handles,frame,culling);
  const ordinary = await sample(1,handles,{...frame,opaqueDepthCull:false},culling);
  const revealed = await sample(1,handles,frame,culling);
  const forced = await sample(wall,handles,{...frame,opaqueDepthCull:false},culling);
  for(let i=0;i<256;i++){
    rows[i*16+2]=1;
    rows[i*16+7]=0xff0000;
  }
  culling.updateChunk(changed,rows);
  const edited = await sample(wall,handles,frame,culling);
  const occlusion = {blocked,ordinary,revealed,forced,edited};
  culling.dispose();
  buffer.destroy();
  opaqueDepth.destroy();
  return {sharedDepth,occlusion};
}

async function checkMerge(device, code, mergeTile) {
  const module = device.createShaderModule({ code });
  const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
  const compare = (a, b) => b[0] - a[0] || a[1] - b[1] || a[2] - b[2];
  const keys = (n, chunks) => Array.from({ length: n }, (_, i) =>
    [0x40400000 + (i * 7) % 13, chunks[i % chunks.length], Math.floor(i / chunks.length), n - i - 1]).sort(compare);
  let checked = 0;
  for (const [left, right] of [[2301, 123], [553, 0], [0, 141], [16, 505], [0, 0]]) {
    const scenery = keys(left, [2, 5, 7]), moving = keys(right, [0, 3, 6, 8]);
    const offset = Math.ceil(left / 32) * 32;
    const expected = [...scenery, ...moving.map(([depth, chunk, row, slot]) => [depth, chunk, row, slot + offset])].sort(compare);
    const owned = [];
    function buffer(data, usage, size = data?.byteLength || 16) {
      const result = device.createBuffer({ size, usage, mappedAtCreation: !!data });
      if (data) {
        new Uint32Array(result.getMappedRange()).set(data);
        result.unmap();
      }
      owned.push(result);
      return result;
    }
    try {
      const usage = GPUBufferUsage;
      const size = Math.max(1, left + right) * 16;
      const output = buffer(null, usage.STORAGE | usage.COPY_SRC, size);
      const draw = buffer(null, usage.STORAGE | usage.COPY_SRC, 16);
      const readback = buffer(null, usage.MAP_READ | usage.COPY_DST, size + 16);
      const resources = [buffer(Uint32Array.from(scenery.flat()), usage.STORAGE),
        buffer(Uint32Array.from(moving.flat()), usage.STORAGE), buffer(Uint32Array.of(4,left,0,0), usage.STORAGE),
        buffer(Uint32Array.of(4,right,0,0), usage.STORAGE), output, draw,
        buffer(Uint32Array.of(offset,0,0,0), usage.UNIFORM)];
      const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
        entries: resources.map((buffer, binding) => ({ binding, resource: { buffer } })) });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.max(1, Math.ceil((left + right) / mergeTile)));
      pass.end();
      encoder.copyBufferToBuffer(draw, 0, readback, 0, 16);
      encoder.copyBufferToBuffer(output, 0, readback, 16, size);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(readback.getMappedRange());
      if (words[0] !== 4 || words[1] !== expected.length || expected.flat().some((word, i) => word !== words[4 + i]))
        throw new Error('GPU depth merge differs from full order for ' + left + ' scenery and ' + right + ' moving keys');
      checked += expected.length;
      readback.unmap();
    } finally {
      for (const resource of owned) resource.destroy();
    }
  }
  return checked;
}


// Observe the actual renderer's output buffer, including its retained merge,
// and verify every sorted identity against the source rows.
async function checkRadixOrder(device, createRenderer, encodePackedChunk) {
  const create = device.createBuffer.bind(device);
  const renderer = await createRenderer(device);
  const target = device.createTexture({ size: [16,16], format: renderer.format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT });
  let order;
  device.createBuffer = options => {
    if (options.label !== 'Gaussian depth order' || order) return create(options);
    order = create({ ...options, usage: options.usage | GPUBufferUsage.COPY_SRC });
    return order;
  };
  function rows(length) {
    const data = new Float32Array(length * 16);
    for (let i = 0; i < length; i++) {
      const offset = i * 16;
      data[offset + 2] = i % 5 - 2;
      data[offset + 3] = .5;
      data[offset + 4] = data[offset + 8] = data[offset + 10] = .001;
      data[offset + 7] = 0x2f7faa;
    }
    return data;
  }
  const world = { bg: [0,0,0], radius: 4, cam: { target: [0,0,0], dist: 10, yaw: 0, pitch: 0 } };
  const a = rows(18432), b = rows(18432), c = rows(2048), d = rows(512);
  const high = renderer.uploadChunk(a, { order: 0xffffffff });
  const low = renderer.uploadChunk(b, { order: 1 });
  const packed = renderer.uploadPackedChunk(encodePackedChunk(c), { count: c.length / 16, order: 0x80000000 });
  const moving = renderer.uploadChunk(d, { order: 14, transient: true });
  const source = new Map([[high,a],[low,b],[packed,c],[moving,d]]);
  async function check(chunks, reused = false) {
    const expected = [];
    for (const chunk of chunks) {
      const data = source.get(chunk);
      for (let i = 0; i < chunk.count; i++)
        if (data[i * 16 + 3] > 0) expected.push([data[i * 16 + 2], chunk.order, i]);
    }
    expected.sort((a,b) => a[0]-b[0] || a[1]-b[1] || a[2]-b[2]);
    const result = await renderer.renderChunks(target, world, chunks, { profile: true, ortho: true });
    if (result.visible !== expected.length || result.staticOrderReused !== reused)
      throw new Error('Unexpected Gaussian radix visibility or retained order');
    if (!expected.length) return 0;
    const read = create({ size: expected.length * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(order, 0, read, 0, read.size);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const keys = new Uint32Array(read.getMappedRange());
      for (let i = 0; i < expected.length; i++) {
        if (keys[i * 4 + 1] !== expected[i][1] || keys[i * 4 + 2] !== expected[i][2])
          throw new Error('Incorrect Gaussian radix order at row ' + i);
      }
      return expected.length;
    } finally {
      read.destroy();
    }
  }
  try {
    const chunks = [moving, high, packed, low];
    const dense = await check(chunks);
    d[3] = 0;
    renderer.updateChunk(moving, d);
    const split = await check(chunks);
    d[19] = 0;
    renderer.updateChunk(moving, d);
    const retained = await check(chunks, true);
    for (const [data, chunk] of [[a,high],[b,low]]) {
      for (let i = 0; i < data.length; i += 16) if ((i / 16) % 6) data[i + 3] = 0;
      renderer.updateChunk(chunk, data);
    }
    const sparse = await check([high,low]);
    a.fill(0); b.fill(0);
    renderer.updateChunk(high, a);
    renderer.updateChunk(low, b);
    const empty = await check([high,low]);
    a.set(rows(17));
    renderer.updateChunk(high, a.subarray(0,17 * 16));
    const small = await check([high]);
    return { dense, split, retained, sparse, empty, small };
  } finally {
    device.createBuffer = create;
    renderer.dispose();
    target.destroy();
  }
}


// Check the actual trimmed geometry and sample its full Gaussian at pixel
// centers. Shrinking the position without scaling UV would darken the splat.
async function checkOpacityBounds(device, createRenderer, encodePackedChunk) {
  const format = 'rgba16float', size = 65, rowBytes = 768;
  const renderer = await createRenderer(device, { format });
  const target = device.createTexture({ size: [size,size], format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const create = device.createBuffer.bind(device);
  let ellipses;
  device.createBuffer = options => {
    if (options.label !== 'Gaussian visible ellipses') return create(options);
    ellipses = create({ ...options, usage: options.usage | GPUBufferUsage.COPY_SRC });
    return ellipses;
  };
  const texture = create({ size: rowBytes * size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const record = create({ size: 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const world = { bg: [0,0,0], radius: 4, cam: { target: [0,0,0], dist: 4, yaw: 0, pitch: 0 } };
  const half = bits => {
    const exponent = bits >>> 10 & 31, fraction = bits & 1023;
    return exponent ? (1024 + fraction) * 2 ** (exponent - 25) : fraction * 2 ** -24;
  };
  async function render(alpha, { compensated = false, packed = false, verify = true } = {}) {
    const count = packed ? 16 : 1;
    const data = new Float32Array(count * 16);
    data.set([0,0,0,alpha,.24,.08,0,255,.47,0,.35]);
    // Reuse the shape enough for the packed encoder. Only the first row is onscreen.
    for (let i = 1; i < count; i++) {
      data.copyWithin(i * 16, 0, 16);
      data[i * 16] = 100 + i;
    }
    const chunk = packed ? renderer.uploadPackedChunk(encodePackedChunk(data), { count }) : renderer.uploadChunk(data);
    try {
      const result = await renderer.renderChunks(target, world, [chunk], {
        profile: true, ortho: true, ...(compensated && { gaussianFilter: { footprint: 'compensated' } })
      });
      if (result.visible !== 1) throw new Error('Expected a visible Gaussian at the opacity cutoff');
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(ellipses, 0, record, 0, record.size);
      encoder.copyTextureToBuffer({ texture: target }, { buffer: texture, bytesPerRow: rowBytes }, [size,size]);
      device.queue.submit([encoder.finish()]);
      await Promise.all([texture.mapAsync(GPUMapMode.READ), record.mapAsync(GPUMapMode.READ)]);
      const recordBytes = record.getMappedRange();
      const [cx,cy,ax,ay,bx,by,,opacity] = new Float32Array(recordBytes);
      const tag = new Uint32Array(recordBytes)[6] >>> 24;
      const radiusScale = tag & 128 ? (tag & 63) / 64 : 1;
      const rgba = new Uint16Array(texture.getMappedRange());
      const minimum = compensated ? 1 / 65536 : .004;
      if (verify) {
        for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
          const dx = x + .5 - size / 2 - cx, dy = size / 2 - y - .5 - cy;
          const u = (dx*ax + dy*ay) / (ax*ax + ay*ay), v = (dx*bx + dy*by) / (bx*bx + by*by);
          const squared = u*u + v*v, opacityAtPixel = opacity * Math.exp(-4.5*squared);
          if (Math.abs(opacityAtPixel - minimum) < .00001 || Math.abs(squared - 1) < .00001) continue;
          const expected = squared > 1 || opacityAtPixel < minimum ? 0 : opacityAtPixel;
          if (Math.abs(half(rgba[y * rowBytes / 2 + x * 4]) - expected) > .000045)
            throw new Error('Gaussian opacity differs inside the trimmed quad at ' + x + ',' + y);
        }
      }
      if (half(rgba[32 * rowBytes / 2 + 32 * 4]) < Math.min(.99, opacity) - .00035)
        throw new Error('The trimmed quad dropped its center sample');
      return radiusScale;
    } finally {
      texture.unmap();
      record.unmap();
      chunk.dispose();
    }
  }
  try {
    return {
      faint: await render(.018, { packed: true }),
      threshold: await render(.004),
      compensated: await render(.00017, { compensated: true }),
      opaque: await render(.8, { verify: false })
    };
  } finally {
    device.createBuffer = create;
    target.destroy();
    texture.destroy();
    record.destroy();
    renderer.dispose();
  }
}
