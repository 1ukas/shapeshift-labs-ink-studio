mod formula;
mod pose;
mod shapes;

use crate::schema::asset_params;
use crate::schema::asset_parts::*;
use crate::schema::asset_values;
pub use formula::{evaluate, Value};
use pose::*;
pub use pose::Span;
use shapes::*;
pub use shapes::ShapeError;

const STYLE_FLOATS: usize = 9;

// Walks the numbers of an asset, which `fps-demo/world/assets/program.mjs` writes.
struct Reader<'a> {
    floats: &'a [f64],
    at: usize,
}

impl<'a> Reader<'a> {
    fn next(&mut self) -> f64 {
        self.at += 1;
        self.floats[self.at - 1]
    }

    fn count(&mut self) -> usize {
        self.next() as usize
    }

    fn take(&mut self, count: usize) -> &'a [f64] {
        self.at += count;
        &self.floats[self.at - count..self.at]
    }
}

pub struct Expansion<'a> {
    reader: Reader<'a>,
    params: Vec<Value>,
    stack: Vec<Value>,
    // Every shape: its kind, its style, its extents and its measures.
    pub leaves: Vec<f64>,
    pub leaf_count: usize,
    // The box around everything that is not cut away.
    pub span: Span,
}

impl<'a> Expansion<'a> {
    pub fn new(program: &'a [f64], params: &[f64], mut leaves: Vec<f64>) -> Self {
        leaves.clear();
        let mut reader = Reader { floats: program, at: 0 };
        let mut values: Vec<Value> = params.chunks_exact(2).map(|param| Value::of(param[0], param[1])).collect();
        values.resize(reader.count(), Value::None);
        Self { reader, params: values, stack: Vec::new(), leaves, leaf_count: 0, span: NOWHERE }
    }

    pub fn run(&mut self) -> Result<(), ShapeError> {
        self.parts(&Pose::HOME)
    }

    fn parts(&mut self, pose: &Pose) -> Result<(), ShapeError> {
        for _ in 0..self.reader.count() {
            self.part(pose)?;
        }
        Ok(())
    }

    fn value(&mut self) -> Value {
        let (tag, payload) = (self.reader.next(), self.reader.next());
        if tag as u32 != asset_values::FORMULA {
            return Value::of(tag, payload);
        }
        evaluate(self.reader.take(payload as usize), &self.params, &mut self.stack)
    }

    fn number(&mut self) -> f64 {
        self.value().number()
    }

    fn optional(&mut self) -> Option<f64> {
        match self.value() {
            Value::None => None,
            value => Some(value.number()),
        }
    }

    fn vector<const N: usize>(&mut self) -> [f64; N] {
        std::array::from_fn(|_| self.number())
    }

    fn list<const N: usize>(&mut self) -> Vec<[f64; N]> {
        (0..self.reader.count()).map(|_| self.vector()).collect()
    }

    fn part(&mut self, pose: &Pose) -> Result<(), ShapeError> {
        let size = self.reader.count();
        let end = self.reader.at + size;
        let kind = self.reader.next() as u32;
        let condition = self.value();
        if condition == Value::None || condition.is_true() {
            match kind {
                POLAR | REPEAT | MIRROR => self.copies(kind, pose)?,
                BLOCK => self.block(pose)?,
                _ => self.leaf(kind, pose)?,
            }
        }
        self.reader.at = end;
        Ok(())
    }

    fn copies(&mut self, kind: u32, pose: &Pose) -> Result<(), ShapeError> {
        let frame = compose(&pose.frame, &euler_rotation(self.vector()));
        let origin = pose.origin;
        let (count, step, axis) = match kind {
            POLAR => (self.copy_count(), ORIGIN, 1),
            REPEAT => {
                let count = self.copy_count();
                (count, turn(&frame, self.vector()), 0)
            }
            _ => (2, ORIGIN, self.reader.count()),
        };
        let part = self.reader.at;
        for i in 0..count {
            self.reader.at = part;
            let copy = match kind {
                POLAR => Pose { frame: compose(&frame, &rotation_about(1, 360.0 * i as f64 / count as f64)), origin },
                REPEAT => Pose { frame, origin: add(origin, scaled(step, i as f64)) },
                _ => Pose { frame: compose(&frame, &if i == 0 { IDENTITY } else { mirrored(axis) }), origin },
            };
            self.part(&copy)?;
        }
        Ok(())
    }

