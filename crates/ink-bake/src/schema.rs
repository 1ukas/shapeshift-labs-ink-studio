pub const VERSION: u32 = 2;
pub const MAGIC: u32 = 0x494E4B42;
pub const SPLAT_STRIDE: usize = 8;
pub const SPLAT_BYTES: usize = 32;
pub const SPLAT_WORDS: usize = 8;

pub const REC_BYTES: u32 = 32;
pub const REC_WORDS: u32 = 8;
pub const REC_POS_X: u32 = 0;
pub const REC_POS_Y: u32 = 1;
pub const REC_POS_Z: u32 = 2;
pub const REC_QUAT_LO: u32 = 3;
pub const REC_QUAT_HI_SX: u32 = 4;
pub const REC_SY_SZ: u32 = 5;
pub const REC_COLOR_ALPHA: u32 = 6;
pub const REC_META: u32 = 7;
pub const REC_QUAT_IDX_MASK: u32 = 3;
pub const REC_QUAT_BITS: u32 = 15;
pub const REC_QUAT_MAX: u32 = 16383;
pub const REC_QUAT_MASK: u32 = 32767;
pub const REC_QUAT_C0_SHIFT: u32 = 2;
pub const REC_QUAT_C1_SHIFT: u32 = 17;
pub const REC_SX_SHIFT: u32 = 16;
pub const REC_SZ_SHIFT: u32 = 16;
pub const REC_SCALE_MASK: u32 = 65535;
pub const REC_COLOR_MASK: u32 = 16777215;
pub const REC_ALPHA_LO_SHIFT: u32 = 24;
pub const REC_ALPHA_LO_MASK: u32 = 255;
pub const REC_ALPHA_HI_SHIFT: u32 = 28;
pub const REC_ALPHA_HI_MASK: u32 = 3;
pub const REC_ALPHA_MID: u32 = 512;
pub const REC_ALPHA_MAX: u32 = 1023;
pub const REC_ALPHA_SOLID: f32 = 3.0;
pub const REC_OPACITY_SHIFT: u32 = 0;
pub const REC_OPACITY_MASK: u32 = 255;
pub const REC_FLAG_TILE: u32 = 256;
pub const REC_FLAG_EMISSIVE: u32 = 2048;
pub const REC_FLAG_HAS_NORMAL: u32 = 4096;
pub const REC_SHELL_SHIFT: u32 = 13;
pub const REC_SHELL_MASK: u32 = 32767;
pub const REC_RUBBLE_INDEX_MASK: u32 = 262143;
pub const REC_RUBBLE_TAG_SHIFT: u32 = 18;
pub const REC_RUBBLE_TAG_MASK: u32 = 3;
pub const REC_RUBBLE_DEEP_MASK: u32 = 65535;
pub const LOD_VOXELS: [f32; 5] = [0.1, 0.2, 0.4, 0.8, 1.2];
pub const LOD_VOXELS_F64: [f64; 5] = [0.1, 0.2, 0.4, 0.8, 1.2];
pub const HEADER_STRIDE: usize = 20;
pub const LAYER_STRIDE: usize = 4;
pub const PRIM_META_STRIDE: usize = 8;
pub const PRIM_FLOAT_STRIDE: usize = 17;
pub const MASK_POLY_STRIDE: usize = 8;
pub const MATERIAL_STRIDE: usize = 8;
pub const CONFIG_HEADER_STRIDE: usize = 12;
pub const GPU_PRIM_STRIDE: usize = 40;
pub const FACE_SOURCE_STRIDE: usize = 8;
pub const SAMPLE_ROW_STRIDE: usize = 12;
pub const SAMPLE_SPAN_STRIDE: usize = 3;
pub const CASTER_STRIDE: usize = 20;

pub const OP_BOX: u32 = 1;
pub const OP_BALL: u32 = 2;
pub const OP_LATHE: u32 = 3;
pub const OP_TUBE: u32 = 4;
pub const OP_TORUS: u32 = 5;
pub const OP_EXTRUDE: u32 = 6;
pub const OP_VAULT: u32 = 8;
pub const OP_HEIGHTFIELD: u32 = 9;
pub const OP_VAULT_DOME: u32 = 10;
pub const OP_POLY: u32 = 11;
pub const OP_CUT: u32 = 12;

