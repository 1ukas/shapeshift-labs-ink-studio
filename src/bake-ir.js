const BakeIR = (() => {
  const SCHEMA = typeof BAKE_SCHEMA !== 'undefined' ? BAKE_SCHEMA : require('./bake-schema.js');
  const OP = SCHEMA.opcodes;
  const PAT = SCHEMA.patterns;
  const FLAG = SCHEMA.primFlags;
  const HEADER_STRIDE = SCHEMA.headerStride;
  const LAYER_STRIDE = SCHEMA.layerStride;
  const PRIM_META_STRIDE = SCHEMA.primMetaStride;
  const PRIM_FLOAT_STRIDE = SCHEMA.primFloatStride;
  const MASK_POLY_STRIDE = SCHEMA.maskPolyStride;
  const MATERIAL_STRIDE = SCHEMA.materialStride;
  const CONFIG_HEADER_STRIDE = SCHEMA.configHeaderStride;

  const castBuf = new ArrayBuffer(4);
  const castF32 = new Float32Array(castBuf);
  const castU32 = new Uint32Array(castBuf);

  function f32Bits(v) {
    castF32[0] = v;
    return castU32[0];
  }

  function bitsToF32(u) {
    castU32[0] = u;
    return castF32[0];
  }

  function f32Lo(v) {
    if (!Number.isFinite(v)) return v;
    const r = Math.fround(v);
    if (r <= v) return r;
    const step = Math.max(Math.abs(r) * 1.1920929e-7, 1.4012985e-45);
    return Math.fround(r - step);
  }

  function f32Hi(v) {
    if (!Number.isFinite(v)) return v;
    const r = Math.fround(v);
    if (r >= v) return r;
    const step = Math.max(Math.abs(r) * 1.1920929e-7, 1.4012985e-45);
    return Math.fround(r + step);
  }

  function align8(n) {
    return (n + 7) & ~7;
  }

  function encodeMasks(spaces) {
    if (!spaces || !spaces.length) {
      return { count: 0, polys: new Uint32Array(0), verts: new Float32Array(0) };
    }
    let totalVerts = 0;
    for (let i = 0; i < spaces.length; i++) {
      const fp = spaces[i].footprint || spaces[i].polygon;
      if (fp) totalVerts += fp.length;
    }
    const polys = new Uint32Array(spaces.length * MASK_POLY_STRIDE);
    const verts = new Float32Array(totalVerts * 2);
    let vOff = 0;
    let count = 0;

    for (let i = 0; i < spaces.length; i++) {
      const sp = spaces[i];
      const fp = sp.footprint || sp.polygon;
      if (!fp || !fp.length) continue;
      let minX = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxZ = -Infinity;
      const start = vOff;
      for (let j = 0; j < fp.length; j++) {
        const x = fp[j][0];
        const z = fp[j][1];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
        verts[vOff++] = x;
        verts[vOff++] = z;
      }
      const base = count * MASK_POLY_STRIDE;
      polys[base] = start;
      polys[base + 1] = fp.length;
      polys[base + 2] = sp.zone === 'inside' ? 1 : 0;
      polys[base + 3] = f32Bits(f32Lo(minX));
      polys[base + 4] = f32Bits(f32Lo(minZ));
      polys[base + 5] = f32Bits(f32Hi(maxX));
      polys[base + 6] = f32Bits(f32Hi(maxZ));
      polys[base + 7] = f32Bits(sp.height ?? 0);
      count++;
    }

    return {
      count,
      polys: count === spaces.length ? polys : polys.subarray(0, count * MASK_POLY_STRIDE),
      verts: vOff === verts.length ? verts : verts.subarray(0, vOff)
    };
  }

  function pointInMaskPoly(verts, start, vertCount, x, z) {
    let inside = false;
    const end = start + vertCount * 2;
    let j = end - 2;
    for (let i = start; i < end; j = i, i += 2) {
      const ax = verts[i];
      const az = verts[i + 1];
      const bx = verts[j];
      const bz = verts[j + 1];
      if ((az > z) !== (bz > z) && x < ((bx - ax) * (z - az)) / (bz - az) + ax) {
        inside = !inside;
      }
    }
    return inside;
  }

  function zoneAt(irMasks, x, z) {
    if (!irMasks || !irMasks.count) return -1;
    const polys = irMasks.polys;
    const verts = irMasks.verts;
    for (let i = irMasks.count - 1; i >= 0; i--) {
      const base = i * MASK_POLY_STRIDE;
      if (
        x < bitsToF32(polys[base + 3]) ||
        z < bitsToF32(polys[base + 4]) ||
        x > bitsToF32(polys[base + 5]) ||
        z > bitsToF32(polys[base + 6])
      ) {
        continue;
      }
      if (pointInMaskPoly(verts, polys[base], polys[base + 1], x, z)) {
        return polys[base + 2];
      }
    }
    return -1;
  }

  function maskAt(irMasks, x, y, z) {
    if (!irMasks || !irMasks.count) return 1;
    const polys = irMasks.polys;
    const verts = irMasks.verts;
    for (let i = irMasks.count - 1; i >= 0; i--) {
      const base = i * MASK_POLY_STRIDE;
      if (
        x < bitsToF32(polys[base + 3]) ||
        z < bitsToF32(polys[base + 4]) ||
        x > bitsToF32(polys[base + 5]) ||
        z > bitsToF32(polys[base + 6])
      ) {
        continue;
      }
      if (pointInMaskPoly(verts, polys[base], polys[base + 1], x, z)) {
        return polys[base + 2] === 1 && y < bitsToF32(polys[base + 7]) ? 0 : 1;
      }
    }
    return 1;
  }

  function archDist(shift, radius, o, h) {
    return Math.hypot(Math.abs(o) + shift, h) - radius;
  }

  function sampleArchOutline(shift, radius, apexAngle, step, lift, visit) {
    const reach = radius + lift;
    const n = Math.max(2, Math.ceil((reach * apexAngle) / step));
    for (let i = 0; i <= n; i++) {
      const a = (apexAngle * i) / n;
      visit(-(reach * Math.cos(a) - shift), reach * Math.sin(a));
    }
    for (let i = n - 1; i >= 0; i--) {
      const a = (apexAngle * i) / n;
      visit(reach * Math.cos(a) - shift, reach * Math.sin(a));
    }
  }

  function vaultPatchParams(hx, hz, rise, ra0, ra1, rd0, rd1, mid, thickness, foot, lift, patchEps, archTolerance) {
    const shiftX = (rise * rise - hx * hx) / (2 * hx);
    const radiusX = hx + shiftX;
    const apexAngleX = Math.acos(shiftX / (radiusX + lift));
    const shiftZ = (rise * rise - hz * hz) / (2 * hz);
    const radiusZ = hz + shiftZ;
    const apexAngleZ = Math.acos(shiftZ / (radiusZ + lift));
    return {
      opcode: OP.VAULT,
      hx,
      hz,
      rise,
      shiftX,
      radiusX,
      apexAngleX,
      shiftZ,
      radiusZ,
      apexAngleZ,
      ra0,
      ra1,
      rd0,
      rd1,
      mid0: mid[0],
      mid1: mid[1],
      mid2: mid[2],
      thickness,
      foot,
      lift,
      patchEps,
      archTolerance
    };
  }

  function evalVaultPatch(p, x, y, z) {
    const a = x + p.mid0;
    const b = y + p.mid1;
    const d = z + p.mid2;
    const gx = archDist(p.shiftX, p.radiusX, a, b);
    const gz = archDist(p.shiftZ, p.radiusZ, d, b);
    const g = gx < gz ? gx : gz;
    return Math.max(
      -g,
      g - p.thickness,
      -b - p.foot,
      p.ra0 - a,
      a - p.ra1,
      p.rd0 - d,
      d - p.rd1,
      Math.abs(a) - p.hx,
      Math.abs(d) - p.hz
    );
  }

  function sampleVaultPatch(p, res, visit) {
    const a0 = p.ra0;
    const a1 = p.ra1;
    const d0 = p.rd0;
    const d1 = p.rd1;
    const eps = p.patchEps;
    const tol = p.archTolerance;
    const lift = p.lift;
    const m0 = p.mid0;
    const m1 = p.mid1;
    const m2 = p.mid2;
    const dSteps = Math.ceil((d1 - d0) / res);
    sampleArchOutline(p.shiftX, p.radiusX, p.apexAngleX, res, lift, (offset, height) => {
      if (offset < a0 - eps || offset > a1 + eps) return;
      for (let i = 0; i <= dSteps; i++) {
        const d = d0 + ((d1 - d0) * i) / dSteps;
        if (d >= d0 - eps && d <= d1 + eps && archDist(p.shiftZ, p.radiusZ, d, height) >= lift - tol) {
          visit(offset - m0, height - m1, d - m2);
        }
      }
    });
    const aSteps = Math.ceil((a1 - a0) / res);
    sampleArchOutline(p.shiftZ, p.radiusZ, p.apexAngleZ, res, lift, (offset, height) => {
      if (offset < d0 - eps || offset > d1 + eps) return;
      for (let i = 0; i <= aSteps; i++) {
        const a = a0 + ((a1 - a0) * i) / aSteps;
        if (a >= a0 - eps && a <= a1 + eps && archDist(p.shiftX, p.radiusX, a, height) >= lift - tol) {
          visit(a - m0, height - m1, offset - m2);
        }
      }
    });
  }

  function vaultDomeParams(half, rise, thickness, foot, lift) {
    const shift = (rise * rise - half * half) / (2 * half);
    const radius = half + shift;
    const apexAngle = Math.acos(shift / (radius + lift));
    return {
      opcode: OP.VAULT_DOME,
      half,
      rise,
      shift,
      radius,
      apexAngle,
      thickness,
      foot,
      lift
    };
  }

  function evalVaultDome(p, a, b, d) {
    const radial = Math.hypot(a, d);
    const g = archDist(p.shift, p.radius, radial, b);
    return Math.max(-g, g - p.thickness, -b - p.foot, radial - p.half, -a - p.foot);
  }

  function sampleVaultDome(p, res, visit) {
    sampleArchOutline(p.shift, p.radius, p.apexAngle, res, p.lift, (r, height) => {
      if (r < res / 2 || r > p.half + 1e-4) return;
      const steps = Math.ceil((Math.PI * r) / res);
      for (let i = 0; i <= steps; i++) {
        const a = -Math.PI / 2 + (Math.PI * i) / steps;
        visit(r * Math.cos(a), height, r * Math.sin(a));
      }
    });
  }

  function heightfieldParams({ x0, z0, cell, cols, rows, heights, pits, pitDepth, masks, sampleHeight, sampleBounds }) {
    return {
      opcode: OP.HEIGHTFIELD,
      x0,
      z0,
      cell,
      cols,
      rows,
      heights: heights || new Float32Array(0),
      pits: pits || new Float32Array(0),
      pitDepth,
      masks: masks || { count: 0, polys: new Uint32Array(0), verts: new Float32Array(0) },
      sampleHeight: sampleHeight || null,
      sampleBounds: sampleBounds || null
    };
  }

  function heightfieldInPit(p, x, z) {
    const pits = p.pits;
    for (let i = 0; i < pits.length; i += 4) {
      if (x >= pits[i] && x <= pits[i + 1] && z >= pits[i + 2] && z <= pits[i + 3]) return true;
    }
    return false;
  }

  function heightfieldOwnedByOutside(p, x, z) {
    return zoneAt(p.masks, x, z) === 0;
  }

  function evalHeightfield(p, x, z) {
    if (heightfieldInPit(p, x, z)) return p.pitDepth;
    if (p.sampleHeight) return p.sampleHeight(x, z);
    const cols = p.cols;
    const rows = p.rows;
    const u = Math.max(0, Math.min(cols - 1.001, (x - p.x0) / p.cell));
    const v = Math.max(0, Math.min(rows - 1.001, (z - p.z0) / p.cell));
    const c = Math.floor(u);
    const r = Math.floor(v);
    const fu = u - c;
    const fv = v - r;
    const i = r * cols + c;
    const h = p.heights;
    const top = h[i] * (1 - fu) + h[i + 1] * fu;
    const bot = h[i + cols] * (1 - fu) + h[i + cols + 1] * fu;
    return top * (1 - fv) + bot * fv;
  }

  function evalHeightfieldSd(p, x, y, z) {
    return (y - evalHeightfield(p, x, z)) * 0.7;
  }

  function pushAxes(extra, ax) {
    if (!ax) return false;
    for (let i = 0; i < 3; i++) {
      extra.push(ax[i][0], ax[i][1], ax[i][2]);
    }
    return true;
  }

  function writeIrExtra(extra, ir, internMaterial) {
    if (!ir) return 0;
    const start = extra.length;
    if (ir.opcode === OP.VAULT) {
      extra.push(
        ir.hx, ir.hz, ir.rise,
        ir.shiftX, ir.radiusX, ir.apexAngleX,
        ir.shiftZ, ir.radiusZ, ir.apexAngleZ,
        ir.ra0, ir.ra1, ir.rd0, ir.rd1,
        ir.mid0, ir.mid1, ir.mid2,
        ir.thickness, ir.foot, ir.lift,
        ir.patchEps, ir.archTolerance
      );
      pushAxes(extra, ir.ax);
    } else if (ir.opcode === OP.VAULT_DOME) {
      extra.push(ir.half, ir.rise, ir.shift, ir.radius, ir.apexAngle, ir.thickness, ir.foot, ir.lift);
      pushAxes(extra, ir.ax);
    } else if (ir.opcode === OP.HEIGHTFIELD) {
      if (ir.sampleHeight?.fill) ir.sampleHeight.fill();
      const pits = ir.pits || [];
      const h = ir.heights || [];
      const sb = ir.sampleBounds;
      const sx0 = sb ? sb.x0 : ir.x0;
      const sz0 = sb ? sb.z0 : ir.z0;
      const sx1 = sb ? sb.x1 : ir.x0 + Math.max(0, ir.cols - 1) * ir.cell;
      const sz1 = sb ? sb.z1 : ir.z0 + Math.max(0, ir.rows - 1) * ir.cell;
      extra.push(ir.x0, ir.z0, ir.cell, ir.cols, ir.rows, ir.pitDepth, pits.length / 4, sx0, sz0, sx1, sz1);
      for (let i = 0; i < pits.length; i++) extra.push(pits[i]);
      for (let i = 0; i < h.length; i++) extra.push(Number.isNaN(h[i]) ? 0 : h[i]);
    } else if (ir.opcode === OP.EXTRUDE) {
      const loops = ir.loops || [];
      extra.push(ir.depth ?? 0, ir.rd ?? 0, ir.skipCaps ? 1 : 0, loops.length);
      pushAxes(extra, ir.ax);
      for (let i = 0; i < loops.length; i++) {
        const loop = loops[i];
        extra.push(loop.length);
        for (let j = 0; j < loop.length; j++) {
          extra.push(loop[j][0], loop[j][1]);
        }
      }
    } else if (ir.opcode === OP.BOX) {
      extra.push(ir.hx, ir.hy, ir.hz, ir.rd ?? 0);
      pushAxes(extra, ir.ax);
    } else if (ir.opcode === OP.BALL) {
      extra.push(ir.rx, ir.ry, ir.rz);
      pushAxes(extra, ir.ax);
    } else if (ir.opcode === OP.LATHE) {
      const radii = ir.radii || [0, 0];
      extra.push(ir.h ?? 0, radii.length);
      for (let i = 0; i < radii.length; i++) extra.push(radii[i]);
      pushAxes(extra, ir.ax);
    } else if (ir.opcode === OP.TUBE) {
      const segs = ir.segs || [];
      extra.push(segs.length);
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        for (let j = 0; j < 11; j++) extra.push(s[j]);
      }
      const c0 = ir.cap0 || [0, 0, 0, 0];
      const c1 = ir.cap1 || [0, 0, 0, 0];
      extra.push(c0[0], c0[1], c0[2], c0[3], c1[0], c1[1], c1[2], c1[3]);
    } else if (ir.opcode === OP.TORUS) {
      extra.push(ir.major, ir.minor);
      pushAxes(extra, ir.ax);
    } else if (ir.opcode === OP.POLY) {
      const faces = ir.faces || [];
      extra.push(ir.rd ?? 0, faces.length);
      for (let i = 0; i < faces.length; i++) {
        const f = faces[i];
        extra.push(
          f.n[0], f.n[1], f.n[2], f.d,
          f.u[0], f.u[1], f.u[2],
          f.v[0], f.v[1], f.v[2],
          f.r
        );
      }
    } else if (ir.opcode === OP.CUT) {
      const children = [ir.base, ...(ir.tools || [])];
      extra.push(ir.r ?? 0, ir.mask ? 1 : 0, children.length);
      for (let i = 0; i < children.length; i++) {
        const ch = children[i];
        const chir = ch.ir;
        let cflags = 0;
        if (chir?.ax) cflags |= FLAG.HAS_AXES;
        if (ch.bump) cflags |= FLAG.HAS_BUMP;
        const bc = ch.bc || [0, 0, 0];
        const br = Number.isFinite(ch.br) ? ch.br : 1e9;
        const aabb = ch.aabb;
        extra.push(
          chir ? chir.opcode : 0,
          cflags,
          internMaterial ? internMaterial(ch.mat) : 0,
          bc[0], bc[1], bc[2], br,
          ch.k || 0,
          ch.res || 0,
          aabb ? aabb[0] : bc[0] - br,
          aabb ? aabb[1] : bc[1] - br,
          aabb ? aabb[2] : bc[2] - br,
          aabb ? aabb[3] : bc[0] + br,
          aabb ? aabb[4] : bc[1] + br,
          aabb ? aabb[5] : bc[2] + br,
          ch.bump ? ch.bump[0] : 0,
          ch.bump ? ch.bump[1] : 0,
          ch.bumpPhase !== undefined ? ch.bumpPhase : (ch.g || 0),
          ch.reach || 0
        );
        const lenPos = extra.length;
        extra.push(0);
        extra[lenPos] = writeIrExtra(extra, chir, internMaterial);
      }
    }
    return extra.length - start;
  }

  function createRecorder() {
    const layers = [];
    const meta = [];
    const floats = [];
    const extra = [];
    const materials = [];
    const materialFloats = [];
    const owners = [null];
    const ownerIds = new Map([[null, 0]]);
    const matIds = new Map();
    let primCount = 0;
    let heightfieldCount = 0;
    let unsupportedPrimCount = 0;

    function internOwner(label) {
      const key = label ?? null;
      let id = ownerIds.get(key);
      if (id === undefined) {
        id = owners.length;
        owners.push(key);
        ownerIds.set(key, id);
      }
      return id;
    }

    function pushRamp(arr) {
      const len = Array.isArray(arr) ? arr.length : 0;
      materialFloats.push(len);
      for (let i = 0; i < len; i++) materialFloats.push(arr[i]);
    }

    function pushBrick(b) {
      materialFloats.push(b.block, b.course, b.joint, b.facingUp ? 1 : 0);
      pushRamp(b.mortar);
      const tones = b.tones || [];
      materialFloats.push(tones.length);
      for (let i = 0; i < tones.length; i++) pushRamp(tones[i]);
    }

    function internMaterial(mat) {
      if (!mat) return 0;
      let id = matIds.get(mat);
      if (id !== undefined) return id;
      id = materials.length / MATERIAL_STRIDE + 1;
      matIds.set(mat, id);
      const ramp = Array.isArray(mat.r) ? mat.r : [];
      const rampOffset = materialFloats.length;
      for (let i = 0; i < ramp.length; i++) materialFloats.push(ramp[i]);
      let flags = 0;
      if (mat.em) flags |= 1;
      if (mat.skip) flags |= 2;
      if (mat.glass) flags |= 4;
      if (mat.omitFromProxy) flags |= 8;
      if (typeof mat.fat === 'number') flags |= 16;

      let patternKind = PAT.FLAT;
      const patternOffset = materialFloats.length;
      const mir = mat.ir;
      if (mir) {
        if (mir.kind === 'patchy') {
          patternKind = PAT.PATCHY;
          materialFloats.push(mir.scale, mir.threshold);
          pushRamp(mir.patch);
          pushRamp(mir.base);
        } else if (mir.kind === 'brick') {
          patternKind = PAT.BRICK;
          pushBrick(mir);
        } else if (mir.kind === 'wall') {
          patternKind = PAT.WALL;
          materialFloats.push(mir.dx, mir.dz);
          pushBrick(mir.inside);
          pushBrick(mir.outside);
        } else if (mir.kind === 'meadow') {
          patternKind = PAT.MEADOW;
          pushRamp(mir.grass);
          pushRamp(mir.path);
        } else if (mir.kind === 'sand') {
          patternKind = PAT.SAND;
          pushRamp(mir.shadow);
          pushRamp(mir.sand);
        } else if (mir.kind === 'cracked') {
          patternKind = PAT.CRACKED;
          materialFloats.push(mir.scale, mir.width);
          pushRamp(mir.crack);
          pushRamp(mir.base);
        }
      }
      const patternLen = materialFloats.length - patternOffset;
      const fatVal = typeof mat.fat === 'number' ? mat.fat : 0;
      const emVal = typeof mat.v === 'number' ? mat.v : 1;
      materials.push(
        rampOffset,
        ramp.length,
        flags,
        patternKind,
        patternOffset,
        patternLen,
        f32Bits(fatVal),
        f32Bits(emVal)
      );
      return id;
    }

    function recordPrim(p, layerIndex, isNeg) {
      const ir = p.ir || null;
      let opcode = ir ? ir.opcode : 0;
      if (!opcode && p.analytic) {
        if (p.analytic.kind === 'ellipsoid') opcode = OP.BALL;
        else if (p.analytic.kind === 'torus') opcode = OP.TORUS;
      }
      if (!opcode) unsupportedPrimCount++;
      let flags = 0;
      if (isNeg) flags |= FLAG.NEG;
      if (p.whole) flags |= FLAG.WHOLE;
      if (p.bump) flags |= FLAG.HAS_BUMP;
      if (p.shadowCaster === false) flags |= FLAG.NO_SHADOW_CAST;
      if (p.maxThickness !== undefined) flags |= FLAG.HAS_MAX_THICKNESS;
      if (ir?.ax || p.analytic?.frame) flags |= FLAG.HAS_AXES;
      if (opcode === OP.HEIGHTFIELD) heightfieldCount++;

      const extraOffset = extra.length;
      let extraCount = 0;
      if (ir) {
        extraCount = writeIrExtra(extra, ir, internMaterial);
      } else if (p.analytic) {
        if (p.analytic.kind === 'ellipsoid') {
          const r = p.analytic.radii;
          extra.push(r[0], r[1], r[2]);
          pushAxes(extra, p.analytic.frame);
          extraCount = extra.length - extraOffset;
        } else if (p.analytic.kind === 'torus') {
          extra.push(p.analytic.major, p.analytic.minor);
          pushAxes(extra, p.analytic.frame);
          extraCount = extra.length - extraOffset;
        }
      }

      meta.push(
        opcode,
        flags,
        layerIndex,
        internOwner(p.renderOwner ?? p.tag ?? null),
        internMaterial(p.mat),
        extraOffset,
        extraCount,
        p.g || 0
      );

      const bc = p.bc || [0, 0, 0];
      const br = Number.isFinite(p.br) ? p.br : 1e9;
      const aabb = p.aabb;
      const ax0 = aabb ? aabb[0] : bc[0] - br;
      const ay0 = aabb ? aabb[1] : bc[1] - br;
      const az0 = aabb ? aabb[2] : bc[2] - br;
      const ax1 = aabb ? aabb[3] : bc[0] + br;
      const ay1 = aabb ? aabb[4] : bc[1] + br;
      const az1 = aabb ? aabb[5] : bc[2] + br;
      floats.push(
        bc[0], bc[1], bc[2], br,
        p.res || 0,
        p.k || 0,
        p.maxThickness !== undefined ? p.maxThickness : 0,
        p.bump ? p.bump[0] : 0,
        p.bump ? p.bump[1] : 0,
        p.bumpPhase !== undefined ? p.bumpPhase : (p.g || 0),
        ax0, ay0, az0, ax1, ay1, az1,
        p.reach || 0
      );
      primCount++;
    }

    function recordLayer(positive, negative) {
      const layerIndex = layers.length / LAYER_STRIDE;
      const posStart = primCount;
      for (let i = 0; i < positive.length; i++) recordPrim(positive[i], layerIndex, false);
      const posEnd = primCount;
      const negStart = primCount;
      for (let i = 0; i < negative.length; i++) recordPrim(negative[i], layerIndex, true);
      const negEnd = primCount;
      layers.push(posStart, posEnd, negStart, negEnd);
      return layerIndex;
    }

    function finish(masks, config) {
      const m = masks || { count: 0, polys: new Uint32Array(0), verts: new Float32Array(0) };
      const layerArr = Uint32Array.from(layers);
      const metaArr = Uint32Array.from(meta);
      const floatArr = Float32Array.from(floats);
      const extraArr = Float32Array.from(extra);
      const matArr = Uint32Array.from(materials);
      const matFloatArr = Float32Array.from(materialFloats);
      const layerCount = layerArr.length / LAYER_STRIDE;
      const matCount = matArr.length / MATERIAL_STRIDE;
      const header = new Uint32Array(HEADER_STRIDE);
      header[0] = SCHEMA.magic;
      header[1] = SCHEMA.version;
      header[2] = layerCount;
      header[4] = primCount;
      header[7] = extraArr.length;
      header[9] = m.count;
      header[11] = m.verts.length;
      header[13] = matCount;
      header[15] = matFloatArr.length;
      header[17] = heightfieldCount;
      return {
        header,
        layers: layerArr,
        primMeta: metaArr,
        primFloats: floatArr,
        extraFloats: extraArr,
        maskPolys: m.polys,
        maskVerts: m.verts,
        materials: matArr,
        materialFloats: matFloatArr,
        owners,
        config: config || null,
        unsupportedPrimCount
      };
    }

    return { recordLayer, finish };
  }

  function encodeScene(taken, masks, config) {
    const rec = createRecorder();
    for (let i = 0; i < taken.length; i++) {
      rec.recordLayer(taken[i].positive, taken[i].negative);
    }
    return rec.finish(masks, config);
  }

  function pack(ir) {
    const headerBytes = align8(HEADER_STRIDE * 4);
    const layerOffset = headerBytes;
    const primMetaOffset = align8(layerOffset + ir.layers.byteLength);
    const primFloatOffset = align8(primMetaOffset + ir.primMeta.byteLength);
    const extraFloatOffset = align8(primFloatOffset + ir.primFloats.byteLength);
    const maskPolyOffset = align8(extraFloatOffset + ir.extraFloats.byteLength);
    const maskVertOffset = align8(maskPolyOffset + ir.maskPolys.byteLength);
    const materialOffset = align8(maskVertOffset + ir.maskVerts.byteLength);
    const materialFloatOffset = align8(materialOffset + ir.materials.byteLength);
    let configOffset = 0;
    let totalBytes = align8(materialFloatOffset + ir.materialFloats.byteLength);
    const cfg = ir.config;
    const palette = cfg?.palette || [];
    const paths = cfg?.paths || [];
    if (cfg) {
      configOffset = totalBytes;
      totalBytes = align8(configOffset + CONFIG_HEADER_STRIDE * 4 + palette.length * 4 + paths.length * 20);
    }

    const buf = new ArrayBuffer(totalBytes);
    const header = new Uint32Array(buf, 0, HEADER_STRIDE);
    header.set(ir.header);
    header[3] = layerOffset;
    header[5] = primMetaOffset;
    header[6] = primFloatOffset;
    header[8] = extraFloatOffset;
    header[10] = maskPolyOffset;
    header[12] = maskVertOffset;
    header[14] = materialOffset;
    header[16] = materialFloatOffset;
    header[18] = configOffset;
    header[19] = totalBytes;

    new Uint32Array(buf, layerOffset, ir.layers.length).set(ir.layers);
    new Uint32Array(buf, primMetaOffset, ir.primMeta.length).set(ir.primMeta);
    new Float32Array(buf, primFloatOffset, ir.primFloats.length).set(ir.primFloats);
    new Float32Array(buf, extraFloatOffset, ir.extraFloats.length).set(ir.extraFloats);
    new Uint32Array(buf, maskPolyOffset, ir.maskPolys.length).set(ir.maskPolys);
    new Float32Array(buf, maskVertOffset, ir.maskVerts.length).set(ir.maskVerts);
    new Uint32Array(buf, materialOffset, ir.materials.length).set(ir.materials);
    new Float32Array(buf, materialFloatOffset, ir.materialFloats.length).set(ir.materialFloats);

    if (cfg) {
      const ch = new Uint32Array(buf, configOffset, CONFIG_HEADER_STRIDE);
      const sun = cfg.sun || [-0.5, 0.8, 0.45];
      ch[0] = palette.length;
      ch[1] = paths.length;
      ch[2] = f32Bits(sun[0]);
      ch[3] = f32Bits(sun[1]);
      ch[4] = f32Bits(sun[2]);
      ch[5] = f32Bits(cfg.sunK ?? 0.72);
      ch[6] = f32Bits(cfg.amb ?? 0.14);
      ch[7] = f32Bits(cfg.sky ?? 0.26);
      ch[8] = f32Bits(cfg.wob ?? 0.05);
      ch[9] = f32Bits(cfg.fat ?? 0.46);
      ch[10] = (cfg.seed ?? 3) >>> 0;
      ch[11] = 0;
      const palOut = new Uint32Array(buf, configOffset + CONFIG_HEADER_STRIDE * 4, palette.length);
      for (let i = 0; i < palette.length; i++) {
        const h = palette[i];
        palOut[i] = ((h >> 16) & 255) + (((h >> 8) & 255) << 8) + ((h & 255) << 16);
      }
      const pathOut = new Float32Array(buf, configOffset + CONFIG_HEADER_STRIDE * 4 + palette.length * 4, paths.length * 5);
      for (let i = 0; i < paths.length; i++) {
        const p = paths[i];
        const o = i * 5;
        pathOut[o] = p.from[0];
        pathOut[o + 1] = p.from[1];
        pathOut[o + 2] = p.to[0];
        pathOut[o + 3] = p.to[1];
        pathOut[o + 4] = p.width * 0.5;
      }
    }

    return buf;
  }

  return Object.freeze({
    schema: SCHEMA,
    encodeMasks,
    zoneAt,
    maskAt,
    vaultPatchParams,
    evalVaultPatch,
    sampleVaultPatch,
    vaultDomeParams,
    evalVaultDome,
    sampleVaultDome,
    heightfieldParams,
    heightfieldInPit,
    heightfieldOwnedByOutside,
    evalHeightfield,
    evalHeightfieldSd,
    createRecorder,
    encodeScene,
    pack
  });
})();
if (typeof module !== 'undefined') module.exports = BakeIR; else globalThis[Symbol.for('ink-studio.bake-ir')] = BakeIR;
