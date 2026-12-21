const MIN_CAPACITY: usize = 1024;

fn align_up(value: usize, align: usize) -> usize {
    let mask = align - 1;
    (value + mask) & !mask
}

fn grow_to(buf: &mut Vec<u8>, needed: usize) {
    if needed <= buf.len() {
        return;
    }
    let next = needed.max(buf.len().saturating_mul(2)).max(MIN_CAPACITY);
    buf.resize(next, 0);
}

pub struct Arena {
    in_chunks: Vec<Vec<u8>>,
    in_chunk: usize,
    in_pos: usize,
    out_buf: Vec<u8>,
    out_len: usize,
}

impl Arena {
    pub const fn new() -> Self {
        Self {
            in_chunks: Vec::new(),
            in_chunk: 0,
            in_pos: 0,
            out_buf: Vec::new(),
            out_len: 0,
        }
    }

    pub fn reset(&mut self) {
        self.in_chunk = 0;
        self.in_pos = 0;
        self.out_len = 0;
    }

    pub fn reset_out(&mut self) {
        self.out_len = 0;
    }

    pub fn alloc(&mut self, size: usize, align: usize) -> *mut u8 {
        let align = align.max(1).next_power_of_two();
        while self.in_chunk < self.in_chunks.len() {
            let start = align_up(self.in_pos, align);
            if let Some(end) = start.checked_add(size) {
                if end <= self.in_chunks[self.in_chunk].len() {
                    self.in_pos = end;
                    return unsafe { self.in_chunks[self.in_chunk].as_mut_ptr().add(start) };
                }
            }
            self.in_chunk += 1;
            self.in_pos = 0;
        }
        let prev_cap = self.in_chunks.last().map_or(0, Vec::len);
        let cap = size
            .saturating_add(align)
            .max(prev_cap.saturating_mul(2))
            .max(MIN_CAPACITY);
        self.in_chunks.push(vec![0u8; cap]);
        self.in_chunk = self.in_chunks.len() - 1;
        let base = self.in_chunks[self.in_chunk].as_mut_ptr() as usize;
        let offset = align_up(base, align) - base;
        self.in_pos = offset + size;
        unsafe { self.in_chunks[self.in_chunk].as_mut_ptr().add(offset) }
    }

    pub fn alloc_out(&mut self, size: usize, align: usize) -> usize {
        let align = align.max(1).next_power_of_two();
        let start = align_up(self.out_len, align);
        let end = start + size;
        grow_to(&mut self.out_buf, end);
        self.out_len = end;
        start
    }

    pub fn out_base_ptr(&self) -> *const u8 {
        self.out_buf.as_ptr()
    }

    pub fn out_base_mut_ptr(&mut self) -> *mut u8 {
        self.out_buf.as_mut_ptr()
    }
}