pub const PAT_FLAT: u32 = 0;
pub const PAT_PATCHY: u32 = 1;
pub const PAT_BRICK: u32 = 2;
pub const PAT_WALL: u32 = 3;
pub const PAT_MEADOW: u32 = 4;
pub const PAT_SAND: u32 = 5;
pub const PAT_CRACKED: u32 = 6;
pub const PAT_AGED: u32 = 7;

pub const FLAG_NEG: u32 = 1;
pub const FLAG_WHOLE: u32 = 2;
pub const FLAG_GHOST: u32 = 4;
pub const FLAG_HAS_AXES: u32 = 8;
pub const FLAG_HAS_BUMP: u32 = 16;
pub const FLAG_NO_SHADOW_CAST: u32 = 32;
pub const FLAG_HAS_MAX_THICKNESS: u32 = 64;
pub const FLAG_TILE: u32 = 128;

pub const CLAIM_TOUCH: f32 = 0.005;
pub const CLAIM_PROBE: f32 = 0.04;
pub const CLAIM_HALF_PROBE: f32 = 0.02;
pub const CLAIM_SURFACE_EPS: f32 = 0.02;
pub const CLAIM_DAB_CELL: f32 = 0.7;
pub const CLAIM_DAB_NORMAL_DOT: f32 = 0.9;
pub const CLAIM_DAB_REACH_FACTOR: f32 = 0.75;
pub const CLAIM_HASH_PRIME_X: i32 = 73856093;
pub const CLAIM_HASH_PRIME_Y: i32 = 19349663;
pub const CLAIM_HASH_PRIME_Z: i32 = 83492791;
pub const CLAIM_CLAIM_CELL: f32 = 4.0;

pub mod tile_layout {
    pub const LARGEST_HALF: f32 = 0.65;
    pub const LARGEST_LEVEL_HALF: f32 = 0.3;
    pub const SMALLEST_HALF: f32 = 0.002;
    pub const SCAN_STEP: f32 = 0.05;
    pub const EDGE_INSET: f32 = 0.006;
    pub const ON_SURFACE: f32 = 0.013;
    pub const FACET_SAG: f32 = 0.01;
    pub const STRAIGHT_PROBE: f32 = 0.01;
    pub const SQUARE_TOLERANCE: f32 = 0.02;
}

pub mod tile_counts {
    pub const MAX_SCAN: usize = 26;
    pub const BISECTIONS: usize = 10;
}

pub mod shading {
    pub const AO_R: f32 = 0.14;
    pub const AO_K: f32 = 1.5;
    pub const EDGE_PROBE: f32 = 0.1;
    pub const LEDGE_STEP: f32 = 0.09;
    pub const LEDGE_OUT: f32 = 0.07;
    pub const LEDGE_NEAR: f32 = 0.2;
    pub const MEADOW_FREQ: f32 = 0.7;
    pub const MEADOW_THRESHOLD: f32 = 0.15;
    pub const PATH_REACH_BAND: f32 = 0.3;
    pub const PATH_GRAIN_CELL: f32 = 0.14;
    pub const PATH_EDGE_SPLIT: f32 = 0.5;
    pub const PATH_BARE_SPLIT: f32 = 0.2;
    pub const RIPPLE_SPACING: f32 = 2.4;
    pub const RIPPLE_SHADOW: f32 = 0.3;
    pub const RIPPLE_SLANT: f32 = 0.4;
    pub const RIPPLE_WARP_FREQ: f32 = 0.15;
    pub const RIPPLE_WARP: f32 = 3.0;
}

pub mod grid_reach {
    pub const NEAR_REACH: f64 = 0.1;
}

pub mod face_kinds {
    pub const FACE_BOX: u32 = 0;
    pub const FACE_EDGE: u32 = 1;
    pub const FACE_CAP: u32 = 2;
    pub const FACE_TUBE_SIDE: u32 = 3;
    pub const FACE_TUBE_CAP: u32 = 4;
    pub const FACE_FLIPPED: u32 = 8;
}

