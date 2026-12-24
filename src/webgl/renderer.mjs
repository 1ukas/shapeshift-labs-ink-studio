import { gaussianFilter } from './gaussian-filter.mjs';
import { surfaceHistory, createSurfaceHistory } from './surface-history.mjs';
import { createLivePixelBoundaries } from './live-pixel-boundaries.mjs';
import { createCoverageVote } from './coverage-vote.mjs';
import { coverageFilter, createCoverageFilter, filterUnit } from './coverage-filter.mjs';
import { createGaussianProxyRenderer, gaussianProxyPlan } from './gaussian-part-proxies.mjs';
import { captureGaussianTurntable, gaussianCoverageFrame, gaussianNormalFrame } from './gaussian-turntable.mjs';
import { createSplatPaintPass, splatPaintStyle } from './splat-paint-pass.mjs';
import { createGaussianHarmonics } from './gaussian-harmonics.mjs';
import { createSurfaceOrder, surfaceOrderRegion, surfaceOrderSettings } from './surface-order.mjs';
import { createGaussianMaterialBinding, createGaussianMaterialPalette, gaussianMaterialPlan } from './gaussian-materials.mjs';
import {createEngravingBinding,createSurfaceEngraving} from './engraving.mjs';
import {createRestMarks} from './rest-marks.mjs';
import { createFootprintBinding } from './footprints.mjs';
import { createArtPixelFinish } from './art-pixel-finish.mjs';
import { createRenderGrid } from './render-grid.mjs';
import { createMaterialControls } from './material-controls.mjs';
import { applyDiffuseRamps } from './diffuse-ramps.mjs';
import { createLightEmitters } from './light-emitters.mjs';
import { createNativeCelDraw, createNativeDepthProbe } from './native-cel-pixels.mjs';
import { createInspection, inspectionDepth } from './inspection.mjs';
import { waterReflectionPlan, selectReflectionWorld } from './reflections.mjs';
import { readHybridDepth } from './hybrid-depth.mjs';
import { createFiniteCurvePass, finiteCurveMode, prepareFiniteCurves } from './finite-curves.mjs';
import { createRenderGraph, graphOwner, graphCapture, graphEffectPixel } from './render-graph.mjs';
import { createPixelLightingPass } from './pixel-lighting.mjs';
import { createFrameComposite, frameCamera, captureFrameCamera } from './frame-composite.mjs';
import { createSurfacePipeline } from './surfaces.mjs';
import { createDepthMeshPass } from './depth-mesh-proxies.mjs';
import { createSpriteReconstructionPipeline } from './sprite-reconstruction.mjs';
import { createResources } from './resources.mjs';
import { createTargets } from './targets.mjs';
import { createSplatPipeline } from './pipeline.mjs';
import { pixelShaderSources, scenePaletteSize, MAX_LAMPS, LIGHT_GRID, MAX_CELL_LIGHTS, SHELL_VIS_VECTORS } from './shaders.mjs';
import { createDepthSorter, makeCamera, cameraPose, withCameraPose, captureStreamingCamera } from './view.mjs';
import { waterBackgroundShader } from './water-optics.mjs';
import { createEnvironment } from './environment.mjs';
import { environmentBackgroundShader } from './environment-shaders.mjs';
import { portalComposite } from './portal-composite.mjs';
import { createExpandedInstances, createInstanceDraw, groupVisibility } from './instance-draw.mjs';
import { instancePlan, validateSize } from './instances.mjs';
import { prepareMaskRows } from './contribution-plan.mjs';
import { createViewerInput } from './viewer-input.mjs';

const zero = new Float32Array(4);
const empty = new Float32Array(0);
const emptySpans = new Int32Array(0);
const DEAD_SHELL_ROWS = new Uint32Array(512 * 8);
const depthClearOne = new Float32Array([1]);
const clearDepthDefault = new Float32Array([1, 0, 0, 1]);
const clearOnes = new Float32Array([1, 1, 1, 1]);
const clearVote = new Float32Array([0, 0, 0, 1]);
const onesVec2 = new Float32Array([1, 1]);
const uDepthPass1 = { u_surfaceDepthPass: 1 };
const uDepthPass2 = { u_surfaceDepthPass: 2 };
const uDepthPass0 = { u_surfaceDepthPass: 0 };
const uGpuCull1 = { u_gpuCull: 1 };
const uGpuCull0 = { u_gpuCull: 0 };
const uOpaquePass = { u_surfaceDepthPass: 1, u_surfaceAccum: 1 };
const uGapFillPass = { u_surfaceDepthPass: 2, u_surfaceAccum: 1 };
const uTransPass = { u_surfaceDepthPass: 3, u_surfaceAccum: 0, u_gpuCull: 0 };
const uSurfaceTransPass = { u_surfaceDepthPass: 3, u_surfaceAccum: 1, u_gpuCull: 0 };
const uAccumReset = { u_surfaceDepthPass: 0, u_surfaceAccum: 0, u_gpuCull: 0 };
const uQuadReset = { u_surfaceDepthPass: 0, u_surfaceAccum: 0 };
const noToneUniform = { u_toneOn: 0 };
const copyUniforms = { u_src: 8 };
const emptyArray = [];
const reconstructionSource = Symbol('reconstruction source');
const portalDepth = Symbol('portal depth'), hybridReflection = Symbol('reflection plane');
const portalLimit = 2;

function reconstruct(toolkit, world, frame, definition) {
  const api = toolkit.KIT?.reconstruction;
  if (!api) throw new Error('World reconstruction needs the Ink Studio KIT');
  return api.frame(world, frame.time ?? world.lookSnapshot?.time ?? 0, definition);
}
const rgb = hex => [(hex >> 16 & 255) / 255, (hex >> 8 & 255) / 255, (hex & 255) / 255];

function rgbInto(hex, out) {
  out[0] = (hex >> 16 & 255) / 255;
  out[1] = (hex >> 8 & 255) / 255;
  out[2] = (hex & 255) / 255;
  return out;
}

function palette(values, max = scenePaletteSize) {
  const result = new Float32Array(max * 3);
  for (let i = 0; i < Math.min(max, values.length); i++) result.set(rgb(values[i]), i * 3);
  return result;
}

function fillLampUniforms(lamps, pal, out) {
  const sources = lamps?.sources;
  const count = sources ? Math.min(sources.length, MAX_LAMPS) : 0;
  const { u_lamp: lamp, u_lamps: strength, u_lampBody: body, u_lampFalloff: falloff, u_lup: lift } = out;
  for (let i = 0; i < count; i++) {
    const s = sources[i], at = s.at, o = i * 4;
    lamp[o] = at[0];
    lamp[o + 1] = at[1];
    lamp[o + 2] = at[2];
    lamp[o + 3] = s.radius;
    strength[i] = s.strength;
    body[i] = s.body ?? 0;
    falloff[i] = s.falloff ?? 3;
  }
  const srcLift = lamps?.lift;
  for (let i = 0; i < scenePaletteSize; i++) lift[i] = srcLift?.[i] ?? i;
  out.u_lampN = count;
  out.u_lampGain = lamps?.gain ?? 1;
  out.u_lampSource = lamps?.source ?? 0;
  out.u_lpal = pal;
  return out;
}

const LIGHT_CELL = 8, CELL_EMPTY = 255, CELL_OVERFLOW = 254;

function createLightGrid(gl, resources) {
  const [nx, ny, nz] = LIGHT_GRID, cellCount = nx * ny * nz;
  const words = new Uint32Array(cellCount * MAX_CELL_LIGHTS / 4), slots = new Uint8Array(words.buffer);
  const counts = new Uint8Array(cellCount), built = new Float32Array(MAX_LAMPS * 4), origin = new Float32Array(4);
  let builtN = -1;
  const buffer = resources.allocate('Buffer');
  gl.bindBuffer(gl.UNIFORM_BUFFER, buffer);
  gl.bufferData(gl.UNIFORM_BUFFER, words.byteLength, gl.DYNAMIC_DRAW);
  // Shaders never set a block binding, so every LightGrid block reads uniform buffer binding 0.
  gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, buffer);

  function unchanged(lamp, n, ox, oy, oz) {
    if (n !== builtN || ox !== origin[0] || oy !== origin[1] || oz !== origin[2]) return false;
    for (let i = 0; i < n * 4; i++) if (lamp[i] !== built[i]) return false;
    return true;
  }

  function firstCell(value, low) {
    return Math.max(0, Math.floor((value - low) / LIGHT_CELL));
  }

  function lastCell(value, low, count) {
    return Math.min(count - 1, Math.floor((value - low) / LIGHT_CELL));
  }

  function axisGap(value, low) {
    return value < low ? low - value : value > low + LIGHT_CELL ? value - low - LIGHT_CELL : 0;
  }

  function addLamp(lamp, i, ox, oy, oz) {
    const x = lamp[i * 4], y = lamp[i * 4 + 1], z = lamp[i * 4 + 2], radius = Math.abs(lamp[i * 4 + 3]);
    const reach = radius + 0.01 + radius * 1e-4, reach2 = reach * reach;
    const x0 = firstCell(x - reach, ox), x1 = lastCell(x + reach, ox, nx);
    for (let cz = firstCell(z - reach, oz), z1 = lastCell(z + reach, oz, nz); cz <= z1; cz++) {
      const dz = axisGap(z, oz + cz * LIGHT_CELL);
      for (let cy = firstCell(y - reach, oy), y1 = lastCell(y + reach, oy, ny); cy <= y1; cy++) {
        const dy = axisGap(y, oy + cy * LIGHT_CELL), dyz = dy * dy + dz * dz;
        for (let cx = x0; cx <= x1; cx++) {
          const dx = axisGap(x, ox + cx * LIGHT_CELL);
          if (dx * dx + dyz > reach2) continue;
          const cell = (cz * ny + cy) * nx + cx, n = counts[cell];
          if (n < MAX_CELL_LIGHTS) slots[cell * MAX_CELL_LIGHTS + n] = i;
          else slots[cell * MAX_CELL_LIGHTS] = CELL_OVERFLOW;
          counts[cell] = n + 1;
        }
      }
    }
  }

  function build(lamp, n, ox, oy, oz) {
    slots.fill(CELL_EMPTY);
    counts.fill(0);
    for (let i = 0; i < n; i++) addLamp(lamp, i, ox, oy, oz);
    built.set(lamp.subarray(0, n * 4));
    builtN = n;
    origin[0] = ox; origin[1] = oy; origin[2] = oz; origin[3] = LIGHT_CELL;
    gl.bindBuffer(gl.UNIFORM_BUFFER, buffer);
    gl.bufferData(gl.UNIFORM_BUFFER, words, gl.DYNAMIC_DRAW);
  }

  function bounded(lamp, n) {
    for (let i = 0; i < n * 4; i++) if (!Number.isFinite(lamp[i])) return false;
    return true;
  }

  return function update(out, eye) {
    const lamp = out.u_lamp, n = out.u_lampN, grid = out.u_lightGrid;
    if (!n || !eye || !bounded(lamp, n) || !eye.every(Number.isFinite)) {
      grid[3] = 0;
      return;
    }
    const ox = (Math.floor(eye[0] / LIGHT_CELL) - nx / 2) * LIGHT_CELL;
    const oy = (Math.floor(eye[1] / LIGHT_CELL) - ny / 2) * LIGHT_CELL;
    const oz = (Math.floor(eye[2] / LIGHT_CELL) - nz / 2) * LIGHT_CELL;
    if (!unchanged(lamp, n, ox, oy, oz)) build(lamp, n, ox, oy, oz);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, buffer);
    grid.set(origin);
  };
}

function viewProjection(projection, view, matrix = new Float32Array(16)) {
  for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) {
    let v = 0;
    for (let k = 0; k < 4; k++) v += projection[k * 4 + row] * view[col * 4 + k];
    matrix[col * 4 + row] = v;
  }
  return matrix;
}

function inverseView(view, eye, out = new Float32Array(16)) {
  out[0] = view[0]; out[1] = view[4]; out[2] = view[8]; out[3] = 0;
  out[4] = view[1]; out[5] = view[5]; out[6] = view[9]; out[7] = 0;
  out[8] = view[2]; out[9] = view[6]; out[10] = view[10]; out[11] = 0;
  out[12] = eye[0]; out[13] = eye[1]; out[14] = eye[2]; out[15] = 1;
  return out;
}

function anchorPlane({ origin, normal: [x, y, z] }) {
  return [x, y, z, -(x * origin[0] + y * origin[1] + z * origin[2])];
}

function planeInView([x, y, z, d], { view, eye }) {
  return [view[0] * x + view[4] * y + view[8] * z, view[1] * x + view[5] * y + view[9] * z,
    view[2] * x + view[6] * y + view[10] * z, x * eye[0] + y * eye[1] + z * eye[2] + d];
}

function materialData(pixel, world) {
  const data = pixel.gpu(world);
  const lens = Float32Array.from(data.lens);
  const colors = Array.from(lens, (v, i) => Array.from(
    data.ramps.slice(i * 8, i * 8 + (Math.round(v) & 15)), Math.round));
  const group = colors.map((_, i) => i);
  const root = i => {
    while (group[i] !== i) i = group[i];
    return i;
  };
  for (let a = 0; a < lens.length; a++) for (let b = a + 1; b < lens.length; b++) {
    let shared = 0;
    for (const c of colors[a]) if (colors[b].includes(c)) shared++;
    if (shared >= 2) group[root(b)] = root(a);
  }
  lens.forEach((v, i) => { lens[i] = (Math.round(v) & 31) + root(i) * 32; });
  return { ...data, lens };
}

function simpleResolve(source) {
  return source
    .replaceAll('u_pixOn > 0.5', 'false')
    .replaceAll('u_ao > 0.0', 'false')
    .replaceAll('u_toneOn > 0.5', 'false')
    .replaceAll('u_remapLine > 0', 'false')
    .replaceAll('u_grade > 0.5', 'false')
    .replace('if (u_gk <= 0.0) return c;', 'return c;');
}

function sameValues(a, b) {
  return a?.length === b.length && b.every((value, i) => value === a[i]);
}

