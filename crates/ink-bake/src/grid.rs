use crate::sdf::{box_distance_squared, Prim, Scene, INFINITE_SOLID_RADIUS};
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

type CellRange = [(usize, usize); 3];

pub struct Cells {
    offsets: Vec<u32>,
    items: Vec<u32>,
}

impl Cells {
    const fn new() -> Self {
        Self { offsets: Vec::new(), items: Vec::new() }
    }

    fn clear(&mut self) {
        self.offsets.clear();
        self.items.clear();
    }

    fn fill(
        &mut self,
        dims: [i32; 3],
        cursor: &mut Vec<u32>,
        indices: &[usize],
        range_of: impl Fn(usize) -> Option<CellRange>,
    ) {
        let [dim_x, dim_y, dim_z] = dims.map(|d| d as usize);
        let cell_count = dim_x * dim_y * dim_z;
        let for_each_cell = |range: CellRange, visit: &mut dyn FnMut(usize)| {
            let [(ax, bx), (ay, by), (az, bz)] = range;
            for ix in ax..=bx {
                for iy in ay..=by {
                    let row = (ix * dim_y + iy) * dim_z;
                    for iz in az..=bz {
                        visit(row + iz);
                    }
                }
            }
        };

        self.offsets.clear();
        self.offsets.resize(cell_count + 1, 0);
        for &i in indices {
            if let Some(range) = range_of(i) {
                for_each_cell(range, &mut |c| self.offsets[c + 1] += 1);
            }
        }
        for c in 0..cell_count {
            self.offsets[c + 1] += self.offsets[c];
        }
        self.items.resize(self.offsets[cell_count] as usize, 0);
        cursor.clear();
        cursor.extend_from_slice(&self.offsets[..cell_count]);
        for &i in indices {
            if let Some(range) = range_of(i) {
                for_each_cell(range, &mut |c| {
                    self.items[cursor[c] as usize] = i as u32;
                    cursor[c] += 1;
                });
            }
        }
    }

    #[inline]
    fn at(&self, cell: usize) -> &[u32] {
        if self.offsets.is_empty() {
            return &[];
        }
        unsafe {
            let start = *self.offsets.get_unchecked(cell) as usize;
            let end = *self.offsets.get_unchecked(cell + 1) as usize;
            self.items.get_unchecked(start..end)
        }
    }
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
    pub pos_cells: Cells,
    pub near_cells: Cells,
    pub neg_cells: Cells,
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
            pos_cells: Cells::new(),
            near_cells: Cells::new(),
            neg_cells: Cells::new(),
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
            self.pos_cells.clear();
            self.near_cells.clear();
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

        self.gmin_x = lo_x;
        self.gmin_y = lo_y;
        self.gmin_z = lo_z;
        self.gdim_x = gdim_x;
        self.gdim_y = gdim_y;
        self.gdim_z = gdim_z;
        self.gdim_yz = gdim_yz;
        self.inv_cs = inv_cs;

        let dims = [gdim_x, gdim_y, gdim_z];
        let origin = [lo_x, lo_y, lo_z];
        let cell_of = |v: f32, axis: usize| ((v - origin[axis]) * inv_cs).floor() as i32;
        let clamped = |b: [f32; 6], pad: f32| -> CellRange {
            std::array::from_fn(|axis| {
                let last = dims[axis] - 1;
                let first = cell_of(b[axis] - pad, axis).clamp(0, last);
                let end = cell_of(b[axis + 3] + pad, axis).clamp(0, last);
                (first as usize, end as usize)
            })
        };
        let everywhere = dims.map(|d| (0, d as usize - 1));
        let separate_always = self.separate_always;
        let positive_range = |pi: usize, tight: bool| {
            let p = &scene.prims[pi];
            if p.br > INFINITE_SOLID_RADIUS {
                return (!separate_always).then_some(everywhere);
            }
            let b = if tight { near_box(p) } else { prim_box(p) };
            Some(clamped(b, p.k + MARG))
        };
        self.pos_cells.fill(dims, &mut self.cursor, &self.pos_indices, |pi| positive_range(pi, false));
        self.near_cells.fill(dims, &mut self.cursor, &self.pos_indices, |pi| positive_range(pi, true));

