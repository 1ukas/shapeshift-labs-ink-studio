use crate::schema;

const TWO_TOUCH: f32 = 2.0 * schema::CLAIM_TOUCH;
const INV_DAB_CELL: f32 = 1.0 / schema::CLAIM_DAB_CELL;
const INV_CELL: f32 = 1.0 / schema::CLAIM_CLAIM_CELL;
const DAB_STRIDE: usize = 7;
const INITIAL_DAB_CAPACITY: usize = 1024;
const MIN_HASH_BITS: u32 = 4;
const MAX_HASH_BITS: u32 = 24;
const MAX_GRID_CELLS: i64 = 262_144;

#[inline]
fn cell_hash(ix: i32, iy: i32, iz: i32) -> usize {
    (ix.wrapping_mul(schema::CLAIM_HASH_PRIME_X)
        ^ iy.wrapping_mul(schema::CLAIM_HASH_PRIME_Y)
        ^ iz.wrapping_mul(schema::CLAIM_HASH_PRIME_Z)) as usize
}

pub struct DabTable {
    head: Vec<i32>,
    key_x: Vec<i32>,
    key_y: Vec<i32>,
    key_z: Vec<i32>,
    table_size: usize,
    mask: usize,
    occupied: usize,
    data: Vec<f32>,
    next: Vec<i32>,
    count: usize,
    max_reach: f32,
}

impl DabTable {
    pub const fn new() -> Self {
        Self {
            head: Vec::new(),
            key_x: Vec::new(),
            key_y: Vec::new(),
            key_z: Vec::new(),
            table_size: 0,
            mask: 0,
            occupied: 0,
            data: Vec::new(),
            next: Vec::new(),
            count: 0,
            max_reach: 0.0,
        }
    }

    pub fn reset(&mut self, hash_bits: u32) {
        let bits = hash_bits.clamp(MIN_HASH_BITS, MAX_HASH_BITS);
        let size = 1usize << bits;
        if self.head.len() < size {
            self.head.resize(size, -1);
            self.key_x.resize(size, 0);
            self.key_y.resize(size, 0);
            self.key_z.resize(size, 0);
        }
        self.head[..size].fill(-1);
        self.table_size = size;
        self.mask = size - 1;
        self.occupied = 0;
        if self.next.is_empty() {
            self.data.resize(INITIAL_DAB_CAPACITY * DAB_STRIDE, 0.0);
            self.next.resize(INITIAL_DAB_CAPACITY, -1);
        }
        self.count = 0;
        self.max_reach = 0.0;
    }

    fn grow_pool(&mut self) {
        let next_cap = (self.next.len() * 2).max(INITIAL_DAB_CAPACITY);
        self.data.resize(next_cap * DAB_STRIDE, 0.0);
        self.next.resize(next_cap, -1);
    }

    fn grow_table(&mut self) {
        let old_size = self.table_size;
        let next_size = old_size * 2;
        let next_mask = next_size - 1;
        let mut next_head = vec![-1i32; next_size];
        let mut next_key_x = vec![0i32; next_size];
        let mut next_key_y = vec![0i32; next_size];
        let mut next_key_z = vec![0i32; next_size];

        for i in 0..old_size {
            let h = self.head[i];
            if h == -1 {
                continue;
            }
            let ix = self.key_x[i];
            let iy = self.key_y[i];
            let iz = self.key_z[i];
            let mut slot = cell_hash(ix, iy, iz) & next_mask;
            while next_head[slot] != -1 {
                slot = (slot + 1) & next_mask;
            }
            next_head[slot] = h;
            next_key_x[slot] = ix;
            next_key_y[slot] = iy;
            next_key_z[slot] = iz;
        }

        self.head = next_head;
        self.key_x = next_key_x;
        self.key_y = next_key_y;
        self.key_z = next_key_z;
        self.table_size = next_size;
        self.mask = next_mask;
    }

    #[inline]
    fn find_head(&self, ix: i32, iy: i32, iz: i32) -> i32 {
        let mut slot = cell_hash(ix, iy, iz) & self.mask;
        loop {
            // Load factor stays below 0.5 so an empty -1 slot always terminates the probe.
            let h = unsafe { *self.head.get_unchecked(slot) };
            if h == -1 {
                return -1;
            }
            unsafe {
                if *self.key_x.get_unchecked(slot) == ix
                    && *self.key_y.get_unchecked(slot) == iy
                    && *self.key_z.get_unchecked(slot) == iz
                {
                    return h;
                }
            }
            slot = (slot + 1) & self.mask;
        }
    }

