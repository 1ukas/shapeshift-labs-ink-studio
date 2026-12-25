mod faces;
mod rows;

use crate::schema::{self, FLAG_HAS_MAX_THICKNESS, GPU_PRIM_STRIDE};
use crate::sdf::{Extent, Prim, PrimPayload, Scene, NOWHERE};
use crate::search_grid::SearchGrid;
use crate::shade::BuilderNoise;
use crate::tiles::is_tiled;
use rows::SampleRows;

const HEIGHTFIELD_SLOPE: f64 = 0.7;
const LOOSE_SLOPE: f64 = 0.5;
const ENDLESS: f64 = 1e9;
const LEAST_SKY_REACH: f64 = 0.43;
const NEAR_CELL: f64 = 0.5;
const SKY_CELL: f64 = 1.0;
const EDGE_FLOATS: usize = 8;
const UPRIGHT: [[f32; 3]; 3] = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];

// Where a buffer lies in memory, for a reader outside.
#[derive(Clone, Copy)]
#[repr(C)]
pub struct Buffer {
    at: *const u8,
    bytes: usize,
}

impl Buffer {
    pub fn of<T>(values: &[T]) -> Self {
        Self { at: values.as_ptr().cast(), bytes: std::mem::size_of_val(values) }
    }
}

pub type Places = [Extent];

impl Extent {
    // A shape with broken numbers has no box and leaves no splats.
    pub fn is_real(&self) -> bool {
        self.aabb[0] <= self.aabb[3]
    }
}

// The shapes by group inside their layer. Which of two samples stays depends on this order.
pub fn visit_order(scene: &Scene) -> Vec<u32> {
    let mut order: Vec<u32> = (0..scene.prims.len() as u32).collect();
    for layer in &scene.layers {
        order[layer.pos_start..layer.pos_end].sort_by_key(|&index| scene.prims[index as usize].group);
    }
    order
}

// Every layer that has shapes, with its positive and its negative ones.
pub fn visits<'a>(scene: &'a Scene, order: &'a [u32]) -> impl Iterator<Item = (u32, &'a [u32], &'a [u32])> {
    scene.layers.iter().enumerate()
        .filter(|(_, layer)| layer.pos_start < layer.pos_end)
        .map(|(index, layer)| (index as u32, &order[layer.pos_start..layer.pos_end], &order[layer.neg_start..layer.neg_end]))
}

// The GPU numbers the shapes that cuts are made of behind all others.
fn shapes(scene: &Scene) -> impl Iterator<Item = &Prim> {
    scene.prims.iter().chain(&scene.cut_children)
}

fn is_shown(scene: &Scene, p: &Prim) -> bool {
    scene.material(p.mat_id).is_some_and(|material| !material.is_skip())
}

fn place_of(scene: &Scene, p: &Prim) -> Extent {
    let sag = p.bump_amp as f64;
    match p.payload {
        PrimPayload::Cut { base_idx, .. } => {
            let base = place_of(scene, &scene.cut_children[base_idx]);
            Extent { sag: base.sag + sag, ..base }
        }
        PrimPayload::Heightfield { heights_off, cols, rows, pit_depth, .. } => {
            let top = scene.extra_floats[heights_off..heights_off + cols * rows].iter().fold(pit_depth, |top, &height| top.max(height));
            Extent { aabb: [-ENDLESS, -ENDLESS, -ENDLESS, ENDLESS, top as f64, ENDLESS], slope: HEIGHTFIELD_SLOPE, sag }
        }
        PrimPayload::Poly { .. } | PrimPayload::Vault { .. } | PrimPayload::VaultDome { .. } => {
            Extent { aabb: p.aabb.map(f64::from), slope: LOOSE_SLOPE, sag }
        }
        _ => scene.extent(p).unwrap_or(Extent { aabb: NOWHERE, slope: 1.0, sag }),
    }
}

// Where the numbers of a shape lie: in the floats of the scene, behind them in the derived ones, or among the shapes.
struct Form {
    data: usize,
    count: usize,
    shape: [f32; 4],
}

fn form_of(scene: &Scene, p: &Prim) -> Option<Form> {
    let e = p.extra_off;
    let form = |data: usize, count: usize, shape: [f32; 4]| Some(Form { data, count, shape });
    match p.payload {
        PrimPayload::Box { hx, hy, hz, rd } => form(e, 0, [hx, hy, hz, rd]),
        PrimPayload::Ball { rx, ry, rz, .. } => form(e, 0, [rx, ry, rz, 0.0]),
        PrimPayload::Lathe { h, radii_off, radii_len } => form(radii_off, radii_len, [h, 0.0, 0.0, 0.0]),
        PrimPayload::Tube { segs_len, .. } => form(e + 1, segs_len, [0.0; 4]),
        PrimPayload::Torus { major, minor } => form(e, 0, [major, minor, 0.0, 0.0]),
        PrimPayload::Extrude { depth, rd, edges_len, .. } => form(0, edges_len, [depth, rd, 0.0, 0.0]),
        PrimPayload::Vault { .. } | PrimPayload::VaultDome { .. } | PrimPayload::Heightfield { .. } => form(e, 0, [0.0; 4]),
        PrimPayload::Poly { rd, faces_len, .. } => form(e + 2, faces_len, [rd, 0.0, 0.0, 0.0]),
        PrimPayload::Cut { base_idx, tools_len, r, .. } => form(scene.prims.len() + base_idx, tools_len, [r, 0.0, 0.0, 0.0]),
        PrimPayload::None => None,
    }
}

