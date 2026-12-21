pub mod arena;
pub mod claims;
pub mod grid;
pub mod post;
pub mod schema;
pub mod sdf;
pub mod shade;

use std::cell::RefCell;

use arena::Arena;
use claims::ClaimsState;
use grid::SpatialGrid;
use post::PostScratch;
use sdf::{Prim, Scene, INFINITE_SOLID_RADIUS};
use shade::{shade_and_pack, BuilderNoise};

#[derive(Clone, Copy)]
pub struct BakeWindow {
    pub mode: u32,
    pub keep: [f32; 4],
    pub near: [f32; 6],
    pub sun_k: f32,
}

pub struct BakeScratch {
    claims: ClaimsState,
    layer_grids: Vec<SpatialGrid>,
    pos_buf: Vec<usize>,
    neg_buf: Vec<usize>,
    active_map: Vec<usize>,
    pub out_data: Vec<f32>,
    pub out_normals: Vec<f32>,
    pub out_owners: Vec<u32>,
}

impl BakeScratch {
    pub const fn new() -> Self {
        Self {
            claims: ClaimsState::new(),
            layer_grids: Vec::new(),
            pos_buf: Vec::new(),
            neg_buf: Vec::new(),
            active_map: Vec::new(),
            out_data: Vec::new(),
            out_normals: Vec::new(),
            out_owners: Vec::new(),
        }
    }
}

impl Default for BakeScratch {
    fn default() -> Self {
        Self::new()
    }
}

struct EngineState {
    arena: Arena,
    bake: BakeScratch,
    scratch: PostScratch,
    level_meta: Vec<u32>,
    scene: Option<Scene>,
    noise: Option<BuilderNoise>,
}

impl EngineState {
    const fn new() -> Self {
        Self {
            arena: Arena::new(),
            bake: BakeScratch::new(),
            scratch: PostScratch::new(),
            level_meta: Vec::new(),
            scene: None,
            noise: None,
        }
    }
}

thread_local! {
    static STATE: RefCell<EngineState> = const { RefCell::new(EngineState::new()) };
}

fn with_state<R>(f: impl FnOnce(&mut EngineState) -> R) -> R {
    STATE.with(|cell| f(&mut cell.borrow_mut()))
}

#[inline]
fn prim_reaches(p: &Prim, mode: u32, nx0: f32, ny0: f32, nz0: f32, nx1: f32, ny1: f32, nz1: f32) -> bool {
    if p.br > INFINITE_SOLID_RADIUS {
        return true;
    }
    let r = p.br + p.k;
    if mode == 2 {
        return p.bc[0] - r < nx0
            || p.bc[0] + r >= nx1
            || p.bc[1] - r < ny0
            || p.bc[1] + r >= ny1
            || p.bc[2] - r < nz0
            || p.bc[2] + r >= nz1;
    }
    p.bc[0] + r >= nx0
        && p.bc[0] - r <= nx1
        && p.bc[1] + r >= ny0
        && p.bc[1] - r <= ny1
        && p.bc[2] + r >= nz0
        && p.bc[2] - r <= nz1
}

#[no_mangle]
pub extern "C" fn alloc(size: usize, align: usize) -> *mut u8 {
    with_state(|state| state.arena.alloc(size, align))
}

#[no_mangle]
pub extern "C" fn reset() {
    with_state(|state| {
        state.arena.reset();
        state.level_meta.clear();
    });
}

#[no_mangle]
pub extern "C" fn load_scene(ptr: *const u8, len: usize) -> u32 {
    if ptr.is_null() || len < 8 {
        return 0;
    }
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    let magic = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let version = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    if magic != schema::MAGIC || version != schema::VERSION {
        return 0;
    }
    with_state(|state| {
        state.arena.set_scene(bytes);
        if let Some(parsed) = Scene::parse(bytes) {
            let seed = parsed.seed;
            let reuse_noise = state.scene.as_ref().is_some_and(|s| s.seed == seed) && state.noise.is_some();
            if !reuse_noise {
                state.noise = Some(BuilderNoise::new(seed));
            }
            state.scene = Some(parsed);
            1
        } else {
            state.scene = None;
            0
        }
    })
}

