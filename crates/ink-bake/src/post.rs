use crate::arena::Arena;
use crate::record::{decode_alpha, decode_basis, decode_cov, decode_scales, jacobi_eigen3, pack_record};
use crate::schema;

const MORTON_BITS: f64 = 1024.0;
const MORTON_MASK: u32 = 1023;
const RADIX_BITS: u32 = 10;
const RADIX_SIZE: usize = 1 << RADIX_BITS;
const RADIX_MASK: u32 = (RADIX_SIZE - 1) as u32;
const SPLAT_WORDS: usize = schema::SPLAT_WORDS;
const OWNER_HASH_PRIME: u32 = 2_654_435_761;
const MIN_FOOTPRINT: f64 = 1e-12;
const MAX_ALPHA: f64 = 0.99;
const FACING_STEPS: f32 = 2.0;
const FACING_BITS: u32 = 10;
const LIKE_A_SQUARE: f64 = 0.04;
const PAGE_SPLATS: usize = 512;
const CHUNK_SPLATS: usize = 64;
const CHUNKS_PER_PAGE: usize = PAGE_SPLATS / CHUNK_SPLATS;
pub const PAGE_BOUNDS_FIELDS: usize = 18;
const PAGE_BOX: usize = 9;
const PAGE_SIGMA: usize = 15;
const PAGE_KINDS: usize = 8;

pub struct LevelRecord {
    pub voxel_bits: u32,
    pub count: usize,
    pub data_off: usize,
    pub owners_off: usize,
    pub bounds_off: usize,
    pub bounds_len: usize,
}

