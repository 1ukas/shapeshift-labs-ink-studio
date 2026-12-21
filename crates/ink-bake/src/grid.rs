use crate::sdf::{Prim, Scene, INFINITE_SOLID_RADIUS};
use crate::shade::BuilderNoise;

pub const MARG: f32 = 1.0;
const NEG_MARG: f32 = 0.5;
const WINDOW_GRID_PAD: f32 = 2.0;
const GRAD_ISOLATION_MARGIN: f32 = 0.06;
const GRAD_FAST_MAX_STEP: f32 = 0.015;

#[derive(Clone, Copy)]
pub struct FieldHit {
    pub d: f32,
    pub own: usize,
    pub own_neg: usize,
    pub isolated: bool,
}

pub struct SpatialGrid {
    pub pos_indices: Vec<usize>,
    pub neg_indices: Vec<usize>,
    pub always: Vec<usize>,
    pub neg_always: Vec<usize>,
    pub separate_always: bool,
    pub gmin_x: f32,
    pub gmin_y: f32,
    pub gmin_z: f32,
    pub gdim_x: i32,
    pub gdim_y: i32,
    pub gdim_z: i32,
    pub gdim_yz: i32,
    pub inv_cs: f32,
    pub pos_offsets: Vec<u32>,
    pub pos_cells: Vec<u32>,
    pub neg_offsets: Vec<u32>,
    pub neg_cells: Vec<u32>,
    pub lo: [f32; 3],
    pub hi: [f32; 3],
    pub everywhere: bool,
    pub has_positive: bool,
    cursor: Vec<u32>,
}

impl SpatialGrid {
    pub const fn new() -> Self {
        Self {
            pos_indices: Vec::new(),
            neg_indices: Vec::new(),
            always: Vec::new(),
            neg_always: Vec::new(),
            separate_always: false,
            gmin_x: 0.0,
            gmin_y: 0.0,
            gmin_z: 0.0,
            gdim_x: 1,
            gdim_y: 1,
            gdim_z: 1,
            gdim_yz: 1,
            inv_cs: 1.0 / 1.25,
            pos_offsets: Vec::new(),
            pos_cells: Vec::new(),
            neg_offsets: Vec::new(),
            neg_cells: Vec::new(),
            lo: [f32::INFINITY; 3],
            hi: [f32::NEG_INFINITY; 3],
            everywhere: false,
            has_positive: false,
            cursor: Vec::new(),
        }
    }

