use crate::grid::SpatialGrid;
use crate::schema;
use crate::sdf::{Material, Scene};
use crate::tiles::Patch;

pub const AO_R: f32 = 0.14;
pub const AO_K: f32 = 1.5;
pub const TILE_FLAG: f32 = 8192.0;
pub const JOINT_FLAG: f32 = 16384.0;
const EMISSIVE_FLAG: f32 = 32.0;
const SOLID_ALPHA: f32 = 3.0;
const EDGE_PROBE: f32 = 0.1;
const LEDGE_STEP: f32 = 0.09;
const LEDGE_OUT: f32 = 0.07;
const LEDGE_NEAR: f32 = 0.2;
const MEADOW_FREQ: f32 = 0.7;
const MEADOW_THRESHOLD: f32 = 0.15;
const PATH_REACH_BAND: f32 = 0.3;
const PATH_GRAIN_CELL: f32 = 0.14;
const PATH_EDGE_SPLIT: f32 = 0.5;
const PATH_BARE_SPLIT: f32 = 0.2;
const RIPPLE_SPACING: f32 = 2.4;
const RIPPLE_SHADOW: f32 = 0.3;
const RIPPLE_SLANT: f32 = 0.4;
const RIPPLE_WARP_FREQ: f32 = 0.15;
const RIPPLE_WARP: f32 = 3.0;

struct Mulberry32 {
    a: u32,
}

impl Mulberry32 {
    fn new(seed: u32) -> Self {
        Self { a: seed }
    }

    fn next(&mut self) -> f32 {
        self.a = self.a.wrapping_add(0x6d2b_79f5);
        let mut t = (self.a ^ (self.a >> 15)).wrapping_mul(1 | self.a);
        t = (t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t))) ^ t;
        ((t ^ (t >> 14)) as f64 / 4_294_967_296.0) as f32
    }
}

pub struct BuilderNoise {
    p: [u8; 512],
    g: [f32; 256],
}

impl BuilderNoise {
    pub fn new(seed: u32) -> Self {
        let mut r = Mulberry32::new(seed ^ 0x9e37_79b9);
        let mut p = [0u8; 512];
        let mut g = [0.0f32; 256];
        for i in 0..256 {
            p[i] = i as u8;
            g[i] = r.next();
        }
        for i in (1..256).rev() {
            let j = (r.next() * (i + 1) as f32) as usize;
            p.swap(i, j);
        }
        for i in 0..256 {
            p[i + 256] = p[i];
        }
        Self { p, g }
    }

    #[inline]
    pub fn n3(&self, x: f32, y: f32, z: f32) -> f32 {
        let xi_f = x.floor();
        let yi_f = y.floor();
        let zi_f = z.floor();
        let xf = x - xi_f;
        let yf = y - yi_f;
        let zf = z - zi_f;
        let xi = (xi_f as i32) & 255;
        let yi = (yi_f as i32) & 255;
        let zi = (zi_f as i32) & 255;
        let u = xf * xf * (3.0 - 2.0 * xf);
        let v = yf * yf * (3.0 - 2.0 * yf);
        let w = zf * zf * (3.0 - 2.0 * zf);
        let p = &self.p;
        let g = &self.g;
        let a = p[xi as usize] as usize + yi as usize;
        let b = p[(xi + 1) as usize] as usize + yi as usize;
        let aa = p[a] as usize + zi as usize;
        let ab = p[a + 1] as usize + zi as usize;
        let ba = p[b] as usize + zi as usize;
        let bb = p[b + 1] as usize + zi as usize;
        let g_aa = g[p[aa] as usize];
        let g_ab = g[p[ab] as usize];
        let g_aa1 = g[p[aa + 1] as usize];
        let g_ab1 = g[p[ab + 1] as usize];
        let x00 = g_aa + u * (g[p[ba] as usize] - g_aa);
        let x10 = g_ab + u * (g[p[bb] as usize] - g_ab);
        let x01 = g_aa1 + u * (g[p[ba + 1] as usize] - g_aa1);
        let x11 = g_ab1 + u * (g[p[bb + 1] as usize] - g_ab1);
        let y0 = x00 + v * (x10 - x00);
        let y1 = x01 + v * (x11 - x01);
        y0 + w * (y1 - y0)
    }
}

