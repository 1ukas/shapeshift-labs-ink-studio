import { captureTransparency } from './selective-transparency.mjs';
import { pixelAreaShader } from './gaussian-pixel-area.mjs';
import { gaussianFilter } from '../webgl/gaussian-filter.mjs';
import { TEXTURE_ROW as pageSplats } from '../page-bounds.mjs';
import { SPLAT_JOINT, SPLAT_TILE, TILE_GAP_DEPTH_PIXELS, TILE_GAP_PIXELS, TILE_MARGIN_PIXELS, TILE_OVERLAP, closeJointsWGSL, tileFrameWGSL } from '../splat-tiles.mjs';
import { splatRecordWGSL } from '../splat-record-wgsl.mjs';
import { coveredWgsl, drawnGroupBit, markWords, retestGroupBit, sides, surfaceGroupSplats, unseenSideWgsl } from './gaussian-page-cull.mjs';

export const sortTile = 256;
export const opaqueDepthTile = 4;
const lanes = sortTile / 2;
const shrinkOrdinary = (ray, local, contours, surface = false) => !ray && !local && !contours && !surface;
export const opacityBoundsTag = 128;
export const opacityBoundsSteps = 64;
export const gaussianOpacityCutoff = 0.004;
const compensatedOpacityCutoff = 1 / 65536;
const rayTag = 255;
const raySlotBit = '0x80000000u';
const raySlotMask = '0x7fffffffu';
const instanceSwapVectors = 8;
export const instanceFloats = 4 * (10 + instanceSwapVectors);
export const instanceBinding = (adapter, cullOpaque = false) => (cullOpaque ? 8 : 6) + (adapter?.textureViews?.length ?? 0);

export const pyramidBinding = 4;
export const listedBinding = adapter => instanceBinding(adapter) + 1;
export const marksBinding = adapter => listedBinding(adapter) + 1;
export const facingsBinding = adapter => marksBinding(adapter) + 1;
export const listing = { none: 0, seen: 1, uncovered: 2, waiting: 3 };
const drawnEntry = '0xffffffff';

const discPlaneReach = 1.2;
const discCoreDensity = 0.55;
const discRimDensity = 0.25;
const discRimDepthPixels = 0.5;

const tileIdBit = 512;
const tieShift = 10;
const tieBits = 32 - tieShift;
const tieReach = 1e-5;
// Turns per metre, oblique so that neighbours on a grid never share a tie.
const tieDirection = [0.271, 0.317, 0.233];

export const surfaceIdWgsl = /* wgsl */ `
fn packSurfaceId(index: u32, selfLit: bool) -> f32 {
  return f32((index & 255u) | select(0u, 256u, selfLit));
}
fn unpackSurfaceId(packed: f32) -> vec2u {
  let bits = u32(round(packed));
  return vec2u(bits & 255u, (bits >> 8u) & 1u);
}
fn packNormal(n: vec3f) -> vec2f {
  let p = n.xy / max(abs(n.x) + abs(n.y) + abs(n.z), 1e-12);
  let folded = select(p, (1.0 - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0)), n.z < 0.0);
  return folded * 0.5 + 0.5;
}
fn unpackNormal(packed: vec2f) -> vec3f {
  let f = packed * 2.0 - 1.0;
  var n = vec3f(f, 1.0 - abs(f.x) - abs(f.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  return normalize(n);
}
`;

const surfaceNormalWgsl = /* wgsl */ `
fn surfaceNormal(cov: mat3x3f, toEye: vec3f) -> vec3f {
  let tr = cov[0][0] + cov[1][1] + cov[2][2];
  let f2 = dot(cov[0], cov[0]) + dot(cov[1], cov[1]) + dot(cov[2], cov[2]);
  let wide = (4.0 * tr + sqrt(max(24.0 * f2 - 8.0 * tr * tr, 0.0))) / 12.0;
  let axis = mat3x3f(
    vec3f(wide, 0.0, 0.0) - cov[0],
    vec3f(0.0, wide, 0.0) - cov[1],
    vec3f(0.0, 0.0, wide) - cov[2]
  );
  var n: vec3f;
  var diag: f32;
  if (axis[0][0] >= axis[1][1] && axis[0][0] >= axis[2][2]) {
    n = axis[0];
    diag = axis[0][0];
  } else if (axis[1][1] >= axis[2][2]) {
    n = axis[1];
    diag = axis[1][1];
  } else {
    n = axis[2];
    diag = axis[2][2];
  }
  if (diag < 0.1 * wide) { return toEye; }
  let len2 = dot(n, n);
  if (len2 <= 1e-12) { return vec3f(0.0, 1.0, 0.0); }
  let unit = n * inverseSqrt(len2);
  return select(unit, -unit, dot(unit, toEye) < 0.0);
}
`;

const camera = (ray, local, contours, art, surface = false) => /* wgsl */ `
struct Camera {
  view: mat4x4f,
  viewport: vec4f, // half width, half height, focal length in pixels, orthographic flag
  clip: vec4f,
  ${art ? 'art: vec4f, sun: vec4f,' : ''}
}
struct Ellipse {
  center: vec2f,
  axisX: vec2f,
  axisY: vec2f,
  rgb: u32,
  alpha: f32,
  ${ray ? "rayX: vec4f, rayY: vec4f, rayZ: vec4f," : ""}
  ${local ? "localDepth: vec4f," : ""}
  ${contours ? 'nativeCenter: vec2f, nativeX: vec2f, nativeY: vec2f, opacity: f32, shade: f32,' : ''}
  ${surface ? 'normal: vec2f, surfaceId: u32, opacity: f32, planeReach: f32, depth: f32,' : ''}
}
@group(0) @binding(0) var<uniform> camera: Camera;
`;

// One reservation per workgroup in the shared visible list. The source index
// stays with the key so scheduling cannot change the order of equal depths.
const perspective = local => /* wgsl */ `
fn limits(x: f32, z: f32, variance: f32, crossTerm: f32, zz: f32, focal: f32) -> vec2f {
  let a = z*z - 9.0*zz;
  let b = x*z - 9.0*crossTerm;
  let halfWidth = sqrt(max(0.0,9.0*(z*z*variance-2.0*z*x*crossTerm+x*x*zz-9.0*(variance*zz-crossTerm*crossTerm))));
  return (b+vec2f(-halfWidth,halfWidth))*focal/a;
}
fn whiten(cov: mat3x3f) -> mat3x3f {
  let eps = max(max(cov[0].x,cov[1].y),max(cov[2].z,1e-30))*1e-7;
  let a = sqrt(max(cov[0].x,eps));
  let b = cov[0].y/a;
  let c = cov[0].z/a;
  let d = sqrt(max(cov[1].y-b*b,eps));
  let e = (cov[1].z-b*c)/d;
  let f = sqrt(max(cov[2].z-c*c-e*e,eps));
  return mat3x3f(vec3f(a,b,c),vec3f(0,d,e),vec3f(0,0,f));
}
fn perspectiveEllipse(center: vec3f, cov: mat3x3f, variance: f32, rgb: u32, alpha: f32) -> Ellipse {
  let viewport = camera.viewport.xy;
  let focal = camera.viewport.z;
  let blur = variance*pow(center.z/focal,2.0);
  let L = whiten(cov+mat3x3f(vec3f(blur,0,0),vec3f(0,blur,0),vec3f(0)));
  let c = L*transpose(L);
  var lo = -viewport;
  var hi = viewport;
  if (center.z - 3.0*sqrt(c[2].z) > camera.clip.x) {
    let x = limits(center.x,center.z,c[0].x,c[0].z,c[2].z,focal);
    let y = limits(center.y,center.z,c[1].y,c[1].z,c[2].z,focal);
    lo = max(lo,vec2f(x.x,y.x));
    hi = min(hi,vec2f(x.y,y.y));
  }
  var empty: Ellipse;
  if (any(hi <= lo)) { return empty; }
  let a = L[0].x;
  let b = L[0].y;
  let c0 = L[0].z;
  let d = L[1].y;
  let e = L[1].z;
  let f = L[2].z;
  let x = vec3f(1.0/a,0,0);
  let y = vec3f(-b/(a*d),1.0/d,0);
  let z = vec3f((b*e-c0*d)/(a*d*f),-e/(d*f),1.0/f);
  let halfWidth = (hi-lo)*.5;
  return Ellipse((hi+lo)*.5,vec2f(halfWidth.x,0),vec2f(0,halfWidth.y),rgb | (${rayTag}u << 24u),alpha,
    vec4f(x,dot(x,center)),vec4f(y,dot(y,center)),vec4f(z,dot(z,center))${local ? ",vec4f(0)" : ""});
}
`;

