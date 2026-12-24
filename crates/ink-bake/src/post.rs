use crate::arena::Arena;
use crate::schema;
use crate::shade::{JOINT_FLAG, TILE_FLAG};

const MORTON_BITS: f64 = 1024.0;
const MORTON_MASK: u32 = 1023;
const RADIX_BITS: u32 = 10;
const RADIX_SIZE: usize = 1 << RADIX_BITS;
const RADIX_MASK: u32 = (RADIX_SIZE - 1) as u32;
const SPLAT_STRIDE: usize = schema::SPLAT_STRIDE;
const NORMAL_STRIDE: usize = schema::NORMAL_STRIDE;
const OWNER_HASH_PRIME: u32 = 2_654_435_761;
const MIN_FOOTPRINT: f64 = 1e-12;
const MAX_ALPHA: f64 = 0.99;
const FACING_STEPS: f32 = 2.0;
const FACING_BITS: u32 = 10;
const LIKE_A_SQUARE: f64 = 0.04;

pub struct LevelRecord {
    pub voxel_bits: u32,
    pub count: usize,
    pub data_off: usize,
    pub normals_off: usize,
    pub owners_off: usize,
}

pub struct PostScratch {
    radix_counts: [u32; RADIX_SIZE],
    keys: Vec<u32>,
    order_a: Vec<u32>,
    order_b: Vec<u32>,
    perm_f32: Vec<f32>,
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
            perm_f32: Vec::new(),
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
        let max_f32 = rows * SPLAT_STRIDE;
        if self.perm_f32.len() < max_f32 {
            self.perm_f32.resize(max_f32, 0.0);
        }
        if self.perm_u32.len() < rows {
            self.perm_u32.resize(rows, 0);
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

fn permute_f32(arr: &mut [f32], scratch: &mut [f32], stride: usize, order: &[u32], rows: usize) {
    let len = rows * stride;
    scratch[..len].copy_from_slice(&arr[..len]);
    for to in 0..rows {
        let from = order[to] as usize * stride;
        let dst = to * stride;
        arr[dst..dst + stride].copy_from_slice(&scratch[from..from + stride]);
    }
}

fn permute_u32(arr: &mut [u32], scratch: &mut [u32], order: &[u32], rows: usize) {
    scratch[..rows].copy_from_slice(&arr[..rows]);
    for to in 0..rows {
        arr[to] = scratch[order[to] as usize];
    }
}

pub fn order_spatially(
    data: &mut [f32],
    normals: &mut [f32],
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
        let off = i * SPLAT_STRIDE;
        let x = data[off] as f64;
        let y = data[off + 1] as f64;
        let z = data[off + 2] as f64;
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
        let off = i * SPLAT_STRIDE;
        let qx = (((data[off] as f64 - lo_x) * scale_x).floor() as i64).clamp(0, MORTON_MASK as i64) as u32;
        let qy = (((data[off + 1] as f64 - lo_y) * scale_y).floor() as i64).clamp(0, MORTON_MASK as i64) as u32;
        let qz = (((data[off + 2] as f64 - lo_z) * scale_z).floor() as i64).clamp(0, MORTON_MASK as i64) as u32;
        scratch.keys[i] = spread(qx) | (spread(qy) << 1) | (spread(qz) << 2);
        scratch.order_a[i] = i as u32;
    }

    radix_pass(&mut scratch.radix_counts, &scratch.keys, &scratch.order_a, &mut scratch.order_b, rows, 0);
    radix_pass(&mut scratch.radix_counts, &scratch.keys, &scratch.order_b, &mut scratch.order_a, rows, RADIX_BITS);
    radix_pass(&mut scratch.radix_counts, &scratch.keys, &scratch.order_a, &mut scratch.order_b, rows, RADIX_BITS * 2);

    permute_f32(data, &mut scratch.perm_f32, SPLAT_STRIDE, &scratch.order_b, rows);
    permute_f32(normals, &mut scratch.perm_f32, NORMAL_STRIDE, &scratch.order_b, rows);
    permute_u32(owners, &mut scratch.perm_u32, &scratch.order_b, rows);
}

#[inline]
fn floor_i32(v: f64) -> i32 {
    v.floor() as i32
}

#[inline]
fn is_tile(splat: &[f32]) -> bool {
    splat[11] >= TILE_FLAG
}

fn tile_area(splat: &[f32]) -> f64 {
    let c = |i: usize| splat[4 + i] as f64;
    let squared = c(0) * c(4) - c(1) * c(1) + c(0) * c(6) - c(2) * c(2) + c(4) * c(6) - c(5) * c(5);
    squared.max(MIN_FOOTPRINT * MIN_FOOTPRINT).sqrt()
}

fn joint_of(splat: &[f32]) -> u32 {
    (splat[11] / JOINT_FLAG) as u32
}

fn facing_of(normal: &[f32]) -> u32 {
    normal.iter().fold(1, |code, k| code * 8 + ((k * FACING_STEPS).round() + FACING_STEPS) as u32)
}

fn flatten_tile(splat: &mut [f32], n: [f64; 3]) {
    let c = [4, 5, 6, 8, 9, 10].map(|at| splat[at] as f64);
    let level = (n[0] * n[0] + n[2] * n[2]).sqrt();
    let u = if level < 1e-3 { [1.0, 0.0, 0.0] } else { [n[2] / level, 0.0, -n[0] / level] };
    let v = [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]];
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
    let along: [f64; 3] = std::array::from_fn(|i| u[i] * cos + v[i] * sin);
    let across: [f64; 3] = std::array::from_fn(|i| v[i] * cos - u[i] * sin);
    for (at, i, j) in [(4, 0, 0), (5, 0, 1), (6, 0, 2), (8, 1, 1), (9, 1, 2), (10, 2, 2)] {
        splat[at] = (long * along[i] * along[j] + short * across[i] * across[j]) as f32;
    }
}

