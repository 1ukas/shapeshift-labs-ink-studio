use core::f32::consts::{FRAC_1_SQRT_2, FRAC_PI_2, PI, TAU};

use crate::claims::LayerGrid;
use crate::grid::SpatialGrid;
use crate::schema;
use crate::sdf::{Prim, PrimPayload, Scene};
use crate::shade::{open_sky, pack_tile, shade_of, tile_tone, BuilderNoise, Splats, Tone};
use crate::{is_claimed, painted_by};

const LARGEST_HALF: f32 = 0.65;
// Floors break by tile centers, so a level tile stays smaller than the pieces of a broken floor.
const LARGEST_LEVEL_HALF: f32 = 0.3;
const SMALLEST_HALF: f32 = 0.002;
const SCAN_STEP: f32 = 0.05;
const MAX_SCAN: usize = 26;
const EDGE_INSET: f32 = 0.006;
const ON_SURFACE: f32 = 0.013;
const FACET_SAG: f32 = 0.01;
const BISECTIONS: usize = 10;
const STRAIGHT_PROBE: f32 = 0.01;
const LIKE_A_SQUARE: f32 = 0.02;

type Vec3 = [f32; 3];

// What a tile does with the joint beside it once the camera is far away.
#[derive(Clone, Copy)]
pub enum Joint {
    None = 0,
    Closed = 1,
    Side = 2,
    Course = 3,
}

#[derive(Clone, Copy)]
pub struct Patch {
    pub c: Vec3,
    pub u: Vec3,
    pub v: Vec3,
    pub n: Vec3,
    pub hu: f32,
    pub hv: f32,
    pub joint: Joint,
}

impl Patch {
    #[inline]
    fn at(&self, a: f32, b: f32) -> Vec3 {
        std::array::from_fn(|i| self.c[i] + self.u[i] * a + self.v[i] * b)
    }

    fn flipped(self) -> Self {
        Self { n: self.n.map(|k| -k), ..self }
    }

    fn part(&self, axis: usize, from: f32, to: f32) -> Self {
        let (middle, half) = ((from + to) * 0.5, (to - from) * 0.5);
        if axis == 0 {
            Self { c: self.at(middle, 0.0), hu: half, ..*self }
        } else {
            Self { c: self.at(0.0, middle), hv: half, ..*self }
        }
    }

    fn half(&self, axis: usize) -> f32 {
        if axis == 0 { self.hu } else { self.hv }
    }

    fn longer_axis(&self) -> usize {
        (self.hv > self.hu) as usize
    }

    fn halves(&self) -> [Self; 2] {
        let axis = self.longer_axis();
        self.split(axis, 0.0)
    }

    fn split(&self, axis: usize, at: f32) -> [Self; 2] {
        let half = self.half(axis);
        [self.part(axis, -half, at), self.part(axis, at, half)]
    }

    fn is_outside(&self, bounds: [f32; 6]) -> bool {
        (0..3).any(|i| {
            let reach = (self.u[i] * self.hu).abs() + (self.v[i] * self.hv).abs();
            self.c[i] + reach < bounds[i] || self.c[i] - reach > bounds[i + 3]
        })
    }
}

pub fn is_tiled(scene: &Scene, p: &Prim) -> bool {
    (p.flags & schema::FLAG_TILE) != 0
        && (p.flags & schema::FLAG_WHOLE) == 0
        && p.k == 0.0
        && p.reach == 0.0
        && has_flat_faces(scene, p)
}

fn has_flat_faces(scene: &Scene, p: &Prim) -> bool {
    p.bump_amp == 0.0
        && match p.payload {
            PrimPayload::Box { .. } | PrimPayload::Tube { .. } => true,
            PrimPayload::Extrude { rd, .. } => rd == 0.0,
            PrimPayload::Cut { base_idx, tools_start, tools_len, r, .. } => {
                r == 0.0
                    && has_flat_faces(scene, &scene.cut_children[base_idx])
                    && scene.cut_children[tools_start..tools_start + tools_len].iter().all(|tool| has_flat_faces(scene, tool))
            }
            _ => false,
        }
}

