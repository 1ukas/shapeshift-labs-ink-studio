export const SPLAT_TILE = 8192;
export const SPLAT_JOINT = 16384;
export const TILE_OVERLAP = 0.0005;
export const TILE_GAP_PIXELS = 0.6;
export const TILE_GAP_DEPTH_PIXELS = 4;
export const TILE_MARGIN_PIXELS = 2;

// The front of a stone grows over its joints, the face of a pier over its courses, and the sides in the joint go.
const JOINT = { closed: 1, side: 2, course: 3 };
export const JOINT_CLOSES = { from: '17.0', to: '25.0', reach: '0.11', swallowed: '0.06', corner: '0.05' };

export const closeJointsGLSL = `
vec2 closeJoints(int joint, vec3 u, vec3 v, vec2 halves, float distance) {
  float shut = ${JOINT_CLOSES.reach} * smoothstep(${JOINT_CLOSES.from}, ${JOINT_CLOSES.to}, distance);
  bool swallowed = shut > ${JOINT_CLOSES.swallowed};
  if (joint == ${JOINT.closed}) return halves + shut;
  if (joint == ${JOINT.side}) return swallowed ? vec2(0.0) : halves;
  if (joint == ${JOINT.course}) {
    float corner = swallowed ? ${JOINT_CLOSES.corner} : 0.0;
    return halves + (abs(u.y) > abs(v.y) ? vec2(shut, corner) : vec2(corner, shut));
  }
  return halves;
}`;

export const closeJointsWGSL = /* wgsl */ `
fn closeJoints(joint: u32, u: vec3f, v: vec3f, halves: vec2f, distance: f32) -> vec2f {
  let shut = ${JOINT_CLOSES.reach} * smoothstep(${JOINT_CLOSES.from}, ${JOINT_CLOSES.to}, distance);
  let swallowed = shut > ${JOINT_CLOSES.swallowed};
  if (joint == ${JOINT.closed}u) { return halves + shut; }
  if (joint == ${JOINT.side}u) { return select(halves, vec2f(0.0), swallowed); }
  if (joint == ${JOINT.course}u) {
    let corner = select(0.0, ${JOINT_CLOSES.corner}, swallowed);
    return halves + select(vec2f(corner, shut), vec2f(shut, corner), abs(u.y) > abs(v.y));
  }
  return halves;
}
`;

export const tileFrameGLSL = `
struct TileFrame { vec3 u, v, n; vec2 halves; };
TileFrame tileFrame(mat3 cov, vec3 outward) {
  vec3 a = cross(cov[1], cov[2]), b = cross(cov[2], cov[0]), c = cross(cov[0], cov[1]);
  float aa = dot(a, a), bb = dot(b, b), cc = dot(c, c);
  TileFrame frame;
  vec3 n = normalize(aa >= bb && aa >= cc ? a : bb >= cc ? b : c);
  frame.n = dot(n, outward) < 0.0 ? -n : n;
  vec3 p = normalize(abs(n.y) < 0.9 ? vec3(-n.z, 0.0, n.x) : vec3(0.0, n.z, -n.y)), q = cross(n, p);
  vec3 cp = cov * p;
  float pp = dot(p, cp), pq = dot(q, cp), qq = dot(q, cov * q);
  float turn = 0.5 * atan(2.0 * pq, pp - qq);
  frame.u = p * cos(turn) + q * sin(turn);
  frame.v = cross(frame.n, frame.u);
  frame.halves = sqrt(3.0 * max(vec2(dot(frame.u, cov * frame.u), dot(frame.v, cov * frame.v)), vec2(0.0)));
  return frame;
}`;

export const tileFrameWGSL = /* wgsl */ `
struct TileFrame { u: vec3f, v: vec3f, n: vec3f, halves: vec2f }
fn tileFrame(cov: mat3x3f, outward: vec3f) -> TileFrame {
  let a = cross(cov[1], cov[2]);
  let b = cross(cov[2], cov[0]);
  let c = cross(cov[0], cov[1]);
  let aa = dot(a, a);
  let bb = dot(b, b);
  let cc = dot(c, c);
  let n = normalize(select(select(c, b, bb >= cc), a, aa >= bb && aa >= cc));
  let p = normalize(select(vec3f(0.0, n.z, -n.y), vec3f(-n.z, 0.0, n.x), abs(n.y) < 0.9));
  let q = cross(n, p);
  let cp = cov * p;
  let turn = 0.5 * atan2(2.0 * dot(q, cp), dot(p, cp) - dot(q, cov * q));
  var frame: TileFrame;
  frame.n = select(n, -n, dot(n, outward) < 0.0);
  frame.u = p * cos(turn) + q * sin(turn);
  frame.v = cross(frame.n, frame.u);
  frame.halves = sqrt(3.0 * max(vec2f(dot(frame.u, cov * frame.u), dot(frame.v, cov * frame.v)), vec2f(0.0)));
  return frame;
}
`;
