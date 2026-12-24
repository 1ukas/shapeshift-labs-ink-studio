const KNOTS = 64;
const FIXED_ONE = 2 ** 31;
const WORD = 2 ** 32;

const knots = Array.from({ length: KNOTS + 1 }, (_, i) => {
  const value = Math.sin(i / KNOTS * Math.PI / 2) * FIXED_ONE;
  const high = Math.floor(value);
  return `vec2u(${high}u, ${Math.floor((value - high) * WORD)}u)`;
}).join(', ');

// The hash of the kit multiplies a sine by 43758 and keeps the fraction, so the sine has to be rounded as exactly as Rust's.
export const sineWgsl = /* wgsl */ `
const SINE_KNOTS = array<vec2u, ${KNOTS + 1}>(${knots});

// Wide numbers are 64 bits, high word first.
fn wideProduct(a: u32, b: u32) -> vec2u {
  let low = (a & 0xffffu) * (b & 0xffffu);
  let left = (a >> 16u) * (b & 0xffffu);
  let right = (a & 0xffffu) * (b >> 16u);
  let middle = (low >> 16u) + (left & 0xffffu) + (right & 0xffffu);
  return vec2u((a >> 16u) * (b >> 16u) + (left >> 16u) + (right >> 16u) + (middle >> 16u), a * b);
}

fn highProduct(a: u32, b: u32) -> u32 { return wideProduct(a, b).x; }

fn wideSum(a: vec2u, b: vec2u) -> vec2u {
  let low = a.y + b.y;
  return vec2u(a.x + b.x + select(0u, 1u, low < a.y), low);
}

fn wideDifference(a: vec2u, b: vec2u) -> vec2u { return vec2u(a.x - b.x - select(0u, 1u, a.y < b.y), a.y - b.y); }
fn wideShiftRight(a: vec2u, bits: u32) -> vec2u { return vec2u(a.x >> bits, (a.y >> bits) | (a.x << (32u - bits))); }

fn turnsOf(mantissa: u32, shift: u32) -> vec2u {
  let small = wideProduct(mantissa, 0x9391054au);
  let large = wideSum(wideProduct(mantissa, 0x28be60dbu), vec2u(0u, small.x));
  if (shift == 0u) { return vec2u(large.y, small.y); }
  return vec2u((large.y >> shift) | (large.x << (32u - shift)), (small.y >> shift) | (large.y << (32u - shift)));
}

// The angle runs from 0 to a quarter turn in 1/2^64, the sine from 0 to 1 in 1/2^63.
fn quarterSine(angle: vec2u) -> vec2u {
  let knot = angle.x >> 26u;
  let theta = highProduct((angle.x << 6u) | (angle.y >> 26u), 3373259426u);
  let square = highProduct(theta, theta);
  let cube = highProduct(theta, square);
  let sine = theta - highProduct(cube, 699051u) + highProduct(highProduct(cube, square), 34u);
  let versine = square - highProduct(highProduct(square, square), 349525u);
  let start = SINE_KNOTS[knot];
  let slope = SINE_KNOTS[${KNOTS}u - knot];
  let rise = wideShiftRight(wideProduct(slope.x + (slope.y >> 31u), sine), 5u);
  let fall = wideShiftRight(wideProduct(start.x + (start.y >> 31u), versine), 11u);
  return wideDifference(wideSum(start, rise), fall);
}

fn nearestFloat(value: vec2u) -> f32 {
  if (value.x == 0u) { return f32(value.y) / 9223372036854775808.0; }
  let empty = countLeadingZeros(value.x);
  var digits = value;
  if (empty > 0u) { digits = vec2u((value.x << empty) | (value.y >> (32u - empty)), value.y << empty); }
  let kept = digits.x >> 8u;
  let rest = digits.x & 0xffu;
  let isUp = rest > 128u || (rest == 128u && (digits.y != 0u || (kept & 1u) == 1u));
  return bitcast<f32>(bitcast<u32>(f32(kept + select(0u, 1u, isUp))) - ((23u + empty) << 23u));
}

fn sineOfTurns(turns: vec2u) -> f32 {
  var angle = vec2u((turns.x << 2u) | (turns.y >> 30u), turns.y << 2u);
  if (((turns.x >> 30u) & 1u) == 1u) { angle = ~angle; }
  let value = nearestFloat(quarterSine(angle));
  return select(value, -value, (turns.x >> 31u) == 1u);
}

fn turnsIn(x: f32) -> vec2u {
  let bits = bitcast<u32>(x);
  return turnsOf((bits & 0x7fffffu) | 0x800000u, 150u - ((bits >> 23u) & 0xffu));
}

fn sine(x: f32) -> f32 {
  if (abs(x) < 0.00390625) { return x - x * x * x / 6.0; }
  let value = sineOfTurns(turnsIn(x));
  return select(value, -value, x < 0.0);
}

fn cosine(x: f32) -> f32 {
  if (abs(x) < 0.00390625) { return 1.0 - x * x * 0.5; }
  let turns = turnsIn(x);
  return sineOfTurns(vec2u(turns.x + 0x40000000u, turns.y));
}
`;
