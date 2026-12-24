export const SCHEMA = {
  "magic": 1229867842,
  "version": 1,
  "splatStride": 16,
  "normalStride": 3,
  "headerStride": 20,
  "layerStride": 4,
  "primMetaStride": 8,
  "primFloatStride": 17,
  "maskPolyStride": 8,
  "materialStride": 8,
  "configHeaderStride": 12,
  "opcodes": {
    "BOX": 1,
    "BALL": 2,
    "LATHE": 3,
    "TUBE": 4,
    "TORUS": 5,
    "EXTRUDE": 6,
    "VAULT": 8,
    "HEIGHTFIELD": 9,
    "VAULT_DOME": 10,
    "POLY": 11,
    "CUT": 12
  },
  "patterns": {
    "FLAT": 0,
    "PATCHY": 1,
    "BRICK": 2,
    "WALL": 3,
    "MEADOW": 4,
    "SAND": 5,
    "CRACKED": 6,
    "AGED": 7
  },
  "primFlags": {
    "NEG": 1,
    "WHOLE": 2,
    "GHOST": 4,
    "HAS_AXES": 8,
    "HAS_BUMP": 16,
    "NO_SHADOW_CAST": 32,
    "HAS_MAX_THICKNESS": 64,
    "TILE": 128,
    "STONE": 256,
    "PIER_LOW": 512,
    "PIER_HIGH": 1024
  },
  "tileLayout": {
    "largestHalf": 0.65,
    "largestLevelHalf": 0.3,
    "smallestHalf": 0.002,
    "scanStep": 0.05,
    "edgeInset": 0.006,
    "onSurface": 0.013,
    "facetSag": 0.01,
    "straightProbe": 0.01,
    "squareTolerance": 0.02
  },
  "tileCounts": {
    "maxScan": 26,
    "bisections": 10
  }
};

export const schemaWgsl = /* wgsl */ `
const MATERIAL_STRIDE: u32 = 8u;
const MASK_POLY_STRIDE: u32 = 8u;
const OP_BOX: u32 = 1u;
const OP_BALL: u32 = 2u;
const OP_LATHE: u32 = 3u;
const OP_TUBE: u32 = 4u;
const OP_TORUS: u32 = 5u;
const OP_EXTRUDE: u32 = 6u;
const OP_VAULT: u32 = 8u;
const OP_HEIGHTFIELD: u32 = 9u;
const OP_VAULT_DOME: u32 = 10u;
const OP_POLY: u32 = 11u;
const OP_CUT: u32 = 12u;
const PAT_FLAT: u32 = 0u;
const PAT_PATCHY: u32 = 1u;
const PAT_BRICK: u32 = 2u;
const PAT_WALL: u32 = 3u;
const PAT_MEADOW: u32 = 4u;
const PAT_SAND: u32 = 5u;
const PAT_CRACKED: u32 = 6u;
const PAT_AGED: u32 = 7u;
const FLAG_NEG: u32 = 1u;
const FLAG_WHOLE: u32 = 2u;
const FLAG_GHOST: u32 = 4u;
const FLAG_HAS_AXES: u32 = 8u;
const FLAG_HAS_BUMP: u32 = 16u;
const FLAG_NO_SHADOW_CAST: u32 = 32u;
const FLAG_HAS_MAX_THICKNESS: u32 = 64u;
const FLAG_TILE: u32 = 128u;
const FLAG_STONE: u32 = 256u;
const FLAG_PIER_LOW: u32 = 512u;
const FLAG_PIER_HIGH: u32 = 1024u;
const CLAIM_TOUCH: f32 = 0.005;
const CLAIM_PROBE: f32 = 0.04;
const CLAIM_HALF_PROBE: f32 = 0.02;
const CLAIM_SURFACE_EPS: f32 = 0.02;
const CLAIM_DAB_CELL: f32 = 0.7;
const CLAIM_DAB_NORMAL_DOT: f32 = 0.9;
const CLAIM_DAB_REACH_FACTOR: f32 = 0.75;
const CLAIM_CLAIM_CELL: f32 = 4.0;
const LARGEST_HALF: f32 = 0.65;
const LARGEST_LEVEL_HALF: f32 = 0.3;
const SMALLEST_HALF: f32 = 0.002;
const SCAN_STEP: f32 = 0.05;
const EDGE_INSET: f32 = 0.006;
const ON_SURFACE: f32 = 0.013;
const FACET_SAG: f32 = 0.01;
const STRAIGHT_PROBE: f32 = 0.01;
const SQUARE_TOLERANCE: f32 = 0.02;
const MAX_SCAN: u32 = 26u;
const BISECTIONS: u32 = 10u;
const AO_R: f32 = 0.14;
const AO_K: f32 = 1.5;
const TILE_FLAG: f32 = 8192.0;
const JOINT_FLAG: f32 = 16384.0;
const EMISSIVE_FLAG: f32 = 32.0;
const SOLID_ALPHA: f32 = 3.0;
const EDGE_PROBE: f32 = 0.1;
const LEDGE_STEP: f32 = 0.09;
const LEDGE_OUT: f32 = 0.07;
const LEDGE_NEAR: f32 = 0.2;
const MEADOW_FREQ: f32 = 0.7;
const MEADOW_THRESHOLD: f32 = 0.15;
const PATH_REACH_BAND: f32 = 0.3;
const PATH_GRAIN_CELL: f32 = 0.14;
const PATH_EDGE_SPLIT: f32 = 0.5;
const PATH_BARE_SPLIT: f32 = 0.2;
const RIPPLE_SPACING: f32 = 2.4;
const RIPPLE_SHADOW: f32 = 0.3;
const RIPPLE_SLANT: f32 = 0.4;
const RIPPLE_WARP_FREQ: f32 = 0.15;
const RIPPLE_WARP: f32 = 3.0;
`;