const packedPointReader = /* wgsl */ `
struct Chunk {
  identity: vec4u,
  origin: vec4f,
  step: vec4f,
  records: array<vec4u>,
}
fn loadPoint(index: u32) -> Point {
  let record = chunk.records[index];
  let tag = record.w >> 24u;
  if (tag == 255u) {
    let offset = chunk.identity.z + 3u * chunk.identity.w + 4u * record.x;
    return Point(bitcast<vec4f>(chunk.records[offset]), bitcast<vec4f>(chunk.records[offset+1u]),
      bitcast<vec4f>(chunk.records[offset+2u]), bitcast<vec4f>(chunk.records[offset+3u]));
  }
  var position = bitcast<vec3f>(record.xyz);
  var pigment = record.w & 0xffffffu;
  var shape = tag;
  if (tag == 254u) {
    let cell = vec3f(vec3u(record.x & 65535u, record.x >> 16u, record.y & 65535u));
    position = fma(cell,chunk.step.xyz,chunk.origin.xyz);
    pigment = record.z;
    shape = record.y >> 16u;
  }
  let offset = chunk.identity.z + 3u * shape;
  let a = bitcast<vec4f>(chunk.records[offset]);
  return Point(vec4f(position,a.x),vec4f(a.yzw,f32(pigment)),
    bitcast<vec4f>(chunk.records[offset+1u]),bitcast<vec4f>(chunk.records[offset+2u]));
}
`;

const opaqueClip = /* wgsl */ `
fn opaqueClipDepth(eyeDepth: f32) -> f32 {
  let z = -eyeDepth * opaqueProjection.x + opaqueProjection.y;
  let w = -eyeDepth * opaqueProjection.z + opaqueProjection.w;
  return clamp((z + w) * .5 / w, 0.0, 1.0);
}
`;

const opaqueCull = /* wgsl */ `
struct Cluster { lo: vec4f, hi: vec4f }
@group(0) @binding(5) var<storage,read> bounds: array<Cluster>;
@group(0) @binding(6) var maximumDepth: texture_2d<f32>;
@group(0) @binding(7) var<uniform> opaqueProjection: vec4f;
${opaqueClip}
var<workgroup> rejected: u32;

fn hidden(group: u32) -> bool {
  let cluster = bounds[group];
  if (cluster.hi.w == 0.0) { return false; }
  let perspective = camera.viewport.w == 0.0;
  let focal = camera.viewport.z;
  let screen = camera.viewport.xy;
  let position = max(abs(cluster.lo.xyz),abs(cluster.hi.xyz));
  let slack = 2e-6*(1.0+position.x+position.y+position.z+
    abs(camera.view[3].x)+abs(camera.view[3].y)+abs(camera.view[3].z));
  let midpoint = (cluster.lo.xyz+cluster.hi.xyz)*.5;
  let half = (cluster.hi.xyz-cluster.lo.xyz)*.5;
  let center = (camera.view*vec4f(midpoint,1.0)).xyz;
  let extent = abs(camera.view[0].xyz)*half.x+abs(camera.view[1].xyz)*half.y+
    abs(camera.view[2].xyz)*half.z+vec3f(slack);
  let nearest = -center.z-extent.z;
  if (!(nearest > camera.clip.x && nearest > 0.0)) { return false; }
  let far = -center.z+extent.z;
  var lo = center.xy-extent.xy;
  var hi = center.xy+extent.xy;
  if (perspective) {
    lo /= select(vec2f(nearest),vec2f(far),lo>=vec2f(0));
    hi /= select(vec2f(far),vec2f(nearest),hi>=vec2f(0));
  }
  let slope = select(vec2f(0),max(abs(lo),abs(hi)),perspective);
  let basis = select(1.0,1.0/nearest,perspective);
  let derivative = focal*basis;
  let blur = select(.3,camera.clip.z,camera.clip.z>=0.0);
  let radius = 6.01*sqrt(cluster.lo.w * derivative*derivative * (1.0+slope*slope) + blur);
  let pad = radius + 1.0;
  let low = max(vec2f(0),vec2f(lo.x,-hi.y)*focal+screen-pad);
  let high = min(2.0*screen-1.0,vec2f(hi.x,-lo.y)*focal+screen+pad);
  if (!all(low<=high)) { return false; }
  let start = vec2u(low)/${opaqueDepthTile}u;
  let end = vec2u(high)/${opaqueDepthTile}u;
  let span = end-start;
  let mip = min(firstLeadingBit(max(1u,max(span.x,span.y))),textureNumLevels(maximumDepth)-1u);
  let a = vec2i(start>>vec2u(mip));
  let b = vec2i(end>>vec2u(mip));
  let step = select(0u,1u,any(b-a>vec2i(1)));
  let firstTile = a >> vec2u(step);
  let lastTile = b >> vec2u(step);
  let level = i32(mip+step);
  let farthest = max(max(textureLoad(maximumDepth,firstTile,level).x,textureLoad(maximumDepth,lastTile,level).x),
    max(textureLoad(maximumDepth,vec2i(firstTile.x,lastTile.y),level).x,textureLoad(maximumDepth,vec2i(lastTile.x,firstTile.y),level).x));
  return farthest + 2e-6 < opaqueClipDepth(nearest);
}
`;

const instanceReader = (adapter, cullOpaque = false, surface = false) => /* wgsl */ `
struct Chunk {
  identity: vec4u,
  points: array<Point>,
}
struct Instance {
  span: vec4u,
  at: vec4f,
  row0: vec4f,
  row1: vec4f,
  row2: vec4f,
  prevAt: vec4f,
  prevRow0: vec4f,
  prevRow1: vec4f,
  prevRow2: vec4f,
  mask: vec4f,
  swaps: array<vec4f, ${instanceSwapVectors}>,
}
struct Instances {
  identity: vec4u,
  records: array<Instance>,
}
@group(0) @binding(${instanceBinding(adapter, cullOpaque)}) var<storage, read> instances: Instances;

${surface ? `fn instancePoint(index: u32) -> SurfacePoint {
  var lo = 0u;
  var hi = identity.w - 1u;
  while (lo < hi) {
    let mid = (lo + hi + 1u) / 2u;
    if (instances.records[mid].span.x <= index) { lo = mid; } else { hi = mid - 1u; }
  }
  let span = instances.records[lo].span;
  let at = instances.records[lo].at;
  let mask = instances.records[lo].mask;
  var sp = unpackPoint(chunk.points[span.y + index - span.x], 0u, false);
  let local = sp.pos;
  let offset = local - mask.xyz;
  sp.alpha = select(sp.alpha, 0.0, dot(offset, offset) <= mask.w);
  opacity = at.w;
  let basis = mat3x3f(instances.records[lo].row0.xyz, instances.records[lo].row1.xyz, instances.records[lo].row2.xyz);
  let turn = transpose(basis);
  var position = local * basis + at.xyz;
  var world = turn * sp.cov * basis;
  let prevAt = instances.records[lo].prevAt;
  if (prevAt.w < 1.0) {
    let prevBasis = mat3x3f(instances.records[lo].prevRow0.xyz, instances.records[lo].prevRow1.xyz, instances.records[lo].prevRow2.xyz);
    position = mix(local * prevBasis + prevAt.xyz, position, prevAt.w);
    let prevWorld = transpose(prevBasis) * sp.cov * prevBasis;
    world = mat3x3f(mix(prevWorld[0], world[0], prevAt.w), mix(prevWorld[1], world[1], prevAt.w), mix(prevWorld[2], world[2], prevAt.w));
  }
  var color = f32(sp.color);
  for (var k = 0u; k < span.z; k++) {
    let swap = instances.records[lo].swaps[k / 2u];
    let pair = select(swap.xy, swap.zw, (k & 1u) == 1u);
    if (color == pair.x) {
      color = pair.y;
      break;
    }
  }
  sp.pos = position;
  sp.cov = world;
  sp.color = u32(max(color, 0.0) + 0.5);
  sp.normal = vec3f(0.0);
  sp.hasNormal = false;
  sp.shellSlot = 0u;
  return sp;
}

