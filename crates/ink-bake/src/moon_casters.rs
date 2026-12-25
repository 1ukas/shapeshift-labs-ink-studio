use crate::gpu_scene::{visit_order, visits};
use crate::schema::caster_kinds::*;
use crate::schema::{CASTER_STRIDE, OP_BOX, OP_CUT};
use crate::sdf::{box_in_world, join_boxes, outline_box, Prim, PrimPayload, Scene, INFINITE_SOLID_RADIUS, NOWHERE};

const TOOL_PAD: f64 = 0.1;
const GROUND_PAD: f64 = 0.05;
const PIT_SLACK: f64 = 1.0;
const STEP_SCALE: f32 = 0.9;
const BUMP_STEP_SCALE: f32 = 0.8;
const SEGMENT_FLOATS: usize = 11;
const DEPTH_SLICES: usize = 1024;
const EVERYWHERE: Box6 = [f64::NEG_INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY, f64::INFINITY, f64::INFINITY, f64::INFINITY];

type Box6 = [f64; 6];

fn grown(b: Box6, pad: f64) -> Box6 {
    std::array::from_fn(|i| if i < 3 { b[i] - pad } else { b[i] + pad })
}

fn shared(a: Box6, b: Box6) -> Box6 {
    std::array::from_fn(|i| if i < 3 { a[i].max(b[i]) } else { a[i].min(b[i]) })
}

fn overlaps(a: Box6, b: Box6) -> bool {
    (0..3).all(|i| a[i] <= b[i + 3] && a[i + 3] >= b[i])
}

fn reach_of(p: &Prim) -> Box6 {
    if p.br > INFINITE_SOLID_RADIUS {
        return EVERYWHERE;
    }
    let pad = p.k as f64 + p.bump_amp as f64;
    if p.opcode == OP_BOX || p.opcode == OP_CUT {
        return grown(p.aabb.map(f64::from), pad);
    }
    let [x, y, z] = p.bc.map(f64::from);
    grown([x, y, z, x, y, z], p.br as f64 + pad)
}

fn casts_shadow(scene: &Scene, p: &Prim) -> bool {
    scene.material(p.mat_id).is_some_and(|m| !m.is_em() && !m.is_skip() && !m.is_glass())
}

fn kind_of(p: &Prim) -> u32 {
    match p.payload {
        _ if p.bump_amp > 0.0 => CASTER_MARCHED,
        PrimPayload::Box { rd, .. } => if rd == 0.0 { CASTER_SHARP_BOX } else { CASTER_ROUND_BOX },
        PrimPayload::Ball { .. } => CASTER_BALL,
        _ => CASTER_MARCHED,
    }
}

fn ground_within(scene: &Scene, p: &Prim, region: Box6) -> Option<Box6> {
    let PrimPayload::Heightfield { x0, z0, cell, cols, rows, pit_depth, heights_off, sx0, sz0, sx1, sz1, .. } = p.payload else { return None };
    let [x0, z0, cell, deepest] = [x0, z0, cell, pit_depth].map(f64::from);
    let mut clip = shared([sx0 as f64, region[1], sz0 as f64, sx1 as f64, region[4], sz1 as f64], region);
    if clip[0] > clip[3] || clip[2] > clip[5] {
        return None;
    }
    let within = |at: f64, count: usize| at.max(0.0).min(count as f64 - 1.0) as usize;
    let columns = within(((clip[0] - x0) / cell).floor(), cols)..=within(((clip[3] - x0) / cell).ceil(), cols);
    let mut low = f64::INFINITY;
    let mut high = f64::NEG_INFINITY;
    for row in within(((clip[2] - z0) / cell).floor(), rows)..=within(((clip[5] - z0) / cell).ceil(), rows) {
        let first = heights_off + row * cols;
        for &height in &scene.extra_floats[first + columns.start()..=first + columns.end()] {
            let height = height as f64;
            if height > deepest + PIT_SLACK {
                low = low.min(height);
                high = high.max(height);
            }
        }
    }
    clip[1] = (low - GROUND_PAD).max(region[1]);
    clip[4] = (high + GROUND_PAD).min(region[4]);
    (clip[1] <= clip[4]).then_some(clip)
}

struct Tool {
    index: u32,
    reach: Box6,
}

fn is_cut_within(tools: &[Tool], region: Box6) -> bool {
    let near = grown(region, TOOL_PAD);
    tools.iter().any(|tool| overlaps(tool.reach, near))
}

// What throws a moon shadow: the shapes of a level, each with the shapes cut out of it and the box it lies in.
pub struct MoonCasters {
    pub words: Vec<u32>,
    pub members: Vec<u32>,
}

impl MoonCasters {
    pub const fn new() -> Self {
        Self { words: Vec::new(), members: Vec::new() }
    }

    pub fn build(&mut self, scene: &Scene, regions: &[Box6]) {
        self.words.clear();
        self.members.clear();
        let level = regions.iter().copied().fold(NOWHERE, join_boxes);
        let prim = |index: u32| &scene.prims[index as usize];
        let order = visit_order(scene);
        let mut tools = Vec::new();
        let mut casting = Vec::new();
        for (_, positives, negatives) in visits(scene, &order) {
            tools.clear();
            tools.extend(negatives.iter().map(|&index| Tool { index, reach: reach_of(prim(index)) }));
            casting.clear();
            casting.extend(positives.iter().copied().filter(|&index| casts_shadow(scene, prim(index))));
            // Neighbours in a layer that melt into each other are one caster, every other shape is its own.
            let mut rest = &casting[..];
            while let Some(&first) = rest.first() {
                let melts = |index: &&u32| prim(first).k > 0.0 && prim(**index).group == prim(first).group;
                let (group, others) = rest.split_at(1 + rest[1..].iter().take_while(melts).count());
                if group.len() == 1 {
                    self.add_shape(scene, first, &tools, regions, level);
                } else {
                    let reach = group.iter().map(|&index| reach_of(prim(index))).fold(NOWHERE, join_boxes);
                    self.add(scene, CASTER_MARCHED, first, shared(reach, level), group, &tools);
                }
                rest = others;
            }
        }
    }

