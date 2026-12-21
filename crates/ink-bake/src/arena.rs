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
    scene_buf: Vec<u8>,
    in_buf: Vec<u8>,
    in_len: usize,
    out_buf: Vec<u8>,
    out_len: usize,
}

impl Arena {
    pub const fn new() -> Self {
        Self {
            scene_buf: Vec::new(),
            in_buf: Vec::new(),
            in_len: 0,
            out_buf: Vec::new(),
            out_len: 0,
        }
    }

    pub fn reset(&mut self) {
        self.in_len = 0;
        self.out_len = 0;
    }

    pub fn reset_out(&mut self) {
        self.out_len = 0;
    }

    pub fn alloc(&mut self, size: usize, align: usize) -> *mut u8 {
        let align = align.max(1).next_power_of_two();
        let start = align_up(self.in_len, align);
        let end = start + size;
        grow_to(&mut self.in_buf, end);
        self.in_len = end;
        unsafe { self.in_buf.as_mut_ptr().add(start) }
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

    pub fn set_scene(&mut self, bytes: &[u8]) {
        self.scene_buf.clear();
        self.scene_buf.extend_from_slice(bytes);
    }

    pub fn scene(&self) -> &[u8] {
        &self.scene_buf
    }
}