function createBackend(gl, toolkit, { specialize, reuseOrder, simpleOnly, surfaceAccum = false, surfaceBuffer = false, surfaceProjectionCapacity = 0, pointWarp, profile }) {
  const profileBegin = profile?.begin ?? (() => {});
  const profileEnd = profile?.end ?? (() => {});
  const resources = createResources(gl, profile);
  const sampleCoverage = toolkit.KIT?.procedural?.sampleCoverage;
  const coverageRules = toolkit.ContributionRules ?? toolkit.KIT?.procedural?.contributionRules;
  const stableDetailAPI = toolkit.StableDetail ?? toolkit.KIT?.stableDetail;
  const cutawayAPI = toolkit.KIT?.cutaway;
  let pipeline;
  try {
    const surfaceBufferMode = Boolean(surfaceBuffer);
    const pixelSources = options => pixelShaderSources(toolkit.PixelLook, { packedTone: true, ...options });
    const sources = surfaceBufferMode ? null : pixelSources();
    const program = source => resources.program(sources.POST_VS, source);
    const bootSpecs = surfaceBufferMode ? [] : [{ kind: 'clean', vertex: sources.POST_VS, fragment: sources.CLEAN_FS }];
    if (!surfaceBufferMode && (specialize || simpleOnly)) bootSpecs.push({ kind: 'simple', vertex: sources.POST_VS, fragment: simpleResolve(sources.POST_FS) });
    if (!surfaceBufferMode && !simpleOnly) bootSpecs.push({ kind: 'post', vertex: sources.POST_VS, fragment: sources.POST_FS });
    const bootCompiled = resources.programs(bootSpecs);
    const clean = bootCompiled[0];
    let simple = bootSpecs[1]?.kind === 'simple' ? bootCompiled[1] : undefined;
    let simpleGaps;
    const paletteLookup = toolkit.PixelLook.paletteLookup;
    const paletteLookupUnit = 27;
    let bindPaletteLookup, lookupColors, lookupTable, lookupUses = 0;
    const lookupPrograms = new Map();
    const bootPost = bootSpecs[bootSpecs.length - 1]?.kind === 'post' ? bootCompiled[bootCompiled.length - 1] : undefined;
    // Rebirth hosts can opt into geometry specialization through the lower
    // level pipeline. The canvas path specializes its own fullscreen resolve.
    const motionAPI = toolkit.ArtDirection ?? toolkit.KIT?.artDirection;
    const footprintAPI = toolkit.KIT?.splatFootprints;
    const spriteLOD = toolkit.KIT?.sprite?.reconstruction;
    const spriteLodUnit = 28, meshDepthUnit = 29; // Temporarily borrows the surface emitter shadow slot.
    const pbrUnit = 30;
    const surfaceNormalUnit = 5;
    const splatPaletteUnit = 6;
    const pageFadeUnit = 17;
    let pageFadeTable, pageFadeSource, pageFadeVersion;
    let shellVisBuffer, shellVisSource, shellVisVersion;
    let surfaceNormalTable, surfaceNormalSource, surfaceNormalRows, surfaceNormalCount;
    let pbrRows, pbrTable, pbrRowSource, uploadedPbrRamps, pbrRest;
    let spriteLodTable, uploadedSpriteMask, spriteReconstructionPipeline;
    let footprintBinding,engravingBinding,restBinding,restTarget,surfaceEngraving;
    const engravingAPI=toolkit.KIT?.engraving;
    const stability=toolkit.ArtStability??toolkit.KIT?.artStability;
    const airflow = toolkit.KIT?.procedural?.airflow, climateAPI = toolkit.KIT?.environmentFrame;
    pipeline = createSplatPipeline(gl, { specialize, sampleCoverage, coverageRules, stableDetail: stableDetailAPI, cutaway:cutawayAPI?.glsl, airflow, footprintGLSL:footprintAPI?.glsl,screenPrintGLSL:engravingAPI?.print?.glsl, spriteReconstructionGLSL:spriteLOD?.glsl, pbrGLSL:toolkit.KIT?.pbr?.glsl, surfaceProjectionCapacity, surfaceBuffer: surfaceBufferMode, pointWarp, profile });
    const lampScratch = {
      u_lamp: new Float32Array(MAX_LAMPS * 4), u_lamps: new Float32Array(MAX_LAMPS),
      u_lampBody: new Float32Array(MAX_LAMPS), u_lampFalloff: new Float32Array(MAX_LAMPS),
      u_lampN: 0, u_lampGain: 1, u_lampSource: 0, u_lpal: null, u_lup: new Int32Array(scenePaletteSize),
      u_lightGrid: new Float32Array(4)
    };
    const updateLightGrid = createLightGrid(gl, resources);
    const surfaceDepthUniformScratch = { u_surfaceNormals: surfaceNormalUnit, u_surfaceNormalCount: 0, u_surfaceDepthFar: 0 };
    const vpScratch = new Float32Array(16), prevVPScratch = new Float32Array(16), invViewScratch = new Float32Array(16);
    let hasPrevVP = false;
    const viewportScratch = new Float32Array(2), lookScaleScratch = new Float32Array(2), proxyGridScratch = new Float32Array(2);
    const fogColorScratch = new Float32Array(3), lineColorScratch = new Float32Array(3), bgColorScratch = new Float32Array(4);
    const bornScratch = new Float32Array(4), fogpScratch = new Float32Array(4);
    const effectTimesScratch = new Float32Array(4), waterRainTimeScratch = new Float32Array(2), effectWindScratch = new Float32Array(4);
    const splatBaseUniforms = {
      u_data: 0, u_bones: 4, u_fine: 7, u_filterRows: filterUnit, u_instances: 15,
      u_pageFade: pageFadeUnit, u_hasPageFade: 0, u_hasShellVis: 0, u_surfaceNormals: 0, u_surfaceNormalCount: 0, u_fineOn: 0, u_fpal: null, u_view: null,
      u_proj: null, u_time: 0, u_scale: 1, u_ortho: 0,
      u_motionCadence: false, u_rainWind: null, u_motionWind: false,
      u_effectTimes: effectTimesScratch, u_waterAndRainTime: waterRainTimeScratch, u_effectWind: effectWindScratch,
      u_emissiveWind: 0, u_arrivalPlane: zero, u_splatPlane: zero, u_cutPlane: zero, u_warpFirst: -1, u_sampleWithdrawal: 0,
      u_born: bornScratch, u_detailTexture: null, u_detailGeometry: null,
      u_preserveSceneY: false, u_crisp: 1, u_splatCoverage: 0, u_dilate: 0.15, u_near: 0.1,
      u_gpuCull: 0, u_baseSplat: 0, u_camPos: null, u_cullBackfaces: 0, u_backfaceBias: 0,
      u_paintMarker: 0, u_afterimageStart: 0, u_screenPrintOn: true, u_brushworkOn: true,
      u_fog: fogColorScratch, u_fogp: fogpScratch, u_indexed: 0
    };
    const projectDrawUniforms = { u_viewport: viewportScratch, u_focal: 1, u_snap: 0, u_materialGridScale: 1, u_gpuCull: 1 };
    const quadDrawUniforms = {
      u_viewport: viewportScratch, u_focal: 1, u_near: 0, u_ortho: 0, u_surfaceDepthFar: 0,
      u_surfaceDepthPass: 1, u_surfaceAccum: 0, u_crisp: 1, u_hard: 0, u_gly: 0,
      u_fpal: null, u_fog: fogColorScratch, u_idx: 0, u_gaussianNormalCutoff: 0,
      u_paintPass: false, u_historyOwner: false
    };
    const drawGeometryUniforms = {
      u_markPass: false, u_filterMatte: false, u_meshDepthProxy: meshDepthUnit, u_geometryDepth: 0,
      u_proxyGrid: onesVec2, u_portalCoverPlane: zero,
      u_paintPass: false, u_splatPaintPass: false, u_coverageVotePass: false,
      u_historyOwner: false, u_gaussianMaterialPass: false, u_surfacePeel: false,
      u_gaussianNormalCutoff: 0, u_contourStage: 0,
      u_materialGridScale: 1, u_facingGridScale: 1,
      u_spriteLodGrid: onesVec2, u_viewport: viewportScratch, u_lookViewport: viewportScratch,
      u_focal: 1
    };
    const lookViewportScaleUniform = { u_lookViewportScale: lookScaleScratch };
    const resolveUniforms = {
      u_waterMask: 11,
      u_scene: 1, u_depth: 2, u_crispScene: 5, u_crispDepth: 6, u_keyTex: 15,
      u_surfaceAccum: 0,
      u_pixOn: 0, u_keyOn: 0, u_sprOn: 0, u_paintOn: false,
      u_idxTex: 9, u_sprLayer: 13, u_markA: 0, u_pal: null, u_n: 0, u_luma: 0,
      u_bypass: 0, u_colored: 0, u_dither: 0, u_line: lineColorScratch,
      u_remapLine: 0, u_edge: 0, u_lines: 0, u_lineGap: 1,
      u_lineK: 1, u_lineLit: 1, u_refract: 6, u_ao: 0,
      u_aor: 0, u_gk: 0, u_bars: 0, u_grade: 0
    };
    const cleanUniforms = {
      u_look: 8, u_dep: 6, u_keep: 0.3,
      u_scopedOnly: false, u_hasDetailFlags: false, u_protectGaps: false,
      u_detailOwners: 8, u_detailFlags: 8, u_detailWater: false, u_waterMask: 8, u_lineClean: 0
    };
    const palScratch = new Float32Array(scenePaletteSize * 3);
    const palHexCache = new Uint32Array(scenePaletteSize);
    let palCacheLength = -1;
    function cachedPalette(values) {
      const len = Math.min(scenePaletteSize, values.length);
      let same = len === palCacheLength;
      if (same) {
        for (let i = 0; i < len; i++) {
          if (palHexCache[i] !== (values[i] >>> 0)) { same = false; break; }
        }
      }
      if (!same) {
        palScratch.fill(0);
        for (let i = 0; i < len; i++) {
          const hex = values[i] >>> 0;
          palHexCache[i] = hex;
          palScratch[i * 3] = (hex >> 16 & 255) / 255;
          palScratch[i * 3 + 1] = (hex >> 8 & 255) / 255;
          palScratch[i * 3 + 2] = (hex & 255) / 255;
        }
        palCacheLength = len;
      }
      return palScratch;
    }
    let submittedScratch = new Int32Array(0);
    let sortedMovingScratch = new Int32Array(0);
    let sortedBackScratch = new Int32Array(0);
    const copyIntoInt32 = (src, scratch) => {
      const len = src.length;
      if (len > scratch.length) scratch = new Int32Array(len);
      for (let i = 0; i < len; i++) scratch[i] = src[i];
      return scratch;
    };
    const emptyVao = resources.allocate('VertexArray');
    const maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE), maxBuffers = gl.getParameter(gl.MAX_DRAW_BUFFERS);
    const targets = createTargets(gl, resources);
    const { target, table, textureUnit, supportsHalfFloatFbo } = targets;
    if (surfaceBufferMode) {
      if (!surfaceAccum) throw new Error('Ink Studio surface buffer requires surfaceAccum: true');
      const maxAttachments = gl.getParameter(gl.MAX_COLOR_ATTACHMENTS);
      const maxFragUnits = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS);
      const maxVertUnits = gl.getParameter(gl.MAX_VERTEX_TEXTURE_IMAGE_UNITS);
      if (maxBuffers < 2 || maxAttachments < 2)
        throw new Error(`Ink Studio surface buffer requires 2 draw buffers and color attachments (device has ${maxBuffers} / ${maxAttachments})`);
      if (maxFragUnits < 16 || maxVertUnits < 16)
        throw new Error(`Ink Studio surface buffer requires 16 texture image units per stage (device has ${maxVertUnits} vertex / ${maxFragUnits} fragment)`);
      if (!supportsHalfFloatFbo)
        throw new Error('Ink Studio surface buffer requires EXT_color_buffer_float or EXT_color_buffer_half_float');
    }
    let splatPaletteTex, splatPaletteRows, splatPaletteLen = -1, splatPaletteHex, splatPaletteDirty = false;
    function uploadSplatPalette(values) {
      const len = values.length;
      if (len > 256) throw new RangeError(`Surface buffer supports at most 256 palette swatches (got ${len})`);
      if (len > maxSize) throw new RangeError('Palette exceeds the WebGL texture size limit');
      gl.activeTexture(gl.TEXTURE0 + splatPaletteUnit);
      splatPaletteTex ??= resources.texture();
      gl.bindTexture(gl.TEXTURE_2D, splatPaletteTex);
      let same = len === splatPaletteLen;
      if (same) {
        for (let i = 0; i < len; i++) {
          if (splatPaletteHex[i] !== (values[i] >>> 0)) { same = false; break; }
        }
      }
      if (!same) {
        if (len !== splatPaletteLen) {
          splatPaletteRows = new Float32Array(len * 4);
          splatPaletteHex = new Uint32Array(len);
        }
        for (let i = 0; i < len; i++) {
          const hex = values[i] >>> 0;
          splatPaletteHex[i] = hex;
          const o = i * 4;
          splatPaletteRows[o] = (hex >> 16 & 255) / 255;
          splatPaletteRows[o + 1] = (hex >> 8 & 255) / 255;
          splatPaletteRows[o + 2] = (hex & 255) / 255;
        }
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, len, 1, 0, gl.RGBA, gl.FLOAT, splatPaletteRows);
        splatPaletteLen = len;
        splatPaletteDirty = true;
      }
    }
    const splatPaletteUniform = { u_splatPalette: splatPaletteUnit };
    let coverageResolve, lastFilterDefinition, filterSettings;
    let splatPaintPass, coverageVotePass, gaussianMaterialBinding, gaussianMaterialPalette, surfaceOrdering;
    // The material-controls pass uses unit 31 before the splat draw.
    let gaussianProxies;
    const gaussianRows = createGaussianHarmonics(gl, resources, 31, maxSize);
    const environment = createEnvironment(gl,resources,targets,maxSize,toolkit);
    const emitterLighting=createLightEmitters(gl,resources,targets,maxSize,toolkit);
    const highlightAPI = toolkit.KIT?.highlightCels;
    const foamAPI = toolkit.KIT?.shoreFoam;
    const nativeCelAPI = toolkit.KIT?.nativeCelPixels;
    const retainedAPI = toolkit.KIT?.protectedPixels;
    let drawNativeCels, probeNativeDepth;
    const materialControls=createMaterialControls(gl,resources,targets,maxSize,toolkit);
    const skyPrograms = new Map();
    const canSurfaceAccum = Boolean(surfaceAccum);
    const dryGeometry = surfaceBufferMode ? null : target(2);
    const dryContours = surfaceBufferMode ? null : target(2);
    const plainOwner = surfaceBufferMode ? null : target();
    const key = surfaceBufferMode ? null : target(1, { integer: true });
    let surfaceGeometry;
    const wetVariants = new Map(), filteredTargets = new Map();
    let halfColor;
    let graphOwnership, normalOwner, wetGeometry, wetContours, waterTexture, packedWater, maskOwner, glassBoundary, dryGlassGeometry, wetGlassGeometry;
    let portalSpriteLayer;
    const portalPrograms = new Map();
    const portalTargets = { destinations: [] }, reflectedPortalTargets = { destinations: [] };
    const portalApertures = [];
    let lastWater, lastWaterTime, uploadedWater, waterWidth = 0, waterHeight = 0;
    let waterLookSource, waterLookPlan, waterOpticalPlan, mappedWater;
    let opticsDefinition, opticsWorld, opticsPlan, opticsTime;
    const cleaned = surfaceBufferMode ? null : target();
    const finished = surfaceBufferMode ? null : target();
    const holdSettings = surfaceHistory.prepare(true);
    let lightingHistory, paletteHistory, liveBoundaries;
    const detailAPI = toolkit.DetailBudgets ?? toolkit.KIT?.detailBudgets;
    const detailResolveUnit = 26; // Unit 7 can hold a palette constraint or layered glass during resolve.
    const qualityAPI = toolkit.KIT?.passQuality;
    const contract = toolkit.KIT?.renderContract;
    const lighting = toolkit.KIT?.splatRelighting, shotLighting = toolkit.KIT?.shotLighting, relightUnit = 21;
    const relitSprites = new Map();
    let relightData, relightRows, shotRows, lastRelighting;
    const opticalUnit = 22;
    let opticalData, opticalRows, lastOptical;
    const detailPlans = new WeakMap();
    const qualityPlans = new WeakMap();
    let detailTable, uploadedDetailFlags;
    let materialStyleTable, materialStyleUpload;
    const facingUnit = 24, facingPlans = new WeakMap();
    // Optical splat rows are only sampled during geometry, so the resolve can
    // use that unit for bones without replacing its glass and depth inputs.
    const facingBoneUnit = opticalUnit;
    const facingSurface = toolkit.SurfaceLook ?? toolkit.KIT?.surface;
    const facingAPI = facingSurface?.facingColors;
    let facingTable, uploadedFacing;
    let paintOverlay, paintData, lastPaintView;
    const data = table(surfaceBufferMode ? 1024 : 2048, 0, maxSize, { integer: surfaceBufferMode }), bones = table(768, 4, maxSize);
    const fine = table(1536, 7, maxSize), pattern = table(2048, 10, maxSize);
    const toneStops = resources.texture();
    let constraintRows, constraintSlots, constraintPlan, constraintKey, constraintWorld, constraintMetadata, constraintCount, constraintMap, maskAt, constraintLab, constraintPairs, constraintAnchor;
    const contributionPost = new Map(), constrainedPosts = new Map();
    let maskSites, siteState, maskTexture, glassWorld, glassData, glassIndices;
    const rasterKeys = new WeakMap(), warnedPalettes = new WeakSet();
    let rasterKey = 0;
    const sort = createDepthSorter(), transparencyAPI = toolkit.KIT?.procedural?.splatOrder;
    const uploadDirtyScratch = [];
    const afterimagesAPI = toolkit.KIT?.afterimages;
    const previewPipelines = [];
    const surfacePipelines = [], brickPipelines=new Map();
    const brickShaders={cache:new Map(),program:resources.program};
    let lastBrickLayers=[],lastReliefMeshes=[],lastSimulationMaterials;
    let depthMeshPass, finiteCurvePass, lastDepthProxy = false;
    let emitterSurfacePipeline, reflectionTarget, secondaryReflectionTarget, reflectionAtlas, reflectionAtlasSize, reflectionAtlasFramebuffer;
    let artPixelFinish, correctionStage;
    const clusterAPI = toolkit.KIT?.colorClusters, boundaryAPI = toolkit.KIT?.boundaryCels;
    const historiesByDepth = [];
    function historiesAt(depth) {
      return historiesByDepth[depth] ??= {
        transparency: new WeakMap(), afterimages: afterimagesAPI?.history(), clusters: clusterAPI?.history()
      };
    }
    let post = bootPost, simpleUnavailable = false, keyProgram, copy, spriteProgram, spriteEnvProgram, spriteLayer, spriteTable, anchors;
    let lastWorld, lastData, lastCount, lastOutput, lastDetail, lastEnvironment, lastStaged, lastDiffuseRamps, fineValues, materials, anchorCount = 0;
    let packed = empty, historyValid = false, previousPalette, previousDetailRanges, previousSection, lastQualityKey;
    let toneKey, tone, uploadedTone, sorted, instanceDraw, expandInstances, lastInstances;

    let lastOpaque = false;
    function hasGlass(rows, count) {
      for (let i = 11; i < count * 16; i += 16) if (Math.round(rows[i]) & 256) return true;
      return false;
    }

    function orderFor(world, frame, camera, time, isNew, plan, width, height, scale,
      tolerance, histories, source, rainClocks, rainWind, quality, spriteMask, curveRows, rasterRows, accum = false, allowGpuCull = false) {
      const far = spriteMask?.hasFar ? spriteMask : null;
      const keep = i => !curveRows?.[i] && (!quality || quality.keep[i]) && !spriteLOD?.hidden(far?.codes[i]);
      function submitted(indices, references) {
        if (!quality && !far && !curveRows) return indices;
        if (!references) return indices.filter(keep);
        let count=0;
        if (submittedScratch.length < indices.length) submittedScratch = new Int32Array(indices.length);
        for(let i=0;i<indices.length;i+=2) if (keep(indices[i])) {
          submittedScratch[count++]=indices[i];
          submittedScratch[count++]=indices[i+1];
        }
        return submittedScratch.subarray(0,count);
      }
      const sceneTime = frame.time ?? world.lookSnapshot?.time ?? 0;
      const seeking = tolerance && sorted?.source === source && sorted.histories === histories && sceneTime < sorted.sceneTime;
      let history = histories.get(source);
      if (!tolerance || frame.order) histories.delete(source);
      else {
        if (!history) histories.set(source, history = transparencyAPI.history());
        if (frame.resetTransparency || seeking) history.reset();
      }
      if (frame.order) {
        if (frame.changedRows?.length !== 0) sort.invalidate();
        pipeline.setSpans(emptySpans, false);
        pipeline.setOrder(submitted(frame.order,false));
        pipeline.setTransparentOrder(emptySpans, false);
        sorted = null;
        return;
      }
      const moving = world.moving ?? emptyArray, back = world.back ?? emptyArray;
      const { livePages, livePagesVersion } = world;
      const fogReach = world.fog?.range?.[1];
      const sameFogReach = (a, b) => a === b || (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 0.5);
      const { chunkVisible } = frame;
      if (sort.setCullMargin(frame.pointWarp?.reach ?? 0)) sorted = null;
      const canReuse = reuseOrder && (!livePages || livePagesVersion !== undefined) && !world.anim?.bones?.length;
      const clock = moving.length ? [time,...rainClocks,...rainWind] : emptyArray;
      const viewport = plan ? [width,height,scale,camera.tangent,camera.clipNear,+camera.ortho] : emptyArray;
      if (canReuse && !isNew && (frame.changedRows?.length === 0 || plan && !world.count && !frame.changedRows) &&
          !frame.resetTransparency && !seeking && sorted?.tolerance === tolerance && sorted.accum === accum && sorted.allowGpuCull === allowGpuCull && sameValues(sorted.clock,clock) &&
          (!tolerance || sorted.histories === histories) &&
          sorted.livePages === livePages && sorted.livePagesVersion === livePagesVersion &&
          sameFogReach(sorted.fogReach, fogReach) && sorted.chunkVisible === chunkVisible &&
          sorted.quality === quality && sorted.far === far && sorted.rasterRows === rasterRows &&
          (sorted.curveRows === curveRows || curveRows && sameValues(sorted.curveRows,curveRows)) &&
          sorted.revision === plan?.orderRevision && sameValues(sorted.viewport,viewport) &&
          sameValues(sorted.view, camera.view) && sameValues(sorted.projection, camera.projection) && sameValues(sorted.moving, moving) && sameValues(sorted.back, back)) {
        if (!frame.dynamicChangedRows?.length) {
          sorted.sceneTime = sceneTime;
          return;
        }
        if (accum && sort.gpuCull && sort.updateDynamic(world, camera.view, camera.projection, frame.scale ?? 1,
            frame.dynamicChangedRows, frame.chunkVisible, frame.cullBackfaces && !camera.ortho ? camera.eye : undefined,
            coverageRules?.coverageStride ?? 4, coverageRules?.softCoverage ?? 2)) {
          pipeline.setTransparentOrder(submitted(sort.transparentOrder, !!plan), !!plan);
          sorted.sceneTime = sceneTime;
          return;
        }
      }
      const visible = plan && groupVisibility(plan,camera,width,height,scale);
      const backRows = tolerance && back.length ? new Set(back) : null;
      const { data, opticalSplats } = world;
      const stabilize = tolerance ? (order, depths) => history.sort(order, {
        data: source.data, layout: frame.instances, view: camera.view, time: sceneTime, tolerance, depthAt: i => depths[i],
        transparentAt: i => transparencyAPI.isTransparent(data, i, data[i * 16 + 3], opticalSplats?.[i * 12 + 3], backRows)
      }) : undefined;
      const gpuCull = allowGpuCull && !quality && !far && !curveRows;
      const order = sort(world, camera.view, time, visible, plan?.rows, stabilize, rainClocks, rainWind,
        camera.ortho ? undefined : camera.eye, rasterRows, camera.projection, frame.scale ?? 1, frame.changedRows, frame.chunkVisible, frame.cullBackfaces,
        accum, coverageRules?.coverageStride ?? 4, coverageRules?.softCoverage ?? 2, gpuCull, frame.dynamicChangedRows);
      pipeline.setSpans(sort.gpuCull ? sort.staticSpans : emptySpans, sort.gpuCull);
      pipeline.setOrder(submitted(order,!!plan), !!plan);
      pipeline.setTransparentOrder(accum ? submitted(sort.transparentOrder, !!plan) : emptySpans, !!plan);
      if (canReuse) {
        sortedMovingScratch = copyIntoInt32(moving, sortedMovingScratch);
        sortedBackScratch = copyIntoInt32(back, sortedBackScratch);
        sorted = { view: camera.view, projection: camera.projection,
          moving: sortedMovingScratch.subarray(0, moving.length), back: sortedBackScratch.subarray(0, back.length),
          clock, tolerance, accum, allowGpuCull, sceneTime, source, histories, revision:plan?.orderRevision, viewport, quality, far, curveRows, rasterRows,
          livePages, livePagesVersion, fogReach, chunkVisible };
      } else {
        sorted = null;
      }
    }

    function prepareDetail(world, budget) {
      if (!budget?.affectsCleanup && !budget?.fineOff) return null;
      const definition = world.look.detailBudgets;
      const previous = detailPlans.get(world);
      if (previous?.definition === definition && previous.count === world.count &&
          previous.metadata === world.renderMetadata && previous.tiles === world.fine) return previous;
      const at = budget.bind(world);
      const flags = budget.affectsCleanup && Float32Array.from({ length: world.count }, (_, i) => budget.flags(at(i)));
      let fine = world.fine;
      if (fine && budget.fineOff) {
        for (let i = 0; i < world.count; i++) {
          const marker = i * 12 + 11;
          if (fine[marker] && at(i)?.fine === false) {
            if (fine === world.fine) fine = fine.slice();
            fine[marker] = 0;
          }
        }
      }
      const detail = { definition, count: world.count, metadata: world.renderMetadata, tiles: world.fine,
        fine, flags: flags && flags.some(Boolean) ? flags : null };
      detailPlans.set(world, detail);
      return detail;
    }

    function prepareQualityRows(world, frame, quality, key, particleStart) {
      if (!quality?.rows) return null;
      const prior = qualityPlans.get(world);
      if (frame.changedRows?.length === 0 && prior?.key === key && prior.data === world.data &&
          prior.metadata === world.renderMetadata && prior.count === world.count && prior.particleStart === particleStart)
        return prior.selection;
      const selection = qualityAPI.planRows(world, quality, { particleStart, silhouette: frame.silhouetteProtection });
      qualityPlans.set(world, { key, data: world.data, metadata: world.renderMetadata, count: world.count, particleStart, selection });
      return selection;
    }

    function bindMaterialStyles(world, group, plan, dirtyRows) {
      const source = world.materialPixelStyles, previous = materialStyleUpload;
      const fresh = !previous || previous.group !== group || previous.source !== source ||
        previous.count !== world.count;
      if (fresh) {
        let rows = source;
        if (plan) {
          rows = new Float32Array((world.count + plan.sharedCount) * 4);
          if (source) rows.set(source.subarray(0, world.count * 4));
          for (const asset of plan.assets) if (asset.materialPixelStyles)
            rows.set(asset.materialPixelStyles, (world.count + asset.offset) * 4);
        }
        materialStyleUpload = { group, source, rows, count: world.count };
        materialStyleTable.upload(rows, (world.count + (plan?.sharedCount ?? 0)) * 4);
      } else if (dirtyRows?.length && source) {
        if (plan) for (const row of dirtyRows) {
          const from = row * 512 * 4, end = Math.min(from + 512 * 4, world.count * 4);
          previous.rows.set(source.subarray(from, end), from);
        }
        materialStyleTable.upload(previous.rows, (world.count + (plan?.sharedCount ?? 0)) * 4, dirtyRows);
      } else materialStyleTable.bind();
    }

    function resolveProgram(needsFull) {
      if (specialize && !simpleUnavailable && !needsFull) {
        try {
          return simple ??= program(simpleResolve(sources.POST_FS));
        } catch (error) {
          if (gl.isContextLost()) throw error;
          simpleUnavailable = true;
        }
      }
      return post ??= program(sources.POST_FS);
    }

    function lookupResolve(needsFull, colors, count) {
      if (!paletteLookup || count < paletteLookup.minColors) return;
      const stable = lookupColors?.length === count && lookupColors.every((color, i) => color === colors[i]);
      if (!stable) {
        lookupColors = colors.slice(0, count);
        lookupTable = null;
        lookupUses = 0;
      }
      lookupUses = Math.min(8, lookupUses + 1);
      if (lookupUses < 8) return;
      const useSimple = !needsFull && (specialize || simpleOnly) && !simpleUnavailable;
      if (!lookupPrograms.has(useSimple)) {
        const fragment = (useSimple ? simpleResolve(sources.POST_FS) : sources.POST_FS)
          .replace('#version 300 es', '#version 300 es\n#define INK_PALETTE_LOOKUP');
        try {
          lookupPrograms.set(useSimple, program(fragment));
        } catch (error) {
          if (gl.isContextLost()) throw error;
          lookupPrograms.set(useSimple, null);
        }
      }
      const shader = lookupPrograms.get(useSimple);
      if (shader) {
        bindPaletteLookup ??= paletteLookup.webgl(gl, resources.allocate('Texture'), paletteLookupUnit);
        bindPaletteLookup(lookupTable ??= paletteLookup.compile(lookupColors));
      }
      return shader;
    }

    function beginFullscreen(shader, destination, width, height) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, destination);
      gl.viewport(0, 0, width, height);
      gl.bindVertexArray(emptyVao);
      gl.useProgram(shader.p);
    }

    function fullscreen(shader, destination, width, height, values) {
      beginFullscreen(shader, destination, width, height);
      shader.set(values);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    function prepareTone(definition) {
      if (!definition) return null;
      const next = JSON.stringify(definition);
      if (toneKey !== next) {
        tone = toolkit.PixelLook.prepareTone(definition, toolkit.KIT?.procedural?.materials?.blueNoise);
        toneKey = next;
      }
      return tone;
    }

    function bindTone(prepared) {
      if (!prepared) return noToneUniform;
      textureUnit(12, toneStops);
      if (uploadedTone !== prepared) {
        // The first row holds the stops and the rest hold the threshold tile.
        const width = Math.max(prepared.stops.length, prepared.width), height = prepared.height + 1;
        const table = new Float32Array(width * height * 4);
        prepared.stops.forEach(([at, hex], i) => table.set([...rgb(parseInt(hex.slice(1), 16)), at], i * 4));
        for (let y = 0; y < prepared.height; y++) for (let x = 0; x < prepared.width; x++)
          table[((y + 1) * width + x) * 4] = prepared.thresholds[y * prepared.width + x];
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, table);
        uploadedTone = prepared;
      }
      return { u_toneOn: 1, u_toneCut: prepared.cutoff, u_toneAmt: prepared.amount, u_toneN: prepared.stops.length,
        u_toneStops: 12, u_toneThSize: [prepared.width, prepared.height] };
    }

    function prepareConstraints(world, definition, skipMasks) {
      if (definition === undefined || definition === false) return null;
      const key = JSON.stringify([definition, world.pal, world.paletteRoles, skipMasks],(name,value)=>{
        if (name !== 'frames' || !Array.isArray(value)) return value;
        if (!rasterKeys.has(value)) rasterKeys.set(value,++rasterKey);
        return { rasterFrames:rasterKeys.get(value) };
      });
      if (key === constraintKey && world === constraintWorld && world.renderMetadata === constraintMetadata &&
          world.count === constraintCount) return constraintPlan;
      const plan = toolkit.PixelLook.preparePaletteConstraints(definition, {
        palette: world.pal, roles: world.paletteRoles, blueNoise: toolkit.KIT?.procedural?.materials?.blueNoise, skipMasks, skipDitherRegions: true,
        maskSupported:mask=>Boolean(coverageRules?.supportsMask(mask))
      });
      if (plan) {
        constraintRows ??= resources.texture();
        constraintSlots ??= table(1024, 4, maxSize);
        constraintMap = 49 + Math.ceil(Math.max(...plan.palettes.map(row => row.ranks.length)) / 4);
        maskAt = constraintMap + Math.max(...plan.palettes.map(row => (row.grade?.length ?? 0) / 3));
        plan.masked = plan.palettes.some(row => row.maskSource);
        const masks = plan.masked && prepareMaskRows(plan.palettes,coverageRules,maxSize);
        plan.textured = Boolean(masks?.texture);
        constraintLab = maskAt + (plan.masked ? 6 : 0);
        constraintPairs = constraintLab + (plan.palettes.some(row=>row.matchId) ? 48 : 0);
        constraintAnchor=constraintPairs+Math.max(...plan.palettes.map(row=>row.pairs?.length??0));
        const width=constraintAnchor+2;
        const rows = new Float32Array(width * 4 * plan.palettes.length);
        plan.palettes.forEach((palette, i) => {
          const offset = i * width * 4;
          const anchor=palette.anchor, mode=anchor ? ['screen','world','object','view'].indexOf(anchor.dither) : -1;
          rows.set([...(anchor?.origin??[0,0,0]),anchor?.spacing??1,mode,...(palette.tuning?.fade??[0,0]),0],
            offset+constraintAnchor*4);
          rows.set([palette.count, palette.packed.length, palette.width, palette.height], offset);
          if (!palette.mapOnly) palette.swatches.forEach((swatch, j) => rows.set(swatch, offset + (j + 1) * 4));
          rows[offset + 7] = palette.amount;
          rows[offset + 11] = Number(palette.source === 'graded');
          rows[offset + 15] = palette.mapOnly ? 2 : Number(Boolean(palette.grade));
          rows[offset + 19] = palette.matchId ?? 0;
          rows[offset + 23] = palette.pairs ? palette.pairs.length+1 : 0;
          rows[offset + 27] = palette.tuning?.scale ?? 1;
          rows[offset + 31] = palette.tuning?.screenGain ?? 1;
          // Two 24-bit words per permission fit exactly in the float texture.
          palette.reserveAccess?.forEach((access, i) => {
            const slot = palette.count + i, word = Math.floor(slot / 24), bit = 1 << (slot % 24);
            if (access & 1) rows[offset + (8 + word) * 4 + 3] += bit;
            if (access & 2) rows[offset + (10 + word) * 4 + 3] += bit;
          });
          palette.pairs?.forEach(({slots,lightness},j)=>
            rows.set([...slots,...(lightness ?? [-1,1])],offset+(constraintPairs+j)*4));
          palette.lab?.forEach((row,j)=>rows.set(row,offset+(constraintLab+j)*4));
          rows.set(palette.ranks, offset + 49 * 4);
          if (palette.grade) for (let j = 0; j < palette.grade.length / 3; j++)
            rows.set(palette.grade.subarray(j * 3, j * 3 + 3), offset + (constraintMap + j) * 4);
          if (masks?.rows?.[i]) rows.set(masks.rows[i],offset+maskAt*4);
        });
        textureUnit(8, constraintRows);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, plan.palettes.length, 0, gl.RGBA, gl.FLOAT, rows);
        constraintSlots.upload(Float32Array.from(plan.slots(world)));
        if (masks?.texture) {
          const {width,height,values} = masks.texture;
          maskTexture ??= resources.texture();
          textureUnit(14,maskTexture);
          gl.texImage2D(gl.TEXTURE_2D,0,gl.R32F,width,height,0,gl.RED,gl.FLOAT,values);
        }
      }
      constraintKey = key;
      constraintWorld = world;
      constraintMetadata = world.renderMetadata;
      constraintCount = world.count;
      constraintPlan = plan;
      return plan;
    }

    function bindMaskSites(world,dirty) {
      maskSites ??= table(1024,10,maxSize);
      const {data,pix,renderMetadata,surfaceData,anim,count} = world, rest = world.rest ?? anim?.base ?? data;
      const sources = [world,pix,renderMetadata,surfaceData,rest,count], reusable = sameValues(siteState?.sources,sources);
      const values = reusable ? siteState.values : new Float32Array(count*8);
      const rows = reusable ? (rest === data ? dirty : []) : undefined;
      const fill = (first,end) => {
        const normals = renderMetadata?.normals;
        for (let i=first; i<end; i++) {
          const a=i*3, b=i*8, o=i*16;
          let array, at;
          if (pix?.[b]) { array=pix; at=b+3; }
          else if (normals?.[a] || normals?.[a+1] || normals?.[a+2]) { array=normals; at=a; }
          else if (surfaceData?.[b]) { array=surfaceData; at=b+1; }
          for (let n=0;n<3;n++) {
            values[b+n]=array?.[at+n]??0;
            values[b+4+n]=rest[o+n];
          }
        }
      };
      if (rows === undefined) fill(0,count);
      else for (const row of rows) fill(row*512,Math.min(count,(row+1)*512));
      maskSites.upload(values,values.length,rows);
      siteState={sources,values};
    }

    function uploadBones(values) {
      if (!values) {
        bones.bind();
        return;
      }
      if (packed.length !== values.length) packed = new Float32Array(values.length);
      for (let b = 0; b < values.length; b += 12) for (let row = 0; row < 3; row++) {
        const from = b + row * 3, to = b + row * 4;
        packed[to] = values[from];
        packed[to + 1] = values[from + 1];
        packed[to + 2] = values[from + 2];
        packed[to + 3] = values[b + 9 + row];
      }
      bones.upload(packed);
    }

    function updateSprites(world, pixel) {
      anchorCount = 0;
      const descriptions = pixel.edgeTable?.(world);
      if (!descriptions?.any || !pixel.anchors) return;
      // The toolkit caches anchors on its input. Keep that cache private to
      // this upload so a replaced material table can rebuild the sprite list.
      const { count, data, detail, pix, pats } = world;
      const points = world.reconstructionPose ? world._anchors : pixel.anchors({ count, data, detail, pix, pats });
      if (!points?.n) return;
      spriteProgram ??= resources.program(sources.SPR_VS, sources.SPR_FS);
      spriteLayer ??= target(1, { depth: true });
      spriteTable ??= resources.texture();
      anchors ??= table(768, 14, maxSize);
      const sprites = new Float32Array(12 * 96 * 4);
      for (let i = 0; i < 32; i++) sprites.set(descriptions.per.subarray(i * 8, i * 8 + 8), i * 48);
      descriptions.sprites.forEach((sprite, i) => {
        const start = (32 + i) * 48;
        sprites.set([sprite.w, sprite.h, sprite.ax, sprite.sink], start);
        sprites.set(sprite.cells.slice(0, 44), start + 4);
      });
      textureUnit(12, spriteTable);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 12, 96, 0, gl.RGBA, gl.FLOAT, sprites);
      anchors.upload(points.data);
      anchorCount = points.n;
    }

    function waterUniforms(scene, camera, time, plane, captures, width, height, detailOn, frame) {
      if (!scene) return null;
      waterTexture ??= resources.texture();
      textureUnit(3, waterTexture);
      if (scene !== uploadedWater || !packedWater) {
        const { width, height, data, uniforms } = scene.pack();
        if (width === waterWidth && height === waterHeight)
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.FLOAT, data);
        else {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, data);
          waterWidth = width;
          waterHeight = height;
        }
        packedWater = uniforms;
        uploadedWater = scene;
      }
      return { ...packedWater, u_waterData: 3, u_waterView: camera.view, u_waterEye: camera.eye, u_arrivalPlane: plane,
        u_waterCamera: [camera.tangent * camera.aspect, camera.tangent, +camera.ortho], u_waterTime: time,
        u_waterReflections: captures ? 23 : 0, u_waterReflectionCount: captures?.count ?? 0,
        u_waterReflectionActive: captures?.active ?? zero, u_waterReflectionHeights: captures?.heights ?? zero,
        u_waterReflectionGrid: captures?.grid ?? [2,1], u_waterReflectionViewport:[width,height],
        u_waterReflectionDetailOn:detailOn,u_waterProjection:camera.projection,
        u_waterReflectionProxyBase:packedWater.u_waterReflectionProxyBase??0,u_waterProxySetback:camera.setback??0,
        u_waterProxyOn:frame.reflections!==false&&frame.reflectionProxies!==false };
    }

    function wetVariant(water, media) {
      const airPockets = Boolean(water.u_waterAirCount), layered = Boolean(water.u_waterLayered), atlas = Boolean(water.u_waterAtlas);
      const key = +airPockets + 2 * layered + 4 * atlas + 8 * Number(media);
      if (!wetVariants.has(key)) wetVariants.set(key, {
        airPockets, layered, atlas, sources: pixelSources({ water: true, airPockets, layered, atlas, environment:media })
      });
      return wetVariants.get(key);
    }
    function surfaceDepthUniforms(world, camera, dirtyRows, depthFar) {
      if (surfaceBufferMode) {
        surfaceDepthUniformScratch.u_surfaceNormalCount = 0;
        surfaceDepthUniformScratch.u_surfaceDepthFar = depthFar ?? camera.clipFar;
        return surfaceDepthUniformScratch;
      }
      const normals4 = world.renderMetadata?.normals4;
      const normals = normals4 ?? world.renderMetadata?.normals;
      surfaceNormalTable ??= table(512, surfaceNormalUnit, maxSize);
      if (normals4) {
        if (surfaceNormalSource !== normals4 || surfaceNormalCount !== world.count) {
          const sparse = world.livePages && dirtyRows !== undefined;
          surfaceNormalTable.upload(normals4, world.count * 4, sparse ? dirtyRows : undefined, sparse);
          surfaceNormalSource = normals4;
          surfaceNormalCount = world.count;
        } else if (dirtyRows?.length) {
          surfaceNormalTable.upload(normals4, world.count * 4, dirtyRows);
        }
      } else if (surfaceNormalSource !== normals || surfaceNormalCount !== world.count) {
        if (surfaceNormalRows?.length !== world.count * 4) surfaceNormalRows = new Float32Array(world.count * 4);
        const sparse = world.livePages && dirtyRows !== undefined;
        const copyRows = sparse ? dirtyRows : Array.from({ length: Math.ceil(world.count / 512) }, (_, row) => row);
        if (normals) for (const row of copyRows) for (let i = row * 512, end = Math.min(i + 512, world.count); i < end; i++) {
          surfaceNormalRows[i * 4] = normals[i * 3];
          surfaceNormalRows[i * 4 + 1] = normals[i * 3 + 1];
          surfaceNormalRows[i * 4 + 2] = normals[i * 3 + 2];
        }
        surfaceNormalTable.upload(surfaceNormalRows, world.count * 4, sparse ? dirtyRows : undefined, sparse);
        surfaceNormalSource = normals;
        surfaceNormalCount = world.count;
      } else if (dirtyRows?.length && normals) {
        for (const row of dirtyRows) {
          const from = row * 512, end = Math.min(from + 512, world.count);
          for (let i = from; i < end; i++) {
            surfaceNormalRows[i * 4] = normals[i * 3];
            surfaceNormalRows[i * 4 + 1] = normals[i * 3 + 1];
            surfaceNormalRows[i * 4 + 2] = normals[i * 3 + 2];
            surfaceNormalRows[i * 4 + 3] = 0;
          }
        }
        surfaceNormalTable.upload(surfaceNormalRows, world.count * 4, dirtyRows);
      }
      surfaceDepthUniformScratch.u_surfaceNormalCount = normals ? world.count : 0;
      surfaceDepthUniformScratch.u_surfaceDepthFar = depthFar ?? camera.clipFar;
      return surfaceDepthUniformScratch;
    }

    function drawSurfaceDepth(shader, buffer, gpuCull) {
      if (!surfaceBufferMode) surfaceNormalTable.bind();
      buffer.ensureDepth();
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true);
      gl.clearBufferfv(gl.DEPTH, 0, depthClearOne);
      gl.colorMask(false, false, false, false);
      shader.set(uDepthPass1);
      if (gpuCull) {
        if (pipeline.spanCount) {
          shader.set(uGpuCull1);
          pipeline.drawSpans(shader.u.u_baseSplat);
          shader.set(uGpuCull0);
        }
        if (pipeline.count) pipeline.draw();
      } else {
        pipeline.draw();
      }
      gl.colorMask(true, true, true, true); gl.depthFunc(gl.LEQUAL); gl.depthMask(false);
      shader.set(uDepthPass2);
    }

    function drawGeometry(shader, buffer, width, height, options, water, wet, env) {
      let meshDepth, previousMeshBinding, previousMarks;
      if (options.surfaceFrame?.depthProxy) {
        depthMeshPass ??= createDepthMeshPass(gl,meshDepthUnit,cutawayAPI?.glsl);
        meshDepth=depthMeshPass.prepare(options.surfaceFrame,width,height);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, buffer.framebuffer);
      gl.viewport(0, 0, width, height);
      if (options.u_coverageVotePass) {
        gl.clearBufferfv(gl.COLOR, 0, clearVote);
        gl.clearBufferfv(gl.COLOR, 1, zero);
        gl.disable(gl.BLEND);
      } else if (options.u_paintPass || options.u_gaussianMaterialPass) {
        gl.clearBufferfv(gl.COLOR, 0, zero);
        gl.clearBufferfv(gl.COLOR, 1, zero);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      } else if (options.portalForeground) {
        for (let i = 0; i < buffer.textures.length; i++) gl.clearBufferfv(gl.COLOR, i, zero);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      } else if (options.u_idx) {
        gl.disable(gl.BLEND);
        if(options.u_idx===3){
          gl.clearBufferfv(gl.DEPTH,0,zero);
          gl.enable(gl.DEPTH_TEST);
          gl.depthFunc(gl.GREATER);
        }
        gl.clearBufferfv(gl.COLOR, 0, zero);
        if (options.u_idx === 1 && buffer.textures.length > 1) gl.clearBufferfv(gl.COLOR,1,zero);
        if (options.u_idx === 1 && buffer.textures.length > 2) gl.clearBufferfv(gl.COLOR,2,zero);
      } else {
        if (env) {
          let programs = wet ? (wet.skyPrograms ??= new Map()) : skyPrograms;
          const glass = !!options.layeredGlass, skyKey=+glass+2*!!env.lit;
          if (!programs.has(skyKey)) programs.set(skyKey,program(wet ?
            waterBackgroundShader(wet.airPockets,wet.layered,wet.atlas,true,glass,env.lit) : environmentBackgroundShader(glass,env.lit)));
          gl.disable(gl.BLEND);
          fullscreen(programs.get(skyKey),buffer.framebuffer,width,height,{ ...water, ...env.uniforms,
            u_envViewport:[width,height],u_waterViewport:[width,height] });
        } else {
          if (water) {
            const backgroundProgram = options.layeredGlass
              ? (wet.glassBackground ??= program(waterBackgroundShader(wet.airPockets, wet.layered, wet.atlas, false, true)))
              : (wet.background ??= program(waterBackgroundShader(wet.airPockets, wet.layered, wet.atlas)));
            gl.disable(gl.BLEND);
            fullscreen(backgroundProgram, buffer.framebuffer, width, height, { ...water,
              u_waterViewport: [width, height], u_waterBackground: options.background.slice(0, 3) });
          } else if (options.surfaceBuffer) {
            if (options.clear !== false) {
              gl.clearBufferfv(gl.COLOR, 0, zero);
              gl.clearBufferfv(gl.COLOR, 1, zero);
            }
          } else {
            gl.clearBufferfv(gl.COLOR, 0, options.background);
            gl.clearBufferfv(gl.COLOR, 1, clearDepthDefault);
          }
          if (options.layeredGlass && !water) {
            const at = buffer.textures.length-2;
            gl.clearBufferfv(gl.COLOR,at,options.background);
            gl.clearBufferfv(gl.COLOR,at+1,clearOnes);
          }
        }
        if (!options.surfaceBuffer) {
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        }
      }
      const surfaces = options.surfaces, previews = options.scaleSurfaces, spriteRows = options.spriteRows;
      const hasSurfaces = Boolean(surfaces || previews?.some(Boolean) || spriteRows?.length);
      const hasProxies = !options.u_markPass && !!options.proxy && gaussianProxies.hasGeometry;
      const hasPlanes = !!shader.footprints && footprintBinding.hasPlanes && options.u_idx!==3;
      if (hasSurfaces || hasProxies || hasPlanes || options.surfaceFrame?.lighting?.display) {
        const weightsOnly = options.u_splatPaintPass || options.u_coverageVotePass || options.u_gaussianMaterialPass;
        const surfaceOptions = { geometryUpdatesSince: toolkit.SpriteSurface?.geometryUpdatesSince,pbrGLSL:toolkit.KIT?.pbr?.glsl,
          updatesSince: toolkit.SpriteSurface?.updatesSince ?? toolkit.KIT?.ecology?.atlasUpdates, cutaway: cutawayAPI?.glsl,
          projectionPlan: toolkit.SpriteSurface?.projectionPlan, spriteLOD:spriteLOD?.glsl,
          samplingPlan: toolkit.SpriteSurface?.samplingPlan, samplingGLSL: toolkit.SpriteSurface?.samplingGLSL,print:engravingAPI?.print?.glsl };
        buffer.ensureDepth();
        gl.enable(gl.DEPTH_TEST);gl.depthFunc(gl.LEQUAL);gl.depthMask(true);
        gl.clearBufferfv(gl.DEPTH,0,[1]);gl.disable(gl.BLEND);
        if (weightsOnly) gl.colorMask(false,false,false,false);
        const surfaceFrame = { ...options.surfaceFrame, water, wet, width, height,
          glassLayers: !!options.layeredGlass,
          anchors:options.u_markPass ? options.surfaceFrame?.anchors : undefined,
          pbr:!weightsOnly && !options.u_markPass && !options.coverageFilter ? options.surfaceFrame?.pbr : undefined,
          coverageFilter: options.coverageFilter, historyOwner:!!options.historyOwner };
        if(surfaceFrame.engraving && !surfaceFrame.index){
          gl.activeTexture(gl.TEXTURE0+14);previousMarks=gl.getParameter(gl.TEXTURE_BINDING_2D);
        }
        if (surfaces) for (const [i, atlas] of (Array.isArray(surfaces) ? surfaces : [surfaces]).entries()) {
          if (!atlas) continue;
          let surface;
          if (atlas.brickField) {
            if (!brickPipelines.has(atlas.sceneMeshId))
              brickPipelines.set(atlas.sceneMeshId,createSurfacePipeline(gl,{...surfaceOptions,sharedShaders:brickShaders}));
            surface=brickPipelines.get(atlas.sceneMeshId);
          } else surface=surfacePipelines[i] ??= createSurfacePipeline(gl,surfaceOptions);
          if (atlas.sceneMeshId || atlas.surfaceDecalId) gl.depthFunc(gl.LESS);
          surface.draw(atlas, { ...surfaceFrame, historyFirst:options.historyOwner?.(atlas),
            samplingScale: options.u_materialGridScale ?? 1,
            geometryCode: options.surfaceFrame?.meshCodes?.get(atlas.sceneMeshId),
            partGrid: options.spriteGrid });
          if (atlas.sceneMeshId && surfaceFrame.onModelingWork) {
            const {geometryBytes,textureBytes,blockBytes}=surface.stats;
            if (geometryBytes || textureBytes) surfaceFrame.onModelingWork({kind:'upload',
              sourceIds:[atlas.sceneMeshId], counts:{geometryBytes,textureBytes,blockBytes}});
          }
          if (atlas.blockTextures && !surfaceFrame.index && !options.u_markPass)
            surfaceFrame.sceneryDeliveryFrame?.({id:atlas.sceneMeshId,...surface.stats});
          if (atlas.sceneMeshId || atlas.surfaceDecalId) gl.depthFunc(gl.LEQUAL);
        }
        if (previews) {
          gl.depthFunc(gl.LESS);
          for (const [i, atlas] of previews.entries()) if (atlas) {
            previewPipelines[i] ??= createSurfacePipeline(gl, surfaceOptions);
            previewPipelines[i].draw(atlas, { ...surfaceFrame, historyFirst:options.historyOwner?.(atlas), samplingScale: options.u_materialGridScale ?? 1 });
          }
          gl.depthFunc(gl.LEQUAL);
        }
        if(spriteRows?.length){
          spriteReconstructionPipeline ??= createSpriteReconstructionPipeline(gl, spriteLOD, cutawayAPI?.glsl);
          spriteReconstructionPipeline.draw(spriteRows, {
            ...surfaceFrame, artScale:options.spriteGrid??[1,1]
          });
        }
        if(!options.u_markPass&&options.surfaceFrame?.lighting?.display){emitterSurfacePipeline??=createSurfacePipeline(gl,{cutaway:cutawayAPI?.glsl});emitterSurfacePipeline.draw(options.surfaceFrame.lighting.display,{...surfaceFrame,pbr:null,lighting:null,historyFirst:options.historyOwner?.(options.surfaceFrame.lighting.display)});}
        if (hasProxies) {
          if (shader.gaussianRows) gaussianRows.rebind();
          if (options.u_splatPaintPass) gl.colorMask(true,true,true,true);
          gaussianProxies.draw({ ...options.proxy, width, height, wet, glassLayers: surfaceFrame.glassLayers, scale: options.u_materialGridScale ?? 1 },
            options.u_paintPass || options.u_gaussianMaterialPass ? 3 : options.u_idx || 0);
        }
        if(previousMarks!==undefined)textureUnit(14,previousMarks);
        data.bind();
        if (weightsOnly) gl.colorMask(true,true,true,true);
        gl.depthMask(false);
        if(!options.u_idx&&!options.u_coverageVotePass){gl.enable(gl.BLEND);gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);}
      }else if(options.u_idx!==3)gl.disable(gl.DEPTH_TEST);
      shader.bindFilterRows?.();
      // Surface atlas allocation and material draws can change texture bindings.
      if (shader.gaussianRows) gaussianRows.rebind();
      if (shader.footprints) footprintBinding.rebind();
      if (shader.gaussianMaterials) gaussianMaterialBinding.rebind();
      if (shader.pbr) pbrTable.bind();
      if (!surfaceBufferMode && (shader.surfaceDepth || splatBaseUniforms.u_hasShellVis)) surfaceNormalTable.bind();
      viewportScratch[0] = width; viewportScratch[1] = height;
      const focal = height / 2 / options.tangent;
      if (options.proxy) { proxyGridScratch[0] = options.proxy.width / width; proxyGridScratch[1] = options.proxy.height / height; }
      if (options.lookGrid) { lookScaleScratch[0] = options.lookGrid[0] / width; lookScaleScratch[1] = options.lookGrid[1] / height; }
      gl.useProgram(shader.p);
      drawGeometryUniforms.u_markPass = !!options.u_markPass;
      drawGeometryUniforms.u_filterMatte = !!options.coverageFilter;
      drawGeometryUniforms.u_geometryDepth = +(hasSurfaces || hasProxies || hasPlanes);
      drawGeometryUniforms.u_proxyGrid = options.proxy ? proxyGridScratch : onesVec2;
      drawGeometryUniforms.u_portalCoverPlane = options.u_portalCoverPlane ?? zero;
      drawGeometryUniforms.u_paintPass = !!options.u_paintPass;
      drawGeometryUniforms.u_splatPaintPass = !!options.u_splatPaintPass;
      drawGeometryUniforms.u_coverageVotePass = !!options.u_coverageVotePass;
      drawGeometryUniforms.u_historyOwner = !!options.historyOwner;
      drawGeometryUniforms.u_gaussianMaterialPass = !!options.u_gaussianMaterialPass;
      drawGeometryUniforms.u_gaussianNormalCutoff = options.u_gaussianNormalCutoff ?? 0;
      drawGeometryUniforms.u_contourStage = options.contourStage ?? 0;
      drawGeometryUniforms.u_materialGridScale = options.u_materialGridScale ?? 1;
      drawGeometryUniforms.u_facingGridScale = options.u_materialGridScale ?? 1;
      drawGeometryUniforms.u_spriteLodGrid = options.spriteGrid ?? onesVec2;
      drawGeometryUniforms.u_focal = focal;
      shader.set(options);
      shader.set(drawGeometryUniforms);
      if (options.lookGrid) shader.set(lookViewportScaleUniform);
      if (meshDepth) {
        gl.activeTexture(gl.TEXTURE0+meshDepthUnit);
        previousMeshBinding=gl.getParameter(gl.TEXTURE_BINDING_2D);
        gl.bindTexture(gl.TEXTURE_2D,meshDepth);
      }
      if(hasPlanes){
        // Only opaque retained planes enter the depth prepass. Ordinary soft
        // splats and glass keep their established contribution blending.
        gl.enable(gl.DEPTH_TEST);gl.depthFunc(gl.LEQUAL);gl.depthMask(true);
        gl.colorMask(false,false,false,false);shader.set({u_idx:4});pipeline.draw();
        gl.colorMask(true,true,true,true);gl.depthMask(false);shader.set({u_idx:options.u_idx??0});
      }
      const surfaceDepth = options.surfaceDepth && shader.surfaceDepth;
      if (shader.opaqueVAO) {
        buffer.ensureDepth();
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(true);
        gl.clearBufferfv(gl.DEPTH, 0, depthClearOne);
        gl.disable(gl.BLEND);
        pipeline.draw(options.opaqueCount, shader.opaqueVAO);
      } else if (options.surfaceAccum && surfaceDepth) {
        const gpuCull = pipeline.gpuCull;
        const tf = options.surfaceTF;
        if (!surfaceBufferMode) surfaceNormalTable.bind();
        if (options.surfaceBuffer && splatPaletteDirty) {
          // ANGLE Vulkan skips descriptor refresh for texImage2D on an already-bound unit until rebound through null.
          textureUnit(splatPaletteUnit, null);
          textureUnit(splatPaletteUnit, splatPaletteTex);
          splatPaletteDirty = false;
        }
        if (tf) {
          profileBegin('render.project');
          try {
            gl.useProgram(tf.project.p);
            tf.project.set(splatBaseUniforms);
            tf.project.set(lampScratch);
            tf.project.set(surfaceDepthUniformScratch);
            if (options.surfaceBuffer) tf.project.set(splatPaletteUniform);
            projectDrawUniforms.u_focal = focal;
            projectDrawUniforms.u_snap = options.u_snap;
            projectDrawUniforms.u_materialGridScale = options.u_materialGridScale ?? 1;
            tf.project.set(projectDrawUniforms);
            pipeline.projectSurfaceSpans();
          } finally {
            profileEnd('render.project');
          }
          buffer.ensureDepth?.();
          gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true);
          gl.disable(gl.BLEND);
          if (options.clear !== false) gl.clearBufferfv(gl.DEPTH, 0, depthClearOne);
          gl.useProgram(tf.quad.p);
          quadDrawUniforms.u_focal = focal;
          quadDrawUniforms.u_near = splatBaseUniforms.u_near;
          quadDrawUniforms.u_ortho = splatBaseUniforms.u_ortho;
          quadDrawUniforms.u_surfaceDepthFar = surfaceDepthUniformScratch.u_surfaceDepthFar;
          quadDrawUniforms.u_surfaceDepthPass = 1;
          quadDrawUniforms.u_surfaceAccum = 1;
          quadDrawUniforms.u_crisp = splatBaseUniforms.u_crisp;
          quadDrawUniforms.u_hard = options.u_hard;
          quadDrawUniforms.u_fpal = splatBaseUniforms.u_fpal;
          tf.quad.set(quadDrawUniforms);
          if (options.surfaceBuffer) tf.quad.set(splatPaletteUniform);
          pipeline.drawProjectedSurface();
          if (pipeline.count) {
            gl.useProgram(shader.p);
            shader.set(uOpaquePass);
            pipeline.draw();
            gl.useProgram(tf.quad.p);
          }
          tf.quad.set(uGapFillPass);
          pipeline.drawProjectedSurface();
          tf.quad.set(uQuadReset);
          gl.useProgram(shader.p);
          if (pipeline.count) {
            shader.set(uGapFillPass);
            pipeline.draw();
          }
        } else {
          buffer.ensureDepth?.();
          gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true);
          gl.disable(gl.BLEND);
          if (options.clear !== false) gl.clearBufferfv(gl.DEPTH, 0, depthClearOne);
          shader.set(uOpaquePass);
          if (gpuCull) {
            if (pipeline.spanCount) {
              shader.set(uGpuCull1);
              pipeline.drawSpans(shader.u.u_baseSplat);
              shader.set(uGpuCull0);
            }
            if (pipeline.count) pipeline.draw();
            shader.set(uGapFillPass);
            if (pipeline.spanCount) {
              shader.set(uGpuCull1);
              pipeline.drawSpans(shader.u.u_baseSplat);
              shader.set(uGpuCull0);
            }
            if (pipeline.count) pipeline.draw();
          } else {
            pipeline.draw();
            shader.set(uGapFillPass);
            pipeline.draw();
          }
        }
        if (options.surfaceBuffer) {
          if (pipeline.transparentCount) {
            gl.depthFunc(gl.LESS);
            gl.depthMask(true);
            gl.disable(gl.BLEND);
            shader.set(uSurfaceTransPass);
            pipeline.drawTransparent();
          }
        } else if (pipeline.transparentCount) {
          gl.depthFunc(gl.LEQUAL);
          gl.depthMask(false);
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          shader.set(uTransPass);
          pipeline.drawTransparent();
        } else {
          gl.enable(gl.BLEND);
        }
        shader.set(uAccumReset);
      } else {
        if (surfaceDepth) drawSurfaceDepth(shader, buffer);
        if(options.u_idx===3){
          pipeline.drawSubset(options.indices);
          gl.disable(gl.DEPTH_TEST);
        } else if (options.contourStage) {
          if (options.contourStage === 2) {
            shader.set({ u_contourStage: 1, u_snap: 1 });
            pipeline.projectContours();
            shader.set({ u_contourStage: 2, u_snap: options.u_snap });
          }
          pipeline.drawProjectedContours();
        } else pipeline.draw();
        if (surfaceDepth) shader.set(uDepthPass0);
      }
      if (meshDepth) textureUnit(meshDepthUnit,previousMeshBinding);
      gl.disable(gl.DEPTH_TEST);gl.depthMask(true);
    }

    function drawSprites(camera, world, width, height, time, pixelOutline, water, pal, wet, clip, foreground, env, relighting, section) {
      const buffer = foreground ? portalSpriteLayer : spriteLayer;
      buffer.resize(width, height);
      data.bind();
      textureUnit(13, null);
      textureUnit(12, spriteTable);
      anchors.bind();
      gl.bindFramebuffer(gl.FRAMEBUFFER, buffer.framebuffer);
      gl.viewport(0, 0, width, height);
      gl.clearBufferfv(gl.COLOR, 0, zero);
      if (foreground) gl.clearBufferfv(gl.COLOR, 1, zero);
      gl.clearBufferfv(gl.DEPTH, 0, [1]);
      gl.disable(gl.BLEND);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LESS);
      let sprites;
      if (relighting || section) {
        const key = [!!wet, wet?.airPockets, wet?.layered, wet?.atlas, !!env?.media, !!relighting,!!env?.lit, !!section].join('/');
        if (!relitSprites.has(key)) {
          const shaders = pixelSources({
            water: !!wet, airPockets: wet?.airPockets, layered: wet?.layered, atlas: wet?.atlas,
            environment: !!env?.media,emitterFog:!!env?.lit, relighting, cutaway:section ? cutawayAPI.glsl : undefined
          });
          relitSprites.set(key, resources.program(shaders.SPR_VS, shaders.SPR_FS));
        }
        sprites = relitSprites.get(key);
      } else sprites = wet ? (wet.sprites ??= resources.program(wet.sources.SPR_VS, wet.sources.SPR_FS)) :
        env?.media ? (spriteEnvProgram ??= resources.program(sources.SPR_VS,
          pixelSources({environment:true}).SPR_FS)) : spriteProgram;
      gl.useProgram(sprites.p);
      sprites.set({
        u_anc: 14, u_sprTex: 12, u_dat: 0, u_depth: 2, u_idxTex: 9, u_pixTex: 10,
        u_view: camera.view, u_proj: camera.projection, u_vp: [width, height],
        u_splatPlane: clip, u_spriteCover: foreground ?? zero,
        u_rng: camera.depthRange, u_time: time, u_keep: toolkit.KIT.pixel.anchorKeep(world, camera.footprint),
        u_ortho: +camera.ortho, u_rmpN4: materials.gpu.lens, u_pview: camera.view, u_peye: camera.eye,
        u_tanF: camera.tangent, u_asp: camera.aspect, u_portho: +camera.ortho,
        u_eGap: (pixelOutline?.gap ?? 0.3) / (2 * camera.radius), u_tol: 3 * camera.footprint + 0.02,
        ...water, ...env?.uniforms, ...section,
        ...(relighting && { u_relight: relightUnit }),
        ...(water || env?.media || relighting ? { u_waterSpritePalette: pal, u_rmp4: materials.gpu.ramps } : {})
      });
      gl.bindVertexArray(emptyVao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, anchorCount);
      gl.disable(gl.DEPTH_TEST);
      textureUnit(13, buffer.textures[0]);
      return buffer.textures[1];
    }

    function captureWater(world, frame, camera, width, height, trailStart, quality) {
      const plan = waterReflectionPlan(world, frame, camera, width, height, toolkit.KIT?.reflection, maxSize,
        quality?.captures && (ids => qualityAPI.reflectionPlan(quality, ids)));
      if(plan?.sources && frame.reflectionSourceFrame)frame.reflectionSourceFrame({
        sources:plan.sources,planarCaptures:plan.captures.length,
        planarPixels:plan.captures.reduce((sum,entry)=>sum+entry.width*entry.height,0)
      });
      if (!plan?.captures.length) return null;
      reflectionAtlas ??= resources.texture();
      const size = [plan.width*plan.grid[0],plan.height*plan.grid[1]];
      textureUnit(23,reflectionAtlas);
      if (!sameValues(reflectionAtlasSize,size)) {
        gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,...size,0,gl.RGBA,gl.UNSIGNED_BYTE,null);
        reflectionAtlasSize=size;
      }
      // Read the current geometry each frame; no baked or manually synchronized mirror splats.
      for (const capture of plan.captures) {
        const { width, height } = capture;
        const scaled = width !== plan.width || height !== plan.height;
        const buffer = scaled ? (secondaryReflectionTarget ??= target()) : (reflectionTarget ??= target());
        buffer.resize(width, height);
        let source = world, instances = frame.instances;
        if (instances && capture.plane.select) {
          expandInstances ??= createExpandedInstances();
          source = expandInstances(world,instances,frame.changedRows).world;
          instances = undefined;
        }
        const t = frame.time ?? world.lookSnapshot?.time ?? 0;
        const time = contract?.clock(world, frame).scene ?? t;
        source = selectReflectionWorld(source,capture.plane,time,toolkit);
        const reflectedFrame = {...frame, instances, order: undefined, changedRows: undefined,
          water: false, reflections: false, raw: frame.raw ?? false, outline: false, dither: 0,
          damp: false, edges: false, clean: false, tone: false, fade: 0, [graphOwner]: undefined,
          [hybridReflection]: capture.plane.id };
        present(source, reflectedFrame, width, height, buffer.framebuffer, capture.camera,
          capture.equation, 0, true, trailStart);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER,buffer.framebuffer);
        textureUnit(23,reflectionAtlas);
        const x = (capture.slot % 2) * plan.width, y = Math.floor(capture.slot / 2) * plan.height;
        if (scaled) {
          reflectionAtlasFramebuffer ??= resources.allocate('Framebuffer');
          gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, reflectionAtlasFramebuffer);
          gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, reflectionAtlas, 0);
          gl.blitFramebuffer(0, 0, width, height, x, y, x + plan.width, y + plan.height, gl.COLOR_BUFFER_BIT, gl.LINEAR);
        } else {
          gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, x, y, 0, 0, width, height);
        }
      }
      const clusters = frame.reflectionDetail!==false && world.water.reflectionClusters;
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,clusters ? gl.NEAREST_MIPMAP_LINEAR : gl.NEAREST);
      if (clusters) {
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,null);
        gl.generateMipmap(gl.TEXTURE_2D);
      }
      gl.activeTexture(gl.TEXTURE0);
      return plan;
    }

    const reconstructionInstances = createExpandedInstances(), portalReconstructionInstances = [];
    function reconstructFrame(world, frame, expand) {
      const definition = frame.reconstruction ?? world.look?.reconstruction;
      if (definition === undefined || definition === false) return { world, frame };
      const source = world, layout = frame.instances;
      const expanded = layout ? expand(world, layout, frame.changedRows) : null;
      const posed = reconstruct(toolkit, expanded?.world ?? world, frame, definition);
      if (posed === (expanded?.world ?? world)) return { world, frame };
      return { world: posed, frame: { ...frame, [reconstructionSource]: { source, layout }, instances: undefined,
        changedRows: undefined } };
    }

    function render(world, frame, width, height, output, cameraOverride, plane = zero, cover, reflectionCapture = false,
      reflectedTrailStart = 0) {
      const reconstruction = frame[reconstructionSource];
      const source = reconstruction?.source ?? world;
      const viewHistories = historiesAt(plane === zero ? 0 : frame[portalDepth] ?? 1);
      const histories = viewHistories.transparency;
      const camera = cameraOverride ?? makeCamera(world, frame, width, height);
      const viewPoses = toolkit.KIT?.viewPoses;
      if (viewPoses?.forWorld(world)?.active)
        world = viewPoses.frame(world, { ...cameraPose(camera), ortho:camera.ortho }, {enabled:frame.viewPoses!==false});
      if (world.shadowLod && frame.shadowArt !== false)
        world = toolkit.KIT?.shadowArt?.frame(world, camera.shadowFootprint) ?? world;
      const harmonics = world.gaussianHarmonics;
      const colorMode = frame.gaussianColor ?? harmonics?.colorMode ?? 'baked';
      if (!['baked', 'rgb', 'palette'].includes(colorMode) || colorMode !== 'baked' && !harmonics)
        throw new TypeError('Gaussian RGB and palette modes need live imported harmonics');
      const proxyPlan = gaussianProxyPlan(world, frame.gaussianPartProxies ?? world.gaussianPartProxies);
      const gaussianMaterial = colorMode !== 'baked' &&
        gaussianMaterialPlan(world, frame.gaussianMaterials ?? world.gaussianMaterials);
      const raw = colorMode === 'baked' ? frame.raw ?? false : colorMode === 'rgb';
      const { outline = true, dither = 0.35, scale = 1 } = frame;
      const look = world.look ?? {};
      const pbrDefinition = frame.pbrMaterials ?? look.pbrMaterials;
      if (pbrDefinition && !toolkit.KIT?.pbr) throw new Error('PBR materials need the Ink Studio KIT');
      const pbrRampOverrides = frame.surfaceLightRamps ?? look.surfaceLightRamps;
      const pbr = toolkit.KIT?.pbr?.prepare(pbrDefinition, frame.pbrLights, {
        palette:world.pal, paletteRoles:world.paletteRoles, surfaceLightRamps:pbrRampOverrides,
        specularSampling:frame.pbrSpecularSampling, paintShadowBands:frame.shadowBandPaint !== false
      });
      const boundaryView = plane === zero && !cover && !reflectionCapture;
      const liveBoundaryDefinition = boundaryView && (frame.livePixelBoundaries ?? look.livePixelBoundaries);
      const liveBoundaryAPI = toolkit.KIT?.livePixelBoundaries;
      if (liveBoundaryDefinition !== undefined && liveBoundaryDefinition !== false && !liveBoundaryAPI)
        throw new Error('Live pixel boundaries need the Ink Studio KIT');
      const liveBoundarySettings = liveBoundaryAPI?.prepare(liveBoundaryDefinition);
      const gaussianProfile = gaussianFilter.prepare(frame.gaussianFilter ?? look.gaussianFilter);
      const stable=!raw && stability?.prepare(look.stable,frame.stable,frame.ditherSpace);
      const orderMode = frame.splatOrder ?? look.splatOrder;
      const localOrder = surfaceOrderSettings(orderMode === 'selective' ? 'center' : orderMode, frame.surfaceOrder ?? look.surfaceOrder);
      let engraved=frame.engraving!==false&&!!world.engraving;
      let engravingUniforms;
      const clusterDefinition = raw || reflectionCapture ? false : frame.colorClusters ?? look.colorClusters;
      if (clusterDefinition !== undefined && clusterDefinition !== false && !clusterAPI)
        throw new Error('Color clusters need the Ink Studio KIT');
      const clusters = clusterAPI?.prepare(clusterDefinition);
      const boundaryDefinition = raw || reflectionCapture ? false : frame.boundaryCels ?? look.boundaryCels;
      if (boundaryDefinition !== undefined && boundaryDefinition !== false && !boundaryAPI)
        throw new Error('Boundary cels need the Ink Studio KIT');
      const boundaries = boundaryAPI?.prepare(boundaryDefinition, { scenePalette: world.pal, paletteRoles: world.paletteRoles });
      const correctionView = !reflectionCapture && plane === zero;
      const correctionDefinition = correctionView && (frame.shotCorrections ?? look.shotCorrections);
      const captureCorrection = correctionView && frame.captureShotCorrectionSurface === true;
      const correctionAPI = toolkit.KIT?.shotCorrections;
      if ((correctionDefinition !== undefined && correctionDefinition !== false || captureCorrection) && !correctionAPI)
        throw new Error('Shot corrections need the Ink Studio KIT');
      const corrections = correctionAPI?.prepare(correctionDefinition);
      const finishSceneArt = clusters || boundaries, finishShotArt = corrections || captureCorrection;
      const finishArt = finishSceneArt || finishShotArt;
      const coherenceHistory = plane === zero ? frame.colorClusterHistory ?? viewHistories.clusters : viewHistories.clusters;
      if (!reflectionCapture && !clusters?.coherent) coherenceHistory?.clear();
      const clock = contract?.clock(world, frame);
      const t = clock?.time ?? frame.time ?? world.lookSnapshot?.time ?? 0;
      const time = clock?.scene ?? (frame.stepAnimation !== false && look.pixel ? Math.floor(t * 10) / 10 : t);
      if (frame.strictContract) {
        if (!contract) throw new Error('Strict frame validation needs the Ink Studio KIT');
        contract.requirePortable(world, frame);
      }
      if (!raw && world.pal.length > scenePaletteSize && !warnedPalettes.has(world.pal)) {
        warnedPalettes.add(world.pal);
        console.warn('Ink Studio WebGL resolves the first ' + scenePaletteSize + ' of ' + world.pal.length +
          ' scene swatches. Use raw: true to draw baked colors without palette resolve.');
      }
      const canStage = contract?.hasStages(world, frame) && !contract.compatibility(world, frame).length;
      const qualityDefinition = frame.passQuality ?? look.passQuality;
      if (qualityDefinition && !qualityAPI) throw new Error('Pass quality needs the Ink Studio KIT');
      const priorityDefinition=frame.jointPriority ?? look.jointPriority;
      const priorityAPI=toolkit.KIT?.jointPriority;
      if(priorityDefinition && !priorityAPI)throw new Error('Joint priorities need the Ink Studio KIT');
      const priority=priorityAPI?.prepare(priorityDefinition);
      const priorityWindow=priority && priorityAPI.at(priority.windows,t);
      let quality=qualityAPI?.prepare(qualityDefinition);
      if(priorityWindow)quality=qualityAPI.prioritize(quality,priorityWindow.picture);
      const qualityKey=quality ? JSON.stringify([qualityDefinition,frame.silhouetteProtection ?? look.silhouetteProtection,
        priorityWindow?.picture]) : '';
      const cutawayDefinition = frame.cutaway ?? look.cutaway;
      if (cutawayDefinition && !cutawayAPI) throw new Error('Cutaways need the Ink Studio KIT');
      const cutaway = cutawayAPI?.prepare(cutawayDefinition);
      const section = cutaway && cutawayAPI.uniforms(cutaway,camera.setback);
      if (!reflectionCapture && plane === zero) {
        const signature = cutaway ? JSON.stringify(cutaway) : null;
        if (signature !== previousSection) historyValid = false;
        previousSection = signature;
      }
      const detailDefinition = frame.stableDetail ?? look.stableDetail;
      if (detailDefinition && !stableDetailAPI) throw new Error('Stable detail needs the Ink Studio KIT');
      const stableDetail = stableDetailAPI?.prepare(detailDefinition);
      const detailTexture = stableDetail?.texture ?? [0,0], detailGeometry = stableDetail?.geometry ?? [0,0];
      const detailRanges = [...detailTexture,...detailGeometry];
      if (!sameValues(previousDetailRanges,detailRanges)) historyValid = false;
      previousDetailRanges = detailRanges;
      const tolerance = transparencyAPI?.transparency(frame.stableTransparency ?? look.stableTransparency)?.depthTolerance ?? 0;
      const budget = raw ? null : detailAPI?.prepare(look.detailBudgets);
      const coverage = !raw && (frame.coverageAware ?? look.coverageAware) === true;
      const toneDefinition = raw || coverage ? undefined : frame.tone ?? look.tone;
      const frameTone = prepareTone(toneDefinition);
      const globalCleanup = !raw && (frame.clean ?? (!!look.clean && !frameTone?.preserveDots));
      const needsDetailFlags = budget?.affectsCleanup && (globalCleanup || budget.enablesCleanup || budget.protectsGaps);
      const constraintDefinition = frame.paletteConstraints ?? look.paletteConstraints;
      const wantsEmitters=frame.areaLights!==false&&world.areaLights?.length||Array.isArray(frame.areaLights)&&frame.areaLights.length||(frame.volumeLighting??world.volumeLighting)?.spots?.length;
      const wantsRelight = lighting && (frame.relighting ?? world.relighting);
      const wantsShot = frame.shotLighting ?? world.shotLighting;
      if (wantsShot && !shotLighting) throw new Error('Shot lighting needs the Ink Studio KIT');
      const filterDefinition = frame.coverageFilter ?? look.coverageFilter;
      if (filterDefinition !== lastFilterDefinition) {
        filterSettings = coverageFilter.prepare(filterDefinition);
        lastFilterDefinition = filterDefinition;
      }
      let group = frame.instances;
      const afterimageDefinition = frame.afterimages ?? look.afterimages;
      const trails = !reflectionCapture && !frame.order && afterimageDefinition !== undefined && afterimageDefinition !== false;
      if (trails && !afterimagesAPI) throw new Error('Afterimages need the Ink Studio KIT');
      const rules = trails ? afterimagesAPI.prepare(afterimageDefinition) : [];
      const normalCaptures = simpleOnly || rules.length ? null : captureWater(world, frame, camera, width, height, 0, quality);
      // Per-pixel material, palette, and detail rules index the expanded world.
      if (group && (pbr || materialControls.has(world) || canStage || quality?.rows || rules.length || clusters || liveBoundarySettings || frame[graphOwner] || frame.order || tolerance || wantsRelight || wantsShot || wantsEmitters || stable?.anchorSpaces?.size || world.engraving || world.splatFootprints || instancePlan(group).hasSplatFootprints || world.opticalSplats || instancePlan(group).hasOpticalSplats || !raw && (constraintDefinition || look.pixel && world.pix ||
          needsDetailFlags || budget?.fineOn || budget?.fineOff || filterSettings?.varied))) {
        expandInstances ??= createExpandedInstances();
        const expanded = expandInstances(world,group,frame.changedRows);
        world = expanded.world;
        frame = { ...frame, changedRows:expanded.changedRows };
        group = undefined;
      }
      const trailHistory = frame.afterimageHistory ?? viewHistories.afterimages;
      let trailStart = reflectedTrailStart;
      if (!reflectionCapture && (frame.resetAfterimages || !rules.length)) trailHistory?.clear();
      if (rules.length) {
        const rows = trailHistory.frame(world, t, rules, { source, layout: reconstruction?.layout ?? frame.instances, poseTime: time, bornAt: frame.bornAt,
          withdrawal: frame.sampleWithdrawal ?? world.sampleWithdrawal ?? 0 });
        if (rows.length) {
          trailStart = world.count;
          world = afterimagesAPI.append(world, rows);
        }
      }
      const captures = !simpleOnly && rules.length ?
        captureWater(world, { ...frame, instances: group }, camera, width, height, trailStart, quality) : normalCaptures;
      const portableStages = canStage && contract.stagePlan(world, frame, time, { skipMasks: frame.lookMasks === false,
        blueNoise: settings => toolkit.KIT.procedural.materials.blueNoise(settings),
        query: () => toolkit.KIT.world.query.fromScene(world, time) });
      const selection = prepareQualityRows(world, frame, quality, qualityKey, trailStart || world.count);
      const constraints = !raw && prepareConstraints(world, constraintDefinition, frame.lookMasks === false);
      const spatialMarks=!raw && !portableStages && !coverage && !!(
        stable?.anchorSpaces?.size || constraints?.palettes.some(row=>row.anchor && row.anchor.dither!=='screen'));
      const masked = Boolean(constraints?.masked);
      if (masked && !coverage) maskOwner ??= target(2);
      const celView = !reflectionCapture && plane === zero;
      const retainedDefinition = (frame.protectedPixels ?? look.protectedPixels);
      if(celView && retainedDefinition && !retainedAPI)
        throw new Error('Protected pixels need the Ink Studio KIT');
      const retained = celView && retainedDefinition && retainedAPI.prepare(
        look.protectedPixels, frame.protectedPixels, {scenePalette:world.pal,paletteRoles:world.paletteRoles});
      const highlightDefinition = celView && (frame.highlightCels ?? world.highlightCels);
      const foamDefinition = celView && !coverage && (frame.shoreFoam ?? world.shoreFoam);
      const celClip = cutaway && (at => cutawayAPI.margin(cutaway, ...at,
        -(camera.view[2]*at[0] + camera.view[6]*at[1] + camera.view[10]*at[2] + camera.view[14]) - camera.setback) >= 0);
      const projectedMarks = retained ? retainedAPI.project(retained,world,camera,{w:width,h:height,time,clip:celClip}) : null;
      const foamRows = foamDefinition && foamAPI?.frame(foamDefinition, world, camera,
        { w: width, h: height, time: t, clip: celClip });
      const highlightPlan = highlightDefinition && highlightAPI?.prepare(highlightDefinition, {
        scenePalette: world.pal, paletteRoles: world.paletteRoles
      });
      const finiteCurves = finiteCurveMode(world,frame);
      if (finiteCurves && !toolkit.KIT?.curveSplats?.renderKernel)
        throw new Error('Finite curves need the Ink Studio KIT');
      const hybridDepthCapture = typeof frame.hybridDepthFrame === 'function';
      const needsPresentationDepth = Boolean(projectedMarks?.coordinates.size || foamRows?.length || highlightPlan?.length || frame[graphOwner]?.depth || finishShotArt);
      const sourceWater = frame.water !== false && world.water?.count ? world.water : null;
      const pixel = toolkit.KIT?.pixel;
      const patterned = !raw && !!(look.pixel && world.pix && pixel?.gpu);
      const glass = raw ? null : world.glass;
      const filter = !raw && !coverage && !portableStages && !sourceWater && !glass &&
        !cover && plane === zero && !reflectionCapture && !proxyPlan && colorMode === 'baked' ? filterSettings : null;
      const historyView = plane === zero && !cover && !reflectionCapture && !raw && !portableStages && !coverage &&
        !masked && !sourceWater && !glass && !proxyPlan && colorMode === 'baked' && !group;
      // These combinations use distinct visibility/resolve contracts. Leave
      // their color and depth intact if a live boundary look is also authored.
      let liveBoundaryRegion, liveBoundaryPass;
      if (liveBoundarySettings) {
        if (coverage || masked || filter || sourceWater || glass || world.opticalSplats ||
            finiteCurves || proxyPlan || colorMode !== 'baked' || localOrder) {
          frame.livePixelBoundaryFrame?.({w:width,h:height,skipped:'incompatible-visibility'});
        } else {
          liveBoundaryRegion=liveBoundaryAPI.region(liveBoundarySettings,width,height);
          if (width*2>Math.min(maxSize,viewportLimit[0]) || height*2>Math.min(maxSize,viewportLimit[1]))
            throw new RangeError('Live pixel boundary samples exceed the WebGL device limit');
          liveBoundaries ??= createLivePixelBoundaries(gl,{api:liveBoundaryAPI,kit:toolkit.KIT,
            target,table,program,textureUnit,fullscreen,maxSize,resources});
          if (liveBoundaries.prepare(world,liveBoundarySettings)) liveBoundaryPass=liveBoundaries;
          else frame.livePixelBoundaryFrame?.({w:width,h:height,skipped:'no-matching-features'});
        }
      }
      if (plane===zero&&!reflectionCapture&&!liveBoundaryPass) liveBoundaries?.clear();
      const temporal = !pbr && !liveBoundaryPass && historyView && surfaceHistory.prepare(frame.surfaceHistory ?? look.surfaceHistory);
      const dampingAllowed = !pbr && !liveBoundaryPass && historyView && !filter && !temporal && !spatialMarks && !frameTone && !constraints &&
        !!look.pixel && frame.damp !== false;
      const packedDepth = needsPresentationDepth || hybridDepthCapture || finiteCurves || !!temporal || dampingAllowed || !!liveBoundaryPass;
      let owner = packedDepth ? (graphOwnership ??= target(3)) : masked && !coverage ? maskOwner : plainOwner;
      const ao = world.ao ? world.ao.k ?? 0.5 : 0;
      const paletteFrame = toolkit.PixelLook.framePalette?.(world, frame, { grading: !raw && !portableStages, tone: !raw && !coverage }) ??
        { grade: frame.ignoreLookGrade ? undefined : world.anim?.grade };
      const needsGrade = !raw && !portableStages && !reflectionCapture && !frameTone && !!paletteFrame.grade;
      if (simpleOnly) {
        const unsupported = Object.entries({
          'per-pixel materials': patterned, 'glass beams': glass, 'ambient occlusion': !raw && !portableStages && ao > 0,
          'tone mapping': frameTone, 'palette grading': needsGrade, 'palette constraints': constraints, 'spatial dither':spatialMarks, 'coverage filtering':filter,
          'coverage-aware resolve': coverage, water: sourceWater
        }).filter(([, active]) => active).map(([feature]) => feature);
        if (unsupported.length)
          throw new Error(`Ink Studio WebGL simple resolve does not support ${unsupported.join(', ')}. Disable these features or use resolve: 'auto'.`);
      }
      const drivenOptics = Array.isArray(look.optics) && look.optics.some(rule => rule.driver);
      const inputTime = drivenOptics ? frame.time ?? world.lookSnapshot?.time ?? 0 : undefined;
      if (!raw && sourceWater && (look.optics !== opticsDefinition || world !== opticsWorld || inputTime !== opticsTime)) {
        opticsDefinition = look.optics;
        opticsWorld = world;
        opticsTime = inputTime;
        opticsPlan = toolkit.RenderStages?.optics(look.optics, { palette: world.pal, roles: world.paletteRoles,
          time: inputTime, query: () => world.lookSnapshot?.query ?? world.surfaceEffects?.query ??
            toolkit.KIT?.world?.query.fromScene(world, inputTime),
          blueNoise: toolkit.KIT?.procedural?.materials?.blueNoise });
      }
      const optical = raw ? null : opticsPlan;
      if (sourceWater && (sourceWater !== waterLookSource || constraints !== waterLookPlan || optical !== waterOpticalPlan)) {
        waterLookSource = sourceWater;
        waterLookPlan = constraints;
        waterOpticalPlan = optical;
        mappedWater = (constraints || optical) && sourceWater?.mapColors ?
          sourceWater.mapColors((medium, mediumKind) => optical?.transform({ kind: 'medium', medium, mediumKind }) ??
            toolkit.PixelLook.mediumTransform(constraints, { medium, mediumKind })) : sourceWater;
      }
      const waterScene = sourceWater ? mappedWater : null;
      if (waterScene) {
        wetGeometry ??= target(3);
        wetContours ??= target(3);
      }
      let layeredGlass = false;
      if (coverage && (world.refract ?? 6)>0 &&
          maxBuffers >= (waterScene ? 5 : 4)) {
        if (world!==glassWorld || world.data!==glassData || frame.changedRows?.length!==0) {
          const indices=[];
          for(let i=0;i<world.count;i++)if(Math.round(world.data[i*16+11])&256)indices.push(i);
          if(!sameValues(glassIndices,indices))glassIndices=Int32Array.from(indices);
          glassWorld=world;glassData=world.data;
        }
        layeredGlass=Boolean(glassIndices?.length);
      }
      if(layeredGlass){
        glassBoundary ??= target(1,{depth:true});
        glassBoundary.resize(width,height);
        if(waterScene)wetGlassGeometry ??= target(5);
        else dryGlassGeometry ??= target(4);
      }
      let geometry = waterScene ? (layeredGlass ? wetGlassGeometry : wetGeometry) :
        (layeredGlass ? dryGlassGeometry : dryGeometry), contours = waterScene ? wetContours : dryContours;
      const worldIdentity = viewPoses?.source(world) ?? world;
      const isNew = worldIdentity !== lastWorld || world.data !== lastData || world.count !== lastCount || group !== lastInstances;
      const materialStyles = !!(world.materialPixelStyles || group && instancePlan(group).hasMaterialPixelStyles);
      const coverageSetting = frame.splatCoverage ?? look.splatCoverage ?? 'legacy';
      const splatCoverage = coverageRules?.coverageMode?.(coverageSetting) ?? ['legacy', 'continuous', 'soft'].indexOf(coverageSetting);
      if (splatCoverage < 0) throw new RangeError('Splat coverage must be legacy, continuous or soft');
      const voteDefinition = frame.coverageVote ?? look.coverageVote;
      let vote;
      if (voteDefinition && !filter && !raw && !reflectionCapture && !portableStages && !frameTone && !patterned &&
          !constraints && !spatialMarks && !waterScene && !glass && !group && !proxyPlan && plane === zero && !cover) {
        coverageVotePass ??= createCoverageVote(gl, {
          samples:target(2), source:target(), resources, table, program, textureUnit, fullscreen,
          maxSize, paletteSize:scenePaletteSize
        });
        if (coverageVotePass.prepare(world, voteDefinition, Math.min(world.pal.length, scenePaletteSize))) {
          vote = coverageVotePass;
          if (width * 2 > Math.min(maxSize, viewportLimit[0]) || height * 2 > Math.min(maxSize, viewportLimit[1]))
            throw new RangeError('Coverage vote samples exceed the device viewport or texture limit');
          vote.samples.resize(width * 2, height * 2);
          vote.source.resize(width, height);
        }
      }
      const colored = !temporal && !filter && !spatialMarks && !raw && !finiteCurves && !portableStages && !frameTone && !patterned && !coverage && (frame.colored ?? true);
      const wantSurfaceGeometry = surfaceBufferMode && canSurfaceAccum && !raw && !waterScene && !layeredGlass && !colored && !reflectionCapture && Boolean(frame.surfaceDepth);
      if (surfaceBufferMode && !wantSurfaceGeometry) {
        throw new Error('Ink Studio surface buffer mode requires surfaceDepth and forbids scene resolve passes');
      }
      if (wantSurfaceGeometry) {
        if (output) {
          geometry = { framebuffer: output, textures: [frame.target.surface, frame.target.normal] };
        } else {
          surfaceGeometry ??= target(2, { formats: ['rgba16f', 'rgba8'], requireHalfFloat: true });
          geometry = surfaceGeometry;
        }
      }
      const detail = prepareDetail(world, budget);
      const scopedCleanup = !!needsDetailFlags && !!detail?.flags;
      const protectGaps = scopedCleanup && budget.protectsGaps;
      const protectResolve = protectGaps && !colored;
      const cleaning = globalCleanup || scopedCleanup && budget.enablesCleanup;
      const damping = dampingAllowed && !colored;
      const primary = plane === zero && !reflectionCapture;
      if (primary && !temporal) lightingHistory?.clear();
      if (primary && !damping) paletteHistory?.clear();
      const historyResources={target,program,textureUnit,fullscreen};
      if(temporal)lightingHistory??=createSurfaceHistory(gl,historyResources);
      if(damping)paletteHistory??=createSurfaceHistory(gl,historyResources);
      const History = temporal ? lightingHistory : damping ? paletteHistory : null;
      const historyOwner=History?.labels(world.count);
      const historyFrame={w:width,h:height,time:t,camera,layout:world.count,
        source:frame.surfaceHistorySource??frame.renderHistoryKey??source};
      const historyCut=frame.resetRenderHistory===true || frame.resetSurfaceHistory===true;
      const samples = colored ? 2 : 1, rw = width * samples, rh = height * samples;
      if (rw > maxSize || rh > maxSize ||
          rw > viewportLimit[0] || rh > viewportLimit[1])
        throw new RangeError('Ink Studio frame exceeds the WebGL viewport or texture size limit');
      if (!output) {
        if (gl.canvas.width !== width) gl.canvas.width = width;
        if (gl.canvas.height !== height) gl.canvas.height = height;
      }
      const resized = finished ? (width !== finished.width || height !== finished.height) : false;
      if (isNew || qualityKey !== lastQualityKey || resized || output !== lastOutput || detail !== lastDetail || !damping || waterScene !== lastWater ||
          (waterScene && frame.time !== lastWaterTime)) historyValid = false;
      if (gaussianProfile?.compensated || gaussianProfile?.pixelArea) {
        halfColor ??= Boolean(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
        if (halfColor) {
          function filteredTarget(source) {
            if (!filteredTargets.has(source)) filteredTargets.set(source, target(source.textures.length, { halfColor: true }));
            return filteredTargets.get(source);
          }
          geometry = filteredTarget(geometry);
          if (colored) contours = filteredTarget(contours);
        }
      }
      if (geometry.resize) geometry.resize(rw, rh);
      if (contours) contours.resize(colored ? width : 1, colored ? height : 1);
      if (liveBoundaryPass) {
        if (!colored) liveBoundaryPass.sampleColor.resize(width*2,height*2);
        liveBoundaryPass.sampleOwner.resize(width*2,height*2);
      }
      const ownsPixels = !!liveBoundaryPass || needsPresentationDepth || !!historyOwner || !!clusters || !!boundaries || !!frame[graphOwner] || patterned || !!constraints && !coverage || scopedCleanup;
      const drawOwnership = ownsPixels || hybridDepthCapture || finiteCurves;
      if (owner) owner.resize(drawOwnership ? width : 1, drawOwnership ? height : 1);
      const captureNormals = harmonics && frame[gaussianNormalFrame];
      if (captureNormals) {
        normalOwner ??= target();
        normalOwner.resize(width, height);
      }
      if (scopedCleanup) detailTable ??= table(512, 7, maxSize);
      if (materialStyles) materialStyleTable ??= table(512, 16, maxSize);
      if (key) key.resize(patterned ? width : 1, patterned ? height : 1);
      if (cover && patterned && frame.edges !== false) portalSpriteLayer ??= target(2, { depth: true });
      if (cleaning) cleaned.resize(width, height);
      const materialPalette = gaussianMaterial && colorMode === 'palette';
      if (materialPalette) {
        gaussianMaterialPalette ??= createGaussianMaterialPalette({ target, program, textureUnit, fullscreen });
        gaussianMaterialPalette.resize(width, height);
        historyValid = false;
      }
      const splatPaint = !raw && splatPaintStyle(world, frame.splatPaint ?? world.splatPaint);
      if (splatPaint) {
        splatPaintPass ??= createSplatPaintPass({ table, target, maxSize, program, textureUnit, fullscreen });
        splatPaintPass.resize(width, height);
        historyValid = false;
      }
      if (damping) finished.resize(width,height);

      const paint = world.paintCorrections;
      let geometryData = world.data, paintActive = false;
      if (paint && frame.paintCorrections !== false) {
        if (paintData?.length !== world.count * 16) paintData = new Float32Array(world.count * 16);
        paintData.set(world.data.subarray(0, world.count * 16));
        const { view: m, ortho, eye } = camera;
        paintActive = paint.paint(paintData, world.pal,
          { direction: [m[2], m[6], m[10]], ...(ortho ? {} : { eye }) });
        geometryData = paintData;
      }
      const paintView = paintActive ? camera.view : undefined;
      if (portableStages) geometryData = contract.materialData(portableStages, world, geometryData);
      const diffuseRamps = colorMode === 'baked' && applyDiffuseRamps(toolkit, world, frame, camera, t, time, geometryData, patterned);
      if (diffuseRamps) geometryData = diffuseRamps.data;
      if (diffuseRamps || lastDiffuseRamps) historyValid = false;
      if ((paintView || lastPaintView) && (!paintView || !lastPaintView || !sameValues(paintView, lastPaintView)))
        historyValid = false;
      lastPaintView = paintView;
      const paintOnPatterns = patterned && (paintActive || !!trailStart || !!world.opticalSplats);
      if (paintOnPatterns) {
        paintOverlay ??= target(2);
        paintOverlay.resize(width, height);
      }
      const clip = plane === zero ? zero : planeInView(plane, camera);
      const direction = clock?.direction ?? motionAPI?.prepare(look.artDirection,frame.artDirection);
      const motion = clock ?? motionAPI?.motion(direction,t,frame.skyTime ?? t,time);
      const rainClocks = motion ? [motion.falling, motion.rain] : [time,time];
      const hasCadence = rainClocks.some(value => value !== time) ||
        ['foliage','cloth','rain','water','emissive'].some(key => direction?.cadence[key] !== undefined);
      const windResponse = direction?.windResponse;
      const useWind = climateAPI && airflow && (hasCadence || windResponse?.water || windResponse?.emissive) &&
        (frame.windField ?? world.windField ?? world.weatherBinding);
      let flex = () => [0,0], rainWind = [0,0];
      if (useWind) {
        const sampled = climateAPI.timeline(world,frame,t,direction,toolkit.KIT?.weather?.tracks);
        const weather = climateAPI.opticalWeather(world,frame,sampled,frame.weatherFronts !== false);
        const air = climateAPI.wind(world,frame,{ ...sampled, weather });
        const velocity = (channel) => air.windAt?.(direction?.cadence[channel] === undefined ? sampled.skyTime :
          frame.skyTime ?? motion[channel]) ?? air.wind.velocity;
        flex = channel => airflow.frame(velocity(channel)).flex;
        if (direction?.cadence.rain !== undefined) rainWind = velocity('rain');
      }
      const water = waterUniforms(waterScene, camera, motion?.water ?? time, plane, captures, width, height,
        frame.reflectionDetail!==false,frame);
      if (water) water.u_waterWindGain = (windResponse?.water ?? 0) * Math.hypot(...flex('water'));
      const env = environment.prepare(world,frame,camera,t,width,height,reflectionCapture,plane);
      if(water?.u_waterReflectionProxyBase){
        const base=rgb(world.pal[0]??0), [ground,horizon,sky]=env?.reflectionColors??[base,base,base];
        Object.assign(water,{u_waterProxyGround:ground,u_waterProxyHorizon:horizon,u_waterProxySky:sky});
      }
      if (env || lastEnvironment) historyValid = false;
      lastEnvironment = !!env;
      const wet = water && wetVariant(water,!!env?.media);
      engraved=frame.engraving!==false&&!!world.engraving;
      if(engraved)historyValid=false;
      const footprints = (frame.splatFootprints ?? look.splatFootprints) !== false && !!world.splatFootprints?.styles.length;
      let footprintUniforms;
      if (footprints) {
        if (!footprintAPI) throw new Error('Splat footprints need the Ink Studio KIT');
        footprintBinding ??= createFootprintBinding(gl,footprintAPI,resources,targets,maxSize);
        footprintUniforms=footprintBinding(world);
      }
      const opticalMaterials = !!world.opticalSplats;
      if (opticalMaterials) {
        const K = toolkit.KIT;
        opticalRows = K.optical.frame(world, camera, K.splatFrames.create(world, time, K.M), null, opticalRows);
        opticalData ??= table(1536, opticalUnit, maxSize);
        opticalData.upload(opticalRows);
      }
      if (opticalMaterials || lastOptical) historyValid = false;
      lastOptical = opticalMaterials;
      const K = toolkit.KIT;
      const sample = (wantsRelight || wantsShot) && K.splatFrames.create(world, time, K.M);
      const pbrTargets = pbr && K.pbr.splatBindings(world, pbr);
      let lightRows;
      if (wantsRelight) {
        const timeline = K.environmentFrame.timeline(world, frame, t,
          K.artDirection.prepare(look.artDirection, frame.artDirection), K.weather?.tracks);
        lightRows = lighting.rows(world, lighting.frame(world, frame, timeline), sample, null, relightRows);
        if (lightRows) relightRows = lightRows;
      }
      if (wantsShot) {
        const rig = shotLighting.frame(world.shotLighting, frame.shotLighting, t);
        const joined = shotLighting.rows(world, rig, sample, lightRows, shotRows);
        if (joined && joined !== lightRows) shotRows = joined;
        lightRows = joined;
      }
      let relighting = !!lightRows;
      if (relighting) {
        relightData ??= table(512, relightUnit, maxSize);
        relightData.upload(lightRows);
      }
      const brickAPI=K?.procedural?.brickMeshes;
      const brickFrames=world.brickMeshes ? brickAPI.frame(world,frame.brickMeshes) : [];
      const brickCasters=brickFrames.flatMap(({assets})=>assets.shadow ? [assets.shadow] : []);
      const emitterFrame=emitterLighting.prepare(world,frame,t,reflectionCapture,camera,brickCasters);
      const highlightRows = highlightPlan?.length && highlightAPI.frame(highlightPlan, world, camera, {
        w: width, h: height, time: t, lights: emitterFrame?.areas ?? [], cutoutShadows: frame.cutoutShadows, shadowShells: frame.shadowShells,
        spriteSurfaces: frame.spriteSurfaces === false ? false : world.spriteSurfaces,
        spriteAtlases: frame.spriteAtlases === true ? world.spriteAtlases : frame.spriteAtlases,
        spriteAtlasMode: frame.spriteAtlasMode,
        clip: celClip
      });
      relighting=emitterLighting.compose(emitterFrame,world,time,lightRows,relighting);
      emitterLighting.fog(emitterFrame,world,frame);
      if(emitterFrame){historyValid=false;if(env){env.emitters=emitterFrame;env.uniforms={...env.uniforms,...emitterFrame.uniforms};}}
      if(env)env.lit=!!(env.lit&&emitterFrame);
      if (relighting || lastRelighting) historyValid = false;
      lastRelighting = relighting;
      const fineTiles = detail?.fine ?? world.fine;
      const hasFine = !raw && !!fineTiles;
      const pal = cachedPalette(world.pal);
      const palCount = Math.min(world.pal.length, scenePaletteSize);
      const fog = world.fog ?? {};
      // An editor may provide a row diff against the exact bake currently on the GPU.
      const incremental = frame.previousWorld && frame.previousWorld === lastWorld &&
        lastWorld.data === lastData && world.count === lastCount && !group && !lastInstances &&
        !paint && !lastWorld.paintCorrections && !world.anim && !lastWorld.anim;
      let frameDirty = frame.changedRows;
      if (frame.dynamicChangedRows?.length) {
        uploadDirtyScratch.length = 0;
        if (frame.changedRows) for (let i = 0; i < frame.changedRows.length; i++) uploadDirtyScratch.push(frame.changedRows[i]);
        for (let i = 0; i < frame.dynamicChangedRows.length; i++) uploadDirtyScratch.push(frame.dynamicChangedRows[i]);
        frameDirty = uploadDirtyScratch;
      }
      const sharedPool = Boolean(world.livePages && lastWorld?.livePages && world.data === lastData && world.count === lastCount);
      const dirty = world.livePages
        ? isNew && !sharedPool
          ? [...new Set([
            ...Array.from({ length: Math.ceil((world.front ?? 0) / 512) }, (_, row) => row),
            ...world.livePages,
            ...(frameDirty ?? [])
          ])]
          : frameDirty
        : !isNew || incremental ? frameDirty : undefined;
      const geometryDirty = world.livePages && (portableStages || lastStaged || diffuseRamps || lastDiffuseRamps)
        ? [...Array.from({ length: Math.ceil((world.front ?? 0) / 512) }, (_, row) => row), ...world.livePages]
        : portableStages || lastStaged || diffuseRamps || lastDiffuseRamps ? undefined : dirty && paint ?
        [...new Set([...dirty, ...paint.dirtyRows.filter(row => row * 512 < world.count)])] : dirty;
      let plan;
      let facing;
      const disabledViewColors = Number(frame.facingColors === false) | (Number(frame.directionalColors === false) << 1);
      profileBegin('render.upload');
      try {
        const usePageStream = Boolean(world.readPage && surfaceBufferMode);
        const frontRows = Math.ceil((world.front ?? 0) / 512);
        const ingestPage = usePageStream ? (row, pageData) => {
          sort.ingestPage(row, pageData, world.materialPixelStyles ?? null, coverageRules?.coverageStride ?? 4, coverageRules?.softCoverage ?? 2);
        } : null;
        if (usePageStream) {
          sort.ensurePageCache(world.count, world.materialPixelStyles ?? null, coverageRules?.coverageStride ?? 4, coverageRules?.softCoverage ?? 2);
        }
        if (group) {
          instanceDraw ??= createInstanceDraw(table,data,maxSize);
          plan = instanceDraw.bind(group, world, geometryDirty, !sharedPool && lastInstances !== group, geometryData, ingestPage);
        } else if(engraved){
          if(!engravingAPI)throw new Error('Engraving needs the Ink Studio KIT');
          engravingBinding??=createEngravingBinding(engravingAPI);
          const attached=engravingBinding(world,geometryData,geometryDirty,frame.engravingLight??[-.45,.8,.55]);
          data.upload(attached.data,attached.data.length,attached.changedRows);engravingUniforms=attached.uniforms;
        } else if (usePageStream) {
          const rows = new Set(dirty ?? []);
          if (isNew && !sharedPool) {
            for (let r = 0; r < frontRows; r++) rows.add(r);
            for (const r of world.livePages) rows.add(r);
          }
          const chunks = [];
          const uploadedPages = [];
          const pageWords = 512 * 8;
          for (const row of rows) {
            if (row < frontRows) {
              const offset = row * pageWords;
              const slice = geometryData.subarray(offset, offset + pageWords);
              chunks.push({ row, values: slice, offset: 0, length: pageWords });
              ingestPage(row, slice);
            } else {
              const pageData = world.readPage(row);
              if (!pageData) continue;
              chunks.push({ row, values: pageData, offset: 0, length: pageWords });
              ingestPage(row, pageData);
              uploadedPages.push(row);
            }
          }
          data.uploadRows(world.count * 8, chunks);
          if (uploadedPages.length) world.releaseUploadedPages?.(uploadedPages);
        } else data.upload(geometryData, world.count * (surfaceBufferMode ? 8 : 16), geometryDirty, Boolean(world.livePages));
        if (usePageStream) {
          const zeroes = world.takePendingZeroes?.() ?? emptyArray;
          if (zeroes.length) {
            data.bind();
            for (const { page, offset, count } of zeroes) {
              if (count > 0) {
                gl.texSubImage2D(gl.TEXTURE_2D, 0, offset * 2, page, count * 2, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, DEAD_SHELL_ROWS.subarray(0, count * 8));
              }
              world.releasePageSlots?.(page);
            }
          }
        }
        if (!raw && disabledViewColors !== 3 && facingAPI && world.surfaceData) {
          if (!facingPlans.has(world)) facingPlans.set(world, facingAPI.table(world,
            (settings, ramp) => facingSurface.prepareFacing(settings, world.pal, world.paletteRoles, ramp),
            settings => facingSurface.prepareDirection(settings, world.pal, world.paletteRoles)));
          facing = facingPlans.get(world);
          if (facing) {
            facingTable ??= table(facingAPI.width, facingUnit, maxSize);
            const posed = facingAPI.pose(facing, world, time, (source, t) =>
              toolkit.KIT.splatFrames.create(source, t, toolkit.KIT.M));
            if (facing !== uploadedFacing || posed) facingTable.upload(facing.data);
            else facingTable.bind();
            uploadedFacing = facing;
          }
        }
        if (materialStyles) bindMaterialStyles(world, group, plan, dirty);
        if (hasFine && (isNew || fineValues !== fineTiles)) {
          const fineDirty = world.livePages
            ? dirty
            : incremental && !detail && fineValues === lastWorld.fine ? frame.changedFineRows : undefined;
          fine.upload(fineTiles, world.count * 12, fineDirty, Boolean(world.livePages));
          fineValues = fineTiles;
        } else fine.bind();
        uploadBones(world.anim?.bones);
      } finally {
        profileEnd('render.upload');
      }
      relighting=materialControls.compose(world,frame,camera,time,relighting);
      if(materialControls.has(world))historyValid=false;
      const back = [camera.view[2],camera.view[6],camera.view[10]];
      if (source.spriteReconstruction && !spriteLOD) throw new Error('Sprite reconstruction needs the Ink Studio KIT');
      const spritePlan = source.spriteReconstruction && spriteLOD.resolve(source, {
        eye:camera.eye,back,ortho:camera.ortho,focal:camera.projection[5]*height*.5,
        setback:camera.setback,time:t,mode:frame.spriteReconstruction,impostorBlend:frame.impostorBlend,protectedLOD:frame.protectedLOD
      });
      const spriteMask = spritePlan?.mask, spriteRows = spritePlan?.rows;
      if (spriteMask) {
        spriteLodTable ??= table(128,spriteLodUnit,maxSize);
        if (uploadedSpriteMask !== spriteMask) spriteLodTable.upload(Float32Array.from(spriteMask.codes));
        else spriteLodTable.bind();
        if (spriteMask !== uploadedSpriteMask) historyValid=false;
      } else if (uploadedSpriteMask) historyValid=false;
      uploadedSpriteMask=spriteMask;
      if(source.spriteReconstruction&&!reflectionCapture&&plane===zero)
        frame.spriteReconstructionFrame?.(spritePlan??{geometryRows:source.count,states:[]});
      const withdrawal = sampleCoverage?.amount(frame.sampleWithdrawal ?? world.sampleWithdrawal ?? 0) ?? 0;
      const reliefMeshes=world.reliefLOD!==undefined ? toolkit.KIT.procedural.lod.relief.frame(world,frame,{
        view:camera.view,width,height,focal:camera.projection[5]*height*.5,ortho:camera.ortho,
        near:camera.clipNear,far:camera.clipFar,setback:camera.setback
      },!reflectionCapture&&plane===zero?frame.reliefLODFrame:undefined) : [];
      if(!reflectionCapture&&plane===zero){
        if(reliefMeshes.length!==lastReliefMeshes.length || reliefMeshes.some((mesh,index)=>mesh!==lastReliefMeshes[index]))
          historyValid=false;
        lastReliefMeshes=reliefMeshes;
      }
      const meshLayers = frame.meshes===false || (world.meshes===undefined&&!reliefMeshes.length) ? [] :
        toolkit.KIT.sceneMeshes.layers(world,frame.meshes,reliefMeshes,frame.scanPaint)
          .filter(atlas=>!spriteLOD?.hidden(spriteMask?.meshCodes.get(atlas.sceneMeshId)));
      const brickLayers=brickFrames.length ? brickAPI.layers(brickFrames) : [];
      const spriteSurfaces = frame.spriteSurfaces === false ? null : world.spriteSurfaces;
      const decals=frame.surfaceDecals !== false && world.surfaceDecals?.sample(t,frame).layers;
      const atlases=[spriteSurfaces].flat().concat(meshLayers,brickLayers,decals || []);
      const simulationLayers=frame.simulationMaterialLayers===false?undefined:toolkit.KIT?.sceneMeshes?.simulationFrame(atlases,{
        time:t,query:()=>world.lookSnapshot?.query??world.surfaceEffects?.query??toolkit.KIT.world.query.fromScene(world,t),
        report:!reflectionCapture&&plane===zero?frame.simulationMaterialLayersFrame:undefined
      });
      if(!reflectionCapture&&plane===zero){
        const changes=simulationLayers?.size?JSON.stringify([...simulationLayers.values()].map(row=>row.amounts)):undefined;
        if(changes!==lastSimulationMaterials)historyValid=false;
        lastSimulationMaterials=changes;
      }
      const pbrFrames=pbr && (sample || K.splatFrames.create(world,time,K.M));
      if(pbr)pbr.shadows=K.pbr.shadows.prepare(pbr,world,pbrFrames,{
        layers:atlases,enabled:frame.pbrShadows!==false,curveMode:finiteCurves?'curves':'splats',shadowArt:frame.shadowArt,
        footprint:2*(camera.distance-(camera.setback??0))*camera.tangent/height,
        surfaceOptions:{time:t,interfaceTime:frame.interfaceTime,enabled:frame.cutoutShadows!==false,shadowShells:frame.shadowShells,
          surfaces:spriteSurfaces,sprites:frame.spriteAtlases===true?world.spriteAtlases:frame.spriteAtlases??world.spriteAtlases,
          atlasMode:frame.spriteAtlasMode}
      });
      const pbrRamps = pbr && K.pbr.rampTable(pbr);
      const pbrUseAlbedo = !portableStages && !paintActive;
      const pbrSource = pbr && [world, world.data, world.count, world.pix, world.renderMetadata, world.surfaceData,
        world.gaussianHarmonics, world.splatRoughness, world.materialAlbedo, pbrDefinition, time, pbrUseAlbedo,
        world.pal,world.paletteRoles,pbrRampOverrides,frame.shadowArt,world.look?.shadowArt,!!pbr.shadows,
        world.rest,world.curveRest,pbr.hasBands];
      const pbrSameRows = pbr && frame.changedRows?.length === 0 && !world.anim?.bones && !world.anim?.rig &&
        !world.reconstructionPose && pbrRowSource && pbrSource.every((value,i)=>value===pbrRowSource[i]) &&
        sameValues(pbrRamps.rows,uploadedPbrRamps);
      if (pbr && !pbrSameRows) pbrRest=K.pbr.restTable(world,pbr,pbrFrames,pbrTargets);
      const pbrRestOffset = pbr && world.count + pbrRamps.rows.length/4;
      const pbrShadowOffset = pbr && pbrRestOffset+(pbrRest.offsets?.length??0)/4+pbrRest.transforms.length/4;
      const pbrShadowData = pbr && K.pbr.shadows.pack(pbr.shadows,pbrShadowOffset);
      const pbrLength = pbr && (pbrShadowOffset*4+pbrShadowData.rows.length);
      // The shared shaders read ramps, rest transforms and shadow maps after the vertex rows.
      const pbrUniforms = pbr && {
        ...K.pbr.uniforms(pbr,pbrRamps),...pbrShadowData.uniforms,u_pbrRows:pbrUnit,u_pbrRampOffset:world.count,
        u_pbrRestOffset:pbrRest.offsets ? pbrRestOffset : -1
      };
      const pbrRetained = pbrSameRows && pbrRows?.length===pbrLength;
      if (pbr && !pbrRetained) {
        if (!pbrRows || pbrRows.length !== pbrLength) pbrRows = new Float32Array(pbrLength);
        for (let i = 0; i < world.count; i++) {
          const id = pbrTargets(i), at = i * 4;
          const receive=pbr.shadows?.receives?.(i)!==false;
          pbrRows[at + 3] = id ? (id+.5*(world.splatRoughness?.[i]??.45))*(receive?1:-1) : 0;
          if (id) {
            const normal = K.pbr.splatNormal(world, i, pbrFrames(i), K.M);
            pbrRows.set(K.pbr.encodeNormal(normal), at);
            pbrRows[at + 2] = pbrUseAlbedo ? world.materialAlbedo?.[i] ?? 0 : 0;
          }
        }
        pbrRows.set(pbrRamps.rows,world.count*4);
        if (pbrRest.offsets) {
          pbrRows.set(pbrRest.offsets,pbrRestOffset*4);
          pbrRows.set(pbrRest.transforms,pbrRestOffset*4+pbrRest.offsets.length);
        }
        uploadedPbrRamps = pbrRamps.rows;
        pbrRowSource = pbrSource;
      }
      if(pbr && (!pbrRetained || pbr.shadows)){
        pbrRows.set(pbrShadowData.rows,pbrShadowOffset*4);
        pbrTable ??= table(512,pbrUnit,maxSize);
        pbrTable.upload(pbrRows);
      }
      let marks, engraving, markOutput, filterBuffers;
      if (filter) {
        if (width*2 > Math.min(maxSize,viewportLimit[0]) || height*2 > Math.min(maxSize,viewportLimit[1]))
          throw new RangeError('Coverage filtering exceeds the device viewport or texture limit');
        coverageResolve ??= createCoverageFilter({target,table,maxSize,program,textureUnit,fullscreen});
        filterBuffers = coverageResolve.prepare(world,filter,width,height,finiteCurves);
      }
      if(spatialMarks){
        if(!stability)throw new Error('Spatial dither needs the Ink Studio KIT');
        restBinding??=createRestMarks(stability,table,maxSize);
        marks=restBinding(world,stable||undefined,frame.changedRows,camera.view);
        restTarget??=target(2,{floating:true});
        restTarget.resize(width,height);
      }
      if(frame.engraving!==false && (finiteCurves && world.engraving || atlases.some(atlas=>
          atlas?.surfaceCharts?.some(chart=>chart.engraving || atlas.sceneMeshId && world.look?.engraving)))){
        surfaceEngraving??=createSurfaceEngraving(engravingAPI,table,maxSize,toolkit.KIT?.curveSplats?.renderKernel);
        engraving=surfaceEngraving(world,atlases,frame,finiteCurves);
      }
      if(marks || engraving || filter){
        bones.bind();
        data.bind();
      }
      const curveSettings = finiteCurves && {
        pbrTargets,pbrUseAlbedo,pbrReceives:pbr?.shadows?.receives,
        time,restMarks:marks,engraving,filter, drawOrder:frame.order, planes:[clip,cover?.plane],
        geometryCode:spriteMask && (i=>spriteMask.codes[i]),
        curveSubdivision:cutaway ? false : frame.curveSubdivision ?? look.curveSubdivision,
        strandLod:(frame.curveLod ?? look.curveLod) !== false && !cutaway && !cover && !reflectionCapture && !clip.slice(0,3).some(Boolean),
        protectedLOD:frame.protectedLOD,strandLODFrame:!reflectionCapture&&plane===zero ? frame.strandLODFrame : undefined,
        strandForbidden:opticalMaterials ? i=>opticalRows[i*toolkit.KIT.optical.stride+3] : undefined,
        keep:i=>(!selection || selection.keep[i]) && !spriteLOD?.hidden(spriteMask?.codes[i]),
        visible:sampleCoverage && (flags=>sampleCoverage.visible(flags,withdrawal))
      };
      const curvePlan = curveSettings && prepareFiniteCurves(toolkit.KIT,world,geometryData,camera,width,height,curveSettings);
      const tryOpaque = frame.opaque === true && !raw && !frame.order && !tolerance && !localOrder &&
        orderMode !== 'selective' && !group && !selection && !splatCoverage && !waterScene &&
        !coverage && !filter && !vote && !liveBoundaryPass && !temporal && !finiteCurves && !trails &&
        !paintActive && !paintOnPatterns && !portableStages && !captureNormals && !hybridDepthCapture &&
        !reflectionCapture && !world.gaussianCloud && !world.gaussianHarmonics && !frame.surfaceDepth;
      if (patterned) {
        const pixelRows=()=>{
          const source=diffuseRamps?.pixels ?? world.pix;
          if (!pbr) return source;
          const rows=source.slice();
          for (let i=0;i<world.count;i++) if(Math.abs(pbrRows[i*4+3])>=1)rows[i*8]=0;
          return rows;
        };
        const changedPbrPatterns = !!pbr !== materials?.pbr || pbr && !pbrRetained;
        if (isNew || materials?.world !== world || materials.values !== world.pix ||
            materials.ramps !== world.ramps || materials.rampOff !== world.rampOff || materials.patterns !== world.pats || changedPbrPatterns) {
          const patternDirty = world.livePages
            ? dirty && [...new Set(dirty.map(row => Math.floor(row / 2)))]
            : !pbr && !changedPbrPatterns && !diffuseRamps && !lastDiffuseRamps && incremental && materials?.world === lastWorld &&
              materials.values === lastWorld.pix ? frame.changedPatternRows : undefined;
          const rows=pixelRows();
          pattern.upload(rows, world.count * 8, patternDirty, Boolean(world.livePages));
          const gpu = materialData(pixel, world);
          updateSprites(pbr ? {...world,pix:rows} : world, pixel);
          materials = { world, values: world.pix, ramps: world.ramps, rampOff: world.rampOff, patterns: world.pats, pbr:!!pbr, gpu };
        } else if (diffuseRamps || lastDiffuseRamps || world.anim?.dynamicPatternNormals) {
          const patternDirty = !pbr && !diffuseRamps && !lastDiffuseRamps && dirty ? [...new Set(dirty.map(row => Math.floor(row / 2)))] : undefined;
          pattern.upload(pixelRows(), world.count * 8, patternDirty);
        } else pattern.bind();
      }

      const { colorGrade } = paletteFrame;
      let grade = null;
      if (needsGrade) {
        grade = pal.slice();
        for (let i = 0, n = Math.min(palCount * 3, paletteFrame.grade.length); i < n; i++)
          grade[i] = paletteFrame.grade[i];
      }
      if (masked) bindMaskSites(world,dirty);
      if (constraints?.textured) textureUnit(14,maskTexture);
      if (constraints && (coverage || masked)) {
        constraintSlots.bind(9);
        textureUnit(8,constraintRows);
      }
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.STENCIL_TEST);
      gl.colorMask(true, true, true, true);
      gl.depthMask(true);
      gl.blendEquation(gl.FUNC_ADD);
      if (proxyPlan) gaussianProxies ??= createGaussianProxyRenderer(gl, resources, table, maxSize);
      const gaussianUniforms = gaussianRows.bind(harmonics, colorMode !== 'baked');
      if (gaussianMaterial) gaussianMaterialBinding ??= createGaussianMaterialBinding(gl, table, maxSize);
      const materialUniforms = gaussianMaterial &&
        gaussianMaterialBinding.bind(gaussianMaterial, frame.gaussianLight ?? world.gaussianLight);
      const proxy = proxyPlan && { width, height, scale: 1, camera, clip, plane, gaussian: gaussianUniforms,
        degree: harmonics.degree, range: [...camera.depthRange, fog.start ?? 1, fog.max ?? 0],
        fog: rgb(world.pal[fog.c ?? 0] ?? 0) };
      const proxyUniforms = proxy && gaussianProxies.prepare(proxyPlan, proxy);
      if (proxy) historyValid = false;
      if (brickLayers.length!==lastBrickLayers.length || brickLayers.some((layer,index)=>layer!==lastBrickLayers[index]))
        historyValid=false;
      lastBrickLayers=brickLayers;
      if (brickPipelines.size && !reflectionCapture && plane===zero) {
        const retained=new Set(brickLayers.map(atlas=>atlas.sceneMeshId));
        for (const [id,draw] of brickPipelines) if (!retained.has(id)) {
          draw.dispose();
          brickPipelines.delete(id);
        }
      }
      const surfaces=meshLayers.length||brickLayers.length||decals?.length ? atlases : spriteSurfaces;
      const depthProxy = K?.sceneMeshes?.proxyPlan(world,frame.splatDepthProxies,frame.splatProxyTolerance,brickFrames.flatMap(row=>row.assets.depthProxies));
      if (depthProxy || lastDepthProxy) historyValid=false;
      lastDepthProxy=!!depthProxy;
      const preview = frame.spriteSurfaces !== false && frame.scalePreviews !== false && world.scalePreviews;
      const useSurfaceAccum = canSurfaceAccum && Boolean(frame.surfaceDepth) && !localOrder &&
        plane === zero && !cover && !section && !footprints && !layeredGlass && !proxy && !depthProxy && !wet &&
        !surfaces && !preview && !spriteRows?.length && !emitterFrame?.display &&
        (surfaceBufferMode || geometry === dryGeometry) && !colored && !drawOwnership && !splatPaint && !paintOnPatterns &&
        !materialPalette && !vote && !filter && !liveBoundaryPass && !captureNormals &&
        !frame.order && !tolerance && splatCoverage !== (coverageRules?.softCoverage ?? 2);
      const surfaceBufferActive = surfaceBufferMode && useSurfaceAccum;
      if (surfaceBufferActive && !world.indexedColors)
        throw new Error('Ink Studio surface buffer requires indexedColors');
      const submitOrder = () => {
        profileBegin('render.cull');
        try {
          orderFor(world, frame, camera, time, isNew, plan, width, height, scale, tolerance, histories, source, rainClocks, rainWind,
            selection, spriteMask, curvePlan?.rows, !plan && !engraved && !localOrder && geometryData === world.data ? geometryData : undefined, useSurfaceAccum, useSurfaceAccum && !engraved && !marks);
        } finally {
          profileEnd('render.cull');
        }
      };
      if (!tryOpaque) submitOrder();
      let ordering, orderReport;
      if (orderMode === 'selective' && !reflectionCapture)
        orderReport = { mode:'center', reason:'selective-backend', splats:pipeline.count, passes:0 };
      if (localOrder && !reflectionCapture) {
        const { layers, maxSplats, maxPixels, region } = localOrder;
        const count = pipeline.count;
        let reason;
        if (plane !== zero || cover || group || waterScene || env || layeredGlass || ownsPixels || finiteCurves || materialPalette ||
            splatPaint || vote || marks || filter || portableStages || depthProxy || surfaces || preview || spriteMask || spriteRows?.length || emitterFrame?.display ||
            proxy || footprints && footprintBinding.hasPlanes || section) reason = 'composition';
        else if (count < 2) reason = 'splat-count';
        else if (count > maxSplats) reason = 'splat-budget';
        else if (rw * rh + (colored ? width * height : 0) > maxPixels) reason = 'pixel-budget';
        else {
          surfaceOrdering ??= createSurfaceOrder(gl, { target, table, maxSize, textureUnit, fullscreen, program });
          if (!surfaceOrdering.prepare(world)) reason = 'no-normals';
        }
        if (!reason) {
          ordering = { layers: Math.min(count, layers), overflow: count > layers, region };
          historyValid = false;
        }
        orderReport = { mode: reason ? 'center' : 'surface', reason, splats: count,
          layers: ordering?.layers ?? 0, passes: ordering ? (ordering.layers + Number(ordering.overflow)) * (colored ? 2 : 1) : 0 };
      }
      const surfaceDepth = !!frame.surfaceDepth && !(frame.sharedContourProjection === true && colored) &&
        plane === zero && !cover && !section && !footprints && !ordering && !layeredGlass && !proxy && !depthProxy && !wet &&
        !surfaces && !preview && !spriteRows?.length && !emitterFrame?.display;
      const hasBones = Boolean(world.anim?.bones?.length);
      const activeLamps = frame.lamps ?? world.lamps;
      const hasLamps = Boolean(activeLamps?.sources?.length);
      const shader = pipeline.programFor({
        opaque: tryOpaque && !surfaces && !preview && !spriteRows?.length && !emitterFrame?.display &&
          !hasGlass(geometryData, world.count),
        surfaceDepth,
        surfaceBuffer: surfaceBufferActive,
        rebirth: false,
        bones: hasBones,
        fine: hasFine,
        lamps: hasLamps,
        sharedContours: frame.sharedContourProjection === true && colored && !gaussianProfile?.pixelArea && !gaussianProfile?.automatic && !ordering && !hasFine && !waterScene &&
          !env && !surfaces && !preview && !proxy && !depthProxy && !spriteRows?.length && !emitterFrame?.display &&
          detailGeometry[1] <= detailGeometry[0],
        pbr: !!pbr,
        pbrSpecularSampling:pbr?.specularSampling, pbrBands:pbr?.hasBands,
        water: !!wet, airPockets: wet?.airPockets, layered: wet?.layered, atlas: wet?.atlas, portal: plane !== zero || !!cover,
        gaussianDegree: gaussianUniforms ? harmonics.degree : undefined, gaussianFilter:!!gaussianProfile, splatPaint: !!splatPaint, gaussianProxy:!!proxy, depthMeshProxy:!!depthProxy, gaussianMaterials:!!gaussianMaterial, coverageVote:!!vote, coverageFilter:!!filterBuffers?.centerMatte, surfaceOrder:!!ordering,
        instances: !!plan, contributions:coverage && !!constraints, masked, textured:constraints?.textured, layeredGlass,
        engraving:engraved, marks:!!marks, footprints, materialStyles, facingColors:facing && facingAPI, environment:env?.media,emitterFog:!!env?.lit, relighting, optical:opticalMaterials, cutaway:!!section, spriteReconstruction:!!spriteMask
      });
      const opaque = !!shader.opaqueVAO;
      if (tryOpaque && !opaque) submitOrder();
      if (opaque) {
        sorted = null;
        histories.delete(source);
      }
      if (opaque !== lastOpaque) historyValid = false;
      lastOpaque = opaque;
      if (frame.opaque && primary) frame.opaqueReport?.({ active: opaque });
      shader.bindFilterRows = filterBuffers?.centerMatte ? filterBuffers.bindRows : undefined;
      shader.footprints=footprints;
      shader.surfaceDepth = surfaceDepth;
      shader.gaussianRows = !!gaussianUniforms;
      shader.gaussianMaterials = !!gaussianMaterial;
      shader.pbr = !!pbr;
      gl.useProgram(shader.p);
      const hasPageFade = Boolean(world.pageFadeActive && world.pageFade?.length);
      if (hasPageFade) {
        profileBegin('render.upload');
        try {
          pageFadeTable ??= table(512, pageFadeUnit, maxSize);
          const version = world.pageFadeVersion ?? 0;
          if (pageFadeSource !== world.pageFade || pageFadeVersion !== version) {
            pageFadeTable.upload(world.pageFade, world.pageFade.length);
            pageFadeSource = world.pageFade;
            pageFadeVersion = version;
          } else {
            pageFadeTable.bind();
          }
        } finally {
          profileEnd('render.upload');
        }
      }
      const shellVisBytes = SHELL_VIS_VECTORS * 16;
      const shellBits = world.shellVisibleBits;
      const hasShellVis = Boolean(shellBits && shellBits.byteLength >= shellVisBytes);
      if (dirty?.length && !surfaceDepth && !hasShellVis) surfaceNormalSource = null;
      if (hasShellVis || shellVisBuffer) {
        if (!shellVisBuffer) {
          shellVisBuffer = resources.allocate('Buffer');
          gl.bindBuffer(gl.UNIFORM_BUFFER, shellVisBuffer);
          gl.bufferData(gl.UNIFORM_BUFFER, shellVisBytes, gl.DYNAMIC_DRAW);
        }
        gl.bindBufferBase(gl.UNIFORM_BUFFER, 1, shellVisBuffer);
      }
      if (hasShellVis) {
        profileBegin('render.upload');
        try {
          const version = world.shellVisibleVersion ?? 0;
          if (shellVisSource !== shellBits || shellVisVersion !== version) {
            gl.bindBuffer(gl.UNIFORM_BUFFER, shellVisBuffer);
            gl.bufferData(gl.UNIFORM_BUFFER, shellBits, gl.DYNAMIC_DRAW);
            shellVisSource = shellBits;
            shellVisVersion = version;
          }
        } finally {
          profileEnd('render.upload');
        }
      }
      const growth = world.grow ?? {};
      if (hasCadence) {
        effectTimesScratch[0] = motion.foliage; effectTimesScratch[1] = motion.cloth;
        effectTimesScratch[2] = rainClocks[0]; effectTimesScratch[3] = motion.emissive;
        waterRainTimeScratch[0] = motion.water; waterRainTimeScratch[1] = rainClocks[1];
      }
      if (useWind) {
        const fWind = flex('foliage'), cWind = flex('cloth');
        effectWindScratch[0] = fWind[0]; effectWindScratch[1] = fWind[1];
        effectWindScratch[2] = cWind[0]; effectWindScratch[3] = cWind[1];
      }
      bornScratch[0] = frame.bornAt ?? 0; bornScratch[1] = growth.rate ?? 1;
      bornScratch[2] = growth.fade ?? 0.5; bornScratch[3] = growth.loop ?? 0;
      rgbInto(world.pal[fog.c ?? 0] ?? 0, fogColorScratch);
      const fogRange = fog.range ?? camera.depthRange;
      fogpScratch[0] = fog.start ?? 1; fogpScratch[1] = fog.max ?? 0;
      fogpScratch[2] = fogRange[0]; fogpScratch[3] = fogRange[1];
      profileBegin('render.lights');
      try {
        fillLampUniforms(activeLamps, pal, lampScratch);
        updateLightGrid(lampScratch, camera.eye);
      } finally {
        profileEnd('render.lights');
      }
      splatBaseUniforms.u_hasPageFade = +hasPageFade;
      splatBaseUniforms.u_hasShellVis = +hasShellVis;
      splatBaseUniforms.u_fineOn = +hasFine;
      splatBaseUniforms.u_fpal = pal;
      splatBaseUniforms.u_view = camera.view;
      splatBaseUniforms.u_proj = camera.projection;
      splatBaseUniforms.u_time = time;
      splatBaseUniforms.u_scale = scale;
      splatBaseUniforms.u_ortho = +camera.ortho;
      splatBaseUniforms.u_motionCadence = hasCadence;
      splatBaseUniforms.u_rainWind = rainWind;
      splatBaseUniforms.u_motionWind = !!useWind && (direction?.cadence.foliage !== undefined || direction?.cadence.cloth !== undefined);
      splatBaseUniforms.u_emissiveWind = (windResponse?.emissive ?? 0) * Math.hypot(...flex('emissive'));
      splatBaseUniforms.u_arrivalPlane = plane;
      splatBaseUniforms.u_splatPlane = clip;
      splatBaseUniforms.u_cutPlane = frame.cutPlane ?? zero;
      splatBaseUniforms.u_warpFirst = frame.pointWarp?.first ?? -1;
      if (frame.pointWarp) Object.assign(splatBaseUniforms, frame.pointWarp.uniforms);
      splatBaseUniforms.u_sampleWithdrawal = withdrawal;
      splatBaseUniforms.u_detailTexture = detailTexture;
      splatBaseUniforms.u_detailGeometry = detailGeometry;
      splatBaseUniforms.u_preserveSceneY = !!world.gltfParts;
      splatBaseUniforms.u_crisp = +!raw;
      splatBaseUniforms.u_splatCoverage = splatCoverage;
      splatBaseUniforms.u_dilate = raw ? 0.3 : 0.15;
      splatBaseUniforms.u_near = camera.clipNear;
      splatBaseUniforms.u_camPos = camera.eye;
      splatBaseUniforms.u_cullBackfaces = +(Boolean(frame.cullBackfaces) && !camera.ortho);
      splatBaseUniforms.u_paintMarker = paint?.marker ?? 0;
      splatBaseUniforms.u_afterimageStart = trailStart;
      splatBaseUniforms.u_screenPrintOn = frame.screenPrint !== false;
      splatBaseUniforms.u_brushworkOn = frame.brushwork !== false;
      splatBaseUniforms.u_indexed = +!!world.indexedColors;
      shader.set(splatBaseUniforms);
      shader.set(lampScratch);
      if (surfaceBufferActive) {
        uploadSplatPalette(world.pal);
        shader.set(splatPaletteUniform);
      }
      if (surfaceDepth || hasShellVis) {
        profileBegin('render.upload');
        try {
          shader.set(surfaceDepthUniforms(world, camera, dirty, frame.depthFar));
        } finally {
          profileEnd('render.upload');
        }
      }
      if (pbr || gaussianUniforms || proxyUniforms || materialUniforms || ordering || facing || spriteMask ||
          materialStyles || (constraints && (coverage || masked)) || layeredGlass || gaussianProfile ||
          footprintUniforms || engravingUniforms || marks || opticalMaterials || relighting || water || env?.uniforms || section) {
        shader.set({
          ...(pbr&&{...pbrUniforms,u_pbrRowCount:world.count,u_pbrView:camera.view,u_pbrReach:camera.radius}),
          ...(gaussianUniforms && { ...gaussianUniforms, u_eye: camera.eye }),
          ...proxyUniforms,
          ...materialUniforms,
          ...(ordering && surfaceOrdering.uniforms),
          ...(facing && { u_facingRows: facingUnit, u_facingCount: facing.count, u_disabledViewColors: disabledViewColors, u_facingPattern: patterned }),
          ...(spriteMask && {u_spriteLod:spriteLodUnit,u_spriteLodCount:spriteMask.codes.length}),
          ...(materialStyles && { u_materialStyles: 16, u_materialPatterned: patterned, u_materialStylesOn: !raw }),
          ...(constraints && (coverage || masked) && { u_constraintSlots:9,u_constraintRows:8,
            u_constraintDefault:constraints.defaultSlot,u_constraintMap:constraintMap,u_constraintMask:maskAt,u_constraintLab:constraintLab,u_constraintPairs:constraintPairs,
            u_lookSites:10,u_maskTextures:14,u_maskTime:t,u_lookProjection:camera.projection,u_lookRadius:camera.radius,u_lookOrtho:+camera.ortho,
            u_pal:pal,u_n:palCount,u_grade:+Boolean(grade),u_out:grade??pal,u_toneOn:0,u_lookGrid:[width,height] }),
          ...(layeredGlass&&{u_glassBoundary:13,u_glassTolerance:tolerance}),
          ...(gaussianProfile && { u_gaussianFilter: [
            gaussianProfile.variance, gaussianProfile.pixelArea ? 4 : +gaussianProfile.compensated + 2*gaussianProfile.ray + 8*Number(!!gaussianProfile.automatic), +!!world.gaussianCloud, camera.clipFar
          ] }),
          ...footprintUniforms,...engravingUniforms,...marks?.uniforms,
          ...(opticalMaterials && { u_optical: opticalUnit }),
          ...(relighting && { u_relight: relightUnit }),
          ...water, ...env?.uniforms, ...section
        });
      }
      const captureSplatCoverage = world.gaussianHarmonics && frame[gaussianCoverageFrame];
      rgbInto(world.pal[0], bgColorScratch);
      bgColorScratch[3] = captureSplatCoverage ? 0 : 1;
      const background = bgColorScratch, tangent = camera.tangent;
      const canSurfaceTF = useSurfaceAccum && surfaceDepth && pipeline.gpuCull && pipeline.spanCount > 0 &&
        !hasFine && !pbr && !gaussianUniforms && !gaussianProfile && !gaussianMaterial &&
        !(coverage && constraints) && !masked && !engraved && !marks && !materialStyles &&
        !facing && !env?.media && !relighting && !opticalMaterials && !spriteMask &&
        detailGeometry[1] <= detailGeometry[0];
      const surfaceTF = canSurfaceTF ? pipeline.surfacePrograms({ rebirth: false, bones: hasBones, lamps: hasLamps, surfaceBuffer: surfaceBufferActive }) : null;
      const previewAPI = toolkit.KIT?.procedural?.lod?.preview;
      if (preview && !previewAPI) throw new TypeError('Scale previews need the Ink Studio KIT');
      const scaleSurfaces = preview ? previewAPI.surfaces(preview, {
        view: camera.view, width, height, focal: height / (2 * tangent), ortho: camera.ortho,
        near: camera.clipNear, far: camera.clipFar
      }, reflectionCapture || plane !== zero ? undefined : frame.scalePreviewFrame) : undefined;
      const surfaceFrame={depthProxy,meshCodes:spriteMask?.meshCodes,lighting:emitterFrame,environment:env,view:camera.view,projection:camera.projection,range:[...camera.depthRange,fog.start??1,fog.max??0],
        pbr,pbrUniforms,bindPbr:pbr ? pbrTable.bind : undefined,
        fog:rgb(world.pal[fog.c??0]??0),arrivalPlane:plane,clip,section,paletteSampling:frame.paletteSampling,
        surfaceNormals:frame.surfaceNormals,semanticMipmaps:frame.semanticMipmaps,
        scanFrame:toolkit.KIT?.sceneMeshes?.scanFrame(frame.scanDaylight,frame.scanAppearance),simulationLayers,anchors:marks,engraving,eye:camera.eye,back,ortho:camera.ortho,
        sceneryBlockTextures:frame.sceneryBlockTextures,
        sceneryDeliveryFrame:reflectionCapture || plane!==zero ? undefined : frame.sceneryDeliveryFrame,
        onModelingWork:frame.onModelingWork,
        tilesetLight:meshLayers.some(layer=>layer.tilesetMaterials || layer.tileWraps) ?
          spriteLOD.light(world.liveSun,frame.liveSun,t) ?? toolkit.SpriteSurface.tilesetLight : undefined,
        sun:spriteRows?.length || meshLayers.some(layer=>layer.semanticMipmaps?.some(row=>row.objectTexels||row.liveLight)) ?
          spriteLOD.light(world.liveSun,frame.liveSun,t) : undefined};
      let spriteCover;
      profileBegin('render.draw');
      try {
      if(layeredGlass){
        textureUnit(13,null);
        const indices = selection ? glassIndices.filter(i => selection.keep[i]) : glassIndices;
        drawGeometry(shader, glassBoundary, width, height, { u_idx: 3, u_snap: 1, u_hard: 0, tangent,
          indices, surfaceFrame: { ...surfaceFrame, lighting: undefined } });
        textureUnit(13,glassBoundary.textures[0]);
      }
      drawGeometry(shader, geometry, rw, rh, { u_idx: 0, u_snap: +(!raw && !colored), u_hard: +opaque, opaqueCount: world.count, clear: frame.clear !== false, surfaceDepth: true, surfaceAccum: useSurfaceAccum, surfaceBuffer: surfaceBufferActive,
        surfaceTF, contourStage: shader.sharedContours && 2,
        u_materialGridScale: samples, background, tangent, proxy, lookGrid:coverage&&[width,height],layeredGlass,surfaces,scaleSurfaces,spriteRows,spriteGrid:[width/rw,height/rh],surfaceFrame }, water, wet, env);
      if (surfaceBufferActive) {
        gl.activeTexture(gl.TEXTURE0);
        lastWorld = worldIdentity;
        lastInstances = group;
        lastData = world.data;
        lastStaged = Boolean(portableStages);
        lastDiffuseRamps = Boolean(diffuseRamps);
        lastCount = world.count;
        lastOutput = output;
        lastDetail = detail;
        lastQualityKey = qualityKey;
        lastWater = waterScene;
        lastWaterTime = frame.time;
        if (!reflectionCapture) {
          frame[frameCamera]?.(camera);
          frame.surfaceBuffer?.({
            surface: geometry.textures[0],
            normal: geometry.textures[1],
            framebuffer: geometry.framebuffer,
            width: rw,
            height: rh,
            camera
          });
        }
        return spriteCover;
      }
      if (colored)
        drawGeometry(shader, contours, width, height, { u_idx: 0, u_snap: 1, u_hard: +opaque, opaqueCount: world.count, contourStage: shader.sharedContours && 3, background, tangent,proxy,surfaces,scaleSurfaces,spriteRows,surfaceFrame }, water, wet, env);
      if (ordering) {
        function sortedGeometry(center, index, snap, scale) {
          const rect = surfaceOrderRegion(ordering.region, center.width, center.height);
          return surfaceOrdering.draw(center, camera, background, { ...ordering, rect }, index, uniforms => {
            data.bind();
            if (shader.gaussianRows) gaussianRows.rebind();
            if (shader.footprints) footprintBinding.rebind();
            if (shader.gaussianMaterials) gaussianMaterialBinding.rebind();
            gl.useProgram(shader.p);
            shader.set({
              ...uniforms, u_snap: snap, u_materialGridScale: scale, u_facingGridScale: scale,
              u_viewport: [center.width, center.height], u_focal: center.height / (2 * tangent)
            });
            pipeline.draw();
          });
        }
        geometry = sortedGeometry(geometry, 0, +(!raw && !colored), samples);
        if (colored) contours = sortedGeometry(contours, 1, 1, 1);
      }
      if (orderReport) frame.surfaceOrderReport?.(orderReport);
      if (captureSplatCoverage) captureSplatCoverage((colored ? contours : geometry).framebuffer);
      if (captureNormals) {
        drawGeometry(shader, normalOwner, width, height, { u_idx: 1, u_snap: 1, u_hard: 0,
          u_gaussianNormalCutoff: captureNormals.cutoff, tangent, proxy, surfaces, scaleSurfaces, spriteRows,
          surfaceFrame: { ...surfaceFrame, index: true } }, water, wet, env);
        captureNormals.read(normalOwner.framebuffer);
      }
      if (materialPalette) {
        drawGeometry(shader, gaussianMaterialPalette.coverage, width, height, {
          u_idx: 0, u_snap: 1, u_hard: 0, u_gaussianMaterialPass: true,
          tangent, proxy, surfaces, scaleSurfaces, spriteRows, surfaceFrame
        }, water, wet, env);
      }
      if (splatPaint) {
        shader.set({ u_splatPaintRows: splatPaintPass.bind(splatPaint.mask), u_splatPaintCount: splatPaint.mask.count });
        drawGeometry(shader, splatPaintPass.mask, width, height, {
          u_idx: 0, u_snap: 1, u_hard: 0, u_paintPass: true, u_splatPaintPass: true,
          tangent, proxy, surfaces, scaleSurfaces, spriteRows, surfaceFrame
        }, water, wet, env);
      }
      if (paintOnPatterns) {
        drawGeometry(shader, paintOverlay, width, height, { u_idx: 0, u_snap: 1, u_hard: 0, u_paintPass: true,
          tangent, lookGrid: coverage && [width, height] }, water, wet, env);
      }
      if (drawOwnership)
        drawGeometry(shader, owner, width, height, { u_idx: 1, u_snap: +(!liveBoundaryPass || !raw), u_hard: 0, opaqueCount: world.count, tangent,proxy,surfaces,scaleSurfaces,spriteRows,historyOwner,surfaceFrame:{...surfaceFrame,index:true,graphDepth:packedDepth} });
      if(marks){
        marks.bindSites();
        drawGeometry(shader,restTarget,width,height,{u_idx:1,u_markPass:true,u_snap:1,u_hard:0,tangent,proxy,
          surfaces,scaleSurfaces,spriteRows,surfaceFrame:{...surfaceFrame,index:true}});
        markOutput=restTarget;
      }
      if (cover) {
        cover.environment = env;
        const foreground = { u_snap: +(!raw && !colored), u_hard: 0,
          u_portalCoverPlane: cover.plane, tangent, proxy:proxy && {...proxy,clip:cover.plane},
          surfaces, scaleSurfaces, spriteRows, surfaceFrame: { ...surfaceFrame, clip: cover.plane } };
        drawGeometry(shader, cover.buffer, width, height, { ...foreground, u_idx: 2,
          surfaceFrame: { ...foreground.surfaceFrame, index: true, portalCover: true } });
        drawGeometry(shader, cover.foreground, width, height, { ...foreground, u_idx: 0, portalForeground: true },
          water, wet, env);
      }
      if (vote) {
        drawGeometry(shader, vote.samples, width * 2, height * 2, { u_snap: 0, u_hard: 0,
          u_coverageVotePass: true, u_materialGridScale: 2, tangent, surfaces, scaleSurfaces, spriteRows,
          spriteGrid:[.5,.5], surfaceFrame });
      }
      const baseOwner = owner;
      const geometryOpts = { u_idx:0,u_snap:1,u_hard:0,tangent,proxy,surfaces,scaleSurfaces,spriteRows,surfaceFrame };
      if (filter) {
        const sampleOpts = { ...geometryOpts, u_snap:0, u_materialGridScale:2, spriteGrid:[.5,.5] };
        drawGeometry(shader,coverageResolve.taps,width*2,height*2,{...sampleOpts,background},water,wet,env);
        if (filterBuffers.sampleDepth) drawGeometry(shader,filterBuffers.sampleDepth,width*2,height*2,{
          ...sampleOpts,u_idx:1,surfaceFrame:{...surfaceFrame,index:true,graphDepth:true}
        });
        if (filterBuffers.centerMatte) {
          const matte = { coverageFilter:filter, background:[1,1,1,1] };
          drawGeometry(shader,filterBuffers.centerMatte,width,height,{...geometryOpts,...matte});
          drawGeometry(shader,filterBuffers.tapMatte,width*2,height*2,{...sampleOpts,...matte});
        }
      }
      if (liveBoundaryPass) {
        const samples = { ...geometryOpts,u_snap:0,u_materialGridScale:2,spriteGrid:[.5,.5],
          surfaceFrame:{...surfaceFrame,sceneryDeliveryFrame:undefined} };
        if (!colored) drawGeometry(shader,liveBoundaryPass.sampleColor,width*2,height*2,{...samples,background},water,wet,env);
        drawGeometry(shader,liveBoundaryPass.sampleOwner,width*2,height*2,{
          ...samples,u_idx:1,surfaceFrame:{...surfaceFrame,index:true,graphDepth:true}
        });
        const boundaryFrame={...historyFrame,source:frame.livePixelBoundaryKey??historyFrame.source,
          layout:world.count,output};
        const resolved=liveBoundaryPass.resolve(colored?contours:geometry,owner,world,boundaryFrame,liveBoundarySettings,
          liveBoundaryRegion,inverseView(camera.view,camera.eye,invViewScratch),time,{
            cut:frame.resetRenderHistory===true||frame.resetLivePixelBoundaries===true,
            locks:projectedMarks?.coordinates,capture:frame.livePixelBoundaryFrame,highColor:colored?geometry:undefined
          });
        ({geometry,owner}=resolved);
        if (colored) contours=resolved.contours;
        data.bind();
      }
      if (curvePlan?.count) {
        finiteCurvePass ??= createFiniteCurvePass(gl,{
          target,table,program,maxSize,textureUnit,fullscreen,cutaway:cutawayAPI?.glsl,spriteLOD:spriteLOD?.glsl,
          strandLOD:toolkit.KIT.curveSplats.strandLod.glsl,print:engravingAPI?.print?.glsl,pbrGLSL:K.pbr?.glsl
        });
        const curveOptions = { clip, section, wet, water, env, layeredGlass,engraving,
          pbrUniforms,bindPbr:surfaceFrame.bindPbr,pbrSpecularSampling:pbr?.specularSampling,pbrBands:pbr?.hasBands,
          glass:layeredGlass ? glassBoundary.textures[0] : undefined,historyOwner,
          fog:{ color:surfaceFrame.fog,range:[fog.start ?? 1,fog.max ?? 0] },
          proxy:depthProxy && depthMeshPass.prepare(surfaceFrame,width,height) };
        finiteCurvePass.prepare(curvePlan);
        finiteCurvePass.draw(curvePlan,geometry,baseOwner,camera,curveOptions);
        if (cover) {
          const foreground = { ...curveOptions, cover:cover.plane, layeredGlass:false, glass:undefined };
          finiteCurvePass.draw(curvePlan,cover.buffer,baseOwner,camera,{ ...foreground, mode:'mask' });
          finiteCurvePass.draw(curvePlan,cover.foreground,baseOwner,camera,foreground);
        }
        if(markOutput)markOutput=finiteCurvePass.anchors(curvePlan,baseOwner,camera,
          {...curveOptions,wet:undefined,water:undefined,env:undefined,layeredGlass:false,glass:undefined},markOutput);
        if (ownsPixels || hybridDepthCapture)
          owner = finiteCurvePass.owner(curvePlan,baseOwner,camera,curveOptions);
        if (filterBuffers?.centerMatte)
          finiteCurvePass.draw(curvePlan,filterBuffers.centerMatte,baseOwner,camera,{...curveOptions,filterMatte:true});
        if (filter) {
          const tapCurves = prepareFiniteCurves(toolkit.KIT,world,geometryData,camera,width*2,height*2,
            {...curveSettings,restMarks:undefined,strandLODFrame:undefined,artScale:2});
          if (tapCurves.count) {
            const options={...curveOptions,artScale:2,
              proxy:depthProxy && depthMeshPass.prepare(surfaceFrame,width*2,height*2)};
            finiteCurvePass.prepare(tapCurves);
            finiteCurvePass.draw(tapCurves,coverageResolve.taps,filterBuffers.sampleDepth,camera,options);
            if (filterBuffers.tapMatte)
              finiteCurvePass.draw(tapCurves,filterBuffers.tapMatte,filterBuffers.sampleDepth,camera,{...options,filterMatte:true});
          }
        }
        data.bind();
        fine.bind();
        if (constraints && (coverage || masked)) {
          constraintSlots.bind(9);
          textureUnit(8,constraintRows);
        }
      }
      if (curvePlan && typeof frame.curveFrame === 'function')
        frame.curveFrame({ segments:curvePlan.count, tileReferences:curvePlan.references, peakTile:curvePlan.peakTile,
          ...(curvePlan.subdivision && { subdivision:curvePlan.subdivision }),
          ...(curvePlan.strandLod && { strandLod:curvePlan.strandLod }) });
      frame[graphOwner]?.(world, owner.textures[0], frame[graphOwner].depth ? owner.textures[2] : undefined, camera);
      if (hybridDepthCapture) {
        const depth = readHybridDepth(gl, owner.framebuffer, width, height, camera.depthRange);
        const depthInPortal = frame[portalDepth] ?? 0, reflection = frame[hybridReflection];
        frame.hybridDepthFrame({ view: depthInPortal ? 'portal' : reflection ? 'reflection' : 'camera',
          reflection, portalDepth: depthInPortal, width, height, depth });
      }
      gl.disable(gl.BLEND);
      if (filter) coverageResolve.finish(geometry.textures[0],filterBuffers);
      let sceneTexture=filter ? coverageResolve.filtered.textures[0] : geometry.textures[0];
      if(temporal){
        const result=lightingHistory.resolve(sceneTexture,owner,historyFrame,temporal,inverseView(camera.view,camera.eye,invViewScratch),
          {cut:historyCut,capture:typeof frame.surfaceHistoryFrame==='function'});
        sceneTexture=result.texture;
        if(result.report)frame.surfaceHistoryFrame(result.report);
      }
      textureUnit(1,sceneTexture);
      textureUnit(2, geometry.textures[1]);
      textureUnit(5, paintOnPatterns ? paintOverlay.textures[0] : contours.textures[0]);
      textureUnit(6, paintOnPatterns ? paintOverlay.textures[1] : contours.textures[1]);
      textureUnit(9, owner.textures[0]);
      const pixelOutline = look.outline === true ? {} : look.outline;
      const mat = materials?.gpu;
      const patternedUniforms = patterned ? {
        u_idxTex: 9, u_pixTex: 10, u_dat: 0, u_depth: 2, u_tanF: tangent,
        u_portho: +camera.ortho, u_asp: camera.aspect, u_pview: camera.view, u_peye: camera.eye,
        u_fpG: camera.footprint, u_ptime: time, u_shape: +(frame.lightShape !== false),
        u_ol: +!!pixelOutline, u_olK: pixelOutline?.k ?? 2,
        u_olEps: pixelOutline ? (pixelOutline.eps ?? 0.6) / (world.detail || 12) / (2 * camera.radius) : 0,
        u_olGap: pixelOutline ? (pixelOutline.gap ?? 0.3) / (2 * camera.radius) : 1,
        u_patK4: mat.kinds, u_patP: mat.params, u_rmp4: mat.ramps, u_rmpN4: mat.lens, u_detail: world.detail || 12
      } : {};
      if (patterned) {
        keyProgram ??= program(sources.KEY_FS);
        textureUnit(15, null);
        pattern.bind();
        fullscreen(keyProgram, key.framebuffer, width, height, { u_pixOn: 1, ...patternedUniforms });
      }
      textureUnit(15, key.textures[0]);
      const sprites = patterned && anchorCount > 0 && frame.edges !== false;
      spriteCover = sprites && drawSprites(camera, world, width, height, time, pixelOutline, water, pal, wet, clip, cover?.plane, env,
        relighting, section);
      const lines = outline && look.lines;
      const lineIndex = world.outline?.c ?? 0;
      const glassUniforms = {};
      if (glass) {
        const gaps = new Float32Array(24 * 4), count = Math.min(24, glass.gaps?.length ?? 0);
        if (count) for (let i = 0; i < count; i++) gaps.set(glass.gaps[i], i * 4);
        Object.assign(glassUniforms, {
          u_gview: camera.view, u_geye: camera.eye, u_gd: glass.dir,
          u_gw: [...glass.at, glass.r], u_gcam: [tangent * camera.aspect, tangent, ...camera.depthRange],
          u_gortho: +camera.ortho, u_gtime: t, u_gc: palette(glass.cols.map(c => world.pal[c]), 6),
          u_gm: +(glass.mode === 'gaps'), u_gq: glass.steps ?? 0,
          u_gh: gaps, u_ghn: count, u_gfl: glass.floor ?? -50
        });
      }
      if (finishArt) {
        copy ??= program(sources.COPY_FS);
        artPixelFinish ??= createArtPixelFinish(gl, { target, textureUnit, fullscreen, copy });
        artPixelFinish.buffer.resize(width, height);
      }
      const presentation = finishArt ? artPixelFinish.buffer.framebuffer : output;
      const destination = damping ? finished.framebuffer : presentation;
      if (scopedCleanup) {
        if (uploadedDetailFlags !== detail.flags) {
          detailTable.upload(detail.flags);
          uploadedDetailFlags = detail.flags;
        } else detailTable.bind();
        if (protectResolve) detailTable.bind(detailResolveUnit);
      }
      let resolve;
      const styledPattern = patterned && materialStyles, facingPattern = patterned && facing;
      const relitPattern = patterned && relighting;
      if (simpleOnly) {
        resolve = protectResolve ? (simpleGaps ??= program(simpleResolve(pixelSources({ protectGaps: true }).POST_FS))) :
          (colored && lookupResolve(false, world.pal, palCount) || simple);
      } else if (markOutput || protectResolve || coverage || constraints || styledPattern || facingPattern || relitPattern || env?.media && patterned) {
        const cache = coverage ? contributionPost : constrainedPosts;
        const mode = (wet ? 1+Number(wet.airPockets)+2*Number(wet.layered)+4*Number(wet.atlas) : 0) +
          16*Number(masked) + 32*Number(layeredGlass) + 64*Number(styledPattern) + 128*Number(!!constraints) +
          256*Number(!!env?.media) + 512*Number(relitPattern)+1024*Number(!!env?.lit)+2048*Number(!!facingPattern) +
          4096*Number(protectResolve) + 8192*Number(patterned) + 16384*Number(colored) +
          32768*Number(paintOnPatterns)+65536*Number(!!markOutput);
        if (!cache.has(mode)) cache.set(mode,program(pixelSources({
          water:!!wet,airPockets:wet?.airPockets,layered:wet?.layered,atlas:wet?.atlas,
          paletteConstraints:!!constraints && !coverage,masked,contributions:coverage,layeredGlass,materialStyles:styledPattern, facingColors:facingPattern && facingAPI,
          environment:!!env?.media,emitterFog:!!env?.lit,relighting:relitPattern,protectGaps:protectResolve,
          marks:!!markOutput,patternedResolve:patterned,coloredResolve:colored,paintResolve:paintOnPatterns
        }).POST_FS));
        resolve = cache.get(mode);
        if (constraints && !coverage) {
          constraintSlots.bind();
          textureUnit(8,constraintRows);
          if (masked) textureUnit(7, owner.textures[1]);
        }
      } else if (wet) resolve = wet.post ??= program(wet.sources.POST_FS);
      else {
        const needsFull = patterned || glass || world.ao || frameTone || grade;
        resolve = colored && lookupResolve(needsFull, world.pal, palCount) || resolveProgram(needsFull);
      }
      if (water) textureUnit(11, (colored ? contours : geometry).textures[2]);
      if (layeredGlass) {
        const at = geometry.textures.length - 2;
        textureUnit(4, geometry.textures[at]);
        textureUnit(7, geometry.textures[at + 1]);
        textureUnit(8, glassBoundary.textures[0]);
      }
      if (facingPattern) bones.bind(facingBoneUnit);
      if(markOutput){
        marks.bindRules();
        textureUnit(25,markOutput.textures[0]);
        textureUnit(30,markOutput.textures[1]);
      }
      const resolveOutput = cleaning ? cleaned.framebuffer : destination;
      const paintOutput = splatPaint ? splatPaintPass.source.framebuffer : resolveOutput;
      const paletteOutput = materialPalette ? gaussianMaterialPalette.source.framebuffer : paintOutput;
      beginFullscreen(resolve, vote ? vote.source.framebuffer : paletteOutput, width, height);
      if (patternedUniforms) resolve.set(patternedUniforms);
      if (glassUniforms) resolve.set(glassUniforms);
      resolve.set(bindTone(frameTone));
      if (water) resolve.set(water);
      if (env?.uniforms) resolve.set(env.uniforms);
      if (layeredGlass) resolve.set({ u_glassBoundary: 8, u_glassBack: 4, u_glassThrough: 7,
        u_glassRange: camera.depthRange, u_glassProjection: camera.projection });
      if (constraints) resolve.set({ u_constraintSlots: 4, u_constraintRows: 8, u_constraintDefault: constraints.defaultSlot,
        u_constraintMap: constraintMap, u_constraintMask: maskAt, u_constraintLab: constraintLab, u_constraintPairs: constraintPairs, u_constraintAnchor: constraintAnchor, u_maskOwner: 7 });
      if (markOutput) {
        resolve.set(marks.uniforms);
        resolve.set({ u_markWorld: 25, u_markRest: 30 });
      }
      if (resolve.u.u_pixelPaletteLookup) resolve.set({ u_pixelPaletteLookup: paletteLookupUnit, u_usePixelPaletteLookup: true });
      if (styledPattern) resolve.set({ u_materialStyles: 16 });
      if (facingPattern) resolve.set({ u_facingRows: facingUnit, u_facingCount: facing.count, u_disabledViewColors: disabledViewColors, u_facingBones: facingBoneUnit });
      if (relitPattern) resolve.set({ u_relight: relightUnit, u_relightFog: rgb(world.pal[fog.c ?? 0] ?? 0),
        u_relightFogRange: [fog.start ?? 1, fog.max ?? 0] });
      if (protectResolve) resolve.set({ u_detailFlags: detailResolveUnit });
      resolveUniforms.u_pixOn = +patterned;
      resolveUniforms.u_keyOn = +patterned;
      resolveUniforms.u_sprOn = +sprites;
      resolveUniforms.u_paintOn = paintOnPatterns;
      resolveUniforms.u_markA = +(cleaning || !!clusters);
      resolveUniforms.u_pal = pal;
      resolveUniforms.u_n = palCount;
      resolveUniforms.u_bypass = +(raw || !!portableStages);
      resolveUniforms.u_colored = +colored;
      resolveUniforms.u_dither = dither * 0.3 * (world.dither ?? 1);
      rgbInto(world.pal[lineIndex] ?? 0, lineColorScratch);
      resolveUniforms.u_remapLine = colorGrade && Number.isInteger(lineIndex) && lineIndex >= 0 && lineIndex < palCount ? lineIndex + 1 : 0;
      resolveUniforms.u_edge = outline ? (world.outline?.edge ?? 0) / (2 * camera.radius) : 0;
      resolveUniforms.u_lines = +!!lines;
      resolveUniforms.u_lineGap = lines ? (lines.gap ?? 0.3) / (2 * camera.radius) : 1;
      resolveUniforms.u_lineK = lines ? (lines.k ?? 0.55) : 1;
      resolveUniforms.u_lineLit = lines ? (lines.lit ?? 1.15) : 1;
      resolveUniforms.u_refract = world.refract ?? 6;
      resolveUniforms.u_ao = ao;
      resolveUniforms.u_aor = (world.ao?.range ?? 0.4) / (2 * camera.radius);
      resolveUniforms.u_gk = glass ? (glass.k || 0.14) : 0;
      resolveUniforms.u_bars = Math.min(0.45, world.anim?.bars ?? 0);
      resolveUniforms.u_grade = +!!grade;
      resolve.set(resolveUniforms);
      if (grade) resolve.set({ u_out: grade, u_outl: grade });
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (vote) vote.finish(paletteOutput, width, height, pal, grade);
      if (materialPalette)
        gaussianMaterialPalette.finish(gaussianMaterial, (colored ? contours : geometry).textures[0], paintOutput, width, height);
      if (splatPaint)
        splatPaintPass.finish(splatPaint, (colored ? contours : geometry).textures[0], resolveOutput, width, height);
      if (cleaning) {
        if (scopedCleanup) detailTable.bind();
        textureUnit(8, cleaned.textures[0]);
        textureUnit(6, colored ? contours.textures[1] : geometry.textures[1]);
        cleanUniforms.u_keep = look.clean?.keep ?? 0.3;
        cleanUniforms.u_scopedOnly = !globalCleanup;
        cleanUniforms.u_hasDetailFlags = scopedCleanup;
        cleanUniforms.u_protectGaps = protectGaps;
        cleanUniforms.u_detailOwners = scopedCleanup ? 9 : 8;
        cleanUniforms.u_detailFlags = scopedCleanup ? 7 : 8;
        cleanUniforms.u_detailWater = scopedCleanup && !!water;
        cleanUniforms.u_waterMask = scopedCleanup && water ? 11 : 8;
        cleanUniforms.u_lineClean = +(frame.lineClean !== false && !!look.pixel);
        fullscreen(clean, destination, width, height, cleanUniforms);
      }
      if(damping){
        copy ??= program(sources.COPY_FS);
        const activePalette=(grade??pal).subarray(0,palCount*3);
        if(!sameValues(previousPalette,activePalette)) {
          historyValid=false;
          previousPalette=activePalette.slice();
        }
        const vp=viewProjection(camera.projection,camera.view,vpScratch);
        const still=hasPrevVP && sameValues(prevVPScratch,vp);
        const result=paletteHistory.resolve(finished.textures[0],owner,historyFrame,holdSettings,
          inverseView(camera.view,camera.eye,invViewScratch),{cut:historyCut||!historyValid||!still,hold:true});
        textureUnit(8,result.texture);
        fullscreen(copy,presentation,width,height,copyUniforms);
        historyValid=true;
        prevVPScratch.set(vp);
        hasPrevVP=true;
      }
      const nativeRows = [...(foamRows || []), ...(highlightRows || [])];
      let protectedRows = [];
      if (projectedMarks) {
        let visible;
        if(projectedMarks.coordinates.size){
          probeNativeDepth ??= createNativeDepthProbe(gl,resources,target,textureUnit);
          visible=probeNativeDepth(projectedMarks.coordinates,owner.textures[2],camera.depthRange);
        }
        const result=retainedAPI.resolve(projectedMarks,key=>visible?.get(key));
        protectedRows=result.pixels;
        frame.protectedPixelsFrame?.(result.report);
      }

      function drawCels(to) {
        if (!nativeRows.length && !protectedRows.length) return;
        drawNativeCels ??= createNativeCelDraw(gl, resources, textureUnit, nativeCelAPI.pixels);
        drawNativeCels(nativeRows, width, height, to, owner.textures[2], camera.depthRange, protectedRows);
      }
      if (finishArt) {
        let project;
        function artProject() {
          if (!project) {
            const sampler = toolkit.KIT.splatFrames.create(world, time, toolkit.KIT.M);
            project = clusterAPI.projector(camera, i => sampler(i).position());
          }
          return project;
        }
        const continuity = clusters?.coherent && { history:coherenceHistory,
          source:frame.colorClusterSource ?? frame.renderHistoryKey ?? source,
          time:t, project:artProject(), projection:camera.ortho,
          reset:frame.resetRenderHistory || frame.resetColorClusters, captureLabels:frame.captureColorClusterLabels,
          palette:Array.from((grade ?? pal).subarray(0,palCount*3)) };
        const detail = clusters && (cleaning ? cleaned : damping ? finished : artPixelFinish.buffer);
        function sceneArt(art, passes) {
          if (clusters) {
            const { rgb, ...report } = clusterAPI.apply(art, passes, clusters, world, continuity);
            frame.colorClustersFrame?.(report);
            if (rgb !== art.rgb) art = { ...art, rgb };
          }
          if (!boundaries) return art;
          const result = boundaryAPI.apply(art, passes, boundaries, world, {
            time: t, captureSites: frame.captureBoundarySites
          });
          frame.boundaryCelsFrame?.(result.report);
          return { ...art, rgb: result.rgb };
        }
        function shotArt(art, passes) {
          if (captureCorrection) frame.shotCorrectionSurfaceFrame?.(
            correctionAPI.capture(art, passes, world, artProject()));
          if (!corrections) return art.rgb;
          const { edits, ...report } = correctionAPI.resolve(art, passes, corrections, world,
            { time:t, shotCorrectionFrame:frame.shotCorrectionFrame, project:artProject(),
              shotCorrectionHits:frame.shotCorrectionHits });
          frame.shotCorrectionsFrame?.(report);
          return correctionAPI.apply(art.rgb, edits);
        }
        if (finishShotArt && (nativeRows.length || protectedRows.length)) {
          let source = artPixelFinish.buffer;
          if (finishSceneArt) {
            correctionStage ??= target();
            correctionStage.resize(width, height);
            artPixelFinish.finish(owner, detail, correctionStage.framebuffer, width, height,
              (art, passes) => sceneArt(art, passes).rgb);
            source = correctionStage;
          }
          drawCels(source.framebuffer);
          artPixelFinish.finish(owner, null, output, width, height, shotArt, { source, depthRange:camera.depthRange });
        } else {
          artPixelFinish.finish(owner, detail, output, width, height, (art, passes) => {
            const resolved = sceneArt(art, passes);
            return finishShotArt ? shotArt(resolved, passes) : resolved.rgb;
          }, { depthRange:finishShotArt ? camera.depthRange : undefined });
          drawCels(output);
        }
      } else drawCels(output);
      } finally {
        profileEnd('render.draw');
      }
      gl.activeTexture(gl.TEXTURE0);
      lastWorld = worldIdentity;
      lastInstances = group;
      lastData = world.data;
      lastStaged = Boolean(portableStages);
      lastDiffuseRamps = Boolean(diffuseRamps);
      lastCount = world.count;
      lastOutput = output;
      lastDetail = detail;
      lastQualityKey = qualityKey;
      lastWater = waterScene;
      lastWaterTime = frame.time;
      if (!reflectionCapture) {
        frame[frameCamera]?.(camera);
        frame[inspectionDepth]?.(world, geometry.textures[1], camera);
        frame.sceneDepth?.(geometry.textures[1]);
      }
      return spriteCover;
    }

    function bindPortalAperture(mask, depth, fallback) {
      if (!mask) {
        textureUnit(4, fallback);
        return;
      }
      const { width, height, data } = mask;
      if (width > maxSize || height > maxSize) throw new RangeError('Portal aperture exceeds the WebGL texture size limit');
      gl.activeTexture(gl.TEXTURE4);
      const slot = portalApertures[depth] ??= { texture: resources.texture() };
      textureUnit(4, slot.texture);
      if (slot.mask === mask) return;
      const alignment = gl.getParameter(gl.UNPACK_ALIGNMENT);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, Uint8Array.from(data));
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, alignment);
      slot.mask = mask;
    }

    function present(world, frame, width, height, output, camera, entryPlane = zero, depth = 0,
      reflection = false, trailStart) {
      const portal = depth < portalLimit ? frame.portal : undefined, fade = depth === 0 ? frame.fade ?? 0 : 0;
      if (!portal && !fade) return render(world, frame, width, height, output, camera, entryPlane, undefined, reflection, trailStart);
      camera ??= makeCamera(world, frame, width, height);
      const opening = portal?.opening;
      const front = opening && planeInView(anchorPlane(opening.from), camera);
      const visible = front && (camera.ortho ? front[2] > 1e-7 : front[3] > 1e-6);
      if (!visible && !fade) return render(world, frame, width, height, output, camera, entryPlane, undefined, reflection, trailStart);
      if (width > maxSize || height > maxSize || width > viewportLimit[0] || height > viewportLimit[1])
        throw new RangeError('Ink Studio frame exceeds the WebGL viewport or texture size limit');
      if (!output) {
        if (gl.canvas.width !== width) gl.canvas.width = width;
        if (gl.canvas.height !== height) gl.canvas.height = height;
      }
      const buffers = reflection ? reflectedPortalTargets : portalTargets;
      const sourceBuffer = buffers.source ??= target();
      sourceBuffer.resize(width, height);
      let destinationBuffer;
      if (visible) {
        destinationBuffer = buffers.destinations[depth] ??= target();
        destinationBuffer.resize(width, height);
        buffers.mask ??= target();
        buffers.foreground ??= target(2);
        buffers.mask.resize(width, height);
        buffers.foreground.resize(width, height);
        const nextCamera = withCameraPose(camera, opening.camera(cameraPose(camera)), reflection);
        const { raw, outline, dither, scale, clean, lineClean, colored, tone, edges, water, time, skyTime, cameraTime,
          stepAnimation, artDirection, renderStages, strictContract, environment, colorClusters, boundaryCels,
          stableTransparency, resetTransparency, stableDetail, stable, ditherSpace, engraving, engravingLight, screenPrint, brushwork,
          passQuality, silhouetteProtection, jointPriority, scalePreviews } = frame;
        const expand = portalReconstructionInstances[depth] ??= createExpandedInstances();
        const destination = reconstructFrame(portal.destination, { raw, outline, dither, scale, clean, lineClean, colored, tone,
          edges, water, time, skyTime, cameraTime, stepAnimation, artDirection, renderStages, strictContract,
          environment, colorClusters, boundaryCels, stableTransparency, resetTransparency, stableDetail, stable,ditherSpace,
          engraving,engravingLight,screenPrint,brushwork,passQuality,
          silhouetteProtection, jointPriority, scalePreviews, atmosphere: frame.atmosphere, coverageAware: frame.coverageAware,
          reflections: frame.reflections, ...portal.destinationFrame,
          ...(reflection && { water: false, reflections: false, [hybridReflection]: frame[hybridReflection] }),
          curveMode: portal.destinationFrame?.curveMode ?? frame.curveMode,
          curveSplats: portal.destinationFrame?.curveSplats ?? frame.curveSplats,
          curveSubdivision: portal.destinationFrame?.curveSubdivision ?? frame.curveSubdivision,
          curveLod: portal.destinationFrame?.curveLod ?? frame.curveLod,
          hybridDepthFrame: frame.hybridDepthFrame, damp: false, [portalDepth]: depth + 1 }, expand);
        // Resolve the deeper view before reusing the source and coverage targets.
        present(destination.world, destination.frame, width, height, destinationBuffer.framebuffer,
          nextCamera, anchorPlane(opening.to), depth + 1, reflection);
      }
      const cover = visible ? { buffer: buffers.mask, foreground: buffers.foreground, plane: front } : undefined;
      const spriteCover = render(world, visible ? { ...frame, damp: false } : frame, width, height,
        sourceBuffer.framebuffer, camera, entryPlane, cover, reflection, trailStart);
      const env = cover?.environment, key = +!!env?.media + 2 * !!env?.lit;
      if (!portalPrograms.has(key)) portalPrograms.set(key, program(portalComposite(env?.media, env?.lit)));
      const portalProgram = portalPrograms.get(key);
      const source = sourceBuffer.textures[0], mask = visible ? opening.mask : undefined;
      textureUnit(0, source);
      textureUnit(1, destinationBuffer?.textures[0] ?? source);
      textureUnit(2, visible ? buffers.mask.textures[0] : source);
      textureUnit(5, visible ? buffers.foreground.textures[0] : source);
      textureUnit(3, spriteCover || source);
      bindPortalAperture(mask, depth, source);
      fullscreen(portalProgram, output, width, height, { ...env?.uniforms, u_source: 0, u_destination: 1,
        u_cover: 2, u_foreground: 5, u_spriteCover: 3, u_hasSpriteCover: +!!spriteCover,
        u_aperture: 4, u_painted: +!!mask, u_entryPlane: entryPlane,
        u_opening: visible ? (opening.shape === 'ellipse' ? 2 : 1) : 0, u_size: [width, height], u_fade: fade,
        ...(visible ? { u_origin: opening.from.origin, u_right: opening.from.right, u_up: opening.from.up,
          u_normal: opening.from.normal, u_half: [opening.halfWidth, opening.halfHeight],
          u_eye: camera.eye, u_portalView: camera.view, u_far: camera.clipFar,
          u_settings: [camera.tangent * camera.aspect, camera.tangent, +camera.ortho] } : {}) });
      gl.activeTexture(gl.TEXTURE0);
    }
    const viewportLimit = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    let composite;
    function presentMixed(world, frame, width, height, output) {
      const definition = frame.composite ?? world.look?.composite;
      if (definition === undefined || definition === false) return present(world, frame, width, height, output);
      const api = toolkit.KIT?.frameComposite;
      if (!api) throw new Error('Mixed-resolution frames need the Ink Studio KIT');
      const plan = api.prepare(definition, width, height, world.look?.pixelSize ?? 1);
      if ([plan, plan.world].some(({ w, h }) => w > Math.min(maxSize, viewportLimit[0]) ||
          h > Math.min(maxSize, viewportLimit[1])) || plan.layers.some(({ w, h }) => w > maxSize || h > maxSize))
        throw new RangeError('Composite frame exceeds the WebGL viewport or texture size limit');
      const time = frame.interfaceTime ?? frame.time ?? world.lookSnapshot?.time ?? 0;
      let camera, guide;
      const drawFrame = { ...frame,
        ...(plan.needsCamera && captureFrameCamera(frame, view => { camera = view; })),
        ...(plan.needsDepth && { [graphOwner]: Object.assign((scene, owner, depth, view) => {
          guide = { texture:depth, range:view.depthRange };
          frame[graphOwner]?.(scene, owner, frame[graphOwner].depth ? depth : undefined, view);
        }, { depth:true }) }) };
      const readLayers = () => {
        let index = 0;
        return api.layers(plan, world, time, camera, gl, frame.time, (spec, options) => {
          const pass = mixedLighting[index++] ??= createPixelLightingPass(gl, toolkit.KIT.pixelLighting, resources);
          return pass.draw(spec, options);
        });
      };
      const layers = plan.needsCamera || plan.layers.some(layer => layer.lit) ? readLayers : readLayers();
      composite ??= createFrameComposite(gl, { program, resources, target, textureUnit, fullscreen });
      composite(world, drawFrame, plan, layers, output, present, plan.needsDepth ? () => guide : undefined);
    }
    let gridRenderer;
    function presentGrid(world, frame, width, height, output) {
      const definition = frame.renderGrid ?? world.look?.renderGrid;
      if (definition === undefined || definition === false) return presentGraph(world, frame, width, height, output);
      const api = toolkit.KIT?.renderGrid;
      if (!api) throw new Error('Tessellated grids need the Ink Studio KIT');
      // Immutable prepared plans are recommended for a host's animation loop.
      const plan = api.prepare(definition);
      api.dimensions(plan, width, height);
      if (width > Math.min(maxSize, viewportLimit[0]) || height > Math.min(maxSize, viewportLimit[1]))
        throw new RangeError('Render grid exceeds the WebGL viewport or texture size limit');
      gridRenderer ??= createRenderGrid(gl, { api, program, target, textureUnit, fullscreen });
      gridRenderer(world, frame, plan, width, height, output, presentGraph);
    }
    const mixedLighting = [];
    let graphLighting, renderGraph;
    function presentGraph(world, frame, width, height, output) {
      const definition = frame.renderGraph ?? world.look?.renderGraph;
      const capture = frame.renderGraphCapture;
      if ((definition === false || definition === undefined) && capture === undefined) {
        renderGraph?.reset();
        return presentMixed(world, frame, width, height, output);
      }
      const api = toolkit.KIT?.renderGraph;
      if (!api) throw new Error('Render graphs need the Ink Studio KIT');
      const plan = api.prepare(definition, capture);
      if (!plan || !plan.passes.length && !plan.captures.size) {
        renderGraph?.reset();
        return presentMixed(world, frame, width, height, output);
      }
      if (width > Math.min(maxSize, viewportLimit[0]) || height > Math.min(maxSize, viewportLimit[1]))
        throw new RangeError('Render graph exceeds the WebGL viewport or texture size limit');
      renderGraph ??= createRenderGraph(gl, { api, program, resources, target, textureUnit, fullscreen, maxSize,
        drawLighting(spec, options) {
          graphLighting ??= createPixelLightingPass(gl, toolkit.KIT.pixelLighting, resources);
          return graphLighting.draw(spec, options);
        }
      });
      renderGraph(world, frame, plan, width, height, output, presentMixed);
    }
    let inspection;
    function presentFrame(world, frame, width, height, output) {
      frame = contract?.options(world, frame, toolkit.KIT.timeDomains?.frame) ??
        { ...frame, time: frame.time ?? frame.t };
      const source = frame.renderHistoryKey ?? world;
      ({ world, frame } = reconstructFrame(world, frame, reconstructionInstances));
      if (source !== world) frame = { ...frame, renderHistoryKey: source };
      const presentation = toolkit.KIT?.presentationTimeline?.sample(world, frame.interfaceTime ?? frame.time ?? world.lookSnapshot?.time ?? 0, frame);
      if (presentation) frame = { ...frame, ...presentation };
      if (frame.onCompatibility) {
        const mode = frame.gaussianColor ?? world.gaussianHarmonics?.colorMode ?? 'baked';
        const raw = mode === 'baked' ? frame.raw : mode === 'rgb';
        frame.onCompatibility(contract.review(world, { ...frame, raw }));
      }
      const definition = frame.inspection ?? world.look?.inspection;
      if (definition === undefined || definition === false) return presentGrid(world, frame, width, height, output);
      const api = toolkit.KIT?.inspection;
      if (!api) throw new Error('Target inspection needs the Ink Studio KIT');
      const settings = api.prepare(definition);
      if (!settings.targets.length) return presentGrid(world, frame, width, height, output);
      inspection ??= createInspection(gl, { api, program, resources, target, textureUnit, fullscreen, maxSize, viewportLimit });
      inspection(world, frame, settings, width, height, output, presentGrid);
    }
    function readPages(pages) {
      if (!pages?.length) return Promise.resolve(new Map());
      const pageWords = 512 * 8;
      const pageBytes = pageWords * 4;
      const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
      const prevPack = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
      const fbo = gl.createFramebuffer();
      const pbo = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, pages.length * pageBytes, gl.STREAM_READ);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, data.texture, 0);
      gl.readBuffer(gl.COLOR_ATTACHMENT0);
      for (let i = 0; i < pages.length; i++) {
        gl.readPixels(0, pages[i], 1024, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, i * pageBytes);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, prevPack);
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          gl.deleteSync(sync);
          gl.deleteBuffer(pbo);
          gl.deleteFramebuffer(fbo);
        };
        const poll = () => {
          if (gl.isContextLost()) { cleanup(); reject(new Error('WebGL context lost')); return; }
          if (gl.getSyncParameter(sync, gl.SYNC_STATUS) === gl.SIGNALED) {
            const all = new Uint32Array(pages.length * pageWords);
            const curPack = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
            gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, all);
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, curPack);
            cleanup();
            const out = new Map();
            for (let i = 0; i < pages.length; i++) {
              out.set(pages[i], all.slice(i * pageWords, (i + 1) * pageWords));
            }
            resolve(out);
            return;
          }
          requestAnimationFrame(poll);
        };
        requestAnimationFrame(poll);
      });
    }

    return { render: presentFrame, readPages, precompile(options) { pipeline.precompile(options); }, get visibleSplats() { return sort.visibleCount; }, dispose() {
      for (const pipeline of surfacePipelines) pipeline?.dispose();
      for (const pipeline of brickPipelines.values()) pipeline.dispose();
      depthMeshPass?.dispose();
      spriteReconstructionPipeline?.dispose();
      for (const preview of previewPipelines) preview?.dispose();
      emitterSurfacePipeline?.dispose();
      pipeline.dispose();
      resources.dispose();
    } };
  } catch (error) {
    pipeline?.dispose();
    resources.dispose();
    throw error;
  }
}

