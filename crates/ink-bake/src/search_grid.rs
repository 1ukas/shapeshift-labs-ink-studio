use std::ops::Range;

use crate::gpu_scene::{visits, Places};
use crate::sdf::{join_boxes, Scene, INFINITE_SOLID_RADIUS, NOWHERE};

const BRICK: usize = 8;
const BRICK_CELLS: usize = BRICK * BRICK * BRICK;
const RUN_HEADER: u32 = 2;
const NEGATIVE_STEP: u32 = 1 << 16;
const NONE: u32 = u32::MAX;

// A shape of a layer and the cells it reaches, from `low` up to and including `high`.
struct Member {
    index: u32,
    layer: u32,
    is_negative: bool,
    low: [i32; 3],
    high: [i32; 3],
}

#[derive(Clone, Copy)]
struct Run {
    layer: u32,
    header: u32,
}

pub struct SearchGrid {
    pub origin: [f64; 3],
    pub cell: f64,
    pub dims: [usize; 3],
    members: Vec<Member>,
    brick_count: u32,
    runs: Vec<Run>,
    cursor: Vec<u32>,
    pub bricks: Vec<u32>,
    pub cells: Vec<u32>,
    pub items: Vec<u32>,
}

impl SearchGrid {
    pub const fn new() -> Self {
        Self { origin: [0.0; 3], cell: 1.0, dims: [0; 3], members: Vec::new(), brick_count: 0, runs: Vec::new(), cursor: Vec::new(), bricks: Vec::new(), cells: Vec::new(), items: Vec::new() }
    }

    // For every cell: the shapes whose distance can drop below `reach` inside it, in runs per layer.
    pub fn build(&mut self, scene: &Scene, order: &[u32], places: &Places, reach: f64, cell: f64) {
        let level = level_box(places, reach);
        self.origin = [level[0], level[1], level[2]];
        self.cell = cell;
        self.dims = std::array::from_fn(|i| ((level[i + 3] - level[i]) / cell / BRICK as f64).ceil().max(1.0) as usize);
        let mut members = std::mem::take(&mut self.members);
        members.clear();
        self.list_members(scene, order, places, reach, &mut members);
        self.place_bricks(&members);
        self.count_items(&members);
        self.write_items(&members);
        self.members = members;
    }

    // Origin, cells per meter and bricks along each axis, as the shaders read them.
    pub fn place(&self) -> [u32; 7] {
        let [x, y, z] = self.origin.map(|v| (v as f32).to_bits());
        let [columns, layers, rows] = self.dims.map(|dim| dim as u32);
        [x, y, z, (1.0 / self.cell as f32).to_bits(), columns, layers, rows]
    }

    // Blends depend on the order inside a group, and a shape without end comes last unless it shares a group.
    fn list_members(&self, scene: &Scene, order: &[u32], places: &Places, reach: f64, members: &mut Vec<Member>) {
        let is_endless = |index: u32| scene.prims[index as usize].br > INFINITE_SOLID_RADIUS;
        let group = |index: u32| scene.prims[index as usize].group;
        for (layer, positives, negatives) in visits(scene, order) {
            let mut add = |index: u32, is_negative: bool| members.extend(self.member(scene, places, reach, index, layer, is_negative));
            if positives.windows(2).any(|pair| group(pair[0]) == group(pair[1]) && is_endless(pair[0]) != is_endless(pair[1])) {
                positives.iter().for_each(|&index| add(index, false));
            } else {
                for endless in [false, true] {
                    positives.iter().filter(|&&index| is_endless(index) == endless).for_each(|&index| add(index, false));
                }
            }
            negatives.iter().for_each(|&index| add(index, true));
        }
    }

    fn member(&self, scene: &Scene, places: &Places, reach: f64, index: u32, layer: u32, is_negative: bool) -> Option<Member> {
        let place = &places[index as usize];
        let pad = (reach + 2.0 * scene.prims[index as usize].k as f64 + place.sag) / place.slope;
        let cell_of = |v: f64, axis: usize| ((v - self.origin[axis]) / self.cell).floor();
        let low = std::array::from_fn(|i| cell_of(place.aabb[i] - pad, i).max(0.0) as i32);
        let high = std::array::from_fn(|i| cell_of(place.aabb[i + 3] + pad, i).min((self.dims[i] * BRICK - 1) as f64) as i32);
        let reaches_cells = place.is_real() && (0..3).all(|i| low[i] <= high[i]);
        reaches_cells.then_some(Member { index, layer, is_negative, low, high })
    }