pub fn coarsen(
    data: &[f32],
    normals: &[f32],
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
        let at = row * SPLAT_STRIDE;
        let x = data[at] as f64;
        let y = data[at + 1] as f64;
        let z = data[at + 2] as f64;
        let owner = owners[row];
        let normal = &normals[row * NORMAL_STRIDE..][..NORMAL_STRIDE];
        let splat = &data[at..at + SPLAT_STRIDE];
        let (facing, weight) = if is_tile(splat) { (facing_of(normal) | joint_of(splat) << FACING_BITS, tile_area(splat)) } else { (0, 1.0) };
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

        let first_at = scratch.g_first[gi] * SPLAT_STRIDE;
        let dx = x - data[first_at] as f64;
        let dy = y - data[first_at + 1] as f64;
        let dz = z - data[first_at + 2] as f64;
        let alpha = data[at + 3] as f64;
        let representative = &data[scratch.g_rep[gi] * SPLAT_STRIDE..][..SPLAT_STRIDE];
        let is_better = if facing != 0 { weight > tile_area(representative) } else { alpha > representative[3] as f64 };
        if is_better {
            scratch.g_rep[gi] = row;
        }
        scratch.g_weight[gi] += weight;
        scratch.g_sum_x[gi] += weight * x;
        scratch.g_sum_y[gi] += weight * y;
        scratch.g_sum_z[gi] += weight * z;
        let c0 = data[at + 4] as f64;
        let c3 = data[at + 8] as f64;
        let c5 = data[at + 10] as f64;
        scratch.g_c0[gi] += weight * (c0 + dx * dx);
        scratch.g_c1[gi] += weight * (data[at + 5] as f64 + dx * dy);
        scratch.g_c2[gi] += weight * (data[at + 6] as f64 + dx * dz);
        scratch.g_c3[gi] += weight * (c3 + dy * dy);
        scratch.g_c4[gi] += weight * (data[at + 9] as f64 + dy * dz);
        scratch.g_c5[gi] += weight * (c5 + dz * dz);
        let footprint = (c0 + c3 + c5).max(MIN_FOOTPRINT);
        scratch.g_thick[gi] -= (-alpha.clamp(0.0, MAX_ALPHA)).ln_1p() * footprint;
        scratch.g_nx[gi] += weight * normal[0] as f64;
        scratch.g_ny[gi] += weight * normal[1] as f64;
        scratch.g_nz[gi] += weight * normal[2] as f64;
    }

    if group_count == n {
        return None;
    }

    let data_len = group_count * SPLAT_STRIDE;
    let normals_len = group_count * NORMAL_STRIDE;
    let data_off = arena.alloc_out(data_len * 4, 16);
    let normals_off = arena.alloc_out(normals_len * 4, 16);
    let owners_off = arena.alloc_out(group_count * 4, 16);

    let base = arena.out_base_mut_ptr();
    let (out_data, out_normals, out_owners) = unsafe {
        (
            std::slice::from_raw_parts_mut(base.add(data_off) as *mut f32, data_len),
            std::slice::from_raw_parts_mut(base.add(normals_off) as *mut f32, normals_len),
            std::slice::from_raw_parts_mut(base.add(owners_off) as *mut u32, group_count),
        )
    };

    for g in 0..group_count {
        let target = g * SPLAT_STRIDE;
        let first = scratch.g_first[g] * SPLAT_STRIDE;
        let weight = scratch.g_weight[g];
        let x = scratch.g_sum_x[g] / weight;
        let y = scratch.g_sum_y[g] / weight;
        let z = scratch.g_sum_z[g] / weight;
        out_data[target] = x as f32;
        out_data[target + 1] = y as f32;
        out_data[target + 2] = z as f32;
        out_data[target + 3..target + SPLAT_STRIDE].copy_from_slice(&data[first + 3..first + SPLAT_STRIDE]);
        let rep_at = scratch.g_rep[g] * SPLAT_STRIDE;
        out_data[target + 7] = data[rep_at + 7];
        let dx = x - data[first] as f64;
        let dy = y - data[first + 1] as f64;
        let dz = z - data[first + 2] as f64;
        let v0 = (scratch.g_c0[g] / weight - dx * dx).max(0.0);
        let v3 = (scratch.g_c3[g] / weight - dy * dy).max(0.0);
        let v5 = (scratch.g_c5[g] / weight - dz * dz).max(0.0);
        out_data[target + 4] = v0 as f32;
        out_data[target + 5] = (scratch.g_c1[g] / weight - dx * dy) as f32;
        out_data[target + 6] = (scratch.g_c2[g] / weight - dx * dz) as f32;
        out_data[target + 8] = v3 as f32;
        out_data[target + 9] = (scratch.g_c4[g] / weight - dy * dz) as f32;
        out_data[target + 10] = v5 as f32;
        let footprint = (v0 + v3 + v5).max(MIN_FOOTPRINT);
        let density = data[rep_at + 3];
        out_data[target + 3] = if density >= 1.0 {
            density
        } else {
            (-(-scratch.g_thick[g] / footprint).exp_m1()).min(MAX_ALPHA) as f32
        };
        let nx = scratch.g_nx[g];
        let ny = scratch.g_ny[g];
        let nz = scratch.g_nz[g];
        let len = (nx * nx + ny * ny + nz * nz).sqrt();
        let normal_len = if len == 0.0 { 1.0 } else { len };
        if scratch.g_facing[g] != 0 {
            flatten_tile(&mut out_data[target..target + SPLAT_STRIDE], [nx, ny, nz].map(|k| k / normal_len));
        }
        let normal_target = g * NORMAL_STRIDE;
        out_normals[normal_target] = (nx / normal_len) as f32;
        out_normals[normal_target + 1] = (ny / normal_len) as f32;
        out_normals[normal_target + 2] = (nz / normal_len) as f32;
        out_owners[g] = scratch.g_owner[g];
    }

    order_spatially(out_data, out_normals, out_owners, group_count, scratch);

    Some(LevelRecord {
        voxel_bits: voxel.to_bits(),
        count: group_count,
        data_off,
        normals_off,
        owners_off,
    })
}