#[inline]
pub fn compute_page_bounds_into(data: &[u32], count: usize, out: &mut Vec<f64>) -> (usize, usize) {
    let start = out.len();
    if count == 0 {
        return (start, 0);
    }
    let pages = count.div_ceil(PAGE_SPLATS);
    let chunks = count.div_ceil(CHUNK_SPLATS);
    out.resize(start + pages * PAGE_BOUNDS_FIELDS, 0.0);
    let mut cb = [[0.0f64; 13]; CHUNKS_PER_PAGE];
    for page in 0..pages {
        let first_chunk = page * CHUNKS_PER_PAGE;
        let last_chunk = (first_chunk + CHUNKS_PER_PAGE).min(chunks);
        let chunk_count = last_chunk - first_chunk;
        for ci in 0..chunk_count {
            let chunk = first_chunk + ci;
            let c_start = chunk * CHUNK_SPLATS;
            let c_end = (c_start + CHUNK_SPLATS).min(count);
            let mut lx = f64::INFINITY;
            let mut ly = f64::INFINITY;
            let mut lz = f64::INFINITY;
            let mut hx = f64::NEG_INFINITY;
            let mut hy = f64::NEG_INFINITY;
            let mut hz = f64::NEG_INFINITY;
            let mut xx = 0.0f64;
            let mut yy = 0.0f64;
            let mut zz = 0.0f64;
            let mut trace = 0.0f64;
            let mut live = false;
            let mut trans = 0.0f64;
            let mut opaque = 0.0f64;
            for i in c_start..c_end {
                let o = i * SPLAT_WORDS;
                let w6 = data[o + 6];
                let w7 = data[o + 7];
                let alpha = decode_alpha(w6, w7) as f64;
                if !(alpha > 0.0) {
                    continue;
                }
                let s = decode_scales(data[o + 4], data[o + 5]);
                let div = if is_tile(w7) { 3.0 } else { 1.0 };
                let s0 = (s[0] as f64) * (s[0] as f64) / div;
                let s1 = (s[1] as f64) * (s[1] as f64) / div;
                let s2 = (s[2] as f64) * (s[2] as f64) / div;
                let t = s0 + s1 + s2;
                let (u, v, n) = decode_basis(data[o + 3], data[o + 4]);
                let cxx = s0 * (u[0] as f64).powi(2) + s1 * (v[0] as f64).powi(2) + s2 * (n[0] as f64).powi(2);
                let cyy = s0 * (u[1] as f64).powi(2) + s1 * (v[1] as f64).powi(2) + s2 * (n[1] as f64).powi(2);
                let czz = s0 * (u[2] as f64).powi(2) + s1 * (v[2] as f64).powi(2) + s2 * (n[2] as f64).powi(2);
                let alpha_blend = (w7 & schema::REC_OPACITY_MASK) < schema::REC_OPACITY_MASK;
                live = true;
                if alpha < 1.0 || alpha_blend {
                    trans = 1.0;
                } else {
                    opaque = 1.0;
                }
                let x = f32::from_bits(data[o]) as f64;
                let y = f32::from_bits(data[o + 1]) as f64;
                let z = f32::from_bits(data[o + 2]) as f64;
                if x < lx { lx = x; }
                if x > hx { hx = x; }
                if y < ly { ly = y; }
                if y > hy { hy = y; }
                if z < lz { lz = z; }
                if z > hz { hz = z; }
                if cxx > xx { xx = cxx; }
                if cyy > yy { yy = cyy; }
                if czz > zz { zz = czz; }
                if t > trace { trace = t; }
            }
            if !live {
                cb[ci] = [0.0; 13];
                cb[ci][4] = -1.0;
            } else {
                let ex = (hx - lx) * 0.5;
                let ey = (hy - ly) * 0.5;
                let ez = (hz - lz) * 0.5;
                cb[ci] = [
                    (lx + hx) * 0.5,
                    (ly + hy) * 0.5,
                    (lz + hz) * 0.5,
                    ((hx - lx).powi(2) + (hy - ly).powi(2) + (hz - lz).powi(2)).sqrt() * 0.5,
                    trace.sqrt(),
                    trans,
                    opaque,
                    ex,
                    ey,
                    ez,
                    xx.sqrt(),
                    yy.sqrt(),
                    zz.sqrt(),
                ];
            }
        }
        let p = start + page * PAGE_BOUNDS_FIELDS;
        let mut lx = f64::INFINITY;
        let mut ly = f64::INFINITY;
        let mut lz = f64::INFINITY;
        let mut hx = f64::NEG_INFINITY;
        let mut hy = f64::NEG_INFINITY;
        let mut hz = f64::NEG_INFINITY;
        let mut half = 0.0f64;
        let mut trace = -1.0f64;
        let mut has_trans = 0u32;
        let mut has_opaque = 0u32;
        let mut all_live_opaque = 1u32;
        for ci in 0..chunk_count {
            let b = &cb[ci];
            if b[4] < 0.0 {
                all_live_opaque = 0;
                continue;
            }
            if b[5] != 0.0 { has_trans = 1; }
            if b[6] != 0.0 { has_opaque = 1; } else { all_live_opaque = 0; }
            if b[0] < lx { lx = b[0]; }
            if b[0] > hx { hx = b[0]; }
            if b[1] < ly { ly = b[1]; }
            if b[1] > hy { hy = b[1]; }
            if b[2] < lz { lz = b[2]; }
            if b[2] > hz { hz = b[2]; }
            if b[3] > half { half = b[3]; }
            if b[4] > trace { trace = b[4]; }
        }
        out[p + 7] = trace;
        out[p + PAGE_KINDS] = (has_trans | (has_opaque << 1) | (all_live_opaque << 2)) as f64;
        if trace < 0.0 {
            continue;
        }
        for axis in 0..3 {
            let mut lo = f64::INFINITY;
            let mut hi = f64::NEG_INFINITY;
            let mut sigma = 0.0f64;
            for ci in 0..chunk_count {
                let b = &cb[ci];
                if b[4] < 0.0 { continue; }
                lo = lo.min(b[axis] - b[7 + axis]);
                hi = hi.max(b[axis] + b[7 + axis]);
                sigma = sigma.max(b[10 + axis]);
            }
            out[p + PAGE_BOX + axis] = lo;
            out[p + PAGE_BOX + 3 + axis] = hi;
            out[p + PAGE_SIGMA + axis] = sigma;
        }
        let max_abs = (-lx).max(hx).max(-ly).max(hy).max(-lz).max(hz).max(half);
        let pad = 1e-6 * (1.0 + max_abs);
        out[p] = lx;
        out[p + 1] = ly;
        out[p + 2] = lz;
        out[p + 3] = hx;
        out[p + 4] = hy;
        out[p + 5] = hz;
        out[p + 6] = half + pad;
    }
    (start, pages * PAGE_BOUNDS_FIELDS)
}

