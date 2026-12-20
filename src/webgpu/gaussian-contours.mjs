import * as sharedLookup from '../pixel-palette-lookup.js';

const paletteLookup = sharedLookup.default ?? globalThis[Symbol.for('ink-studio.pixel-palette-lookup')];
const stablePaletteResolves = 8;
const shader = lookup => /* wgsl */ `
struct Palette {
  settings: vec4f,
  ditherMode: vec4f,
  camForward: vec4f,
  camRightTan: vec4f,
  camUpTan: vec4f,
  camEye: vec4f,
  colors: array<vec4f,64>,
  mapped: array<vec4f,64>,
}
@group(0) @binding(0) var high: texture_2d<f32>;
@group(0) @binding(1) var depth: texture_2d<f32>;
@group(0) @binding(2) var native: texture_2d<f32>;
@group(0) @binding(3) var<uniform> pal: Palette;
@group(0) @binding(4) var nativeDepth: texture_2d<f32>;
@group(0) @binding(5) var nativeVeil: texture_2d<f32>;
${lookup ? '@group(0) @binding(6) var shortlist: texture_2d<u32>;' : ''}
const weights = vec3f(.30,.55,.15);
const bayer = array<f32,16>(0,8,2,10,12,4,14,6,3,11,1,9,15,7,13,5);
fn nearest(c: vec3f, solid: bool) -> u32 {
${lookup ? `  if (all(c >= vec3f(0)) && all(c <= vec3f(1))) {
    let cell = min(vec3i(c * 32.0), vec3i(31));
    let ids = textureLoad(shortlist,
      vec2i(cell.x + 32 * (cell.y & 7), cell.y / 8 + 4 * cell.z + select(0,128,solid)), 0);
    if (ids.x != 255u) {
      if (ids.y == 255u) { return ids.x; }
      var best = ids.x;
      var distance = 1e9;
      for (var j = 0u; j < 4u; j++) {
        let i = ids[j];
        if (i == 255u) { break; }
        let delta = c - pal.colors[i].xyz;
        let d = dot(delta * delta,weights);
        if (d < distance) { best = i; distance = d; }
      }
      return best;
    }
  }` : ''}
  let count = u32(pal.settings.x);
  var best = select(0u,1u,solid && count > 1u);
  var distance = 1e9;
  for (var i = best; i < count; i++) {
    let delta = c - pal.colors[i].xyz;
    let d = dot(delta * delta,weights);
    if (d < distance) { best = i; distance = d; }
  }
  return best;
}
fn pixelAt(p: vec2i) -> vec2i {
  return clamp(p, vec2i(0), vec2i(textureDimensions(depth)) - 1);
}
fn pixelDepth(p: vec2i) -> f32 {
  var result = 1.0;
  for (var i = 0i; i < 4; i++) {
    // Sample bottom first to preserve WebGL's ordering when votes tie.
    result = min(result,textureLoad(depth,pixelAt(p*2+vec2i(i&1,1-(i>>1))),0).r);
  }
  return result;
}
@vertex fn vertex(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
  let corner = vec2f(f32((id << 1u) & 2u),f32(id & 2u));
  return vec4f(corner*2.0-1.0,0.0,1.0);
}
fn octEncode(n: vec3f) -> vec2f {
  let p = n.xz / (abs(n.x) + abs(n.y) + abs(n.z));
  let folded = select(p, (1.0 - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0)), n.y < 0.0);
  return folded * 0.5 + 0.5;
}
fn interleavedGradient(cell: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(cell, vec2f(0.06711056, 0.00583715))));
}
fn worldPosAt(q: vec2i, dims: vec2f) -> vec3f {
  let d = textureLoad(nativeDepth, clamp(q, vec2i(0), vec2i(dims) - 1), 0).r;
  let ndc = vec2f((f32(q.x) + 0.5) / dims.x * 2.0 - 1.0, 1.0 - (f32(q.y) + 0.5) / dims.y * 2.0);
  let ray = pal.camForward.xyz + pal.camRightTan.xyz * ndc.x + pal.camUpTan.xyz * ndc.y;
  return pal.camEye.xyz + ray * (pal.camEye.w + d * pal.ditherMode.w);
}
fn hatchPattern(uv: vec2f, freq: f32, tone: f32) -> f32 {
  let u = (uv.x + uv.y) * 0.70710678 * freq;
  let v = (uv.x - uv.y) * 0.70710678 * freq;
  let s1 = smoothstep(0.16, 0.42, tone);
  let s2 = smoothstep(0.42, 0.70, tone);
  let s3 = smoothstep(0.68, 0.92, tone);
  let w1 = 0.14 + 0.08 * s1;
  let w2 = 0.14 + 0.08 * s2;
  let l1 = (1.0 - smoothstep(w1 * 0.5, w1 * 0.5 + 0.06, abs(fract(u) - 0.5))) * s1;
  let l2 = (1.0 - smoothstep(w2 * 0.5, w2 * 0.5 + 0.06, abs(fract(v) - 0.5))) * s2;
  let l3 = (1.0 - smoothstep(0.10, 0.16, abs(fract(u * 2.0 + 0.5) - 0.5))) * s3;
  return clamp(max(max(l1, l2), l3), 0.0, 1.0);
}
fn fill(p: vec2i, veil: f32) -> vec3f {
  var color = textureLoad(native,p,0).rgb;
  var aoFactor = 0.0;
  if (pal.settings.z > 0.0) {
    let offsets = array<vec2i,8>(vec2i(2,0),vec2i(-2,0),vec2i(0,2),vec2i(0,-2),
      vec2i(1,1),vec2i(-1,1),vec2i(1,-1),vec2i(-1,-1));
    let size = vec2i(textureDimensions(nativeDepth))-1;
    let center = textureLoad(nativeDepth,p,0).r;
    var occlusion = 0.0;
    for (var i = 0u; i < 8u; i++) {
      let neighbor = textureLoad(nativeDepth,clamp(p+offsets[i],vec2i(0),size),0).r;
      let near = (center-neighbor)/pal.settings.w;
      if (near > .08 && near < 3.0) { occlusion += min(1.0,near); }
    }
    aoFactor = min(1.0,occlusion/4.0)*(1.0-veil);
    color *= 1.0-pal.settings.z*aoFactor;
  }
  if (pal.ditherMode.x > 1.5) {
    let depthRg = textureLoad(nativeDepth, p, 0).rg;
    let depthSample = depthRg.r;
    let shade = depthRg.g;
    if (depthSample >= 0.995) {
      let pColor = clamp(color, vec3f(0), vec3f(1));
      return pal.mapped[nearest(pColor, false)].xyz;
    }
    let dims = vec2f(textureDimensions(native));
    let ndc = vec2f((f32(p.x) + 0.5) / dims.x * 2.0 - 1.0, 1.0 - (f32(p.y) + 0.5) / dims.y * 2.0);
    let ray = pal.camForward.xyz + pal.camRightTan.xyz * ndc.x + pal.camUpTan.xyz * ndc.y;
    let viewZ = pal.camEye.w + depthSample * pal.ditherMode.w;
    let wpC = pal.camEye.xyz + ray * viewZ;
    let dR = worldPosAt(p + vec2i(1, 0), dims) - wpC;
    let dL = wpC - worldPosAt(p - vec2i(1, 0), dims);
    let dD = worldPosAt(p + vec2i(0, 1), dims) - wpC;
    let dU = wpC - worldPosAt(p - vec2i(0, 1), dims);
    let dx = select(dR, dL, dot(dL, dL) < dot(dR, dR));
    let dy = select(dD, dU, dot(dU, dU) < dot(dD, dD));
    let an = abs(cross(dx, dy));
    var planeUV = wpC.xz;
    if (an.x >= an.y && an.x >= an.z) {
      planeUV = wpC.yz;
    } else if (an.z >= an.x && an.z >= an.y) {
      planeUV = wpC.xy;
    }
    let shadowStart = mix(0.05, 0.55, pal.ditherMode.y);
    let tone = clamp(smoothstep(shadowStart, 1.0, max(shade, aoFactor)), 0.0, 1.0);
    let rawFreq = (pal.ditherMode.z / 2.828427) / (max(viewZ, 0.25) * 6.0);
    let logF = log2(max(rawFreq, 0.25));
    let oct0 = floor(logF);
    let frac = logF - oct0;
    let f0 = exp2(oct0);
    let ink = mix(hatchPattern(planeUV, f0, tone), hatchPattern(planeUV, f0 * 2.0, tone), frac);
    let hatchStrength = clamp(pal.settings.y * 5.0, 0.0, 0.85);
    let pColor = clamp(color * (1.0 - ink * hatchStrength), vec3f(0), vec3f(1));
    return pal.mapped[nearest(pColor, false)].xyz;
  }
  var th = 0.0;
  if (pal.ditherMode.x > 0.5) {
    let dims = vec2f(textureDimensions(native));
    let ndc = vec2f((f32(p.x) + 0.5) / dims.x * 2.0 - 1.0, 1.0 - (f32(p.y) + 0.5) / dims.y * 2.0);
    let ray = pal.camForward.xyz + pal.camRightTan.xyz * ndc.x + pal.camUpTan.xyz * ndc.y;
    let cell = floor(octEncode(normalize(ray)) * pal.ditherMode.z);
    th = interleavedGradient(cell) - 0.5;
  } else {
    let bottomUp = i32(textureDimensions(native).y) - 1 - p.y;
    th = (bayer[(p.x & 3) + ((bottomUp & 3) << 2)] + 0.5) / 16.0 - 0.5;
  }
  var weight = 1.0;
  if (pal.ditherMode.y > 0.0) {
    let luma = dot(color, weights);
    let dark = clamp(1.0 - smoothstep(0.18, 0.62, luma) + aoFactor * 0.85, 0.0, 1.0);
    weight = mix(1.0, dark, pal.ditherMode.y);
  }
  let noise = th * pal.settings.y * weight;
  let pColor = clamp(color + noise,vec3f(0),vec3f(1));
  return pal.mapped[nearest(pColor,false)].xyz;
}
@fragment fn fragment(@builtin(position) xy: vec4f) -> @location(0) vec4f {
  let p = vec2i(xy.xy);
  let veil = textureLoad(nativeVeil,p,0).r;
  let base = fill(p,veil);
  var mask = 0u;
  for (var i = 0i; i < 4; i++) {
    if (textureLoad(depth,pixelAt(p*2+vec2i(i&1,1-(i>>1))),0).r < .995) { mask |= 1u << u32(i); }
  }
  if (mask == 0u || (mask == 15u && max(max(pixelDepth(p-vec2i(1,0)),pixelDepth(p+vec2i(1,0))),
    max(pixelDepth(p-vec2i(0,1)),pixelDepth(p+vec2i(0,1)))) < .995)) {
    return vec4f(base,1);
  }
  var labels = array<i32,4>(-1,-1,-1,-1);
  for (var i = 0; i < 4; i++) {
    if ((mask & (1u << u32(i))) != 0u) {
      labels[i] = i32(nearest(textureLoad(high,pixelAt(p*2+vec2i(i&1,1-(i>>1))),0).rgb,true));
    }
  }
  var best = 0i; var score = 0i;
  for (var i = 0; i < 4; i++) {
    if (labels[i] < 0) { continue; }
    var count = 0i;
    for (var j = 0; j < 4; j++) { if (labels[i] == labels[j]) { count++; } }
    if (count > score) { best = labels[i]; score = count; }
  }
  let body = pal.mapped[best].xyz;
  let raw = body * .64;
  let ink = min(vec3f(1),raw * max(1.0,.12 / max(dot(raw,weights),.001)));
  let outline = mix(base,mix(body,ink,.65),f32(countOneBits(mask))*.25);
  return vec4f(mix(outline,base,veil),1);
}
`;

