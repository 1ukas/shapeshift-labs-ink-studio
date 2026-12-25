use std::f64::consts::PI;

use super::is_shown;
use crate::schema::face_kinds::*;
use crate::schema::tile_layout::{FACET_SAG, SMALLEST_HALF};
use crate::schema::FLAG_NEG;
use crate::sdf::{Prim, PrimPayload, Scene};
use crate::tiles::is_tiled;

const SMALLEST_LENGTH: f64 = 2.0 * SMALLEST_HALF as f64;
const SAG: f64 = FACET_SAG as f64;
const SHARP_BOX_FACES: u32 = 6;
const ROUND_BOX_FACES: u32 = 18;

// Lists every flat face of the shapes that are covered with tiles.
pub fn write(scene: &Scene, sources: &mut Vec<u32>) {
    sources.clear();
    for (index, p) in scene.prims.iter().enumerate() {
        if is_shown(scene, p) && is_tiled(scene, p) {
            let flip = if (p.flags & FLAG_NEG) != 0 { FACE_FLIPPED } else { 0 };
            Faces { root: index as u32, shape: index as u32, flip, sources: &mut *sources }.add_all(scene, p);
        }
    }
}

struct Faces<'a> {
    root: u32,
    shape: u32,
    flip: u32,
    sources: &'a mut Vec<u32>,
}

impl Faces<'_> {
    fn add(&mut self, kind: u32, item: usize, [i, n, j, m]: [usize; 4]) {
        self.sources.extend([self.root, self.shape, kind | self.flip, item as u32, i as u32, n as u32, j as u32, m as u32]);
    }

    fn add_all(&mut self, scene: &Scene, p: &Prim) {
        match p.payload {
            PrimPayload::Box { rd, .. } => {
                let count = if rd == 0.0 { SHARP_BOX_FACES } else { ROUND_BOX_FACES };
                (0..count).for_each(|item| self.add(FACE_BOX, item as usize, [0; 4]));
            }
            PrimPayload::Extrude { skip_caps, edges_off, edges_len, .. } => {
                for edge in 0..edges_len {
                    if scene.extrude_edges.length(edges_off + edge) >= SMALLEST_LENGTH {
                        self.add(FACE_EDGE, edge, [0; 4]);
                    }
                }
                if !skip_caps {
                    (0..2).for_each(|side| self.add(FACE_CAP, side, [0; 4]));
                }
            }
            PrimPayload::Tube { segs_off, segs_len, .. } => (0..segs_len).for_each(|segment| self.add_segment(scene, segs_off + segment, segment)),
            PrimPayload::Cut { base_idx, tools_len, .. } => {
                let flip = self.flip;
                for child in base_idx..=base_idx + tools_len {
                    self.shape = (scene.prims.len() + child) as u32;
                    self.flip = if child == base_idx { flip } else { flip ^ FACE_FLIPPED };
                    self.add_all(scene, &scene.cut_children[child]);
                }
            }
            _ => {}
        }
    }

    fn add_segment(&mut self, scene: &Scene, at: usize, segment: usize) {
        let tubes = &scene.tube_segs;
        if (tubes.l2[at] as f64).sqrt() < SMALLEST_LENGTH {
            return;
        }
        let (start, widening) = (tubes.r0[at] as f64, tubes.rdiff[at] as f64);
        let rings = (widening.abs() / (2.0 * SAG)).ceil().max(1.0) as usize;
        for ring in 0..rings {
            let sides = facets_of_circle(start + widening * (ring as f64 + 0.5) / rings as f64);
            (0..sides).for_each(|side| self.add(FACE_TUBE_SIDE, segment, [ring, rings, side, sides]));
        }
        for (end, radius) in [start, start + widening].into_iter().enumerate() {
            let sides = facets_of_circle(radius);
            let bands = sides.div_ceil(4);
            for band in 0..bands {
                (0..sides).for_each(|side| self.add(FACE_TUBE_CAP, segment * 2 + end, [band, bands, side, sides]));
            }
        }
    }
}

fn facets_of_circle(radius: f64) -> usize {
    (PI / (radius / (radius + SAG)).acos()).ceil().max(6.0) as usize
}
