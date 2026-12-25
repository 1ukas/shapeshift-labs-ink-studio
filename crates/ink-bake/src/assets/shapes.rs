use super::pose::*;
use crate::schema::asset_errors::*;

const POINTED_RISE: f64 = 0.95;
const CURVE_STEP: f64 = 0.25;
const MIN_CURVE_STEPS: f64 = 6.0;
const FACET_THICKNESS: f64 = 0.3;
// A ring whose inner face lies exactly on the face of its own opening takes the colour of the cut in flecks.
const RING_CLEARANCE: f64 = 0.005;
const SAME: f64 = 1e-6;
const PI: f64 = std::f64::consts::PI;

pub type Point = [f64; 2];

pub enum ShapeError {
    ArchWithoutDepth,
    ArchTooLow { height: f64, width: f64, rise: f64, is_pointed: bool },
    TaperAsCut,
    RepeatedPoint,
    PathTurnsBack,
    StretchTooShort { length: f64 },
    EmptyBox { width: f64, depth: f64 },
    PathOutOfPlane,
    ParamOutOfRange { check: usize, value: [f64; 2] },
}

impl ShapeError {
    pub fn encoded(&self) -> [f64; 5] {
        let (code, [a, b, c, d]) = match *self {
            Self::ArchWithoutDepth => (ARCH_WITHOUT_DEPTH, [0.0; 4]),
            Self::ArchTooLow { height, width, rise, is_pointed } => (ARCH_TOO_LOW, [height, width, rise, f64::from(is_pointed)]),
            Self::TaperAsCut => (TAPER_AS_CUT, [0.0; 4]),
            Self::RepeatedPoint => (REPEATED_POINT, [0.0; 4]),
            Self::PathTurnsBack => (PATH_TURNS_BACK, [0.0; 4]),
            Self::StretchTooShort { length } => (STRETCH_TOO_SHORT, [length, 0.0, 0.0, 0.0]),
            Self::EmptyBox { width, depth } => (EMPTY_BOX, [width, depth, 0.0, 0.0]),
            Self::PathOutOfPlane => (PATH_OUT_OF_PLANE, [0.0; 4]),
            Self::ParamOutOfRange { check, value: [tag, payload] } => (PARAM_OUT_OF_RANGE, [check as f64, tag, payload, 0.0]),
        };
        [f64::from(code), a, b, c, d]
    }
}

pub struct Prism {
    pub at: Vec3,
    pub axes: Axes,
    pub depth: f64,
    pub outline: Vec<Point>,
    pub extent: Span,
}

// The baker measures the reach of an extruded shape from its origin, so the outline is moved to its own middle.
fn prism(outline: &[Point], at: Vec3, axes: Axes, depth: f64) -> Prism {
    let frame = right_handed(axes);
    let [[x0, x1], [y0, y1]] = range_of(outline);
    let (x, y) = ((x0 + x1) / 2.0, (y0 + y1) / 2.0);
    let centre = add(at, turn(&frame, [x, y, 0.0]));
    Prism {
        at: centre,
        axes: frame,
        depth,
        outline: outline.iter().map(|[u, v]| [u - x, v - y]).collect(),
        extent: extent_of(centre, &frame, [(x1 - x0) / 2.0, (y1 - y0) / 2.0, depth / 2.0]),
    }
}

pub fn range_of(outline: &[Point]) -> [[f64; 2]; 2] {
    [0, 1].map(|i| outline.iter().fold([f64::INFINITY, f64::NEG_INFINITY], |[low, high], point| [low.min(point[i]), high.max(point[i])]))
}

fn arch_outline(half: f64, rise: f64, spring: f64, lift: f64) -> Vec<Point> {
    let shift = (rise * rise - half * half) / (2.0 * half);
    let radius = half + shift + lift;
    let end = (shift / radius).acos();
    let steps = MIN_CURVE_STEPS.max((radius * end / CURVE_STEP).ceil());
    let mut outline = vec![[half + lift, 0.0]];
    outline.extend((0..=steps as usize).map(|i| {
        let angle = end * i as f64 / steps;
        [radius * angle.cos() - shift, spring + radius * angle.sin()]
    }));
    let left: Vec<Point> = outline[..outline.len() - 1].iter().rev().map(|[x, y]| [-x, *y]).collect();
    outline.extend(left);
    outline
}