pub struct PostScratch {
    radix_counts: [u32; RADIX_SIZE],
    keys: Vec<u32>,
    order_a: Vec<u32>,
    order_b: Vec<u32>,
    perm_u32: Vec<u32>,
    slots: Vec<i32>,
    g_ix: Vec<i32>,
    g_iy: Vec<i32>,
    g_iz: Vec<i32>,
    g_owner: Vec<u32>,
    g_facing: Vec<u32>,
    g_first: Vec<usize>,
    g_rep: Vec<usize>,
    g_weight: Vec<f64>,
    g_sum_x: Vec<f64>,
    g_sum_y: Vec<f64>,
    g_sum_z: Vec<f64>,
    g_nx: Vec<f64>,
    g_ny: Vec<f64>,
    g_nz: Vec<f64>,
    g_has_n: Vec<bool>,
    g_thick: Vec<f64>,
    g_c0: Vec<f64>,
    g_c1: Vec<f64>,
    g_c2: Vec<f64>,
    g_c3: Vec<f64>,
    g_c4: Vec<f64>,
    g_c5: Vec<f64>,
}

impl PostScratch {
    pub const fn new() -> Self {
        Self {
            radix_counts: [0; RADIX_SIZE],
            keys: Vec::new(),
            order_a: Vec::new(),
            order_b: Vec::new(),
            perm_u32: Vec::new(),
            slots: Vec::new(),
            g_ix: Vec::new(),
            g_iy: Vec::new(),
            g_iz: Vec::new(),
            g_owner: Vec::new(),
            g_facing: Vec::new(),
            g_first: Vec::new(),
            g_rep: Vec::new(),
            g_weight: Vec::new(),
            g_sum_x: Vec::new(),
            g_sum_y: Vec::new(),
            g_sum_z: Vec::new(),
            g_nx: Vec::new(),
            g_ny: Vec::new(),
            g_nz: Vec::new(),
            g_has_n: Vec::new(),
            g_thick: Vec::new(),
            g_c0: Vec::new(),
            g_c1: Vec::new(),
            g_c2: Vec::new(),
            g_c3: Vec::new(),
            g_c4: Vec::new(),
            g_c5: Vec::new(),
        }
    }

    fn ensure_order(&mut self, rows: usize) {
        if self.keys.len() < rows {
            let cap = rows.max(self.keys.len() * 2);
            self.keys.resize(cap, 0);
            self.order_a.resize(cap, 0);
            self.order_b.resize(cap, 0);
        }
        let max_u32 = rows * SPLAT_WORDS;
        if self.perm_u32.len() < max_u32 {
            self.perm_u32.resize(max_u32, 0);
        }
    }

    fn ensure_coarsen(&mut self, n: usize, cap: usize) {
        if self.slots.len() < cap {
            self.slots.resize(cap, -1);
        }
        self.slots[..cap].fill(-1);
        if self.g_ix.len() < n {
            let next = n.max(self.g_ix.len() * 2);
            self.g_ix.resize(next, 0);
            self.g_iy.resize(next, 0);
            self.g_iz.resize(next, 0);
            self.g_owner.resize(next, 0);
            self.g_facing.resize(next, 0);
            self.g_first.resize(next, 0);
            self.g_rep.resize(next, 0);
            self.g_weight.resize(next, 0.0);
            self.g_sum_x.resize(next, 0.0);
            self.g_sum_y.resize(next, 0.0);
            self.g_sum_z.resize(next, 0.0);
            self.g_nx.resize(next, 0.0);
            self.g_ny.resize(next, 0.0);
            self.g_nz.resize(next, 0.0);
            self.g_has_n.resize(next, false);
            self.g_thick.resize(next, 0.0);
            self.g_c0.resize(next, 0.0);
            self.g_c1.resize(next, 0.0);
            self.g_c2.resize(next, 0.0);
            self.g_c3.resize(next, 0.0);
            self.g_c4.resize(next, 0.0);
            self.g_c5.resize(next, 0.0);
        }
    }
}

#[inline]
fn spread(b: u32) -> u32 {
    let mut v = b & MORTON_MASK;
    v = (v | (v << 16)) & 0x0300_00ff;
    v = (v | (v << 8)) & 0x0300_f00f;
    v = (v | (v << 4)) & 0x030c_30c3;
    (v | (v << 2)) & 0x0924_9249
}

