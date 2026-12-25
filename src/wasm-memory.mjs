// Copies values into memory of `wasm` that lasts until its next `reset`.
export function placeValues(wasm, values) {
  const at = wasm.alloc(values.byteLength, values.BYTES_PER_ELEMENT) >>> 0;
  new values.constructor(wasm.memory.buffer, at, values.length).set(values);
  return at;
}
