import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const RENDERER_ROOT = resolve(import.meta.dirname, '..');
const MANIFEST = join(RENDERER_ROOT, 'crates/ink-bake/Cargo.toml');
const ARTIFACT = join(RENDERER_ROOT, 'crates/ink-bake/target/wasm32-unknown-unknown/release/ink_bake.wasm');
const DEST = join(RENDERER_ROOT, 'dist/ink_bake.wasm');

const existingFlags = process.env.RUSTFLAGS ? `${process.env.RUSTFLAGS} ` : '';
execFileSync(
  'cargo',
  ['build', '--release', '--target', 'wasm32-unknown-unknown', '--manifest-path', MANIFEST],
  {
    cwd: RENDERER_ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      RUSTFLAGS: `${existingFlags}-C target-feature=+simd128`,
    },
  },
);

mkdirSync(dirname(DEST), { recursive: true });
copyFileSync(ARTIFACT, DEST);
console.log(`wasm: ${DEST} (${statSync(DEST).size} bytes)`);
