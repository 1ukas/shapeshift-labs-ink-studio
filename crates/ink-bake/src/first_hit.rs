use crate::arena::Arena;
use crate::sdf::{Axes, Prim, PrimPayload, Scene, INFINITE_SOLID_RADIUS};
use crate::shade::BuilderNoise;
use crate::BakeScratch;

const HIT_EPS: f32 = 0.005;
const MIN_STEP: f32 = 0.005;
const STEP_SCALE: f32 = 0.9;
const BUMP_STEP_SCALE: f32 = 0.8;
const MAX_STEPS: u32 = 96;
const HF_BISECT_ITERS: u32 = 6;
const HF_PAD_Y: f32 = 0.05;
const NEG_PAD: f32 = 0.1;
const DIR_EPS: f32 = 1e-8;
const PIT_SLACK: f32 = 1.0;

pub struct FirstHitPlane {
    pub origin: [f32; 3],
    pub right: [f32; 3],
    pub up: [f32; 3],
    pub dir: [f32; 3],
    pub width: u32,
    pub height: u32,
    pub max_depth: f32,
    pub texel: f32,
}

enum ItemKind {
    Heightfield(usize),
    Box { pi: usize, hx: f32, hy: f32, hz: f32, rd: f32 },
    Ball { pi: usize, rx: f32, ry: f32, rz: f32, is_sphere: bool },
    TubeSeg { seg_idx: usize },
    Extrude { pi: usize, local_box: [f32; 6] },
    Single(usize),
    Group { pos_off: usize, pos_len: usize, k: f32 },
}

struct TraceItem {
    kind: ItemKind,
    min_w: f32,
    clip: [f32; 6],
    u0: usize,
    u1: usize,
    v0: usize,
    v1: usize,
    neg_off: usize,
    neg_len: usize,
    has_bump: bool,
}

pub struct FirstHitScratch {
    best: Vec<f32>,
    items: Vec<TraceItem>,
    item_pos: Vec<usize>,
    item_neg: Vec<usize>,
    layer_neg: Vec<usize>,
    group_buf: Vec<usize>,
    pub x0: u32,
    pub y0: u32,
    pub width: u32,
    pub height: u32,
    pub out_off: usize,
    pub out_len: usize,
}

impl FirstHitScratch {
    pub const fn new() -> Self {
        Self {
            best: Vec::new(),
            items: Vec::new(),
            item_pos: Vec::new(),
            item_neg: Vec::new(),
            layer_neg: Vec::new(),
            group_buf: Vec::new(),
            x0: 0,
            y0: 0,
            width: 0,
            height: 0,
            out_off: 0,
            out_len: 0,
        }
    }
}

impl Default for FirstHitScratch {
    fn default() -> Self {
        Self::new()
    }
}