    pub fn build(
        &mut self,
        scene: &Scene,
        pos_list: &[usize],
        neg_list: &[usize],
        window_keep: Option<[f32; 4]>,
    ) {
        self.pos_indices.clear();
        self.pos_indices.extend_from_slice(pos_list);
        self.pos_indices.sort_by_key(|&pi| scene.prims[pi].group);
        self.neg_indices.clear();
        self.neg_indices.extend_from_slice(neg_list);
        self.always.clear();
        self.neg_always.clear();
        self.has_positive = !self.pos_indices.is_empty();
        self.everywhere = false;
        self.lo = [f32::INFINITY; 3];
        self.hi = [f32::NEG_INFINITY; 3];

        if !self.has_positive {
            self.pos_offsets.clear();
            self.pos_cells.clear();
            self.neg_offsets.clear();
            self.neg_cells.clear();
            return;
        }

        let mut lo_x = 1e9f32;
        let mut lo_y = 1e9f32;
        let mut lo_z = 1e9f32;
        let mut hi_x = -1e9f32;
        let mut hi_y = -1e9f32;
        let mut hi_z = -1e9f32;

        for &pi in &self.pos_indices {
            let p = &scene.prims[pi];
            if p.br > INFINITE_SOLID_RADIUS {
                self.everywhere = true;
                self.always.push(pi);
                continue;
            }
            let e = p.br + p.k + MARG;
            let bc = p.bc;
            if bc[0] - e < lo_x { lo_x = bc[0] - e; }
            if bc[1] - e < lo_y { lo_y = bc[1] - e; }
            if bc[2] - e < lo_z { lo_z = bc[2] - e; }
            if bc[0] + e > hi_x { hi_x = bc[0] + e; }
            if bc[1] + e > hi_y { hi_y = bc[1] + e; }
            if bc[2] + e > hi_z { hi_z = bc[2] + e; }

            if bc[0] - p.br < self.lo[0] { self.lo[0] = bc[0] - p.br; }
            if bc[1] - p.br < self.lo[1] { self.lo[1] = bc[1] - p.br; }
            if bc[2] - p.br < self.lo[2] { self.lo[2] = bc[2] - p.br; }
            if bc[0] + p.br > self.hi[0] { self.hi[0] = bc[0] + p.br; }
            if bc[1] + p.br > self.hi[1] { self.hi[1] = bc[1] + p.br; }
            if bc[2] + p.br > self.hi[2] { self.hi[2] = bc[2] + p.br; }
        }

        if let Some([wb_x0, wb_z0, wb_x1, wb_z1]) = window_keep {
            if lo_x <= hi_x {
                let wx0 = wb_x0 - WINDOW_GRID_PAD;
                let wx1 = wb_x1 + WINDOW_GRID_PAD;
                let wz0 = wb_z0 - WINDOW_GRID_PAD;
                let wz1 = wb_z1 + WINDOW_GRID_PAD;
                if wx0 > lo_x { lo_x = wx0; }
                if wx1 < hi_x { hi_x = wx1; }
                if wz0 > lo_z { lo_z = wz0; }
                if wz1 < hi_z { hi_z = wz1; }
            }
        }
        if lo_x > hi_x || lo_z > hi_z {
            lo_x = 0.0;
            lo_y = 0.0;
            lo_z = 0.0;
            hi_x = 1.0;
            hi_y = 1.0;
            hi_z = 1.0;
        }

        self.separate_always = !self.always.is_empty();
        if self.separate_always {
            'outer: for &ai in &self.always {
                let ag = scene.prims[ai].group;
                for &pi in &self.pos_indices {
                    let p = &scene.prims[pi];
                    if p.br <= INFINITE_SOLID_RADIUS && p.group == ag {
                        self.separate_always = false;
                        break 'outer;
                    }
                }
            }
        }

        let vol = (hi_x - lo_x) * (hi_y - lo_y) * (hi_z - lo_z);
        let cs = if vol < 64.0 {
            (vol / 4096.0).cbrt().max(0.04)
        } else {
            (vol / 50000.0).cbrt().max(0.9)
        };
        let inv_cs = 1.0 / cs;
        let gdim_x = ((hi_x - lo_x) * inv_cs).ceil().max(1.0) as i32;
        let gdim_y = ((hi_y - lo_y) * inv_cs).ceil().max(1.0) as i32;
        let gdim_z = ((hi_z - lo_z) * inv_cs).ceil().max(1.0) as i32;
        let gdim_yz = gdim_y * gdim_z;
        let cell_count = (gdim_x as usize) * (gdim_yz as usize);

        self.gmin_x = lo_x;
        self.gmin_y = lo_y;
        self.gmin_z = lo_z;
        self.gdim_x = gdim_x;
        self.gdim_y = gdim_y;
        self.gdim_z = gdim_z;
        self.gdim_yz = gdim_yz;
        self.inv_cs = inv_cs;

        let offsets_len = cell_count + 1;
        if self.pos_offsets.len() < offsets_len {
            self.pos_offsets.resize(offsets_len, 0);
        }
        self.pos_offsets[..offsets_len].fill(0);

        let yz = gdim_yz as usize;
        let gz_len = gdim_z as usize;
        let max_x = gdim_x - 1;
        let max_y = gdim_y - 1;
        let max_z = gdim_z - 1;

        for &pi in &self.pos_indices {
            let p = &scene.prims[pi];
            let inf = p.br > INFINITE_SOLID_RADIUS;
            if inf && self.separate_always {
                continue;
            }
            let (ax, bx, ay, by, az, bz) = if inf {
                (0usize, max_x as usize, 0usize, max_y as usize, 0usize, max_z as usize)
            } else {
                let e = p.k + MARG;
                let (x0, y0, z0, x1, y1, z1) = prim_box(p);
                let ax = (((x0 - e - lo_x) * inv_cs).floor() as i32).clamp(0, max_x) as usize;
                let ay = (((y0 - e - lo_y) * inv_cs).floor() as i32).clamp(0, max_y) as usize;
                let az = (((z0 - e - lo_z) * inv_cs).floor() as i32).clamp(0, max_z) as usize;
                let bx = (((x1 + e - lo_x) * inv_cs).floor() as i32).clamp(0, max_x) as usize;
                let by = (((y1 + e - lo_y) * inv_cs).floor() as i32).clamp(0, max_y) as usize;
                let bz = (((z1 + e - lo_z) * inv_cs).floor() as i32).clamp(0, max_z) as usize;
                (ax, bx, ay, by, az, bz)
            };
            for ix in ax..=bx {
                let ix_off = ix * yz;
                for iy in ay..=by {
                    let ixy_off = ix_off + iy * gz_len;
                    for iz in az..=bz {
                        self.pos_offsets[ixy_off + iz + 1] += 1;
                    }
                }
            }
        }

