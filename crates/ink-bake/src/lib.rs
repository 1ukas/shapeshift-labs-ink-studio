pub mod arena;
pub mod post;
pub mod schema;

use std::cell::RefCell;

use arena::Arena;
use post::PostScratch;

struct EngineState {
    arena: Arena,
    scratch: PostScratch,
    level_meta: Vec<u32>,
}

impl EngineState {
    const fn new() -> Self {
        Self {
            arena: Arena::new(),
            scratch: PostScratch::new(),
            level_meta: Vec::new(),
        }
    }
}

thread_local! {
    static STATE: RefCell<EngineState> = const { RefCell::new(EngineState::new()) };
}

fn with_state<R>(f: impl FnOnce(&mut EngineState) -> R) -> R {
    STATE.with(|cell| f(&mut cell.borrow_mut()))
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
    with_state(|state| state.arena.set_scene(bytes));
    1
}

#[no_mangle]
pub extern "C" fn bake_tile(
    _tile_id: u32,
    _x0: f32,
    _y0: f32,
    _z0: f32,
    _x1: f32,
    _y1: f32,
    _z1: f32,
) -> u32 {
    0
}

#[no_mangle]
pub extern "C" fn post_process(
    data_ptr: *mut f32,
    normals_ptr: *mut f32,
    owners_ptr: *mut u32,
    count: usize,
    generate_lods: u32,
) -> u32 {
    if count == 0 || data_ptr.is_null() || normals_ptr.is_null() || owners_ptr.is_null() {
        with_state(|state| {
            state.arena.reset_out();
            state.level_meta.clear();
        });
        return 0;
    }
    let (data, normals, owners) = unsafe {
        (
            std::slice::from_raw_parts_mut(data_ptr, count * schema::SPLAT_STRIDE),
            std::slice::from_raw_parts_mut(normals_ptr, count * schema::NORMAL_STRIDE),
            std::slice::from_raw_parts_mut(owners_ptr, count),
        )
    };
    with_state(|state| {
        post::post_process(
            data,
            normals,
            owners,
            count,
            generate_lods != 0,
            &mut state.arena,
            &mut state.scratch,
            &mut state.level_meta,
        )
    })
}

#[no_mangle]
pub extern "C" fn post_level_meta_ptr() -> *const u32 {
    with_state(|state| state.level_meta.as_ptr())
}
