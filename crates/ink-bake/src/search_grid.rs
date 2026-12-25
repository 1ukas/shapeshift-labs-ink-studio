use crate::gpu_scene::{visits, Places};
use crate::sdf::{join_boxes, Scene, INFINITE_SOLID_RADIUS, NOWHERE};

const BRICK: usize = 8;
const BRICK_CELLS: usize = BRICK * BRICK * BRICK;
const NEGATIVE_STEP: u32 = 1 << 16;
const NONE: u32 = u32::MAX;
const EMPTY_LIST: u32 = 0;

// A shape of a layer and the cells it reaches, from `low` up to and including `high`.
struct Member {
    index: u32,
    layer: u32,
    is_negative: bool,
    low: [i32; 3],
    high: [i32; 3],
}

// The members that some cells of a brick have in common: those of `base` and one more.
struct Group {
    base: u32,
    member: u32,
    list: u32,
    split_by: u32,
    split_into: u32,
}

impl Group {
    fn new(base: u32, member: u32) -> Self {
        Self { base, member, list: EMPTY_LIST, split_by: NONE, split_into: NONE }
    }
}

// The members that reach into each brick, in their order.
struct Visitors {
    ends: Vec<u32>,
    members: Vec<u32>,
}

impl Visitors {
    const fn new() -> Self {
        Self { ends: Vec::new(), members: Vec::new() }
    }

    fn of(&self, brick: usize) -> std::ops::Range<usize> {
        let first = if brick == 0 { 0 } else { self.ends[brick - 1] };
        first as usize..self.ends[brick] as usize
    }
}

// Every cell points at a list in `items`: its length, then for each layer a run of shapes. Cells of a brick with the same shapes share one.
pub struct SearchGrid {
    pub origin: [f64; 3],
    pub cell: f64,
    pub dims: [usize; 3],
    members: Vec<Member>,
    brick_count: u32,
    visitors: Visitors,
    groups: Vec<Group>,
    chain: Vec<u32>,
    pub bricks: Vec<u32>,
    pub cells: Vec<u32>,
    pub items: Vec<u32>,
}

impl SearchGrid {
    pub const fn new() -> Self {
        Self { origin: [0.0; 3], cell: 1.0, dims: [0; 3], members: Vec::new(), brick_count: 0, visitors: Visitors::new(), groups: Vec::new(), chain: Vec::new(), bricks: Vec::new(), cells: Vec::new(), items: Vec::new() }
    }

    // For every cell: the shapes whose distance can drop below `reach` inside it.
    pub fn build(&mut self, scene: &Scene, order: &[u32], places: &Places, reach: f64, cell: f64) {
        let level = level_box(places, reach);
        self.origin = [level[0], level[1], level[2]];
        self.cell = cell;
        self.dims = std::array::from_fn(|i| ((level[i + 3] - level[i]) / cell / BRICK as f64).ceil().max(1.0) as usize);
        let mut members = std::mem::take(&mut self.members);
        members.clear();
        self.list_members(scene, order, places, reach, &mut members);
        self.place_bricks(&members);
        self.list_visitors(&members);
        self.write_cells(&members);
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
        self.visitors.ends.clear();
        for member in members {
            for_each_brick(member, self.dims, |place| {
                let brick = &mut self.bricks[place];
                if *brick == NONE {
                    *brick = self.brick_count;
                    self.brick_count += 1;
                    self.visitors.ends.push(0);
                }
                self.visitors.ends[*brick as usize] += 1;
            });
        }
    }

    fn list_visitors(&mut self, members: &[Member]) {
        let Visitors { ends, members: visitors } = &mut self.visitors;
        let total = ends.iter_mut().fold(0, |first, end| {
            let next = first + *end;
            *end = first;
            next
        });
        visitors.clear();
        visitors.resize(total as usize, 0);
        for (index, member) in members.iter().enumerate() {
            for_each_brick(member, self.dims, |place| {
                let end = &mut ends[self.bricks[place] as usize];
                visitors[*end as usize] = index as u32;
                *end += 1;
            });
        }
    }