pub mod row_kinds {
    pub const ROW_BALL: u32 = 0;
    pub const ROW_SPHERE: u32 = 1;
    pub const ROW_BOX: u32 = 2;
    pub const ROW_RING: u32 = 3;
    pub const ROW_TORUS: u32 = 4;
    pub const ROW_TUBE_RING: u32 = 5;
    pub const ROW_EDGE: u32 = 6;
    pub const ROW_CAP: u32 = 7;
    pub const ROW_VAULT: u32 = 8;
    pub const ROW_ARC: u32 = 9;
    pub const ROW_GROUND: u32 = 10;
    pub const ROW_FACE: u32 = 11;
    pub const ROW_KIND: u32 = 15;
    pub const OUTSIDE_TOOLS: u32 = 16;
    pub const INSIDE_BASE: u32 = 32;
}

pub mod caster_kinds {
    pub const CASTER_MARCHED: u32 = 0;
    pub const CASTER_SHARP_BOX: u32 = 1;
    pub const CASTER_ROUND_BOX: u32 = 2;
    pub const CASTER_BALL: u32 = 3;
    pub const CASTER_SEGMENT: u32 = 4;
    pub const CASTER_OUTLINE: u32 = 5;
    pub const CASTER_GROUND: u32 = 6;
    pub const BLOCK: u32 = 8;
}

pub mod ground_stamps {
    pub const RAISE: u32 = 0;
    pub const EASE: u32 = 1;
    pub const FLATTEN: u32 = 2;
}

pub mod asset_parts {
    pub const BOX: u32 = 0;
    pub const BALL: u32 = 1;
    pub const LATHE: u32 = 2;
    pub const TUBE: u32 = 3;
    pub const TORUS: u32 = 4;
    pub const EXTRUDE: u32 = 5;
    pub const ARCH: u32 = 6;
    pub const TAPER: u32 = 7;
    pub const MOULDING: u32 = 8;
    pub const POLAR: u32 = 9;
    pub const REPEAT: u32 = 10;
    pub const MIRROR: u32 = 11;
    pub const BLOCK: u32 = 12;
}

pub mod asset_values {
    pub const NONE: u32 = 0;
    pub const NUMBER: u32 = 1;
    pub const BOOL: u32 = 2;
    pub const TEXT: u32 = 3;
    pub const FORMULA: u32 = 4;
}

pub mod asset_params {
    pub const RANGE: u32 = 0;
    pub const CHOICE: u32 = 1;
    pub const SWITCH: u32 = 2;
}

pub mod asset_errors {
    pub const NONE: u32 = 0;
    pub const ARCH_WITHOUT_DEPTH: u32 = 1;
    pub const ARCH_TOO_LOW: u32 = 2;
    pub const TAPER_AS_CUT: u32 = 3;
    pub const REPEATED_POINT: u32 = 4;
    pub const PATH_TURNS_BACK: u32 = 5;
    pub const STRETCH_TOO_SHORT: u32 = 6;
    pub const EMPTY_BOX: u32 = 7;
    pub const PATH_OUT_OF_PLANE: u32 = 8;
    pub const PARAM_OUT_OF_RANGE: u32 = 9;
}

pub mod formula_ops {
    pub const PUSH_NUMBER: u32 = 0;
    pub const PUSH_TEXT: u32 = 1;
    pub const PUSH_PARAM: u32 = 2;
    pub const NEGATE: u32 = 3;
    pub const NOT: u32 = 4;
    pub const OR: u32 = 5;
    pub const AND: u32 = 6;
    pub const EQUAL: u32 = 7;
    pub const DIFFERENT: u32 = 8;
    pub const AT_MOST: u32 = 9;
    pub const AT_LEAST: u32 = 10;
    pub const LESS: u32 = 11;
    pub const MORE: u32 = 12;
    pub const ADD: u32 = 13;
    pub const SUBTRACT: u32 = 14;
    pub const MULTIPLY: u32 = 15;
    pub const DIVIDE: u32 = 16;
    pub const MIN: u32 = 17;
    pub const MAX: u32 = 18;
}