fn loadPoint(index: u32, isRubble: bool) -> SurfacePoint {
  if (instances.identity.w > 0u) { return instancePoint(index); }
  var sp = unpackPoint(chunk.points[index], chunk.identity.w + (index / ${pageSplats}u), isRubble);
  return sp;
}` : `fn instancePoint(index: u32) -> Point {
  var lo = 0u;
  var hi = identity.w - 1u;
  while (lo < hi) {
    let mid = (lo + hi + 1u) / 2u;
    if (instances.records[mid].span.x <= index) { lo = mid; } else { hi = mid - 1u; }
  }
  let span = instances.records[lo].span;
  let at = instances.records[lo].at;
  let mask = instances.records[lo].mask;
  var point = chunk.points[span.y + index - span.x];
  let local = point.position.xyz;
  let offset = local - mask.xyz;
  let alpha = select(point.position.w, 0.0, dot(offset, offset) <= mask.w);
  opacity = at.w;
  let basis = mat3x3f(instances.records[lo].row0.xyz, instances.records[lo].row1.xyz, instances.records[lo].row2.xyz);
  let covariance = covarianceOf(point);
  var position = local * basis + at.xyz;
  var world = transpose(basis) * covariance * basis;
  let prevAt = instances.records[lo].prevAt;
  if (prevAt.w < 1.0) {
    let prevBasis = mat3x3f(instances.records[lo].prevRow0.xyz, instances.records[lo].prevRow1.xyz, instances.records[lo].prevRow2.xyz);
    position = mix(local * prevBasis + prevAt.xyz, position, prevAt.w);
    let prevWorld = transpose(prevBasis) * covariance * prevBasis;
    world = mat3x3f(mix(prevWorld[0], world[0], prevAt.w), mix(prevWorld[1], world[1], prevAt.w), mix(prevWorld[2], world[2], prevAt.w));
  }
  var color = point.covariance0.w;
  for (var k = 0u; k < span.z; k++) {
    let swap = instances.records[lo].swaps[k / 2u];
    let pair = select(swap.xy, swap.zw, (k & 1u) == 1u);
    if (color == pair.x) {
      color = pair.y;
      break;
    }
  }
  point.position = vec4f(position, alpha);
  point.covariance0 = vec4f(world[0], color);
  point.covariance1 = vec4f(world[1].y, world[1].z, world[2].z, point.covariance1.w);
  point.extra = vec4f(0);
  return point;
}

fn loadPoint(index: u32) -> Point {
  if (identity.w > 0u) { return instancePoint(index); }
  return chunk.points[index];
}`}
`;

const surfaceTargets = adapter => /* wgsl */ `
${coveredWgsl(pyramidBinding)}
struct Listed { count: u32, waiting: atomic<u32>, groups: array<u32> }
@group(0) @binding(${listedBinding(adapter)}) var<storage, read_write> listed: Listed;
@group(0) @binding(${marksBinding(adapter)}) var<storage, read_write> marks: array<u32>;

${unseenSideWgsl(facingsBinding(adapter))}
var<workgroup> unseen: array<atomic<u32>, ${markWords}>;
var<workgroup> seen: array<atomic<u32>, ${markWords}>;
struct Strip { corners: u32, count: atomic<u32>, spare: vec2u }
struct Draw { tiles: Strip, discs: Strip, loaded: atomic<u32>, taken: atomic<u32> }
@group(0) @binding(3) var<storage, read_write> draw: Draw;
@group(1) @binding(0) var<uniform> phase: vec4u;
var<workgroup> loaded: atomic<u32>;
var<workgroup> first: vec2u;
var<workgroup> fits: bool;
var<workgroup> isWaiting: bool;
var<workgroup> groupTotal: u32;
var<workgroup> kept: array<atomic<u32>, 8>;
fn keptBefore(kind: u32, end: u32) -> u32 {
  var count = 0u;
  for (var word = 0u; word * 32u < end; word++) {
    let bits = min(32u, end - word * 32u);
    count += countOneBits(atomicLoad(&kept[kind * 4u + word]) & (0xffffffffu >> (32u - bits)));
  }
  return count;
}
`;

// Tiles fill the ellipses from the front and discs from the back. A listed group without room waits for the next round of the same frame.
const surfaceMain = adapter => /* wgsl */ `
fn projectGroup(at: u32, lane: u32) {
  if (lane < 8u) { atomicStore(&kept[lane], 0u); }
  if (lane < ${markWords}u) {
    atomicStore(&seen[lane], 0u);
    atomicStore(&unseen[lane], 0u);
  }
  if (lane == 0u) { atomicStore(&loaded, 0u); }
  workgroupBarrier();
  opacity = 1.0;
  let isSecond = phase.x >= ${listing.uncovered}u;
  let bit = 1u << (lane % 32u);
  var group = at;
  var wasSeen = false;
  var isDrawn = false;
  var isRetested = false;
  if (phase.x != ${listing.none}u) {
    let entry = listed.groups[at];
    group = entry & ${retestGroupBit - 1}u;
    wasSeen = (marks[group * ${markWords}u + lane / 32u] & bit) != 0u;
    isDrawn = isSecond && wasSeen && (entry & ${drawnGroupBit}u) != 0u;
    isRetested = (entry & ${retestGroupBit}u) != 0u;
  }
  ${adapter?.hidesBacks ? `if (isSecond && lane < ${sides}u && hidesBacks()) {
    let splats = unseenSide(group, lane, eyePosition());
    for (var word = 0u; word < ${markWords}u; word++) { atomicOr(&unseen[word], splats[word]); }
  }
  workgroupBarrier();` : ''}
  let isTurnedAway = (atomicLoad(&unseen[lane / 32u]) & bit) != 0u;
  let source = group * ${surfaceGroupSplats}u + lane;
  var ellipse: Ellipse;
  var isSeen = isDrawn && !isTurnedAway;
  if (source < identity.z && (wasSeen || phase.x != ${listing.seen}u) && (!isDrawn || isRetested) && !isTurnedAway) {
    atomicAdd(&loaded, 1u);
    var point = loadPoint(source, identity.x == ${0x080000}u);
    surfaceIndex = point.color & 255u;
    surfaceSelfLit = point.selfLit;
    ${adapter ? 'point = adaptPoint(point, identity.x);' : ''}
    let xyz = (camera.view * vec4f(point.pos, 1.0)).xyz;
    isSeen = point.alpha > 0.0 && !(isSecond && isCovered(xyz, vec3f(reachOf(point, xyz))));
    if (isSeen && !isDrawn) { ellipse = project(point, xyz, -xyz.z); }
  }
  let isVisible = ellipse.alpha > 0.0;
  if (isVisible || (isSeen && isDrawn)) { atomicOr(&seen[lane / 32u], bit); }
  let kind = select(1u, 0u, (ellipse.surfaceId & ${tileIdBit}u) != 0u);
  if (isVisible) { atomicOr(&kept[kind * 4u + lane / 32u], 1u << (lane % 32u)); }
  workgroupBarrier();
  storageBarrier();
  if (lane == 0u) {
    let counts = vec2u(keptBefore(0u, ${surfaceGroupSplats}u), keptBefore(1u, ${surfaceGroupSplats}u));
    atomicAdd(&draw.loaded, atomicLoad(&loaded));
    let total = counts.x + counts.y;
    fits = total == 0u || atomicAdd(&draw.taken, total) + total <= arrayLength(&ellipses);
    if (!fits) { atomicStore(&listed.waiting, 1u); }
    if (fits && counts.x > 0u) { first.x = atomicAdd(&draw.tiles.count, counts.x); }
    if (fits && counts.y > 0u) { first.y = atomicAdd(&draw.discs.count, counts.y); }
  }
  let hasRoom = workgroupUniformLoad(&fits);
  if (lane < ${markWords}u && phase.x != ${listing.none}u && isSecond == hasRoom) {
    marks[group * ${markWords}u + lane] = select(0u, atomicLoad(&seen[lane]), isSecond);
  }
  if (lane == 0u && isSecond && hasRoom) { listed.groups[at] = ${drawnEntry}u; }
  if (isVisible && hasRoom) {
    let rank = first[kind] + keptBefore(kind, lane);
    ellipses[select(rank, arrayLength(&ellipses) - 1u - rank, kind == 1u)] = ellipse;
  }
  workgroupBarrier();
}

// A fixed number of workgroups share however many groups the GPU listed, since an indirect dispatch costs more than the whole pass.
@compute @workgroup_size(${surfaceGroupSplats})
fn main(@builtin(workgroup_id) group: vec3u, @builtin(num_workgroups) workers: vec3u, @builtin(local_invocation_index) lane: u32) {
  identity = select(chunk.identity, instances.identity, instances.identity.w > 0u);
  if (lane == 0u) {
    groupTotal = (identity.z + ${surfaceGroupSplats - 1}u) / ${surfaceGroupSplats}u;
    if (phase.x != ${listing.none}u) { groupTotal = select(0u, listed.count, phase.x != ${listing.waiting}u || atomicLoad(&listed.waiting) != 0u); }
  }
  let total = workgroupUniformLoad(&groupTotal);
  for (var i = group.x; i < total; i += workers.x) {
    if (lane == 0u) { isWaiting = phase.x != ${listing.waiting}u || listed.groups[i] != ${drawnEntry}u; }
    if (workgroupUniformLoad(&isWaiting)) { projectGroup(i, lane); }
  }
}
`;

