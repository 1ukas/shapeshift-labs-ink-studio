use crate::schema;
use crate::shade::BuilderNoise;

#[inline]
pub fn floor_f32(x: f32) -> f32 {
    x.floor()
}

#[inline]
pub fn hypot2(a: f32, b: f32) -> f32 {
    (a * a + b * b).sqrt()
}

#[inline]
pub fn hypot3(a: f32, b: f32, c: f32) -> f32 {
    (a * a + b * b + c * c).sqrt()
}

pub const INFINITE_SOLID_RADIUS: f32 = 1e8;

const LATHE_DISTANCE_SCALE: f64 = 0.8;
const BEVEL_DISTANCE_SCALE: f64 = 0.577;
const COORDINATE_ROUNDING: f32 = 16.0 * f32::EPSILON;

#[inline]
pub fn box_distance_squared(b: &[f32; 6], x: f32, y: f32, z: f32) -> f32 {
    let dx = (b[0] - x).max(x - b[3]).max(0.0);
    let dy = (b[1] - y).max(y - b[4]).max(0.0);
    let dz = (b[2] - z).max(z - b[5]).max(0.0);
    dx * dx + dy * dy + dz * dz
}

#[derive(Clone, Copy)]
pub struct Bound {
    pub aabb: [f32; 6],
    pub slope: f32,
    pub sag: f32,
}

// Outside `aabb` the distance to a shape is at least `slope` times the way to the box, less `sag`.
#[derive(Clone, Copy)]
pub struct Extent {
    pub aabb: [f64; 6],
    pub slope: f64,
    pub sag: f64,
}

impl Extent {
    fn bound(&self) -> Bound {
        Bound { aabb: self.aabb.map(|v| v as f32), slope: self.slope as f32, sag: self.sag as f32 }
    }
}

#[derive(Clone, Copy)]
pub struct Axes {
    pub u: [f32; 3],
    pub v: [f32; 3],
    pub w: [f32; 3],
}

impl Axes {
    #[inline]
    pub fn from_slice(s: &[f32]) -> Self {
        Self {
            u: [s[0], s[1], s[2]],
            v: [s[3], s[4], s[5]],
            w: [s[6], s[7], s[8]],
        }
    }

    #[inline]
    pub fn to_local(&self, dx: f32, dy: f32, dz: f32) -> (f32, f32, f32) {
        (
            dx * self.u[0] + dy * self.u[1] + dz * self.u[2],
            dx * self.v[0] + dy * self.v[1] + dz * self.v[2],
            dx * self.w[0] + dy * self.w[1] + dz * self.w[2],
        )
    }

    #[inline]
    pub fn to_world(&self, cx: f32, cy: f32, cz: f32, a: f32, b: f32, d: f32) -> (f32, f32, f32) {
        (
            cx + self.u[0] * a + self.v[0] * b + self.w[0] * d,
            cy + self.u[1] * a + self.v[1] * b + self.w[1] * d,
            cz + self.u[2] * a + self.v[2] * b + self.w[2] * d,
        )
    }

    #[inline]
    pub fn to_world_dir(&self, a: f32, b: f32, d: f32) -> [f32; 3] {
        [
            self.u[0] * a + self.v[0] * b + self.w[0] * d,
            self.u[1] * a + self.v[1] * b + self.w[1] * d,
            self.u[2] * a + self.v[2] * b + self.w[2] * d,
        ]
    }
}

#[derive(Clone)]
pub struct Prim {
    pub opcode: u32,
    pub flags: u32,
    pub owner_id: u32,
    pub mat_id: u32,
    pub group: u32,
    pub bc: [f32; 3],
    pub br: f32,
    pub res: f32,
    pub k: f32,
    pub max_thickness: f32,
    pub bump_amp: f32,
    pub bump_freq: f32,
    pub bump_phase: f32,
    pub reach: f32,
    pub aabb: [f32; 6],
    pub has_aabb: bool,
    pub bound: Option<Bound>,
    pub extra_off: usize,
    pub extra_len: usize,
    pub axes: Option<Axes>,
    pub payload: PrimPayload,
}

#[derive(Clone)]
pub enum PrimPayload {
    None,
    Box {
        hx: f32,
        hy: f32,
        hz: f32,
        rd: f32,
    },
    Ball {
        rx: f32,
        ry: f32,
        rz: f32,
        is_sphere: bool,
    },
    Lathe {
        h: f32,
        radii_off: usize,
        radii_len: usize,
    },
    Tube {
        segs_off: usize,
        segs_len: usize,
        cap0: [f32; 4],
        cap1: [f32; 4],
    },
    Torus {
        major: f32,
        minor: f32,
    },
    Extrude {
        depth: f32,
        rd: f32,
        skip_caps: bool,
        loops_off: usize,
        loops_len: usize,
        edges_off: usize,
        edges_len: usize,
        lo: [f32; 2],
        hi: [f32; 2],
    },
    Vault {
        hx: f32,
        hz: f32,
        shift_x: f32,
        radius_x: f32,
        apex_x: f32,
        shift_z: f32,
        radius_z: f32,
        apex_z: f32,
        ra0: f32,
        ra1: f32,
        rd0: f32,
        rd1: f32,
        mid: [f32; 3],
        thickness: f32,
        foot: f32,
        lift: f32,
        patch_eps: f32,
        arch_tol: f32,
    },
    VaultDome {
        half: f32,
        shift: f32,
        radius: f32,
        apex_angle: f32,
        thickness: f32,
        foot: f32,
        lift: f32,
    },
    Heightfield {
        x0: f32,
        z0: f32,
        cell: f32,
        cols: usize,
        rows: usize,
        pit_depth: f32,
        pits_off: usize,
        pits_len: usize,
        heights_off: usize,
        sx0: f32,
        sz0: f32,
        sx1: f32,
        sz1: f32,
    },
    Poly {
        rd: f32,
        faces_off: usize,
        faces_len: usize,
    },
    Cut {
        base_idx: usize,
        tools_start: usize,
        tools_len: usize,
        mask: bool,
        r: f32,
    },
}

impl Prim {
    #[inline]
    pub fn exceeds(&self, x: f32, y: f32, z: f32, limit: f32) -> bool {
        let Some(bound) = &self.bound else {
            return false;
        };
        let rounding = COORDINATE_ROUNDING * (x.abs() + y.abs() + z.abs());
        let reach = (limit.max(0.0) + bound.sag) / bound.slope + rounding;
        box_distance_squared(&bound.aabb, x, y, z) > reach * reach
    }
}

#[derive(Clone, Copy)]
pub struct LayerRange {
    pub pos_start: usize,
    pub pos_end: usize,
    pub neg_start: usize,
    pub neg_end: usize,
}

#[derive(Clone, Copy)]
pub struct MaskPoly {
    pub start: usize,
    pub count: usize,
    pub zone: u32,
    pub min_x: f32,
    pub min_z: f32,
    pub max_x: f32,
    pub max_z: f32,
    pub height: f32,
}

#[derive(Clone, Copy)]
pub struct Material {
    pub ramp_off: usize,
    pub ramp_len: usize,
    pub flags: u32,
    pub pattern_kind: u32,
    pub pattern_off: usize,
    pub pattern_len: usize,
    pub fat: f32,
    pub em_value: f32,
}

impl Material {
    #[inline]
    pub fn is_em(&self) -> bool {
        (self.flags & 1) != 0
    }
    #[inline]
    pub fn is_skip(&self) -> bool {
        (self.flags & 2) != 0
    }
    #[inline]
    pub fn is_glass(&self) -> bool {
        (self.flags & 4) != 0
    }
    #[inline]
    pub fn is_omit_proxy(&self) -> bool {
        (self.flags & 8) != 0
    }
    #[inline]
    pub fn has_fat(&self) -> bool {
        (self.flags & 16) != 0
    }
}

#[derive(Clone, Copy)]
pub struct PathSeg {
    pub ax: f32,
    pub az: f32,
    pub bx: f32,
    pub bz: f32,
    pub half_w: f32,
}

#[derive(Clone, Copy)]
pub struct PolyFace {
    pub n: [f32; 3],
    pub d: f32,
    pub u: [f32; 3],
    pub v: [f32; 3],
    pub r: f32,
}

#[derive(Clone, Copy)]
pub struct ExtrudeLoop {
    pub start: usize,
    pub count: usize,
}

pub struct TubeSegs {
    pub ax: Vec<f32>,
    pub ay: Vec<f32>,
    pub az: Vec<f32>,
    pub bx: Vec<f32>,
    pub by: Vec<f32>,
    pub bz: Vec<f32>,
    pub l2: Vec<f32>,
    pub r0: Vec<f32>,
    pub r1: Vec<f32>,
    pub inv_l2: Vec<f32>,
    pub rdiff: Vec<f32>,
}

impl TubeSegs {
    pub fn new() -> Self {
        Self {
            ax: Vec::new(),
            ay: Vec::new(),
            az: Vec::new(),
            bx: Vec::new(),
            by: Vec::new(),
            bz: Vec::new(),
            l2: Vec::new(),
            r0: Vec::new(),
            r1: Vec::new(),
            inv_l2: Vec::new(),
            rdiff: Vec::new(),
        }
    }

    pub fn len(&self) -> usize {
        self.ax.len()
    }

    pub fn segment_box(&self, s: usize) -> [f64; 6] {
        let radius = (self.r0[s] as f64).max(self.r0[s] as f64 + self.rdiff[s] as f64);
        let from = [self.ax[s], self.ay[s], self.az[s]].map(f64::from);
        let way = [self.bx[s], self.by[s], self.bz[s]].map(f64::from);
        std::array::from_fn(|i| {
            let (start, end) = (from[i % 3], from[i % 3] + way[i % 3]);
            if i < 3 { start.min(end) - radius } else { start.max(end) + radius }
        })
    }

