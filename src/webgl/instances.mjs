import { SPLAT_WORDS, decodeAlpha, decodeBasis, decodeColor, decodeScales, isTileWord } from '../splat-record.mjs';

/* Stable authored placements backed by immutable, native baked splats. */
const plans = new WeakMap();
const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const zero = [0, 0, 0];
const maxCount = 0xffffff;
const name = value => typeof value === 'string' && /^[\w][\w.-]{0,95}$/.test(value);
const vector = (value, n) => Array.isArray(value) && value.length === n &&
  Array.from(value).every(x => Number.isFinite(x) && Math.abs(x) <= 1e6);
const color = /^#[\da-f]{6}$/i;
const fields = new Set(['id', 'prototype', 'position', 'rotation', 'scale', 'palette', 'damage', 'opacity', 'visible', 'front']);
const hex = text => parseInt(text.slice(5) + text.slice(3, 5) + text.slice(1, 3), 16);
const opacityOrderChanged = (a, b) => Boolean(a) !== Boolean(b) || (a >= 1) !== (b >= 1);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

const instBasis = new Float32Array(9);
const instScales = new Float32Array(3);

function bounds(data, count) {
  const isPacked = data instanceof Uint32Array;
  const stride = isPacked ? SPLAT_WORDS : 16;
  const f32 = isPacked ? new Float32Array(data.buffer, data.byteOffset, data.length) : data;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  const sortLo = lo.slice(), sortHi = hi.slice();
  let reach = 0;
  for (let i = 0; i < count * stride; i += stride) {
    const x = f32[i], y = f32[i + 1], z = f32[i + 2];
    let alpha, xx, xy, xz, yy, yz, zz, rgb, kind;
    if (isPacked) {
      const w6 = data[i + 6], w7 = data[i + 7];
      alpha = decodeAlpha(w6, w7);
      rgb = decodeColor(w6);
      kind = 0;
      decodeBasis(data[i + 3], data[i + 4], instBasis);
      decodeScales(data[i + 4], data[i + 5], instScales);
      const div = isTileWord(w7) ? 3 : 1;
      const s0 = instScales[0] * instScales[0] / div;
      const s1 = instScales[1] * instScales[1] / div;
      const s2 = instScales[2] * instScales[2] / div;
      xx = s0 * instBasis[0] * instBasis[0] + s1 * instBasis[3] * instBasis[3] + s2 * instBasis[6] * instBasis[6];
      xy = s0 * instBasis[0] * instBasis[1] + s1 * instBasis[3] * instBasis[4] + s2 * instBasis[6] * instBasis[7];
      xz = s0 * instBasis[0] * instBasis[2] + s1 * instBasis[3] * instBasis[5] + s2 * instBasis[6] * instBasis[8];
      yy = s0 * instBasis[1] * instBasis[1] + s1 * instBasis[4] * instBasis[4] + s2 * instBasis[7] * instBasis[7];
      yz = s0 * instBasis[1] * instBasis[2] + s1 * instBasis[4] * instBasis[5] + s2 * instBasis[7] * instBasis[8];
      zz = s0 * instBasis[2] * instBasis[2] + s1 * instBasis[5] * instBasis[5] + s2 * instBasis[8] * instBasis[8];
    } else {
      alpha=data[i+3]; xx=data[i+4]; xy=data[i+5];
      xz=data[i+6]; rgb=data[i+7]; yy=data[i+8]; yz=data[i+9]; zz=data[i+10]; kind=data[i+11];
    }
    if (!Number.isFinite(x + y + z + alpha + xx + xy + xz + yy + yz + zz) || Math.max(Math.abs(x),Math.abs(y),Math.abs(z)) > 1e6 ||
        alpha < 0 || alpha > 1e6 || !Number.isInteger(rgb) || rgb < 0 || rgb > maxCount ||
        !Number.isInteger(kind) || kind < 0 || kind % 16 || (kind & 1536) || xx < 0 || yy < 0 || zz < 0)
      throw new TypeError('Instance prototypes need finite, stationary baked splats');
    sortLo[0] = Math.min(sortLo[0],x); sortHi[0] = Math.max(sortHi[0],x);
    sortLo[1] = Math.min(sortLo[1],y); sortHi[1] = Math.max(sortHi[1],y);
    sortLo[2] = Math.min(sortLo[2],z); sortHi[2] = Math.max(sortHi[2],z);
    if (!alpha || y < -30) continue;
    lo[0] = Math.min(lo[0], x); hi[0] = Math.max(hi[0], x);
    lo[1] = Math.min(lo[1], y); hi[1] = Math.max(hi[1], y);
    lo[2] = Math.min(lo[2], z); hi[2] = Math.max(hi[2], z);
    reach = Math.max(reach, xx + Math.abs(xy) + Math.abs(xz), yy + Math.abs(xy) + Math.abs(yz),
      zz + Math.abs(xz) + Math.abs(yz));
  }
  const empty = lo[0] === Infinity;
  return { center: empty ? zero : lo.map((x, i) => (x + hi[i]) * .5),
    extent: empty ? 0 : Math.hypot(...lo.map((x, i) => (hi[i] - x) * .5)),
    spread: 3 * Math.sqrt(reach), empty, sortLo, sortHi };
}

