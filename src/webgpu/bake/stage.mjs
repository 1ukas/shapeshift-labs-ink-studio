export const LANES = 256;
export const GROUPS = 1024;
const BINDING_ALIGNMENT = 256;

export const mapValues = (object, map) => Object.fromEntries(Object.entries(object).map(([name, value]) => [name, map(value)]));

export function layOut(sizes, start = 0) {
  let offset = start;
  const ranges = mapValues(sizes, size => {
    const range = { offset, size };
    offset += Math.ceil(size / BINDING_ALIGNMENT) * BINDING_ALIGNMENT;
    return range;
  });
  return { ranges, size: offset };
}

// Chrome spends 0.35 ms on every indirect dispatch, so each pass runs the same lanes and they stride through its list.
export const overEach = (kernel, item, count) => /* wgsl */ `
@compute @workgroup_size(${LANES})
fn ${kernel}(@builtin(global_invocation_id) id: vec3u) {
  let count = ${count};
  for (var index = id.x; index < count; index += ${LANES * GROUPS}u) { ${item}(index); }
}
`;

// `kernels` lists for each entry point which of the numbered bindings of the shader it uses.
export async function createStage(device, label, code, kernels) {
  const module = device.createShaderModule({ label, code });
  const pipelines = Object.fromEntries(await Promise.all(Object.keys(kernels).map(async entryPoint => [
    entryPoint,
    await device.createComputePipelineAsync({ label: `${label} ${entryPoint}`, layout: 'auto', compute: { module, entryPoint } })
  ])));

  const bind = (buffers, isUsed = () => true) => Object.fromEntries(Object.entries(kernels).filter(([name]) => isUsed(name)).map(([name, bindings]) => [name, device.createBindGroup({
    layout: pipelines[name].getBindGroupLayout(0),
    entries: bindings.map(binding => ({ binding, resource: buffers[binding] instanceof GPUBuffer ? { buffer: buffers[binding] } : buffers[binding] }))
  })]));

  function run(pass, groups, name, count = GROUPS, rows = 1) {
    pass.setPipeline(pipelines[name]);
    pass.setBindGroup(0, groups[name]);
    pass.dispatchWorkgroups(count, rows);
  }

  return { bind, run };
}