        for c in 0..cell_count {
            self.pos_offsets[c + 1] += self.pos_offsets[c];
        }
        let total_pos = self.pos_offsets[cell_count] as usize;
        if self.pos_cells.len() < total_pos {
            self.pos_cells.resize(total_pos, 0);
        }
        if self.cursor.len() < cell_count {
            self.cursor.resize(cell_count, 0);
        }
        self.cursor[..cell_count].copy_from_slice(&self.pos_offsets[..cell_count]);

        for &pi in &self.pos_indices {
            let p = &scene.prims[pi];
            let inf = p.br > INFINITE_SOLID_RADIUS;
            if inf && self.separate_always {
                continue;
            }
            let (ax, bx, ay, by, az, bz) = if inf {
                (0usize, max_x as usize, 0usize, max_y as usize, 0usize, max_z as usize)
            } else {
                let e = p.k + MARG;
                let (x0, y0, z0, x1, y1, z1) = prim_box(p);
                let ax = (((x0 - e - lo_x) * inv_cs).floor() as i32).clamp(0, max_x) as usize;
                let ay = (((y0 - e - lo_y) * inv_cs).floor() as i32).clamp(0, max_y) as usize;
                let az = (((z0 - e - lo_z) * inv_cs).floor() as i32).clamp(0, max_z) as usize;
                let bx = (((x1 + e - lo_x) * inv_cs).floor() as i32).clamp(0, max_x) as usize;
                let by = (((y1 + e - lo_y) * inv_cs).floor() as i32).clamp(0, max_y) as usize;
                let bz = (((z1 + e - lo_z) * inv_cs).floor() as i32).clamp(0, max_z) as usize;
                (ax, bx, ay, by, az, bz)
            };
            let pi_u32 = pi as u32;
            for ix in ax..=bx {
                let ix_off = ix * yz;
                for iy in ay..=by {
                    let ixy_off = ix_off + iy * gz_len;
                    for iz in az..=bz {
                        let c = ixy_off + iz;
                        let pos = self.cursor[c] as usize;
                        self.cursor[c] = (pos + 1) as u32;
                        self.pos_cells[pos] = pi_u32;
                    }
                }
            }
        }

        if self.neg_indices.is_empty() {
            self.neg_offsets.clear();
            self.neg_cells.clear();
            return;
        }
        if self.neg_offsets.len() < offsets_len {
            self.neg_offsets.resize(offsets_len, 0);
        }
        self.neg_offsets[..offsets_len].fill(0);

        for &ni in &self.neg_indices {
            let p = &scene.prims[ni];
            if !p.br.is_finite() || p.br > INFINITE_SOLID_RADIUS {
                self.neg_always.push(ni);
                continue;
            }
            let e = NEG_MARG + p.k.max(0.0);
            let (x0, y0, z0, x1, y1, z1) = prim_box(p);
            let ix0 = ((x0 - e - lo_x) * inv_cs).floor() as i32;
            let iy0 = ((y0 - e - lo_y) * inv_cs).floor() as i32;
            let iz0 = ((z0 - e - lo_z) * inv_cs).floor() as i32;
            let ix1 = ((x1 + e - lo_x) * inv_cs).floor() as i32;
            let iy1 = ((y1 + e - lo_y) * inv_cs).floor() as i32;
            let iz1 = ((z1 + e - lo_z) * inv_cs).floor() as i32;
            if ix1 < 0 || ix0 >= gdim_x || iy1 < 0 || iy0 >= gdim_y || iz1 < 0 || iz0 >= gdim_z {
                continue;
            }
            let ax = ix0.max(0) as usize;
            let ay = iy0.max(0) as usize;
            let az = iz0.max(0) as usize;
            let bx = ix1.min(max_x) as usize;
            let by = iy1.min(max_y) as usize;
            let bz = iz1.min(max_z) as usize;
            for ix in ax..=bx {
                let ix_off = ix * yz;
                for iy in ay..=by {
                    let ixy_off = ix_off + iy * gz_len;
                    for iz in az..=bz {
                        self.neg_offsets[ixy_off + iz + 1] += 1;
                    }
                }
            }
        }