const bakedPrototypes = new WeakMap();

function bakedPrototype(world) {
  const known = bakedPrototypes.get(world);
  if (known?.source === world.data && known.asset.count === world.count) return known.asset;
  const isPacked = world.data instanceof Uint32Array;
  const stride = isPacked ? SPLAT_WORDS : 16;
  const data = world.data.slice(0, world.count * stride);
  const sourceStyles = world.materialPixelStyles;
  if (sourceStyles != null && (!(sourceStyles instanceof Float32Array) || sourceStyles.length < world.count * 4))
    throw new TypeError('Instance material pixel styles are shorter than their prototype');
  if (world.opticalSplats != null && (!(world.opticalSplats instanceof Float32Array) ||
      world.opticalSplats.length !== world.count * 12))
    throw new TypeError('Instance optical materials must match the prototype splat count');
  const asset = { count:world.count, data,
    engraving:world.engraving&&{...world.engraving,indices:world.engraving.indices.slice(),anchors:world.engraving.anchors.slice(),restFrames:world.engraving.restFrames.slice()},
    opticalSplats: world.opticalSplats?.slice(0, world.count * 12),
    splatFootprints: world.splatFootprints && {version:1,styles:world.splatFootprints.styles.map(v=>JSON.parse(JSON.stringify(v))),indices:world.splatFootprints.indices.slice(),...(world.splatFootprints.frames&&{frames:world.splatFootprints.frames.slice()})},
    normals: world.renderMetadata?.normals?.slice(0, world.count * 3),
    materialPixelStyles: sourceStyles?.slice(0, world.count * 4), ...bounds(data,world.count) };
  bakedPrototypes.set(world, { source: world.data, asset });
  return asset;
}

function parsePalette(palette) {
  if (!palette || typeof palette !== 'object' || Array.isArray(palette))
    throw new TypeError('Instance palette needs up to 16 distinct #RRGGBB replacements');
  const entries = Object.entries(palette);
  if (entries.length > 16 || entries.some(([a, b]) => !color.test(a) || typeof b !== 'string' || !color.test(b)) ||
      new Set(entries.map(([a]) => hex(a))).size !== entries.length)
    throw new TypeError('Instance palette needs up to 16 distinct #RRGGBB replacements');
  return entries.map(([a, b]) => [hex(a), hex(b)]);
}

function parseDamage(damage) {
  if (damage === null) return null;
  if (!vector(damage?.center, 3) || !Number.isFinite(damage.radius) ||
      damage.radius <= 0 || damage.radius > 1e6)
    throw new TypeError('Instance damage needs a local XYZ center and positive radius');
  return Float32Array.from([damage.center[0], damage.center[1], damage.center[2], damage.radius ** 2]);
}