    fn write_cells(&mut self, members: &[Member]) {
        self.cells.clear();
        self.cells.reserve(self.brick_count as usize * BRICK_CELLS);
        self.cells.resize(self.brick_count as usize * BRICK_CELLS, EMPTY_LIST);
        self.items.clear();
        self.items.push(0);
        for x in 0..self.dims[0] {
            for y in 0..self.dims[1] {
                for z in 0..self.dims[2] {
                    let brick = self.bricks[(x * self.dims[1] + y) * self.dims[2] + z];
                    if brick != NONE {
                        self.write_brick(members, brick as usize, [x, y, z]);
                    }
                }
            }
        }
    }

    // Browsers optimize a function between two calls but never inside a running one, so every brick gets a call of its own.
    #[inline(never)]
    fn write_brick(&mut self, members: &[Member], brick: usize, at: [usize; 3]) {
        let mut group_of = [0; BRICK_CELLS];
        self.groups.clear();
        self.groups.push(Group::new(0, NONE));
        for visitor in self.visitors.of(brick) {
            let index = self.visitors.members[visitor];
            split_groups(&mut self.groups, &mut group_of, index, inside_brick(&members[index as usize], at));
        }
        let cells = &mut self.cells[brick * BRICK_CELLS..(brick + 1) * BRICK_CELLS];
        for (cell, &group) in cells.iter_mut().zip(&group_of) {
            let shared = &mut self.groups[group as usize];
            if group != 0 && shared.list == EMPTY_LIST {
                shared.list = self.items.len() as u32;
                write_list(&self.groups, group, members, &mut self.chain, &mut self.items);
            }
            *cell = self.groups[group as usize].list;
        }
    }
}

// The cells that a member reaches leave their groups for new ones, which have that member too.
fn split_groups(groups: &mut Vec<Group>, group_of: &mut [u32; BRICK_CELLS], member: u32, [low, high]: [[usize; 3]; 2]) {
    for x in low[0]..=high[0] {
        for y in low[1]..=high[1] {
            let column = (x * BRICK + y) * BRICK;
            for group in &mut group_of[column + low[2]..=column + high[2]] {
                let next = groups.len() as u32;
                let left = &mut groups[*group as usize];
                if left.split_by != member {
                    left.split_by = member;
                    left.split_into = next;
                    groups.push(Group::new(*group, member));
                }
                *group = groups[*group as usize].split_into;
            }
        }
    }
}

// A hollow only counts where its layer has something to cut.
fn write_list(groups: &[Group], group: u32, members: &[Member], chain: &mut Vec<u32>, items: &mut Vec<u32>) {
    chain.clear();
    let mut at = group;
    while at != 0 {
        chain.push(groups[at as usize].member);
        at = groups[at as usize].base;
    }
    let length = items.len();
    items.push(0);
    let mut layer = NONE;
    let mut counts = 0;
    for &index in chain.iter().rev() {
        let member = &members[index as usize];
        if member.layer != layer {
            if member.is_negative {
                continue;
            }
            layer = member.layer;
            items.push(layer);
            counts = items.len();
            items.push(0);
        }
        items[counts] += if member.is_negative { NEGATIVE_STEP } else { 1 };
        items.push(member.index);
    }
    items[length] = (items.len() - length - 1) as u32;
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

// Calls `visit` with the place of every brick that a member reaches into.
fn for_each_brick(member: &Member, dims: [usize; 3], mut visit: impl FnMut(usize)) {
    let [low, high] = [member.low, member.high].map(|corner| corner.map(|v| v as usize / BRICK));
    for x in low[0]..=high[0] {
        for y in low[1]..=high[1] {
            for z in low[2]..=high[2] {
                visit((x * dims[1] + y) * dims[2] + z);
            }
        }
    }
}

// The first and last cell of a member along each axis of the brick at `at`.
fn inside_brick(member: &Member, at: [usize; 3]) -> [[usize; 3]; 2] {
    let within = |cell: i32, axis: usize| (cell - (at[axis] * BRICK) as i32).clamp(0, BRICK as i32 - 1) as usize;
    [std::array::from_fn(|axis| within(member.low[axis], axis)), std::array::from_fn(|axis| within(member.high[axis], axis))]
}