        for c in 0..cell_count {
            self.neg_offsets[c + 1] += self.neg_offsets[c];
        }
        let total_neg = self.neg_offsets[cell_count] as usize;
        if total_neg == 0 {
            self.neg_offsets.clear();
            self.neg_cells.clear();
            return;
        }
        if self.neg_cells.len() < total_neg {
            self.neg_cells.resize(total_neg, 0);
        }
        self.cursor[..cell_count].copy_from_slice(&self.neg_offsets[..cell_count]);

        for &ni in &self.neg_indices {
            let p = &scene.prims[ni];
            if !p.br.is_finite() || p.br > INFINITE_SOLID_RADIUS {
                continue;
            }
            let e = NEG_MARG + p.k.max(0.0);
            let (x0, y0, z0, x1, y1, z1) = prim_box(p);
            let ix0 = ((x0 - e - lo_x) * inv_cs).floor() as i32;
            let iy0 = ((y0 - e - lo_y) * inv_cs).floor() as i32;
            let iz0 = ((z0 - e - lo_z) * inv_cs).floor() as i32;
            let ix1 = ((x1 + e - lo_x) * inv_cs).floor() as i32;
            let iy1 = ((y1 + e - lo_y) * inv_cs).floor() as i32;
            let iz1 = ((z1 + e - lo_z) * inv_cs).floor() as i32;
            if ix1 < 0 || ix0 >= gdim_x || iy1 < 0 || iy0 >= gdim_y || iz1 < 0 || iz0 >= gdim_z {
                continue;
            }
            let ax = ix0.max(0) as usize;
            let ay = iy0.max(0) as usize;
            let az = iz0.max(0) as usize;
            let bx = ix1.min(max_x) as usize;
            let by = iy1.min(max_y) as usize;
            let bz = iz1.min(max_z) as usize;
            let ni_u32 = ni as u32;
            for ix in ax..=bx {
                let ix_off = ix * yz;
                for iy in ay..=by {
                    let ixy_off = ix_off + iy * gz_len;
                    for iz in az..=bz {
                        let c = ixy_off + iz;
                        let pos = self.cursor[c] as usize;
                        self.cursor[c] = (pos + 1) as u32;
                        self.neg_cells[pos] = ni_u32;
                    }
                }
            }
        }
    }

    #[inline]
    pub fn field(&self, scene: &Scene, noise: &BuilderNoise, x: f32, y: f32, z: f32) -> FieldHit {
        let mut d = 1e9f32;
        let mut second_d = 1e9f32;
        let mut gd = 1e9f32;
        let mut cur = u32::MAX;
        let mut gk = 0.0f32;
        let mut own = usize::MAX;
        let mut go = usize::MAX;

        let ix = ((x - self.gmin_x) * self.inv_cs).floor() as i32;
        let iy = ((y - self.gmin_y) * self.inv_cs).floor() as i32;
        let iz = ((z - self.gmin_z) * self.inv_cs).floor() as i32;
        let in_grid = ix >= 0 && iy >= 0 && iz >= 0
            && ix < self.gdim_x && iy < self.gdim_y && iz < self.gdim_z;
        let cell_idx = if in_grid {
            (ix * self.gdim_yz + iy * self.gdim_z + iz) as usize
        } else {
            usize::MAX
        };
        let has_list = if in_grid && !self.pos_offsets.is_empty() {
            let start = unsafe { *self.pos_offsets.get_unchecked(cell_idx) } as usize;
            let end = unsafe { *self.pos_offsets.get_unchecked(cell_idx + 1) } as usize;
            if start < end {
                for pos in start..end {
                    let pi = unsafe { *self.pos_cells.get_unchecked(pos) } as usize;
                    let p = unsafe { scene.prims.get_unchecked(pi) };
                    if p.group != cur {
                        if gd < d {
                            second_d = d;
                            d = gd;
                            own = go;
                        } else if gd < second_d {
                            second_d = gd;
                        }
                        cur = p.group;
                        gd = 1e9;
                        go = usize::MAX;
                        gk = p.k;
                    }
                    if p.has_aabb {
                        let best = gd.min(d);
                        let m = best + gk + p.bump_amp;
                        let a = p.aabb;
                        let dx = if x < a[0] { a[0] - x } else if x > a[3] { x - a[3] } else { 0.0 };
                        let dy = if y < a[1] { a[1] - y } else if y > a[4] { y - a[4] } else { 0.0 };
                        let dz = if z < a[2] { a[2] - z } else if z > a[5] { z - a[5] } else { 0.0 };
                        let d2 = dx * dx + dy * dy + dz * dz;
                        if d2 > 0.0 && (m <= 0.0 || d2 > m * m) {
                            let mg = m + GRAD_ISOLATION_MARGIN;
                            if mg > 0.0 && d2 <= mg * mg {
                                second_d = d;
                            }
                            continue;
                        }
                    } else if p.br < INFINITE_SOLID_RADIUS {
                        let best = gd.min(d);
                        let m = best + gk + p.br + p.bump_amp;
                        if m <= 0.0 {
                            continue;
                        }
                        let dx = x - p.bc[0];
                        let dy = y - p.bc[1];
                        let dz = z - p.bc[2];
                        let d2 = dx * dx + dy * dy + dz * dz;
                        if d2 > m * m {
                            let mg = m + GRAD_ISOLATION_MARGIN;
                            if d2 <= mg * mg {
                                second_d = d;
                            }
                            continue;
                        }
                    }
                    let pd = scene.eval_prim(p, noise, x, y, z);
                    if pd.is_nan() {
                        continue;
                    }
                    if gk > 0.0 && gd < INFINITE_SOLID_RADIUS {
                        let h = (gk - (gd - pd).abs()).max(0.0) / gk;
                        if pd < gd {
                            go = pi;
                        }
                        gd = gd.min(pd) - h * h * gk * 0.25;
                        second_d = d;
                    } else if pd < gd {
                        if gd < second_d {
                            second_d = gd;
                        }
                        gd = pd;
                        go = pi;
                    } else if pd < second_d {
                        second_d = pd;
                    }
                }
                if gd < d {
                    second_d = d;
                    d = gd;
                    own = go;
                } else if gd < second_d {
                    second_d = gd;
                }
                true
            } else {
                false
            }
        } else {
            false
        };

        if !self.always.is_empty() && (self.separate_always || !has_list) {
            gd = 1e9;
            cur = u32::MAX;
            gk = 0.0;
            go = usize::MAX;
            for &pi in &self.always {
                let p = unsafe { scene.prims.get_unchecked(pi) };
                if p.group != cur {
                    if gd < d {
                        second_d = d;
                        d = gd;
                        own = go;
                    } else if gd < second_d {
                        second_d = gd;
                    }
                    cur = p.group;
                    gd = 1e9;
                    go = usize::MAX;
                    gk = p.k;
                }
                let pd = scene.eval_prim(p, noise, x, y, z);
                if pd.is_nan() {
                    continue;
                }
                if gk > 0.0 && gd < INFINITE_SOLID_RADIUS {
                    let h = (gk - (gd - pd).abs()).max(0.0) / gk;
                    if pd < gd {
                        go = pi;
                    }
                    gd = gd.min(pd) - h * h * gk * 0.25;
                    second_d = d;
                } else if pd < gd {
                    if gd < second_d {
                        second_d = gd;
                    }
                    gd = pd;
                    go = pi;
                } else if pd < second_d {
                    second_d = pd;
                }
            }
            if gd < d {
                second_d = d;
                d = gd;
                own = go;
            } else if gd < second_d {
                second_d = gd;
            }
        }

        if d > MARG {
            d = MARG;
        }
        let mut own_neg = usize::MAX;
        let mut near_neg = false;
        if !self.neg_indices.is_empty() {
            if in_grid {
                if !self.neg_offsets.is_empty() {
                    let start = unsafe { *self.neg_offsets.get_unchecked(cell_idx) } as usize;
                    let end = unsafe { *self.neg_offsets.get_unchecked(cell_idx + 1) } as usize;
                    for pos in start..end {
                        let ni = unsafe { *self.neg_cells.get_unchecked(pos) } as usize;
                        let p = unsafe { scene.prims.get_unchecked(ni) };
                        let dx = x - p.bc[0];
                        let dy = y - p.bc[1];
                        let dz = z - p.bc[2];
                        let m = p.br + NEG_MARG;
                        if dx * dx + dy * dy + dz * dz > m * m {
                            continue;
                        }
                        let nd = -scene.eval_prim(p, noise, x, y, z);
                        if nd > d {
                            d = nd;
                            own_neg = ni;
                            near_neg = true;
                        } else if d - nd <= GRAD_ISOLATION_MARGIN {
                            near_neg = true;
                        }
                    }
                }
                for &ni in &self.neg_always {
                    let p = unsafe { scene.prims.get_unchecked(ni) };
                    let nd = -scene.eval_prim(p, noise, x, y, z);
                    if nd > d {
                        d = nd;
                        own_neg = ni;
                        near_neg = true;
                    } else if d - nd <= GRAD_ISOLATION_MARGIN {
                        near_neg = true;
                    }
                }
            } else {
                for &ni in &self.neg_indices {
                    let p = unsafe { scene.prims.get_unchecked(ni) };
                    if p.br.is_finite() {
                        let dx = x - p.bc[0];
                        let dy = y - p.bc[1];
                        let dz = z - p.bc[2];
                        let m = p.br + NEG_MARG;
                        if dx * dx + dy * dy + dz * dz > m * m {
                            continue;
                        }
                    }
                    let nd = -scene.eval_prim(p, noise, x, y, z);
                    if nd > d {
                        d = nd;
                        own_neg = ni;
                        near_neg = true;
                    } else if d - nd <= GRAD_ISOLATION_MARGIN {
                        near_neg = true;
                    }
                }
            }
        }

        let isolated = !near_neg
            && own != usize::MAX
            && scene.prims[own].k == 0.0
            && scene.prims[own].bump_amp == 0.0
            && second_d > d + GRAD_ISOLATION_MARGIN
            && d < MARG - GRAD_ISOLATION_MARGIN;

        FieldHit { d, own, own_neg, isolated }
    }

    #[inline]
    pub fn field_dist(&self, scene: &Scene, noise: &BuilderNoise, x: f32, y: f32, z: f32) -> f32 {
        self.field(scene, noise, x, y, z).d
    }

    #[inline]
    pub fn grad(&self, scene: &Scene, noise: &BuilderNoise, x: f32, y: f32, z: f32, hit: &FieldHit, e: f32) -> ([f32; 3], f32) {
        if hit.isolated && e <= GRAD_FAST_MAX_STEP {
            let p = unsafe { scene.prims.get_unchecked(hit.own) };
            if let Some(res) = scene.eval_prim_grad(p, x, y, z) {
                return res;
            }
            let gx = scene.eval_prim(p, noise, x + e, y, z) - hit.d;
            let gy = scene.eval_prim(p, noise, x, y + e, z) - hit.d;
            let gz = scene.eval_prim(p, noise, x, y, z + e) - hit.d;
            let l = (gx * gx + gy * gy + gz * gz).sqrt();
            let inv = if l == 0.0 { 1.0 } else { 1.0 / l };
            return ([gx * inv, gy * inv, gz * inv], (l / e).max(0.6));
        }
        let gx = self.field_dist(scene, noise, x + e, y, z) - hit.d;
        let gy = self.field_dist(scene, noise, x, y + e, z) - hit.d;
        let gz = self.field_dist(scene, noise, x, y, z + e) - hit.d;
        let l = (gx * gx + gy * gy + gz * gz).sqrt();
        let inv = if l == 0.0 { 1.0 } else { 1.0 / l };
        ([gx * inv, gy * inv, gz * inv], (l / e).max(0.6))
    }
}

#[inline]
fn prim_box(p: &Prim) -> (f32, f32, f32, f32, f32, f32) {
    if p.has_aabb {
        (p.aabb[0], p.aabb[1], p.aabb[2], p.aabb[3], p.aabb[4], p.aabb[5])
    } else {
        (
            p.bc[0] - p.br,
            p.bc[1] - p.br,
            p.bc[2] - p.br,
            p.bc[0] + p.br,
            p.bc[1] + p.br,
            p.bc[2] + p.br,
        )
    }
}