function snapshot(authored) {
  return Object.freeze({
    id: authored.id,
    prototype: authored.prototype,
    position: Object.freeze(authored.position.slice()),
    rotation: Object.freeze(authored.rotation.slice()),
    scale: authored.scale,
    palette: Object.freeze({ ...authored.palette }),
    opacity: authored.opacity,
    visible: authored.visible,
    front: authored.front,
    damage: authored.damage && Object.freeze({
      center: Object.freeze(authored.damage.center.slice()),
      radius: authored.damage.radius
    })
  });
}

function placement(raw, prototypes, old) {
  const row = { ...old?.authored, ...raw };
  const { id, prototype, position = zero, rotation = identity, scale = 1, palette = {},
    damage = null, opacity = 1, visible = true, front = false } = row;
  if (!name(id) || !prototypes.has(prototype) || Object.keys(row).some(key => !fields.has(key)) ||
      !vector(position, 3) || !vector(rotation, 9) || !Number.isFinite(scale) || scale < 1e-4 || scale > 1e4 ||
      !Number.isFinite(opacity) || opacity < 0 || opacity > 1 || typeof visible !== 'boolean' || typeof front !== 'boolean' ||
      !palette || typeof palette !== 'object' || Array.isArray(palette))
    throw new TypeError('Invalid splat instance ' + id);
  const axes = [rotation.slice(0, 3), rotation.slice(3, 6), rotation.slice(6, 9)];
  const [a,b,c] = axes;
  if (axes.some(axis => Math.abs(dot(axis, axis) - 1) > 1e-5) ||
      Math.max(Math.abs(dot(a,b)),Math.abs(dot(a,c)),Math.abs(dot(b,c))) > 1e-5 ||
      dot([a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]], c) < .99999)
    throw new RangeError('Instance rotation must be a right-handed row-major orthonormal matrix');
  const swatches = parsePalette(palette);
  const mask = parseDamage(damage);
  const asset = prototypes.get(prototype);
  const authored = { id, prototype, position: position.slice(), rotation: rotation.slice(),
    scale, palette: { ...palette }, opacity, visible, front,
    damage: damage && { center: damage.center.slice(), radius: damage.radius } };
  const at = Float32Array.from(position), matrix = Float32Array.from(rotation, n => n * scale);
  const diagonal = rotation.every((n,i) => n === identity[i]);
  const center = [
    dot(matrix.subarray(0,3), asset.center) + at[0],
    dot(matrix.subarray(3,6), asset.center) + at[1],
    dot(matrix.subarray(6,9), asset.center) + at[2]
  ];
  return { authored, asset, at, matrix, center, diagonal,
    extent:asset.extent * scale * 1.00002, spread:asset.spread * scale * 1.00002,
    swatches, mask };
}

function joinFootprints(parts){
  if(!parts.some(p=>p.splatFootprints))return undefined;
  const styles=[],dictionary=new Map(),count=parts.reduce((n,p)=>n+p.count,0),indices=new Uint16Array(count),frames=parts.some(p=>p.splatFootprints?.frames)?new Float32Array(count*6):undefined;let offset=0;
  for(const p of parts){const b=p.splatFootprints;if(b){
    const remap=b.styles.map(style=>{const key=JSON.stringify(style);if(!dictionary.has(key)){if(styles.length>=64)throw new RangeError('Instances exceed 64 footprint styles');dictionary.set(key,styles.push(style));}return dictionary.get(key)});
    for(let i=0;i<p.count;i++){const id=b.indices[i]??0;indices[offset+i]=id?remap[id-1]:0;}
    if(b.frames)frames.set(b.frames,offset*6);
  }offset+=p.count;}
  return Object.freeze({version:1,styles:Object.freeze(styles),indices,...(frames&&{frames})});
}
export function expandedEngraving(base,plan){
 const parts=[base,...plan.rows.map(r=>r.asset)];if(!parts.some(p=>p.engraving))return undefined;
 const count=parts.reduce((n,p)=>n+p.count,0),styles=[],keys=new Map(),indices=new Uint16Array(count),anchors=new Float32Array(count*3),restFrames=new Float32Array(count*6);let offset=0;
 for(const p of parts){const b=p.engraving;if(b){const remap=b.styles.map(s=>{const key=JSON.stringify(s);if(!keys.has(key)){if(styles.length>=16)throw new RangeError('Instances exceed 16 engraving styles');keys.set(key,styles.push(s));}return keys.get(key);});b.indices.forEach((id,i)=>indices[offset+i]=id?remap[id-1]:0);anchors.set(b.anchors,offset*3);restFrames.set(b.restFrames,offset*6);}offset+=p.count;}
 return {version:1,styles,indices,anchors,restFrames};
}
export function instancePlan(group) {
  const plan = plans.get(group);
  if (!plan) throw new TypeError('Expected instances from createSplatInstances');
  return plan;
}