export async function createGaussianContourResolve(device, { format = 'rgba8unorm' } = {}) {
  if (!device?.createRenderPipelineAsync || !globalThis.GPUTextureUsage)
    throw new TypeError('A WebGPU device is required');
  function makePipeline(useLookup) {
    const label = useLookup ? 'Gaussian contour palette shortlist resolve' : 'Gaussian contour palette resolve';
    const module = device.createShaderModule({ label, code: shader(useLookup) });
    return device.createRenderPipelineAsync({
      label, layout: 'auto', vertex: { module, entryPoint: 'vertex' },
      fragment: { module, entryPoint: 'fragment', targets: [{ format }] }
    });
  }
  const [direct, accelerated] = await Promise.all([makePipeline(false), makePipeline(true)]);
  const maxColors = 64;
  const bytes = new Float32Array(24 + 8 * maxColors);
  const palette = device.createBuffer({ label: 'Contour palette', size: bytes.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  let colorUses = 0, current, lookup, lookupView, disposed = false, paletteDirty = true;

  function setWord(index, value) {
    const word = Math.fround(value);
    if (bytes[index] === word) return false;
    bytes[index] = word;
    paletteDirty = true;
    return true;
  }

  return {
    resolve(output, { high, depth, native, nativeDepth, nativeVeil }, { colors, grade, dither = .35, ao = 0, reach = 1, ditherSpace, sphereDither = false, ditherShadow = 0, cameraPose = null, tangents = null, fogNear = 0, depthSpan = 1, encoder } = {}) {
      if (disposed) throw new Error('Gaussian contour resolve is disposed');
      if (!output?.createView || output.format !== format || output.dimension !== '2d' || output.depthOrArrayLayers !== 1 ||
          output.sampleCount !== 1 || !(output.usage & GPUTextureUsage.RENDER_ATTACHMENT))
        throw new TypeError('Supply a single-sampled render target in the contour resolve format');
      const { width, height } = output;
      const sampledAt = (texture, scale) => texture?.createView && texture.width === width * scale &&
        texture.height === height * scale && texture.dimension === '2d' && texture.depthOrArrayLayers === 1 &&
        texture.sampleCount === 1 && (texture.usage & GPUTextureUsage.TEXTURE_BINDING);
      if (!sampledAt(high, 2) || !sampledAt(depth, 2) || !sampledAt(native, 1) || !sampledAt(nativeDepth, 1) ||
          !sampledAt(nativeVeil, 1) || depth.format !== 'rgba8unorm' || !['rgba8unorm', 'rgba16float'].includes(nativeDepth.format) ||
          nativeVeil.format !== 'r8unorm' || [native, nativeDepth, nativeVeil].includes(output))
        throw new TypeError('Supply sampled native and double-resolution color, RGBA8 depth and R8 veil textures');
      const count = Math.min(colors?.length ?? 0, maxColors);
      if (!count || ![dither, ao, reach, ditherShadow, fogNear, depthSpan].every(Number.isFinite) || reach <= 0 || depthSpan <= 0 ||
          (grade && grade.length < count * 3))
        throw new TypeError('Supply a palette, optional RGB grading, and finite contour resolve settings');

      let paletteChanged = setWord(0, count);
      setWord(1, dither);
      setWord(2, ao);
      setWord(3, reach);
      const requestedSpace = ditherSpace ?? (sphereDither ? 1 : 0);
      const mode = !cameraPose || !tangents ? 0 : requestedSpace === 2 ? 2 : requestedSpace === 1 ? 1 : 0;
      const sphereScale = mode ? (native.height / (2 * tangents.tanY)) * 2.828427 : 0;
      setWord(4, mode);
      setWord(5, Math.max(0, Math.min(1, ditherShadow)));
      setWord(6, sphereScale);
      setWord(7, depthSpan);
      if (mode) {
        const { eye, right, up, back } = cameraPose;
        const { tanX, tanY } = tangents;
        setWord(8, -back[0]); setWord(9, -back[1]); setWord(10, -back[2]); setWord(11, 0);
        setWord(12, right[0] * tanX); setWord(13, right[1] * tanX); setWord(14, right[2] * tanX); setWord(15, 0);
        setWord(16, up[0] * tanY); setWord(17, up[1] * tanY); setWord(18, up[2] * tanY); setWord(19, 0);
        setWord(20, eye[0]); setWord(21, eye[1]); setWord(22, eye[2]); setWord(23, fogNear);
      }
      for (let i = 0; i < count; i++) {
        const hex = colors[i], base = i * 4 + 24, mapped = base + maxColors * 4;
        for (let rgb = 0; rgb < 3; rgb++) {
          const channel = (hex >>> (16 - rgb * 8) & 255) / 255;
          paletteChanged = setWord(base + rgb, channel) || paletteChanged;
          setWord(mapped + rgb, grade ? grade[i * 3 + rgb] : channel);
        }
      }
      // A palette that is being edited or animated can use the direct shader
      // until its matching colors are reused enough to justify compiling them.
      colorUses = paletteChanged ? 1 : Math.min(colorUses + 1, stablePaletteResolves + 1);
      const useLookup = count >= paletteLookup.minColors && colorUses >= stablePaletteResolves;
      const pipeline = useLookup ? accelerated : direct;
      if (useLookup && !lookup) {
        lookup = device.createTexture({ label: 'Contour palette shortlist', size: [paletteLookup.width, paletteLookup.height],
          format: 'rgba8uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
        lookupView = lookup.createView();
      }
      if (useLookup && colorUses === stablePaletteResolves) {
        const table = paletteLookup.compile(colors, count);
        device.queue.writeTexture({ texture: lookup }, table.texels, { bytesPerRow: table.width * 4 },
          { width: table.width, height: table.height });
      }
      const textures = [high, depth, native, nativeDepth, nativeVeil];
      if (!current || pipeline !== current.pipeline || textures.some((texture, i) => texture !== current.textures[i])) {
        const [highView, depthView, nativeView, nativeDepthView, nativeVeilView] = textures.map(texture => texture.createView({ mipLevelCount: 1 }));
        const resources = [highView, depthView, nativeView, { buffer: palette }, nativeDepthView, nativeVeilView];
        if (useLookup) resources.push(lookupView);
        const entries = resources.map((resource, binding) => ({ resource, binding }));
        current = { pipeline, textures, bindings: device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }) };
      }
      if (paletteDirty) {
        device.queue.writeBuffer(palette, 0, bytes);
        paletteDirty = false;
      }
      const commands = encoder ?? device.createCommandEncoder({ label: 'Resolve Gaussian contours' });
      const pass = commands.beginRenderPass({
        colorAttachments: [{ view: output.createView({ mipLevelCount: 1 }), loadOp: 'clear', storeOp: 'store' }]
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, current.bindings);
      pass.draw(3);
      pass.end();
      if (!encoder) device.queue.submit([commands.finish()]);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      current = undefined;
      palette.destroy();
      lookup?.destroy();
    }
  };
}
