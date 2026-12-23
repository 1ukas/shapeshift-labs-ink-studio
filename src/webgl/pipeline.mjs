import { createResources } from './resources.mjs';
import { LIGHT_GRID, MAX_CELL_LIGHTS, SHELL_VIS_VECTORS, splatShaderSources } from './shaders.mjs';

function plainVertex(source) {
  return source
    .replace('if (u_lampN > 0 &&', 'if (false &&')
    .replace('if (u_fineOn > 0.5 && plain', 'if (false && plain')
    .replace('if (i >= u_azn) break;', 'break;');
}

export function createSplatPipeline(gl, { ascii, specialize = true, sampleCoverage, coverageRules, stableDetail, cutaway, airflow, footprintGLSL, screenPrintGLSL, spriteReconstructionGLSL, pbrGLSL, surfaceProjectionCapacity = 0, surfaceBuffer: defaultSurfaceBuffer = false, pointWarp, profile } = {}) {
  const shaderSources = (ascii, coverage, options) => splatShaderSources(ascii, coverage, { ...options, pointWarp });
  const resources = createResources(gl, profile);
  try {
    const { vertex, fragment } = shaderSources(ascii, sampleCoverage, { coverageRules, stableDetail, airflow });
    const full = resources.program(vertex, fragment);
    const lightGridBytes = LIGHT_GRID[0] * LIGHT_GRID[1] * LIGHT_GRID[2] * MAX_CELL_LIGHTS;
    for (const [binding, bytes] of [[0, lightGridBytes], [1, SHELL_VIS_VECTORS * 16]]) {
      const buffer = resources.allocate('Buffer');
      gl.bindBuffer(gl.UNIFORM_BUFFER, buffer);
      gl.bufferData(gl.UNIFORM_BUFFER, bytes, gl.STATIC_DRAW);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, binding, buffer);
    }
    gl.bindBuffer(gl.UNIFORM_BUFFER, null);
    const variants = new Map();
    const surfacePairs = new Map();
    let opaque, plain, plainUnavailable = false, subset, shared, projection;
    let surfaceQuadProgram, surfaceQuadBufferProgram, surfaceProjectUnavailable = false, surfaceProjection;
    let disposed = false;
    const ORDER_BYTES = 256 << 10, SPAN_BYTES = 64 << 10;
    let orderCapacity = ORDER_BYTES, orderCount = 0, hasReferences = false;
    let transparentCapacity = ORDER_BYTES, transparentCount = 0, transparentReferences = false;
    let staticSpans = new Int32Array(0), gpuCullActive = false;
    const vao = resources.allocate('VertexArray');
    gl.bindVertexArray(vao);
    const cornerBuffer = resources.allocate('Buffer');
    gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuffer);
    const corners = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);
    gl.bufferData(gl.ARRAY_BUFFER, corners, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const orderBuffer = resources.allocate('Buffer');
    gl.bindBuffer(gl.ARRAY_BUFFER, orderBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, ORDER_BYTES, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribIPointer(1, 1, gl.INT, 0, 0);
    gl.vertexAttribDivisor(1, 1);
    const spanVao = resources.allocate('VertexArray');
    gl.bindVertexArray(spanVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const spanIndexBuffer = resources.allocate('Buffer');
    gl.bindBuffer(gl.ARRAY_BUFFER, spanIndexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Int32Array(4), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribIPointer(1, 1, gl.INT, 0, 0);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribIPointer(2, 1, gl.INT, 0, 0);
    const transparentVao = resources.allocate('VertexArray');
    const transparentBuffer = resources.allocate('Buffer');
    gl.bindVertexArray(transparentVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, transparentBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, ORDER_BYTES, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribIPointer(1, 1, gl.INT, 0, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    function check() {
      if (disposed) throw new Error('The Ink Studio splat pipeline has been disposed');
    }
    const feedback = ['highBounds', 'highConic', 'nativeBounds', 'nativeConic', 'contourColor', 'contourDepth', 'contourStyle'];
    const packetBytes = feedback.length * 16;
    const surfaceFeedback = ['sfBounds', 'sfConic', 'sfColor', 'sfPlane', 'sfAxial', 'sfMeta'];
    const surfacePacketBytes = surfaceFeedback.length * 16;
    const SURFACE_BATCH_SIZE = 64;
    let spanBatch = new Int32Array(0);

    function spansUnchanged(projection, upload) {
      if (projection.uploadedSpanLen !== upload.length) return false;
      const uploaded = projection.uploadedSpans;
      for (let i = 0; i < upload.length; i++) if (uploaded[i] !== upload[i]) return false;
      return true;
    }

    function uploadSpanBatch(upload) {
      const projection = surfaceProjection;
      if (spansUnchanged(projection, upload)) return;
      if (upload.byteLength > projection.uploadedSpans.byteLength) {
        projection.uploadedSpans = new Int32Array(Math.max(upload.byteLength, projection.uploadedSpans.byteLength * 2) >> 2);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, projection.spanBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, projection.uploadedSpans.byteLength, gl.DYNAMIC_DRAW);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, upload);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      projection.uploadedSpans.set(upload);
      projection.uploadedSpanLen = upload.length;
    }

    function createContourProjection() {
      const transform = resources.allocate('TransformFeedback');
      const buffer = resources.allocate('Buffer');
      const source = resources.allocate('VertexArray');
      const raster = resources.allocate('VertexArray');
      gl.bindVertexArray(source);
      gl.bindBuffer(gl.ARRAY_BUFFER, orderBuffer);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribIPointer(1, 1, gl.INT, 0, 0);
      gl.bindVertexArray(raster);
      gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuffer);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, orderBuffer);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribIPointer(1, 1, gl.INT, 0, 0);
      gl.vertexAttribDivisor(1, 1);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      for (let i = 0; i < feedback.length; i++) {
        gl.enableVertexAttribArray(i + 2);
        gl.vertexAttribPointer(i + 2, 4, gl.FLOAT, false, packetBytes, i * 16);
        gl.vertexAttribDivisor(i + 2, 1);
      }
      return { transform, buffer, source, raster, capacity: 0 };
    }

    function createSurfaceProjection(initialCapacity = 0) {
      const transform = resources.allocate('TransformFeedback');
      const buffer = resources.allocate('Buffer');
      const spanBuffer = resources.allocate('Buffer');
      const source = resources.allocate('VertexArray');
      const raster = resources.allocate('VertexArray');
      if (initialCapacity > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, initialCapacity * surfacePacketBytes, gl.DYNAMIC_COPY);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, spanBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, SPAN_BYTES, gl.DYNAMIC_DRAW);
      gl.bindVertexArray(source);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribIPointer(0, 2, gl.INT, 0, 0);
      gl.vertexAttribDivisor(0, 1);
      gl.bindVertexArray(raster);
      gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuffer);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      for (let i = 0; i < surfaceFeedback.length; i++) {
        gl.enableVertexAttribArray(i + 1);
        gl.vertexAttribPointer(i + 1, 4, gl.FLOAT, false, surfacePacketBytes, i * 16);
        gl.vertexAttribDivisor(i + 1, 1);
      }
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      return { transform, buffer, spanBuffer, uploadedSpans: new Int32Array(SPAN_BYTES >> 2), uploadedSpanLen: -1, source, raster, capacity: initialCapacity, count: 0 };
    }

    function variantSpec(features) {
      const footprints = Boolean(features.footprints), engraving = Boolean(features.engraving);
      const water = Boolean(features.water), portal = Boolean(features.portal);
      const airPockets = Boolean(features.airPockets), layered = Boolean(features.layered), atlas = Boolean(features.atlas);
      const instances = Boolean(features.instances);
      const contributions = Boolean(features.contributions), masked = Boolean(features.masked), textured = Boolean(features.textured);
      const layeredGlass = Boolean(features.layeredGlass), materialStyles = Boolean(features.materialStyles);
      const environment = Boolean(features.environment), emitterFog = Boolean(features.emitterFog);
      const relighting = Boolean(features.relighting), optical = Boolean(features.optical);
      const rebirth = !specialize || features.rebirth !== false;
      const bones = !specialize || features.bones !== false;
      const fine = !specialize || features.fine !== false;
      const surfaceBuffer = Boolean(features.surfaceBuffer);
      const lamps = true;
      const key = +airPockets + 2 * layered + 4 * atlas + 8 * water + 16 * portal + 32 * instances +
        64 * contributions + 128 * masked + 256 * textured + 512 * layeredGlass + 1024 * materialStyles +
        2048 * environment + 4096 * relighting + 8192 * optical + 16384 * Boolean(features.cutaway) + 32768 * emitterFog + 65536 * footprints + 131072 * engraving + 262144 * Boolean(features.spriteReconstruction) + 524288 * Boolean(features.facingColors) +
        1048576 * ((features.gaussianDegree ?? -1) + 1) + 8388608 * Boolean(features.splatPaint) + 16777216 * Boolean(features.gaussianProxy) + 33554432 * Boolean(features.coverageVote) + 67108864 * Boolean(features.gaussianMaterials) + 134217728 * Boolean(features.surfaceOrder) + 268435456 * Boolean(features.depthMeshProxy) + 536870912 * Boolean(features.marks) + 1073741824 * Boolean(features.coverageFilter) + 2147483648 * Boolean(features.gaussianFilter) + 4294967296 * Boolean(features.pbr) +
        8589934592 * Boolean(features.pbrSpecularSampling) + 17179869184 * Boolean(features.pbrBands) + 34359738368 * Boolean(features.surfaceDepth) +
        68719476736 * rebirth + 137438953472 * bones + 274877906944 * fine + 549755813888 * surfaceBuffer;
      const source = () => shaderSources(ascii, sampleCoverage, {
        water, airPockets, layered, atlas, portal, instances,
        pbr: features.pbr ? (features.pbrSpecularSampling ? '#define INK_PBR_FOOTPRINT\n' : '') +
          (features.pbrBands ? '#define INK_PBR_BANDS\n' : '') + pbrGLSL : undefined,
        contributions, masked, textured, layeredGlass, coverageRules, materialStyles, environment, emitterFog, relighting, optical, stableDetail, airflow, footprints, footprintGLSL, screenPrintGLSL, engraving, marks: features.marks, facingColors: features.facingColors, gaussianDegree: features.gaussianDegree, splatPaint: features.splatPaint, gaussianProxy: features.gaussianProxy, depthMeshProxy: features.depthMeshProxy, gaussianMaterials: features.gaussianMaterials, gaussianFilter: features.gaussianFilter, surfaceOrder: features.surfaceOrder, surfaceDepth: features.surfaceDepth, surfaceBuffer, coverageVote: features.coverageVote, coverageFilter: features.coverageFilter, spriteReconstruction: features.spriteReconstruction ? spriteReconstructionGLSL : undefined, cutaway: features.cutaway ? cutaway : undefined, rebirth, bones, fine, lamps
      });
      return { key, source };
    }

    if (surfaceProjectionCapacity > 0) surfaceProjection = createSurfaceProjection(surfaceProjectionCapacity);

    return {
      precompile({ variants: featureList = [], surface = [] } = {}) {
        check();
        const specs = [];
        const queuedVariants = new Set();
        for (const features of featureList) {
          const { key, source } = variantSpec(defaultSurfaceBuffer && features.surfaceBuffer === undefined ? { ...features, surfaceBuffer: true } : features);
          if (variants.has(key) || queuedVariants.has(key)) continue;
          queuedVariants.add(key);
          specs.push({ key, ...source() });
        }
        const compiled = resources.programs(specs);
        for (let i = 0; i < specs.length; i++) variants.set(specs[i].key, compiled[i]);
        if (surfaceProjectUnavailable || ascii) return;

        const projections = [];
        const queuedSurface = new Set();
        for (const features of surface) {
          const rebirth = !specialize || features?.rebirth !== false;
          const bones = !specialize || features?.bones !== false;
          const surfaceBuffer = Boolean(features?.surfaceBuffer ?? defaultSurfaceBuffer);
          const key = +rebirth + 2 * bones + 4 * surfaceBuffer;
          if (surfacePairs.has(key) || queuedSurface.has(key)) continue;
          queuedSurface.add(key);
          const shader = shaderSources(undefined, sampleCoverage, { coverageRules, stableDetail, airflow, surfaceDepth: true, surfaceBuffer, surfaceProject: true, rebirth, bones, fine: false, lamps: true });
          projections.push({ key, surfaceBuffer, ...shader, feedback: surfaceFeedback });
        }
        if (!projections.length) return;
        try {
          const needPlainQuad = !surfaceQuadProgram && projections.some(item => !item.surfaceBuffer);
          const needBufferQuad = !surfaceQuadBufferProgram && projections.some(item => item.surfaceBuffer);
          const extras = [];
          if (needPlainQuad) extras.push(shaderSources(undefined, sampleCoverage, { coverageRules, stableDetail, airflow, surfaceDepth: true, surfaceQuad: true }));
          if (needBufferQuad) extras.push(shaderSources(undefined, sampleCoverage, { coverageRules, stableDetail, airflow, surfaceDepth: true, surfaceBuffer: true, surfaceQuad: true }));
          const programs = resources.programs([...projections, ...extras]);
          let cursor = projections.length;
          if (needPlainQuad) surfaceQuadProgram = programs[cursor++];
          if (needBufferQuad) surfaceQuadBufferProgram = programs[cursor++];
          for (let i = 0; i < projections.length; i++) {
            surfacePairs.set(projections[i].key, { project: programs[i], quad: projections[i].surfaceBuffer ? surfaceQuadBufferProgram : surfaceQuadProgram });
          }
        } catch (error) {
          if (gl.isContextLost()) throw error;
          surfaceProjectUnavailable = true;
        }
      },
      // Hosts may supply their own VAO or draw order. All three flags must
      // explicitly be false before the shader can omit their work.
      programFor(features) {
        check();
        const hasVariant = Boolean(features?.water || features?.portal || features?.instances || features?.contributions ||
            features?.marks || features?.engraving || features?.footprints || features?.masked || features?.layeredGlass || features?.materialStyles || features?.environment || features?.relighting || features?.optical || features?.cutaway || features?.spriteReconstruction || features?.facingColors || features?.splatPaint || features?.depthMeshProxy || features?.gaussianProxy || features?.coverageVote || features?.coverageFilter || features?.gaussianMaterials || features?.surfaceOrder || features?.gaussianFilter || features?.pbr || features?.surfaceDepth || features?.gaussianDegree !== undefined);
        if (!hasVariant && features?.opaque && !ascii) {
          if (!opaque) {
            const shader = shaderSources(undefined, sampleCoverage, { coverageRules, stableDetail, airflow, opaque: true });
            opaque = resources.program(shader.vertex, shader.fragment);
            opaque.opaqueVAO = resources.allocate('VertexArray');
            gl.bindVertexArray(opaque.opaqueVAO);
            gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuffer);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
            gl.bindVertexArray(null);
            gl.bindBuffer(gl.ARRAY_BUFFER, null);
          }
          return opaque;
        }
        if (!hasVariant && features?.sharedContours && !ascii) {
          if (shared === undefined) {
            try {
              const shader = shaderSources(undefined, sampleCoverage, { coverageRules, stableDetail, airflow, sharedContours: true });
              shared = resources.program(shader.vertex, shader.fragment, feedback);
              shared.sharedContours = true;
            } catch (error) {
              if (gl.isContextLost()) throw error;
              shared = null;
            }
          }
          if (shared) return shared;
        }
        const specializeVariant = specialize && (features?.rebirth === false || features?.bones === false);
        if (hasVariant || specializeVariant) {
          const { key, source } = variantSpec(features);
          if (!variants.has(key)) {
            const shader = source();
            variants.set(key, resources.program(shader.vertex, shader.fragment));
          }
          return variants.get(key);
        }
        if (!specialize || plainUnavailable || features?.lamps !== false ||
            features.fine !== false || features.textZones !== false) return full;
        if (!plain) {
          try {
            plain = resources.program(plainVertex(vertex), fragment);
          } catch (error) {
            if (gl.isContextLost()) throw error;
            plainUnavailable = true;
            return full;
          }
        }
        return plain;
      },
      surfacePrograms(features) {
        check();
        if (surfaceProjectUnavailable || ascii) return null;
        const rebirth = !specialize || features?.rebirth !== false;
        const bones = !specialize || features?.bones !== false;
        const surfaceBuffer = Boolean(features?.surfaceBuffer);
        const key = +rebirth + 2 * bones + 4 * surfaceBuffer;
        let pair = surfacePairs.get(key);
        if (!pair) {
          try {
            let quad = surfaceBuffer ? surfaceQuadBufferProgram : surfaceQuadProgram;
            if (!quad) {
              const quadShader = shaderSources(undefined, sampleCoverage, { coverageRules, stableDetail, airflow, surfaceDepth: true, surfaceBuffer, surfaceQuad: true });
              quad = resources.program(quadShader.vertex, quadShader.fragment);
              if (surfaceBuffer) surfaceQuadBufferProgram = quad;
              else surfaceQuadProgram = quad;
            }
            const projShader = shaderSources(undefined, sampleCoverage, { coverageRules, stableDetail, airflow, surfaceDepth: true, surfaceBuffer, surfaceProject: true, rebirth, bones, fine: false, lamps: true });
            const project = resources.program(projShader.vertex, projShader.fragment, surfaceFeedback);
            pair = { project, quad };
            surfacePairs.set(key, pair);
          } catch (error) {
            if (gl.isContextLost()) throw error;
            surfaceProjectUnavailable = true;
            return null;
          }
        }
        return pair;
      },
      setOrder(indices, references = false) {
        check();
        if (!(indices instanceof Int32Array) || references && indices.length % 2)
          throw new TypeError('Draw order must be an Int32Array with the selected stride');
        gl.bindBuffer(gl.ARRAY_BUFFER, orderBuffer);
        if (indices.byteLength > orderCapacity) {
          gl.bufferData(gl.ARRAY_BUFFER, indices, gl.DYNAMIC_DRAW);
          orderCapacity = indices.byteLength;
        } else if (indices.length) {
          gl.bufferData(gl.ARRAY_BUFFER, orderCapacity, gl.DYNAMIC_DRAW);
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, indices);
        }
        if (references !== hasReferences) {
          gl.bindVertexArray(vao);
          gl.vertexAttribIPointer(1, 1, gl.INT, references ? 8 : 0, 0);
          if (references) {
            gl.enableVertexAttribArray(2);
            gl.vertexAttribIPointer(2, 1, gl.INT, 8, 4);
            gl.vertexAttribDivisor(2, 1);
          } else gl.disableVertexAttribArray(2);
          gl.bindVertexArray(null);
          hasReferences = references;
        }
        orderCount = indices.length / (references ? 2 : 1);
      },
      // The host sets the framebuffer, program uniforms, and blend state.
      draw(count = orderCount, geometry = vao) {
        check();
        if (!Number.isInteger(count) || count < 0 || (geometry === vao && count > orderCount))
          throw new RangeError('Invalid splat draw count');
        if (!count) return;
        gl.bindVertexArray(geometry);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
      },
      get count() { return orderCount; },
      setSpans(spans, active = false) {
        check();
        staticSpans = spans;
        gpuCullActive = Boolean(active);
      },
      drawSpans(baseSplatLocation) {
        check();
        const length = staticSpans.length;
        if (!length) return;
        gl.bindVertexArray(spanVao);
        for (let i = 0; i < length; i += 2) {
          gl.uniform1i(baseSplatLocation, staticSpans[i]);
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, staticSpans[i + 1]);
        }
      },
      get spanCount() { return staticSpans.length >> 1; },
      get gpuCull() { return gpuCullActive; },
      setTransparentOrder(indices, references = false) {
        check();
        if (!(indices instanceof Int32Array) || references && indices.length % 2)
          throw new TypeError('Draw order must be an Int32Array with the selected stride');
        transparentCount = indices.length / (references ? 2 : 1);
        if (!transparentCount) return;
        gl.bindBuffer(gl.ARRAY_BUFFER, transparentBuffer);
        if (indices.byteLength > transparentCapacity) {
          gl.bufferData(gl.ARRAY_BUFFER, indices, gl.DYNAMIC_DRAW);
          transparentCapacity = indices.byteLength;
        } else {
          gl.bufferData(gl.ARRAY_BUFFER, transparentCapacity, gl.DYNAMIC_DRAW);
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, indices);
        }
        if (references !== transparentReferences) {
          gl.bindVertexArray(transparentVao);
          gl.vertexAttribIPointer(1, 1, gl.INT, references ? 8 : 0, 0);
          if (references) {
            gl.enableVertexAttribArray(2);
            gl.vertexAttribIPointer(2, 1, gl.INT, 8, 4);
            gl.vertexAttribDivisor(2, 1);
          } else gl.disableVertexAttribArray(2);
          gl.bindVertexArray(null);
          transparentReferences = references;
        }
      },
      drawTransparent(count = transparentCount) {
        check();
        if (!count) return;
        gl.bindVertexArray(transparentVao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
      },
      get transparentCount() { return transparentCount; },
      projectContours() {
        check();
        if (hasReferences) throw new Error('Shared contour projection requires direct splat indices');
        if (!orderCount) return;
        projection ??= createContourProjection();
        if (projection.capacity < orderCount) {
          projection.capacity = orderCount;
          gl.bindBuffer(gl.ARRAY_BUFFER, projection.buffer);
          gl.bufferData(gl.ARRAY_BUFFER, orderCount * packetBytes, gl.DYNAMIC_COPY);
          gl.bindBuffer(gl.ARRAY_BUFFER, null);
        }
        gl.bindVertexArray(projection.source);
        gl.enable(gl.RASTERIZER_DISCARD);
        gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, projection.transform);
        gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, projection.buffer);
        gl.beginTransformFeedback(gl.POINTS);
        gl.drawArrays(gl.POINTS, 0, orderCount);
        gl.endTransformFeedback();
        gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
        gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
        gl.disable(gl.RASTERIZER_DISCARD);
      },
      drawProjectedContours() {
        check();
        if (!orderCount) return;
        if (!projection) throw new Error('Project the splats before drawing shared contours');
        gl.bindVertexArray(projection.raster);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, orderCount);
      },
      projectSurfaceSpans() {
        check();
        const length = staticSpans.length;
        let instanceCount = 0;
        for (let i = 1; i < length; i += 2) {
          const spanLen = staticSpans[i];
          if (spanLen > 0) instanceCount += Math.ceil(spanLen / SURFACE_BATCH_SIZE);
        }
        if (!instanceCount) {
          if (surfaceProjection) surfaceProjection.count = 0;
          return 0;
        }
        const batchLen = instanceCount * 2;
        if (spanBatch.length < batchLen) spanBatch = new Int32Array(Math.max(batchLen, spanBatch.length * 2));
        let cursor = 0;
        for (let i = 0; i < length; i += 2) {
          const start = staticSpans[i];
          const end = start + staticSpans[i + 1];
          for (let base = start; base < end; base += SURFACE_BATCH_SIZE) {
            spanBatch[cursor++] = base;
            spanBatch[cursor++] = Math.min(base + SURFACE_BATCH_SIZE, end);
          }
        }
        const total = instanceCount * SURFACE_BATCH_SIZE;
        surfaceProjection ??= createSurfaceProjection();
        if (surfaceProjection.capacity < total) {
          const next = Math.max(total, Math.ceil(surfaceProjection.capacity * 1.5));
          surfaceProjection.capacity = next;
          gl.bindBuffer(gl.ARRAY_BUFFER, surfaceProjection.buffer);
          gl.bufferData(gl.ARRAY_BUFFER, next * surfacePacketBytes, gl.DYNAMIC_COPY);
          gl.bindBuffer(gl.ARRAY_BUFFER, null);
        }
        uploadSpanBatch(spanBatch.subarray(0, batchLen));
        gl.bindVertexArray(surfaceProjection.source);
        gl.enable(gl.RASTERIZER_DISCARD);
        gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, surfaceProjection.transform);
        gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, surfaceProjection.buffer);
        gl.beginTransformFeedback(gl.POINTS);
        gl.drawArraysInstanced(gl.POINTS, 0, SURFACE_BATCH_SIZE, instanceCount);
        gl.endTransformFeedback();
        gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
        gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
        gl.disable(gl.RASTERIZER_DISCARD);
        surfaceProjection.count = total;
        return total;
      },
      drawProjectedSurface() {
        check();
        if (!surfaceProjection?.count) return;
        gl.bindVertexArray(surfaceProjection.raster);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, surfaceProjection.count);
      },
      drawSubset(indices) {
        check();
        if (!(indices instanceof Int32Array)) throw new TypeError('Subset order must be an Int32Array');
        if (!indices.length) return;
        if (!subset) {
          subset={vao:resources.allocate('VertexArray'),buffer:resources.allocate('Buffer')};
          gl.bindVertexArray(subset.vao);
          gl.bindBuffer(gl.ARRAY_BUFFER,cornerBuffer);
          gl.enableVertexAttribArray(0);
          gl.vertexAttribPointer(0,2,gl.FLOAT,false,0,0);
          gl.bindBuffer(gl.ARRAY_BUFFER,subset.buffer);
          gl.enableVertexAttribArray(1);
          gl.vertexAttribIPointer(1,1,gl.INT,0,0);
          gl.vertexAttribDivisor(1,1);
        }
        if (subset.indices !== indices) {
          gl.bindBuffer(gl.ARRAY_BUFFER,subset.buffer);
          gl.bufferData(gl.ARRAY_BUFFER,indices,gl.DYNAMIC_DRAW);
          subset.indices=indices;
        }
        gl.bindVertexArray(subset.vao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,4,indices.length);
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        resources.dispose();
      }
    };
  } catch (error) {
    resources.dispose();
    throw error;
  }
}