export function createSplatInstances(prototypes, instances) {
  if (!prototypes || typeof prototypes !== 'object' || Array.isArray(prototypes) ||
      !Array.isArray(instances) || instances.length > 65535)
    throw new TypeError('Expected prototype table and authored instance array');
  const assets = new Map(), unique = new Map();
  let sharedCount = 0;
  for (const [id, world] of Object.entries(prototypes)) {
    const isPacked = world?.data instanceof Uint32Array;
    const stride = isPacked ? SPLAT_WORDS : 16;
    if (!name(id) || !(world?.data instanceof Float32Array || isPacked) || !Number.isSafeInteger(world.count) ||
        world.count <= 0 || world.count > maxCount || world.count * stride > world.data.length ||
        world.moving?.length || world.back?.length || world.anim || world.fine || world.pix ||
        world.surfaceData || world.paintCorrections || world.effectParticles?.length || world.sortRanges?.length)
      throw new TypeError('Expected a stationary baked splat prototype for ' + id);
    let asset = unique.get(world);
    if (!asset) {
      asset = { offset: sharedCount, ...bakedPrototype(world) };
      sharedCount += asset.count;
      if (sharedCount > maxCount) throw new RangeError('Too many shared splats');
      unique.set(world, asset);
    }
    assets.set(id, asset);
  }
  const ids = new Map(), rows = [];
  let count = 0;
  for (const raw of instances) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('Expected an authored splat instance');
    const row = placement(raw, assets);
    if (ids.has(row.authored.id)) throw new TypeError('Duplicate splat instance ' + row.authored.id);
    ids.set(row.authored.id, rows.length);
    rows.push({ ...row, start:count, index:rows.length });
    count += row.asset.count;
    if (count > maxCount) throw new RangeError('Too many logical splats');
  }
  const plan = { rows, assets:[...unique.values()], count, sharedCount, revision:0, orderRevision:0,
    hasOpticalSplats: rows.some(row => row.asset.opticalSplats),
    hasSplatFootprints: rows.some(row=>row.asset.splatFootprints),
    hasMaterialPixelStyles: rows.some(row => row.asset.materialPixelStyles) };
  const seen = new Uint32Array(rows.length);
  let stamp = 0;
  function commit(i, next) {
    const old = rows[i];
    next.start = old.start;
    next.index = old.index;
    next.version = ++plan.revision;
    if (next.authored.visible !== old.authored.visible || next.authored.front !== old.authored.front ||
        opacityOrderChanged(next.authored.opacity, old.authored.opacity) ||
        next.at.some((n,j)=>n!==old.at[j]) || next.matrix.some((n,j)=>n!==old.matrix[j])) plan.orderRevision++;
    rows[i] = next;
    return (next.snapshot = snapshot(next.authored));
  }
  const api = Object.freeze({
    count:instances.length, splats:count, sharedSplats:sharedCount,
    get(id) {
      const row = rows[ids.get(id)];
      return row ? (row.snapshot ??= snapshot(row.authored)) : undefined;
    },
    update(id, patch) {
      const i = ids.get(id), old = rows[i];
      if (!old || !patch || typeof patch !== 'object' || Array.isArray(patch) ||
          Object.hasOwn(patch, 'id') || Object.hasOwn(patch, 'prototype'))
        throw new TypeError('Updates need an existing instance and editable placement fields');
      return commit(i, placement(patch, assets, old));
    },
    updateTransforms(poses) {
      if (!Array.isArray(poses) || poses.length > rows.length)
        throw new TypeError('Expected a bounded list of instance transforms');
      if (++stamp === 0xffffffff) { seen.fill(0); stamp = 1; }
      let appearanceEdits;
      for (let p = 0; p < poses.length; p++) {
        const pose = poses[p];
        const i = ids.get(pose?.id);
        if (i === undefined || seen[i] === stamp) throw new TypeError('Instance transforms need distinct existing IDs');
        seen[i] = stamp;
        const { position, scale, appearance } = pose;
        if (position !== undefined && (!Number.isFinite(position?.[0]) || !Number.isFinite(position?.[1]) || !Number.isFinite(position?.[2])) ||
            scale !== undefined && (!Number.isFinite(scale) || scale < 1e-4 || scale > 1e4))
          throw new TypeError('Invalid splat instance ' + pose.id);
        const authored = rows[i].authored;
        const palette = appearance?.palette, damage = appearance?.damage;
        const paletteChanged = palette !== undefined && palette !== authored.palette;
        const damageChanged = damage !== undefined && damage !== authored.damage;
        if (paletteChanged || damageChanged) {
          const edit = {};
          if (paletteChanged) {
            edit.swatches = parsePalette(palette);
            edit.palette = { ...palette };
          }
          if (damageChanged) {
            edit.mask = parseDamage(damage);
            edit.damage = damage && { center: damage.center.slice(), radius: damage.radius };
          }
          (appearanceEdits ??= [])[p] = edit;
        }
      }
      let changedCount = 0;
      for (let p = 0; p < poses.length; p++) {
        const pose = poses[p];
        const row = rows[ids.get(pose.id)];
        const authored = row.authored;
        let changed = false, orderChanged = false, matrixDirty = false;
        const pos = pose.position;
        if (pos !== undefined) {
          const prev = authored.position;
          if (pos[0] !== prev[0] || pos[1] !== prev[1] || pos[2] !== prev[2]) {
            prev[0] = pos[0]; prev[1] = pos[1]; prev[2] = pos[2];
            const at = row.at;
            at[0] = pos[0]; at[1] = pos[1]; at[2] = pos[2];
            changed = true;
            orderChanged = true;
          }
        }
        const rot = pose.rotation;
        if (rot !== undefined) {
          const prev = authored.rotation;
          let diff = false;
          for (let k = 0; k < 9; k++) {
            if (rot[k] !== prev[k]) { diff = true; break; }
          }
          if (diff) {
            for (let k = 0; k < 9; k++) prev[k] = rot[k];
            row.diagonal = rot[0] === 1 && rot[1] === 0 && rot[2] === 0 &&
              rot[3] === 0 && rot[4] === 1 && rot[5] === 0 &&
              rot[6] === 0 && rot[7] === 0 && rot[8] === 1;
            matrixDirty = true;
            changed = true;
            orderChanged = true;
          }
        }
        const scale = pose.scale;
        if (scale !== undefined && scale !== authored.scale) {
          authored.scale = scale;
          row.extent = row.asset.extent * scale * 1.00002;
          row.spread = row.asset.spread * scale * 1.00002;
          matrixDirty = true;
          changed = true;
          orderChanged = true;
        }
        if (matrixDirty) {
          const r = authored.rotation, s = authored.scale, m = row.matrix;
          for (let k = 0; k < 9; k++) m[k] = r[k] * s;
        }
        if (changed) {
          const m = row.matrix, ac = row.asset.center, at = row.at, c = row.center;
          c[0] = m[0] * ac[0] + m[1] * ac[1] + m[2] * ac[2] + at[0];
          c[1] = m[3] * ac[0] + m[4] * ac[1] + m[5] * ac[2] + at[1];
          c[2] = m[6] * ac[0] + m[7] * ac[1] + m[8] * ac[2] + at[2];
        }
        const app = pose.appearance;
        if (app) {
          if (app.visible !== undefined && app.visible !== authored.visible) {
            authored.visible = app.visible;
            changed = true;
            orderChanged = true;
          }
          if (app.opacity !== undefined && app.opacity !== authored.opacity) {
            if (opacityOrderChanged(app.opacity, authored.opacity)) orderChanged = true;
            authored.opacity = app.opacity;
            changed = true;
          }
          if (app.front !== undefined && app.front !== authored.front) {
            authored.front = app.front;
            changed = true;
            orderChanged = true;
          }
        }
        const edit = appearanceEdits?.[p];
        if (edit?.palette !== undefined) {
          row.swatches = edit.swatches;
          authored.palette = edit.palette;
          changed = true;
        }
        if (edit?.damage !== undefined) {
          row.mask = edit.mask;
          authored.damage = edit.damage;
          changed = true;
        }
        if (changed) {
          row.snapshot = null;
          row.version = ++plan.revision;
          if (orderChanged) plan.orderRevision++;
          changedCount++;
        }
      }
      return changedCount;
    },
    owner(logicalIndex, baseCount = 0) {
      const local = logicalIndex - baseCount;
      if (!Number.isSafeInteger(logicalIndex) || !Number.isSafeInteger(baseCount) || baseCount < 0 || local < 0 || local >= count)
        return undefined;
      let lo = 0, hi = rows.length;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >>> 1;
        if (rows[mid].start <= local) lo = mid;
        else hi = mid;
      }
      const { start, authored } = rows[lo];
      return { id:authored.id, prototype:authored.prototype, splat:local - start };
    },
    flatten(base) { return flattened(base, plan); }
  });
  plans.set(api, plan);
  return api;
}