fn radix_pass(counts: &mut [u32; RADIX_SIZE], keys: &[u32], src: &[u32], dst: &mut [u32], rows: usize, shift: u32) {
    counts.fill(0);
    for &idx in &src[..rows] {
        counts[((keys[idx as usize] >> shift) & RADIX_MASK) as usize] += 1;
    }
    let mut sum = 0u32;
    for c in counts.iter_mut() {
        let count = *c;
        *c = sum;
        sum += count;
    }
    for &idx in &src[..rows] {
        let bucket = ((keys[idx as usize] >> shift) & RADIX_MASK) as usize;
        let out_idx = counts[bucket] as usize;
        counts[bucket] += 1;
        dst[out_idx] = idx;
    }
}

fn permute_u32(arr: &mut [u32], scratch: &mut [u32], stride: usize, order: &[u32], rows: usize) {
    let len = rows * stride;
    scratch[..len].copy_from_slice(&arr[..len]);
    for to in 0..rows {
        let from = order[to] as usize * stride;
        let dst = to * stride;
        arr[dst..dst + stride].copy_from_slice(&scratch[from..from + stride]);
    }
}

pub fn order_spatially(
    data: &mut [u32],
    owners: &mut [u32],
    rows: usize,
    scratch: &mut PostScratch,
) {
    if rows <= 1 {
        return;
    }
    scratch.ensure_order(rows);

    let mut lo_x = f64::INFINITY;
    let mut lo_y = f64::INFINITY;
    let mut lo_z = f64::INFINITY;
    let mut hi_x = f64::NEG_INFINITY;
    let mut hi_y = f64::NEG_INFINITY;
    let mut hi_z = f64::NEG_INFINITY;

    for i in 0..rows {
        let off = i * SPLAT_WORDS;
        let x = f32::from_bits(data[off]) as f64;
        let y = f32::from_bits(data[off + 1]) as f64;
        let z = f32::from_bits(data[off + 2]) as f64;
        if x < lo_x { lo_x = x; }
        if x > hi_x { hi_x = x; }
        if y < lo_y { lo_y = y; }
        if y > hi_y { hi_y = y; }
        if z < lo_z { lo_z = z; }
        if z > hi_z { hi_z = z; }
    }

    let span_x = hi_x - lo_x;
    let span_y = hi_y - lo_y;
    let span_z = hi_z - lo_z;
    let scale_x = MORTON_BITS / if span_x != 0.0 { span_x } else { 1.0 };
    let scale_y = MORTON_BITS / if span_y != 0.0 { span_y } else { 1.0 };
    let scale_z = MORTON_BITS / if span_z != 0.0 { span_z } else { 1.0 };

    for i in 0..rows {
        let off = i * SPLAT_WORDS;
        let qx = (((f32::from_bits(data[off]) as f64 - lo_x) * scale_x).floor() as i64).clamp(0, MORTON_MASK as i64) as u32;
        let qy = (((f32::from_bits(data[off + 1]) as f64 - lo_y) * scale_y).floor() as i64).clamp(0, MORTON_MASK as i64) as u32;
        let qz = (((f32::from_bits(data[off + 2]) as f64 - lo_z) * scale_z).floor() as i64).clamp(0, MORTON_MASK as i64) as u32;
        scratch.keys[i] = spread(qx) | (spread(qy) << 1) | (spread(qz) << 2);
        scratch.order_a[i] = i as u32;
    }

    radix_pass(&mut scratch.radix_counts, &scratch.keys, &scratch.order_a, &mut scratch.order_b, rows, 0);
    radix_pass(&mut scratch.radix_counts, &scratch.keys, &scratch.order_b, &mut scratch.order_a, rows, RADIX_BITS);
    radix_pass(&mut scratch.radix_counts, &scratch.keys, &scratch.order_a, &mut scratch.order_b, rows, RADIX_BITS * 2);

    permute_u32(data, &mut scratch.perm_u32, SPLAT_WORDS, &scratch.order_b, rows);
    permute_u32(owners, &mut scratch.perm_u32, 1, &scratch.order_b, rows);
}

#[inline]
fn floor_i32(v: f64) -> i32 {
    v.floor() as i32
}