#[inline]
fn hash2(a: f32, b: f32) -> f32 {
    let h = (a * 127.1 + b * 311.7).sin() * 43_758.5453;
    h - h.floor()
}

#[inline]
fn hash3(x: f32, y: f32, z: f32) -> f32 {
    let s = (x * 127.1 + y * 311.7 + z * 74.7).sin() * 43_758.5453;
    s - s.floor()
}

#[inline]
pub fn kit_noise3(x: f32, y: f32, z: f32) -> f32 {
    let ix = x.floor();
    let iy = y.floor();
    let iz = z.floor();
    let fx = x - ix;
    let fy = y - iy;
    let fz = z - iz;
    let u = fx * fx * (3.0 - 2.0 * fx);
    let v = fy * fy * (3.0 - 2.0 * fy);
    let w = fz * fz * (3.0 - 2.0 * fz);
    let lerp = |a: f32, b: f32, t: f32| a + (b - a) * t;
    let l00 = lerp(hash3(ix, iy, iz), hash3(ix + 1.0, iy, iz), u);
    let l10 = lerp(hash3(ix, iy + 1.0, iz), hash3(ix + 1.0, iy + 1.0, iz), u);
    let l01 = lerp(hash3(ix, iy, iz + 1.0), hash3(ix + 1.0, iy, iz + 1.0), u);
    let l11 = lerp(hash3(ix, iy + 1.0, iz + 1.0), hash3(ix + 1.0, iy + 1.0, iz + 1.0), u);
    lerp(lerp(l00, l10, v), lerp(l01, l11, v), w)
}

#[inline]
fn distance_to_segment(x: f32, z: f32, ax: f32, az: f32, bx: f32, bz: f32) -> f32 {
    let dx = bx - ax;
    let dz = bz - az;
    let l2 = dx * dx + dz * dz;
    if l2 == 0.0 {
        return ((x - ax) * (x - ax) + (z - az) * (z - az)).sqrt();
    }
    let t = (((x - ax) * dx + (z - az) * dz) / l2).clamp(0.0, 1.0);
    let ex = x - (ax + dx * t);
    let ez = z - (az + dz * t);
    (ex * ex + ez * ez).sqrt()
}

#[inline]
fn nearest_path(scene: &Scene, x: f32, z: f32) -> f32 {
    let mut near = f32::INFINITY;
    for p in &scene.paths {
        let d = distance_to_segment(x, z, p.ax, p.az, p.bx, p.bz) - p.half_w;
        if d < near {
            near = d;
        }
    }
    near
}

#[inline]
fn brick_ramp(mf: &[f32], start: usize, u: f32, v: f32) -> (usize, usize) {
    let block = mf[start];
    let course = mf[start + 1];
    let joint = mf[start + 2];
    let mortar_len = mf[start + 4] as usize;
    let mortar_off = start + 5;
    let tones_pos = mortar_off + mortar_len;
    let tone_count = mf[tones_pos] as usize;
    let row = (v / course).floor();
    let shifted = u / block + (row as i32).rem_euclid(2) as f32 * 0.5;
    let col = shifted.floor();
    let in_mortar = (shifted - col) * block < joint || (v / course - row) * course < joint;
    if in_mortar || tone_count == 0 {
        return (mortar_off, mortar_len);
    }
    let pick = (hash2(col, row) * tone_count as f32) as usize;
    let mut p = tones_pos + 1;
    for ti in 0..tone_count {
        let len = mf[p] as usize;
        if ti == pick.min(tone_count - 1) {
            return (p + 1, len);
        }
        p += 1 + len;
    }
    (mortar_off, mortar_len)
}

#[inline]
fn skip_brick(mf: &[f32], start: usize) -> usize {
    let mortar_len = mf[start + 4] as usize;
    let tones_pos = start + 5 + mortar_len;
    let tone_count = mf[tones_pos] as usize;
    let mut p = tones_pos + 1;
    for _ in 0..tone_count {
        let len = mf[p] as usize;
        p += 1 + len;
    }
    p
}