function transformed(out, row, start) {
  const { asset, matrix:a, at, authored, swatches, mask, diagonal } = row;
  const { opacity, visible } = authored, remap = new Map(swatches);
  for (let i = 0, j = start * 16; i < asset.count * 16; i += 16, j += 16) {
    const d = asset.data, x = d[i], y = d[i+1], z = d[i+2];
    const dx = x - mask?.[0], dy = y - mask?.[1], dz = z - mask?.[2];
    out[j] = a[0]*x + a[1]*y + a[2]*z + at[0];
    out[j+1] = a[3]*x + a[4]*y + a[5]*z + at[1];
    out[j+2] = a[6]*x + a[7]*y + a[8]*z + at[2];
    out[j+3] = !visible || y < -30 || mask && dx*dx + dy*dy + dz*dz <= mask[3] ? 0 : d[i+3] * opacity;
    const xx=d[i+4], xy=d[i+5], xz=d[i+6], yy=d[i+8], yz=d[i+9], zz=d[i+10];
    if (diagonal) {
      const s = a[0] * a[0];
      out[j+4]=xx*s; out[j+5]=xy*s; out[j+6]=xz*s;
      out[j+8]=yy*s; out[j+9]=yz*s; out[j+10]=zz*s;
    } else {
      for (let u=0; u<3; u++) {
        const m=u*3, p=a[m]*xx+a[m+1]*xy+a[m+2]*xz;
        const q=a[m]*xy+a[m+1]*yy+a[m+2]*yz, r=a[m]*xz+a[m+1]*yz+a[m+2]*zz;
        for (let v=u; v<3; v++) {
          const slot=u===0?4+v:u===1?7+v:10, n=v*3;
          out[j+slot]=p*a[n]+q*a[n+1]+r*a[n+2];
        }
      }
    }
    out[j+7] = remap.get(d[i+7]) ?? d[i+7];
    out[j+11] = d[i+11];
  }
}

