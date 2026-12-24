export const maskWgsl = /* wgsl */ `
fn isInMask(first: u32, count: u32, x: f32, z: f32) -> bool {
  var inside = false;
  var before = first + count * 2u - 2u;
  for (var i = first; i < first + count * 2u; i += 2u) {
    let a = vec2f(f(i), f(i + 1u));
    let b = vec2f(f(before), f(before + 1u));
    if ((a.y > z) != (b.y > z) && x < (b.x - a.x) * (z - a.y) / (b.y - a.y) + a.x) { inside = !inside; }
    before = i;
  }
  return inside;
}

fn maskUnder(at: vec3f) -> u32 {
  for (var i = params.maskCount; i > 0u; i--) {
    let mask = params.maskPolys + (i - 1u) * MASK_POLY_STRIDE;
    if (at.x < f(mask + 3u) || at.z < f(mask + 4u) || at.x > f(mask + 5u) || at.z > f(mask + 6u)) { continue; }
    if (isInMask(params.maskVerts + world[mask], world[mask + 1u], at.x, at.z)) { return mask; }
  }
  return NONE;
}
`;
