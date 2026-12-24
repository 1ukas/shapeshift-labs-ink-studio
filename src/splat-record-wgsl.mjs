export const splatRecordWGSL = /* wgsl */ `
const REC_FLAG_TILE: u32 = 256u;
const REC_JOINT_SHIFT: u32 = 9u;
const REC_JOINT_MASK: u32 = 3u;
const REC_FLAG_EMISSIVE: u32 = 2048u;
const REC_FLAG_HAS_NORMAL: u32 = 4096u;
const REC_SHELL_SHIFT: u32 = 13u;
const REC_SHELL_MASK: u32 = 32767u;
const REC_OPACITY_MASK: u32 = 255u;
const REC_COLOR_MASK: u32 = 16777215u;
const REC_RUBBLE_INDEX_MASK: u32 = 262143u;
const REC_RUBBLE_TAG_SHIFT: u32 = 18u;
const REC_RUBBLE_TAG_MASK: u32 = 3u;
const REC_RUBBLE_DEEP_MASK: u32 = 65535u;

fn recUf16(h: u32) -> f32 {
  let e = (h >> 11u) & 31u;
  let m = h & 2047u;
  let sub = f32(m) * exp2(-25.0);
  let norm = bitcast<f32>(((e + 112u) << 23u) | (m << 12u));
  return select(norm, sub, e == 0u);
}

fn recAlpha(w6: u32, w7: u32) -> f32 {
  let code = ((w6 >> 24u) & 255u) | (((w7 >> 28u) & 3u) << 8u);
  if (code == 0u) { return 0.0; }
  if (code < 512u) { return f32(code) * 0.001953125; }
  return 1.0 + f32(code - 512u) * 0.003913894324853229;
}

fn recBasis(w3: u32, w4: u32) -> mat3x3f {
  let maxI = w3 & 3u;
  let sc = 0.7071067811865476 / 16383.0;
  let c0 = (f32((w3 >> 2u) & 32767u) - 16383.0) * sc;
  let c1 = (f32((w3 >> 17u) & 32767u) - 16383.0) * sc;
  let c2 = (f32(w4 & 32767u) - 16383.0) * sc;
  let m = sqrt(max(0.0, 1.0 - c0 * c0 - c1 * c1 - c2 * c2));
  var q = vec4f(c0, c1, c2, m);
  if (maxI == 0u) { q = vec4f(m, c0, c1, c2); }
  else if (maxI == 1u) { q = vec4f(c2, m, c0, c1); }
  else if (maxI == 2u) { q = vec4f(c1, c2, m, c0); }
  let xx = q.x * q.x; let yy = q.y * q.y; let zz = q.z * q.z;
  let xy = q.x * q.y; let xz = q.x * q.z; let yz = q.y * q.z;
  let wx = q.w * q.x; let wy = q.w * q.y; let wz = q.w * q.z;
  return mat3x3f(
    vec3f(1.0 - 2.0 * (yy + zz), 2.0 * (xy + wz), 2.0 * (xz - wy)),
    vec3f(2.0 * (xy - wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz + wx)),
    vec3f(2.0 * (xz + wy), 2.0 * (yz - wx), 1.0 - 2.0 * (xx + yy))
  );
}

fn recScales(w4: u32, w5: u32) -> vec3f {
  return vec3f(
    recUf16((w4 >> 16u) & 65535u),
    recUf16(w5 & 65535u),
    recUf16((w5 >> 16u) & 65535u)
  );
}

fn recCov(basis: mat3x3f, s: vec3f) -> mat3x3f {
  let s2 = s * s;
  return basis * mat3x3f(vec3f(s2.x, 0.0, 0.0), vec3f(0.0, s2.y, 0.0), vec3f(0.0, 0.0, s2.z)) * transpose(basis);
}

fn recOpacity(w7: u32) -> f32 {
  return f32(w7 & REC_OPACITY_MASK) * 0.00392156862745098;
}

fn recColor(w6: u32) -> u32 {
  return w6 & REC_COLOR_MASK;
}

fn recShell(w7: u32) -> u32 {
  return (w7 >> REC_SHELL_SHIFT) & REC_SHELL_MASK;
}

fn recJoint(w7: u32) -> u32 {
  return (w7 >> REC_JOINT_SHIFT) & REC_JOINT_MASK;
}
`;

export const splatRecordWriterWGSL = /* wgsl */ `
fn recNearest(x: f32) -> f32 { return floor(x + 0.5); }

fn recPackUf16(v: f32) -> u32 {
  if (!(v > 0.0)) { return 0u; }
  let bits = bitcast<u32>(v);
  if (bits < 947912704u) { return min(u32(recNearest(v * 33554432.0)), 2047u); }
  return min((bits - 939524096u + 2048u) >> 12u, 65535u);
}

fn recPackAlpha(a: f32) -> u32 {
  if (!(a > 0.0)) { return 0u; }
  if (a < 1.0) { return u32(clamp(recNearest(a * 512.0), 1.0, 511.0)); }
  return u32(min(recNearest(512.0 + (a - 1.0) * 255.5), 1023.0));
}

fn recPackQuat(basis: mat3x3f) -> vec2u {
  let u = basis[0];
  let v = basis[1];
  let n = basis[2];
  var q: vec4f;
  if (u.x + v.y + n.z > 0.0) { q = vec4f(v.z - n.y, n.x - u.z, u.y - v.x, 1.0 + u.x + v.y + n.z); }
  else if (u.x > v.y && u.x > n.z) { q = vec4f(1.0 + u.x - v.y - n.z, v.x + u.y, n.x + u.z, v.z - n.y); }
  else if (v.y > n.z) { q = vec4f(v.x + u.y, 1.0 + v.y - u.x - n.z, n.y + v.z, n.x - u.z); }
  else { q = vec4f(n.x + u.z, n.y + v.z, 1.0 + n.z - u.x - v.y, u.y - v.x); }
  q = normalize(q);
  var largest = 0u;
  for (var i = 1u; i < 4u; i++) { if (abs(q[i]) > abs(q[largest])) { largest = i; } }
  let scale = select(1.0, -1.0, q[largest] < 0.0) * 23169.060792358418;
  let rest = vec3f(q[(largest + 1u) & 3u], q[(largest + 2u) & 3u], q[(largest + 3u) & 3u]);
  let code = vec3u(clamp(floor(rest * scale + 16383.5), vec3f(0.0), vec3f(32766.0)));
  return vec2u(largest | (code.x << 2u) | (code.y << 17u), code.z);
}

fn recPack(at: vec3f, basis: mat3x3f, scales: vec3f, color: u32, alpha: f32, flags: u32) -> array<u32, 8> {
  let turn = recPackQuat(mat3x3f(basis[0], basis[1] * select(1.0, -1.0, determinant(basis) < 0.0), basis[2]));
  let code = recPackAlpha(alpha);
  var record: array<u32, 8>;
  record[0] = bitcast<u32>(at.x);
  record[1] = bitcast<u32>(at.y);
  record[2] = bitcast<u32>(at.z);
  record[3] = turn.x;
  record[4] = turn.y | (recPackUf16(scales.x) << 16u);
  record[5] = recPackUf16(scales.y) | (recPackUf16(scales.z) << 16u);
  record[6] = (color & REC_COLOR_MASK) | ((code & 255u) << 24u);
  record[7] = REC_OPACITY_MASK | flags | ((code >> 8u) << 28u);
  return record;
}
`;
