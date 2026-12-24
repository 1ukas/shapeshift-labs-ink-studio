pub const VERSION: u32 = 1;
pub const MAGIC: u32 = 0x494E4B42;
pub const SPLAT_STRIDE: usize = 16;
pub const NORMAL_STRIDE: usize = 3;
pub const LOD_VOXELS: [f32; 5] = [0.1, 0.2, 0.4, 0.8, 1.2];
pub const LOD_VOXELS_F64: [f64; 5] = [0.1, 0.2, 0.4, 0.8, 1.2];
pub const HEADER_STRIDE: usize = 20;
pub const LAYER_STRIDE: usize = 4;
pub const PRIM_META_STRIDE: usize = 8;
pub const PRIM_FLOAT_STRIDE: usize = 17;
pub const MASK_POLY_STRIDE: usize = 8;
pub const MATERIAL_STRIDE: usize = 8;
pub const CONFIG_HEADER_STRIDE: usize = 12;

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
pub const FLAG_STONE: u32 = 256;
pub const FLAG_PIER_LOW: u32 = 512;
pub const FLAG_PIER_HIGH: u32 = 1024;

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
    pub const TILE_FLAG: f32 = 8192.0;
    pub const JOINT_FLAG: f32 = 16384.0;
    pub const EMISSIVE_FLAG: f32 = 32.0;
    pub const SOLID_ALPHA: f32 = 3.0;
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