fn faces_of(scene: &Scene, p: &Prim, faces: &mut Vec<Patch>) {
    let dir = |v: Vec3| p.axes.map_or(v, |ax| ax.to_world_dir(v[0], v[1], v[2]));
    let placed = |c: Vec3, u: Vec3, v: Vec3, n: Vec3, hu: f32, hv: f32| {
        let d = dir(c);
        Patch { c: std::array::from_fn(|i| p.bc[i] + d[i]), u: dir(u), v: dir(v), n: dir(n), hu, hv, joint: Joint::None }
    };
    match p.payload {
        PrimPayload::Box { hx, hy, hz, rd } => {
            let half = [hx, hy, hz];
            let is_stone = (p.flags & schema::FLAG_STONE) != 0;
            let side_joint = if is_stone { Joint::Side } else { Joint::None };
            let joint_of = |axis: usize, side: f32| match axis {
                2 if is_stone => Joint::Closed,
                0 if (p.flags & if side > 0.0 { schema::FLAG_PIER_HIGH } else { schema::FLAG_PIER_LOW }) != 0 => Joint::Course,
                _ => side_joint,
            };
            let unit = |axis: usize, k: f32| -> Vec3 { std::array::from_fn(|i| if i == axis { k } else { 0.0 }) };
            for a in 0..3 {
                let (b, c) = ((a + 1) % 3, (a + 2) % 3);
                for side in [-1.0f32, 1.0] {
                    let face = placed(unit(a, side * half[a]), unit(b, 1.0), unit(c, 1.0), unit(a, side), half[b] - rd, half[c] - rd);
                    faces.push(Patch { joint: joint_of(a, side), ..face });
                }
                if rd == 0.0 {
                    continue;
                }
                for (sb, sc) in [(-1.0, -1.0), (-1.0, 1.0), (1.0, -1.0), (1.0, 1.0)] {
                    let across = |kb: f32, kc: f32| -> Vec3 { std::array::from_fn(|i| if i == b { kb } else if i == c { kc } else { 0.0 }) };
                    let chamfer = placed(
                        across(sb * (half[b] - rd * 0.5), sc * (half[c] - rd * 0.5)),
                        unit(a, 1.0),
                        across(-sb * FRAC_1_SQRT_2, sc * FRAC_1_SQRT_2),
                        across(sb * FRAC_1_SQRT_2, sc * FRAC_1_SQRT_2),
                        half[a] - rd * 0.5,
                        rd * FRAC_1_SQRT_2,
                    );
                    faces.push(Patch { joint: side_joint, ..chamfer });
                }
            }
        }
        PrimPayload::Extrude { depth, skip_caps, loops_off, loops_len, edges_off, edges_len, lo, hi, .. } => {
            for outline in &scene.extrude_loops[loops_off..loops_off + loops_len] {
                let points = &scene.extrude_verts[outline.start..outline.start + outline.count];
                for (i, from) in points.iter().enumerate() {
                    let to = points[(i + 1) % points.len()];
                    let along = [to[0] - from[0], to[1] - from[1]];
                    let length = (along[0] * along[0] + along[1] * along[1]).sqrt();
                    if length < 2.0 * SMALLEST_HALF {
                        continue;
                    }
                    let u = [along[0] / length, along[1] / length, 0.0];
                    let middle = [(from[0] + to[0]) * 0.5, (from[1] + to[1]) * 0.5, 0.0];
                    let is_inward = scene.sd2(edges_off, edges_len, middle[0] + u[1] * 0.01, middle[1] - u[0] * 0.01) < 0.0;
                    let side = if is_inward { -1.0 } else { 1.0 };
                    faces.push(placed(middle, u, [0.0, 0.0, 1.0], [u[1] * side, -u[0] * side, 0.0], length * 0.5, depth * 0.5));
                }
            }
            if !skip_caps {
                let middle = [(lo[0] + hi[0]) * 0.5, (lo[1] + hi[1]) * 0.5];
                for side in [-1.0f32, 1.0] {
                    faces.push(placed(
                        [middle[0], middle[1], side * depth * 0.5],
                        [1.0, 0.0, 0.0],
                        [0.0, 1.0, 0.0],
                        [0.0, 0.0, side],
                        (hi[0] - lo[0]) * 0.5,
                        (hi[1] - lo[1]) * 0.5,
                    ));
                }
            }
        }
        PrimPayload::Tube { segs_off, segs_len, .. } => {
            for segment in segs_off..segs_off + segs_len {
                tube_faces(scene, segment, faces);
            }
        }
        PrimPayload::Cut { base_idx, tools_start, tools_len, .. } => {
            faces_of(scene, &scene.cut_children[base_idx], faces);
            let first_of_tools = faces.len();
            for tool in &scene.cut_children[tools_start..tools_start + tools_len] {
                faces_of(scene, tool, faces);
            }
            for face in &mut faces[first_of_tools..] {
                *face = face.flipped();
            }
        }
        _ => {}
    }
}