fn write_outline(scene: &Scene, p: &Prim, derived: &mut Vec<f32>) {
    let PrimPayload::Extrude { edges_off, edges_len, lo, hi, .. } = p.payload else { return };
    let edges = &scene.extrude_edges;
    for i in edges_off..edges_off + edges_len {
        derived.extend([edges.px[i], edges.py[i], edges.ex[i], edges.ey[i], edges.inv_denom[i], edges.ex_over_ey[i], edges.qy[i], 0.0]);
    }
    derived.extend([lo[0], lo[1], hi[0], hi[1]]);
}

// Everything that the GPU needs to bake the shapes of a scene.
pub struct GpuScene {
    pub prims: Vec<u32>,
    pub derived: Vec<f32>,
    pub materials: Vec<u32>,
    pub paths: Vec<f32>,
    pub mask_polys: Vec<u32>,
    pub noise_order: Vec<u32>,
    pub noise_values: Vec<f32>,
    pub near: SearchGrid,
    pub sky: SearchGrid,
    pub sources: Vec<u32>,
    pub samples: SampleRows,
    pub light: [f32; 8],
    pub near_place: [u32; 7],
    pub sky_place: [u32; 7],
    order: Vec<u32>,
    places: Vec<Extent>,
}

impl GpuScene {
    pub const fn new() -> Self {
        Self {
            prims: Vec::new(),
            derived: Vec::new(),
            materials: Vec::new(),
            paths: Vec::new(),
            mask_polys: Vec::new(),
            noise_order: Vec::new(),
            noise_values: Vec::new(),
            near: SearchGrid::new(),
            sky: SearchGrid::new(),
            sources: Vec::new(),
            samples: SampleRows::new(),
            light: [0.0; 8],
            near_place: [0; 7],
            sky_place: [0; 7],
            order: Vec::new(),
            places: Vec::new(),
        }
    }

    // Fails for a scene with a shape that the GPU cannot bake.
    pub fn build(&mut self, scene: &Scene, noise: &BuilderNoise) -> bool {
        self.order = visit_order(scene);
        self.places.clear();
        self.places.extend(shapes(scene).map(|p| place_of(scene, p)));
        if scene.cut_children.iter().any(|p| p.opcode == schema::OP_CUT) || !self.write_prims(scene) {
            return false;
        }
        self.write_tables(scene, noise);
        faces::write(scene, &mut self.sources);
        self.write_samples(scene);
        self.near.build(scene, &self.order, &self.places, schema::grid_reach::NEAR_REACH, NEAR_CELL);
        let sky_reach = self.farthest_start(scene);
        self.sky.build(scene, &self.order, &self.places, sky_reach, SKY_CELL);
        self.near_place = self.near.place();
        self.sky_place = self.sky.place();
        true
    }

    // The buffers in the order of BUFFERS and WORLD in `src/webgpu/bake/scene.mjs`.
    pub fn buffers(&self, scene: &Scene) -> [Buffer; 24] {
        [
            Buffer::of(&self.prims),
            Buffer::of(&self.sources),
            Buffer::of(&self.samples.rows),
            Buffer::of(&self.samples.spans),
            Buffer::of(&self.samples.boxes),
            Buffer::of(&self.light),
            Buffer::of(&self.near_place),
            Buffer::of(&self.sky_place),
            Buffer::of(&scene.extra_floats),
            Buffer::of(&self.derived),
            Buffer::of(&self.materials),
            Buffer::of(&scene.material_floats),
            Buffer::of(&scene.palette),
            Buffer::of(&self.paths),
            Buffer::of(&self.mask_polys),
            Buffer::of(&scene.mask_verts),
            Buffer::of(&self.noise_order),
            Buffer::of(&self.noise_values),
            Buffer::of(&self.near.bricks),
            Buffer::of(&self.near.cells),
            Buffer::of(&self.near.items),
            Buffer::of(&self.sky.bricks),
            Buffer::of(&self.sky.cells),
            Buffer::of(&self.sky.items),
        ]
    }