export const projectionShader = (ray = false, local = false, contours = false, adapter, art = contours, packed = false, radix = false,
  cullOpaque = false, surface = false) =>
  camera(ray, local, contours, art, surface) + (ray ? perspective(local) : '') + (cullOpaque ? opaqueCull : '') + (surface || adapter?.surface ? surfaceNormalWgsl : '') + (surface ? surfaceIdWgsl + tileFrameWGSL + closeJointsWGSL + splatRecordWGSL : '') + /* wgsl */ `
${surface ? `struct Point {
  w0: vec4u,
  w1: vec4u,
}
struct SurfacePoint {
  pos: vec3f,
  alpha: f32,
  cov: mat3x3f,
  basis: mat3x3f,
  scales: vec3f,
  normal: vec3f,
  color: u32,
  opacity: f32,
  flags: u32,
  shellSlot: u32,
  page: u32,
  hasNormal: bool,
  isTile: bool,
  selfLit: bool,
  made: vec3f,
  tie: u32,
}
fn tieOf(position: vec3f) -> u32 {
  return u32(fract(dot(position, vec3f(${tieDirection.join(', ')}))) * ${2 ** tieBits - 1}.0);
}
fn unpackPoint(raw: Point, page: u32, isRubble: bool) -> SurfacePoint {
  let w3 = raw.w0.w;
  let w4 = raw.w1.x;
  let w5 = raw.w1.y;
  let w6 = raw.w1.z;
  let w7 = raw.w1.w;
  let pos = vec3f(bitcast<f32>(raw.w0.x), bitcast<f32>(raw.w0.y), bitcast<f32>(raw.w0.z));
  let s = recScales(w4, w5);
  var basis = mat3x3f(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0, 0.0, 1.0));
  var cov = mat3x3f(vec3f(s.x * s.x, 0.0, 0.0), vec3f(0.0, s.y * s.y, 0.0), vec3f(0.0, 0.0, s.z * s.z));
  var normal = vec3f(0.0);
  var hasNormal = false;
  var made = vec3f(0.0);
  if (isRubble) {
    made = vec3f(recUf16(w4 & REC_RUBBLE_DEEP_MASK), f32((w3 >> REC_RUBBLE_TAG_SHIFT) & REC_RUBBLE_TAG_MASK), f32(w3 & REC_RUBBLE_INDEX_MASK));
  } else {
    basis = recBasis(w3, w4);
    hasNormal = (w7 & REC_FLAG_HAS_NORMAL) != 0u;
    normal = select(vec3f(0.0), basis[2], hasNormal);
    cov = recCov(basis, s);
  }
  return SurfacePoint(pos, recAlpha(w6, w7), cov, basis, s, normal, recColor(w6), recOpacity(w7), w7, recShell(w7), page, hasNormal, (w7 & REC_FLAG_TILE) != 0u, (w7 & REC_FLAG_EMISSIVE) != 0u, made, tieOf(pos));
}
fn isTile(point: SurfacePoint) -> bool { return point.isTile; }
fn covarianceOf(point: SurfacePoint) -> mat3x3f { return point.cov; }` : `struct Point {
  position: vec4f,
  covariance0: vec4f,
  covariance1: vec4f,
  extra: vec4f,
}
fn covarianceOf(point: Point) -> mat3x3f {
  let a = point.covariance0.xyz;
  let b = point.covariance1.xyz;
  return mat3x3f(a, vec3f(a.y, b.x, b.y), vec3f(a.z, b.y, b.z));
}
fn isTile(point: Point) -> bool {
  let code = u32(max(point.covariance1.w, 0.0));
  return (code & ${SPLAT_TILE}u) != 0u && (code & 15u) == 0u;
}`}
${adapter?.shader ?? ''}
${packed ? packedPointReader : instanceReader(adapter, cullOpaque, surface)}
@group(0) @binding(1) var<storage, read> chunk: Chunk;
@group(0) @binding(2) var<storage, read_write> ellipses: array<Ellipse>;
${surface ? surfaceTargets(adapter) : `@group(0) @binding(3) var<storage, read_write> keys: array<vec4u>;
${radix ? '@group(1) @binding(0) var<uniform> sourceOffset: vec4u;' : ''}
@group(0) @binding(4) var<storage, read_write> draw: array<atomic<u32>, 4>;
var<workgroup> visible: atomic<u32>;
var<workgroup> first: u32;`}
var<private> identity: vec4u;
var<private> opacity: f32 = 1.0;
${surface || adapter?.surface ? 'var<private> surfaceIndex: u32 = 0u;\nvar<private> surfaceSelfLit: bool = false;' : ''}

${surface ? `fn reachOf(point: SurfacePoint, xyz: vec3f) -> f32 {
  if (point.isTile) {
    return length(closeJoints(recJoint(point.flags), point.basis[0], point.basis[1], point.scales.xy, length(xyz)));
  }
  return 3.0 * sqrt(max(point.cov[0].x + point.cov[1].y + point.cov[2].z, 0.0));
}
fn packedSurfaceId(point: SurfacePoint) -> u32 {
  return (surfaceIndex & 255u) | select(0u, 256u, surfaceSelfLit) | (point.tie << ${tieShift}u);
}
fn projectTile(point: SurfacePoint, xyz: vec3f, depth: f32) -> Ellipse {
  var ellipse: Ellipse;
  let focal = camera.viewport.z;
  let viewport = camera.viewport.xy;
  let turn = mat3x3f(camera.view[0].xyz, camera.view[1].xyz, camera.view[2].xyz);
  let outward = -(xyz * turn);
  let nRaw = point.basis[2];
  let n = select(nRaw, -nRaw, dot(nRaw, outward) < 0.0);
  let u = point.basis[0];
  let v = point.basis[1];
  let halves = closeJoints(recJoint(point.flags), u, v, point.scales.xy, length(xyz));
  let reach = length(halves);
  if (reach <= 0.0 || point.alpha * opacity < ${gaussianOpacityCutoff} || depth + reach < camera.clip.x || depth - reach > camera.clip.y ||
      any(abs(xyz.xy) * focal - depth * viewport > reach * sqrt(focal * focal + viewport * viewport))) { return ellipse; }
  let along = turn * u * halves.x;
  return Ellipse(xyz.xy, vec2f(depth, halves.y), along.xy, bitcast<u32>(along.z), point.alpha,
    packNormal(n), packedSurfaceId(point) | ${tileIdBit}u, opacity, 0.0, depth);
}` : ''}

fn project(point: ${surface ? 'SurfacePoint' : 'Point'}, xyz: vec3f, depth: f32) -> Ellipse {
  ${surface ? 'if (identity.y == 0u && camera.viewport.w == 0.0 && isTile(point)) { return projectTile(point, xyz, depth); }' : ''}
  var ellipse: Ellipse;
  if (!(depth >= camera.clip.x && depth <= camera.clip.y)) { return ellipse; }
  let style = ${surface ? '0u' : 'select(0u,u32(point.covariance1.w),identity.y != 0u)'};
  let pixelArea = camera.clip.w == 2.0 && style == 0u;
  let compensated = camera.clip.w == 1.0${ray ? ' || camera.clip.w == 5.0' : ''};
  let minimum = select(${gaussianOpacityCutoff}, ${compensatedOpacityCutoff}, compensated || pixelArea);
  if (${surface ? 'point.alpha' : 'point.position.w'} * opacity < minimum) { return ellipse; }
  let viewport = camera.viewport.xy;
  let focal = camera.viewport.z;
  let perspective = camera.viewport.w == 0.0;
  let pixelScale = select(focal, focal / depth, perspective);
  let center = xyz.xy * pixelScale;
  let right = vec3f(camera.view[0].x, camera.view[1].x, camera.view[2].x);
  let up = vec3f(camera.view[0].y, camera.view[1].y, camera.view[2].y);
  let back = vec3f(camera.view[0].z, camera.view[1].z, camera.view[2].z);
  // Bound the perspective Jacobian at the screen edges while keeping the true center for culling.
  let rawSlope = xyz.xy / depth;
  let slope = select(clamp(rawSlope, -1.3 * viewport / focal, 1.3 * viewport / focal), rawSlope, (compensated || pixelArea) ${ray ? '|| perspective' : ''});
  let jx = pixelScale * (right + select(vec3f(0), back * slope.x, perspective));
  let jy = pixelScale * (up + select(vec3f(0), back * slope.y, perspective));
  let covariance = covarianceOf(point);
  let covX = covariance * jx;
  let covY = covariance * jy;
  let rawXX = dot(jx, covX);
  let xy = dot(jy, covX);
  let rawYY = dot(jy, covY);
  let variance = select(select(.3,camera.clip.z,camera.clip.z >= 0.0),0.0,pixelArea);
  let det = max(0.0,rawXX*rawYY - xy*xy);
  let change = variance * (max(0.0,rawXX+rawYY) + variance);
  var alpha = ${surface ? 'point.alpha' : `point.position.w${contours ? '' : ' * opacity'}`};
  if (compensated && change > 0.0) { alpha *= sqrt(det/(det+change)); }
  if (!(alpha >= minimum)) { return ellipse; }
  ${contours ? 'let flags = select(u32(point.covariance1.w + 0.5),0u,identity.y != 0u);' : ''}
  ${shrinkOrdinary(ray, local, contours, surface) ? 'var' : 'let'} rgb = ${surface ? 'point.color' : `u32(point.covariance0.w) | (style << 24u) ${contours ? '| (((flags >> 4u) & 1u) << 31u)' : ''}`};
  let reach = ${surface ? '3.0' : 'select(3.0,point.extra.x,style > 0u)'};
  ${ray ? `
  if (perspective && style == 0u) {
    var useRay = camera.clip.w < 4.0;
    if (!useRay) {
      // Within the 3-sigma ellipsoid, perspective scales the affine
      // offset by depth/(depth + deltaZ). Bound the resulting pixel shift.
      let excursionSquared = 9.0*max(0.0,dot(back,covariance*back));
      let nearest = depth - sqrt(excursionSquared);
      useRay = nearest <= camera.clip.x || 9.0*max(0.0,rawXX+rawYY+2.0*variance)*excursionSquared >
        ${gaussianFilter.perspectiveErrorSquared}*nearest*nearest;
    }
    if (useRay) {
      let basis = mat3x3f(right,up,-back);
      return perspectiveEllipse(vec3f(xyz.xy,depth),transpose(basis)*covariance*basis,variance,rgb,alpha);
    }
  }` : ''}
  let xx = rawXX + variance;
  let yy = rawYY + variance;
  if (!(xx > 0.0 && yy > 0.0)) { return ellipse; }
  let extent = select(reach * sqrt(vec2f(xx, yy)),5.0*sqrt(vec2f(xx, yy)) + .5,pixelArea);
  ${contours ? `
  let nativeViewport = viewport * .5;
  var nativeCenter = center * .5;
  if ((flags & 15u) == 1u) {
    nativeCenter = floor(nativeCenter + nativeViewport) + .5 - nativeViewport;
  }
  let nativeXX = rawXX * .25 + variance;
  let nativeYY = rawYY * .25 + variance;
  let nativeXY = xy * .25;
  let nativeExtent = reach * sqrt(vec2f(nativeXX, nativeYY));
  if (any(abs(center) - extent >= viewport) && any(abs(nativeCenter) - nativeExtent >= nativeViewport)) { return ellipse; }
  let nativeTrace = (nativeXX + nativeYY) * .5;
  let nativeGap = length(vec2f((nativeXX - nativeYY) * .5, nativeXY));
  let nativeMajor = nativeTrace + nativeGap;
  let nativeMinor = (nativeXX * nativeYY - nativeXY * nativeXY) / nativeMajor;
  var nativeAxis = vec2f(1,0);
  if (nativeGap > 1e-12) {
    nativeAxis = normalize(select(vec2f(nativeXY, nativeMajor - nativeXX),
      vec2f(nativeMajor - nativeYY, nativeXY), nativeXX >= nativeYY));
  }
  let nativeX = reach * sqrt(max(0.0,nativeMajor)) * nativeAxis;
  let nativeY = reach * sqrt(max(0.0,nativeMinor)) * vec2f(-nativeAxis.y,nativeAxis.x);
  var shade = 0.0;
  if (identity.y == 0u && (flags & 15u) == 0u && dot(point.extra.xyz, point.extra.xyz) > 0.01 && dot(camera.sun.xyz, camera.sun.xyz) > 0.01) {
    let ndl = dot(normalize(point.extra.xyz), normalize(camera.sun.xyz));
    shade = clamp(1.0 - smoothstep(-0.15, 0.45, ndl), 0.0, 1.0);
  }
  ` : 'if (any(abs(center) - extent >= viewport)) { return ellipse; }'}
  let halfTrace = (xx + yy) * 0.5;
  let halfGap = length(vec2f((xx - yy) * 0.5, xy));
  let major = halfTrace + halfGap;
  let minor = (xx * yy - xy * xy) / major;
  if (!(minor > 0.0 && major < 1e18)) { return ellipse; }
  var axis = vec2f(1.0, 0.0);
  if (halfGap > 1e-12) {
    let axisA = vec2f(major - yy, xy);
    let axisB = vec2f(xy, major - xx);
    axis = normalize(select(axisB, axisA, xx >= yy));
  }
  ${local ? `
  let axial = covariance * -back;
  let xxz = dot(jx,axial);
  let yyz = dot(jy,axial);
  let slopeZ = vec2f(yy*xxz-xy*yyz,xx*yyz-xy*xxz)/(major*minor);
  let depthModel = vec4f(select(slopeZ,vec2f(0),style > 0u),3.0*sqrt(max(0.0,dot(-back,axial))),depth);
  ` : ''}
  ${shrinkOrdinary(ray, local, contours, surface) ? `
  if (!pixelArea && style == 0u && alpha < minimum * exp(4.5) && minor > 4.0 / 9.0) {
    // Keep the original axes and encode the rounded-up fraction in the style
    // byte. A half-pixel guard leaves room for subpixel raster rounding.
    let cutoff = sqrt(max(0.0, log(alpha / minimum) / 4.5));
    let scale = min(1.0, cutoff + 0.5 / (3.0 * sqrt(minor)) + 0.001);
    let steps = u32(ceil(${opacityBoundsSteps}.0 * scale));
    if (steps < ${opacityBoundsSteps}u) { rgb |= (${opacityBoundsTag}u | steps) << 24u; }
  }
  ` : ''}
  ${surface ? `
  let eye = -(right * camera.view[3].x + up * camera.view[3].y + back * camera.view[3].z);
  let toCam = select(back, eye - point.pos, perspective);
  let toEye = select(vec3f(0.0, 0.0, 1.0), normalize(toCam), dot(toCam, toCam) > 1e-12);
  var normal: vec2f;
  var planeReach = 0.0;
  if (point.hasNormal) {
    let face = normalize(point.normal);
    normal = packNormal(select(face, -face, dot(face, toEye) < 0.0));
    planeReach = ${discPlaneReach} * sqrt(max(dot(back, covariance * back), 0.0));
  } else {
    normal = packNormal(surfaceNormal(covariance, toEye));
  }
  ` : ''}
  return Ellipse(center, reach * sqrt(major) * axis,
    reach * sqrt(minor) * vec2f(-axis.y, axis.x), rgb, alpha${ray ? ',vec4f(0),vec4f(0),vec4f(0)' : ''}${local ? ',depthModel' : ''}${contours ? ',nativeCenter,nativeX,nativeY,opacity,shade' : ''}${surface ? ',normal,packedSurfaceId(point),opacity,planeReach,depth' : ''});
}

${surface ? surfaceMain(adapter) : `@compute @workgroup_size(${lanes})
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32${cullOpaque ? ', @builtin(workgroup_id) group: vec3u' : ''}) {
  ${cullOpaque ? `
  if (lane == 0u) { rejected = u32(hidden(group.x)); }
  if (workgroupUniformLoad(&rejected) != 0u) {
    ${radix ? 'if (id.x < chunk.identity.z) { keys[sourceOffset.x + id.x] = vec4u(0u); }' : ''}
    return;
  }
  ` : ''}
  if (lane == 0u) { atomicStore(&visible, 0u); }
  workgroupBarrier();
  identity = ${packed ? 'chunk.identity' : 'select(chunk.identity, instances.identity, instances.identity.w > 0u)'};
  var depth: f32;
  var ellipse: Ellipse;
  if (id.x < identity.z) {
    var point = loadPoint(id.x);
    ${adapter ? 'point = adaptPoint(point, identity.x);' : ''}
    let xyz = (camera.view * vec4f(point.position.xyz, 1.0)).xyz;
    depth = -xyz.z;
    ellipse = project(point, xyz, depth);
  }
  var offset = 0u;
  if (ellipse.alpha > 0.0) { offset = atomicAdd(&visible, 1u); }
  workgroupBarrier();
  if (lane == 0u) {
    let size = atomicLoad(&visible);
    if (size > 0u) { first = atomicAdd(&draw[1], size); }
  }
  workgroupBarrier();
  if (ellipse.alpha > 0.0) {
    let slot = first + offset;
    ellipses[slot] = ellipse;
    keys[${radix ? 'sourceOffset.x + id.x' : 'slot'}] = vec4u(bitcast<u32>(depth), identity.x, id.x, slot);
  }${radix ? ` else if (id.x < identity.z) { keys[sourceOffset.x + id.x] = vec4u(0u); }` : ''}
}`}
`;

