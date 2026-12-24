export const COUNTERS = [
  'faces', 'patches', 'next', 'samples', 'touching', 'mixed', 'tiles',
  'batch', 'candidates', 'settled', 'dabs', 'reaches', 'open',
  'splats', 'coarse', 'overflow'
];
export const LISTS = ['faces', 'patches', 'tiles', 'dabs', 'splats'];

const upper = name => name.toUpperCase();

export const countersWgsl = /* wgsl */ `
${COUNTERS.map((name, i) => `const COUNT_${upper(name)}: u32 = ${i}u;`).join('\n')}
${LISTS.map((name, i) => `const OVERFLOW_${upper(name)}: u32 = ${1 << i}u;`).join('\n')}

@group(0) @binding(11) var<storage, read_write> counters: array<atomic<u32>, ${COUNTERS.length}>;

fn overflow(list: u32) { atomicOr(&counters[COUNT_OVERFLOW], list); }

struct Slot { index: u32, isFree: bool }

fn takeSlot(counter: u32, capacity: u32, list: u32) -> Slot {
  let index = atomicAdd(&counters[counter], 1u);
  if (index >= capacity) { overflow(list); }
  return Slot(index, index < capacity);
}
`;