    fn place_bricks(&mut self, members: &[Member]) {
        self.brick_count = 0;
        self.bricks.clear();
        self.bricks.resize(self.dims.iter().product(), NONE);
        for Member { low, high, .. } in members {
            for x in low[0] >> 3..=high[0] >> 3 {
                for y in low[1] >> 3..=high[1] >> 3 {
                    for z in low[2] >> 3..=high[2] >> 3 {
                        let brick = &mut self.bricks[(x as usize * self.dims[1] + y as usize) * self.dims[2] + z as usize];
                        if *brick == NONE {
                            *brick = self.brick_count;
                            self.brick_count += 1;
                        }
                    }
                }
            }
        }
    }

    fn cell_count(&self) -> usize {
        self.brick_count as usize * BRICK_CELLS
    }

    fn clear_runs(&mut self) {
        self.runs.clear();
        self.runs.reserve(self.cell_count());
        for _ in 0..self.brick_count {
            self.runs.extend_from_slice(&[Run { layer: NONE, header: 0 }; BRICK_CELLS]);
        }
    }

    fn count_items(&mut self, members: &[Member]) {
        self.clear_runs();
        self.cells.clear();
        self.cells.resize(self.cell_count() + 1, 0);
        for member in members {
            self.count_member(member);
        }
        let mut total = 0;
        for brick in self.cells.chunks_mut(BRICK_CELLS) {
            total = sum_up(brick, total);
        }
    }

    // Browsers optimize a function between two calls but never inside a running one, so every member gets a call of its own.
    #[inline(never)]
    fn count_member(&mut self, member: &Member) {
        let Self { dims, runs, bricks, cells, .. } = self;
        for_each_column(member, *dims, bricks, |range| {
            for (run, count) in runs[range.clone()].iter_mut().zip(&mut cells[range.start + 1..range.end + 1]) {
                if run.layer == member.layer {
                    *count += 1;
                } else if !member.is_negative {
                    run.layer = member.layer;
                    *count += 1 + RUN_HEADER;
                }
            }
        });
    }

    fn write_items(&mut self, members: &[Member]) {
        self.clear_runs();
        self.cursor.clear();
        self.cursor.extend_from_slice(&self.cells[..self.cells.len() - 1]);
        self.items.clear();
        self.items.resize(self.cells[self.cells.len() - 1] as usize, 0);
        for member in members {
            self.write_member(member);
        }
    }

    #[inline(never)]
    fn write_member(&mut self, member: &Member) {
        let Self { dims, runs, bricks, cursor, items, .. } = self;
        for_each_column(member, *dims, bricks, |range| {
            for (run, next) in runs[range.clone()].iter_mut().zip(&mut cursor[range]) {
                if run.layer != member.layer {
                    if member.is_negative {
                        continue;
                    }
                    *run = Run { layer: member.layer, header: *next };
                    items[*next as usize] = member.layer;
                    *next += RUN_HEADER;
                }
                items[run.header as usize + 1] += if member.is_negative { NEGATIVE_STEP } else { 1 };
                items[*next as usize] = member.index;
                *next += 1;
            }
        });
    }
}

fn level_box(places: &Places, reach: f64) -> [f64; 6] {
    let far = INFINITE_SOLID_RADIUS as f64;
    places.iter().fold(NOWHERE, |level, place| {
        join_boxes(level, std::array::from_fn(|i| match place.aabb[i] {
            low if i < 3 && low > -far => low - reach,
            high if i >= 3 && high < far => high + reach,
            _ => NOWHERE[i],
        }))
    })
}

#[inline(never)]
fn sum_up(counts: &mut [u32], before: u32) -> u32 {
    counts.iter_mut().fold(before, |total, count| {
        *count += total;
        *count
    })
}

// Cells of a brick that follow each other along z lie next to each other in memory.
#[inline]
fn for_each_column(member: &Member, dims: [usize; 3], bricks: &[u32], mut visit: impl FnMut(Range<usize>)) {
    let [low, high] = [member.low, member.high].map(|corner| corner.map(|v| v as usize));
    for x in low[0]..=high[0] {
        for y in low[1]..=high[1] {
            let column = ((x >> 3) * dims[1] + (y >> 3)) * dims[2];
            let inner = ((x & 7) * BRICK + (y & 7)) * BRICK;
            for brick in low[2] >> 3..=high[2] >> 3 {
                let first = bricks[column + brick] as usize * BRICK_CELLS + inner;
                let from = if brick == low[2] >> 3 { low[2] & 7 } else { 0 };
                let to = if brick == high[2] >> 3 { high[2] & 7 } else { BRICK - 1 };
                visit(first + from..first + to + 1);
            }
        }
    }
}