function stampInstancePixelStyle(out, row, start) {
  const styles = row.asset.materialPixelStyles;
  if (!out || !styles) return;
  start *= 4;
  out.set(styles, start);
  if (!row.swatches.length) return;
  const remap = new Map(row.swatches);
  for (let i = start + 2; i < start + styles.length; i += 4) {
    out[i] = remap.get(out[i]) ?? out[i];
    out[i + 1] = remap.get(out[i + 1]) ?? out[i + 1];
  }
}

function stampInstanceNormals(out, { asset, authored: { rotation } }, start) {
  if (!out || !asset.normals) return;
  for (let i = 0, j = start * 3; i + 2 < asset.normals.length; i += 3, j += 3) {
    const x = asset.normals[i], y = asset.normals[i + 1], z = asset.normals[i + 2];
    for (let axis = 0; axis < 3; axis++) {
      const k = axis * 3;
      out[j + axis] = rotation[k] * x + rotation[k + 1] * y + rotation[k + 2] * z;
    }
  }
}

export function expandedFootprints(base,plan){
  return joinFootprints([base,...plan.rows.map(({asset,matrix})=>{
    const b=asset.splatFootprints;if(!b?.frames)return asset;
    const frames=b.frames.slice();for(let i=0;i<frames.length;i+=3){const x=frames[i],y=frames[i+1],z=frames[i+2];for(let a=0;a<3;a++)frames[i+a]=matrix[a*3]*x+matrix[a*3+1]*y+matrix[a*3+2]*z;}
    return {...asset,splatFootprints:{...b,frames}};
  })]);
}

