// Queue writes and draw submissions use the same GPU queue. A range
// released after a draw can be reused by a later write in submission order.
export function createGaussianChunkArena(device, bytes) {
  const alignment = device.limits.minStorageBufferOffsetAlignment;
  const free = [{ offset:0, size:bytes }];
  let backing, allocated = 0, peak = 0, fallbacks = 0, allocations = 0;

  function allocate(size) {
    const reserved = Math.ceil(size / alignment) * alignment;
    let best = -1;
    for (let i = 0; i < free.length; i++) {
      if (free[i].size >= reserved && (best < 0 || free[i].size < free[best].size)) best = i;
    }
    if (best < 0) {
      fallbacks++;
      return null;
    }
    backing ??= device.createBuffer({ label:'Gaussian resident chunk arena', size:bytes,
      usage:GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    const span = free[best], offset = span.offset;
    span.offset += reserved;
    span.size -= reserved;
    if (!span.size) free.splice(best, 1);
    allocated += reserved;
    peak = Math.max(peak, allocated);
    allocations++;
    return { points:{ buffer:backing, offset, size }, buffer:backing, offset,
      release() {
        const next = free.findIndex(span => span.offset > offset);
        const at = next < 0 ? free.length : next;
        const left = free[at - 1], right = free[at];
        const before = left && left.offset + left.size === offset;
        const after = right && offset + reserved === right.offset;
        const merged = { offset:before ? left.offset : offset,
          size:reserved + (before ? left.size : 0) + (after ? right.size : 0) };
        free.splice(before ? at - 1 : at, Number(Boolean(before)) + Number(Boolean(after)), merged);
        allocated -= reserved;
      }
    };
  }

  return { allocate, stats:() => ({ bytes:backing ? bytes : 0, allocated, peak, allocations, fallbacks }),
    dispose() { backing?.destroy(); } };
}