const depthOrder = /* wgsl */ `
// Positive f32 depth has the same order as its unsigned bits. Chunk order
// and source row form a unique, stable tie break across every partition.
fn precedes(a: vec4u, b: vec4u) -> bool {
  return a.x > b.x || (a.x == b.x && (a.y < b.y || (a.y == b.y && a.z < b.z)));
}
`;

export const sortingShader = depthOrder + /* wgsl */ `
struct Stage { span: u32, stride: u32, padding: vec2u }
@group(0) @binding(0) var<storage, read_write> keys: array<vec4u>;
@group(0) @binding(1) var<storage, read> draw: array<u32, 4>;
@group(0) @binding(2) var<uniform> stage: Stage;
var<workgroup> tile: array<vec4u, ${sortTile}>;

fn firstOfPair(thread: u32, stride: u32) -> u32 {
  return (thread / stride) * (stride * 2u) + thread % stride;
}
fn tileStep(base: u32, thread: u32, span: u32, stride: u32) {
  let lo = firstOfPair(thread, stride);
  let hi = lo + stride;
  let a = tile[lo];
  let b = tile[hi];
  let forward = ((base + lo) & span) == 0u;
  if (select(precedes(a, b), precedes(b, a), forward)) {
    tile[lo] = b;
    tile[hi] = a;
  }
}

@compute @workgroup_size(${lanes})
fn seed(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let base = group.x * ${sortTile}u;
  let second = lane + ${lanes}u;
  let count = draw[1];
  // The previous frame can have more visible splats. Always initialize padding.
  tile[lane] = select(vec4u(0u), keys[base + lane], base + lane < count);
  tile[second] = select(vec4u(0u), keys[base + second], base + second < count);
  workgroupBarrier();
  for (var span = 2u; span <= ${sortTile}u; span *= 2u) {
    for (var stride = span / 2u; stride > 0u; stride /= 2u) {
      tileStep(base, lane, span, stride);
      workgroupBarrier();
    }
  }
  keys[base + lane] = tile[lane];
  keys[base + second] = tile[second];
}

@compute @workgroup_size(${lanes})
fn crossTile(@builtin(global_invocation_id) id: vec3u) {
  let lo = firstOfPair(id.x, stage.stride);
  let hi = lo + stage.stride;
  let a = keys[lo];
  let b = keys[hi];
  let forward = (lo & stage.span) == 0u;
  if (select(precedes(a, b), precedes(b, a), forward)) {
    keys[lo] = b;
    keys[hi] = a;
  }
}

@compute @workgroup_size(${lanes})
fn finishTile(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let base = group.x * ${sortTile}u;
  let second = lane + ${lanes}u;
  tile[lane] = keys[base + lane];
  tile[second] = keys[base + second];
  workgroupBarrier();
  for (var stride = ${lanes}u; stride > 0u; stride /= 2u) {
    tileStep(base, lane, stage.span, stride);
    workgroupBarrier();
  }
  keys[base + lane] = tile[lane];
  keys[base + second] = tile[second];
}
`;

