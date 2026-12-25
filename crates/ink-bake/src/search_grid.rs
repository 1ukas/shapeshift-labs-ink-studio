use std::ops::Range;

pub const MEMBER_WORDS: usize = 9;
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

impl Member {
    fn read(words: &[u32]) -> Self {
        let corner = |at: usize| [words[at] as i32, words[at + 1] as i32, words[at + 2] as i32];
        Self { index: words[0], layer: words[1], is_negative: words[2] != 0, low: corner(3), high: corner(6) }
    }

    fn reaches_nothing(&self) -> bool {
        (0..3).any(|i| self.high[i] < self.low[i])
    }
}

#[derive(Clone, Copy)]
struct Run {
    layer: u32,
    header: u32,
}

pub struct SearchGrid {
    dims: [usize; 3],
    brick_count: u32,
    runs: Vec<Run>,
    cursor: Vec<u32>,
    pub bricks: Vec<u32>,
    pub cells: Vec<u32>,
    pub items: Vec<u32>,
}

impl SearchGrid {
    pub const fn new() -> Self {
        Self { dims: [0; 3], brick_count: 0, runs: Vec::new(), cursor: Vec::new(), bricks: Vec::new(), cells: Vec::new(), items: Vec::new() }
    }

    // For every cell: the members that reach it, in runs per layer.
    pub fn build(&mut self, member_words: &[u32], dims: [usize; 3]) {
        let members: Vec<Member> = member_words.chunks_exact(MEMBER_WORDS).map(Member::read).filter(|member| !member.reaches_nothing()).collect();
        self.dims = dims;
        self.place_bricks(&members);
        self.count_items(&members);
        self.write_items(&members);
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
