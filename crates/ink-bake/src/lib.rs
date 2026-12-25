pub mod arena;
pub mod assets;
pub mod claims;
pub mod first_hit;
pub mod gpu_scene;
pub mod grid;
pub mod ground;
pub mod moon_casters;
pub mod post;
pub mod record;
pub mod schema;
pub mod sdf;
pub mod search_grid;
pub mod shade;
pub mod tiles;

use std::cell::RefCell;

use arena::Arena;
use assets::{evaluate, Expansion, Value};
use claims::ClaimsState;
use first_hit::{compute_first_hit, FirstHitPlane, FirstHitScratch};
use gpu_scene::{Buffer, GpuScene};
use grid::{FieldHit, SpatialGrid};
use ground::{ground_heights, DeltaGrid, Deltas, GroundGrid, Rooms};
use moon_casters::{AimedCasters, MoonCasters, MoonFrame};
use post::PostScratch;
use sdf::{Material, Prim, Scene, INFINITE_SOLID_RADIUS};
use shade::{shade_and_pack, BuilderNoise, Splats};
use tiles::{is_tiled, TileBaker};

// How far `near` reaches beyond the window itself.
pub const INFLUENCE_MARGIN: f32 = 4.0;

#[derive(Clone, Copy)]
pub struct BakeWindow {
    pub mode: u32,
    pub keep: [f32; 4],
    pub near: [f32; 6],
}

pub struct BakeScratch {
    claims: ClaimsState,
    layer_grids: Vec<SpatialGrid>,
    pos_buf: Vec<usize>,
    neg_buf: Vec<usize>,
    active_map: Vec<usize>,
    pub out: Splats,
}

impl BakeScratch {
    pub const fn new() -> Self {
        Self {
            claims: ClaimsState::new(),
            layer_grids: Vec::new(),
            pos_buf: Vec::new(),
            neg_buf: Vec::new(),
            active_map: Vec::new(),
            out: Splats { data: Vec::new(), owners: Vec::new() },
        }
    }
}

impl Default for BakeScratch {
    fn default() -> Self {
        Self::new()
    }
}

struct PartitionScratch {
    splat_dense: Vec<i32>,
    tile_to_dense: Vec<i32>,
    pop_tiles: Vec<u32>,
    tile_counts: Vec<u32>,
    tile_offsets: Vec<u32>,
    tile_cursor: Vec<u32>,
    part_data: Vec<u32>,
    part_owners: Vec<u32>,
    owner_map: Vec<i32>,
    owner_touched: Vec<u32>,
    owner_ids: Vec<u32>,
    tile_meta: Vec<u32>,
    page_bounds: Vec<f64>,
    lod_records: Vec<post::LevelRecord>,
    tile_lod_counts: Vec<u32>,
    tile_owner_spans: Vec<(u32, u32)>,
    tile_bounds_spans: Vec<(u32, u32)>,
}

impl PartitionScratch {
    const fn new() -> Self {
        Self {
            splat_dense: Vec::new(),
            tile_to_dense: Vec::new(),
            pop_tiles: Vec::new(),
            tile_counts: Vec::new(),
            tile_offsets: Vec::new(),
            tile_cursor: Vec::new(),
            part_data: Vec::new(),
            part_owners: Vec::new(),
            owner_map: Vec::new(),
            owner_touched: Vec::new(),
            owner_ids: Vec::new(),
            tile_meta: Vec::new(),
            page_bounds: Vec::new(),
            lod_records: Vec::new(),
            tile_lod_counts: Vec::new(),
            tile_owner_spans: Vec::new(),
            tile_bounds_spans: Vec::new(),
        }
    }
}

struct EngineState {
    arena: Arena,
    bake: BakeScratch,
    first_hit: FirstHitScratch,
    scratch: PostScratch,
    part: PartitionScratch,
    level_meta: Vec<u32>,
    level_bounds: Vec<f64>,
    gpu_scene: GpuScene,
    moon_casters: MoonCasters,
    aimed_casters: AimedCasters,
    ground: Vec<f32>,
    asset_programs: Vec<Vec<f64>>,
    asset_leaves: Vec<f64>,
    asset_summary: Vec<f64>,
    buffers: Vec<Buffer>,
    scene: Option<Scene>,
    noise: Option<BuilderNoise>,
}