const keysPerLane = 8;
export const mergeTile = lanes * keysPerLane;
export const mergeDepthShader = depthOrder + /* wgsl */ `
@group(0) @binding(0) var<storage, read> scenery: array<vec4u>;
@group(0) @binding(1) var<storage, read> moving: array<vec4u>;
@group(0) @binding(2) var<storage, read> sceneryDraw: array<u32, 4>;
@group(0) @binding(3) var<storage, read> movingDraw: array<u32, 4>;
@group(0) @binding(4) var<storage, read_write> merged: array<vec4u>;
@group(0) @binding(5) var<storage, read_write> draw: vec4u;
@group(0) @binding(6) var<uniform> offsets: vec4u;

@compute @workgroup_size(${lanes})
fn main(@builtin(global_invocation_id) id: vec3u) {
  let left = sceneryDraw[1];
  let right = movingDraw[1];
  let total = left + right;
  if (id.x == 0u) { draw = vec4u(4u, total, 0u, 0u); }
  let start = id.x * ${keysPerLane}u;
  if (start >= total) { return; }

  // Find the prefix of each sorted run preceding this lane's output range.
  // The same comparator used to sort each run assigns ties to the same row.
  var lo = start - min(start, right);
  var hi = min(start, left);
  while (lo < hi) {
    let mid = (lo + hi) / 2u;
    if (precedes(scenery[mid], moving[start - mid - 1u])) { lo = mid + 1u; }
    else { hi = mid; }
  }
  var a = lo;
  var b = start - lo;
  for (var outputIndex = start; outputIndex < min(start + ${keysPerLane}u, total); outputIndex++) {
    if (b >= right || (a < left && precedes(scenery[a], moving[b]))) {
      merged[outputIndex] = scenery[a];
      a++;
    } else {
      var key = moving[b];
      key.w += offsets.x;
      merged[outputIndex] = key;
      b++;
    }
  }
}
`;

export const rasterShader = (ray = false, local = false, contours = false, art = contours, pixelArea = false, preview = false,
  visibility = false, opaqueDepth = false, surface = false) =>
  camera(ray, local, contours, art, surface) + (local ? captureTransparency : '') + (pixelArea ? pixelAreaShader : '') + (surface ? surfaceIdWgsl : '') + /* wgsl */ `
${contours || surface ? `const screenDoor = array<f32,16>(0,8,2,10,12,4,14,6,3,11,1,9,15,7,13,5);
fn doorOpen(pixel: vec2f, opacity: f32) -> bool {
  let native = vec2u(pixel);
  return (screenDoor[(native.x & 3u) + ((native.y & 3u) << 2u)] + .5) / 16.0 < opacity;
}` : ''}
${contours ? 'override nativeGrid: bool = false;' : ''}
@group(0) @binding(1) var<storage, read> ellipses: array<Ellipse>;
${surface ? '' : '@group(0) @binding(2) var<storage, read> keys: array<vec4u>;'}
struct Footprints {
  parameters: array<vec4f, 128>,
  distance: array<f32>,
}
@group(0) @binding(3) var<storage, read> footprints: Footprints;
${visibility ? '@group(0) @binding(4) var<storage, read> draw: array<u32>;' : ''}
${opaqueDepth ? `
@group(0) @binding(4) var<uniform> opaqueProjection: vec4f;
${opaqueClip}
` : ''}

fn footprintCoverage(style: u32, p: vec2f) -> f32 {
  let slot = style - 1u;
  let base = slot * 16384u;
  let q = clamp((p / 3.0 + .5) * 127.0,vec2f(0),vec2f(127));
  let lo = vec2u(floor(q));
  let hi = min(lo+1u,vec2u(127u));
  let top = mix(footprints.distance[base+lo.y*128u+lo.x],footprints.distance[base+lo.y*128u+hi.x],fract(q.x));
  let bottom = mix(footprints.distance[base+hi.y*128u+lo.x],footprints.distance[base+hi.y*128u+hi.x],fract(q.x));
  let distance = select(mix(top,bottom,fract(q.y)),max(abs(p.x),abs(p.y))-1.0,any(abs(p)>vec2f(1.5)));
  let softness = footprints.parameters[slot*2u+1u].x;
  if (softness == 0.0) { return select(0.0,1.0,distance<=0.0); }
  return 1.0-smoothstep(-softness,softness,distance);
}
${surface ? `
fn rimDensity(alpha: f32) -> f32 { return min(alpha * ${discRimDensity}, 0.5); }
// A solid splat only draws where its density reaches the rim, so its quad ends there. The guard covers subpixel rounding.
fn solidReach(ellipse: Ellipse) -> vec2f {
  let cutoff = sqrt(log(ellipse.alpha / rimDensity(ellipse.alpha)) / 4.5);
  return min(vec2f(1.0), cutoff + 1.0 / (64.0 * vec2f(length(ellipse.axisX), length(ellipse.axisY))));
}` : ''}
struct Vertex {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) color: vec4f,
  ${ray || local ? '@location(2) @interpolate(flat) slot: u32,' : ''}
  ${local ? '@location(3) @interpolate(flat) rank: u32,' : ''}
  @location(4) @interpolate(flat) style: u32,
  ${contours ? '@location(5) @interpolate(flat) depth: f32, @location(9) @interpolate(flat) opacity: f32, @location(10) @interpolate(flat) shade: f32,' : ''}
  ${surface ? '@location(5) @interpolate(flat) depth: f32, @location(9) @interpolate(flat) opacity: f32, @location(11) @interpolate(flat) normal: vec2f, @location(12) @interpolate(flat) surfaceId: u32, @location(13) @interpolate(flat) plane: vec4f, @location(14) @interpolate(flat) planeReach: f32,' : ''}
  ${opaqueDepth && ray ? '@location(5) @interpolate(flat) eyeDepth: f32,' : ''}
  ${pixelArea ? '@location(6) @interpolate(flat) area: vec4f,' : ''}
  ${preview || visibility ? '@location(7) @interpolate(flat) seed: u32,' : ''}
  ${visibility ? '@location(8) @interpolate(flat) owner: u32,' : ''}
}

${preview || visibility ? `
fn hash(value: u32) -> u32 {
  let state = value * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}