#[inline]
fn is_tile(w7: u32) -> bool {
    (w7 & schema::REC_FLAG_TILE) != 0
}

#[inline]
fn joint_of(w7: u32) -> u32 {
    (w7 >> schema::REC_JOINT_SHIFT) & schema::REC_JOINT_MASK
}

#[inline]
fn tile_area(w4: u32, w5: u32) -> f64 {
    let s = decode_scales(w4, w5);
    let area = (s[0] as f64 * s[1] as f64) / 3.0;
    area.max(MIN_FOOTPRINT)
}

#[inline]
fn facing_of(normal: [f32; 3]) -> u32 {
    normal.iter().fold(1, |code, k| code * 8 + ((k * FACING_STEPS).round() + FACING_STEPS) as u32)
}

fn flatten_tile_basis(c: [f64; 6], n: [f64; 3]) -> ([f32; 3], [f32; 3], [f32; 3], [f32; 3]) {
    let level = (n[0] * n[0] + n[2] * n[2]).sqrt();
    let u = if level < 1e-3 { [1.0, 0.0, 0.0] } else { [n[2] / level, 0.0, -n[0] / level] };
    let v = [
        n[1] * u[2] - n[2] * u[1],
        n[2] * u[0] - n[0] * u[2],
        n[0] * u[1] - n[1] * u[0],
    ];
    let spread = |p: [f64; 3], q: [f64; 3]| {
        let cq = [
            c[0] * q[0] + c[1] * q[1] + c[2] * q[2],
            c[1] * q[0] + c[3] * q[1] + c[4] * q[2],
            c[2] * q[0] + c[4] * q[1] + c[5] * q[2],
        ];
        p[0] * cq[0] + p[1] * cq[1] + p[2] * cq[2]
    };
    let (uu, uv, vv) = (spread(u, u), spread(u, v), spread(v, v));
    let (sin, cos) = (0.5 * (2.0 * uv).atan2(uu - vv)).sin_cos();
    let difference = ((uu - vv) * (uu - vv) + 4.0 * uv * uv).sqrt();
    let short = ((uu + vv - difference) * 0.5).max(MIN_FOOTPRINT);
    let long = ((uu + vv + difference) * 0.5).max(short * (1.0 + LIKE_A_SQUARE));
    let along: [f32; 3] = std::array::from_fn(|i| (u[i] * cos + v[i] * sin) as f32);
    let across: [f32; 3] = std::array::from_fn(|i| (v[i] * cos - u[i] * sin) as f32);
    let n_f: [f32; 3] = [n[0] as f32, n[1] as f32, n[2] as f32];
    let hu = (3.0 * long).sqrt() as f32;
    let hv = (3.0 * short).sqrt() as f32;
    (along, across, n_f, [hu, hv, 0.0])
}

