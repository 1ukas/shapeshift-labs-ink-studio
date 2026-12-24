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
