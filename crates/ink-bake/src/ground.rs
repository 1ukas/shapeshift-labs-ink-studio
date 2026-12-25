use crate::schema::ground_stamps::*;
use crate::schema::MASK_POLY_STRIDE;

const ROLL_FREQUENCY: f64 = 0.11;
const STAMP_HEAD: usize = 6;
const UNSTAMPED: usize = usize::MAX;
const INSIDE: u32 = 1;

#[derive(Clone, Copy)]
#[repr(C)]
pub struct GroundGrid {
    pub x0: f64,
    pub z0: f64,
    pub cell: f64,
    pub cols: f64,
    pub rows: f64,
    pub roll_rise: f64,
}

// Painted height differences on a grid of their own.
#[derive(Clone, Copy)]
#[repr(C)]
pub struct DeltaGrid {
    pub x0: f64,
    pub z0: f64,
    pub cell: f64,
    pub cols: f64,
    pub rows: f64,
}

pub struct Deltas<'a> {
    pub grid: &'a DeltaGrid,
    pub values: &'a [f32],
}

pub struct Rooms<'a> {
    pub polys: &'a [u32],
    pub verts: &'a [f32],
}

struct Stamp<'a> {
    kind: u32,
    bounds: [f64; 4],
    // Mounds rise together until a path has eased them.
    round: usize,
    values: &'a [f64],
}

// What the stamps of one round have done to a height so far.
#[derive(Clone, Copy)]
struct Round {
    id: usize,
    base: f64,
    raised: f64,
    eased: f64,
}

impl Round {
    const NONE: Self = Self { id: UNSTAMPED, base: 0.0, raised: 0.0, eased: 1.0 };

    fn enter(&mut self, id: usize, height: f64) {
        if self.id != id {
            *self = Self { id, base: height, raised: 0.0, eased: 1.0 };
        }
    }

    fn height(&self) -> f64 {
        (self.base + self.raised) * self.eased
    }

    fn apply(&mut self, stamp: &Stamp, id: usize, x: f64, z: f64, height: &mut f64) {
        match stamp.kind {
            RAISE => {
                self.enter(id, *height);
                self.raised = self.raised.max(mound(stamp.values, x, z));
                *height = self.height();
            }
            EASE => {
                self.enter(id, *height);
                self.eased = self.eased.min(path(stamp.values, x, z));
                *height = self.height();
            }
            _ => {
                *height = flattened(stamp.values, x, z, *height);
                *self = Self::NONE;
            }
        }
    }
}

fn mound(values: &[f64], x: f64, z: f64) -> f64 {
    let &[cx, cz, along_x, along_z, across_x, across_z, half_length, half_width, rise] = values else { return 0.0 };
    let (dx, dz) = (x - cx, z - cz);
    let r2 = ((dx * along_x + dz * along_z) / half_length).powi(2) + ((dx * across_x + dz * across_z) / half_width).powi(2);
    if r2 < 1.0 { rise * (1.0 - r2).powi(2) } else { 0.0 }
}

fn path(values: &[f64], x: f64, z: f64) -> f64 {
    let &[ax, az, bx, bz, half_width, ease] = values else { return 1.0 };
    let (dx, dz) = (bx - ax, bz - az);
    let length_sq = dx * dx + dz * dz;
    let t = (((x - ax) * dx + (z - az) * dz) / if length_sq == 0.0 { 1.0 } else { length_sq }).clamp(0.0, 1.0);
    (((ax + dx * t - x).hypot(az + dz * t - z) - half_width) / ease).clamp(0.0, 1.0)
}

fn flattened(values: &[f64], x: f64, z: f64, height: f64) -> f64 {
    let &[cx, level, cz, across_x, across_z, along_x, along_z, scale, half_width, half_length, falloff] = values else { return height };
    let (dx, dz) = (x - cx, z - cz);
    let u = (((dx * across_x + dz * across_z) / scale).abs() - half_width).max(0.0);
    let v = (((dx * along_x + dz * along_z) / scale).abs() - half_length).max(0.0);
    let distance = u.hypot(v);
    if distance == 0.0 {
        return level;
    }
    if distance >= falloff {
        return height;
    }
    let t = 1.0 - distance / falloff;
    height + (level - height) * (t * t * (3.0 - 2.0 * t))
}

fn stamps_of(floats: &[f64]) -> Vec<Stamp<'_>> {
    let mut stamps = Vec::new();
    let (mut at, mut round, mut has_eased) = (0, 0, false);
    while at < floats.len() {
        let head = &floats[at..at + STAMP_HEAD];
        let kind = head[0] as u32;
        if kind == RAISE && has_eased {
            round += 1;
            has_eased = false;
        }
        has_eased |= kind == EASE;
        let end = at + STAMP_HEAD + head[5] as usize;
        stamps.push(Stamp { kind, bounds: [head[1], head[2], head[3], head[4]], round, values: &floats[at + STAMP_HEAD..end] });
        at = end;
    }
    stamps
}

fn hash(x: f64, z: f64) -> f64 {
    let s = (x * 127.1 + z * 74.7).sin() * 43758.5453;
    s - s.floor()
}

fn mix(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}

fn smooth(t: f64) -> f64 {
    t * t * (3.0 - 2.0 * t)
}

// The columns that lie in one cell of the noise, and how far each is across it.
struct RollCell {
    ix: f64,
    across: Vec<f64>,
}