    fn write_prims(&mut self, scene: &Scene) -> bool {
        self.derived.clear();
        self.prims.clear();
        self.prims.resize(self.places.len() * GPU_PRIM_STRIDE, 0);
        for (words, (p, place)) in self.prims.chunks_exact_mut(GPU_PRIM_STRIDE).zip(shapes(scene).zip(&self.places)) {
            let Some(mut form) = form_of(scene, p) else { return false };
            if let PrimPayload::Extrude { .. } = p.payload {
                form.data = scene.extra_floats.len() + self.derived.len();
                write_outline(scene, p, &mut self.derived);
            }
            write_prim(words, p, place, &form);
        }
        for (index, layer) in scene.layers.iter().enumerate() {
            for prim in (layer.pos_start..layer.pos_end).chain(layer.neg_start..layer.neg_end) {
                self.write_layer(scene, prim, index as u32);
            }
        }
        true
    }

    fn write_layer(&mut self, scene: &Scene, prim: usize, layer: u32) {
        self.prims[prim * GPU_PRIM_STRIDE + 2] = layer;
        if let PrimPayload::Cut { base_idx, tools_len, .. } = scene.prims[prim].payload {
            let first = scene.prims.len() + base_idx;
            for child in first..=first + tools_len {
                self.prims[child * GPU_PRIM_STRIDE + 2] = layer;
            }
        }
    }

    fn write_tables(&mut self, scene: &Scene, noise: &BuilderNoise) {
        self.materials.clear();
        for m in &scene.materials {
            self.materials.extend([
                m.ramp_off as u32, m.ramp_len as u32, m.flags, m.pattern_kind,
                m.pattern_off as u32, m.pattern_len as u32, m.fat.to_bits(), m.em_value.to_bits(),
            ]);
        }
        self.paths.clear();
        self.paths.extend(scene.paths.iter().flat_map(|p| [p.ax, p.az, p.bx, p.bz, p.half_w]));
        self.mask_polys.clear();
        for m in &scene.mask_polys {
            self.mask_polys.extend([m.start as u32, m.count as u32, m.zone]);
            self.mask_polys.extend([m.min_x, m.min_z, m.max_x, m.max_z, m.height].map(f32::to_bits));
        }
        self.noise_order.clear();
        self.noise_order.extend(noise.order().iter().map(|&place| place as u32));
        self.noise_values.clear();
        self.noise_values.extend(noise.values());
        let sun = scene.sun.as_ref().map_or([0.0; 4], |sun| [sun.dir[0], sun.dir[1], sun.dir[2], sun.strength]);
        self.light = [sun[0], sun[1], sun[2], sun[3], scene.amb, scene.sky, scene.wob, scene.fat];
    }

    fn sampled<'a>(&'a self, scene: &'a Scene) -> impl Iterator<Item = u32> + 'a {
        visits(scene, &self.order).flat_map(|(_, positives, negatives)| positives.iter().chain(negatives)).copied().filter(|&index| {
            let p = &scene.prims[index as usize];
            is_shown(scene, p) && self.places[index as usize].is_real() && !is_tiled(scene, p)
        })
    }

    fn write_samples(&mut self, scene: &Scene) {
        let mut samples = std::mem::replace(&mut self.samples, SampleRows::new());
        let mut derived = std::mem::take(&mut self.derived);
        samples.clear();
        for root in self.sampled(scene) {
            samples.add_shape(scene, root, &self.prims, self.places[root as usize].aabb, &mut derived);
        }
        self.samples = samples;
        self.derived = derived;
    }

    // The farthest from the surface that a sample still starts its way to it.
    fn farthest_start(&self, scene: &Scene) -> f64 {
        self.sampled(scene).map(|index| &scene.prims[index as usize]).fold(LEAST_SKY_REACH, |most, p| {
            most.max(p.res as f64 * 0.7 + p.bump_amp as f64 + p.reach as f64)
        })
    }
}

fn write_prim(words: &mut [u32], p: &Prim, place: &Extent, form: &Form) {
    let [u, v, w] = p.axes.map_or(UPRIGHT, |axes| [axes.u, axes.v, axes.w]);
    let box_f32 = place.aabb.map(|v| v as f32);
    let max_thickness = if (p.flags & FLAG_HAS_MAX_THICKNESS) != 0 { p.max_thickness } else { ENDLESS as f32 };
    words[..8].copy_from_slice(&[p.opcode, p.flags, 0, p.owner_id, p.mat_id, p.group, form.data as u32, form.count as u32]);
    let floats: [f32; GPU_PRIM_STRIDE - 8] = [
        p.bc[0], p.bc[1], p.bc[2], p.k,
        u[0], u[1], u[2], place.slope as f32,
        v[0], v[1], v[2], place.sag as f32,
        w[0], w[1], w[2], p.res,
        box_f32[0], box_f32[1], box_f32[2], p.bump_amp,
        box_f32[3], box_f32[4], box_f32[5], p.bump_freq,
        form.shape[0], form.shape[1], form.shape[2], form.shape[3],
        p.bump_phase, max_thickness, p.reach, p.br,
    ];
    for (word, float) in words[8..].iter_mut().zip(floats) {
        *word = float.to_bits();
    }
}