export function createRenderer(canvas, { toolkit, specialize = true, reuseOrder = true, resolve = 'auto', surfaceAccum = false, surfaceBuffer = false, surfaceProjectionCapacity = 0, pointWarp, profile, contextAttributes, input } = {}) {
  if (typeof canvas?.getContext !== 'function')
    throw new TypeError('Ink Studio needs a canvas or OffscreenCanvas');
  if (typeof toolkit?.PixelLook?.glsl !== 'string')
    throw new TypeError('Pass the Ink Studio toolkit, including PixelLook, to createRenderer');
  if (resolve !== 'auto' && resolve !== 'simple')
    throw new RangeError("Ink Studio WebGL resolve must be 'auto' or 'simple'");
  const gl = canvas.getContext('webgl2', {
    ...contextAttributes, alpha: false, antialias: false, depth: false, stencil: false
  });
  if (!gl) throw new Error('Ink Studio GPU rendering requires WebGL 2');
  const backendOptions = { specialize, reuseOrder, simpleOnly: resolve === 'simple', surfaceAccum: Boolean(surfaceAccum), surfaceBuffer: Boolean(surfaceBuffer), surfaceProjectionCapacity, pointWarp, profile };
  let backend = createBackend(gl, toolkit, backendOptions);
  let controls;
  if(input!==undefined&&input!==false) {
    try { controls=createViewerInput(canvas,{...input,toolkit}); }
    catch(error){ backend.dispose();throw error; }
  }
  let disposed = false, picking, streamAssemblies = new WeakMap();
  const pickInstances = createExpandedInstances();
  const lose = event => {
    event.preventDefault();
    // The restored context cannot delete or reuse the old resources.
    backend = null;
  };
  canvas.addEventListener?.('webglcontextlost', lose);
  function validateWorld(world, frame) {
    const isPacked = world?.data instanceof Uint32Array;
    const isPageBacked = typeof world?.readPage === 'function';
    const stride = isPacked ? 8 : 16;
    if ((!(world?.data instanceof Float32Array) && !(surfaceBuffer && isPacked)) || !Number.isSafeInteger(world.count) ||
        world.count < 0 || (!isPageBacked && world.count * stride > world.data.length) || !world.pal?.length)
      throw new TypeError('Render expects a world with packed splats, a count, and a palette');
    if (world.fine && world.fine.length < world.count * 12 || world.pix && world.pix.length < world.count * 8)
      throw new RangeError('Ink Studio material data is shorter than the splat count');
    if (world.materialPixelStyles != null && (!(world.materialPixelStyles instanceof Float32Array) ||
        world.materialPixelStyles.length < world.count * 4))
      throw new RangeError('Ink Studio material pixel styles must cover the splat count');
    if (world.opticalSplats != null && (!(world.opticalSplats instanceof Float32Array) ||
        world.opticalSplats.length !== world.count * 12))
      throw new RangeError('Ink Studio optical materials must match the splat count');
    if (frame.opaque !== undefined && typeof frame.opaque !== 'boolean')
      throw new TypeError('opaque must be a boolean');
    if (frame.opaqueReport !== undefined && typeof frame.opaqueReport !== 'function')
      throw new TypeError('opaqueReport must be a function');
    const plan = frame.instances === undefined ? null : instancePlan(frame.instances);
    if (plan) validateSize(world.count,plan);
    const logicalCount = world.count + (plan?.count ?? 0);
    if (frame.order !== undefined &&
        (!(frame.order instanceof Int32Array) || frame.order.length !== logicalCount ||
         frame.order.some(index => index < 0 || index >= logicalCount)))
      throw new TypeError('Draw order must contain valid Int32 splat indices');
    for (const [key, perRow] of [['changedRows', 512], ['dynamicChangedRows', 512], ['changedFineRows', 512], ['changedPatternRows', 1024]]) {
      const rows = frame[key];
      if (rows !== undefined && (!Array.isArray(rows) || rows.some(row =>
        !Number.isInteger(row) || row < 0 || row >= Math.max(1, Math.ceil(world.count / perRow)))))
        throw new RangeError(key + ' must contain valid ' + perRow + '-splat row indices');
    }
    if (![frame.time ?? frame.t ?? 0, frame.bornAt ?? 0, frame.scale ?? 1, frame.dither ?? 0.35].every(Number.isFinite))
      throw new RangeError('Ink Studio frame parameters must be finite');
  }
  const api = {
    ...(controls&&{input:controls}),
    get visibleSplats() { return backend?.visibleSplats ?? 0; },
    readPages: pages => backend?.readPages ? backend.readPages(pages) : Promise.resolve(new Map()),
    describeFrame(world, frame = {}) {
      const contract = toolkit.KIT?.renderContract;
      if (!contract) throw new Error('Frame descriptions need the Ink Studio KIT');
      return contract.describe(world, { ...frame, width: frame.width ?? frame.w ?? frame.target?.width ?? canvas.width,
        height: frame.height ?? frame.h ?? frame.target?.height ?? canvas.height }, toolkit.KIT.timeDomains?.frame);
    },
    cameraPose(world, frame = {}) {
      return cameraPose(makeCamera(world, frame, frame.width ?? frame.w ?? frame.target?.width ?? canvas.width,
        frame.height ?? frame.h ?? frame.target?.height ?? canvas.height));
    },
    renderStream(stream, cameraWorld, { place, portals = [], selected, assemble, ...frame } = {}) {
      if (disposed) throw new Error('The Ink Studio renderer has been disposed');
      if (typeof stream?.advance !== 'function' || typeof assemble !== 'function')
        throw new TypeError('Stream rendering needs a scene stream and a world assembler');
      const width = frame.width ?? frame.w ?? frame.target?.width ?? canvas.width;
      const height = frame.height ?? frame.h ?? frame.target?.height ?? canvas.height;
      const { snapshot, camera } = captureStreamingCamera(cameraWorld, frame, width, height);
      const scene = stream.advance({ place, camera, portals, selected, portalLimit: 1 });
      const previous = streamAssemblies.get(stream), current = new Map();
      function worldFor({ id, place, entries }) {
        const saved = previous?.assemble === assemble && previous.worlds.get(id);
        const same = saved?.place === place && entries.length === saved.entries.length &&
          entries.every((row, i) => {
            const old = saved.entries[i];
            return old.key === row.key && old.revision === row.revision && old.value === row.value;
          });
        const world = same ? saved.world : assemble(place, entries);
        if (world?.count > entries.reduce((sum, row) => sum + row.splats, 0))
          throw new RangeError('Assembled scene exceeds its packed splat budget');
        current.set(id, { place, entries, world });
        return world;
      }
      const world = worldFor(scene.views[0]), next = scene.views[1];
      const portal = next?.entries.length ? { opening: next.opening, destination: worldFor(next) } : undefined;
      api.render(world, { ...frame, cameraSnapshot: snapshot, portal });
      streamAssemblies.set(stream, { assemble, worlds: current });
      return { world, portal, scene };
    },
    precompile(options) {
      if (disposed) throw new Error('The Ink Studio renderer has been disposed');
      if (gl.isContextLost()) throw new Error('The Ink Studio WebGL context is lost');
      backend ??= createBackend(gl, toolkit, backendOptions);
      backend.precompile(options);
    },
    render(world, frame = {}) {
      if (disposed) throw new Error('The Ink Studio renderer has been disposed');
      if (gl.isContextLost()) throw new Error('The Ink Studio WebGL context is lost');
      validateWorld(world, frame);
      if (frame.onCompatibility !== undefined && (typeof frame.onCompatibility !== 'function' || !toolkit.KIT?.renderContract))
        throw new TypeError('Frame review needs an onCompatibility callback and the Ink Studio KIT');
      let portal = frame.portal, portalWorld = world;
      for (let depth = 0; portal && depth < portalLimit; depth++) {
        const { source, destination, opening, destinationFrame = {} } = portal;
        if ((source && source !== portalWorld) || typeof opening?.camera !== 'function' || !opening.from || !opening.to)
          throw new TypeError('Expected an oriented portal view for the rendered world');
        validateWorld(destination, destinationFrame);
        portalWorld = destination;
        portal = destinationFrame.portal;
      }
      if (frame.fade !== undefined && (!Number.isFinite(frame.fade) || frame.fade < 0 || frame.fade > 1))
        throw new RangeError('Scene fade opacity must be in [0, 1]');
      const target = Array.isArray(frame.target) || ArrayBuffer.isView(frame.target) ? undefined : frame.target;
      const width = frame.width ?? frame.w ?? target?.width ?? canvas.width;
      const height = frame.height ?? frame.h ?? target?.height ?? canvas.height;
      const output = target?.framebuffer ?? null;
      if (target && (width !== target.width || height !== target.height || !output || !gl.isFramebuffer(output)))
        throw new TypeError('Draw target must match the frame size and use the renderer WebGL context');
      if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1)
        throw new RangeError('Ink Studio frame width and height must be positive integers');
      backend ??= createBackend(gl, toolkit, backendOptions);
      let captures, effectPixel;
      const settings = frame.renderGraphCapture === undefined && frame.effectPixel === undefined ? frame : {
        ...frame,
        ...(frame.renderGraphCapture !== undefined && { [graphCapture]: value => { captures = value; } }),
        ...(frame.effectPixel !== undefined && { [graphEffectPixel]: value => { effectPixel = value; } })
      };
      backend.render(world, settings, width, height, output);
      if (picking?.world === world && (frame.changedRows?.length !== 0 || world.anim?.bones?.length)) picking = undefined;
      return frame.effectPixel === undefined ? captures : { effectPixel, ...(captures && { passes: captures }) };
    },
    inspectEffectPixel(world, at, frame = {}) {
      const result = api.render(world, { ...frame, inspection: false, renderGrid: false, effectPixel: at });
      if (!result.effectPixel?.passes.length) throw new RangeError('Effect inspection needs a visible material-response render graph');
      return result.effectPixel;
    },
    captureTurntable(world, options) {
      if (disposed) throw new Error('The Ink Studio renderer has been disposed');
      if (gl.isContextLost()) throw new Error('The Ink Studio WebGL context is lost');
      return captureGaussianTurntable(gl, api.render, world, options);
    },
    pick(world, ray, frame = {}) {
      if (disposed) throw new Error('The Ink Studio renderer has been disposed');
      validateWorld(world,frame);
      const create = toolkit.KIT?.procedural?.contributions?.create;
      if (!create) throw new Error('Contribution picking needs the Ink Studio KIT');
      const viewPoses = toolkit.KIT?.viewPoses;
      if (frame.viewPoses!==false && viewPoses?.forWorld(world)?.active) {
        const camera = makeCamera(world,frame,frame.width ?? frame.target?.width ?? canvas.width,
          frame.height ?? frame.target?.height ?? canvas.height);
        world = viewPoses.frame(world,{...cameraPose(camera),ortho:camera.ortho});
      }
      const group = frame.instances, revision = group && instancePlan(group).revision;
      const time = frame.time ?? frame.t ?? world.lookSnapshot?.time ?? 0;
      const withdrawal = frame.sampleWithdrawal ?? world.sampleWithdrawal ?? 0;
      const splatCoverage = frame.splatCoverage ?? world.look?.splatCoverage;
      const materialStyles = world.materialPixelStyles;
      const footprintEnabled=(frame.splatFootprints??world.look?.splatFootprints)!==false;
      const marks = world.dataMarks?.snapshot();
      const definition = frame.reconstruction ?? world.look?.reconstruction;
      const reconstruction = definition === undefined || definition === false ? undefined : JSON.stringify(definition);
      if (picking?.world !== world || picking.data !== world.data || picking.count !== world.count || picking.opticalSplats !== world.opticalSplats ||
          picking.group !== group || picking.revision !== revision || picking.withdrawal !== withdrawal ||
          picking.footprintEnabled !== footprintEnabled || picking.footprints !== world.splatFootprints || picking.splatCoverage !== splatCoverage || picking.materialStyles !== materialStyles || picking.marks !== marks ||
          picking.reconstruction !== reconstruction || picking.time !== time &&
            (reconstruction !== undefined || world.moving?.length || world.grow || world.anim?.bones)) {
        let posed = group ? pickInstances(world, group, frame.changedRows).world : world;
        if (reconstruction !== undefined) posed = reconstruct(toolkit, posed, frame, definition);
        const picker = create(posed, { time, sampleWithdrawal: withdrawal, splatCoverage, cutaway:false, splatFootprints:footprintEnabled });
        picking = { world, data: world.data, count: world.count, opticalSplats: world.opticalSplats,
          group, revision, time, withdrawal, reconstruction, splatCoverage, materialStyles, marks, footprints:world.splatFootprints, footprintEnabled, picker };
      }
      const section = toolkit.KIT.cutaway?.prepare(ray?.cutaway ?? frame.cutaway ?? world.look?.cutaway);
      let camera = ray?.camera;
      if (section?.range && !camera) {
        const view = makeCamera(world,frame,frame.width ?? frame.target?.width ?? canvas.width,
          frame.height ?? frame.target?.height ?? canvas.height);
        camera = { ...cameraPose(view),setback:view.setback };
      }
      let footprintView=ray?.footprintView;
      if(footprintEnabled&&!footprintView&&(world.splatFootprints||group&&instancePlan(group).hasSplatFootprints)){
        const width=frame.width??frame.target?.width??canvas.width,height=frame.height??frame.target?.height??canvas.height;
        footprintView={...makeCamera(world,frame,width,height),width,height,variance:frame.raw?.3:.15,snap:!frame.raw&&!frame.colored};
      }
      const spriteLOD=toolkit.KIT?.sprite?.reconstruction;
      const pickFrame={water:frame.water!==false,...ray,meshes:frame.meshes!==false&&ray?.meshes!==false,
        brickMeshes:frame.brickMeshes!==false&&ray?.brickMeshes!==false,cutaway:section,camera,footprintView};
      if(world.reliefLOD!==undefined&&pickFrame.meshes){
        const width=frame.width??frame.target?.width??canvas.width,height=frame.height??frame.target?.height??canvas.height;
        const view=makeCamera(world,frame,width,height);
        pickFrame.additionalMeshes=toolkit.KIT.procedural.lod.relief.frame(world,frame,{
          view:view.view,width,height,focal:view.projection[5]*height*.5,ortho:view.ortho,
          near:view.clipNear,far:view.clipFar,setback:view.setback
        });
      }
      if(world.spriteReconstruction&&spriteLOD){
        const width=frame.width??frame.target?.width??canvas.width,height=frame.height??frame.target?.height??canvas.height;
        const view=makeCamera(world,frame,width,height);
        const {eye,back}=cameraPose(view);
        const plan=spriteLOD.resolve(world,{eye,back,ortho:view.ortho,focal:view.projection[5]*height*.5,
          setback:view.setback,time,mode:frame.spriteReconstruction,impostorBlend:frame.impostorBlend,protectedLOD:frame.protectedLOD});
        if(plan?.mask){
          const {projection,view:m}=view;
          const axial=([x,y,z])=>-(m[2]*x+m[6]*y+m[10]*z+m[14]);
          const pixelAt=([x,y,z])=>{
            const w=view.ortho?1:axial([x,y,z]);
            if(w<=0)return null;
            return [(m[0]*x+m[4]*y+m[8]*z+m[12])*projection[0]/w*width*.5+width*.5,
              (m[1]*x+m[5]*y+m[9]*z+m[13])*projection[5]/w*height*.5+height*.5];
          };
          const clip=point=>axial(point)>=view.clipNear&&(!section||
            toolkit.KIT.cutaway.margin(section,...point,axial(point)-view.setback)>=0);
          const accept=ray?.accept;
          pickFrame.accept=hit=>{
            const code=hit.kind==='mesh' ? plan.mask.meshCodes.get(hit.mesh) : plan.mask.codes[hit.index], pixel=code&&pixelAt(hit.point);
            return (!code||pixel&&spriteLOD.geometry(code,...pixel))&&(!accept||accept(hit));
          };
          pickFrame.extraHits=ray=>spriteLOD.hits(plan,{...ray,pixelAt,clip});
        }
      }
      return picking.picker.ray(pickFrame);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      streamAssemblies = new WeakMap();
      try { controls?.dispose(); }
      finally {
        backend?.dispose();
        canvas.removeEventListener?.('webglcontextlost', lose);
      }
    }
  };
  return api;
}