    pub fn push(&mut self, s: &[f32]) {
        self.ax.push(s[0]);
        self.ay.push(s[1]);
        self.az.push(s[2]);
        self.bx.push(s[3]);
        self.by.push(s[4]);
        self.bz.push(s[5]);
        self.l2.push(s[6]);
        self.r0.push(s[7]);
        self.r1.push(s[8]);
        self.inv_l2.push(s[9]);
        self.rdiff.push(s[10]);
    }
}

pub struct ExtrudeEdges {
    pub px: Vec<f32>,
    pub py: Vec<f32>,
    pub qy: Vec<f32>,
    pub ex: Vec<f32>,
    pub ey: Vec<f32>,
    pub inv_denom: Vec<f32>,
    pub ex_over_ey: Vec<f32>,
}

impl ExtrudeEdges {
    pub fn new() -> Self {
        Self {
            px: Vec::new(),
            py: Vec::new(),
            qy: Vec::new(),
            ex: Vec::new(),
            ey: Vec::new(),
            inv_denom: Vec::new(),
            ex_over_ey: Vec::new(),
        }
    }

    pub fn len(&self) -> usize {
        self.px.len()
    }

    pub fn length(&self, edge: usize) -> f64 {
        (self.ex[edge] as f64).hypot(self.ey[edge] as f64)
    }

    pub fn push(&mut self, p: [f32; 2], q: [f32; 2]) {
        let ex = q[0] - p[0];
        let ey = q[1] - p[1];
        let denom = ex * ex + ey * ey;
        self.px.push(p[0]);
        self.py.push(p[1]);
        self.qy.push(q[1]);
        self.ex.push(ex);
        self.ey.push(ey);
        self.inv_denom.push(if denom != 0.0 { 1.0 / denom } else { 0.0 });
        self.ex_over_ey.push(if ey != 0.0 { ex / ey } else { 0.0 });
    }
}

pub const NOWHERE: [f64; 6] = [f64::INFINITY, f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];

pub fn join_boxes(a: [f64; 6], b: [f64; 6]) -> [f64; 6] {
    std::array::from_fn(|i| if i < 3 { a[i].min(b[i]) } else { a[i].max(b[i]) })
}

pub fn outline_box(lo: [f32; 2], hi: [f32; 2], depth: f32, round: f64) -> [f64; 6] {
    let half = depth as f64 * 0.5;
    [lo[0] as f64 - round, lo[1] as f64 - round, -half, hi[0] as f64 + round, hi[1] as f64 + round, half]
}

pub fn box_in_world(p: &Prim, local: [f64; 6]) -> [f64; 6] {
    let axes = p.axes.map_or([[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]], |ax| [ax.u, ax.v, ax.w].map(|axis| axis.map(f64::from)));
    let corner = |i: usize, further: fn(f64, f64) -> f64| {
        (0..3).fold(p.bc[i] as f64, |sum, axis| sum + further(axes[axis][i] * local[axis], axes[axis][i] * local[axis + 3]))
    };
    std::array::from_fn(|i| if i < 3 { corner(i, f64::min) } else { corner(i - 3, f64::max) })
}

pub struct Sun {
    pub dir: [f32; 3],
    pub strength: f32,
}

pub struct Scene {
    pub layers: Vec<LayerRange>,
    pub prims: Vec<Prim>,
    pub cut_children: Vec<Prim>,
    pub extra_floats: Vec<f32>,
    pub tube_segs: TubeSegs,
    pub poly_faces: Vec<PolyFace>,
    pub extrude_loops: Vec<ExtrudeLoop>,
    pub extrude_verts: Vec<[f32; 2]>,
    pub extrude_edges: ExtrudeEdges,
    pub mask_polys: Vec<MaskPoly>,
    pub mask_verts: Vec<f32>,
    pub materials: Vec<Material>,
    pub material_floats: Vec<f32>,
    pub palette: Vec<u32>,
    pub paths: Vec<PathSeg>,
    pub sun: Option<Sun>,
    pub amb: f32,
    pub sky: f32,
    pub wob: f32,
    pub fat: f32,
    pub seed: u32,
}

impl Scene {
    pub fn empty() -> Self {
        Self {
            layers: Vec::new(),
            prims: Vec::new(),
            cut_children: Vec::new(),
            extra_floats: Vec::new(),
            tube_segs: TubeSegs::new(),
            poly_faces: Vec::new(),
            extrude_loops: Vec::new(),
            extrude_verts: Vec::new(),
            extrude_edges: ExtrudeEdges::new(),
            mask_polys: Vec::new(),
            mask_verts: Vec::new(),
            materials: Vec::new(),
            material_floats: Vec::new(),
            palette: Vec::new(),
            paths: Vec::new(),
            sun: None,
            amb: 0.14,
            sky: 0.26,
            wob: 0.05,
            fat: 0.46,
            seed: 3,
        }
    }

    pub fn parse(bytes: &[u8]) -> Option<Self> {
        let min_header = schema::HEADER_STRIDE * 4;
        if bytes.len() < min_header {
            return None;
        }
        let read_u32 = |off: usize| -> u32 {
            u32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
        };
        let read_f32 = |off: usize| -> f32 { f32::from_bits(read_u32(off)) };

        let magic = read_u32(0);
        let version = read_u32(4);
        if magic != schema::MAGIC || version != schema::VERSION {
            return None;
        }

        let layer_count = read_u32(2 * 4) as usize;
        let layer_off = read_u32(3 * 4) as usize;
        let prim_count = read_u32(4 * 4) as usize;
        let prim_meta_off = read_u32(5 * 4) as usize;
        let prim_float_off = read_u32(6 * 4) as usize;
        let extra_count = read_u32(7 * 4) as usize;
        let extra_off = read_u32(8 * 4) as usize;
        let mask_count = read_u32(9 * 4) as usize;
        let mask_poly_off = read_u32(10 * 4) as usize;
        let mask_vert_count = read_u32(11 * 4) as usize;
        let mask_vert_off = read_u32(12 * 4) as usize;
        let mat_count = read_u32(13 * 4) as usize;
        let mat_off = read_u32(14 * 4) as usize;
        let mat_float_count = read_u32(15 * 4) as usize;
        let mat_float_off = read_u32(16 * 4) as usize;
        let config_off = read_u32(18 * 4) as usize;

        let check_range = |off: usize, count: usize, elem_bytes: usize| -> bool {
            count
                .checked_mul(elem_bytes)
                .and_then(|n| off.checked_add(n))
                .is_some_and(|end| end <= bytes.len())
        };

        if !check_range(extra_off, extra_count, 4)
            || !check_range(layer_off, layer_count, schema::LAYER_STRIDE * 4)
            || !check_range(mask_poly_off, mask_count, schema::MASK_POLY_STRIDE * 4)
            || !check_range(mask_vert_off, mask_vert_count, 4)
            || !check_range(mat_off, mat_count, schema::MATERIAL_STRIDE * 4)
            || !check_range(mat_float_off, mat_float_count, 4)
            || !check_range(prim_meta_off, prim_count, schema::PRIM_META_STRIDE * 4)
            || !check_range(prim_float_off, prim_count, schema::PRIM_FLOAT_STRIDE * 4)
        {
            return None;
        }

        let mut scene = Self::empty();

        scene.extra_floats.reserve(extra_count);
        for i in 0..extra_count {
            scene.extra_floats.push(read_f32(extra_off + i * 4));
        }

        scene.layers.reserve(layer_count);
        for i in 0..layer_count {
            let b = layer_off + i * schema::LAYER_STRIDE * 4;
            let pos_start = read_u32(b) as usize;
            let pos_end = read_u32(b + 4) as usize;
            let neg_start = read_u32(b + 8) as usize;
            let neg_end = read_u32(b + 12) as usize;
            if pos_start > pos_end || pos_end > prim_count || neg_start > neg_end || neg_end > prim_count {
                return None;
            }
            scene.layers.push(LayerRange { pos_start, pos_end, neg_start, neg_end });
        }

        scene.mask_polys.reserve(mask_count);
        for i in 0..mask_count {
            let b = mask_poly_off + i * schema::MASK_POLY_STRIDE * 4;
            let start = read_u32(b) as usize;
            let count = read_u32(b + 4) as usize;
            if count.checked_mul(2).and_then(|n| start.checked_add(n)).is_none_or(|end| end > mask_vert_count) {
                return None;
            }
            scene.mask_polys.push(MaskPoly {
                start,
                count,
                zone: read_u32(b + 8),
                min_x: read_f32(b + 12),
                min_z: read_f32(b + 16),
                max_x: read_f32(b + 20),
                max_z: read_f32(b + 24),
                height: read_f32(b + 28),
            });
        }
        scene.mask_verts.reserve(mask_vert_count);
        for i in 0..mask_vert_count {
            scene.mask_verts.push(read_f32(mask_vert_off + i * 4));
        }

        scene.materials.reserve(mat_count);
        for i in 0..mat_count {
            let b = mat_off + i * schema::MATERIAL_STRIDE * 4;
            let ramp_off = read_u32(b) as usize;
            let ramp_len = read_u32(b + 4) as usize;
            let pattern_off = read_u32(b + 16) as usize;
            let pattern_len = read_u32(b + 20) as usize;
            if ramp_off.checked_add(ramp_len).is_none_or(|end| end > mat_float_count)
                || pattern_off.checked_add(pattern_len).is_none_or(|end| end > mat_float_count)
            {
                return None;
            }
            scene.materials.push(Material {
                ramp_off,
                ramp_len,
                flags: read_u32(b + 8),
                pattern_kind: read_u32(b + 12),
                pattern_off,
                pattern_len,
                fat: read_f32(b + 24),
                em_value: read_f32(b + 28),
            });
        }
        scene.material_floats.reserve(mat_float_count);
        for i in 0..mat_float_count {
            scene.material_floats.push(read_f32(mat_float_off + i * 4));
        }

        if config_off > 0 && config_off + schema::CONFIG_HEADER_STRIDE * 4 <= bytes.len() {
            let pal_count = read_u32(config_off) as usize;
            let path_count = read_u32(config_off + 4) as usize;
            scene.sun = (read_u32(config_off + 44) == 1).then(|| Sun {
                dir: [
                    read_f32(config_off + 8),
                    read_f32(config_off + 12),
                    read_f32(config_off + 16),
                ],
                strength: read_f32(config_off + 20),
            });
            scene.amb = read_f32(config_off + 24);
            scene.sky = read_f32(config_off + 28);
            scene.wob = read_f32(config_off + 32);
            scene.fat = read_f32(config_off + 36);
            scene.seed = read_u32(config_off + 40);

            let pal_off = config_off + schema::CONFIG_HEADER_STRIDE * 4;
            if pal_off + pal_count * 4 <= bytes.len() {
                scene.palette.reserve(pal_count);
                for i in 0..pal_count {
                    scene.palette.push(read_u32(pal_off + i * 4));
                }
            }
            let path_off = pal_off + pal_count * 4;
            if path_off + path_count * 20 <= bytes.len() {
                scene.paths.reserve(path_count);
                for i in 0..path_count {
                    let b = path_off + i * 20;
                    scene.paths.push(PathSeg {
                        ax: read_f32(b),
                        az: read_f32(b + 4),
                        bx: read_f32(b + 8),
                        bz: read_f32(b + 12),
                        half_w: read_f32(b + 16),
                    });
                }
            }
        }

        scene.prims.reserve(prim_count);
        for i in 0..prim_count {
            let mb = prim_meta_off + i * schema::PRIM_META_STRIDE * 4;
            let fb = prim_float_off + i * schema::PRIM_FLOAT_STRIDE * 4;
            let opcode = read_u32(mb);
            let flags = read_u32(mb + 4);
            let owner_id = read_u32(mb + 12);
            let mat_id = read_u32(mb + 16);
            let e_off = read_u32(mb + 20) as usize;
            let e_len = read_u32(mb + 24) as usize;
            let group = read_u32(mb + 28);

            let bc = [read_f32(fb), read_f32(fb + 4), read_f32(fb + 8)];
            let br = read_f32(fb + 12);
            let res = read_f32(fb + 16);
            let k = read_f32(fb + 20);
            let max_thickness = read_f32(fb + 24);
            let bump_amp = read_f32(fb + 28);
            let bump_freq = read_f32(fb + 32);
            let bump_phase = read_f32(fb + 36);
            let aabb = [
                read_f32(fb + 40),
                read_f32(fb + 44),
                read_f32(fb + 48),
                read_f32(fb + 52),
                read_f32(fb + 56),
                read_f32(fb + 60),
            ];
            let reach = read_f32(fb + 64);
            let has_aabb = opcode == schema::OP_BOX || opcode == schema::OP_CUT;
            let prim = scene.build_prim(
                opcode, flags, owner_id, mat_id, group,
                bc, br, res, k, max_thickness, bump_amp, bump_freq, bump_phase, reach,
                aabb, has_aabb, e_off, e_len,
            );
            scene.prims.push(prim);
        }

        Some(scene)
    }