#[inline]
pub fn select_ramp(scene: &Scene, mat: &Material, x: f32, y: f32, z: f32) -> (usize, usize) {
    let mf = &scene.material_floats;
    let p = mat.pattern_off;
    match mat.pattern_kind {
        schema::PAT_PATCHY if mat.pattern_len >= 4 => {
            let scale = mf[p];
            let threshold = mf[p + 1];
            let patch_len = mf[p + 2] as usize;
            let patch_off = p + 3;
            let base_len = mf[patch_off + patch_len] as usize;
            let base_off = patch_off + patch_len + 1;
            if kit_noise3(x * scale, y * scale, z * scale) > threshold {
                (patch_off, patch_len)
            } else {
                (base_off, base_len)
            }
        }
        schema::PAT_BRICK if mat.pattern_len >= 6 => {
            let facing_up = mf[p + 3] != 0.0;
            if facing_up {
                brick_ramp(mf, p, x, z)
            } else {
                brick_ramp(mf, p, x + z, y)
            }
        }
        schema::PAT_WALL if mat.pattern_len >= 12 => {
            let dx = mf[p];
            let dz = mf[p + 1];
            let in_start = p + 2;
            let is_inside = match scene.space_height_zone_at(x, z) {
                Some((zone, h)) => y <= h && zone == 1,
                None => false,
            };
            let u = x * dx + z * dz;
            if is_inside {
                brick_ramp(mf, in_start, u, y)
            } else {
                let out_start = skip_brick(mf, in_start);
                brick_ramp(mf, out_start, u, y)
            }
        }
        schema::PAT_MEADOW if mat.pattern_len >= 2 => {
            let grass_len = mf[p] as usize;
            let grass_off = p + 1;
            let path_len = mf[grass_off + grass_len] as usize;
            let path_off = grass_off + grass_len + 1;
            let reach = nearest_path(scene, x, z)
                - (kit_noise3(x * MEADOW_FREQ, 3.1, z * MEADOW_FREQ) - 0.5);
            if reach >= 0.0 {
                if kit_noise3(x * MEADOW_FREQ, 0.0, z * MEADOW_FREQ) > MEADOW_THRESHOLD {
                    (grass_off, grass_len)
                } else {
                    (grass_off, grass_len.min(1))
                }
            } else {
                let grain = hash2((x / PATH_GRAIN_CELL).floor(), (z / PATH_GRAIN_CELL).floor());
                if reach > -PATH_REACH_BAND && grain < PATH_EDGE_SPLIT {
                    if kit_noise3(x * MEADOW_FREQ, 0.0, z * MEADOW_FREQ) > MEADOW_THRESHOLD {
                        (grass_off, grass_len)
                    } else {
                        (grass_off, grass_len.min(1))
                    }
                } else if grain < PATH_BARE_SPLIT {
                    (grass_off, grass_len)
                } else {
                    (path_off, path_len)
                }
            }
        }
        schema::PAT_SAND if mat.pattern_len >= 2 => {
            let shadow_len = mf[p] as usize;
            let shadow_off = p + 1;
            let sand_len = mf[shadow_off + shadow_len] as usize;
            let sand_off = shadow_off + shadow_len + 1;
            let reach = nearest_path(scene, x, z)
                - (kit_noise3(x * MEADOW_FREQ, 3.1, z * MEADOW_FREQ) - 0.5);
            let ripples = || {
                let drift = kit_noise3(x * RIPPLE_WARP_FREQ, 0.0, z * RIPPLE_WARP_FREQ) * RIPPLE_WARP;
                let phase = (x + z * RIPPLE_SLANT + drift) / RIPPLE_SPACING;
                if phase - phase.floor() < RIPPLE_SHADOW {
                    (shadow_off, shadow_len)
                } else {
                    (sand_off, sand_len)
                }
            };
            if reach >= 0.0 {
                ripples()
            } else {
                let grain = hash2((x / PATH_GRAIN_CELL).floor(), (z / PATH_GRAIN_CELL).floor());
                if reach > -PATH_REACH_BAND && grain < PATH_EDGE_SPLIT {
                    ripples()
                } else if grain < PATH_BARE_SPLIT {
                    (sand_off, sand_len)
                } else {
                    (shadow_off, shadow_len)
                }
            }
        }
        schema::PAT_CRACKED if mat.pattern_len >= 4 => {
            let scale = mf[p];
            let width = mf[p + 1];
            let crack_len = mf[p + 2] as usize;
            let crack_off = p + 3;
            let base_len = mf[crack_off + crack_len] as usize;
            let base_off = crack_off + crack_len + 1;
            if (kit_noise3(x * scale, y * scale, z * scale) - 0.5).abs() < width {
                (crack_off, crack_len)
            } else {
                (base_off, base_len)
            }
        }
        _ => (mat.ramp_off, mat.ramp_len),
    }
}