impl EngineState {
    const fn new() -> Self {
        Self {
            arena: Arena::new(),
            bake: BakeScratch::new(),
            first_hit: FirstHitScratch::new(),
            scratch: PostScratch::new(),
            part: PartitionScratch::new(),
            level_meta: Vec::new(),
            level_bounds: Vec::new(),
            gpu_scene: GpuScene::new(),
            moon_casters: MoonCasters::new(),
            aimed_casters: AimedCasters::new(),
            ground: Vec::new(),
            asset_programs: Vec::new(),
            asset_leaves: Vec::new(),
            asset_summary: Vec::new(),
            buffers: Vec::new(),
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
pub extern "C" fn bake_out_data_ptr() -> *const u32 {
    with_state(|state| state.bake.out.data.as_ptr())
}

#[no_mangle]
pub extern "C" fn bake_out_owners_ptr() -> *const u32 {
    with_state(|state| state.bake.out.owners.as_ptr())
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn first_hit_map(
    dir_x: f32,
    dir_y: f32,
    dir_z: f32,
    plane_ox: f32,
    plane_oy: f32,
    plane_oz: f32,
    plane_rx: f32,
    plane_ry: f32,
    plane_rz: f32,
    plane_ux: f32,
    plane_uy: f32,
    plane_uz: f32,
    plane_w: u32,
    plane_h: u32,
    max_depth: f32,
    texel: f32,
    reg_x0: f32,
    reg_y0: f32,
    reg_z0: f32,
    reg_x1: f32,
    reg_y1: f32,
    reg_z1: f32,
) -> u32 {
    with_state(|state| {
        let (Some(scene), Some(noise)) = (state.scene.as_ref(), state.noise.as_ref()) else {
            state.first_hit.width = 0;
            state.first_hit.height = 0;
            state.first_hit.out_len = 0;
            return 0;
        };
        let plane = FirstHitPlane {
            origin: [plane_ox, plane_oy, plane_oz],
            right: [plane_rx, plane_ry, plane_rz],
            up: [plane_ux, plane_uy, plane_uz],
            dir: [dir_x, dir_y, dir_z],
            width: plane_w,
            height: plane_h,
            max_depth,
            texel,
        };
        compute_first_hit(
            scene,
            noise,
            &mut state.bake,
            &mut state.arena,
            &mut state.first_hit,
            &plane,
            [reg_x0, reg_y0, reg_z0, reg_x1, reg_y1, reg_z1],
        )
    })
}

#[no_mangle]
pub extern "C" fn first_hit_x0() -> u32 {
    with_state(|state| state.first_hit.x0)
}

#[no_mangle]
pub extern "C" fn first_hit_y0() -> u32 {
    with_state(|state| state.first_hit.y0)
}

#[no_mangle]
pub extern "C" fn first_hit_width() -> u32 {
    with_state(|state| state.first_hit.width)
}

#[no_mangle]
pub extern "C" fn first_hit_height() -> u32 {
    with_state(|state| state.first_hit.height)
}

#[no_mangle]
pub extern "C" fn first_hit_depths_ptr() -> *const f32 {
    with_state(|state| unsafe {
        state.arena.out_base_ptr().add(state.first_hit.out_off) as *const f32
    })
}

#[inline]
pub(crate) fn painted_by<'a>(scene: &'a Scene, noise: &BuilderNoise, hit: &FieldHit, [x, y, z]: [f32; 3]) -> Option<(&'a Prim, &'a Material)> {
    if hit.own == usize::MAX {
        return None;
    }
    let is_painted = |index: usize| scene.material(scene.prims[index].mat_id).is_some_and(|m| m.ramp_len > 0);
    let source = &scene.prims[if hit.own_neg != usize::MAX && is_painted(hit.own_neg) { hit.own_neg } else { hit.own }];
    let mat_id = if source.opcode == schema::OP_CUT {
        scene.cut_material_at(source, noise, x, y, z)
    } else {
        source.mat_id
    };
    let mat = scene.material(mat_id)?;
    (mat.ramp_len > 0 && !mat.is_skip()).then_some((source, mat))
}

#[inline]
pub(crate) fn is_claimed(
    scene: &Scene,
    noise: &BuilderNoise,
    grids: &[SpatialGrid],
    candidates: &[u32],
    current: usize,
    [x, y, z]: [f32; 3],
    n: [f32; 3],
) -> bool {
    let probe = schema::CLAIM_PROBE;
    let half_probe = schema::CLAIM_HALF_PROBE;
    let (px, py, pz) = (x + n[0] * probe, y + n[1] * probe, z + n[2] * probe);
    candidates.iter().any(|&candidate| {
        let index = candidate as usize;
        let grid = &grids[index];
        let is_buried = || grid.field_dist(scene, noise, px, py, pz) < -half_probe;
        if index == current {
            return is_buried();
        }
        let other = grid.field_dist(scene, noise, x, y, z);
        other < -schema::CLAIM_TOUCH || (other < half_probe && is_buried())
    })
}

pub fn bake_window(
    scene: &Scene,
    noise: &BuilderNoise,
    state: &mut BakeScratch,
    window: BakeWindow,
) -> usize {
    state.out.data.clear();
    state.out.owners.clear();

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
            if is_tiled(scene, p) {
                let mut baker = TileBaker {
                    scene,
                    noise,
                    grids: &state.layer_grids[..active_count],
                    layers: &mut state.claims.layers,
                    current,
                    bounds: (window_mode == 1).then(|| {
                        let m = INFLUENCE_MARGIN;
                        [nx0 + m, ny0 + m, nz0 + m, nx1 - m, ny1 - m, nz1 - m]
                    }),
                };
                baker.bake(pi, &mut state.out);
                continue;
            }
            let res = p.res;
            let bump = p.bump_amp;
            let reach = p.reach;
            let is_whole = (p.flags & schema::FLAG_WHOLE) != 0;
            let tout = res * 0.7 + bump + reach;
            let tin = res * 0.7 + bump + p.k * 0.4 + reach;
            let half_res = res * 0.5;
            let sample_res = if bump > 0.0 { res * 0.8 } else { res };

            let pull_pad = res * 0.7 + 0.1;
            scene.sample_prim(p, noise, sample_res, box_window, &mut |mut x, mut y, mut z| {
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
                if is_whole {
                    let e = 0.012f32;
                    let mut d = scene.eval_prim(p, noise, x, y, z);
                    let mut nx = 0.0f32;
                    let mut ny = 1.0f32;
                    let mut nz = 0.0f32;
                    for _ in 0..6 {
                        nx = scene.eval_prim(p, noise, x + e, y, z) - d;
                        ny = scene.eval_prim(p, noise, x, y + e, z) - d;
                        nz = scene.eval_prim(p, noise, x, y, z + e) - d;
                        let l = (nx * nx + ny * ny + nz * nz).sqrt();
                        let inv = if l == 0.0 { 1.0 } else { 1.0 / l };
                        nx *= inv;
                        ny *= inv;
                        nz *= inv;
                        if d.abs() < 0.004 {
                            break;
                        }
                        let st = d / (l / e).max(0.6);
                        x -= nx * st;
                        y -= ny * st;
                        z -= nz * st;
                        d = scene.eval_prim(p, noise, x, y, z);
                    }
                    if d.abs() > half_res {
                        return;
                    }
                    let eff_mat_id = if p.opcode == schema::OP_CUT {
                        scene.cut_material_at(p, noise, x, y, z)
                    } else {
                        p.mat_id
                    };
                    let Some(eff_mat) = scene.material(eff_mat_id) else {
                        return;
                    };
                    if eff_mat.ramp_len == 0 || eff_mat.is_skip() {
                        return;
                    }
                    let has_mt = (p.flags & schema::FLAG_HAS_MAX_THICKNESS) != 0;
                    shade_and_pack(
                        scene,
                        grid,
                        noise,
                        eff_mat,
                        res,
                        p.max_thickness,
                        has_mt,
                        x, y, z, nx, ny, nz,
                        p.owner_id,
                        &mut state.out,
                    );
                    state.claims.dabs.add(x, y, z, nx, ny, nz, res);
                    return;
                }
                if reach > 0.0 {
                    let e = 0.006f32;
                    for _ in 0..8 {
                        let d0 = scene.eval_prim(p, noise, x, y, z);
                        if d0.abs() < 0.002 {
                            break;
                        }
                        let gx = scene.eval_prim(p, noise, x + e, y, z) - d0;
                        let gy = scene.eval_prim(p, noise, x, y + e, z) - d0;
                        let gz = scene.eval_prim(p, noise, x, y, z + e) - d0;
                        let gl = (gx * gx + gy * gy + gz * gz).sqrt();
                        let inv = if gl == 0.0 { 1.0 } else { 1.0 / gl };
                        let st = d0 / (gl / e).max(0.6);
                        x -= gx * inv * st;
                        y -= gy * inv * st;
                        z -= gz * inv * st;
                    }
                }
                let mut hit = grid.field(scene, noise, x, y, z);
                if hit.d > tout || hit.d < -tin {
                    return;
                }
                for _ in 0..7 {
                    if hit.d.abs() <= 0.004 {
                        break;
                    }
                    let (g, gm) = grid.grad(scene, noise, x, y, z, &hit, 0.012);
                    let st = hit.d / gm;
                    x -= g[0] * st;
                    y -= g[1] * st;
                    z -= g[2] * st;
                    hit = grid.field(scene, noise, x, y, z);
                }
                if hit.d.abs() > half_res || hit.d.abs() >= surface_eps {
                    return;
                }
                let (n, _) = grid.grad(scene, noise, x, y, z, &hit, 0.012);
                let nx = n[0];
                let ny = n[1];
                let nz = n[2];
                let Some((source, eff_mat)) = painted_by(scene, noise, &hit, [x, y, z]) else {
                    return;
                };

                let cand_count = state.claims.check_point(x, y, z, nx, ny, nz);
                if cand_count < 0 {
                    return;
                }
                if cand_count > 0 {
                    let cands = state.claims.layers.candidates_slice(cand_count as usize);
                    if is_claimed(scene, noise, &state.layer_grids, cands, current, [x, y, z], n) {
                        return;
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
                    x, y, z, nx, ny, nz,
                    source.owner_id,
                    &mut state.out,
                );
                state.claims.dabs.add(x, y, z, nx, ny, nz, res);
            });
        }
    }

    state.out.owners.len()
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn bake_tile(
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
) -> u32 {
    with_state(|state| {
        let (Some(scene), Some(noise)) = (state.scene.as_ref(), state.noise.as_ref()) else {
            state.bake.out.data.clear();
            state.bake.out.owners.clear();
            return 0;
        };
        let window = BakeWindow {
            mode: window_mode,
            keep: [kx0, kz0, kx1, kz1],
            near: [nx0, ny0, nz0, nx1, ny1, nz1],
        };
        bake_window(scene, noise, &mut state.bake, window) as u32
    })
}

#[no_mangle]
pub extern "C" fn post_process(
    data_ptr: *mut u32,
    owners_ptr: *mut u32,
    count: usize,
    generate_lods: u32,
) -> u32 {
    if count == 0 || data_ptr.is_null() || owners_ptr.is_null() {
        with_state(|state| {
            state.arena.reset_out();
            state.level_meta.clear();
        });
        return 0;
    }
    let (data, owners) = unsafe {
        (
            std::slice::from_raw_parts_mut(data_ptr, count * schema::SPLAT_WORDS),
            std::slice::from_raw_parts_mut(owners_ptr, count),
        )
    };
    with_state(|state| {
        post::post_process(
            data,
            owners,
            count,
            generate_lods != 0,
            &mut state.arena,
            &mut state.scratch,
            &mut state.level_meta,
            &mut state.level_bounds,
        )
    })
}

#[no_mangle]
pub extern "C" fn post_level_meta_ptr() -> *const u32 {
    with_state(|state| state.level_meta.as_ptr())
}

#[no_mangle]
pub extern "C" fn post_bounds_ptr() -> *const f64 {
    with_state(|state| state.level_bounds.as_ptr())
}

#[no_mangle]
pub extern "C" fn part_tile_meta_ptr() -> *const u32 {
    with_state(|state| state.part.tile_meta.as_ptr())
}

#[no_mangle]
pub extern "C" fn part_owner_ids_ptr() -> *const u32 {
    with_state(|state| state.part.owner_ids.as_ptr())
}

#[no_mangle]
pub extern "C" fn part_bounds_ptr() -> *const f64 {
    with_state(|state| state.part.page_bounds.as_ptr())
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn partition_baked_tiles(
    lb_x0: f32,
    lb_y0: f32,
    lb_z0: f32,
    lb_x1: f32,
    lb_y1: f32,
    lb_z1: f32,
    gx0: f32,
    gy0: f32,
    gz0: f32,
    cols: u32,
    rows: u32,
    layers: u32,
    tile_size: f32,
    height_band: f32,
    sky_id: u32,
    filter_mode: u32,
    f_c0: u32,
    f_c1: u32,
    f_r0: u32,
    f_r1: u32,
    f_l0: u32,
    f_l1: u32,
    coarse_levels: u32,
) -> u32 {
    with_state(|state| {
        let n = state.bake.out.owners.len();
        state.part.tile_meta.clear();
        state.part.owner_ids.clear();
        state.part.page_bounds.clear();
        state.arena.reset_out();
        if n == 0 {
            return 0;
        }

        let max_tile_slots = (sky_id as usize).saturating_add(1);
        if state.part.tile_to_dense.len() < max_tile_slots {
            state.part.tile_to_dense.resize(max_tile_slots, -1);
        }
        if state.part.splat_dense.len() < n {
            state.part.splat_dense.resize(n, -1);
        }
        state.part.pop_tiles.clear();
        state.part.tile_counts.clear();

        let inv_tile = 1.0 / tile_size;
        let inv_band = 1.0 / height_band;
        let cols_i = cols as i32;
        let rows_i = rows as i32;
        let layers_i = layers as i32;
        let src_data = &state.bake.out.data;
        let src_owners = &state.bake.out.owners;
        let stride = schema::SPLAT_WORDS;

        for i in 0..n {
            let off = i * stride;
            let x = f32::from_bits(src_data[off]);
            let y = f32::from_bits(src_data[off + 1]);
            let z = f32::from_bits(src_data[off + 2]);
            let t = if x < lb_x0 || x >= lb_x1 || z < lb_z0 || z >= lb_z1 || y < lb_y0 || y >= lb_y1 {
                sky_id
            } else {
                let c = ((x - gx0) * inv_tile).floor() as i32;
                let r = ((z - gz0) * inv_tile).floor() as i32;
                let l = ((y - gy0) * inv_band).floor() as i32;
                if c < 0 || c >= cols_i || r < 0 || r >= rows_i || l < 0 || l >= layers_i {
                    sky_id
                } else {
                    ((l as u32) * rows + (r as u32)) * cols + (c as u32)
                }
            };

            let accepted = match filter_mode {
                0 => true,
                1 => t == f_c0,
                2 => {
                    if t == sky_id {
                        false
                    } else {
                        let c = t % cols;
                        let r = (t / cols) % rows;
                        let l = t / (cols * rows);
                        c >= f_c0 && c <= f_c1 && r >= f_r0 && r <= f_r1 && l >= f_l0 && l <= f_l1
                    }
                }
                _ => false,
            };
            if !accepted {
                state.part.splat_dense[i] = -1;
                continue;
            }
            let slot = t as usize;
            let mut dense = state.part.tile_to_dense[slot];
            if dense < 0 {
                dense = state.part.pop_tiles.len() as i32;
                state.part.tile_to_dense[slot] = dense;
                state.part.pop_tiles.push(t);
                state.part.tile_counts.push(0);
            }
            state.part.tile_counts[dense as usize] += 1;
            state.part.splat_dense[i] = dense;
        }

        for &t in &state.part.pop_tiles {
            state.part.tile_to_dense[t as usize] = -1;
        }

        let pop_count = state.part.pop_tiles.len();
        if pop_count == 0 {
            return 0;
        }

        if state.part.tile_offsets.len() < pop_count + 1 {
            state.part.tile_offsets.resize(pop_count + 1, 0);
        }
        if state.part.tile_cursor.len() < pop_count {
            state.part.tile_cursor.resize(pop_count, 0);
        }
        let mut total = 0u32;
        for d in 0..pop_count {
            state.part.tile_offsets[d] = total;
            state.part.tile_cursor[d] = total;
            total += state.part.tile_counts[d];
        }
        state.part.tile_offsets[pop_count] = total;
        let total_usize = total as usize;

        let need_data = total_usize * stride;
        if state.part.part_data.len() < need_data {
            state.part.part_data.resize(need_data, 0);
        }
        if state.part.part_owners.len() < total_usize {
            state.part.part_owners.resize(total_usize, 0);
        }

        for i in 0..n {
            let dense = state.part.splat_dense[i];
            if dense < 0 {
                continue;
            }
            let d = dense as usize;
            let to = state.part.tile_cursor[d] as usize;
            state.part.tile_cursor[d] = (to + 1) as u32;
            let src_d = i * stride;
            let dst_d = to * stride;
            state.part.part_data[dst_d..dst_d + stride].copy_from_slice(&src_data[src_d..src_d + stride]);
            state.part.part_owners[to] = src_owners[i];
        }

        state.part.lod_records.clear();
        state.part.tile_lod_counts.clear();
        state.part.tile_owner_spans.clear();
        state.part.tile_bounds_spans.clear();
        let gen_lods = coarse_levels != 0;

        for d in 0..pop_count {
            let t = state.part.pop_tiles[d];
            let start = state.part.tile_offsets[d] as usize;
            let count = state.part.tile_counts[d] as usize;
            let owners_slice = &mut state.part.part_owners[start..start + count];

            let owner_off = state.part.owner_ids.len() as u32;
            state.part.owner_ids.push(0);
            state.part.owner_touched.clear();
            for o in owners_slice.iter_mut() {
                let g = *o;
                if g == 0 {
                    continue;
                }
                let gi = g as usize;
                if gi >= state.part.owner_map.len() {
                    state.part.owner_map.resize(gi + 1, -1);
                }
                let mut local = state.part.owner_map[gi];
                if local < 0 {
                    local = (state.part.owner_ids.len() as u32 - owner_off) as i32;
                    state.part.owner_map[gi] = local;
                    state.part.owner_touched.push(g);
                    state.part.owner_ids.push(g);
                }
                *o = local as u32;
            }
            for &g in &state.part.owner_touched {
                state.part.owner_map[g as usize] = -1;
            }
            let owner_len = state.part.owner_ids.len() as u32 - owner_off;
            state.part.tile_owner_spans.push((owner_off, owner_len));

            let data_slice = &mut state.part.part_data[start * stride..(start + count) * stride];
            let owners_slice = &mut state.part.part_owners[start..start + count];

            post::order_spatially(data_slice, owners_slice, count, &mut state.scratch);
            let (b_off, b_len) = post::compute_page_bounds_into(data_slice, count, &mut state.part.page_bounds);
            state.part.tile_bounds_spans.push((b_off as u32, b_len as u32));

            let mut lod_count = 0u32;
            if gen_lods && t != sky_id {
                for (&voxel, &voxel_f64) in schema::LOD_VOXELS.iter().zip(schema::LOD_VOXELS_F64.iter()) {
                    if let Some(mut rec) = post::coarsen(
                        data_slice,
                        owners_slice,
                        count,
                        voxel,
                        voxel_f64,
                        &mut state.arena,
                        &mut state.scratch,
                    ) {
                        let lod_base = state.arena.out_base_ptr();
                        let l_data = unsafe {
                            std::slice::from_raw_parts(lod_base.add(rec.data_off) as *const u32, rec.count * stride)
                        };
                        let (lb_off, lb_len) = post::compute_page_bounds_into(l_data, rec.count, &mut state.part.page_bounds);
                        rec.bounds_off = lb_off;
                        rec.bounds_len = lb_len;
                        state.part.lod_records.push(rec);
                        lod_count += 1;
                    }
                }
            }
            state.part.tile_lod_counts.push(lod_count);
        }

        let base_data_ptr = state.part.part_data.as_ptr();
        let base_owners_ptr = state.part.part_owners.as_ptr();
        let lod_base = state.arena.out_base_ptr();
        let mut lod_cursor = 0usize;

        for d in 0..pop_count {
            let t = state.part.pop_tiles[d];
            let start = state.part.tile_offsets[d] as usize;
            let count = state.part.tile_counts[d];
            let (owner_off, owner_len) = state.part.tile_owner_spans[d];
            let (b_off, b_len) = state.part.tile_bounds_spans[d];
            let lod_count = state.part.tile_lod_counts[d];
            unsafe {
                state.part.tile_meta.push(t);
                state.part.tile_meta.push(count);
                state.part.tile_meta.push(base_data_ptr.add(start * stride) as usize as u32);
                state.part.tile_meta.push(base_owners_ptr.add(start) as usize as u32);
                state.part.tile_meta.push(owner_off);
                state.part.tile_meta.push(owner_len);
                state.part.tile_meta.push(b_off);
                state.part.tile_meta.push(b_len);
                state.part.tile_meta.push(lod_count);
                for _ in 0..lod_count {
                    let rec = &state.part.lod_records[lod_cursor];
                    lod_cursor += 1;
                    state.part.tile_meta.push(rec.voxel_bits);
                    state.part.tile_meta.push(rec.count as u32);
                    state.part.tile_meta.push(lod_base.add(rec.data_off) as usize as u32);
                    state.part.tile_meta.push(lod_base.add(rec.owners_off) as usize as u32);
                    state.part.tile_meta.push(rec.bounds_off as u32);
                    state.part.tile_meta.push(rec.bounds_len as u32);
                }
            }
        }

        pop_count as u32
    })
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

impl EngineState {
    fn show(&mut self, buffers: &[Buffer]) -> *const Buffer {
        self.buffers.clear();
        self.buffers.extend(buffers);
        self.buffers.as_ptr()
    }
}

// Prepares the loaded scene for a bake on the GPU. Null if the GPU cannot bake one of its shapes.
#[no_mangle]
pub extern "C" fn gpu_scene_build() -> *const Buffer {
    with_state(|state| {
        let (Some(scene), Some(noise)) = (state.scene.as_ref(), state.noise.as_ref()) else {
            return std::ptr::null();
        };
        if !state.gpu_scene.build(scene, noise) {
            return std::ptr::null();
        }
        let buffers = state.gpu_scene.buffers(scene);
        state.show(&buffers)
    })
}

// Lists what throws a moon shadow in the loaded scene: the casters and their members.
#[no_mangle]
pub extern "C" fn moon_casters_build(regions: *const [f64; 6], region_count: usize) -> *const Buffer {
    let regions = unsafe { std::slice::from_raw_parts(regions, region_count) };
    with_state(|state| {
        let Some(scene) = state.scene.as_ref() else {
            return std::ptr::null();
        };
        state.moon_casters.build(scene, regions);
        let buffers = [Buffer::of(&state.moon_casters.words), Buffer::of(&state.moon_casters.members)];
        state.show(&buffers)
    })
}

#[no_mangle]
pub extern "C" fn moon_casters_aim(casters: *const u32, word_count: usize, frame: *const MoonFrame) -> *const Buffer {
    let (casters, frame) = unsafe { (std::slice::from_raw_parts(casters, word_count), &*frame) };
    with_state(|state| {
        state.aimed_casters.aim(casters, frame);
        let buffers = [Buffer::of(&state.aimed_casters.words), Buffer::of(std::slice::from_ref(&state.aimed_casters.blocks))];
        state.show(&buffers)
    })
}

// The heights of a ground grid, row by row. `delta_grid` may be null.
#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn ground_heights_build(
    grid: *const GroundGrid,
    stamps: *const f64,
    stamp_floats: usize,
    delta_grid: *const DeltaGrid,
    deltas: *const f32,
    delta_count: usize,
    polys: *const u32,
    poly_words: usize,
    verts: *const f32,
    vert_floats: usize,
) -> *const f32 {
    let (grid, stamps, deltas, rooms) = unsafe {
        (
            &*grid,
            std::slice::from_raw_parts(stamps, stamp_floats),
            delta_grid.as_ref().map(|grid| Deltas { grid, values: std::slice::from_raw_parts(deltas, delta_count) }),
            Rooms { polys: std::slice::from_raw_parts(polys, poly_words), verts: std::slice::from_raw_parts(verts, vert_floats) },
        )
    };
    with_state(|state| {
        ground_heights(grid, stamps, deltas.as_ref(), &rooms, &mut state.ground);
        state.ground.as_ptr()
    })
}

// Keeps the program of an asset until `asset_program_drop`, and returns its number.
#[no_mangle]
pub extern "C" fn asset_program_keep(floats: *const f64, count: usize) -> usize {
    let program = unsafe { std::slice::from_raw_parts(floats, count) }.to_vec();
    with_state(|state| {
        let free = state.asset_programs.iter().position(Vec::is_empty);
        let id = free.unwrap_or(state.asset_programs.len());
        if free.is_none() {
            state.asset_programs.push(Vec::new());
        }
        state.asset_programs[id] = program;
        id
    })
}

#[no_mangle]
pub extern "C" fn asset_program_drop(id: usize) {
    with_state(|state| state.asset_programs[id] = Vec::new());
}

// Expands an asset into single shapes: their numbers, then how many there are, what went wrong and the box around them.
#[no_mangle]
pub extern "C" fn asset_expand(id: usize, params: *const f64, param_floats: usize) -> *const Buffer {
    let params = unsafe { std::slice::from_raw_parts(params, param_floats) };
    with_state(|state| {
        let leaves = std::mem::take(&mut state.asset_leaves);
        let mut expansion = Expansion::new(&state.asset_programs[id], params, leaves);
        let failure = expansion.run().err();
        state.asset_summary.clear();
        state.asset_summary.push(expansion.leaf_count as f64);
        state.asset_summary.extend(failure.map_or([0.0; 5], |error| error.encoded()));
        state.asset_summary.extend(expansion.span.as_flattened());
        state.asset_leaves = expansion.leaves;
        let buffers = [Buffer::of(&state.asset_leaves), Buffer::of(&state.asset_summary)];
        state.show(&buffers)
    })
}

#[no_mangle]
pub extern "C" fn formula_value(steps: *const f64, step_floats: usize, params: *const f64, param_floats: usize) -> *const f64 {
    let (steps, params) = unsafe { (std::slice::from_raw_parts(steps, step_floats), std::slice::from_raw_parts(params, param_floats)) };
    let params: Vec<Value> = params.chunks_exact(2).map(|param| Value::of(param[0], param[1])).collect();
    with_state(|state| {
        state.asset_summary.clear();
        state.asset_summary.extend(evaluate(steps, &params, &mut Vec::new()).encoded());
        state.asset_summary.as_ptr()
    })
}