    #[allow(clippy::too_many_arguments)]
    fn build_prim(
        &mut self,
        opcode: u32,
        flags: u32,
        owner_id: u32,
        mat_id: u32,
        group: u32,
        bc: [f32; 3],
        br: f32,
        res: f32,
        k: f32,
        max_thickness: f32,
        bump_amp: f32,
        bump_freq: f32,
        bump_phase: f32,
        reach: f32,
        aabb: [f32; 6],
        has_aabb: bool,
        e_off: usize,
        e_len: usize,
    ) -> Prim {
        let has_axes = (flags & schema::FLAG_HAS_AXES) != 0;
        let mut axes = None;
        let mut payload = PrimPayload::None;
        let ex = &self.extra_floats;

        if e_off + e_len <= ex.len() {
            match opcode {
                schema::OP_BOX if e_len >= 4 => {
                    let hx = ex[e_off];
                    let hy = ex[e_off + 1];
                    let hz = ex[e_off + 2];
                    let rd = ex[e_off + 3];
                    if has_axes && e_len >= 13 {
                        axes = Some(Axes::from_slice(&ex[e_off + 4..e_off + 13]));
                    }
                    payload = PrimPayload::Box { hx, hy, hz, rd };
                }
                schema::OP_BALL if e_len >= 3 => {
                    let rx = ex[e_off];
                    let ry = ex[e_off + 1];
                    let rz = ex[e_off + 2];
                    if has_axes && e_len >= 12 {
                        axes = Some(Axes::from_slice(&ex[e_off + 3..e_off + 12]));
                    }
                    payload = PrimPayload::Ball {
                        rx,
                        ry,
                        rz,
                        is_sphere: rx == ry && ry == rz,
                    };
                }
                schema::OP_LATHE if e_len >= 2 => {
                    let h = ex[e_off];
                    let count = ex[e_off + 1] as usize;
                    let r_off = e_off + 2;
                    let after = r_off + count;
                    if after <= e_off + e_len {
                        if has_axes && e_len >= 2 + count + 9 {
                            axes = Some(Axes::from_slice(&ex[after..after + 9]));
                        }
                        payload = PrimPayload::Lathe {
                            h,
                            radii_off: r_off,
                            radii_len: count,
                        };
                    }
                }
                schema::OP_TUBE if e_len >= 9 => {
                    let seg_count = ex[e_off] as usize;
                    let need = 1 + seg_count * 11 + 8;
                    if e_len >= need {
                        let start = self.tube_segs.len();
                        let mut p = e_off + 1;
                        for _ in 0..seg_count {
                            self.tube_segs.push(&ex[p..p + 11]);
                            p += 11;
                        }
                        let cap0 = [ex[p], ex[p + 1], ex[p + 2], ex[p + 3]];
                        let cap1 = [ex[p + 4], ex[p + 5], ex[p + 6], ex[p + 7]];
                        payload = PrimPayload::Tube {
                            segs_off: start,
                            segs_len: seg_count,
                            cap0,
                            cap1,
                        };
                    }
                }
                schema::OP_TORUS if e_len >= 2 => {
                    let major = ex[e_off];
                    let minor = ex[e_off + 1];
                    if has_axes && e_len >= 11 {
                        axes = Some(Axes::from_slice(&ex[e_off + 2..e_off + 11]));
                    }
                    payload = PrimPayload::Torus { major, minor };
                }
                schema::OP_EXTRUDE if e_len >= 4 => {
                    let depth = ex[e_off];
                    let rd = ex[e_off + 1];
                    let skip_caps = ex[e_off + 2] != 0.0;
                    let loop_count = ex[e_off + 3] as usize;
                    let mut p = e_off + 4;
                    if has_axes && p + 9 <= e_off + e_len {
                        axes = Some(Axes::from_slice(&ex[p..p + 9]));
                        p += 9;
                    }
                    let loops_off = self.extrude_loops.len();
                    let edges_off = self.extrude_edges.len();
                    let mut lo = [f32::INFINITY, f32::INFINITY];
                    let mut hi = [f32::NEG_INFINITY, f32::NEG_INFINITY];
                    for _ in 0..loop_count {
                        if p >= e_off + e_len {
                            break;
                        }
                        let vc = ex[p] as usize;
                        p += 1;
                        let start = self.extrude_verts.len();
                        for _ in 0..vc {
                            if p + 1 >= e_off + e_len {
                                break;
                            }
                            let u = ex[p];
                            let v = ex[p + 1];
                            if u < lo[0] { lo[0] = u; }
                            if v < lo[1] { lo[1] = v; }
                            if u > hi[0] { hi[0] = u; }
                            if v > hi[1] { hi[1] = v; }
                            self.extrude_verts.push([u, v]);
                            p += 2;
                        }
                        let count = self.extrude_verts.len() - start;
                        for a in 0..count {
                            let pa = self.extrude_verts[start + a];
                            let qa = self.extrude_verts[start + if a + 1 == count { 0 } else { a + 1 }];
                            self.extrude_edges.push(pa, qa);
                        }
                        self.extrude_loops.push(ExtrudeLoop { start, count });
                    }
                    payload = PrimPayload::Extrude {
                        depth,
                        rd,
                        skip_caps,
                        loops_off,
                        loops_len: self.extrude_loops.len() - loops_off,
                        edges_off,
                        edges_len: self.extrude_edges.len() - edges_off,
                        lo,
                        hi,
                    };
                }
                schema::OP_VAULT if e_len >= 21 => {
                    if has_axes && e_len >= 30 {
                        axes = Some(Axes::from_slice(&ex[e_off + 21..e_off + 30]));
                    }
                    payload = PrimPayload::Vault {
                        hx: ex[e_off],
                        hz: ex[e_off + 1],
                        shift_x: ex[e_off + 3],
                        radius_x: ex[e_off + 4],
                        apex_x: ex[e_off + 5],
                        shift_z: ex[e_off + 6],
                        radius_z: ex[e_off + 7],
                        apex_z: ex[e_off + 8],
                        ra0: ex[e_off + 9],
                        ra1: ex[e_off + 10],
                        rd0: ex[e_off + 11],
                        rd1: ex[e_off + 12],
                        mid: [ex[e_off + 13], ex[e_off + 14], ex[e_off + 15]],
                        thickness: ex[e_off + 16],
                        foot: ex[e_off + 17],
                        lift: ex[e_off + 18],
                        patch_eps: ex[e_off + 19],
                        arch_tol: ex[e_off + 20],
                    };
                }
                schema::OP_VAULT_DOME if e_len >= 8 => {
                    if has_axes && e_len >= 17 {
                        axes = Some(Axes::from_slice(&ex[e_off + 8..e_off + 17]));
                    }
                    payload = PrimPayload::VaultDome {
                        half: ex[e_off],
                        shift: ex[e_off + 2],
                        radius: ex[e_off + 3],
                        apex_angle: ex[e_off + 4],
                        thickness: ex[e_off + 5],
                        foot: ex[e_off + 6],
                        lift: ex[e_off + 7],
                    };
                }
                schema::OP_HEIGHTFIELD if e_len >= 11 => {
                    let x0 = ex[e_off];
                    let z0 = ex[e_off + 1];
                    let cell = ex[e_off + 2];
                    let cols = ex[e_off + 3] as usize;
                    let rows = ex[e_off + 4] as usize;
                    let pit_depth = ex[e_off + 5];
                    let pit_count = ex[e_off + 6] as usize;
                    let sx0 = ex[e_off + 7];
                    let sz0 = ex[e_off + 8];
                    let sx1 = ex[e_off + 9];
                    let sz1 = ex[e_off + 10];
                    let pits_off = e_off + 11;
                    let heights_off = pits_off + pit_count * 4;
                    let heights_needed = cols.saturating_mul(rows);
                    if heights_off.saturating_add(heights_needed) <= e_off + e_len {
                        payload = PrimPayload::Heightfield {
                            x0,
                            z0,
                            cell,
                            cols,
                            rows,
                            pit_depth,
                            pits_off,
                            pits_len: pit_count,
                            heights_off,
                            sx0,
                            sz0,
                            sx1,
                            sz1,
                        };
                    }
                }
                schema::OP_POLY if e_len >= 2 => {
                    let rd = ex[e_off];
                    let fc = ex[e_off + 1] as usize;
                    let start = self.poly_faces.len();
                    let mut p = e_off + 2;
                    for _ in 0..fc {
                        if p + 10 >= e_off + e_len {
                            break;
                        }
                        self.poly_faces.push(PolyFace {
                            n: [ex[p], ex[p + 1], ex[p + 2]],
                            d: ex[p + 3],
                            u: [ex[p + 4], ex[p + 5], ex[p + 6]],
                            v: [ex[p + 7], ex[p + 8], ex[p + 9]],
                            r: ex[p + 10],
                        });
                        p += 11;
                    }
                    payload = PrimPayload::Poly {
                        rd,
                        faces_off: start,
                        faces_len: self.poly_faces.len() - start,
                    };
                }
                schema::OP_CUT if e_len >= 3 => {
                    let cut_r = self.extra_floats[e_off];
                    let mask = self.extra_floats[e_off + 1] != 0.0;
                    let child_count = self.extra_floats[e_off + 2] as usize;
                    let mut p = e_off + 3;
                    let mut base_idx = usize::MAX;
                    let tools_start = self.cut_children.len();
                    let mut actual_tools = 0usize;
                    for ci in 0..child_count {
                        if p + 19 >= e_off + e_len {
                            break;
                        }
                        let c_op = self.extra_floats[p] as u32;
                        let c_flags = self.extra_floats[p + 1] as u32;
                        let c_mat = self.extra_floats[p + 2] as u32;
                        let c_bc = [
                            self.extra_floats[p + 3],
                            self.extra_floats[p + 4],
                            self.extra_floats[p + 5],
                        ];
                        let c_br = self.extra_floats[p + 6];
                        let c_k = self.extra_floats[p + 7];
                        let c_res = self.extra_floats[p + 8];
                        let c_aabb = [
                            self.extra_floats[p + 9],
                            self.extra_floats[p + 10],
                            self.extra_floats[p + 11],
                            self.extra_floats[p + 12],
                            self.extra_floats[p + 13],
                            self.extra_floats[p + 14],
                        ];
                        let c_bump_amp = self.extra_floats[p + 15];
                        let c_bump_freq = self.extra_floats[p + 16];
                        let c_bump_phase = self.extra_floats[p + 17];
                        let c_reach = self.extra_floats[p + 18];
                        let c_elen = self.extra_floats[p + 19] as usize;
                        let c_eoff = p + 20;
                        p = c_eoff + c_elen;
                        let child = self.build_prim(
                            c_op, c_flags, owner_id, c_mat, group,
                            c_bc, c_br, c_res, c_k, 0.0, c_bump_amp, c_bump_freq, c_bump_phase, c_reach,
                            c_aabb, c_op == schema::OP_BOX, c_eoff, c_elen,
                        );
                        let idx = self.cut_children.len();
                        self.cut_children.push(child);
                        if ci == 0 {
                            base_idx = idx;
                        } else {
                            actual_tools += 1;
                        }
                    }
                    if base_idx != usize::MAX {
                        payload = PrimPayload::Cut {
                            base_idx,
                            tools_start: tools_start + 1,
                            tools_len: actual_tools,
                            mask,
                            r: cut_r,
                        };
                    }
                }
                _ => {}
            }
        }

        let mut prim = Prim {
            opcode,
            flags,
            owner_id,
            mat_id,
            group,
            bc,
            br,
            res,
            k,
            max_thickness,
            bump_amp,
            bump_freq,
            bump_phase,
            reach,
            aabb,
            has_aabb,
            bound: None,
            extra_off: e_off,
            extra_len: e_len,
            axes,
            payload,
        };
        prim.bound = self.extent(&prim).map(|extent| extent.bound());
        prim
    }