    fn copy_count(&mut self) -> usize {
        (self.number() + 0.5).floor().max(0.0) as usize
    }

    // The params of a block have their own places behind those of the asset that holds it.
    fn block(&mut self, pose: &Pose) -> Result<(), ShapeError> {
        let first = self.reader.count();
        for i in 0..self.reader.count() {
            let value = self.value();
            let check = self.reader.at;
            if !self.fits(value) {
                return Err(ShapeError::ParamOutOfRange { check, value: value.encoded() });
            }
            self.params[first + i] = value;
        }
        let frame = compose(&pose.frame, &euler_rotation(self.vector()));
        let origin = pose.place(self.vector());
        self.parts(&Pose { frame, origin })
    }

    fn fits(&mut self, value: Value) -> bool {
        let kind = self.reader.next() as u32;
        let count = self.reader.count();
        let allowed = self.reader.take(count);
        match (kind, value) {
            (asset_params::RANGE, Value::Number(number)) => number >= allowed[0] && number <= allowed[1],
            (asset_params::CHOICE, Value::Text(text)) => allowed.contains(&f64::from(text)),
            (asset_params::SWITCH, Value::Bool(_)) => true,
            _ => false,
        }
    }

    fn leaf(&mut self, kind: u32, pose: &Pose) -> Result<(), ShapeError> {
        let names = self.reader.take(5);
        let (slot, is_cut, breaks, opens, group) = (names[0], names[1] != 0.0, names[2], names[3], names[4]);
        let blend = self.optional().unwrap_or(0.0);
        let res = self.optional().unwrap_or(f64::NAN);
        let bump = [self.optional().unwrap_or(f64::NAN), self.optional().unwrap_or(f64::NAN)];
        let style = [slot, f64::from(is_cut), breaks, opens, group, blend, res, bump[0], bump[1]];

        let rotation = euler_rotation(self.vector());
        let anchor: Vec3 = self.vector();
        let mirrored = compose(&pose.frame, &rotation);
        let place = |point| pose.place(add(anchor, turn(&rotation, subtract(point, anchor))));
        let (at, axes) = (pose.place(anchor), right_handed(mirrored));
        let mut shape = Shape { expansion: self, style, is_cut };
        match kind {
            BOX => shape.block(at, axes),
            BALL => shape.ball(at, axes),
            LATHE => shape.lathe(at, axes),
            TUBE => shape.tube(place),
            TORUS => shape.torus(at, axes),
            EXTRUDE => shape.extrude(at, axes),
            ARCH => {
                let e = &mut *shape.expansion;
                let measures = Arch { is_pointed: e.reader.next() != 0.0, width: e.number(), height: e.number(), ring: e.optional(), depth: e.optional() };
                shape.prisms(arch(measures, at, axes)?);
            }
            TAPER => {
                if is_cut {
                    return Err(ShapeError::TaperAsCut);
                }
                let e = &mut *shape.expansion;
                let measures = Taper { height: e.number(), bottom: e.number(), top: e.optional().unwrap_or(0.0), sides: e.number() };
                shape.prisms(taper(measures, at, &mirrored));
            }
            _ => {
                let e = &mut *shape.expansion;
                let mut path = e.list();
                if path.is_empty() {
                    path = box_path(anchor, e.vector())?;
                }
                let bands: Vec<Band> = e.list().into_iter().map(|[out0, out1, up0, up1]| Band { out: [out0, out1], up: [up0, up1] }).collect();
                shape.prisms(moulding(&path, &bands, &mirrored, place)?);
            }
        }
        Ok(())
    }
}

fn mirrored(axis: usize) -> Axes {
    let mut axes = IDENTITY;
    axes[axis][axis] = -1.0;
    axes
}

struct Shape<'e, 'a> {
    expansion: &'e mut Expansion<'a>,
    style: [f64; STYLE_FLOATS],
    is_cut: bool,
}