#[derive(Clone, Copy, PartialEq)]
pub struct Tone {
    rgb: f32,
    is_emissive: bool,
}

#[derive(Default)]
pub struct Splats {
    pub data: Vec<f32>,
    pub normals: Vec<f32>,
    pub owners: Vec<u32>,
}

#[inline]
pub fn shade_of(scene: &Scene, noise: &BuilderNoise, [x, y, z]: [f32; 3], [nx, ny, nz]: [f32; 3], ao: f32) -> f32 {
    let sunlight = scene.sun.as_ref().map_or(0.0, |sun| {
        sun.strength * (nx * sun.dir[0] + ny * sun.dir[1] + nz * sun.dir[2]).max(0.0)
    });
    let v = ao * (scene.amb + scene.sky * (0.5 + 0.5 * ny)) + sunlight;
    v + scene.wob * (noise.n3(x * 3.1 + 7.0, y * 3.1, z * 3.1) - 0.5)
}

#[inline]
fn ramp_rgb(scene: &Scene, (ramp_off, ramp_len): (usize, usize), shade: f32) -> f32 {
    let idx = (shade * ramp_len as f32).floor().clamp(0.0, (ramp_len - 1) as f32) as usize;
    let pal_idx = scene.material_floats[ramp_off + idx] as usize;
    scene.palette.get(pal_idx).copied().unwrap_or(0) as f32
}

pub fn open_sky(scene: &Scene, grid: &SpatialGrid, noise: &BuilderNoise, [x, y, z]: [f32; 3], [nx, ny, nz]: [f32; 3]) -> f32 {
    let mut occ = 0.0f32;
    let mut w = 1.0f32;
    for j in 1..=3 {
        let h = AO_R * j as f32;
        let d = grid.field_dist(scene, noise, x + nx * h, y + ny * h, z + nz * h);
        occ += (h - d).max(0.0) * w / h;
        w *= 0.6;
    }
    (1.0 - (AO_K * occ) / 1.96).clamp(0.0, 1.0)
}

fn ramp_at(scene: &Scene, grid: &SpatialGrid, noise: &BuilderNoise, mat: &Material, at: [f32; 3], n: [f32; 3]) -> (usize, usize) {
    if mat.pattern_kind == schema::PAT_AGED && mat.pattern_len >= 6 {
        aged_ramp(scene, grid, noise, mat, at, n)
    } else {
        select_ramp(scene, mat, at[0], at[1], at[2])
    }
}

// Edges are worn, the foot of a wall and the runs below a ledge are dark.
fn aged_ramp(scene: &Scene, grid: &SpatialGrid, noise: &BuilderNoise, mat: &Material, [x, y, z]: [f32; 3], [nx, ny, nz]: [f32; 3]) -> (usize, usize) {
    let mf = &scene.material_floats;
    let start = mat.pattern_off;
    let (foot, streak, edge) = (mf[start], mf[start + 1], mf[start + 2]);
    let mut next = start + 3;
    let [dark, worn, base]: [(usize, usize); 3] = std::array::from_fn(|_| {
        let len = mf[next] as usize;
        let ramp = (next + 1, len);
        next += 1 + len;
        ramp
    });
    let field = |x: f32, y: f32, z: f32| grid.field_dist(scene, noise, x, y, z);
    let blot = kit_noise3(x * 1.7, y * 1.7, z * 1.7);
    let depth = field(x - nx * EDGE_PROBE, y - ny * EDGE_PROBE, z - nz * EDGE_PROBE);
    if (EDGE_PROBE + depth) / EDGE_PROBE * edge * (0.45 + 0.8 * blot) > 0.42 {
        return worn;
    }
    if ny.abs() < 0.5 {
        let reach = streak * (kit_noise3(x * 3.4 + 9.0, 0.5, z * 3.4) * 1.25 - 0.1);
        let mut h = 0.12f32;
        while h < streak {
            if field(x + nx * LEDGE_OUT, y + h, z + nz * LEDGE_OUT) < 0.0 {
                if h < reach || h < LEDGE_NEAR {
                    return dark;
                }
                break;
            }
            h += LEDGE_STEP;
        }
    }
    if y + (blot - 0.5) * 0.9 < foot && ny < 0.5 {
        return dark;
    }
    base
}