    fn add_shape(&mut self, scene: &Scene, index: u32, tools: &[Tool], regions: &[Box6], level: Box6) {
        let p = &scene.prims[index as usize];
        let clip = shared(reach_of(p), level);
        match p.payload {
            PrimPayload::Heightfield { .. } => {
                for &region in regions {
                    if let Some(ground) = ground_within(scene, p, region) {
                        let kind = if is_cut_within(tools, region) { CASTER_MARCHED } else { CASTER_GROUND };
                        self.add(scene, kind, index, ground, &[index], tools);
                    }
                }
            }
            PrimPayload::Tube { segs_off, segs_len, .. } if p.bump_amp == 0.0 && !is_cut_within(tools, clip) => {
                for segment in 0..segs_len {
                    let at = p.extra_off + 1 + segment * SEGMENT_FLOATS;
                    self.add(scene, CASTER_SEGMENT, at as u32, shared(scene.tube_segs.segment_box(segs_off + segment), level), &[], &[]);
                }
            }
            PrimPayload::Extrude { depth, rd, lo, hi, .. } if p.bump_amp <= 0.0 => {
                let outline = box_in_world(p, outline_box(lo, hi, depth, rd as f64));
                self.add(scene, CASTER_OUTLINE, index, shared(clip, outline), &[index], tools);
            }
            _ => self.add(scene, kind_of(p), index, clip, &[index], tools),
        }
    }

    fn add(&mut self, scene: &Scene, kind: u32, shape: u32, clip: Box6, positives: &[u32], tools: &[Tool]) {
        if (0..3).any(|i| clip[i] > clip[i + 3]) {
            return;
        }
        let prim = |index: u32| &scene.prims[index as usize];
        let first = self.members.len();
        let near = grown(clip, TOOL_PAD);
        self.members.extend(positives);
        self.members.extend(tools.iter().filter(|tool| overlaps(tool.reach, near)).map(|tool| tool.index));
        let cutting = self.members.len() - first - positives.len();
        let blend = if positives.len() > 1 { prim(positives[0]).k } else { 0.0 };
        let is_bumpy = positives.iter().any(|&index| prim(index).bump_amp > 0.0);
        let scale = if is_bumpy { BUMP_STEP_SCALE } else { STEP_SCALE };
        let [x0, y0, z0, x1, y1, z1] = clip.map(|v| (v as f32).to_bits());
        self.words.extend([kind, shape, first as u32, positives.len() as u32, cutting as u32, blend.to_bits(), 0, 0]);
        self.words.extend([x0, y0, z0, 0, x1, y1, z1, scale.to_bits(), 0, 0, 0, 0]);
    }
}

#[derive(Clone, Copy)]
#[repr(C)]
pub struct MoonFrame {
    pub origin: [f64; 3],
    pub right: [f64; 3],
    pub up: [f64; 3],
    pub ray_dir: [f64; 3],
    pub texel: f64,
    pub width: f64,
    pub height: f64,
    pub max_depth: f64,
}

impl MoonFrame {
    fn extent(&self, caster: &[u32], axis: [f64; 3], side: f64) -> f64 {
        (0..3).fold(0.0, |sum, i| {
            let corner = if axis[i] * side > 0.0 { 12 } else { 8 };
            sum + (f32::from_bits(caster[corner + i]) as f64 - self.origin[i]) * axis[i]
        })
    }

    fn texels(&self, caster: &[u32], axis: [f64; 3], count: f64) -> Option<(u32, u32)> {
        let first = (self.extent(caster, axis, -1.0) / self.texel).floor().max(0.0);
        let last = (self.extent(caster, axis, 1.0) / self.texel).ceil().min(count - 1.0);
        (first <= last).then(|| (first as u32, (last - first) as u32 + 1))
    }

    fn slice_of(&self, depth: f32) -> usize {
        ((depth as f64 / self.max_depth * DEPTH_SLICES as f64).floor().max(0.0) as usize).min(DEPTH_SLICES - 1)
    }
}

// The casters laid out on the moon map as seen along its rays: nearer ones first, each with the blocks of texels it covers.
pub struct AimedCasters {
    pub words: Vec<u32>,
    pub blocks: u32,
}

impl AimedCasters {
    pub const fn new() -> Self {
        Self { words: Vec::new(), blocks: 0 }
    }

    pub fn aim(&mut self, casters: &[u32], frame: &MoonFrame) {
        self.words.clear();
        self.blocks = 0;
        let mut nearest_first: Vec<(usize, f32, &[u32])> = casters.chunks_exact(CASTER_STRIDE).map(|caster| {
            let nearest = frame.extent(caster, frame.ray_dir, -1.0) as f32;
            (frame.slice_of(nearest), nearest, caster)
        }).collect();
        nearest_first.sort_by_key(|&(slice, ..)| slice);
        for (_, nearest, caster) in nearest_first {
            let (Some((x, columns)), Some((y, rows))) = (frame.texels(caster, frame.right, frame.width), frame.texels(caster, frame.up, frame.height)) else {
                continue;
            };
            let first = self.words.len();
            self.words.extend(&caster[..16]);
            self.words.extend([x, y, columns, rows]);
            self.words[first + 7] = self.blocks;
            self.words[first + 11] = nearest.to_bits();
            self.blocks += columns.div_ceil(BLOCK) * rows.div_ceil(BLOCK);
        }
    }
}