pub fn coarsen(
    data: &[u32],
    owners: &[u32],
    n: usize,
    voxel: f32,
    voxel_f64: f64,
    arena: &mut Arena,
    scratch: &mut PostScratch,
) -> Option<LevelRecord> {
    if n == 0 {
        return None;
    }
    let mut cap = 16usize;
    let min_cap = n * 2;
    while cap < min_cap {
        cap <<= 1;
    }
    let mask = cap - 1;
    scratch.ensure_coarsen(n, cap);

    let mut group_count = 0usize;

    for row in 0..n {
        let at = row * SPLAT_WORDS;
        let x = f32::from_bits(data[at]) as f64;
        let y = f32::from_bits(data[at + 1]) as f64;
        let z = f32::from_bits(data[at + 2]) as f64;
        let w3 = data[at + 3];
        let w4 = data[at + 4];
        let w5 = data[at + 5];
        let w6 = data[at + 6];
        let w7 = data[at + 7];
        let owner = owners[row];
        let (_, _, normal) = decode_basis(w3, w4);
        let has_n = (w7 & schema::REC_FLAG_HAS_NORMAL) != 0;
        let n_vec = if has_n { normal } else { [0.0, 0.0, 0.0] };
        let (facing, weight) = if is_tile(w7) {
            (facing_of(n_vec) | (joint_of(w7) << FACING_BITS), tile_area(w4, w5))
        } else {
            (0, 1.0)
        };
        let ix = floor_i32(x / voxel_f64);
        let iy = floor_i32(y / voxel_f64);
        let iz = floor_i32(z / voxel_f64);
        let mut h = (ix.wrapping_mul(schema::CLAIM_HASH_PRIME_X) as u32
            ^ iy.wrapping_mul(schema::CLAIM_HASH_PRIME_Y) as u32
            ^ iz.wrapping_mul(schema::CLAIM_HASH_PRIME_Z) as u32
            ^ (owner ^ (facing << 20)).wrapping_mul(OWNER_HASH_PRIME)) as usize
            & mask;
        let mut g = scratch.slots[h];
        while g != -1 {
            let gi = g as usize;
            if scratch.g_ix[gi] == ix
                && scratch.g_iy[gi] == iy
                && scratch.g_iz[gi] == iz
                && scratch.g_owner[gi] == owner
                && scratch.g_facing[gi] == facing
            {
                break;
            }
            h = (h + 1) & mask;
            g = scratch.slots[h];
        }
        let gi = if g == -1 {
            let gi = group_count;
            group_count += 1;
            scratch.slots[h] = gi as i32;
            scratch.g_ix[gi] = ix;
            scratch.g_iy[gi] = iy;
            scratch.g_iz[gi] = iz;
            scratch.g_owner[gi] = owner;
            scratch.g_facing[gi] = facing;
            scratch.g_first[gi] = row;
            scratch.g_rep[gi] = row;
            scratch.g_weight[gi] = 0.0;
            scratch.g_sum_x[gi] = 0.0;
            scratch.g_sum_y[gi] = 0.0;
            scratch.g_sum_z[gi] = 0.0;
            scratch.g_nx[gi] = 0.0;
            scratch.g_ny[gi] = 0.0;
            scratch.g_nz[gi] = 0.0;
            scratch.g_has_n[gi] = false;
            scratch.g_thick[gi] = 0.0;
            scratch.g_c0[gi] = 0.0;
            scratch.g_c1[gi] = 0.0;
            scratch.g_c2[gi] = 0.0;
            scratch.g_c3[gi] = 0.0;
            scratch.g_c4[gi] = 0.0;
            scratch.g_c5[gi] = 0.0;
            gi
        } else {
            g as usize
        };

        let first_at = scratch.g_first[gi] * SPLAT_WORDS;
        let dx = x - f32::from_bits(data[first_at]) as f64;
        let dy = y - f32::from_bits(data[first_at + 1]) as f64;
        let dz = z - f32::from_bits(data[first_at + 2]) as f64;
        let alpha = decode_alpha(w6, w7) as f64;
        let rep_at = scratch.g_rep[gi] * SPLAT_WORDS;
        let is_better = if facing != 0 {
            weight > tile_area(data[rep_at + 4], data[rep_at + 5])
        } else {
            alpha > decode_alpha(data[rep_at + 6], data[rep_at + 7]) as f64
        };
        if is_better {
            scratch.g_rep[gi] = row;
        }
        scratch.g_weight[gi] += weight;
        scratch.g_sum_x[gi] += weight * x;
        scratch.g_sum_y[gi] += weight * y;
        scratch.g_sum_z[gi] += weight * z;
        let cov = if is_tile(w7) {
            let mut c = decode_cov(w3, w4, w5);
            for k in &mut c {
                *k /= 3.0;
            }
            c
        } else {
            decode_cov(w3, w4, w5)
        };
        scratch.g_c0[gi] += weight * (cov[0] + dx * dx);
        scratch.g_c1[gi] += weight * (cov[1] + dx * dy);
        scratch.g_c2[gi] += weight * (cov[2] + dx * dz);
        scratch.g_c3[gi] += weight * (cov[3] + dy * dy);
        scratch.g_c4[gi] += weight * (cov[4] + dy * dz);
        scratch.g_c5[gi] += weight * (cov[5] + dz * dz);
        let footprint = (cov[0] + cov[3] + cov[5]).max(MIN_FOOTPRINT);
        scratch.g_thick[gi] -= (-alpha.clamp(0.0, MAX_ALPHA)).ln_1p() * footprint;
        if has_n {
            scratch.g_nx[gi] += weight * n_vec[0] as f64;
            scratch.g_ny[gi] += weight * n_vec[1] as f64;
            scratch.g_nz[gi] += weight * n_vec[2] as f64;
            scratch.g_has_n[gi] = true;
        }
    }

    if group_count == n {
        return None;
    }

    let data_len = group_count * SPLAT_WORDS;
    let data_off = arena.alloc_out(data_len * 4, 16);
    let owners_off = arena.alloc_out(group_count * 4, 16);

    let base = arena.out_base_mut_ptr();
    let (out_data, out_owners) = unsafe {
        (
            std::slice::from_raw_parts_mut(base.add(data_off) as *mut u32, data_len),
            std::slice::from_raw_parts_mut(base.add(owners_off) as *mut u32, group_count),
        )
    };

    for g in 0..group_count {
        let target = g * SPLAT_WORDS;
        let first = scratch.g_first[g] * SPLAT_WORDS;
        let rep_at = scratch.g_rep[g] * SPLAT_WORDS;
        let weight = scratch.g_weight[g];
        let x = scratch.g_sum_x[g] / weight;
        let y = scratch.g_sum_y[g] / weight;
        let z = scratch.g_sum_z[g] / weight;
        let dx = x - f32::from_bits(data[first]) as f64;
        let dy = y - f32::from_bits(data[first + 1]) as f64;
        let dz = z - f32::from_bits(data[first + 2]) as f64;
        let v0 = (scratch.g_c0[g] / weight - dx * dx).max(0.0);
        let v1 = scratch.g_c1[g] / weight - dx * dy;
        let v2 = scratch.g_c2[g] / weight - dx * dz;
        let v3 = (scratch.g_c3[g] / weight - dy * dy).max(0.0);
        let v4 = scratch.g_c4[g] / weight - dy * dz;
        let v5 = (scratch.g_c5[g] / weight - dz * dz).max(0.0);
        let footprint = (v0 + v3 + v5).max(MIN_FOOTPRINT);
        let density = decode_alpha(data[rep_at + 6], data[rep_at + 7]);
        let alpha = if density >= 1.0 {
            density
        } else {
            (-(-scratch.g_thick[g] / footprint).exp_m1()).min(MAX_ALPHA) as f32
        };
        let color = data[rep_at + 6] & schema::REC_COLOR_MASK;
        let nx = scratch.g_nx[g];
        let ny = scratch.g_ny[g];
        let nz = scratch.g_nz[g];
        let n_len = (nx * nx + ny * ny + nz * nz).sqrt();
        let has_n = scratch.g_has_n[g] && n_len > 1e-12;
        let normal_len = if n_len == 0.0 { 1.0 } else { n_len };
        let avg_n = [nx / normal_len, ny / normal_len, nz / normal_len];
        let first_w7 = data[first + 7];
        let flags = (first_w7 & (schema::REC_FLAG_TILE | (schema::REC_JOINT_MASK << schema::REC_JOINT_SHIFT) | schema::REC_FLAG_EMISSIVE))
            | if has_n { schema::REC_FLAG_HAS_NORMAL } else { 0 };

        let rec = if scratch.g_facing[g] != 0 {
            let (u, v, nf, s) = flatten_tile_basis([v0, v1, v2, v3, v4, v5], avg_n);
            pack_record([x as f32, y as f32, z as f32], u, v, nf, s, color, alpha, 1.0, flags, 0)
        } else if has_n {
            let (nx_f, ny_f, nz_f) = (avg_n[0], avg_n[1], avg_n[2]);
            let (mut px, mut py, mut pz) = if ny_f.abs() < 0.9 { (-nz_f, 0.0, nx_f) } else { (0.0, nz_f, -ny_f) };
            let pl = (px * px + py * py + pz * pz).sqrt();
            let inv = if pl == 0.0 { 1.0 } else { 1.0 / pl };
            px *= inv; py *= inv; pz *= inv;
            let (qx, qy, qz) = (ny_f * pz - nz_f * py, nz_f * px - nx_f * pz, nx_f * py - ny_f * px);
            let spread = |a: [f64; 3], b: [f64; 3]| {
                a[0] * (v0 * b[0] + v1 * b[1] + v2 * b[2])
                    + a[1] * (v1 * b[0] + v3 * b[1] + v4 * b[2])
                    + a[2] * (v2 * b[0] + v4 * b[1] + v5 * b[2])
            };
            let p = [px, py, pz];
            let q = [qx, qy, qz];
            let pp = spread(p, p);
            let pq = spread(p, q);
            let qq = spread(q, q);
            let (sn, cs) = (0.5 * (2.0 * pq).atan2(pp - qq)).sin_cos();
            let u = [px * cs + qx * sn, py * cs + qy * sn, pz * cs + qz * sn];
            let v = [ny_f * u[2] - nz_f * u[1], nz_f * u[0] - nx_f * u[2], nx_f * u[1] - ny_f * u[0]];
            let s = [
                spread(u, u).max(0.0).sqrt() as f32,
                spread(v, v).max(0.0).sqrt() as f32,
                spread(avg_n, avg_n).max(0.0).sqrt() as f32,
            ];
            pack_record(
                [x as f32, y as f32, z as f32],
                u.map(|k| k as f32),
                v.map(|k| k as f32),
                avg_n.map(|k| k as f32),
                s,
                color,
                alpha,
                1.0,
                flags,
                0,
            )
        } else {
            let (cols, vals) = jacobi_eigen3([v0, v1, v2, v3, v4, v5]);
            let mut order = [0usize, 1, 2];
            order.sort_by(|&a, &b| vals[b].total_cmp(&vals[a]));
            let u = cols[order[0]].map(|k| k as f32);
            let v = cols[order[1]].map(|k| k as f32);
            let nf = cols[order[2]].map(|k| k as f32);
            let s = [vals[order[0]].sqrt() as f32, vals[order[1]].sqrt() as f32, vals[order[2]].sqrt() as f32];
            pack_record([x as f32, y as f32, z as f32], u, v, nf, s, color, alpha, 1.0, flags, 0)
        };
        out_data[target..target + SPLAT_WORDS].copy_from_slice(&rec);
        out_owners[g] = scratch.g_owner[g];
    }

    order_spatially(out_data, out_owners, group_count, scratch);

    Some(LevelRecord {
        voxel_bits: voxel.to_bits(),
        count: group_count,
        data_off,
        owners_off,
        bounds_off: 0,
        bounds_len: 0,
    })
}