function flattened(base, plan) {
  validateSize(base.count, plan);
  const count = base.count + plan.count, data = new Float32Array(count * 16);
  data.set(base.data.subarray(0, base.count * 16));
  for (const row of plan.rows) transformed(data, row, base.count + row.start);
  const metadata = base.renderMetadata ?? {};
  const objects = [...(metadata.objects ?? [null])], targets = [...(metadata.targets ?? [null])];
  const objectIds = new Uint32Array(count), targetIds = new Uint32Array(count);
  if (metadata.objectIds) objectIds.set(metadata.objectIds.subarray(0,base.count));
  if (metadata.targetIds) targetIds.set(metadata.targetIds.subarray(0,base.count));
  for (const row of plan.rows) {
    const { id } = row.authored, start = base.count + row.start, end = start + row.asset.count;
    objectIds.fill(objects.push(id)-1,start,end);
    targetIds.fill(targets.push({ entity:id })-1,start,end);
  }
  const renderMetadata = { ...metadata, objects, targets, objectIds, targetIds };
  if (metadata.normals || plan.assets.some(asset => asset.normals)) {
    const normals = renderMetadata.normals = new Float32Array(count * 3);
    if (metadata.normals) normals.set(metadata.normals.subarray(0, base.count * 3));
    for (const row of plan.rows) stampInstanceNormals(normals, row, base.count + row.start);
  }
  const result = { ...base, count, data, renderMetadata };
  const engraving=expandedEngraving(base,plan);if(engraving)result.engraving=engraving;
  const footprints=expandedFootprints(base,plan);
  if(footprints)result.splatFootprints=footprints;
  if (base.opticalSplats || plan.hasOpticalSplats) {
    const profiles = result.opticalSplats = new Float32Array(count * 12);
    if (base.opticalSplats) profiles.set(base.opticalSplats.subarray(0, base.count * 12));
    for (const row of plan.rows) if (row.asset.opticalSplats)
      profiles.set(row.asset.opticalSplats, (base.count + row.start) * 12);
  }
  if (base.materialPixelStyles || plan.hasMaterialPixelStyles) {
    const styles = result.materialPixelStyles = new Float32Array(count * 4);
    if (base.materialPixelStyles) styles.set(base.materialPixelStyles.subarray(0, base.count * 4));
    for (const row of plan.rows) stampInstancePixelStyle(styles, row, base.count + row.start);
  }
  for (const [key,stride] of [['fine',12],['pix',8]]) {
    if (!base[key]) continue;
    result[key] = new Float32Array(count * stride);
    result[key].set(base[key].subarray(0,base.count * stride));
  }
  return result;
}

export function validateSize(baseCount, plan) {
  if (baseCount + plan.count > maxCount || baseCount + plan.sharedCount > maxCount)
    throw new RangeError('Instances exceed the 24-bit splat address space');
}

export { transformed, stampInstancePixelStyle, stampInstanceNormals };