fn facets_of_circle(radius: f32) -> usize {
    (PI / (radius / (radius + FACET_SAG)).acos()).ceil().max(6.0) as usize
}

fn tube_faces(scene: &Scene, segment: usize, faces: &mut Vec<Patch>) {
    let t = &scene.tube_segs;
    let length = t.l2[segment].sqrt();
    if length < 2.0 * SMALLEST_HALF {
        return;
    }
    let start = [t.ax[segment], t.ay[segment], t.az[segment]];
    let axis = [t.bx[segment] / length, t.by[segment] / length, t.bz[segment] / length];
    let level = (axis[0] * axis[0] + axis[2] * axis[2]).sqrt();
    let u = if level < 1e-3 { [1.0, 0.0, 0.0] } else { [-axis[2] / level, 0.0, axis[0] / level] };
    let v = [axis[1] * u[2] - axis[2] * u[1], axis[2] * u[0] - axis[0] * u[2], axis[0] * u[1] - axis[1] * u[0]];
    let facet = |centre: Vec3, radius: f32, pole: Vec3, tilt: f32, turn: f32, along: f32, across: f32| {
        let (sin, cos) = turn.sin_cos();
        let (rise, flat) = tilt.sin_cos();
        let out: Vec3 = std::array::from_fn(|i| u[i] * cos + v[i] * sin);
        let n: Vec3 = std::array::from_fn(|i| out[i] * flat + pole[i] * rise);
        Patch {
            c: std::array::from_fn(|i| centre[i] + n[i] * radius),
            u: std::array::from_fn(|i| pole[i] * flat - out[i] * rise),
            v: std::array::from_fn(|i| v[i] * cos - u[i] * sin),
            n,
            hu: along,
            hv: across,
            joint: Joint::None,
        }
    };
    let (r0, widening) = (t.r0[segment], t.rdiff[segment]);
    let rings = (widening.abs() / (2.0 * FACET_SAG)).ceil().max(1.0);
    for ring in 0..rings as usize {
        let middle = (ring as f32 + 0.5) / rings;
        let radius = r0 + widening * middle;
        let centre = std::array::from_fn(|i| start[i] + axis[i] * length * middle);
        let sides = facets_of_circle(radius);
        for side in 0..sides {
            let turn = side as f32 * TAU / sides as f32;
            faces.push(facet(centre, radius, axis, 0.0, turn, length * 0.5 / rings, radius * (PI / sides as f32).tan()));
        }
    }
    for (radius, at, pole) in [(r0, 0.0, axis.map(|k| -k)), (r0 + widening, length, axis)] {
        let centre = std::array::from_fn(|i| start[i] + axis[i] * at);
        let sides = facets_of_circle(radius);
        let bands = sides.div_ceil(4);
        let half_tilt = FRAC_PI_2 / (2 * bands) as f32;
        for band in 0..bands {
            let tilt = (2 * band + 1) as f32 * half_tilt;
            let widest = radius * (tilt - half_tilt).cos();
            for side in 0..sides {
                let turn = side as f32 * TAU / sides as f32;
                faces.push(facet(centre, radius, pole, tilt, turn, radius * half_tilt.tan(), widest * (PI / sides as f32).tan()));
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Sight {
    Shown(Tone),
    Hidden(f32),
    Open(f32),
}

impl Sight {
    fn differs(self, other: Self) -> bool {
        match (self, other) {
            (Self::Hidden(_), _) | (_, Self::Hidden(_)) | (Self::Open(_), Self::Open(_)) => false,
            (a, b) => a != b,
        }
    }

    fn is_hidden(self) -> bool {
        matches!(self, Self::Hidden(_))
    }

    fn unchanged_within(self) -> f32 {
        match self {
            Self::Shown(_) => 0.0,
            Self::Hidden(depth) => depth - ON_SURFACE,
            Self::Open(gap) => gap - ON_SURFACE,
        }
    }
}

#[derive(Clone, Copy)]
struct Change {
    from: f32,
    to: f32,
    beside: f32,
}

enum Cover {
    Nothing,
    Whole(Tone),
    Mixed { any: Option<Tone>, changes: [Option<Change>; 2] },
}

pub struct TileBaker<'a> {
    pub scene: &'a Scene,
    pub noise: &'a BuilderNoise,
    pub grids: &'a [SpatialGrid],
    pub layers: &'a mut LayerGrid,
    pub current: usize,
    pub bounds: Option<[f32; 6]>,
}

impl TileBaker<'_> {
    pub fn bake(&mut self, index: usize, out: &mut Splats) {
        let p = &self.scene.prims[index];
        let mut faces = Vec::new();
        faces_of(self.scene, p, &mut faces);
        for face in faces {
            let face = if (p.flags & schema::FLAG_NEG) != 0 { face.flipped() } else { face };
            self.bake_face(index, p.res * 0.5 + 1e-3, face, out);
        }
    }

    fn bake_face(&mut self, index: usize, smallest: f32, face: Patch, out: &mut Splats) {
        let sky = open_sky(self.scene, &self.grids[self.current], self.noise, face.c, face.n);
        let shade = shade_of(self.scene, self.noise, face.c, face.n, sky);
        let largest = if face.n[1] > 0.9 { LARGEST_LEVEL_HALF } else { LARGEST_HALF };
        let mut open = vec![face];
        while let Some(patch) = open.pop() {
            if patch.hu < SMALLEST_HALF || patch.hv < SMALLEST_HALF || self.bounds.is_some_and(|bounds| patch.is_outside(bounds)) {
                continue;
            }
            let axis = patch.longer_axis();
            let half = patch.half(axis);
            let count = (half / largest - 1e-3).ceil();
            if count > 1.0 {
                let step = 2.0 * half / count;
                open.extend((0..count as usize).map(|i| patch.part(axis, i as f32 * step - half, (i + 1) as f32 * step - half)));
                continue;
            }
            match self.cover(index, &patch, shade) {
                Cover::Nothing => {}
                Cover::Whole(tone) => self.lay(index, patch, tone, out),
                Cover::Mixed { any, changes } => {
                    if patch.hu <= smallest && patch.hv <= smallest {
                        let tone = match self.look(index, &patch, 0.0, 0.0, shade) {
                            Sight::Shown(tone) => Some(tone),
                            Sight::Hidden(_) => any,
                            Sight::Open(_) => None,
                        };
                        if let Some(tone) = tone {
                            self.lay(index, patch, tone, out);
                        }
                        continue;
                    }
                    let first = patch.longer_axis();
                    let edge = [first, 1 - first].into_iter().find_map(|axis| {
                        changes[axis].and_then(|change| self.straight_edge(index, &patch, shade, axis, change)).map(|at| (axis, at))
                    });
                    open.extend(match edge {
                        Some((axis, at)) => patch.split(axis, at),
                        None => patch.halves(),
                    });
                }
            }
        }
    }

    fn lay(&self, index: usize, patch: Patch, tone: Tone, out: &mut Splats) {
        if (patch.hu / patch.hv - 1.0).abs() < LIKE_A_SQUARE {
            for half in patch.split(0, 0.0) {
                self.lay(index, half, tone, out);
            }
            return;
        }
        let is_inside = |[x0, _, z0, x1, _, z1]: [f32; 6]| patch.c[0] >= x0 && patch.c[0] < x1 && patch.c[2] >= z0 && patch.c[2] < z1;
        if self.bounds.is_none_or(is_inside) {
            pack_tile(tone, &patch, self.scene.prims[index].owner_id, out);
        }
    }

    fn look(&mut self, index: usize, patch: &Patch, a: f32, b: f32, shade: f32) -> Sight {
        let at = patch.at(a, b);
        let [x, y, z] = at;
        let hit = self.grids[self.current].field(self.scene, self.noise, x, y, z);
        if hit.own == usize::MAX {
            return Sight::Open(0.0);
        }
        if hit.d > ON_SURFACE {
            return Sight::Open(hit.d);
        }
        if hit.d < -ON_SURFACE {
            return Sight::Hidden(-hit.d);
        }
        if index != if hit.own_neg == usize::MAX { hit.own } else { hit.own_neg } {
            return Sight::Hidden(0.0);
        }
        let count = self.layers.query_candidates(x, y, z);
        if is_claimed(self.scene, self.noise, self.grids, self.layers.candidates_slice(count), self.current, at, patch.n) {
            return Sight::Hidden(0.0);
        }
        painted_by(self.scene, self.noise, &hit, at)
            .and_then(|(_, mat)| tile_tone(self.scene, &self.grids[self.current], self.noise, mat, at, patch.n, shade))
            .map_or(Sight::Hidden(0.0), Sight::Shown)
    }

    fn cover(&mut self, index: usize, patch: &Patch, shade: f32) -> Cover {
        let count = |half: f32| ((half * 2.0 / SCAN_STEP).ceil() as usize).clamp(2, MAX_SCAN);
        let inner = |half: f32| (half - EDGE_INSET).max(half * 0.6);
        let (nu, nv) = (count(patch.hu), count(patch.hv));
        let (iu, iv) = (inner(patch.hu), inner(patch.hv));
        let place = |i: usize, n: usize, half: f32| (i as f32 / n as f32 * 2.0 - 1.0) * half;
        let step = 2.0 * iv / nv as f32;
        let mut before: [Option<(f32, Sight)>; MAX_SCAN + 1] = [None; MAX_SCAN + 1];
        let mut first: Option<Sight> = None;
        let mut any = None;
        let mut is_mixed = false;
        let mut changes = [None; 2];
        for i in 0..=nu {
            let a = place(i, nu, iu);
            let mut last: Option<(f32, Sight)> = None;
            let mut j = 0;
            while j <= nv {
                let b = place(j, nv, iv);
                let sight = self.look(index, patch, a, b, shade);
                if !sight.is_hidden() {
                    if let Sight::Shown(tone) = sight {
                        any = any.or(Some(tone));
                    }
                    is_mixed |= first.get_or_insert(sight).differs(sight);
                    if let Some((from, _)) = last.filter(|(_, seen)| seen.differs(sight)) {
                        changes[1] = changes[1].or(Some(Change { from, to: b, beside: a }));
                    }
                    if let Some((from, _)) = before[j].filter(|(_, seen)| seen.differs(sight)) {
                        changes[0] = changes[0].or(Some(Change { from, to: a, beside: b }));
                    }
                    last = Some((b, sight));
                    before[j] = Some((a, sight));
                }
                if changes[0].is_some() && changes[1].is_some() {
                    return Cover::Mixed { any, changes };
                }
                j += 1 + (sight.unchanged_within().max(0.0) / step) as usize;
            }
        }
        match (is_mixed, any) {
            (true, _) => Cover::Mixed { any, changes },
            (false, Some(tone)) => Cover::Whole(tone),
            (false, None) => Cover::Nothing,
        }
    }

    fn straight_edge(&mut self, index: usize, patch: &Patch, shade: f32, axis: usize, change: Change) -> Option<f32> {
        let mut look = |along: f32, beside: f32| {
            let (a, b) = if axis == 0 { (along, beside) } else { (beside, along) };
            self.look(index, patch, a, b, shade)
        };
        let (mut from, mut to) = (change.from, change.to);
        let start = look(from, change.beside);
        for _ in 0..BISECTIONS {
            let middle = (from + to) * 0.5;
            if start.differs(look(middle, change.beside)) {
                to = middle;
            } else {
                from = middle;
            }
        }
        let (half, other) = (patch.half(axis), patch.half(1 - axis));
        let edge = (from + to) * 0.5;
        if half - edge.abs() < SMALLEST_HALF {
            return None;
        }
        let is_straight = [-0.9f32, -0.45, 0.0, 0.45, 0.9].iter().all(|&k| {
            let beside = other * k;
            let mut changes_within = |reach: f32| {
                let limit = half * 0.99;
                look((edge - reach).max(-limit), beside).differs(look((edge + reach).min(limit), beside))
            };
            !changes_within(SCAN_STEP) || changes_within(STRAIGHT_PROBE)
        });
        is_straight.then_some(edge)
    }
}