pub fn post_process_records(
    data: &mut [u32],
    owners: &mut [u32],
    count: usize,
    generate_lods: bool,
    arena: &mut Arena,
    scratch: &mut PostScratch,
) -> Vec<LevelRecord> {
    arena.reset_out();
    let mut records = Vec::new();
    if count == 0 {
        return records;
    }
    order_spatially(data, owners, count, scratch);
    if !generate_lods {
        return records;
    }
    for (&voxel, &voxel_f64) in schema::LOD_VOXELS.iter().zip(schema::LOD_VOXELS_F64.iter()) {
        if let Some(rec) = coarsen(data, owners, count, voxel, voxel_f64, arena, scratch) {
            records.push(rec);
        }
    }
    records
}

pub fn post_process(
    data: &mut [u32],
    owners: &mut [u32],
    count: usize,
    generate_lods: bool,
    arena: &mut Arena,
    scratch: &mut PostScratch,
    out_meta: &mut Vec<u32>,
    out_bounds: &mut Vec<f64>,
) -> u32 {
    out_meta.clear();
    out_bounds.clear();
    let records = post_process_records(data, owners, count, generate_lods, arena, scratch);
    let produced = records.len() as u32;
    let base = arena.out_base_ptr();
    let (base_bounds_off, base_bounds_len) = compute_page_bounds_into(data, count, out_bounds);
    out_meta.reserve(2 + records.len() * 6);
    out_meta.push(base_bounds_off as u32);
    out_meta.push(base_bounds_len as u32);
    for rec in records {
        let l_data = unsafe {
            std::slice::from_raw_parts(base.add(rec.data_off) as *const u32, rec.count * SPLAT_WORDS)
        };
        let (b_off, b_len) = compute_page_bounds_into(l_data, rec.count, out_bounds);
        unsafe {
            out_meta.push(rec.voxel_bits);
            out_meta.push(rec.count as u32);
            out_meta.push(base.add(rec.data_off) as usize as u32);
            out_meta.push(base.add(rec.owners_off) as usize as u32);
            out_meta.push(b_off as u32);
            out_meta.push(b_len as u32);
        }
    }
    produced
}