    pub fn extent(&self, p: &Prim) -> Option<Extent> {
        let sag = p.bump_amp as f64;
        let placed = |local: [f64; 6], slope: f64| Extent { aabb: box_in_world(p, local), slope, sag };
        let centered = |x: f64, y: f64, z: f64, slope: f64| placed([-x, -y, -z, x, y, z], slope);
        match p.payload {
            PrimPayload::Box { hx, hy, hz, .. } => {
                let is_beveled = (p.flags & schema::FLAG_TILE) != 0;
                Some(centered(hx as f64, hy as f64, hz as f64, if is_beveled { BEVEL_DISTANCE_SCALE } else { 1.0 }))
            }
            PrimPayload::Ball { rx, ry, rz, .. } => {
                let slope = rx.min(ry).min(rz) as f64 / rx.max(ry).max(rz) as f64;
                Some(centered(rx as f64, ry as f64, rz as f64, slope))
            }
            PrimPayload::Lathe { h, radii_off, radii_len } => {
                let r = self.extra_floats[radii_off..radii_off + radii_len].iter().fold(0.0f32, |a, &b| a.max(b)) as f64;
                Some(centered(r, h as f64 * 0.5, r, LATHE_DISTANCE_SCALE))
            }
            PrimPayload::Torus { major, minor } => {
                let (across, minor) = (major as f64 + minor as f64, minor as f64);
                Some(centered(across, minor, across, 1.0))
            }
            PrimPayload::Extrude { depth, lo, hi, edges_len, .. } if edges_len > 0 => Some(placed(outline_box(lo, hi, depth, 0.0), 1.0)),
            PrimPayload::Tube { segs_off, segs_len, .. } if segs_len > 0 => {
                let aabb = (segs_off..segs_off + segs_len).map(|segment| self.tube_segs.segment_box(segment)).fold(NOWHERE, join_boxes);
                Some(Extent { aabb, slope: 1.0, sag })
            }
            PrimPayload::Cut { base_idx, .. } => {
                let base = self.extent(&self.cut_children[base_idx])?;
                Some(Extent { sag: base.sag + sag, ..base })
            }
            _ => None,
        }
    }

    #[inline]
    pub fn material(&self, mat_id: u32) -> Option<&Material> {
        if mat_id == 0 {
            return None;
        }
        self.materials.get((mat_id - 1) as usize)
    }

    #[inline]
    pub fn is_in_pit(&self, pits_off: usize, pits_len: usize, x: f32, z: f32) -> bool {
        let ex = &self.extra_floats;
        for i in 0..pits_len {
            let b = pits_off + i * 4;
            if x >= ex[b] && x <= ex[b + 1] && z >= ex[b + 2] && z <= ex[b + 3] {
                return true;
            }
        }
        false
    }

    #[inline]
    pub fn eval_heightfield(&self, hf: &PrimPayload, x: f32, z: f32) -> f32 {
        let PrimPayload::Heightfield {
            x0, z0, cell, cols, rows, pit_depth, pits_off, pits_len, heights_off, ..
        } = *hf else {
            return 0.0;
        };
        if self.is_in_pit(pits_off, pits_len, x, z) {
            return pit_depth;
        }
        if cols < 2 || rows < 2 {
            return 0.0;
        }
        let u = ((x - x0) / cell).clamp(0.0, (cols - 1) as f32 - 0.001);
        let v = ((z - z0) / cell).clamp(0.0, (rows - 1) as f32 - 0.001);
        let c = u.floor() as usize;
        let r = v.floor() as usize;
        let fu = u - c as f32;
        let fv = v - r as f32;
        let i = heights_off + r * cols + c;
        let ex = &self.extra_floats;
        let top = ex[i] * (1.0 - fu) + ex[i + 1] * fu;
        let bot = ex[i + cols] * (1.0 - fu) + ex[i + cols + 1] * fu;
        top * (1.0 - fv) + bot * fv
    }

    #[inline]
    pub fn eval_lathe_radius(&self, radii_off: usize, radii_len: usize, t: f32) -> f32 {
        if radii_len == 0 {
            return 0.0;
        }
        if radii_len == 1 {
            return self.extra_floats[radii_off];
        }
        if radii_len == 2 {
            let r0 = self.extra_floats[radii_off];
            let r1 = self.extra_floats[radii_off + 1];
            return r0 + (r1 - r0) * t;
        }
        let max_idx = (radii_len - 1) as f32;
        let ft = (t * max_idx).clamp(0.0, max_idx);
        let i0 = ft.floor() as usize;
        let i1 = (i0 + 1).min(radii_len - 1);
        let f = ft - i0 as f32;
        let r0 = self.extra_floats[radii_off + i0];
        let r1 = self.extra_floats[radii_off + i1];
        r0 + (r1 - r0) * f
    }

