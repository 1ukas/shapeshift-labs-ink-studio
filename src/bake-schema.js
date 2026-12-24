const BAKE_SCHEMA = Object.freeze({
  version: 1,
  magic: 0x494E4B42,
  splatStride: 16,
  normalStride: 3,
  lodVoxels: Object.freeze([0.1, 0.2, 0.4, 0.8, 1.2]),
  headerStride: 20,
  layerStride: 4,
  primMetaStride: 8,
  primFloatStride: 17,
  maskPolyStride: 8,
  materialStride: 8,
  configHeaderStride: 12,
  opcodes: Object.freeze({
    BOX: 1,
    BALL: 2,
    LATHE: 3,
    TUBE: 4,
    TORUS: 5,
    EXTRUDE: 6,
    VAULT: 8,
    HEIGHTFIELD: 9,
    VAULT_DOME: 10,
    POLY: 11,
    CUT: 12
  }),
  patterns: Object.freeze({
    FLAT: 0,
    PATCHY: 1,
    BRICK: 2,
    WALL: 3,
    MEADOW: 4,
    SAND: 5,
    CRACKED: 6,
    AGED: 7
  }),
  primFlags: Object.freeze({
    NEG: 1,
    WHOLE: 2,
    GHOST: 4,
    HAS_AXES: 8,
    HAS_BUMP: 16,
    NO_SHADOW_CAST: 32,
    HAS_MAX_THICKNESS: 64,
    TILE: 128,
    STONE: 256,
    PIER_LOW: 512,
    PIER_HIGH: 1024
  }),
  surfaceClaims: Object.freeze({
    touch: 0.005,
    probe: 0.04,
    halfProbe: 0.02,
    surfaceEps: 0.02,
    dabCell: 0.7,
    dabNormalDot: 0.9,
    dabReachFactor: 0.75,
    hashPrimeX: 73856093,
    hashPrimeY: 19349663,
    hashPrimeZ: 83492791,
    claimCell: 4
  })
});
if (typeof module !== 'undefined') module.exports = BAKE_SCHEMA; else globalThis[Symbol.for('ink-studio.bake-schema')] = BAKE_SCHEMA;