    #[inline]
    fn check_bucket(&self, mut idx: i32, x: f32, y: f32, z: f32, nx: f32, ny: f32, nz: f32) -> bool {
        while idx != -1 {
            let i = idx as usize;
            let off = i * DAB_STRIDE;
            unsafe {
                let dnx = *self.data.get_unchecked(off + 3);
                let dny = *self.data.get_unchecked(off + 4);
                let dnz = *self.data.get_unchecked(off + 5);
                if dnx * nx + dny * ny + dnz * nz >= schema::CLAIM_DAB_NORMAL_DOT {
                    let dx = x - *self.data.get_unchecked(off);
                    let dy = y - *self.data.get_unchecked(off + 1);
                    let dz = z - *self.data.get_unchecked(off + 2);
                    let along = dx * nx + dy * ny + dz * nz;
                    if along.abs() < TWO_TOUCH {
                        let tangent_sq = dx * dx + dy * dy + dz * dz - along * along;
                        if tangent_sq < *self.data.get_unchecked(off + 6) {
                            return true;
                        }
                    }
                }
                idx = *self.next.get_unchecked(i);
            }
        }
        false
    }

    pub fn add(&mut self, x: f32, y: f32, z: f32, nx: f32, ny: f32, nz: f32, spacing: f32) {
        if self.table_size == 0 {
            self.reset(12);
        }
        if self.count == self.next.len() {
            self.grow_pool();
        }
        let idx = self.count;
        self.count += 1;
        let off = idx * DAB_STRIDE;
        let reach = schema::CLAIM_DAB_REACH_FACTOR * spacing;
        if reach > self.max_reach {
            self.max_reach = reach;
        }
        self.data[off] = x;
        self.data[off + 1] = y;
        self.data[off + 2] = z;
        self.data[off + 3] = nx;
        self.data[off + 4] = ny;
        self.data[off + 5] = nz;
        self.data[off + 6] = reach * reach;

        let ix = (x * INV_DAB_CELL).floor() as i32;
        let iy = (y * INV_DAB_CELL).floor() as i32;
        let iz = (z * INV_DAB_CELL).floor() as i32;
        if self.occupied * 2 >= self.table_size {
            self.grow_table();
        }

        let mut slot = cell_hash(ix, iy, iz) & self.mask;
        loop {
            let h = unsafe { *self.head.get_unchecked(slot) };
            if h == -1 {
                self.key_x[slot] = ix;
                self.key_y[slot] = iy;
                self.key_z[slot] = iz;
                self.next[idx] = -1;
                self.head[slot] = idx as i32;
                self.occupied += 1;
                return;
            }
            if self.key_x[slot] == ix && self.key_y[slot] == iy && self.key_z[slot] == iz {
                self.next[idx] = h;
                self.head[slot] = idx as i32;
                return;
            }
            slot = (slot + 1) & self.mask;
        }
    }

    pub fn covers(&self, x: f32, y: f32, z: f32, nx: f32, ny: f32, nz: f32) -> bool {
        if self.count == 0 {
            return false;
        }
        let fx_raw = x * INV_DAB_CELL;
        let fy_raw = y * INV_DAB_CELL;
        let fz_raw = z * INV_DAB_CELL;
        let ci = fx_raw.floor() as i32;
        let cj = fy_raw.floor() as i32;
        let ck = fz_raw.floor() as i32;

        let center = self.find_head(ci, cj, ck);
        if center != -1 && self.check_bucket(center, x, y, z, nx, ny, nz) {
            return true;
        }

        let pad = ((self.max_reach + TWO_TOUCH) * INV_DAB_CELL).min(1.0);
        let fx = fx_raw - ci as f32;
        let fy = fy_raw - cj as f32;
        let fz = fz_raw - ck as f32;
        let a0 = if fx < pad { -1 } else { 0 };
        let a1 = if fx > 1.0 - pad { 1 } else { 0 };
        let b0 = if fy < pad { -1 } else { 0 };
        let b1 = if fy > 1.0 - pad { 1 } else { 0 };
        let c0 = if fz < pad { -1 } else { 0 };
        let c1 = if fz > 1.0 - pad { 1 } else { 0 };

        for a in a0..=a1 {
            let ix = ci + a;
            for b in b0..=b1 {
                let iy = cj + b;
                for c in c0..=c1 {
                    if a == 0 && b == 0 && c == 0 {
                        continue;
                    }
                    let h = self.find_head(ix, iy, ck + c);
                    if h != -1 && self.check_bucket(h, x, y, z, nx, ny, nz) {
                        return true;
                    }
                }
            }
        }
        false
    }
}