pub fn post_process_records(
    data: &mut [f32],
    normals: &mut [f32],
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
    order_spatially(data, normals, owners, count, scratch);
    if !generate_lods {
        return records;
    }
    for (&voxel, &voxel_f64) in schema::LOD_VOXELS.iter().zip(schema::LOD_VOXELS_F64.iter()) {
        if let Some(rec) = coarsen(data, normals, owners, count, voxel, voxel_f64, arena, scratch) {
            records.push(rec);
        }
    }
    records
}

pub fn post_process(
    data: &mut [f32],
    normals: &mut [f32],
    owners: &mut [u32],
    count: usize,
    generate_lods: bool,
    arena: &mut Arena,
    scratch: &mut PostScratch,
    out_meta: &mut Vec<u32>,
) -> u32 {
    out_meta.clear();
    let records = post_process_records(data, normals, owners, count, generate_lods, arena, scratch);
    let produced = records.len() as u32;
    let base = arena.out_base_ptr();
    out_meta.reserve(records.len() * 5);
    for rec in records {
        unsafe {
            out_meta.push(rec.voxel_bits);
            out_meta.push(rec.count as u32);
            out_meta.push(base.add(rec.data_off) as usize as u32);
            out_meta.push(base.add(rec.normals_off) as usize as u32);
            out_meta.push(base.add(rec.owners_off) as usize as u32);
        }
    }
    produced
}