fn roll_cells(cols: usize, x_of: impl Fn(usize) -> f64) -> Vec<RollCell> {
    let mut cells: Vec<RollCell> = Vec::new();
    for scaled in (0..cols).map(|col| x_of(col) * ROLL_FREQUENCY) {
        let ix = scaled.floor();
        if cells.last().is_none_or(|cell| cell.ix != ix) {
            cells.push(RollCell { ix, across: Vec::new() });
        }
        if let Some(cell) = cells.last_mut() {
            cell.across.push(smooth(scaled - ix));
        }
    }
    cells
}

// Value noise along one row of the ground, from -rise to rise.
fn roll_along(cells: &[RollCell], z: f64, rise: f64, heights: &mut Vec<f64>) {
    let scaled = z * ROLL_FREQUENCY;
    let iz = scaled.floor();
    let w = smooth(scaled - iz);
    for RollCell { ix, across } in cells {
        let [a, b, c, d] = [hash(*ix, iz), hash(ix + 1.0, iz), hash(*ix, iz + 1.0), hash(ix + 1.0, iz + 1.0)];
        heights.extend(across.iter().map(|&u| (mix(mix(a, b, u), mix(c, d, u), w) - 0.5) * rise * 2.0));
    }
}

impl Deltas<'_> {
    fn at(&self, x: f64, z: f64) -> f64 {
        let DeltaGrid { x0, z0, cell, cols, rows } = *self.grid;
        let (u, v) = ((x - x0) / cell, (z - z0) / cell);
        if u < 0.0 || v < 0.0 || u > cols - 1.0 || v > rows - 1.0 {
            return 0.0;
        }
        let (c, r) = (u.floor().min(cols - 2.0), v.floor().min(rows - 2.0));
        let (fu, fv) = (u - c, v - r);
        let value = |row: f64, col: f64| self.values[(row * cols + col) as usize] as f64;
        let top = value(r, c) * (1.0 - fu) + value(r, c + 1.0) * fu;
        let bottom = value(r + 1.0, c) * (1.0 - fu) + value(r + 1.0, c + 1.0) * fu;
        top * (1.0 - fv) + bottom * fv
    }
}

impl Rooms<'_> {
    // Marks the columns of a row that lie inside. A later room covers the earlier ones.
    fn mark_inside(&self, z: f64, x_of: impl Fn(usize) -> f64, is_inside: &mut [bool], crossings: &mut Vec<f64>) {
        for poly in self.polys.chunks_exact(MASK_POLY_STRIDE) {
            let [x0, z0, x1, z1] = [3, 4, 5, 6].map(|i| f32::from_bits(poly[i]) as f64);
            if z < z0 || z > z1 {
                continue;
            }
            self.cross(poly[0] as usize, poly[1] as usize, z, crossings);
            for (col, inside) in is_inside.iter_mut().enumerate() {
                let x = x_of(col);
                if x >= x0 && x <= x1 && crossings.iter().filter(|&&crossing| x < crossing).count() % 2 == 1 {
                    *inside = poly[2] == INSIDE;
                }
            }
        }
    }

    fn cross(&self, start: usize, count: usize, z: f64, crossings: &mut Vec<f64>) {
        let corners = &self.verts[start..start + count * 2];
        let corner = |i: usize| (corners[i * 2] as f64, corners[i * 2 + 1] as f64);
        crossings.clear();
        crossings.extend((0..count).filter_map(|i| {
            let ((ax, az), (bx, bz)) = (corner(i), corner((i + count - 1) % count));
            ((az > z) != (bz > z)).then(|| ((bx - ax) * (z - az)) / (bz - az) + ax)
        }));
    }
}

// The heights of the whole ground: gentle rolls and painted differences, then every stamp in level order. Rooms cut off what rises into them.
pub fn ground_heights(grid: &GroundGrid, stamps: &[f64], deltas: Option<&Deltas>, rooms: &Rooms, heights: &mut Vec<f32>) {
    let stamps = stamps_of(stamps);
    let round_count = stamps.last().map_or(1, |stamp| stamp.round + 1);
    let (cols, rows) = (grid.cols as usize, grid.rows as usize);
    let x_of = |col: usize| grid.x0 + col as f64 * grid.cell;
    let cells = roll_cells(cols, x_of);
    let mut row_heights = Vec::with_capacity(cols);
    let mut rounds = vec![Round::NONE; cols];
    let mut is_inside = vec![false; cols];
    let mut crossings = Vec::new();
    heights.clear();
    heights.reserve(cols * rows);
    for row in 0..rows {
        let z = grid.z0 + row as f64 * grid.cell;
        row_heights.clear();
        roll_along(&cells, z, grid.roll_rise, &mut row_heights);
        if let Some(deltas) = deltas {
            row_heights.iter_mut().enumerate().for_each(|(col, height)| *height += deltas.at(x_of(col), z));
        }
        for stamp in stamps.iter().filter(|stamp| z >= stamp.bounds[2] && z <= stamp.bounds[3]) {
            let [x0, x1, ..] = stamp.bounds;
            let first = ((x0 - grid.x0) / grid.cell).floor().max(0.0) as usize;
            for (col, height) in row_heights.iter_mut().enumerate().skip(first) {
                let x = x_of(col);
                if x > x1 {
                    break;
                }
                if x >= x0 {
                    rounds[col].apply(stamp, row * round_count + stamp.round, x, z, height);
                }
            }
        }
        is_inside.fill(false);
        rooms.mark_inside(z, x_of, &mut is_inside, &mut crossings);
        heights.extend(row_heights.iter().zip(&is_inside).map(|(&height, &inside)| if inside { height.min(0.0) } else { height } as f32));
    }
}