pub struct Arch {
    pub width: f64,
    pub height: f64,
    pub ring: Option<f64>,
    pub depth: Option<f64>,
    pub is_pointed: bool,
}

pub fn arch(Arch { width, height, ring, depth, is_pointed }: Arch, at: Vec3, axes: Axes) -> Result<Vec<Prism>, ShapeError> {
    let ring = ring.unwrap_or(0.0);
    let depth = depth.unwrap_or(2.0 * ring);
    let rise = width * if is_pointed { POINTED_RISE } else { 0.5 };
    if depth <= 0.0 || depth.is_nan() {
        return Err(ShapeError::ArchWithoutDepth);
    }
    if height < rise {
        return Err(ShapeError::ArchTooLow { height, width, rise, is_pointed });
    }
    let opening = |lift| arch_outline(width / 2.0, rise, height - rise, lift);
    let mut outline = opening(ring);
    if ring != 0.0 {
        outline.extend(opening(RING_CLEARANCE).into_iter().rev());
    }
    Ok(vec![prism(&outline, at, axes, depth)])
}

pub struct Taper {
    pub height: f64,
    pub bottom: f64,
    pub top: f64,
    pub sides: f64,
}

pub fn taper(Taper { height, bottom, top, sides }: Taper, at: Vec3, mirrored: &Axes) -> Vec<Prism> {
    let sides = (sides + 0.5).floor();
    let spread = (PI / sides).tan();
    let slant = height.hypot(bottom - top);
    let thickness = FACET_THICKNESS.min(bottom.max(top) / 2.0).min(height / 2.0);
    let place = |point| add(at, turn(mirrored, point));
    let mut faces: Vec<Prism> = (0..sides as usize)
        .map(|i| {
            let (sin, cos) = (2.0 * PI * i as f64 / sides).sin_cos();
            let out = [sin, 0.0, cos];
            let up = scaled(add(scaled(out, top - bottom), [0.0, height, 0.0]), 1.0 / slant);
            let normal = scaled(add(scaled(out, height), [0.0, bottom - top, 0.0]), 1.0 / slant);
            let foot = add(scaled(out, bottom), scaled(normal, -thickness / 2.0));
            let (low, high) = (bottom * spread, top * spread);
            let mut outline = vec![[-low, 0.0], [low, 0.0], [high, slant]];
            if high != 0.0 {
                outline.push([-high, slant]);
            }
            prism(&outline, place(foot), compose(mirrored, &[[cos, 0.0, -sin], up, normal]), thickness)
        })
        .collect();
    let mut cap = |size: f64, y: f64| {
        let radius = size / (PI / sides).cos();
        let corners: Vec<Point> = (0..sides as usize)
            .map(|i| {
                let angle = 2.0 * PI * (i as f64 + 0.5) / sides;
                [radius * angle.sin(), -radius * angle.cos()]
            })
            .collect();
        let axes = compose(mirrored, &[[1.0, 0.0, 0.0], [0.0, 0.0, -1.0], [0.0, 1.0, 0.0]]);
        faces.push(prism(&corners, place([0.0, y, 0.0]), axes, thickness));
    };
    cap(bottom, thickness / 2.0);
    if top != 0.0 {
        cap(top, height - thickness / 2.0);
    }
    faces
}

// A plane maps a path into 2D and says which way the "out" and "up" of a profile go in it.
struct Plane {
    axis: usize,
    basis: Axes,
    flat: fn(&Vec3) -> Point,
    is_level: bool,
}

const PLANES: [Plane; 3] = [
    Plane { axis: 1, basis: [[1.0, 0.0, 0.0], [0.0, 0.0, -1.0], [0.0, 1.0, 0.0]], flat: |p| [p[0], -p[2]], is_level: true },
    Plane { axis: 2, basis: IDENTITY, flat: |p| [p[0], p[1]], is_level: false },
    Plane { axis: 0, basis: [[0.0, 0.0, -1.0], [0.0, 1.0, 0.0], [1.0, 0.0, 0.0]], flat: |p| [-p[2], p[1]], is_level: false },
];