    #[inline]
    pub fn sd2(&self, edges_off: usize, edges_len: usize, x: f32, y: f32) -> f32 {
        let ee = &self.extrude_edges;
        let end = edges_off + edges_len;
        #[cfg(target_arch = "wasm32")]
        {
            use core::arch::wasm32::*;
            let mut d_sq_v = f32x4_splat(1e18);
            let xv = f32x4_splat(x);
            let yv = f32x4_splat(y);
            let zero = f32x4_splat(0.0);
            let one = f32x4_splat(1.0);
            let mut crossings = 0u32;
            let mut i = edges_off;
            while i + 4 <= end {
                unsafe {
                    let px = v128_load(ee.px.as_ptr().add(i) as *const v128);
                    let py = v128_load(ee.py.as_ptr().add(i) as *const v128);
                    let qy = v128_load(ee.qy.as_ptr().add(i) as *const v128);
                    let ex = v128_load(ee.ex.as_ptr().add(i) as *const v128);
                    let ey = v128_load(ee.ey.as_ptr().add(i) as *const v128);
                    let inv_d = v128_load(ee.inv_denom.as_ptr().add(i) as *const v128);
                    let ex_ey = v128_load(ee.ex_over_ey.as_ptr().add(i) as *const v128);

                    let wx = f32x4_sub(xv, px);
                    let wy = f32x4_sub(yv, py);
                    let t = f32x4_min(
                        f32x4_max(f32x4_mul(f32x4_add(f32x4_mul(wx, ex), f32x4_mul(wy, ey)), inv_d), zero),
                        one,
                    );
                    let dx = f32x4_sub(wx, f32x4_mul(ex, t));
                    let dy = f32x4_sub(wy, f32x4_mul(ey, t));
                    let dd = f32x4_add(f32x4_mul(dx, dx), f32x4_mul(dy, dy));
                    d_sq_v = f32x4_min(d_sq_v, dd);

                    let c1 = v128_xor(f32x4_le(py, yv), f32x4_le(qy, yv));
                    let x_int = f32x4_add(px, f32x4_mul(wy, ex_ey));
                    let c2 = f32x4_lt(xv, x_int);
                    let mask = i32x4_bitmask(v128_and(c1, c2));
                    crossings ^= mask.count_ones();
                }
                i += 4;
            }
            let mut d_sq = f32x4_extract_lane::<0>(d_sq_v)
                .min(f32x4_extract_lane::<1>(d_sq_v))
                .min(f32x4_extract_lane::<2>(d_sq_v))
                .min(f32x4_extract_lane::<3>(d_sq_v));
            let mut inside = (crossings & 1) != 0;
            while i < end {
                let px = ee.px[i];
                let py = ee.py[i];
                let ex = ee.ex[i];
                let ey = ee.ey[i];
                let wx = x - px;
                let wy = y - py;
                let t = ((wx * ex + wy * ey) * ee.inv_denom[i]).clamp(0.0, 1.0);
                let dx = wx - ex * t;
                let dy = wy - ey * t;
                let dd = dx * dx + dy * dy;
                if dd < d_sq {
                    d_sq = dd;
                }
                if (py <= y) != (ee.qy[i] <= y) && x < px + wy * ee.ex_over_ey[i] {
                    inside = !inside;
                }
                i += 1;
            }
            let dist = d_sq.sqrt();
            if inside { -dist } else { dist }
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let mut d_sq = 1e18f32;
            let mut inside = false;
            for i in edges_off..end {
                let px = ee.px[i];
                let py = ee.py[i];
                let ex = ee.ex[i];
                let ey = ee.ey[i];
                let wx = x - px;
                let wy = y - py;
                let t = ((wx * ex + wy * ey) * ee.inv_denom[i]).clamp(0.0, 1.0);
                let dx = wx - ex * t;
                let dy = wy - ey * t;
                let dd = dx * dx + dy * dy;
                if dd < d_sq {
                    d_sq = dd;
                }
                if (py <= y) != (ee.qy[i] <= y) && x < px + wy * ee.ex_over_ey[i] {
                    inside = !inside;
                }
            }
            let dist = d_sq.sqrt();
            if inside { -dist } else { dist }
        }
    }

    #[inline]
    pub fn scan_segments(&self, segs_off: usize, segs_len: usize, x: f32, y: f32, z: f32) -> f32 {
        let ts = &self.tube_segs;
        let end = segs_off + segs_len;
        #[cfg(target_arch = "wasm32")]
        {
            use core::arch::wasm32::*;
            let mut best_v = f32x4_splat(1e9);
            let xv = f32x4_splat(x);
            let yv = f32x4_splat(y);
            let zv = f32x4_splat(z);
            let zero = f32x4_splat(0.0);
            let one = f32x4_splat(1.0);
            let mut i = segs_off;
            while i + 4 <= end {
                unsafe {
                    let px = f32x4_sub(xv, v128_load(ts.ax.as_ptr().add(i) as *const v128));
                    let py = f32x4_sub(yv, v128_load(ts.ay.as_ptr().add(i) as *const v128));
                    let pz = f32x4_sub(zv, v128_load(ts.az.as_ptr().add(i) as *const v128));
                    let bx = v128_load(ts.bx.as_ptr().add(i) as *const v128);
                    let by = v128_load(ts.by.as_ptr().add(i) as *const v128);
                    let bz = v128_load(ts.bz.as_ptr().add(i) as *const v128);
                    let r_start = v128_load(ts.r0.as_ptr().add(i) as *const v128);
                    let inv_l2 = v128_load(ts.inv_l2.as_ptr().add(i) as *const v128);
                    let r_diff = v128_load(ts.rdiff.as_ptr().add(i) as *const v128);

                    let dot = f32x4_add(
                        f32x4_add(f32x4_mul(px, bx), f32x4_mul(py, by)),
                        f32x4_mul(pz, bz),
                    );
                    let t = f32x4_min(f32x4_max(f32x4_mul(dot, inv_l2), zero), one);
                    let dx = f32x4_sub(px, f32x4_mul(bx, t));
                    let dy = f32x4_sub(py, f32x4_mul(by, t));
                    let dz = f32x4_sub(pz, f32x4_mul(bz, t));
                    let d2 = f32x4_add(
                        f32x4_add(f32x4_mul(dx, dx), f32x4_mul(dy, dy)),
                        f32x4_mul(dz, dz),
                    );
                    let r = f32x4_add(r_start, f32x4_mul(r_diff, t));
                    let q = f32x4_sub(f32x4_sqrt(d2), r);
                    best_v = f32x4_min(best_v, q);
                }
                i += 4;
            }
            let mut d = f32x4_extract_lane::<0>(best_v)
                .min(f32x4_extract_lane::<1>(best_v))
                .min(f32x4_extract_lane::<2>(best_v))
                .min(f32x4_extract_lane::<3>(best_v));
            while i < end {
                let px = x - ts.ax[i];
                let py = y - ts.ay[i];
                let pz = z - ts.az[i];
                let bx = ts.bx[i];
                let by = ts.by[i];
                let bz = ts.bz[i];
                let t = ((px * bx + py * by + pz * bz) * ts.inv_l2[i]).clamp(0.0, 1.0);
                let dx = px - bx * t;
                let dy = py - by * t;
                let dz = pz - bz * t;
                let q = (dx * dx + dy * dy + dz * dz).sqrt() - (ts.r0[i] + ts.rdiff[i] * t);
                if q < d {
                    d = q;
                }
                i += 1;
            }
            d
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let mut d = 1e9f32;
            for i in segs_off..end {
                let px = x - ts.ax[i];
                let py = y - ts.ay[i];
                let pz = z - ts.az[i];
                let bx = ts.bx[i];
                let by = ts.by[i];
                let bz = ts.bz[i];
                let t = ((px * bx + py * by + pz * bz) * ts.inv_l2[i]).clamp(0.0, 1.0);
                let dx = px - bx * t;
                let dy = py - by * t;
                let dz = pz - bz * t;
                let q = (dx * dx + dy * dy + dz * dz).sqrt() - (ts.r0[i] + ts.rdiff[i] * t);
                if q < d {
                    d = q;
                }
            }
            d
        }
    }

