export const splatRecordGLSL = `
const uint REC_FLAG_TILE = 256u;
const uint REC_JOINT_SHIFT = 9u;
const uint REC_JOINT_MASK = 3u;
const uint REC_FLAG_EMISSIVE = 2048u;
const uint REC_FLAG_HAS_NORMAL = 4096u;
const uint REC_SHELL_SHIFT = 13u;
const uint REC_SHELL_MASK = 32767u;
const uint REC_OPACITY_MASK = 255u;
const uint REC_COLOR_MASK = 16777215u;
const uint REC_RUBBLE_INDEX_MASK = 262143u;
const uint REC_RUBBLE_TAG_SHIFT = 18u;
const uint REC_RUBBLE_TAG_MASK = 3u;
const uint REC_RUBBLE_DEEP_MASK = 65535u;

float recUf16(uint h) {
  uint e = (h >> 11u) & 31u;
  uint m = h & 2047u;
  if (e == 0u) return float(m) * exp2(-25.0);
  return uintBitsToFloat(((e + 112u) << 23u) | (m << 12u));
}

float recAlpha(uint w6, uint w7) {
  uint code = ((w6 >> 24u) & 255u) | (((w7 >> 28u) & 3u) << 8u);
  if (code == 0u) return 0.0;
  if (code < 512u) return float(code) * 0.001953125;
  return 1.0 + float(code - 512u) * 0.003913894324853229;
}

mat3 recBasis(uint w3, uint w4) {
  uint maxI = w3 & 3u;
  float sc = 0.7071067811865476 / 16383.0;
  float c0 = (float((w3 >> 2u) & 32767u) - 16383.0) * sc;
  float c1 = (float((w3 >> 17u) & 32767u) - 16383.0) * sc;
  float c2 = (float(w4 & 32767u) - 16383.0) * sc;
  float m = sqrt(max(0.0, 1.0 - c0 * c0 - c1 * c1 - c2 * c2));
  vec4 q = maxI == 0u ? vec4(m, c0, c1, c2)
    : maxI == 1u ? vec4(c2, m, c0, c1)
    : maxI == 2u ? vec4(c1, c2, m, c0)
    : vec4(c0, c1, c2, m);
  float xx = q.x * q.x, yy = q.y * q.y, zz = q.z * q.z;
  float xy = q.x * q.y, xz = q.x * q.z, yz = q.y * q.z;
  float wx = q.w * q.x, wy = q.w * q.y, wz = q.w * q.z;
  return mat3(
    vec3(1.0 - 2.0 * (yy + zz), 2.0 * (xy + wz), 2.0 * (xz - wy)),
    vec3(2.0 * (xy - wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz + wx)),
    vec3(2.0 * (xz + wy), 2.0 * (yz - wx), 1.0 - 2.0 * (xx + yy))
  );
}

vec3 recScales(uint w4, uint w5) {
  return vec3(
    recUf16((w4 >> 16u) & 65535u),
    recUf16(w5 & 65535u),
    recUf16((w5 >> 16u) & 65535u)
  );
}

mat3 recCov(mat3 basis, vec3 s) {
  vec3 s2 = s * s;
  return basis * mat3(vec3(s2.x, 0.0, 0.0), vec3(0.0, s2.y, 0.0), vec3(0.0, 0.0, s2.z)) * transpose(basis);
}

float recOpacity(uint w7) {
  return float(w7 & REC_OPACITY_MASK) * 0.00392156862745098;
}

uint recColor(uint w6) {
  return w6 & REC_COLOR_MASK;
}

uint recShell(uint w7) {
  return (w7 >> REC_SHELL_SHIFT) & REC_SHELL_MASK;
}

int recJoint(uint w7) {
  return int((w7 >> REC_JOINT_SHIFT) & REC_JOINT_MASK);
}
`;