        let is_local = |p: &Prim| p.br.is_finite() && p.br <= INFINITE_SOLID_RADIUS;
        self.neg_always.extend(self.neg_indices.iter().copied().filter(|&ni| !is_local(&scene.prims[ni])));
        self.neg_cells.fill(dims, &mut self.cursor, &self.neg_indices, |ni| {
            let p = &scene.prims[ni];
            if !is_local(p) {
                return None;
            }
            let e = NEG_MARG + p.k.max(0.0);
            let b = prim_box(p);
            let outside = (0..3).any(|axis| cell_of(b[axis + 3] + e, axis) < 0 || cell_of(b[axis] - e, axis) >= dims[axis]);
            (!outside).then(|| clamped(b, e))
        });
    }

    #[inline]
    pub fn field(&self, scene: &Scene, noise: &BuilderNoise, x: f32, y: f32, z: f32) -> FieldHit {
        self.sample(&self.pos_cells, scene, noise, x, y, z)
    }

    #[inline]
    fn sample(&self, positives: &Cells, scene: &Scene, noise: &BuilderNoise, x: f32, y: f32, z: f32) -> FieldHit {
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
        let has_list = if in_grid {
            let list = positives.at(cell_idx);
            if !list.is_empty() {
                for &pi in list {
                    let pi = pi as usize;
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
                        let d2 = box_distance_squared(&a, x, y, z);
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
                    if p.exceeds(x, y, z, skip_limit(gd, d, gk)) {
                        if gk > 0.0 && gd < INFINITE_SOLID_RADIUS {
                            second_d = d;
                        }
                        continue;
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
                if p.exceeds(x, y, z, skip_limit(gd, d, gk)) {
                    if gk > 0.0 && gd < INFINITE_SOLID_RADIUS {
                        second_d = d;
                    }
                    continue;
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
                    for &ni in self.neg_cells.at(cell_idx) {
                        let ni = ni as usize;
                        let p = unsafe { scene.prims.get_unchecked(ni) };
                        let dx = x - p.bc[0];
                        let dy = y - p.bc[1];
                        let dz = z - p.bc[2];
                        let m = p.br + NEG_MARG;
                        if dx * dx + dy * dy + dz * dz > m * m {
                            continue;
                        }
                        if p.exceeds(x, y, z, GRAD_ISOLATION_MARGIN - d) {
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
                for &ni in &self.neg_always {
                    let p = unsafe { scene.prims.get_unchecked(ni) };
                    if p.exceeds(x, y, z, GRAD_ISOLATION_MARGIN - d) {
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
                    if p.exceeds(x, y, z, GRAD_ISOLATION_MARGIN - d) {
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
        self.sample(&self.near_cells, scene, noise, x, y, z).d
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

// A prim above MARG plus its blend in a whole cell cannot change a distance there.
#[inline]
fn near_box(p: &Prim) -> [f32; 6] {
    let loose = prim_box(p);
    let Some(bound) = p.bound.filter(|_| !p.has_aabb) else {
        return loose;
    };
    let reach = (MARG + 2.0 * p.k + GRAD_ISOLATION_MARGIN + bound.sag) / bound.slope - (p.k + MARG);
    let tight = bound.aabb;
    std::array::from_fn(|i| if i < 3 { loose[i].max(tight[i] - reach) } else { loose[i].min(tight[i] + reach) })
}

#[inline]
fn skip_limit(group_distance: f32, best_distance: f32, blend: f32) -> f32 {
    let reachable = if blend > 0.0 { group_distance + blend } else { group_distance.min(best_distance).min(MARG) };
    reachable + GRAD_ISOLATION_MARGIN
}

#[inline]
fn prim_box(p: &Prim) -> [f32; 6] {
    if p.has_aabb {
        p.aabb
    } else {
        let [x, y, z] = p.bc;
        [x - p.br, y - p.br, z - p.br, x + p.br, y + p.br, z + p.br]
    }
}