` : ''}

${surface ? `
fn discDistance(pixel: vec2f, plane: vec4f, depth: f32, reach: f32) -> f32 {
  let offset = vec2f(pixel.x - camera.viewport.x, camera.viewport.y - pixel.y) / camera.viewport.z;
  let perspective = camera.viewport.w == 0.0;
  let origin = select(vec3f(offset, 0.0), vec3f(0.0), perspective);
  let facing = dot(plane.xyz, select(vec3f(0.0, 0.0, -1.0), vec3f(offset, -1.0), perspective));
  if (abs(facing) <= 1e-6) { return depth; }
  return clamp((plane.w - dot(plane.xyz, origin)) / facing, depth - reach, depth + reach);
}
fn viewTurn() -> mat3x3f { return mat3x3f(camera.view[0].xyz, camera.view[1].xyz, camera.view[2].xyz); }

// Splats at one depth overlap like shingles along a fixed direction, the same from every eye and in every page order.
fn pow2(x: f32) -> f32 { return x * x; }
// The eighth power spreads the ties over eight times as many floats, so hardly two splats meet on the same one.
fn nearnessOf(distance: f32, surfaceId: u32) -> f32 {
  let near2 = pow2(camera.clip.x / distance);
  let near8 = pow2(pow2(near2));
  return near8 + near8 * ${8 * tieReach / 2 ** tieBits} * f32(surfaceId >> ${tieShift}u);
}

