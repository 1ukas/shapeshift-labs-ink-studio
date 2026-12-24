export const surfaceGroupSplats = 128;
export const surfaceDrawBytes = 12 * 4;
export const surfaceDiscDrawOffset = 4 * 4;
export const surfaceVisibleOffset = 8 * 4;

const scanLanes = 128;

const orderShader = /* wgsl */ `
struct Kept { tiles: u32, discs: u32 }
struct Draw { tiles: vec4u, discs: vec4u, visible: u32 }
@group(0) @binding(0) var<storage, read_write> groups: array<Kept>;
@group(0) @binding(1) var<storage, read_write> draw: Draw;
@group(0) @binding(2) var<uniform> extent: vec4u;
@group(0) @binding(3) var<storage, read_write> order: array<u32>;

var<workgroup> sums: array<vec2u, ${scanLanes}>;

@compute @workgroup_size(${scanLanes})
fn scan(@builtin(local_invocation_index) lane: u32) {
  let groupCount = extent.y;
  let stride = (groupCount + ${scanLanes - 1}u) / ${scanLanes}u;
  let start = min(lane * stride, groupCount);
  let stop = min(start + stride, groupCount);
  var own = vec2u(0u);
  for (var i = start; i < stop; i++) { own += vec2u(groups[i].tiles, groups[i].discs); }
  sums[lane] = own;
  workgroupBarrier();
  for (var span = 1u; span < ${scanLanes}u; span *= 2u) {
    var prior = vec2u(0u);
    if (lane >= span) { prior = sums[lane - span]; }
    workgroupBarrier();
    sums[lane] += prior;
    workgroupBarrier();
  }
  var first = sums[lane] - own;
  for (var i = start; i < stop; i++) {
    let kept = groups[i];
    groups[i] = Kept(first.x, first.y);
    first += vec2u(kept.tiles, kept.discs);
  }
  if (lane == ${scanLanes - 1}u) {
    let total = sums[lane];
    groups[groupCount] = Kept(total.x, total.y);
    draw = Draw(vec4u(4u, total.x, 0u, 0u), vec4u(4u, total.y, 0u, 0u), total.x + total.y);
  }
}

@compute @workgroup_size(${surfaceGroupSplats})
fn list(@builtin(workgroup_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  let first = groups[id.x];
  let next = groups[id.x + 1u];
  let slot = id.x * ${surfaceGroupSplats}u;
  if (lane < next.tiles - first.tiles) { order[first.tiles + lane] = slot + lane; }
  if (lane < next.discs - first.discs) {
    order[arrayLength(&order) - 1u - first.discs - lane] = slot + ${surfaceGroupSplats - 1}u - lane;
  }
}
`;

export const surfaceGroupsOf = splats => Math.ceil(splats / surfaceGroupSplats);

export async function createSurfaceOrder(device) {
  const usage = GPUBufferUsage;
  const alignment = Math.max(16, device.limits.minUniformBufferOffsetAlignment);
  const module = device.createShaderModule({ label: 'Gaussian surface order', code: orderShader });
  const [scan, list] = await Promise.all(['scan', 'list'].map(entryPoint =>
    device.createComputePipelineAsync({ label: 'Gaussian surface ' + entryPoint, layout: 'auto', compute: { module, entryPoint } })));

  function bind(pipeline, buffers) {
    return device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
      entries: Object.entries(buffers).map(([binding, resource]) => ({ binding: Number(binding), resource })) });
  }

  function buffers(groupCapacity, handleCapacity, pool) {
    const groups = pool.allocate('Gaussian surface groups', (groupCapacity + 1) * 8, usage.STORAGE);
    const order = pool.allocate('Gaussian surface order', groupCapacity * surfaceGroupSplats * 4, usage.STORAGE);
    const draw = pool.allocate('Gaussian surface draw arguments', surfaceDrawBytes, usage.STORAGE | usage.INDIRECT | usage.COPY_SRC);
    const placements = pool.allocate('Gaussian surface placements', handleCapacity * alignment, usage.UNIFORM | usage.COPY_DST);
    const placementData = new Uint32Array(placements.size / 4);
    const placementGroups = [];
    const scanGroup = bind(scan, { 0: { buffer: groups }, 1: { buffer: draw }, 2: { buffer: placements, size: 16 } });
    const listGroup = bind(list, { 0: { buffer: groups }, 3: { buffer: order } });
    return {
      groups, order, draw, placements,
      place(groupCounts) {
        let first = 0;
        groupCounts.forEach((count, i) => {
          placementData[i * alignment / 4] = first;
          first += count;
        });
        placementData[1] = first;
        return placementData.subarray(0, Math.max(1, groupCounts.length) * alignment / 4);
      },
      placement(pipeline, index) {
        return placementGroups[index] ??= device.createBindGroup({ layout: pipeline.getBindGroupLayout(1),
          entries: [{ binding: 0, resource: { buffer: placements, offset: index * alignment, size: 16 } }] });
      },
      encode(pass, groupCount) {
        pass.setPipeline(scan);
        pass.setBindGroup(0, scanGroup);
        pass.dispatchWorkgroups(1);
        pass.setPipeline(list);
        pass.setBindGroup(0, listGroup);
        pass.dispatchWorkgroups(groupCount);
      }
    };
  }
  return { buffers };
}