fn right_of([ax, ay]: Point, [bx, by]: Point) -> Result<Point, ShapeError> {
    let length = (bx - ax).hypot(by - ay);
    if length < SAME {
        return Err(ShapeError::RepeatedPoint);
    }
    Ok([(by - ay) / length, (ax - bx) / length])
}

fn mitres(points: &[Point], is_closed: bool) -> Result<Vec<Point>, ShapeError> {
    let normals = points.windows(2).map(|ends| right_of(ends[0], ends[1])).collect::<Result<Vec<_>, _>>()?;
    let last = normals.len() - 1;
    (0..points.len())
        .map(|i| {
            let before = if i > 0 { normals[i - 1] } else { normals[if is_closed { last } else { 0 }] };
            let after = if i <= last { normals[i] } else { normals[if is_closed { 0 } else { last }] };
            let spread = 1.0 + before[0] * after[0] + before[1] * after[1];
            if spread < SAME {
                return Err(ShapeError::PathTurnsBack);
            }
            Ok([(before[0] + after[0]) / spread, (before[1] + after[1]) / spread])
        })
        .collect()
}

fn strips(points: &[Point], corners: &[Point], offsets: [f64; 2]) -> Result<Vec<[Point; 4]>, ShapeError> {
    let offset = |i: usize, distance: f64| -> Point { std::array::from_fn(|axis| points[i][axis] + corners[i][axis] * distance) };
    (0..points.len() - 1)
        .map(|i| {
            let [dx, dy] = [points[i + 1][0] - points[i][0], points[i + 1][1] - points[i][1]];
            for distance in offsets {
                let (from, to) = (offset(i, distance), offset(i + 1, distance));
                if (to[0] - from[0]) * dx + (to[1] - from[1]) * dy <= 0.0 {
                    return Err(ShapeError::StretchTooShort { length: dx.hypot(dy) });
                }
            }
            Ok([offset(i, offsets[0]), offset(i + 1, offsets[0]), offset(i + 1, offsets[1]), offset(i, offsets[1])])
        })
        .collect()
}

pub fn box_path([x, y, z]: Vec3, [width, depth]: Point) -> Result<Vec<Vec3>, ShapeError> {
    if !(width > 0.0 && depth > 0.0) {
        return Err(ShapeError::EmptyBox { width, depth });
    }
    let (hx, hz) = (width / 2.0, depth / 2.0);
    Ok([[-hx, hz], [hx, hz], [hx, -hz], [-hx, -hz], [-hx, hz]].map(|[dx, dz]| [x + dx, y, z + dz]).to_vec())
}

// A strip of a profile: how far it goes out and up.
pub struct Band {
    pub out: [f64; 2],
    pub up: [f64; 2],
}

pub fn moulding(path: &[Vec3], bands: &[Band], mirrored: &Axes, place: impl Fn(Vec3) -> Vec3) -> Result<Vec<Prism>, ShapeError> {
    let is_flat = |plane: &&Plane| path.iter().all(|point| (point[plane.axis] - path[0][plane.axis]).abs() < SAME);
    let plane = PLANES.iter().find(is_flat).ok_or(ShapeError::PathOutOfPlane)?;
    let is_closed = path.len() > 2 && subtract(path[0], path[path.len() - 1]).iter().all(|v| v.abs() < SAME);
    let points: Vec<Point> = path.iter().map(plane.flat).collect();
    let frame = compose(mirrored, &plane.basis);
    let height = path[0][plane.axis];
    let mut prisms = Vec::new();
    for Band { out, up } in bands {
        let offsets = if plane.is_level { *out } else { [-up[1], -up[0]] };
        let [from, to] = if plane.is_level { *up } else { *out };
        let base = place(scaled(plane.basis[2], height + (from + to) / 2.0));
        let corners = mitres(&points, is_closed)?;
        prisms.extend(strips(&points, &corners, offsets)?.iter().map(|outline| prism(outline, base, frame, to - from)));
    }
    Ok(prisms)
}
