export function createTargets(gl, resources) {
  const supportsHalfFloatFbo = Boolean(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
  let sortScratch = new Int32Array(64);
  const sortedRows = dirtyRows => {
    const len = dirtyRows.length;
    if (len > sortScratch.length) {
      let cap = sortScratch.length;
      while (cap < len) cap *= 2;
      sortScratch = new Int32Array(cap);
    }
    for (let i = 0; i < len; i++) sortScratch[i] = dirtyRows[i];
    const view = sortScratch.subarray(0, len);
    view.sort();
    return view;
  };
  const subImage = (row, rowCount, values, offset, width, integer) =>
    integer
      ? gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, width, rowCount, gl.RGBA_INTEGER, gl.UNSIGNED_INT, values, offset)
      : gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, width, rowCount, gl.RGBA, gl.FLOAT, values, offset);
  const textureUnit = (unit, texture) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
  };

  function target(colors = 1, { integer = false, floating = false, depth = false, halfColor = false, halfAll = false, formats, requireHalfFloat = false } = {}) {
    if (floating && !gl.getExtension('EXT_color_buffer_float'))
      throw new Error('Spatial dither needs WebGL floating-point render attachments');
    if (requireHalfFloat && (halfAll || halfColor || formats?.includes('rgba16f')) && !supportsHalfFloatFbo)
      throw new Error('Half-float render targets require EXT_color_buffer_float or EXT_color_buffer_half_float');
    if (formats?.includes('rgba16f') && !supportsHalfFloatFbo)
      throw new Error('Half-float render targets require EXT_color_buffer_float or EXT_color_buffer_half_float');
    if (formats?.includes('rgba32f') && !gl.getExtension('EXT_color_buffer_float'))
      throw new Error('Float render targets require EXT_color_buffer_float');
    const framebuffer = resources.allocate('Framebuffer');
    const textures = Array.from({ length: colors }, () => resources.texture());
    let depthBuffer = depth ? resources.allocate('Renderbuffer') : null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    const attachments = textures.map((texture, i) => {
      const attachment = gl.COLOR_ATTACHMENT0 + i;
      gl.framebufferTexture2D(gl.FRAMEBUFFER, attachment, gl.TEXTURE_2D, texture, 0);
      return attachment;
    });
    gl.drawBuffers(attachments);
    if (depthBuffer) {
      gl.bindRenderbuffer(gl.RENDERBUFFER, depthBuffer);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthBuffer);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    let w = 0, h = 0;
    return {
      framebuffer, textures,
      get depthBuffer() { return depthBuffer; },
      get width() { return w; },
      get height() { return h; },
      dispose() {
        resources.free(framebuffer);
        for (const texture of textures) resources.free(texture);
        if (depthBuffer) resources.free(depthBuffer);
      },
      ensureDepth() {
        if(depthBuffer)return;
        depthBuffer=resources.allocate('Renderbuffer');
        gl.bindRenderbuffer(gl.RENDERBUFFER,depthBuffer);
        if(w&&h)gl.renderbufferStorage(gl.RENDERBUFFER,gl.DEPTH_COMPONENT16,w,h);
        gl.bindFramebuffer(gl.FRAMEBUFFER,framebuffer);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.RENDERBUFFER,depthBuffer);
      },
      resize(width, height) {
        width = Math.max(1, Math.floor(width));
        height = Math.max(1, Math.floor(height));
        if (w === width && h === height) return;
        for (const [i, texture] of textures.entries()) {
          textureUnit(0, texture);
          const format = formats?.[i];
          if (format === 'rgba32i' || !format && integer) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32I, width, height, 0, gl.RGBA_INTEGER, gl.INT, null);
          else if (format === 'rgba16f' || !format && (halfAll || halfColor && i === 0) && supportsHalfFloatFbo) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
          else if (format === 'rgba32f' || !format && floating) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, null);
          else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        }
        if (depthBuffer) {
          gl.bindRenderbuffer(gl.RENDERBUFFER, depthBuffer);
          gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, width, height);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
          throw new Error('Ink Studio could not build a complete WebGL render target');
        w = width;
        h = height;
      }
    };
  }

  // The shader addresses an entire sample in one row. An incomplete final row
  // is zero-padded without copying the complete scene on every upload.
  function table(width, unit, maxSize, { integer = false } = {}) {
    let texture = resources.texture();
    const stride = width * 4;
    const tail = integer ? new Uint32Array(stride) : new Float32Array(stride);
    let rows = 0;
    function upload(values, count = values.length, dirtyRows, sparseAllocation = false) {
      const next = Math.max(1, Math.ceil(count / stride));
      if (next > maxSize) throw new RangeError('Ink Studio data exceeds the WebGL texture size limit');
      textureUnit(unit, texture);
      if (sparseAllocation ? next > rows : next !== rows) {
        if (integer) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, width, next, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, null);
        else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, next, 0, gl.RGBA, gl.FLOAT, null);
        rows = next;
        if (!sparseAllocation) dirtyRows = undefined;
      }
      const full = Math.floor(count / stride);
      let uploadTail = dirtyRows === undefined && full < next;
      if (dirtyRows !== undefined) {
        const ordered = dirtyRows.length > 1 ? sortedRows(dirtyRows) : dirtyRows;
        for (let i = 0; i < ordered.length;) {
          const first = ordered[i++];
          if (first >= full) {
            uploadTail = first === full && full < next;
            break;
          }
          let end = first + 1;
          while (i < ordered.length && ordered[i] <= end && ordered[i] < full) {
            end = ordered[i++] + 1;
          }
          subImage(first, end - first, values, first * stride, width, integer);
        }
      } else if (full) {
        if (integer) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, full, gl.RGBA_INTEGER, gl.UNSIGNED_INT, values);
        else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, full, gl.RGBA, gl.FLOAT, values);
      }
      if (uploadTail) {
        tail.fill(0);
        tail.set(values.subarray(full * stride, count));
        subImage(full, 1, tail, 0, width, integer);
      }
    }
    function uploadRows(count, chunks) {
      const next = Math.max(1, Math.ceil(count / stride));
      if (next > maxSize) throw new RangeError('Ink Studio data exceeds the WebGL texture size limit');
      textureUnit(unit, texture);
      if (next > rows) {
        if (rows > 0) {
          const grown = resources.texture();
          textureUnit(unit, grown);
          if (integer) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, width, next, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, null);
          else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, next, 0, gl.RGBA, gl.FLOAT, null);
          const fbo = gl.createFramebuffer();
          const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
          gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
          gl.readBuffer(gl.COLOR_ATTACHMENT0);
          gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, width, rows);
          gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
          gl.deleteFramebuffer(fbo);
          resources.free(texture);
          texture = grown;
        } else {
          if (integer) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, width, next, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, null);
          else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, next, 0, gl.RGBA, gl.FLOAT, null);
        }
        rows = next;
      }
      const full = Math.floor(count / stride);
      if (!chunks.length) return;
      const ordered = chunks.length > 1 ? [...chunks].sort((a, b) => a.row - b.row) : chunks;
      for (let i = 0; i < ordered.length;) {
        const { row, values, offset, length } = ordered[i++];
        if (row < full) {
          let run = 1;
          while (i < ordered.length && ordered[i].row === row + run && ordered[i].row < full &&
              ordered[i].values === values && ordered[i].offset === offset + run * stride) {
            run++;
            i++;
          }
          subImage(row, run, values, offset, width, integer);
        } else if (row === full && full < next) {
          tail.fill(0);
          tail.set(values.subarray(offset, offset + length));
          subImage(full, 1, tail, 0, width, integer);
        }
      }
    }
    return { get texture() { return texture; }, bind: (at = unit) => textureUnit(at, texture), upload, uploadRows };
  }

  return { target, table, textureUnit, supportsHalfFloatFbo };
}