#[inline]
fn dot3(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
fn is_solid_mat(scene: &Scene, mat_id: u32) -> bool {
    scene
        .material(mat_id)
        .is_some_and(|m| !m.is_skip() && !m.is_glass() && !m.is_em())
}

#[inline]
fn boxes_overlap(a: [f32; 6], b: [f32; 6]) -> bool {
    a[0] <= b[3] && a[3] >= b[0]
        && a[1] <= b[4] && a[4] >= b[1]
        && a[2] <= b[5] && a[5] >= b[2]
}

#[inline]
fn intersect_box(a: [f32; 6], b: [f32; 6]) -> [f32; 6] {
    [
        a[0].max(b[0]),
        a[1].max(b[1]),
        a[2].max(b[2]),
        a[3].min(b[3]),
        a[4].min(b[4]),
        a[5].min(b[5]),
    ]
}

#[inline]
fn union_box(a: [f32; 6], b: [f32; 6]) -> [f32; 6] {
    [
        a[0].min(b[0]),
        a[1].min(b[1]),
        a[2].min(b[2]),
        a[3].max(b[3]),
        a[4].max(b[4]),
        a[5].max(b[5]),
    ]
}

#[inline]
fn expand_box(b: [f32; 6], pad: f32) -> [f32; 6] {
    [b[0] - pad, b[1] - pad, b[2] - pad, b[3] + pad, b[4] + pad, b[5] + pad]
}

fn heightfield_bounds_in_region(scene: &Scene, p: &Prim, reg: [f32; 6]) -> Option<[f32; 6]> {
    let PrimPayload::Heightfield {
        x0, z0, cell, cols, rows, pit_depth, heights_off, sx0, sz0, sx1, sz1, ..
    } = p.payload else {
        return None;
    };
    let bx0 = sx0.max(reg[0]);
    let bz0 = sz0.max(reg[2]);
    let bx1 = sx1.min(reg[3]);
    let bz1 = sz1.min(reg[5]);
    if bx0 > bx1 || bz0 > bz1 || cols == 0 || rows == 0 {
        return None;
    }
    let max_c = (cols - 1) as i32;
    let max_r = (rows - 1) as i32;
    let c0 = (((bx0 - x0) / cell).floor() as i32).clamp(0, max_c) as usize;
    let c1 = (((bx1 - x0) / cell).ceil() as i32).clamp(0, max_c) as usize;
    let r0 = (((bz0 - z0) / cell).floor() as i32).clamp(0, max_r) as usize;
    let r1 = (((bz1 - z0) / cell).ceil() as i32).clamp(0, max_r) as usize;

    let ex = &scene.extra_floats;
    let mut min_h = f32::INFINITY;
    let mut max_h = f32::NEG_INFINITY;
    let floor_cut = pit_depth + PIT_SLACK;
    for r in r0..=r1 {
        let row_off = heights_off + r * cols;
        for c in c0..=c1 {
            let h = ex[row_off + c];
            if h <= floor_cut {
                continue;
            }
            if h < min_h { min_h = h; }
            if h > max_h { max_h = h; }
        }
    }
    if !min_h.is_finite() {
        return None;
    }
    let by0 = (min_h - HF_PAD_Y).max(reg[1]);
    let by1 = (max_h + HF_PAD_Y).min(reg[4]);
    if by0 > by1 {
        return None;
    }
    Some([bx0, by0, bz0, bx1, by1, bz1])
}

fn prim_world_box(scene: &Scene, p: &Prim, reg: [f32; 6]) -> Option<[f32; 6]> {
    if matches!(p.payload, PrimPayload::Heightfield { .. }) {
        return heightfield_bounds_in_region(scene, p, reg);
    }
    let pad = p.k + p.bump_amp;
    let b = if p.br > INFINITE_SOLID_RADIUS {
        reg
    } else if p.has_aabb {
        expand_box(p.aabb, pad)
    } else {
        let r = p.br + pad;
        [
            p.bc[0] - r, p.bc[1] - r, p.bc[2] - r,
            p.bc[0] + r, p.bc[1] + r, p.bc[2] + r,
        ]
    };
    if boxes_overlap(b, reg) { Some(b) } else { None }
}

pub fn local_box_to_world_aabb(bc: [f32; 3], axes: Option<Axes>, local: [f32; 6]) -> [f32; 6] {
    let Some(ax) = axes else {
        return [
            bc[0] + local[0], bc[1] + local[1], bc[2] + local[2],
            bc[0] + local[3], bc[1] + local[4], bc[2] + local[5],
        ];
    };
    let mut out = [
        f32::INFINITY, f32::INFINITY, f32::INFINITY,
        f32::NEG_INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY,
    ];
    for lx in [local[0], local[3]] {
        for ly in [local[1], local[4]] {
            for lz in [local[2], local[5]] {
                let (wx, wy, wz) = ax.to_world(bc[0], bc[1], bc[2], lx, ly, lz);
                if wx < out[0] { out[0] = wx; }
                if wy < out[1] { out[1] = wy; }
                if wz < out[2] { out[2] = wz; }
                if wx > out[3] { out[3] = wx; }
                if wy > out[4] { out[4] = wy; }
                if wz > out[5] { out[5] = wz; }
            }
        }
    }
    out
}

fn project_box_uv(plane: &FirstHitPlane, b: [f32; 6]) -> Option<(usize, usize, usize, usize, f32)> {
    let mut u_min = f32::INFINITY;
    let mut u_max = f32::NEG_INFINITY;
    let mut v_min = f32::INFINITY;
    let mut v_max = f32::NEG_INFINITY;
    let mut w_min = f32::INFINITY;
    let inv_texel = 1.0 / plane.texel;
    for xi in [b[0], b[3]] {
        let dx = xi - plane.origin[0];
        for yi in [b[1], b[4]] {
            let dy = yi - plane.origin[1];
            for zi in [b[2], b[5]] {
                let rel = [dx, dy, zi - plane.origin[2]];
                let u = dot3(rel, plane.right) * inv_texel;
                let v = dot3(rel, plane.up) * inv_texel;
                let w = dot3(rel, plane.dir);
                if u < u_min { u_min = u; }
                if u > u_max { u_max = u; }
                if v < v_min { v_min = v; }
                if v > v_max { v_max = v; }
                if w < w_min { w_min = w; }
            }
        }
    }
    let pw = plane.width as i32;
    let ph = plane.height as i32;
    let ix0 = (u_min.floor() as i32).max(0);
    let ix1 = (u_max.ceil() as i32).min(pw - 1);
    let iy0 = (v_min.floor() as i32).max(0);
    let iy1 = (v_max.ceil() as i32).min(ph - 1);
    if ix0 > ix1 || iy0 > iy1 {
        return None;
    }
    Some((ix0 as usize, ix1 as usize, iy0 as usize, iy1 as usize, w_min))
}

#[inline]
fn intersect_aabb(
    ro: [f32; 3],
    rd: [f32; 3],
    inv_rd: [f32; 3],
    b: [f32; 6],
    mut t0: f32,
    mut t1: f32,
) -> Option<(f32, f32)> {
    for a in 0..3 {
        if rd[a].abs() < DIR_EPS {
            if ro[a] < b[a] || ro[a] > b[a + 3] {
                return None;
            }
        } else {
            let mut a0 = (b[a] - ro[a]) * inv_rd[a];
            let mut a1 = (b[a + 3] - ro[a]) * inv_rd[a];
            if a0 > a1 {
                core::mem::swap(&mut a0, &mut a1);
            }
            if a0 > t0 { t0 = a0; }
            if a1 < t1 { t1 = a1; }
            if t0 > t1 {
                return None;
            }
        }
    }
    Some((t0, t1))
}

#[inline]
fn intersect_local_box(
    p: &Prim,
    local: [f32; 6],
    ro: [f32; 3],
    rd: [f32; 3],
    t0: f32,
    t1: f32,
) -> Option<(f32, f32)> {
    let dx = ro[0] - p.bc[0];
    let dy = ro[1] - p.bc[1];
    let dz = ro[2] - p.bc[2];
    let (lro, lrd) = match p.axes {
        Some(ax) => {
            let o = ax.to_local(dx, dy, dz);
            let d = ax.to_local(rd[0], rd[1], rd[2]);
            ([o.0, o.1, o.2], [d.0, d.1, d.2])
        }
        None => ([dx, dy, dz], rd),
    };
    let mut a = t0;
    let mut b = t1;
    for axis in 0..3 {
        if lrd[axis].abs() < DIR_EPS {
            if lro[axis] < local[axis] || lro[axis] > local[axis + 3] {
                return None;
            }
        } else {
            let inv = 1.0 / lrd[axis];
            let mut s0 = (local[axis] - lro[axis]) * inv;
            let mut s1 = (local[axis + 3] - lro[axis]) * inv;
            if s0 > s1 {
                core::mem::swap(&mut s0, &mut s1);
            }
            if s0 > a { a = s0; }
            if s1 < b { b = s1; }
            if a > b {
                return None;
            }
        }
    }
    Some((a, b))
}

#[inline]
fn intersect_ellipsoid(
    p: &Prim,
    rx: f32,
    ry: f32,
    rz: f32,
    is_sphere: bool,
    ro: [f32; 3],
    rd: [f32; 3],
    t0: f32,
    t1: f32,
) -> Option<f32> {
    let dx = ro[0] - p.bc[0];
    let dy = ro[1] - p.bc[1];
    let dz = ro[2] - p.bc[2];
    let (o, d) = if is_sphere {
        ([dx, dy, dz], rd)
    } else if let Some(ax) = p.axes {
        let lo = ax.to_local(dx, dy, dz);
        let ld = ax.to_local(rd[0], rd[1], rd[2]);
        ([lo.0 / rx, lo.1 / ry, lo.2 / rz], [ld.0 / rx, ld.1 / ry, ld.2 / rz])
    } else {
        ([dx / rx, dy / ry, dz / rz], [rd[0] / rx, rd[1] / ry, rd[2] / rz])
    };
    let r2 = if is_sphere { rx * rx } else { 1.0 };
    let a = dot3(d, d);
    let b = dot3(o, d);
    let c = dot3(o, o) - r2;
    let disc = b * b - a * c;
    if disc < 0.0 || a <= DIR_EPS {
        return None;
    }
    let root = disc.sqrt();
    let s0 = (-b - root) / a;
    let s1 = (-b + root) / a;
    if s1 < t0 || s0 > t1 {
        return None;
    }
    Some(s0.max(t0))
}

#[inline]
fn neg_distance(scene: &Scene, noise: &BuilderNoise, negs: &[usize], x: f32, y: f32, z: f32, mut d: f32) -> f32 {
    for &ni in negs {
        let np = unsafe { scene.prims.get_unchecked(ni) };
        if np.exceeds(x, y, z, -d) {
            continue;
        }
        let nd = -scene.eval_prim(np, noise, x, y, z);
        if nd > d {
            d = nd;
        }
    }
    d
}

#[inline]
fn is_cut_out(scene: &Scene, noise: &BuilderNoise, negs: &[usize], x: f32, y: f32, z: f32) -> bool {
    for &ni in negs {
        let np = unsafe { scene.prims.get_unchecked(ni) };
        if np.has_aabb {
            let a = np.aabb;
            if x < a[0] - NEG_PAD || x > a[3] + NEG_PAD
                || y < a[1] - NEG_PAD || y > a[4] + NEG_PAD
                || z < a[2] - NEG_PAD || z > a[5] + NEG_PAD
            {
                continue;
            }
        } else if np.br < INFINITE_SOLID_RADIUS {
            let dx = x - np.bc[0];
            let dy = y - np.bc[1];
            let dz = z - np.bc[2];
            let m = np.br + NEG_PAD;
            if dx * dx + dy * dy + dz * dz > m * m {
                continue;
            }
        }
        if !np.exceeds(x, y, z, -HIT_EPS) && -scene.eval_prim(np, noise, x, y, z) > HIT_EPS {
            return true;
        }
    }
    false
}

fn march_heightfield(
    scene: &Scene,
    prim: &Prim,
    ro: [f32; 3],
    rd: [f32; 3],
    t0: f32,
    t1: f32,
) -> Option<f32> {
    let PrimPayload::Heightfield { cell, pit_depth, .. } = prim.payload else {
        return None;
    };
    let floor_cut = pit_depth + PIT_SLACK;
    let step_max = (cell * 0.5).max(0.05);
    let mut t = t0;
    let mut prev_t = t0;
    let mut prev_gap = f32::INFINITY;
    loop {
        let x = ro[0] + rd[0] * t;
        let y = ro[1] + rd[1] * t;
        let z = ro[2] + rd[2] * t;
        let h = scene.eval_heightfield(&prim.payload, x, z);
        let gap = y - h;
        if gap <= 0.0 && h > floor_cut && scene.zone_at(x, z) == 0 {
            if prev_gap.is_finite() && prev_gap > 0.0 {
                let mut lo = prev_t;
                let mut hi = t;
                for _ in 0..HF_BISECT_ITERS {
                    let mid = 0.5 * (lo + hi);
                    let mx = ro[0] + rd[0] * mid;
                    let my = ro[1] + rd[1] * mid;
                    let mz = ro[2] + rd[2] * mid;
                    if my - scene.eval_heightfield(&prim.payload, mx, mz) <= 0.0 {
                        hi = mid;
                    } else {
                        lo = mid;
                    }
                }
                return Some(hi);
            }
            return Some(t);
        }
        if t >= t1 {
            break;
        }
        prev_t = t;
        prev_gap = gap;
        t = (t + step_max).min(t1);
    }
    None
}

fn march_single(
    scene: &Scene,
    noise: &BuilderNoise,
    p: &Prim,
    negs: &[usize],
    ro: [f32; 3],
    rd: [f32; 3],
    mut t: f32,
    t1: f32,
    scale: f32,
) -> Option<f32> {
    for _ in 0..MAX_STEPS {
        let x = ro[0] + rd[0] * t;
        let y = ro[1] + rd[1] * t;
        let z = ro[2] + rd[2] * t;
        let mut d = scene.eval_prim(p, noise, x, y, z);
        if !negs.is_empty() {
            d = neg_distance(scene, noise, negs, x, y, z, d);
        }
        if d <= HIT_EPS {
            return Some(t);
        }
        let next = t + (d * scale).max(MIN_STEP);
        if next > t1 {
            return None;
        }
        t = next;
    }
    None
}

fn march_group(
    scene: &Scene,
    noise: &BuilderNoise,
    pos: &[usize],
    k: f32,
    negs: &[usize],
    ro: [f32; 3],
    rd: [f32; 3],
    mut t: f32,
    t1: f32,
    scale: f32,
) -> Option<f32> {
    for _ in 0..MAX_STEPS {
        let x = ro[0] + rd[0] * t;
        let y = ro[1] + rd[1] * t;
        let z = ro[2] + rd[2] * t;
        let mut gd = 1e9f32;
        for &pi in pos {
            let p = unsafe { scene.prims.get_unchecked(pi) };
            if p.exceeds(x, y, z, gd + k) {
                continue;
            }
            let pd = scene.eval_prim(p, noise, x, y, z);
            if pd.is_nan() {
                continue;
            }
            if k > 0.0 && gd < INFINITE_SOLID_RADIUS {
                let h = (k - (gd - pd).abs()).max(0.0) / k;
                gd = gd.min(pd) - h * h * k * 0.25;
            } else if pd < gd {
                gd = pd;
            }
        }
        if !negs.is_empty() {
            gd = neg_distance(scene, noise, negs, x, y, z, gd);
        }
        if gd <= HIT_EPS {
            return Some(t);
        }
        let next = t + (gd * scale).max(MIN_STEP);
        if next > t1 {
            return None;
        }
        t = next;
    }
    None
}

fn march_tube_seg(
    scene: &Scene,
    seg_idx: usize,
    ro: [f32; 3],
    rd: [f32; 3],
    mut t: f32,
    t1: f32,
) -> Option<f32> {
    let ts = &scene.tube_segs;
    let ax = ts.ax[seg_idx];
    let ay = ts.ay[seg_idx];
    let az = ts.az[seg_idx];
    let bx = ts.bx[seg_idx];
    let by = ts.by[seg_idx];
    let bz = ts.bz[seg_idx];
    let inv_l2 = ts.inv_l2[seg_idx];
    let r0 = ts.r0[seg_idx];
    let rdiff = ts.rdiff[seg_idx];
    for _ in 0..MAX_STEPS {
        let px = ro[0] + rd[0] * t - ax;
        let py = ro[1] + rd[1] * t - ay;
        let pz = ro[2] + rd[2] * t - az;
        let u = ((px * bx + py * by + pz * bz) * inv_l2).clamp(0.0, 1.0);
        let dx = px - bx * u;
        let dy = py - by * u;
        let dz = pz - bz * u;
        let d = (dx * dx + dy * dy + dz * dz).sqrt() - (r0 + rdiff * u);
        if d <= HIT_EPS {
            return Some(t);
        }
        let next = t + (d * STEP_SCALE).max(MIN_STEP);
        if next > t1 {
            return None;
        }
        t = next;
    }
    None
}

fn push_item(
    scratch: &mut FirstHitScratch,
    plane: &FirstHitPlane,
    kind: ItemKind,
    world_box: [f32; 6],
    reg: [f32; 6],
    use_layer_neg: bool,
    scene: &Scene,
    has_bump: bool,
) {
    let clip = intersect_box(world_box, reg);
    if clip[0] > clip[3] || clip[1] > clip[4] || clip[2] > clip[5] {
        return;
    }
    let Some((u0, u1, v0, v1, min_w)) = project_box_uv(plane, clip) else {
        return;
    };
    let neg_off = scratch.item_neg.len();
    if use_layer_neg && !scratch.layer_neg.is_empty() {
        let padded = expand_box(clip, NEG_PAD);
        for i in 0..scratch.layer_neg.len() {
            let ni = scratch.layer_neg[i];
            if prim_world_box(scene, &scene.prims[ni], padded).is_some() {
                scratch.item_neg.push(ni);
            }
        }
    }
    let neg_len = scratch.item_neg.len() - neg_off;
    scratch.items.push(TraceItem { kind, min_w, clip, u0, u1, v0, v1, neg_off, neg_len, has_bump });
}

fn emit_single_prim(
    scratch: &mut FirstHitScratch,
    plane: &FirstHitPlane,
    scene: &Scene,
    pi: usize,
    world_box: [f32; 6],
    reg: [f32; 6],
    use_layer_neg: bool,
) {
    let p = &scene.prims[pi];
    let has_bump = p.bump_amp > 0.0;
    if !has_bump && (!use_layer_neg || scratch.layer_neg.is_empty()) {
        if let PrimPayload::Tube { segs_off, segs_len, .. } = p.payload {
            let ts = &scene.tube_segs;
            for si in segs_off..segs_off + segs_len {
                let r = ts.r0[si].max(ts.r1[si]);
                let ax = ts.ax[si];
                let ay = ts.ay[si];
                let az = ts.az[si];
                let ex = ax + ts.bx[si];
                let ey = ay + ts.by[si];
                let ez = az + ts.bz[si];
                let sb = [
                    ax.min(ex) - r, ay.min(ey) - r, az.min(ez) - r,
                    ax.max(ex) + r, ay.max(ey) + r, az.max(ez) + r,
                ];
                if boxes_overlap(sb, reg) {
                    push_item(scratch, plane, ItemKind::TubeSeg { seg_idx: si }, sb, reg, false, scene, false);
                }
            }
            return;
        }
    }
    let no_neg = !use_layer_neg || scratch.layer_neg.is_empty();
    let kind = match p.payload {
        PrimPayload::Heightfield { .. } if no_neg => ItemKind::Heightfield(pi),
        PrimPayload::Box { hx, hy, hz, rd } if !has_bump => ItemKind::Box { pi, hx, hy, hz, rd },
        PrimPayload::Ball { rx, ry, rz, is_sphere } if !has_bump => ItemKind::Ball { pi, rx, ry, rz, is_sphere },
        PrimPayload::Extrude { depth, rd, lo, hi, .. } if !has_bump => {
            let local_box = [lo[0] - rd, lo[1] - rd, -depth * 0.5, hi[0] + rd, hi[1] + rd, depth * 0.5];
            let tighter = intersect_box(world_box, local_box_to_world_aabb(p.bc, p.axes, local_box));
            return push_item(scratch, plane, ItemKind::Extrude { pi, local_box }, tighter, reg, use_layer_neg, scene, false);
        }
        _ => ItemKind::Single(pi),
    };
    push_item(scratch, plane, kind, world_box, reg, use_layer_neg, scene, has_bump);
}

fn build_items(
    scene: &Scene,
    bake: &mut BakeScratch,
    scratch: &mut FirstHitScratch,
    plane: &FirstHitPlane,
    reg: [f32; 6],
) {
    scratch.items.clear();
    scratch.item_pos.clear();
    scratch.item_neg.clear();
    let neg_reg = expand_box(reg, NEG_PAD);

    for li in 0..scene.layers.len() {
        let lr = scene.layers[li];
        bake.pos_buf.clear();
        for pi in lr.pos_start..lr.pos_end {
            let p = &scene.prims[pi];
            if !is_solid_mat(scene, p.mat_id) {
                continue;
            }
            if prim_world_box(scene, p, reg).is_some() {
                bake.pos_buf.push(pi);
            }
        }
        if bake.pos_buf.is_empty() {
            continue;
        }
        scratch.layer_neg.clear();
        for ni in lr.neg_start..lr.neg_end {
            if prim_world_box(scene, &scene.prims[ni], neg_reg).is_some() {
                scratch.layer_neg.push(ni);
            }
        }
        bake.pos_buf.sort_by_key(|&pi| scene.prims[pi].group);

        let mut i = 0usize;
        while i < bake.pos_buf.len() {
            let g = scene.prims[bake.pos_buf[i]].group;
            let k = scene.prims[bake.pos_buf[i]].k;
            let mut end = i + 1;
            while end < bake.pos_buf.len() && scene.prims[bake.pos_buf[end]].group == g {
                end += 1;
            }
            if k > 0.0 && end - i > 1 {
                scratch.group_buf.clear();
                scratch.group_buf.extend_from_slice(&bake.pos_buf[i..end]);
                let mut gbox = [
                    f32::INFINITY, f32::INFINITY, f32::INFINITY,
                    f32::NEG_INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY,
                ];
                let mut has_bump = false;
                let pos_off = scratch.item_pos.len();
                for &pi in &scratch.group_buf {
                    let p = &scene.prims[pi];
                    if p.bump_amp > 0.0 {
                        has_bump = true;
                    }
                    if let Some(pb) = prim_world_box(scene, p, reg) {
                        gbox = union_box(gbox, pb);
                    }
                    scratch.item_pos.push(pi);
                }
                push_item(
                    scratch,
                    plane,
                    ItemKind::Group { pos_off, pos_len: end - i, k },
                    gbox,
                    reg,
                    true,
                    scene,
                    has_bump,
                );
            } else {
                for &pi in &bake.pos_buf[i..end] {
                    if let Some(pb) = prim_world_box(scene, &scene.prims[pi], reg) {
                        emit_single_prim(scratch, plane, scene, pi, pb, reg, true);
                    }
                }
            }
            i = end;
        }
    }
    scratch.items.sort_by(|a, b| a.min_w.total_cmp(&b.min_w));
}

pub fn compute_first_hit(
    scene: &Scene,
    noise: &BuilderNoise,
    bake: &mut BakeScratch,
    arena: &mut Arena,
    scratch: &mut FirstHitScratch,
    plane: &FirstHitPlane,
    reg: [f32; 6],
) -> u32 {
    scratch.x0 = 0;
    scratch.y0 = 0;
    scratch.width = 0;
    scratch.height = 0;
    scratch.out_off = 0;
    scratch.out_len = 0;
    arena.reset_out();

    if plane.width == 0 || plane.height == 0 || plane.texel <= 0.0 || plane.max_depth <= 0.0 {
        return 0;
    }
    let Some((ru0, ru1, rv0, rv1, _)) = project_box_uv(plane, reg) else {
        return 0;
    };
    let rw = ru1 - ru0 + 1;
    let rh = rv1 - rv0 + 1;

    build_items(scene, bake, scratch, plane, reg);
    if scratch.items.is_empty() {
        return 0;
    }

    let buf_len = rw * rh;
    if scratch.best.len() < buf_len {
        scratch.best.resize(buf_len, f32::INFINITY);
    }
    scratch.best[..buf_len].fill(f32::INFINITY);

    let rd = plane.dir;
    let inv_rd = [
        if rd[0].abs() >= DIR_EPS { 1.0 / rd[0] } else { 0.0 },
        if rd[1].abs() >= DIR_EPS { 1.0 / rd[1] } else { 0.0 },
        if rd[2].abs() >= DIR_EPS { 1.0 / rd[2] } else { 0.0 },
    ];
    let tx = plane.texel;

    for item in &scratch.items {
        let negs = &scratch.item_neg[item.neg_off..item.neg_off + item.neg_len];
        let x_start = item.u0.max(ru0);
        let x_end = item.u1.min(ru1);
        let y_start = item.v0.max(rv0);
        let y_end = item.v1.min(rv1);
        let scale = if item.has_bump { BUMP_STEP_SCALE } else { STEP_SCALE };
        for iy in y_start..=y_end {
            let fv = (iy as f32 + 0.5) * tx;
            let row_off = (iy - rv0) * rw;
            let base_x = plane.origin[0] + plane.up[0] * fv;
            let base_y = plane.origin[1] + plane.up[1] * fv;
            let base_z = plane.origin[2] + plane.up[2] * fv;
            for ix in x_start..=x_end {
                let idx = row_off + (ix - ru0);
                let best_t = scratch.best[idx];
                if item.min_w >= best_t {
                    continue;
                }
                let fu = (ix as f32 + 0.5) * tx;
                let ro = [
                    base_x + plane.right[0] * fu,
                    base_y + plane.right[1] * fu,
                    base_z + plane.right[2] * fu,
                ];
                let Some((t0, t1)) = intersect_aabb(ro, rd, inv_rd, item.clip, 0.0, plane.max_depth.min(best_t)) else {
                    continue;
                };
                if t0 >= best_t {
                    continue;
                }
                let hit = match item.kind {
                    ItemKind::Heightfield(pi) => march_heightfield(scene, &scene.prims[pi], ro, rd, t0, t1),
                    ItemKind::Box { pi, hx, hy, hz, rd: box_rd } => {
                        let p = &scene.prims[pi];
                        match intersect_local_box(p, [-hx, -hy, -hz, hx, hy, hz], ro, rd, t0, t1) {
                            None => None,
                            Some((tb0, _tb1)) if box_rd == 0.0 && negs.is_empty() => Some(tb0),
                            Some((tb0, tb1)) if box_rd == 0.0 => {
                                let hx_p = ro[0] + rd[0] * tb0;
                                let hy_p = ro[1] + rd[1] * tb0;
                                let hz_p = ro[2] + rd[2] * tb0;
                                if !is_cut_out(scene, noise, negs, hx_p, hy_p, hz_p) {
                                    Some(tb0)
                                } else {
                                    march_single(scene, noise, p, negs, ro, rd, tb0, tb1, STEP_SCALE)
                                }
                            }
                            Some((tb0, tb1)) => march_single(scene, noise, p, negs, ro, rd, tb0, tb1, STEP_SCALE),
                        }
                    }
                    ItemKind::Ball { pi, rx, ry, rz, is_sphere } => {
                        let p = &scene.prims[pi];
                        if negs.is_empty() {
                            intersect_ellipsoid(p, rx, ry, rz, is_sphere, ro, rd, t0, t1)
                        } else {
                            march_single(scene, noise, p, negs, ro, rd, t0, t1, STEP_SCALE)
                        }
                    }
                    ItemKind::TubeSeg { seg_idx, .. } => march_tube_seg(scene, seg_idx, ro, rd, t0, t1),
                    ItemKind::Extrude { pi, local_box } => {
                        let p = &scene.prims[pi];
                        intersect_local_box(p, local_box, ro, rd, t0, t1)
                            .and_then(|(tb0, tb1)| march_single(scene, noise, p, negs, ro, rd, tb0, tb1, STEP_SCALE))
                    }
                    ItemKind::Single(pi) => march_single(scene, noise, &scene.prims[pi], negs, ro, rd, t0, t1, scale),
                    ItemKind::Group { pos_off, pos_len, k } => {
                        march_group(scene, noise, &scratch.item_pos[pos_off..pos_off + pos_len], k, negs, ro, rd, t0, t1, scale)
                    }
                };
                if let Some(t) = hit {
                    if t < best_t {
                        scratch.best[idx] = t;
                    }
                }
            }
        }
    }

    let mut min_x = rw;
    let mut max_x = 0usize;
    let mut min_y = rh;
    let mut max_y = 0usize;
    for ly in 0..rh {
        let row_off = ly * rw;
        for lx in 0..rw {
            if scratch.best[row_off + lx].is_finite() {
                if lx < min_x { min_x = lx; }
                if lx > max_x { max_x = lx; }
                if ly < min_y { min_y = ly; }
                if ly > max_y { max_y = ly; }
            }
        }
    }
    if min_x > max_x || min_y > max_y {
        return 0;
    }

    let out_w = max_x - min_x + 1;
    let out_h = max_y - min_y + 1;
    let out_len = out_w * out_h;
    let byte_off = arena.alloc_out(out_len * core::mem::size_of::<f32>(), 4);
    let dst = unsafe {
        core::slice::from_raw_parts_mut(arena.out_base_mut_ptr().add(byte_off) as *mut f32, out_len)
    };
    for oy in 0..out_h {
        let src_off = (min_y + oy) * rw + min_x;
        let dst_off = oy * out_w;
        dst[dst_off..dst_off + out_w].copy_from_slice(&scratch.best[src_off..src_off + out_w]);
    }

    scratch.x0 = (ru0 + min_x) as u32;
    scratch.y0 = (rv0 + min_y) as u32;
    scratch.width = out_w as u32;
    scratch.height = out_h as u32;
    scratch.out_off = byte_off;
    scratch.out_len = out_len;
    out_len as u32
}
