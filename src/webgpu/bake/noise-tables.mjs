function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.fround(((t ^ (t >>> 14)) >>> 0) / 4294967296);
  };
}

export function noiseTables(seed) {
  const next = mulberry32(seed ^ 0x9e3779b9);
  const noiseValues = Float32Array.from({ length: 256 }, next);
  const order = Uint32Array.from({ length: 256 }, (_, i) => i);
  for (let i = 255; i > 0; i--) {
    const j = Math.trunc(Math.fround(next() * (i + 1)));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const noiseOrder = new Uint32Array(512);
  noiseOrder.set(order);
  noiseOrder.set(order, 256);
  return { noiseOrder, noiseValues };
}
