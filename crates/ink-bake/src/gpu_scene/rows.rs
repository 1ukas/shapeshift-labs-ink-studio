use std::f64::consts::PI;

use super::EDGE_FLOATS;
use crate::schema::row_kinds::*;
use crate::schema::{GPU_PRIM_STRIDE, SAMPLE_ROW_STRIDE};
use crate::sdf::{Prim, PrimPayload, Scene};

const TURN: f32 = std::f32::consts::TAU;
const ROW_SPACING: f32 = 0.87;
const SEGMENT_FLOATS: usize = 11;
const POLY_FACE_FLOATS: usize = 11;
const STRAIGHT_JOINT: f64 = 0.95;
const SMALLEST_ACROSS: f64 = 1e-4;

// The samples of the shapes in runs that a shader can count through, in the order in which `bake_window` takes them.
// Each shape has a span of rows with its number of samples, and the box it lies in.
pub struct SampleRows {
    pub rows: Vec<u32>,
    pub spans: Vec<u32>,
    pub boxes: Vec<f64>,
}

#[derive(Default)]
struct Row {
    item: usize,
    n: usize,
    m: usize,
    count: usize,
    at: [f32; 4],
}

impl Row {
    fn run(n: usize, at: [f32; 4]) -> Self {
        Self { n, count: n, at, ..Self::default() }
    }

    fn sheet(item: usize, n: usize, m: usize) -> Self {
        Self { item, n, m, count: n * m, ..Self::default() }
    }
}

// The counts decide how many samples a shape gets, so they are worked out in 32 bits like in `Scene::sample_prim`.
fn steps_in(length: f32, res: f32, fewest: usize) -> usize {
    ((length / res).ceil() as usize).max(fewest)
}

fn ring_steps(radius: f32, res: f32, fewest: usize) -> usize {
    steps_in(TURN * radius, res, fewest)
}

fn arch_steps(radius: f32, apex: f32, lift: f32, res: f32) -> usize {
    steps_in((radius + lift) * apex, res, 2)
}

// `sample_prim` adds up the steps of a cap, and joints of a pattern can lie closer to a step than that sum drifts.
fn push_steps(from: f32, to: f32, step: f32, steps: &mut Vec<f32>) -> usize {
    let before = steps.len();
    let mut at = from;
    while at <= to {
        steps.push(at);
        at += step;
    }
    steps.len() - before
}

impl SampleRows {
    pub const fn new() -> Self {
        Self { rows: Vec::new(), spans: Vec::new(), boxes: Vec::new() }
    }

    pub fn clear(&mut self) {
        self.rows.clear();
        self.spans.clear();
        self.boxes.clear();
    }

    fn row_count(&self) -> u32 {
        (self.rows.len() / SAMPLE_ROW_STRIDE) as u32
    }

    pub fn add_shape(&mut self, scene: &Scene, root: u32, prims: &[u32], place: [f64; 6], derived: &mut Vec<f32>) {
        let p = &scene.prims[root as usize];
        let first = self.row_count();
        let mut writer = Writer {
            scene,
            derived,
            rows: &mut self.rows,
            root,
            shape: root,
            data: prims[root as usize * GPU_PRIM_STRIDE + 6] as usize,
            mask: 0,
            res: if p.bump_amp > 0.0 { p.res * 0.8 } else { p.res },
            samples: 0,
        };
        if let PrimPayload::Cut { base_idx, tools_len, mask, .. } = p.payload {
            for child in base_idx..=base_idx + tools_len {
                let shape = scene.prims.len() + child;
                writer.shape = shape as u32;
                writer.data = prims[shape * GPU_PRIM_STRIDE + 6] as usize;
                writer.mask = if !mask { 0 } else if child == base_idx { OUTSIDE_TOOLS } else { INSIDE_BASE };
                writer.add_all(&scene.cut_children[child]);
            }
        } else {
            writer.add_all(p);
        }
        let samples = writer.samples;
        self.spans.extend([first, self.row_count(), samples]);
        self.boxes.extend(place);
    }
}