    #[inline]
    pub fn eval_prim(&self, p: &Prim, noise: &BuilderNoise, x: f32, y: f32, z: f32) -> f32 {
        let mut d = match p.payload {
            PrimPayload::Box { hx, hy, hz, rd } => {
                let dx = x - p.bc[0];
                let dy = y - p.bc[1];
                let dz = z - p.bc[2];
                let (lx, ly, lz) = match p.axes {
                    Some(ax) => ax.to_local(dx, dy, dz),
                    None => (dx, dy, dz),
                };
                let qx = lx.abs() - (hx - rd);
                let qy = ly.abs() - (hy - rd);
                let qz = lz.abs() - (hz - rd);
                let mx = qx.max(0.0);
                let my = qy.max(0.0);
                let mz = qz.max(0.0);
                let inner = qx.max(qy).max(qz);
                if rd > 0.0 && (p.flags & schema::FLAG_TILE) != 0 {
                    let bevel = (qx + qy).max(qy + qz).max(qz + qx) - rd;
                    return (inner - rd).max(bevel * core::f32::consts::FRAC_1_SQRT_2);
                }
                (mx * mx + my * my + mz * mz).sqrt() + inner.min(0.0) - rd
            }
            PrimPayload::Ball { rx, ry, rz, is_sphere } => {
                let dx = x - p.bc[0];
                let dy = y - p.bc[1];
                let dz = z - p.bc[2];
                let (lx, ly, lz) = match p.axes {
                    Some(ax) => ax.to_local(dx, dy, dz),
                    None => (dx, dy, dz),
                };
                if is_sphere {
                    hypot3(lx, ly, lz) - rx
                } else {
                    let x0 = lx / rx;
                    let y0 = ly / ry;
                    let z0 = lz / rz;
                    let k0 = hypot3(x0, y0, z0);
                    let k1 = hypot3(x0 / rx, y0 / ry, z0 / rz);
                    if k1 > 1e-9 {
                        k0 * (k0 - 1.0) / k1
                    } else {
                        -rx.min(ry).min(rz)
                    }
                }
            }
            PrimPayload::Lathe { h, radii_off, radii_len } => {
                let dx = x - p.bc[0];
                let dy = y - p.bc[1];
                let dz = z - p.bc[2];
                let (lx, ly, lz) = match p.axes {
                    Some(ax) => ax.to_local(dx, dy, dz),
                    None => (dx, dy, dz),
                };
                let tc = (ly / h + 0.5).clamp(0.0, 1.0);
                let dr = (hypot2(lx, lz) - self.eval_lathe_radius(radii_off, radii_len, tc)) * LATHE_DISTANCE_SCALE as f32;
                let ady = ly.abs() - h * 0.5;
                let mx = dr.max(0.0);
                let my = ady.max(0.0);
                let inner = dr.max(ady);
                inner.min(0.0) + hypot2(mx, my)
            }
            PrimPayload::Tube { segs_off, segs_len, .. } => {
                self.scan_segments(segs_off, segs_len, x, y, z)
            }
            PrimPayload::Torus { major, minor } => {
                let dx = x - p.bc[0];
                let dy = y - p.bc[1];
                let dz = z - p.bc[2];
                let (lx, ly, lz) = match p.axes {
                    Some(ax) => ax.to_local(dx, dy, dz),
                    None => (dx, dy, dz),
                };
                let q = hypot2(lx, lz) - major;
                hypot2(q, ly) - minor
            }
            PrimPayload::Extrude { depth, rd, edges_off, edges_len, .. } => {
                let dx = x - p.bc[0];
                let dy = y - p.bc[1];
                let dz = z - p.bc[2];
                let (lx, ly, lz) = match p.axes {
                    Some(ax) => ax.to_local(dx, dy, dz),
                    None => (dx, dy, dz),
                };
                let d2 = self.sd2(edges_off, edges_len, lx, ly) + rd;
                let adz = lz.abs() - depth * 0.5 + rd;
                d2.max(adz).min(0.0) + hypot2(d2.max(0.0), adz.max(0.0)) - rd
            }
            PrimPayload::Vault {
                hx, hz, shift_x, radius_x, shift_z, radius_z,
                ra0, ra1, rd0, rd1, mid, thickness, foot, ..
            } => {
                let dx = x - p.bc[0];
                let dy = y - p.bc[1];
                let dz = z - p.bc[2];
                let (lx, ly, lz) = match p.axes {
                    Some(ax) => ax.to_local(dx, dy, dz),
                    None => (dx, dy, dz),
                };
                let a = lx + mid[0];
                let b = ly + mid[1];
                let d = lz + mid[2];
                let gx = hypot2(a.abs() + shift_x, b) - radius_x;
                let gz = hypot2(d.abs() + shift_z, b) - radius_z;
                let g = gx.min(gz);
                (-g)
                    .max(g - thickness)
                    .max(-b - foot)
                    .max(ra0 - a)
                    .max(a - ra1)
                    .max(rd0 - d)
                    .max(d - rd1)
                    .max(a.abs() - hx)
                    .max(d.abs() - hz)
            }
            PrimPayload::VaultDome { half, shift, radius, thickness, foot, .. } => {
                let dx = x - p.bc[0];
                let dy = y - p.bc[1];
                let dz = z - p.bc[2];
                let (a, b, d) = match p.axes {
                    Some(ax) => ax.to_local(dx, dy, dz),
                    None => (dx, dy, dz),
                };
                let radial = hypot2(a, d);
                let g = hypot2(radial + shift, b) - radius;
                (-g)
                    .max(g - thickness)
                    .max(-b - foot)
                    .max(radial - half)
                    .max(-a - foot)
            }
            PrimPayload::Heightfield { .. } => {
                (y - self.eval_heightfield(&p.payload, x, z)) * 0.7
            }
            PrimPayload::Poly { rd, faces_off, faces_len } => {
                let a = x - p.bc[0];
                let b = y - p.bc[1];
                let e = z - p.bc[2];
                let mut m = -1e9f32;
                for f in &self.poly_faces[faces_off..faces_off + faces_len] {
                    let q = f.n[0] * a + f.n[1] * b + f.n[2] * e - (f.d - rd);
                    if q > m {
                        m = q;
                    }
                }
                m - rd
            }
            PrimPayload::Cut { base_idx, tools_start, tools_len, r, .. } => {
                let a = self.eval_prim(&self.cut_children[base_idx], noise, x, y, z);
                let mut fb = 1e9f32;
                for ti in tools_start..tools_start + tools_len {
                    let tool = &self.cut_children[ti];
                    if tool.exceeds(x, y, z, r.max(-a)) {
                        continue;
                    }
                    let td = self.eval_prim(tool, noise, x, y, z);
                    if td < fb {
                        fb = td;
                    }
                }
                let nb = -fb;
                if r > 0.0 {
                    (-r).min(a.max(nb)) + hypot2((r + a).max(0.0), (r + nb).max(0.0))
                } else {
                    a.max(nb)
                }
            }
            PrimPayload::None => 1e9,
        };
        if p.bump_amp > 0.0 {
            if d > p.bump_amp + 0.25 {
                return d - p.bump_amp;
            }
            d -= p.bump_amp
                * (noise.n3(
                    x * p.bump_freq + p.bump_phase * 3.7,
                    y * p.bump_freq,
                    z * p.bump_freq,
                ) * 1.5
                    - 0.75);
        }
        d
    }

    #[inline]
    pub fn eval_prim_grad(&self, p: &Prim, x: f32, y: f32, z: f32) -> Option<([f32; 3], f32)> {
        match p.payload {
            PrimPayload::Ball { is_sphere: true, .. } => {
                let dx = x - p.bc[0];
                let dy = y - p.bc[1];
                let dz = z - p.bc[2];
                let l = hypot3(dx, dy, dz);
                if l > 1e-4 {
                    let inv = 1.0 / l;
                    Some(([dx * inv, dy * inv, dz * inv], 1.0))
                } else {
                    None
                }
            }
            PrimPayload::Box { rd, .. } if rd > 0.0 && (p.flags & schema::FLAG_TILE) != 0 => None,
            PrimPayload::Box { hx, hy, hz, rd } => {
                let dx = x - p.bc[0];
                let dy = y - p.bc[1];
                let dz = z - p.bc[2];
                let (lx, ly, lz) = match p.axes {
                    Some(ax) => ax.to_local(dx, dy, dz),
                    None => (dx, dy, dz),
                };
                let qx = lx.abs() - (hx - rd);
                let qy = ly.abs() - (hy - rd);
                let qz = lz.abs() - (hz - rd);
                let (gx, gy, gz) = if qx > 0.0 || qy > 0.0 || qz > 0.0 {
                    let mx = qx.max(0.0);
                    let my = qy.max(0.0);
                    let mz = qz.max(0.0);
                    let l = hypot3(mx, my, mz);
                    if l < 0.02 {
                        return None;
                    }
                    let inv = 1.0 / l;
                    (
                        if lx < 0.0 { -mx * inv } else { mx * inv },
                        if ly < 0.0 { -my * inv } else { my * inv },
                        if lz < 0.0 { -mz * inv } else { mz * inv },
                    )
                } else if qx >= qy && qx >= qz {
                    if qx - qy.max(qz) < 0.02 || lx.abs() < 0.02 {
                        return None;
                    }
                    (if lx < 0.0 { -1.0 } else { 1.0 }, 0.0, 0.0)
                } else if qy >= qz {
                    if qy - qx.max(qz) < 0.02 || ly.abs() < 0.02 {
                        return None;
                    }
                    (0.0, if ly < 0.0 { -1.0 } else { 1.0 }, 0.0)
                } else {
                    if qz - qx.max(qy) < 0.02 || lz.abs() < 0.02 {
                        return None;
                    }
                    (0.0, 0.0, if lz < 0.0 { -1.0 } else { 1.0 })
                };
                let n = match p.axes {
                    Some(ax) => ax.to_world_dir(gx, gy, gz),
                    None => [gx, gy, gz],
                };
                Some((n, 1.0))
            }
            PrimPayload::Torus { major, .. } => {
                let dx = x - p.bc[0];
                let dy = y - p.bc[1];
                let dz = z - p.bc[2];
                let (lx, ly, lz) = match p.axes {
                    Some(ax) => ax.to_local(dx, dy, dz),
                    None => (dx, dy, dz),
                };
                let r_xz = hypot2(lx, lz);
                let q = r_xz - major;
                let l = hypot2(q, ly);
                if r_xz > 1e-4 && l > 1e-4 {
                    let s = q / (l * r_xz);
                    let (gx, gy, gz) = (lx * s, ly / l, lz * s);
                    let n = match p.axes {
                        Some(ax) => ax.to_world_dir(gx, gy, gz),
                        None => [gx, gy, gz],
                    };
                    Some((n, 1.0))
                } else {
                    None
                }
            }
            PrimPayload::Heightfield {
                x0, z0, cell, cols, rows, pits_off, pits_len, heights_off, ..
            } => {
                if cols < 2 || rows < 2 {
                    return None;
                }
                if pits_len > 0
                    && (self.is_in_pit(pits_off, pits_len, x, z)
                        || self.is_in_pit(pits_off, pits_len, x + 0.015, z)
                        || self.is_in_pit(pits_off, pits_len, x, z + 0.015))
                {
                    return None;
                }
                let u = (x - x0) / cell;
                let v = (z - z0) / cell;
                let max_u = (cols - 1) as f32;
                let max_v = (rows - 1) as f32;
                if u <= 0.02 || u >= max_u - 0.02 || v <= 0.02 || v >= max_v - 0.02 {
                    return None;
                }
                let c = u.floor() as usize;
                let r = v.floor() as usize;
                let fu = u - c as f32;
                let fv = v - r as f32;
                if fu <= 0.02 || fu >= 0.98 || fv <= 0.02 || fv >= 0.98 {
                    return None;
                }
                let i = heights_off + r * cols + c;
                let ex = &self.extra_floats;
                let h00 = ex[i];
                let h10 = ex[i + 1];
                let h01 = ex[i + cols];
                let h11 = ex[i + cols + 1];
                let inv_cell = 1.0 / cell;
                let dh_dx = ((h10 - h00) * (1.0 - fv) + (h11 - h01) * fv) * inv_cell;
                let dh_dz = ((h01 - h00) * (1.0 - fu) + (h11 - h10) * fu) * inv_cell;
                let norm = (dh_dx * dh_dx + 1.0 + dh_dz * dh_dz).sqrt();
                let inv = 1.0 / norm;
                Some(([-dh_dx * inv, inv, -dh_dz * inv], (0.7 * norm).max(0.6)))
            }
            _ => None,
        }
    }

