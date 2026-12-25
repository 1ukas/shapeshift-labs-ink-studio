pub type Vec3 = [f64; 3];
pub type Axes = [Vec3; 3];
pub type Span = [[f64; 2]; 3];

pub const ORIGIN: Vec3 = [0.0; 3];
pub const IDENTITY: Axes = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
pub const NOWHERE: Span = [[f64::INFINITY, f64::NEG_INFINITY]; 3];

const CARDINAL_SLACK: f64 = 1e-12;

#[derive(Clone, Copy)]
pub struct Pose {
    pub frame: Axes,
    pub origin: Vec3,
}

impl Pose {
    pub const HOME: Self = Self { frame: IDENTITY, origin: ORIGIN };

    pub fn place(&self, point: Vec3) -> Vec3 {
        add(self.origin, turn(&self.frame, point))
    }
}

pub fn add(a: Vec3, b: Vec3) -> Vec3 {
    std::array::from_fn(|i| a[i] + b[i])
}

pub fn subtract(a: Vec3, b: Vec3) -> Vec3 {
    std::array::from_fn(|i| a[i] - b[i])
}

pub fn scaled(v: Vec3, factor: f64) -> Vec3 {
    v.map(|k| k * factor)
}

pub fn turn(axes: &Axes, [x, y, z]: Vec3) -> Vec3 {
    std::array::from_fn(|i| axes[0][i] * x + axes[1][i] * y + axes[2][i] * z)
}

pub fn compose(outer: &Axes, inner: &Axes) -> Axes {
    inner.map(|axis| turn(outer, axis))
}

fn cardinal(v: f64) -> f64 {
    let whole = (v + 0.5).floor();
    if (v - whole).abs() < CARDINAL_SLACK { whole + 0.0 } else { v }
}

pub fn rotation_about(axis: usize, degrees: f64) -> Axes {
    if degrees == 0.0 {
        return IDENTITY;
    }
    let half = degrees * std::f64::consts::PI / 360.0;
    let mut q = [0.0, 0.0, 0.0, half.cos()];
    q[axis] = half.sin();
    let length = q.iter().map(|v| v * v).sum::<f64>().sqrt();
    let [x, y, z, w] = q.map(|v| v / length);
    [
        [1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y + z * w), 2.0 * (x * z - y * w)],
        [2.0 * (x * y - z * w), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z + x * w)],
        [2.0 * (x * z + y * w), 2.0 * (y * z - x * w), 1.0 - 2.0 * (x * x + y * y)],
    ]
    .map(|axis| axis.map(cardinal))
}

pub fn euler_rotation([x, y, z]: Vec3) -> Axes {
    compose(&rotation_about(1, y), &compose(&rotation_about(0, x), &rotation_about(2, z)))
}

// Every extruded or analytic shape here is symmetric in local z, so a mirrored frame can stay right-handed.
pub fn right_handed([x, y, z]: Axes) -> Axes {
    let determinant = (x[1] * y[2] - x[2] * y[1]) * z[0] + (x[2] * y[0] - x[0] * y[2]) * z[1] + (x[0] * y[1] - x[1] * y[0]) * z[2];
    if determinant < 0.0 { [x, y, z.map(|v| 0.0 - v)] } else { [x, y, z] }
}

pub fn joined(a: Span, b: Span) -> Span {
    std::array::from_fn(|i| [a[i][0].min(b[i][0]), a[i][1].max(b[i][1])])
}

pub fn extent_of(at: Vec3, axes: &Axes, half: Vec3) -> Span {
    (0..8).fold(NOWHERE, |span, corner| {
        let side = |i: usize| if corner >> i & 1 == 1 { half[i] } else { -half[i] };
        let point = add(at, turn(axes, [side(0), side(1), side(2)]));
        joined(span, point.map(|v| [v, v]))
    })
}