pub struct LayerGrid {
    layer_count: usize,
    lo_x: Vec<f32>,
    lo_y: Vec<f32>,
    lo_z: Vec<f32>,
    hi_x: Vec<f32>,
    hi_y: Vec<f32>,
    hi_z: Vec<f32>,
    is_global: Vec<u8>,
    has_positive: Vec<u8>,
    everywhere: Vec<u32>,
    oversized: Vec<u32>,
    grid_lo_x: i32,
    grid_lo_y: i32,
    grid_lo_z: i32,
    sz_x: i32,
    sz_y: i32,
    sz_z: i32,
    cell_count: usize,
    cell_offsets: Vec<u32>,
    cell_cursor: Vec<u32>,
    cell_layers: Vec<u32>,
    out_candidates: Vec<u32>,
}

impl LayerGrid {
    pub const fn new() -> Self {
        Self {
            layer_count: 0,
            lo_x: Vec::new(),
            lo_y: Vec::new(),
            lo_z: Vec::new(),
            hi_x: Vec::new(),
            hi_y: Vec::new(),
            hi_z: Vec::new(),
            is_global: Vec::new(),
            has_positive: Vec::new(),
            everywhere: Vec::new(),
            oversized: Vec::new(),
            grid_lo_x: 0,
            grid_lo_y: 0,
            grid_lo_z: 0,
            sz_x: 0,
            sz_y: 0,
            sz_z: 0,
            cell_count: 0,
            cell_offsets: Vec::new(),
            cell_cursor: Vec::new(),
            cell_layers: Vec::new(),
            out_candidates: Vec::new(),
        }
    }