    #[inline]
    pub fn cut_material_at(&self, p: &Prim, noise: &BuilderNoise, x: f32, y: f32, z: f32) -> u32 {
        if let PrimPayload::Cut { base_idx, tools_start, tools_len, .. } = p.payload {
            let mut best = self.eval_prim(&self.cut_children[base_idx], noise, x, y, z);
            let mut mat = p.mat_id;
            for ti in tools_start..tools_start + tools_len {
                let tool = &self.cut_children[ti];
                if tool.exceeds(x, y, z, -best) {
                    continue;
                }
                let depth = -self.eval_prim(tool, noise, x, y, z);
                if depth > best + 1e-7 {
                    best = depth;
                    if tool.mat_id != 0 {
                        mat = tool.mat_id;
                    }
                }
            }
            mat
        } else {
            p.mat_id
        }
    }

    #[inline]
    pub fn zone_at(&self, x: f32, z: f32) -> i32 {
        for mp in self.mask_polys.iter().rev() {
            if x < mp.min_x || z < mp.min_z || x > mp.max_x || z > mp.max_z {
                continue;
            }
            if self.point_in_mask_poly(mp.start, mp.count, x, z) {
                return mp.zone as i32;
            }
        }
        -1
    }

    #[inline]
    pub fn space_height_zone_at(&self, x: f32, z: f32) -> Option<(u32, f32)> {
        for mp in self.mask_polys.iter().rev() {
            if x < mp.min_x || z < mp.min_z || x > mp.max_x || z > mp.max_z {
                continue;
            }
            if self.point_in_mask_poly(mp.start, mp.count, x, z) {
                return Some((mp.zone, mp.height));
            }
        }
        None
    }

    #[inline]
    fn point_in_mask_poly(&self, start: usize, count: usize, x: f32, z: f32) -> bool {
        let mut inside = false;
        let end = start + count * 2;
        let mut j = end - 2;
        let mut i = start;
        let v = &self.mask_verts;
        while i < end {
            let ax = v[i];
            let az = v[i + 1];
            let bx = v[j];
            let bz = v[j + 1];
            if (az > z) != (bz > z) && x < (bx - ax) * (z - az) / (bz - az) + ax {
                inside = !inside;
            }
            j = i;
            i += 2;
        }
        inside
    }

    #[inline]
    pub fn fib(k: usize, n: usize) -> (f32, f32, f32) {
        let y = 1.0 - (2.0 * (k as f32 + 0.5)) / n as f32;
        let r = (1.0 - y * y).max(0.0).sqrt();
        let a = k as f32 * 2.399963;
        (r * a.cos(), y, r * a.sin())
    }

    #[inline]
    fn sample_arch_outline(shift: f32, radius: f32, apex_angle: f32, step: f32, lift: f32, mut visit: impl FnMut(f32, f32)) {
        let reach = radius + lift;
        let n = ((reach * apex_angle) / step).ceil().max(2.0) as usize;
        let inv_n = 1.0 / n as f32;
        for i in 0..=n {
            let a = apex_angle * (i as f32 * inv_n);
            visit(-(reach * a.cos() - shift), reach * a.sin());
        }
        for i in (0..n).rev() {
            let a = apex_angle * (i as f32 * inv_n);
            visit(reach * a.cos() - shift, reach * a.sin());
        }
    }