pub fn tile_tone(scene: &Scene, grid: &SpatialGrid, noise: &BuilderNoise, mat: &Material, at: [f32; 3], n: [f32; 3], face_shade: f32) -> Option<Tone> {
    let ramp = ramp_at(scene, grid, noise, mat, at, n);
    let shade = if mat.pattern_kind == schema::PAT_FLAT { face_shade } else { shade_of(scene, noise, at, n, open_sky(scene, grid, noise, at, n)) };
    let shade = if mat.is_em() { mat.em_value } else { shade };
    (ramp.1 > 0).then(|| Tone { rgb: ramp_rgb(scene, ramp, shade), is_emissive: mat.is_em() })
}

pub fn pack_tile(tone: Tone, patch: &Patch, owner_id: u32, out: &mut Splats) {
    let Patch { c, u, v, n, hu, hv, joint } = *patch;
    let (su, sv) = (hu * hu / 3.0, hv * hv / 3.0);
    let cov = |i: usize, j: usize| su * u[i] * u[j] + sv * v[i] * v[j];
    let kind = TILE_FLAG + JOINT_FLAG * joint as u32 as f32 + if tone.is_emissive { EMISSIVE_FLAG } else { 0.0 };
    out.data.extend_from_slice(&[
        c[0], c[1], c[2], SOLID_ALPHA,
        cov(0, 0), cov(0, 1), cov(0, 2), tone.rgb,
        cov(1, 1), cov(1, 2), cov(2, 2), kind,
        0.0, 0.0, 0.0, 0.0,
    ]);
    out.normals.extend_from_slice(&n);
    out.owners.push(owner_id);
}

#[allow(clippy::too_many_arguments)]
#[inline]
pub fn shade_and_pack(
    scene: &Scene,
    grid: &SpatialGrid,
    noise: &BuilderNoise,
    mat: &Material,
    res: f32,
    max_thickness: f32,
    has_max_thickness: bool,
    x: f32,
    y: f32,
    z: f32,
    nx: f32,
    ny: f32,
    nz: f32,
    owner_id: u32,
    out: &mut Splats,
) {
    let ramp = ramp_at(scene, grid, noise, mat, [x, y, z], [nx, ny, nz]);
    if ramp.1 == 0 {
        return;
    }

    let t = if mat.is_em() {
        mat.em_value
    } else {
        shade_of(scene, noise, [x, y, z], [nx, ny, nz], open_sky(scene, grid, noise, [x, y, z], [nx, ny, nz]))
    };
    let packed_rgb = ramp_rgb(scene, ramp, t);

    let fat = if mat.has_fat() { mat.fat } else { scene.fat };
    let radius = res * fat;
    let thickness = if has_max_thickness {
        (res * 0.3).min(max_thickness)
    } else {
        res * 0.3
    };
    let kind = if mat.is_em() { EMISSIVE_FLAG } else { 0.0 };

    if nx == 0.0 && ny == 0.0 && nz == 0.0 {
        let v = radius * radius;
        out.data.extend_from_slice(&[
            x, y, z, SOLID_ALPHA,
            v, 0.0, 0.0, packed_rgb,
            v, 0.0, v, kind,
            0.0, 0.0, 0.0, 0.0,
        ]);
        out.normals.extend_from_slice(&[0.0, 0.0, 0.0]);
    } else {
        let len_sq = nx * nx + ny * ny + nz * nz;
        let (u, v, w) = if (len_sq - 1.0).abs() > 4.0 * f32::EPSILON {
            let l = len_sq.sqrt();
            let inv = if l == 0.0 { 1.0 } else { 1.0 / l };
            (nx * inv, ny * inv, nz * inv)
        } else {
            (nx, ny, nz)
        };
        let p = radius * radius;
        let d = thickness * thickness - p;
        out.data.extend_from_slice(&[
            x, y, z, SOLID_ALPHA,
            p + d * u * u, d * u * v, d * u * w, packed_rgb,
            p + d * v * v, d * v * w, p + d * w * w, kind,
            0.0, 0.0, 0.0, 0.0,
        ]);
        out.normals.extend_from_slice(&[u, v, w]);
    }
    out.owners.push(owner_id);
}