#[no_mangle]
pub extern "C" fn bake_out_data_ptr() -> *const f32 {
    with_state(|state| state.bake.out_data.as_ptr())
}

#[no_mangle]
pub extern "C" fn bake_out_normals_ptr() -> *const f32 {
    with_state(|state| state.bake.out_normals.as_ptr())
}

#[no_mangle]
pub extern "C" fn bake_out_owners_ptr() -> *const u32 {
    with_state(|state| state.bake.out_owners.as_ptr())
}

pub fn bake_window(
    scene: &Scene,
    noise: &BuilderNoise,
    state: &mut BakeScratch,
    window: BakeWindow,
) -> usize {
    state.out_data.clear();
    state.out_normals.clear();
    state.out_owners.clear();

    let layer_count = scene.layers.len();
    if layer_count == 0 {
        return 0;
    }
    while state.layer_grids.len() < layer_count {
        state.layer_grids.push(SpatialGrid::new());
    }
    state.active_map.clear();

    let window_mode = window.mode;
    let [kx0, kz0, kx1, kz1] = window.keep;
    let [nx0, ny0, nz0, nx1, ny1, nz1] = window.near;
    let window_keep = match window_mode {
        1 => Some([kx0, kz0, kx1, kz1]),
        _ => None,
    };
    let box_window = if window_mode == 1 { Some([kx0, kz0, kx1, kz1]) } else { None };
    let use_window = window_mode != 0;

    for li in 0..layer_count {
        let lr = scene.layers[li];
        state.pos_buf.clear();
        state.neg_buf.clear();
        for pi in lr.pos_start..lr.pos_end {
            if !use_window || prim_reaches(&scene.prims[pi], window_mode, nx0, ny0, nz0, nx1, ny1, nz1) {
                state.pos_buf.push(pi);
            }
        }
        if state.pos_buf.is_empty() {
            continue;
        }
        for ni in lr.neg_start..lr.neg_end {
            if !use_window || prim_reaches(&scene.prims[ni], window_mode, nx0, ny0, nz0, nx1, ny1, nz1) {
                state.neg_buf.push(ni);
            }
        }
        let grid = &mut state.layer_grids[state.active_map.len()];
        grid.build(scene, &state.pos_buf, &state.neg_buf, window_keep);
        if grid.has_positive {
            state.active_map.push(li);
        }
    }

    let active_count = state.active_map.len();
    if active_count == 0 {
        return 0;
    }

    let hash_bits = if use_window { 12 } else { 16 };
    let margin = schema::CLAIM_PROBE + schema::CLAIM_TOUCH;
    state.claims.reset(hash_bits, active_count);
    for ai in 0..active_count {
        let g = &state.layer_grids[ai];
        state.claims.layers.set_layer(
            ai,
            g.lo[0] - margin,
            g.lo[1] - margin,
            g.lo[2] - margin,
            g.hi[0] + margin,
            g.hi[1] + margin,
            g.hi[2] + margin,
            g.everywhere,
            g.has_positive,
        );
    }
    state.claims.layers.build_grid();

    let effective_sun_k = if window.sun_k.is_finite() { window.sun_k } else { scene.sun_k };
    let probe = schema::CLAIM_PROBE;
    let half_probe = schema::CLAIM_HALF_PROBE;
    let touch = schema::CLAIM_TOUCH;
    let surface_eps = schema::CLAIM_SURFACE_EPS;
    let check_x = |x: f32, z: f32| -> bool {
        if window_mode == 1 {
            x >= kx0 && x < kx1 && z >= kz0 && z < kz1
        } else {
            true
        }
    };

    for current in 0..active_count {
        let grid = &state.layer_grids[current];
        let pos_count = grid.pos_indices.len();
        let neg_count = grid.neg_indices.len();
        for slot in 0..(pos_count + neg_count) {
            let pi = if slot < pos_count {
                grid.pos_indices[slot]
            } else {
                grid.neg_indices[slot - pos_count]
            };
            let p = &scene.prims[pi];
            let Some(mat) = scene.material(p.mat_id) else {
                continue;
            };
            if mat.is_skip() {
                continue;
            }
            if window_mode == 2 && p.opcode == schema::OP_HEIGHTFIELD {
                continue;
            }
            if window_mode == 1 && p.br < INFINITE_SOLID_RADIUS {
                if p.bc[0] + p.br < kx0 || p.bc[0] - p.br > kx1
                    || p.bc[2] + p.br < kz0 || p.bc[2] - p.br > kz1
                {
                    continue;
                }
            }
            let res = p.res;
            let tout = res * 0.7;
            let tin = res * 0.7 + p.k * 0.4;
            let half_res = res * 0.5;
            let sample_res = res;

            let pull_pad = res * 0.7 + 0.1;
            scene.sample_prim(p, sample_res, box_window, &mut |mut x, mut y, mut z| {
                if !check_x(x, z) {
                    return;
                }
                if window_mode == 2
                    && x > nx0 + pull_pad && x < nx1 - pull_pad
                    && y > ny0 + pull_pad && y < ny1 - pull_pad
                    && z > nz0 + pull_pad && z < nz1 - pull_pad
                {
                    return;
                }
                let mut hit = grid.field(scene, x, y, z);
                if hit.d > tout || hit.d < -tin {
                    return;
                }
                for _ in 0..7 {
                    if hit.d.abs() <= 0.004 {
                        break;
                    }
                    let (g, gm) = grid.grad(scene, x, y, z, &hit, 0.012);
                    let st = hit.d / gm;
                    x -= g[0] * st;
                    y -= g[1] * st;
                    z -= g[2] * st;
                    hit = grid.field(scene, x, y, z);
                }
                if hit.d.abs() > half_res || hit.d.abs() >= surface_eps {
                    return;
                }
                let (n, _) = grid.grad(scene, x, y, z, &hit, 0.012);
                let nx = n[0];
                let ny = n[1];
                let nz = n[2];
                if hit.own == usize::MAX {
                    return;
                }
                let source_idx = if hit.own_neg != usize::MAX {
                    let neg_p = &scene.prims[hit.own_neg];
                    if scene.material(neg_p.mat_id).is_some_and(|m| m.ramp_len > 0) {
                        hit.own_neg
                    } else {
                        hit.own
                    }
                } else {
                    hit.own
                };
                let source = &scene.prims[source_idx];
                let eff_mat_id = if source.opcode == schema::OP_CUT {
                    scene.cut_material_at(source, x, y, z)
                } else {
                    source.mat_id
                };
                let Some(eff_mat) = scene.material(eff_mat_id) else {
                    return;
                };
                if eff_mat.ramp_len == 0 || eff_mat.is_skip() {
                    return;
                }

                let cand_count = state.claims.check_point(x, y, z, nx, ny, nz);
                if cand_count < 0 {
                    return;
                }
                if cand_count > 0 {
                    let cands = state.claims.layers.candidates_slice(cand_count as usize);
                    let px = x + nx * probe;
                    let py = y + ny * probe;
                    let pz = z + nz * probe;
                    for &cand_u32 in cands {
                        let ci = cand_u32 as usize;
                        let cg = &state.layer_grids[ci];
                        if ci == current {
                            if cg.field_dist(scene, px, py, pz) < -half_probe {
                                return;
                            }
                            continue;
                        }
                        let other = cg.field_dist(scene, x, y, z);
                        if other < -touch {
                            return;
                        }
                        if other < half_probe && cg.field_dist(scene, px, py, pz) < -half_probe {
                            return;
                        }
                    }
                }

                let has_mt = (source.flags & schema::FLAG_HAS_MAX_THICKNESS) != 0;
                shade_and_pack(
                    scene,
                    grid,
                    noise,
                    eff_mat,
                    res,
                    source.max_thickness,
                    has_mt,
                    effective_sun_k,
                    x, y, z, nx, ny, nz,
                    source.owner_id,
                    &mut state.out_data,
                    &mut state.out_normals,
                    &mut state.out_owners,
                );
                state.claims.dabs.add(x, y, z, nx, ny, nz, res);
            });
        }
    }

    state.out_owners.len()
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn bake_tile(
    _seed: u32,
    window_mode: u32,
    kx0: f32,
    kz0: f32,
    kx1: f32,
    kz1: f32,
    nx0: f32,
    ny0: f32,
    nz0: f32,
    nx1: f32,
    ny1: f32,
    nz1: f32,
    sun_k: f32,
) -> u32 {
    with_state(|state| {
        let (Some(scene), Some(noise)) = (state.scene.as_ref(), state.noise.as_ref()) else {
            state.bake.out_data.clear();
            state.bake.out_normals.clear();
            state.bake.out_owners.clear();
            return 0;
        };
        let window = BakeWindow {
            mode: window_mode,
            keep: [kx0, kz0, kx1, kz1],
            near: [nx0, ny0, nz0, nx1, ny1, nz1],
            sun_k,
        };
        bake_window(scene, noise, &mut state.bake, window) as u32
    })
}

#[no_mangle]
pub extern "C" fn post_process(
    data_ptr: *mut f32,
    normals_ptr: *mut f32,
    owners_ptr: *mut u32,
    count: usize,
    generate_lods: u32,
) -> u32 {
    if count == 0 || data_ptr.is_null() || normals_ptr.is_null() || owners_ptr.is_null() {
        with_state(|state| {
            state.arena.reset_out();
            state.level_meta.clear();
        });
        return 0;
    }
    let (data, normals, owners) = unsafe {
        (
            std::slice::from_raw_parts_mut(data_ptr, count * schema::SPLAT_STRIDE),
            std::slice::from_raw_parts_mut(normals_ptr, count * schema::NORMAL_STRIDE),
            std::slice::from_raw_parts_mut(owners_ptr, count),
        )
    };
    with_state(|state| {
        post::post_process(
            data,
            normals,
            owners,
            count,
            generate_lods != 0,
            &mut state.arena,
            &mut state.scratch,
            &mut state.level_meta,
        )
    })
}

#[no_mangle]
pub extern "C" fn post_level_meta_ptr() -> *const u32 {
    with_state(|state| state.level_meta.as_ptr())
}

#[no_mangle]
pub extern "C" fn claims_reset(hash_bits: u32, layer_count: u32) {
    with_state(|state| state.bake.claims.reset(hash_bits, layer_count as usize));
}

#[no_mangle]
pub extern "C" fn claims_set_layer(
    idx: u32,
    lo_x: f32,
    lo_y: f32,
    lo_z: f32,
    hi_x: f32,
    hi_y: f32,
    hi_z: f32,
    is_global: u32,
    has_positive: u32,
) {
    with_state(|state| {
        state.bake.claims.layers.set_layer(
            idx as usize,
            lo_x,
            lo_y,
            lo_z,
            hi_x,
            hi_y,
            hi_z,
            is_global != 0,
            has_positive != 0,
        );
    });
}

#[no_mangle]
pub extern "C" fn claims_build_grid() {
    with_state(|state| state.bake.claims.layers.build_grid());
}

#[no_mangle]
pub extern "C" fn claims_dab_add(
    x: f32,
    y: f32,
    z: f32,
    nx: f32,
    ny: f32,
    nz: f32,
    spacing: f32,
) {
    with_state(|state| state.bake.claims.dabs.add(x, y, z, nx, ny, nz, spacing));
}

#[no_mangle]
pub extern "C" fn claims_dab_covers(
    x: f32,
    y: f32,
    z: f32,
    nx: f32,
    ny: f32,
    nz: f32,
) -> u32 {
    with_state(|state| state.bake.claims.dabs.covers(x, y, z, nx, ny, nz) as u32)
}

#[no_mangle]
pub extern "C" fn claims_query_layers(x: f32, y: f32, z: f32) -> u32 {
    with_state(|state| state.bake.claims.layers.query_candidates(x, y, z) as u32)
}

#[no_mangle]
pub extern "C" fn claims_check_point(
    x: f32,
    y: f32,
    z: f32,
    nx: f32,
    ny: f32,
    nz: f32,
) -> i32 {
    with_state(|state| state.bake.claims.check_point(x, y, z, nx, ny, nz))
}

#[no_mangle]
pub extern "C" fn claims_candidates_ptr() -> *const u32 {
    with_state(|state| state.bake.claims.layers.candidates_ptr())
}