    pub fn sample_prim(
        &self,
        p: &Prim,
        noise: &BuilderNoise,
        res: f32,
        window: Option<[f32; 4]>,
        visit: &mut dyn FnMut(f32, f32, f32),
    ) {
        let emit_local = |a: f32, b: f32, d: f32, v: &mut dyn FnMut(f32, f32, f32)| {
            let (wx, wy, wz) = match p.axes {
                Some(ax) => ax.to_world(p.bc[0], p.bc[1], p.bc[2], a, b, d),
                None => (p.bc[0] + a, p.bc[1] + b, p.bc[2] + d),
            };
            v(wx, wy, wz);
        };

        match p.payload {
            PrimPayload::Ball { rx, ry, rz, .. } => {
                let area = 1.3 * 4.0 * core::f32::consts::PI
                    * (((rx * ry).powf(1.6) + (rx * rz).powf(1.6) + (ry * rz).powf(1.6)) / 3.0).powf(0.625);
                let n = (area / (res * res)).ceil() as usize;
                for i in 0..n {
                    let (dx, dy, dz) = Self::fib(i, n);
                    emit_local(dx * rx, dy * ry, dz * rz, visit);
                }
            }
            PrimPayload::Box { hx, hy, hz, .. } => {
                let hs = [hx, hy, hz];
                let wb = if p.axes.is_none() { window } else { None };
                for a in 0..3 {
                    let b = (a + 1) % 3;
                    let c2 = (a + 2) % 3;
                    let nb = ((2.0 * hs[b]) / res).round().max(1.0) as i32;
                    let nc = ((2.0 * hs[c2]) / res).round().max(1.0) as i32;
                    let mut i0 = 0i32;
                    let mut i1 = nb - 1;
                    let mut j0 = 0i32;
                    let mut j1 = nc - 1;
                    let mut sg0 = -1i32;
                    let mut sg1 = 1i32;
                    if let Some([wx0, wz0, wx1, wz1]) = wb {
                        if a == 0 {
                            if p.bc[0] - hs[0] < wx0 { sg0 = 1; }
                            if p.bc[0] + hs[0] >= wx1 { sg1 = -1; }
                        } else if a == 2 {
                            if p.bc[2] - hs[2] < wz0 { sg0 = 1; }
                            if p.bc[2] + hs[2] >= wz1 { sg1 = -1; }
                        }
                        if b == 0 {
                            i0 = i0.max((((wx0 - p.bc[0]) / hs[0] + 1.0) * 0.5 * nb as f32 - 0.5).floor() as i32);
                            i1 = i1.min((((wx1 - p.bc[0]) / hs[0] + 1.0) * 0.5 * nb as f32 - 0.5).ceil() as i32);
                        } else if b == 2 {
                            i0 = i0.max((((wz0 - p.bc[2]) / hs[2] + 1.0) * 0.5 * nb as f32 - 0.5).floor() as i32);
                            i1 = i1.min((((wz1 - p.bc[2]) / hs[2] + 1.0) * 0.5 * nb as f32 - 0.5).ceil() as i32);
                        }
                        if c2 == 0 {
                            j0 = j0.max((((wx0 - p.bc[0]) / hs[0] + 1.0) * 0.5 * nc as f32 - 0.5).floor() as i32);
                            j1 = j1.min((((wx1 - p.bc[0]) / hs[0] + 1.0) * 0.5 * nc as f32 - 0.5).ceil() as i32);
                        } else if c2 == 2 {
                            j0 = j0.max((((wz0 - p.bc[2]) / hs[2] + 1.0) * 0.5 * nc as f32 - 0.5).floor() as i32);
                            j1 = j1.min((((wz1 - p.bc[2]) / hs[2] + 1.0) * 0.5 * nc as f32 - 0.5).ceil() as i32);
                        }
                    }
                    let mut q = [0.0f32; 3];
                    for i in i0..=i1 {
                        q[b] = (((i as f32 + 0.5) / nb as f32) * 2.0 - 1.0) * hs[b];
                        for j in j0..=j1 {
                            q[c2] = (((j as f32 + 0.5) / nc as f32) * 2.0 - 1.0) * hs[c2];
                            let mut sg = sg0;
                            while sg <= sg1 {
                                q[a] = sg as f32 * hs[a];
                                emit_local(q[0], q[1], q[2], visit);
                                sg += 2;
                            }
                        }
                    }
                }
            }
            PrimPayload::Lathe { h, radii_off, radii_len } => {
                let tau = core::f32::consts::TAU;
                let rows = ((h / res) * 1.25).ceil() as usize;
                for j in 0..rows {
                    let t = (j as f32 + 0.5) / rows as f32;
                    let r = self.eval_lathe_radius(radii_off, radii_len, t);
                    let cnt = ((tau * r) / res).ceil().max(3.0) as usize;
                    for k in 0..cnt {
                        let a = ((k as f32 + j as f32 * 0.5) / cnt as f32) * tau;
                        emit_local(a.cos() * r, (t - 0.5) * h, a.sin() * r, visit);
                    }
                }
                for e in [0.0f32, 1.0f32] {
                    let mut r = self.eval_lathe_radius(radii_off, radii_len, e) - res * 0.5;
                    while r > 0.0 {
                        let cnt = ((tau * r) / res).ceil().max(1.0) as usize;
                        for k in 0..cnt {
                            let a = (k as f32 / cnt as f32) * tau;
                            emit_local(a.cos() * r, (e - 0.5) * h, a.sin() * r, visit);
                        }
                        r -= res;
                    }
                }
            }
            PrimPayload::Torus { major, minor } => {
                let tau = core::f32::consts::TAU;
                let nu = ((tau * (major + minor)) / res).ceil() as usize;
                let nv = ((tau * minor) / res).ceil().max(4.0) as usize;
                for i in 0..nu {
                    let a = (i as f32 / nu as f32) * tau;
                    let (sa, ca) = a.sin_cos();
                    for j in 0..nv {
                        let b = (j as f32 / nv as f32) * tau;
                        let (sb, cb) = b.sin_cos();
                        let q = major + cb * minor;
                        emit_local(ca * q, sb * minor, sa * q, visit);
                    }
                }
            }
            PrimPayload::Tube { segs_off, segs_len, cap0, cap1 } => {
                let tau = core::f32::consts::TAU;
                let sphere = |cx: f32, cy: f32, cz: f32, r: f32, v: &mut dyn FnMut(f32, f32, f32)| {
                    let n = ((12.6 * r * r) / (res * res)).ceil() as usize;
                    for i in 0..n {
                        let (dx, dy, dz) = Self::fib(i, n);
                        v(cx + dx * r, cy + dy * r, cz + dz * r);
                    }
                };
                let ts = &self.tube_segs;
                for si in 0..segs_len {
                    let idx = segs_off + si;
                    let sx0 = ts.ax[idx];
                    let sy0 = ts.ay[idx];
                    let sz0 = ts.az[idx];
                    let sbx = ts.bx[idx];
                    let sby = ts.by[idx];
                    let sbz = ts.bz[idx];
                    let len = ts.l2[idx].sqrt();
                    let sr0 = ts.r0[idx];
                    let sr1 = ts.r1[idx];
                    let ax = sbx / len;
                    let ay = sby / len;
                    let az = sbz / len;
                    let mut ux = -az;
                    let mut uz = ax;
                    let mut ul = hypot2(ux, uz);
                    if ul < 1e-4 {
                        ux = 1.0;
                        uz = 0.0;
                        ul = 1.0;
                    }
                    ux /= ul;
                    uz /= ul;
                    let vx = ay * uz;
                    let vy = az * ux - ax * uz;
                    let vz = -ay * ux;
                    let st = (len / res).ceil().max(1.0) as usize;
                    for j in 0..st {
                        let t = (j as f32 + 0.5) / st as f32;
                        let r = sr0 + (sr1 - sr0) * t;
                        let cnt = ((tau * r) / res).ceil().max(3.0) as usize;
                        for k in 0..cnt {
                            let a = ((k as f32 + j as f32 * 0.5) / cnt as f32) * tau;
                            let (sa_u, ca_u) = a.sin_cos();
                            let ca = ca_u * r;
                            let sa = sa_u * r;
                            visit(
                                sx0 + sbx * t + ux * ca + vx * sa,
                                sy0 + sby * t + vy * sa,
                                sz0 + sbz * t + uz * ca + vz * sa,
                            );
                        }
                    }
                    if si > 0 {
                        let prev = idx - 1;
                        let ql = ts.l2[prev].sqrt();
                        if (ts.bx[prev] * sbx + ts.by[prev] * sby + ts.bz[prev] * sbz) / (ql * len) < 0.95 {
                            sphere(sx0, sy0, sz0, sr0, visit);
                        }
                    }
                }
                sphere(cap0[0], cap0[1], cap0[2], cap0[3], visit);
                sphere(cap1[0], cap1[1], cap1[2], cap1[3], visit);
            }
            PrimPayload::Extrude { depth, skip_caps, loops_off, loops_len, edges_off, edges_len, lo, hi, .. } => {
                let h = depth * 0.5;
                let nz = (depth / res).ceil().max(1.0) as usize;
                for li in loops_off..loops_off + loops_len {
                    let lp = self.extrude_loops[li];
                    let n = lp.count;
                    for a in 0..n {
                        let p0 = self.extrude_verts[lp.start + a];
                        let q0 = self.extrude_verts[lp.start + if a + 1 == n { 0 } else { a + 1 }];
                        let len = hypot2(q0[0] - p0[0], q0[1] - p0[1]);
                        let m = (len / res).ceil().max(1.0) as usize;
                        for k in 0..m {
                            let f = (k as f32 + 0.5) / m as f32;
                            let ua = p0[0] + (q0[0] - p0[0]) * f;
                            let vb = p0[1] + (q0[1] - p0[1]) * f;
                            for kz in 0..nz {
                                let d = -h + ((kz as f32 + 0.5) / nz as f32) * depth;
                                emit_local(ua, vb, d, visit);
                            }
                        }
                    }
                }
                if !skip_caps {
                    let mut ua = lo[0];
                    while ua <= hi[0] {
                        let mut vb = lo[1];
                        while vb <= hi[1] {
                            if self.sd2(edges_off, edges_len, ua, vb) < 0.0 {
                                emit_local(ua, vb, -h, visit);
                                emit_local(ua, vb, h, visit);
                            }
                            vb += res * 0.87;
                        }
                        ua += res;
                    }
                }
            }
            PrimPayload::Vault {
                shift_x, radius_x, apex_x, shift_z, radius_z, apex_z,
                ra0, ra1, rd0, rd1, mid, lift, patch_eps, arch_tol, ..
            } => {
                let d_steps = ((rd1 - rd0) / res).ceil() as usize;
                Self::sample_arch_outline(shift_x, radius_x, apex_x, res, lift, |offset, height| {
                    if offset < ra0 - patch_eps || offset > ra1 + patch_eps {
                        return;
                    }
                    for i in 0..=d_steps {
                        let d = if d_steps > 0 { rd0 + ((rd1 - rd0) * i as f32) / d_steps as f32 } else { rd0 };
                        if d >= rd0 - patch_eps && d <= rd1 + patch_eps
                            && hypot2(d.abs() + shift_z, height) - radius_z >= lift - arch_tol
                        {
                            emit_local(offset - mid[0], height - mid[1], d - mid[2], visit);
                        }
                    }
                });
                let a_steps = ((ra1 - ra0) / res).ceil() as usize;
                Self::sample_arch_outline(shift_z, radius_z, apex_z, res, lift, |offset, height| {
                    if offset < rd0 - patch_eps || offset > rd1 + patch_eps {
                        return;
                    }
                    for i in 0..=a_steps {
                        let a = if a_steps > 0 { ra0 + ((ra1 - ra0) * i as f32) / a_steps as f32 } else { ra0 };
                        if a >= ra0 - patch_eps && a <= ra1 + patch_eps
                            && hypot2(a.abs() + shift_x, height) - radius_x >= lift - arch_tol
                        {
                            emit_local(a - mid[0], height - mid[1], offset - mid[2], visit);
                        }
                    }
                });
            }
            PrimPayload::VaultDome { half, shift, radius, apex_angle, lift, .. } => {
                Self::sample_arch_outline(shift, radius, apex_angle, res, lift, |r, height| {
                    if r < res * 0.5 || r > half + 1e-4 {
                        return;
                    }
                    let steps = ((core::f32::consts::PI * r) / res).ceil() as usize;
                    for i in 0..=steps {
                        let a = -core::f32::consts::FRAC_PI_2 + (core::f32::consts::PI * i as f32) / steps as f32;
                        emit_local(r * a.cos(), height, r * a.sin(), visit);
                    }
                });
            }
            PrimPayload::Heightfield { pits_off, pits_len, sx0, sz0, sx1, sz1, .. } => {
                let (x0, z0, x1, z1) = match window {
                    Some([wx0, wz0, wx1, wz1]) => (sx0.max(wx0), sz0.max(wz0), sx1.min(wx1), sz1.min(wz1)),
                    None => (sx0, sz0, sx1, sz1),
                };
                if x0 >= x1 || z0 >= z1 {
                    return;
                }
                let dz = res * 0.87;
                let mut j = (z0 / dz).ceil() as i32;
                while (j as f32) * dz < z1 {
                    let z = j as f32 * dz;
                    let off = (j.rem_euclid(2) as f32) * res * 0.5;
                    let mut i = ((x0 - off) / res).ceil() as i32;
                    while (i as f32) * res + off < x1 {
                        let x = i as f32 * res + off;
                        if !self.is_in_pit(pits_off, pits_len, x, z) && self.zone_at(x, z) == 0 {
                            let y = self.eval_heightfield(&p.payload, x, z);
                            visit(x, y, z);
                        }
                        i += 1;
                    }
                    j += 1;
                }
            }
            PrimPayload::Poly { faces_off, faces_len, .. } => {
                let faces = &self.poly_faces[faces_off..faces_off + faces_len];
                for (fi, f) in faces.iter().enumerate() {
                    let fcx = p.bc[0] + f.n[0] * f.d;
                    let fcy = p.bc[1] + f.n[1] * f.d;
                    let fcz = p.bc[2] + f.n[2] * f.d;
                    let ext = f.r * 2.4;
                    let m = (ext / res).ceil() as i32;
                    for i in -m..=m {
                        for j in -m..=m {
                            let a = (i as f32 + (j & 1) as f32 * 0.5) * res;
                            let b = j as f32 * res * 0.87;
                            let qx = fcx + f.u[0] * a + f.v[0] * b;
                            let qy = fcy + f.u[1] * a + f.v[1] * b;
                            let qz = fcz + f.u[2] * a + f.v[2] * b;
                            let mut ok = true;
                            let rx = qx - p.bc[0];
                            let ry = qy - p.bc[1];
                            let rz = qz - p.bc[2];
                            for (gi, g) in faces.iter().enumerate() {
                                if gi != fi && g.n[0] * rx + g.n[1] * ry + g.n[2] * rz - g.d > res * 0.3 {
                                    ok = false;
                                    break;
                                }
                            }
                            if ok {
                                visit(qx, qy, qz);
                            }
                        }
                    }
                }
            }
            PrimPayload::Cut { base_idx, tools_start, tools_len, mask, .. } => {
                let base = &self.cut_children[base_idx];
                if mask {
                    let base_margin = res + base.reach;
                    self.sample_prim(base, noise, res, window, &mut |x, y, z| {
                        let buried = self.cut_children[tools_start..tools_start + tools_len].iter().any(|tool| {
                            !tool.exceeds(x, y, z, -base_margin) && -self.eval_prim(tool, noise, x, y, z) > base_margin
                        });
                        if !buried {
                            visit(x, y, z);
                        }
                    });
                    for ti in tools_start..tools_start + tools_len {
                        let tool = &self.cut_children[ti];
                        let tool_margin = res + tool.reach;
                        self.sample_prim(tool, noise, res, window, &mut |x, y, z| {
                            if !base.exceeds(x, y, z, tool_margin) && self.eval_prim(base, noise, x, y, z) <= tool_margin {
                                visit(x, y, z);
                            }
                        });
                    }
                } else {
                    self.sample_prim(base, noise, res, window, visit);
                    for ti in tools_start..tools_start + tools_len {
                        self.sample_prim(&self.cut_children[ti], noise, res, window, visit);
                    }
                }
            }
            PrimPayload::None => {}
        }
    }
}