    pub fn reset_layers(&mut self, count: usize) {
        self.layer_count = count;
        if self.lo_x.len() < count {
            self.lo_x.resize(count, 0.0);
            self.lo_y.resize(count, 0.0);
            self.lo_z.resize(count, 0.0);
            self.hi_x.resize(count, 0.0);
            self.hi_y.resize(count, 0.0);
            self.hi_z.resize(count, 0.0);
            self.is_global.resize(count, 0);
            self.has_positive.resize(count, 0);
            self.out_candidates.resize(count, 0);
        }
        self.is_global[..count].fill(0);
        self.has_positive[..count].fill(0);
        self.everywhere.clear();
        self.oversized.clear();
        self.cell_count = 0;
        self.sz_x = 0;
        self.sz_y = 0;
        self.sz_z = 0;
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_layer(
        &mut self,
        idx: usize,
        lo_x: f32,
        lo_y: f32,
        lo_z: f32,
        hi_x: f32,
        hi_y: f32,
        hi_z: f32,
        is_global: bool,
        has_positive: bool,
    ) {
        if idx >= self.layer_count {
            return;
        }
        self.lo_x[idx] = lo_x;
        self.lo_y[idx] = lo_y;
        self.lo_z[idx] = lo_z;
        self.hi_x[idx] = hi_x;
        self.hi_y[idx] = hi_y;
        self.hi_z[idx] = hi_z;
        self.is_global[idx] = is_global as u8;
        self.has_positive[idx] = has_positive as u8;
    }

    #[inline]
    fn is_finite_layer(&self, i: usize) -> bool {
        self.is_global[i] == 0
            && self.has_positive[i] != 0
            && self.lo_x[i].is_finite()
            && self.lo_y[i].is_finite()
            && self.lo_z[i].is_finite()
            && self.hi_x[i].is_finite()
            && self.hi_y[i].is_finite()
            && self.hi_z[i].is_finite()
            && self.lo_x[i] <= self.hi_x[i]
            && self.lo_y[i] <= self.hi_y[i]
            && self.lo_z[i] <= self.hi_z[i]
    }

    #[inline]
    fn cell_span(&self, i: usize) -> (usize, usize, usize, usize, usize, usize) {
        let max_x = self.sz_x - 1;
        let max_y = self.sz_y - 1;
        let max_z = self.sz_z - 1;
        let ix0 = ((self.lo_x[i] * INV_CELL).floor() as i32 - self.grid_lo_x).clamp(0, max_x) as usize;
        let iy0 = ((self.lo_y[i] * INV_CELL).floor() as i32 - self.grid_lo_y).clamp(0, max_y) as usize;
        let iz0 = ((self.lo_z[i] * INV_CELL).floor() as i32 - self.grid_lo_z).clamp(0, max_z) as usize;
        let ix1 = ((self.hi_x[i] * INV_CELL).floor() as i32 - self.grid_lo_x).clamp(0, max_x) as usize;
        let iy1 = ((self.hi_y[i] * INV_CELL).floor() as i32 - self.grid_lo_y).clamp(0, max_y) as usize;
        let iz1 = ((self.hi_z[i] * INV_CELL).floor() as i32 - self.grid_lo_z).clamp(0, max_z) as usize;
        (ix0, ix1, iy0, iy1, iz0, iz1)
    }

    #[inline]
    fn is_oversized(&self, i: usize) -> bool {
        let sx = (self.hi_x[i] * INV_CELL).floor() as i64 - (self.lo_x[i] * INV_CELL).floor() as i64 + 1;
        let sy = (self.hi_y[i] * INV_CELL).floor() as i64 - (self.lo_y[i] * INV_CELL).floor() as i64 + 1;
        let sz = (self.hi_z[i] * INV_CELL).floor() as i64 - (self.lo_z[i] * INV_CELL).floor() as i64 + 1;
        sx.saturating_mul(sy).saturating_mul(sz) > 16384
    }

    pub fn build_grid(&mut self) {
        self.everywhere.clear();
        self.oversized.clear();
        let mut min_x = f32::INFINITY;
        let mut min_y = f32::INFINITY;
        let mut min_z = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut max_y = f32::NEG_INFINITY;
        let mut max_z = f32::NEG_INFINITY;
        let mut finite_count = 0usize;

        for i in 0..self.layer_count {
            if self.is_global[i] != 0 {
                self.everywhere.push(i as u32);
                continue;
            }
            if !self.is_finite_layer(i) {
                continue;
            }
            if self.is_oversized(i) {
                self.oversized.push(i as u32);
                continue;
            }
            finite_count += 1;
            if self.lo_x[i] < min_x { min_x = self.lo_x[i]; }
            if self.lo_y[i] < min_y { min_y = self.lo_y[i]; }
            if self.lo_z[i] < min_z { min_z = self.lo_z[i]; }
            if self.hi_x[i] > max_x { max_x = self.hi_x[i]; }
            if self.hi_y[i] > max_y { max_y = self.hi_y[i]; }
            if self.hi_z[i] > max_z { max_z = self.hi_z[i]; }
        }

        if finite_count == 0 {
            self.cell_count = 0;
            return;
        }

        let grid_lo_x = (min_x * INV_CELL).floor() as i32;
        let grid_lo_y = (min_y * INV_CELL).floor() as i32;
        let grid_lo_z = (min_z * INV_CELL).floor() as i32;
        let sz_x = (max_x * INV_CELL).floor() as i32 - grid_lo_x + 1;
        let sz_y = (max_y * INV_CELL).floor() as i32 - grid_lo_y + 1;
        let sz_z = (max_z * INV_CELL).floor() as i32 - grid_lo_z + 1;
        let total_cells_i64 = (sz_x as i64)
            .saturating_mul(sz_y as i64)
            .saturating_mul(sz_z as i64);
        if sz_x <= 0 || sz_y <= 0 || sz_z <= 0 || total_cells_i64 > MAX_GRID_CELLS {
            for i in 0..self.layer_count {
                if self.is_finite_layer(i) && !self.is_oversized(i) {
                    self.oversized.push(i as u32);
                }
            }
            self.cell_count = 0;
            return;
        }
        let total_cells = total_cells_i64 as usize;

        self.grid_lo_x = grid_lo_x;
        self.grid_lo_y = grid_lo_y;
        self.grid_lo_z = grid_lo_z;
        self.sz_x = sz_x;
        self.sz_y = sz_y;
        self.sz_z = sz_z;
        self.cell_count = total_cells;

        let offsets_len = total_cells + 1;
        if self.cell_offsets.len() < offsets_len {
            self.cell_offsets.resize(offsets_len, 0);
        }
        self.cell_offsets[..offsets_len].fill(0);

        let sy = sz_y as usize;
        let sz = sz_z as usize;
        for i in 0..self.layer_count {
            if !self.is_finite_layer(i) || self.is_oversized(i) {
                continue;
            }
            let (ix0, ix1, iy0, iy1, iz0, iz1) = self.cell_span(i);
            for ix in ix0..=ix1 {
                let i_base = ix * sy;
                for iy in iy0..=iy1 {
                    let j_base = (i_base + iy) * sz;
                    for iz in iz0..=iz1 {
                        self.cell_offsets[j_base + iz + 1] += 1;
                    }
                }
            }
        }

        for c in 0..total_cells {
            self.cell_offsets[c + 1] += self.cell_offsets[c];
        }

        let total_entries = self.cell_offsets[total_cells] as usize;
        if self.cell_layers.len() < total_entries {
            self.cell_layers.resize(total_entries, 0);
        }
        if self.cell_cursor.len() < total_cells {
            self.cell_cursor.resize(total_cells, 0);
        }
        self.cell_cursor[..total_cells].copy_from_slice(&self.cell_offsets[..total_cells]);

        for i in 0..self.layer_count {
            if !self.is_finite_layer(i) || self.is_oversized(i) {
                continue;
            }
            let idx = i as u32;
            let (ix0, ix1, iy0, iy1, iz0, iz1) = self.cell_span(i);
            for ix in ix0..=ix1 {
                let i_base = ix * sy;
                for iy in iy0..=iy1 {
                    let j_base = (i_base + iy) * sz;
                    for iz in iz0..=iz1 {
                        let cell = j_base + iz;
                        let pos = self.cell_cursor[cell] as usize;
                        self.cell_cursor[cell] = (pos + 1) as u32;
                        self.cell_layers[pos] = idx;
                    }
                }
            }
        }
    }

    pub fn query_candidates(&mut self, x: f32, y: f32, z: f32) -> usize {
        let mut out_len = self.everywhere.len();
        if out_len > 0 {
            self.out_candidates[..out_len].copy_from_slice(&self.everywhere);
        }
        for &idx in &self.oversized {
            let i = idx as usize;
            unsafe {
                if x >= *self.lo_x.get_unchecked(i)
                    && x <= *self.hi_x.get_unchecked(i)
                    && y >= *self.lo_y.get_unchecked(i)
                    && y <= *self.hi_y.get_unchecked(i)
                    && z >= *self.lo_z.get_unchecked(i)
                    && z <= *self.hi_z.get_unchecked(i)
                {
                    *self.out_candidates.get_unchecked_mut(out_len) = idx;
                    out_len += 1;
                }
            }
        }
        if self.cell_count == 0 {
            return out_len;
        }
        let ix = (x * INV_CELL).floor() as i32 - self.grid_lo_x;
        let iy = (y * INV_CELL).floor() as i32 - self.grid_lo_y;
        let iz = (z * INV_CELL).floor() as i32 - self.grid_lo_z;
        if ix < 0 || iy < 0 || iz < 0 || ix >= self.sz_x || iy >= self.sz_y || iz >= self.sz_z {
            return out_len;
        }
        let cell = ((ix * self.sz_y + iy) * self.sz_z + iz) as usize;
        let start = unsafe { *self.cell_offsets.get_unchecked(cell) } as usize;
        let end = unsafe { *self.cell_offsets.get_unchecked(cell + 1) } as usize;
        for pos in start..end {
            let idx = unsafe { *self.cell_layers.get_unchecked(pos) };
            let i = idx as usize;
            unsafe {
                if x >= *self.lo_x.get_unchecked(i)
                    && x <= *self.hi_x.get_unchecked(i)
                    && y >= *self.lo_y.get_unchecked(i)
                    && y <= *self.hi_y.get_unchecked(i)
                    && z >= *self.lo_z.get_unchecked(i)
                    && z <= *self.hi_z.get_unchecked(i)
                {
                    *self.out_candidates.get_unchecked_mut(out_len) = idx;
                    out_len += 1;
                }
            }
        }
        out_len
    }

    pub fn candidates_ptr(&self) -> *const u32 {
        self.out_candidates.as_ptr()
    }

    #[inline]
    pub fn candidates_slice(&self, count: usize) -> &[u32] {
        &self.out_candidates[..count]
    }
}

pub struct ClaimsState {
    pub dabs: DabTable,
    pub layers: LayerGrid,
}

impl ClaimsState {
    pub const fn new() -> Self {
        Self {
            dabs: DabTable::new(),
            layers: LayerGrid::new(),
        }
    }

    pub fn reset(&mut self, hash_bits: u32, layer_count: usize) {
        self.dabs.reset(hash_bits);
        self.layers.reset_layers(layer_count);
    }

    pub fn check_point(&mut self, x: f32, y: f32, z: f32, nx: f32, ny: f32, nz: f32) -> i32 {
        if self.dabs.covers(x, y, z, nx, ny, nz) {
            return -1;
        }
        self.layers.query_candidates(x, y, z) as i32
    }
}