struct Writer<'a> {
    scene: &'a Scene,
    derived: &'a mut Vec<f32>,
    rows: &'a mut Vec<u32>,
    root: u32,
    shape: u32,
    data: usize,
    mask: u32,
    res: f32,
    samples: u32,
}

impl Writer<'_> {
    fn add(&mut self, kind: u32, Row { item, n, m, count, at }: Row) {
        if count == 0 {
            return;
        }
        self.rows.extend([self.root, self.shape, kind | self.mask, 0, item as u32, n as u32, m as u32, count as u32]);
        self.rows.extend(at.map(f32::to_bits));
        self.samples += count as u32;
    }

    fn add_all(&mut self, p: &Prim) {
        let res = self.res;
        match p.payload {
            PrimPayload::Ball { rx, ry, rz, .. } => self.add_ball([rx, ry, rz].map(f64::from), res as f64),
            PrimPayload::Box { hx, hy, hz, .. } => {
                let across = [hx, hy, hz].map(|half| ((2.0 * half) / res).round().max(1.0) as usize);
                for axis in 0..3 {
                    let (n, m) = (across[(axis + 1) % 3], across[(axis + 2) % 3]);
                    self.add(ROW_BOX, Row { count: 2 * n * m, ..Row::sheet(axis, n, m) });
                }
            }
            PrimPayload::Lathe { h, radii_off, radii_len } => self.add_lathe(h, radii_off, radii_len),
            PrimPayload::Torus { major, minor } => self.add(ROW_TORUS, Row::sheet(0, ring_steps(major + minor, res, 0), ring_steps(minor, res, 4))),
            PrimPayload::Tube { segs_off, segs_len, cap0, cap1 } => self.add_tube(segs_off, segs_len, [cap0, cap1]),
            PrimPayload::Extrude { depth, skip_caps, edges_off, edges_len, lo, hi, .. } => {
                let m = steps_in(depth, res, 1);
                for edge in 0..edges_len {
                    let n = steps_in(self.scene.extrude_edges.length(edges_off + edge) as f32, res, 1);
                    self.add(ROW_EDGE, Row::sheet(self.data + edge * EDGE_FLOATS, n, m));
                }
                if !skip_caps {
                    let item = self.scene.extra_floats.len() + self.derived.len();
                    let n = push_steps(lo[0], hi[0], res, self.derived);
                    let m = push_steps(lo[1], hi[1], res * ROW_SPACING, self.derived);
                    self.add(ROW_CAP, Row { count: 2 * n * m, ..Row::sheet(item, n, m) });
                }
            }
            PrimPayload::Vault { radius_x, apex_x, radius_z, apex_z, ra0, ra1, rd0, rd1, lift, .. } => {
                for (item, (radius, apex, across)) in [(radius_x, apex_x, rd1 - rd0), (radius_z, apex_z, ra1 - ra0)].into_iter().enumerate() {
                    let (n, m) = (arch_steps(radius, apex, lift, res), steps_in(across, res, 0));
                    self.add(ROW_VAULT, Row { count: (2 * n + 1) * (m + 1), ..Row::sheet(item, n, m) });
                }
            }
            PrimPayload::VaultDome { half, shift, radius, apex_angle, lift, .. } => {
                let n = arch_steps(radius, apex_angle, lift, res);
                let [half, shift, reach, apex, res] = [half, shift, radius + lift, apex_angle, res].map(f64::from);
                for step in 0..=n {
                    let angle = apex * step as f64 / n as f64;
                    let across = reach * angle.cos() - shift;
                    if across < res * 0.5 || across > half + SMALLEST_ACROSS {
                        continue;
                    }
                    let m = (PI * across / res).ceil() as usize;
                    self.add(ROW_ARC, Row { count: m + 1, ..Row::run(m, [across as f32, (reach * angle.sin()) as f32, 0.0, 0.0]) });
                }
            }
            PrimPayload::Heightfield { sx0, sz0, sx1, sz1, .. } => self.add_ground([sx0, sz0, sx1, sz1]),
            PrimPayload::Poly { faces_off, faces_len, .. } => {
                for face in 0..faces_len {
                    let n = steps_in(self.scene.poly_faces[faces_off + face].r * 2.4, res, 0);
                    self.add(ROW_FACE, Row { count: (2 * n + 1).pow(2), ..Row::sheet(self.data + face * POLY_FACE_FLOATS, n, 0) });
                }
            }
            PrimPayload::Cut { .. } | PrimPayload::None => {}
        }
    }

    fn add_ball(&mut self, [rx, ry, rz]: [f64; 3], res: f64) {
        let power = |a: f64, b: f64| (a * b).powf(1.6);
        let area = 1.3 * 4.0 * PI * ((power(rx, ry) + power(rx, rz) + power(ry, rz)) / 3.0).powf(0.625);
        self.add(ROW_BALL, Row::run((area / (res * res)).ceil() as usize, [0.0; 4]));
    }

    fn add_lathe(&mut self, height: f32, radii_off: usize, radii_len: usize) {
        let (scene, res) = (self.scene, self.res);
        let radius_at = |t: f32| scene.eval_lathe_radius(radii_off, radii_len, t);
        let rings = ((height / res) * 1.25).ceil() as usize;
        for ring in 0..rings {
            let t = (ring as f32 + 0.5) / rings as f32;
            let radius = radius_at(t);
            self.add(ROW_RING, Row::run(ring_steps(radius, res, 3), [radius, (t - 0.5) * height, ring as f32 * 0.5, 0.0]));
        }
        for end in [0.0, 1.0] {
            let mut radius = radius_at(end) - res * 0.5;
            while radius > 0.0 {
                self.add(ROW_RING, Row::run(ring_steps(radius, res, 1), [radius, (end - 0.5) * height, 0.0, 0.0]));
                radius -= res;
            }
        }
    }

    fn add_sphere(&mut self, at: [f32; 4]) {
        let n = (12.6 * at[3] * at[3]) / (self.res * self.res);
        self.add(ROW_SPHERE, Row::run(n.ceil() as usize, at));
    }

    fn add_tube(&mut self, segs_off: usize, segs_len: usize, caps: [[f32; 4]; 2]) {
        let tubes = &self.scene.tube_segs;
        let way = |i: usize| [tubes.bx[i], tubes.by[i], tubes.bz[i]].map(f64::from);
        for i in segs_off..segs_off + segs_len {
            let length = tubes.l2[i].sqrt();
            let rings = steps_in(length, self.res, 1);
            let item = self.data + (i - segs_off) * SEGMENT_FLOATS;
            for ring in 0..rings {
                let t = (ring as f32 + 0.5) / rings as f32;
                let radius = tubes.r0[i] + (tubes.r1[i] - tubes.r0[i]) * t;
                self.add(ROW_TUBE_RING, Row { item, ..Row::run(ring_steps(radius, self.res, 3), [t, radius, ring as f32 * 0.5, 0.0]) });
            }
            if i == segs_off {
                continue;
            }
            let ([ax, ay, az], [bx, by, bz]) = (way(i), way(i - 1));
            let straightness = (bx * ax + by * ay + bz * az) / ((tubes.l2[i - 1] as f64).sqrt() * length as f64);
            if straightness < STRAIGHT_JOINT {
                self.add_sphere([tubes.ax[i], tubes.ay[i], tubes.az[i], tubes.r0[i]]);
            }
        }
        caps.into_iter().for_each(|cap| self.add_sphere(cap));
    }

    fn add_ground(&mut self, [x0, z0, x1, z1]: [f32; 4]) {
        let res = self.res;
        let spacing = res * ROW_SPACING;
        let mut row = (z0 / spacing).ceil() as i32;
        while row as f32 * spacing < z1 {
            let shift = row.rem_euclid(2) as f32 * res * 0.5;
            let first = ((x0 - shift) / res).ceil();
            let end = (first as i32..).find(|&column| column as f32 * res + shift >= x1).unwrap_or(first as i32);
            self.add(ROW_GROUND, Row::run((end - first as i32) as usize, [first, row as f32 * spacing, shift, 0.0]));
            row += 1;
        }
    }
}