struct TileVertex {
  @builtin(position) position: vec4f,
  @location(0) chart: vec2f,
  @location(1) distance: f32,
  @location(2) @interpolate(flat) halves: vec2f,
  @location(3) @interpolate(flat) normal: vec2f,
  @location(4) @interpolate(flat) surfaceId: u32,
  @location(5) @interpolate(flat) opacity: f32,
}
@vertex
fn tileVertex(@builtin(vertex_index) id: u32, @builtin(instance_index) rank: u32) -> TileVertex {
  let tile = ellipses[rank];
  let along = vec3f(tile.axisY, bitcast<f32>(tile.rgb));
  let halves = vec2f(length(along), tile.axisX.y);
  let u = along / halves.x;
  let v = cross(viewTurn() * unpackNormal(tile.normal), u);
  let margin = ${TILE_MARGIN_PIXELS}.0 * max(tile.axisX.x, camera.clip.x) / camera.viewport.z;
  let corner = vec2f(f32(id & 1u), f32(id >> 1u)) * 2.0 - 1.0;
  let chart = corner * (halves + margin);
  let at = vec3f(tile.center, -tile.axisX.x) + u * chart.x + v * chart.y;
  return TileVertex(vec4f(at.xy * camera.viewport.z / camera.viewport.xy, camera.clip.x, -at.z),
    chart, -at.z, halves, tile.normal, tile.surfaceId, min(1.0, tile.alpha) * tile.opacity);
}
struct TileFragment {
  @location(0) surface: vec4f,
  @location(1) normal: vec4f,
  @builtin(frag_depth) nearness: f32,
}
@fragment
fn tileFragment(input: TileVertex) -> TileFragment {
  let gap = ${TILE_GAP_PIXELS} * vec2f(length(vec2f(dpdx(input.chart.x), dpdy(input.chart.x))), length(vec2f(dpdx(input.chart.y), dpdy(input.chart.y))));
  let beyond = abs(input.chart) - input.halves - ${TILE_OVERLAP};
  if (any(beyond > gap) || (input.opacity < 1.0 && !doorOpen(input.position.xy, input.opacity))) { discard; }
  let pixelsBehind = select(0.0, ${TILE_GAP_DEPTH_PIXELS}.0, any(beyond > vec2f(0.0)));
  let packedId = packSurfaceId(input.surfaceId & 255u, (input.surfaceId & 256u) != 0u);
  return TileFragment(vec4f(input.distance, 0.0, packedId, 1.0), vec4f(input.normal, 0.0, 1.0),
    nearnessOf(input.distance * (1.0 + pixelsBehind / camera.viewport.z), input.surfaceId));
}` : ''}

@vertex
fn vertex(@builtin(vertex_index) id: u32, @builtin(instance_index) rank: u32) -> Vertex {
  ${surface ? 'let slot = arrayLength(&ellipses) - 1u - rank;' : `let instance = ${visibility ? 'draw[1] - 1u - rank' : 'rank'};
  let slot = keys[instance].w;`}
  let ellipse = ellipses[slot];
  let uv = vec2f(f32(id & 1u), f32(id >> 1u)) * 2.0 - 1.0;
  ${contours ? `
  let center = select(ellipse.center, ellipse.nativeCenter, nativeGrid);
  let axisX = select(ellipse.axisX, ellipse.nativeX, nativeGrid);
  let axisY = select(ellipse.axisY, ellipse.nativeY, nativeGrid);
  let viewport = camera.viewport.xy * select(1.0, .5, nativeGrid);
  ` : 'let center = ellipse.center; let axisX = ellipse.axisX; let axisY = ellipse.axisY; let viewport = camera.viewport.xy;'}
  ${shrinkOrdinary(ray, local, contours, surface) ? `
  var style = ellipse.rgb >> 24u;
  var quad = uv;
  if ((style & ${opacityBoundsTag}u) != 0u) {
    quad *= f32(style & ${opacityBoundsSteps - 1}u) * (1.0 / ${opacityBoundsSteps}.0);
    style = 0u;
  }
  ` : `
  let tag = (ellipse.rgb >> 24u) ${contours ? '& 127u' : ''};
  ${ray ? `let raySlot = select(slot, slot | ${raySlotBit}, tag == ${rayTag}u);
  let style = select(tag,0u,tag == ${rayTag}u);` : 'let style = tag;'}
  ${surface ? 'let quad = select(uv, uv * solidReach(ellipse), style == 0u && ellipse.alpha >= 1.0);' : 'let quad = uv;'}
  `}
  let color = unpack4x8unorm(ellipse.rgb);
  var sampleUV = quad;
  ${pixelArea ? `
  var offset = quad.x * axisX + quad.y * axisY;
  var area = vec4f(0);
  var alpha = ellipse.alpha;
  if (style == 0u) {
    let a = axisX / 3.0;
    let b = axisY / 3.0;
    let variance = vec2f(dot(a,a),dot(b,b));
    let determinant = variance.x*variance.y;
    if (variance.y >= .25) {
      // A box has variance 1/12. The moment-matched blur is accurate for
      // broad footprints and keeps their existing single-sample fragment.
      let spread = variance + vec2f(1.0/12.0);
      let growth = sqrt(spread/variance);
      offset = quad.x*axisX*growth.x + quad.y*axisY*growth.y;
      alpha *= sqrt(determinant/(spread.x*spread.y));
    } else {
      let screen = a*a + b*b;
      let outer = sqrt(max(screen.x,screen.y));
      let product = sqrt(determinant);
      area = vec4f(select(outer,-outer,screen.y > screen.x),(a.x*a.y+b.x*b.y)/outer,
        product/outer,6.283185307179586*product);
      let u = a/sqrt(variance.x);
      let v = b/sqrt(variance.y);
      let reach = 5.0*sqrt(variance)+.5*vec2f(abs(u.x)+abs(u.y),abs(v.x)+abs(v.y));
      offset = uv.x*reach.x*u + uv.y*reach.y*v;
      sampleUV = offset;
    }
  }
  ` : ''}
  let position = (center + ${pixelArea ? 'offset' : 'quad.x * axisX + quad.y * axisY'}) / viewport;
  if (style != 0u) {
    let parameters = footprints.parameters[(style-1u)*2u];
    let reach = footprints.parameters[(style-1u)*2u+1u].y / 1.1774100225;
    let projected = reach * (uv.x*normalize(axisX)+uv.y*normalize(axisY));
    sampleUV = vec2f(dot(parameters.xy,projected),dot(parameters.zw,projected));
  }
  ${contours ? `
  let depth = clamp((bitcast<f32>(keys[instance].x) - camera.art.y) / camera.art.z, 0.0, 1.0);
  let contourDepth = select(depth,-1.0,(ellipse.rgb >> 31u) != 0u);
  ` : surface ? `
  let surfaceDepth = ellipse.depth;
  let face = viewTurn() * unpackNormal(ellipse.normal);
  let pixelsPerUnit = camera.viewport.z / select(1.0, surfaceDepth, camera.viewport.w == 0.0);
  let plane = vec4f(face, dot(face, vec3f(center / pixelsPerUnit, -surfaceDepth)));
  ` : ''}
  ${preview || visibility ? `
  let reference = keys[instance];
  let vertexDepth = clamp((bitcast<f32>(reference.x) - camera.clip.x) / (camera.clip.y - camera.clip.x), 0.0, 1.0);
  let seed = hash(reference.y) ^ hash(reference.z + 0x9e3779b9u);
  ` : ''}
  ${opaqueDepth ? 'let eyeDepth = bitcast<f32>(keys[instance].x);' : ''}
  return Vertex(vec4f(position, ${preview || visibility ? 'vertexDepth' : opaqueDepth && !ray ? 'opaqueClipDepth(eyeDepth)' : '0.0'}, 1.0),
    sampleUV, vec4f(color.rgb, ${pixelArea ? 'alpha' : 'ellipse.alpha'})${ray ? ",raySlot" : local ? ",slot" : ""}${local ? ",instance" : ""},style${contours ? ',contourDepth,ellipse.opacity,ellipse.shade' : ''}${surface ? ',surfaceDepth,ellipse.opacity,ellipse.normal,ellipse.surfaceId,plane,ellipse.planeReach' : ''}${opaqueDepth && ray ? ',eyeDepth' : ''}${pixelArea ? ',area' : ''}${preview || visibility ? ',seed' : ''}${visibility ? ',reference.y' : ''});
}

${contours ? 'struct Fragment { @location(0) color: vec4f, @location(1) depth: vec4f, @location(2) veil: vec4f, }' : surface ? 'struct Fragment { @location(0) surface: vec4f, @location(1) normal: vec4f, @builtin(frag_depth) nearness: f32, }' : ''}
${preview ? 'struct PreviewFragment { @location(0) color: vec4f, @builtin(sample_mask) mask: u32, }' : ''}
${opaqueDepth && ray ? 'struct RayFragment { @location(0) color: vec4f, @builtin(frag_depth) depth: f32, }' : ''}
@fragment
fn fragment(input: Vertex) -> ${contours || surface ? 'Fragment' : preview ? 'PreviewFragment' : visibility ? '@location(0) vec2u' :
  opaqueDepth && ray ? 'RayFragment' : '@location(0) vec4f'} {
  var power = -4.5 * dot(input.uv,input.uv);
  ${opaqueDepth && ray ? 'var eyeDepth = input.eyeDepth;' : ''}
  ${local ? `
  let sample = ellipses[input.slot${ray ? ` & ${raySlotMask}` : ''}];
  let screenOffset = vec2f(input.position.x-camera.viewport.x,camera.viewport.y-input.position.y)-sample.center;
  var localDepth = sample.localDepth.w +
    clamp(dot(screenOffset,sample.localDepth.xy),-sample.localDepth.z,sample.localDepth.z);
  ` : ''}
  ${ray ? `
  if ((input.slot & ${raySlotBit}) != 0u) {
    let ellipse = ellipses[input.slot & ${raySlotMask}];
    let pixel = vec2f(input.position.x-camera.viewport.x,camera.viewport.y-input.position.y);
    let ray = vec3f(pixel/camera.viewport.z,1);
    let r = vec3f(dot(ellipse.rayX.xyz,ray),dot(ellipse.rayY.xyz,ray),dot(ellipse.rayZ.xyz,ray));
    let p = vec3f(ellipse.rayX.w,ellipse.rayY.w,ellipse.rayZ.w);
    let depth = clamp(dot(r,p)/dot(r,r),camera.clip.x,camera.clip.y);
    ${local ? "localDepth = depth;" : ""}
    ${opaqueDepth ? 'eyeDepth = depth;' : ''}
    let delta = p-r*depth;
    power = -.5*dot(delta,delta);
  }` : ''}
  let minimum = select(${gaussianOpacityCutoff}, ${compensatedOpacityCutoff},
    camera.clip.w == 1.0${ray ? ' || camera.clip.w == 5.0' : ''}${pixelArea ? ' || input.style == 0u' : ''});
  var coverage: f32;
  if (input.style != 0u) {
    coverage = footprintCoverage(input.style,input.uv);
  } ${pixelArea ? 'else if (input.area.w > 0.0) { coverage = pixelCoverage(input.uv,input.area); }' : ''} else {
    if (power < -4.5) { discard; }
    coverage = exp(power);
  }
  var alpha = min(0.99,input.color.a*coverage);
  ${contours || surface ? `
  ${contours ? 'let dithered = input.color.a >= 1.0 && input.opacity < 1.0;' : ''}
  if (input.color.a >= 1.0) {
    let density = input.color.a * coverage;
    alpha = ${surface ? 'select(0.0,1.0,density >= rimDensity(input.color.a))' : 'select(.99 * smoothstep(.38,.62,density), select(0.0,1.0,density > .5), nativeGrid)'};
  } else {
    alpha *= input.opacity;
  }
  ` : ''}
  if (alpha < minimum) { discard; }
  ${preview || visibility ? `
  let seed = input.seed ^ (u32(input.position.x) * 0x1f123bb5u) ^ (u32(input.position.y) * 0x05491333u);
  let bits = hash(seed);
  let noise = f32(bits >> 8u) * (1.0 / 16777216.0);
  ${visibility ? `
  if (noise >= alpha) { discard; }
  return vec2u(input.owner, 1u);
  ` : `
  // Draw a stochastic number of covered samples with a rotated mask.
  let hits = u32(floor(4.0 * alpha + noise));
  if (hits == 0u) { discard; }
  let rotation = bits & 3u;
  let mask = (1u << hits) - 1u;
  return PreviewFragment(vec4f(input.color.rgb, 1.0), ((mask << rotation) | (mask >> (4u - rotation))) & 15u);
  `}
  ` : `
  ${local ? 'captureLocal(vec2u(input.position.xy),input.rank,max(camera.clip.x,localDepth),input.color.rgb,alpha);' : ''}
  let color = vec4f(input.color.rgb * alpha, alpha);
  ${contours ? `
  let open = !dithered || doorOpen(input.position.xy * select(.5, 1.0, nativeGrid), input.opacity);
  let solid = select(0.0,alpha,input.color.a >= 1.0 && input.depth >= 0.0 && !dithered);
  let cover = select(alpha,alpha*input.opacity,dithered);
  return Fragment(color*f32(open),vec4f(max(input.depth,0.0)*solid,input.shade*solid,0.0,solid),vec4f(cover-solid,0.0,0.0,cover));
  ` : surface ? `
  let doorAlpha = select(alpha, input.opacity, input.color.a >= 1.0);
  if (doorAlpha < 1.0 && !doorOpen(input.position.xy, doorAlpha)) { discard; }
  let packedId = packSurfaceId(input.surfaceId & 255u, (input.surfaceId & 256u) != 0u);
  let distance = max(discDistance(input.position.xy, input.plane, input.depth, input.planeReach), camera.clip.x);
  let isRim = input.color.a >= 1.0 && coverage < ${discCoreDensity};
  let pixelSize = select(1.0, distance, camera.viewport.w == 0.0) / camera.viewport.z;
  let sortDistance = distance + select(0.0, ${discRimDepthPixels} * pixelSize, isRim);
  return Fragment(vec4f(distance, 0.0, packedId, 1.0), vec4f(input.normal, 0.0, 1.0), nearnessOf(sortDistance, input.surfaceId));
  ` : opaqueDepth && ray ? 'return RayFragment(color, opaqueClipDepth(eyeDepth));' : 'return color;'}
  `}
}
`;

export const resolveShader = /* wgsl */ `
@group(0) @binding(0) var draw: texture_2d<f32>;

@vertex
fn vertex(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
  let quad = array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));
  return vec4f(quad[id],0,1);
}

@fragment
fn fragment(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  return textureLoad(draw,vec2i(pixel.xy),0);
}
`;