impl Shape<'_, '_> {
    fn begin(&mut self, kind: u32, extents: &[Span]) {
        let e = &mut *self.expansion;
        e.leaf_count += 1;
        e.leaves.push(f64::from(kind));
        e.leaves.extend(self.style);
        e.leaves.push(extents.len() as f64);
        e.leaves.extend(extents.iter().flatten().flatten());
        if !self.is_cut {
            e.span = extents.iter().fold(e.span, |span, &extent| joined(span, extent));
        }
    }

    fn write(&mut self, floats: &[f64]) {
        self.expansion.leaves.extend_from_slice(floats);
    }

    fn write_frame(&mut self, at: Vec3, axes: &Axes) {
        self.write(&at);
        self.write(axes.as_flattened());
    }

    fn block(&mut self, at: Vec3, axes: Axes) {
        let half: Vec3 = self.expansion.vector();
        let rounding = self.expansion.optional().unwrap_or(f64::NAN);
        self.begin(BOX, &[extent_of(at, &axes, half)]);
        self.write_frame(at, &axes);
        self.write(&half);
        self.write(&[rounding]);
    }

    fn ball(&mut self, at: Vec3, axes: Axes) {
        let is_round = self.expansion.reader.next();
        let radii: Vec3 = self.expansion.vector();
        self.begin(BALL, &[extent_of(at, if is_round != 0.0 { &IDENTITY } else { &axes }, radii)]);
        self.write_frame(at, &axes);
        self.write(&[is_round]);
        self.write(&radii);
    }

    fn lathe(&mut self, at: Vec3, axes: Axes) {
        let height = self.expansion.number();
        let profile: Vec<Point> = self.expansion.list();
        let widest = profile.iter().fold(f64::NEG_INFINITY, |widest, [_, radius]| widest.max(*radius));
        let middle = add(at, axes[1].map(|v| v * height / 2.0));
        self.begin(LATHE, &[extent_of(middle, &axes, [widest, height / 2.0, widest])]);
        self.write_frame(at, &axes);
        self.write(&[height, widest, profile.len() as f64]);
        self.write(profile.as_flattened());
    }

    fn tube(&mut self, place: impl Fn(Vec3) -> Vec3) {
        let points: Vec<Vec3> = self.expansion.list::<3>().into_iter().map(place).collect();
        let radii: Point = self.expansion.vector();
        let widest = radii[0].max(radii[1]);
        let extents: Vec<Span> = points.iter().map(|&point| extent_of(point, &IDENTITY, [widest; 3])).collect();
        self.begin(TUBE, &extents);
        self.write(&radii);
        self.write(&[points.len() as f64]);
        self.write(points.as_flattened());
    }

    fn torus(&mut self, at: Vec3, axes: Axes) {
        let [ring, r]: Point = self.expansion.vector();
        self.begin(TORUS, &[extent_of(at, &axes, [ring + r, r, ring + r])]);
        self.write_frame(at, &axes);
        self.write(&[ring, r]);
    }

    fn extrude(&mut self, at: Vec3, axes: Axes) {
        let depth = self.expansion.number();
        let loops: Vec<Vec<Point>> = (0..self.expansion.reader.count()).map(|_| self.expansion.list()).collect();
        let [[x0, x1], [y0, y1]] = range_of(&loops[0]);
        let middle = add(at, turn(&axes, [(x0 + x1) / 2.0, (y0 + y1) / 2.0, 0.0]));
        self.write_extrusion(at, &axes, depth, &loops, extent_of(middle, &axes, [(x1 - x0) / 2.0, (y1 - y0) / 2.0, depth / 2.0]));
    }

    fn prisms(&mut self, prisms: Vec<Prism>) {
        for Prism { at, axes, depth, outline, extent } in prisms {
            self.write_extrusion(at, &axes, depth, &[outline], extent);
        }
    }

    fn write_extrusion(&mut self, at: Vec3, axes: &Axes, depth: f64, loops: &[Vec<Point>], extent: Span) {
        self.begin(EXTRUDE, &[extent]);
        self.write_frame(at, axes);
        self.write(&[depth, loops.len() as f64]);
        for points in loops {
            self.write(&[points.len() as f64]);
            self.write(points.as_flattened());
        }
    }
}
