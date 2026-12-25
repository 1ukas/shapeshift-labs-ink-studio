import { aimCasters } from './moon-casters.mjs';
import { BLOCK_COLUMNS, moonWgsl } from './moon.wgsl.mjs';
import { PARAM_BYTES, writeTablePlaces } from './scene.mjs';
import { createStage } from './stage.mjs';

const KERNELS = { clear: [5, 6], trace: [0, 1, 2, 3, 4, 5, 6] };
const PLANE_BYTES = 80;
const ROW_TEXELS = 64;
const BLOCKS_PER_SUBMIT = 1 << 16;

const strideOf = width => Math.ceil(width / ROW_TEXELS) * ROW_TEXELS;

function packPlane({ origin, right, up, rayDir, texel, maxDepth }, stride, texels, casterCount) {
  const words = new Uint32Array(PLANE_BYTES / 4);
  const floats = new Float32Array(words.buffer);
  floats.set([...origin, texel, ...right, maxDepth, ...up], 0);
  words[11] = stride;
  floats.set(rayDir, 12);
  words[15] = texels;
  words[16] = casterCount;
  return words;
}

export async function createMoonBaker(device) {
  const { STORAGE, UNIFORM, COPY_DST, COPY_SRC, MAP_READ } = GPUBufferUsage;
  const stage = await createStage(device, 'Moon bake', moonWgsl, KERNELS);

  // Traces the first hit of every moon ray of `frame`. `scene` is one that the tile baker has loaded, `encodeAfter` takes the depths.
  async function trace(scene, frame, aimed, encodeAfter) {
    const stride = strideOf(frame.width);
    const plane = packPlane(frame, stride, stride * frame.height, aimed.count);
    const params = new Uint32Array(PARAM_BYTES / 4);
    writeTablePlaces(params, scene);

    const allocate = (label, size, usage) => device.createBuffer({ label: `Moon bake ${label}`, size: Math.max(PLANE_BYTES, size), usage });
    const upload = (label, words, usage = STORAGE) => {
      const buffer = allocate(label, words.byteLength, usage | COPY_DST);
      device.queue.writeBuffer(buffer, 0, words);
      return buffer;
    };
    const planeBuffer = upload('plane', plane, UNIFORM);
    const depths = allocate('depths', stride * frame.height * 4, STORAGE | COPY_SRC);
    const buffers = [
      upload('params', params, UNIFORM), scene.buffers.prims, scene.buffers.world,
      upload('casters', aimed.words), upload('members', scene.members), depths, planeBuffer
    ];
    const groups = stage.bind(buffers);

    for (let first = 0; first === 0 || first < aimed.blocks; first += BLOCKS_PER_SUBMIT) {
      const end = Math.min(first + BLOCKS_PER_SUBMIT, aimed.blocks);
      device.queue.writeBuffer(planeBuffer, 68, Uint32Array.of(first, end));
      const encoder = device.createCommandEncoder({ label: 'Moon bake' });
      const pass = encoder.beginComputePass({ label: 'Moon bake' });
      if (first === 0) stage.run(pass, groups, 'clear');
      if (end > first) stage.run(pass, groups, 'trace', BLOCK_COLUMNS, Math.ceil((end - first) / BLOCK_COLUMNS));
      pass.end();
      if (end === aimed.blocks) encodeAfter(encoder, { buffer: depths, bytesPerRow: stride * 4 });
      device.queue.submit([encoder.finish()]);
      if (end < aimed.blocks) await device.queue.onSubmittedWorkDone();
    }
    buffers.filter(buffer => !Object.values(scene.buffers).includes(buffer)).forEach(buffer => buffer.destroy());
  }

  // The depths as a texture that never leaves the GPU.
  async function bake(scene, frame, aimed = aimCasters(scene.casters, frame)) {
    const size = [frame.width, frame.height];
    const texture = device.createTexture({
      label: 'Moon map',
      size,
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC
    });
    await trace(scene, frame, aimed, (encoder, depths) => encoder.copyBufferToTexture(depths, { texture }, size));
    await device.queue.onSubmittedWorkDone();
    return texture;
  }

  async function read(width, height, encodeCopy) {
    const stride = strideOf(width);
    const buffer = device.createBuffer({ label: 'Moon map readback', size: stride * height * 4, usage: COPY_DST | MAP_READ });
    await encodeCopy({ buffer, bytesPerRow: stride * 4 });
    await buffer.mapAsync(GPUMapMode.READ);
    const padded = new Float32Array(buffer.getMappedRange());
    const depths = new Float32Array(width * height);
    for (let y = 0; y < height; y++) depths.set(padded.subarray(y * stride, y * stride + width), y * width);
    buffer.destroy();
    return depths;
  }

  const bakeDepths = (scene, frame) => read(frame.width, frame.height, target => (
    trace(scene, frame, aimCasters(scene.casters, frame), (encoder, depths) => encoder.copyBufferToBuffer(depths.buffer, 0, target.buffer, 0, target.buffer.size))
  ));

  const readDepths = texture => read(texture.width, texture.height, target => {
    const encoder = device.createCommandEncoder({ label: 'Moon map readback' });
    encoder.copyTextureToBuffer({ texture }, target, [texture.width, texture.height]);
    device.queue.submit([encoder.finish()]);
  });

  return { bake, bakeDepths, readDepths };
}
