use crate::schema;

const INV_SQRT2: f32 = core::f32::consts::FRAC_1_SQRT_2;
const SQRT2: f32 = core::f32::consts::SQRT_2;

#[inline]
pub fn f32_to_uf16(v: f32) -> u32 {
    if !(v > 0.0) || !v.is_finite() {
        return 0;
    }
    let u = v.to_bits();
    let mut e = ((u >> 23) & 255) as i32 - 112;
    if e <= 0 {
        return (v * 33_554_432.0).round().min(2047.0) as u32;
    }
    if e >= 31 {
        return 65535;
    }
    let mut m = ((u & 0x7f_ffff) + 2048) >> 12;
    if m == 2048 {
        e += 1;
        m = 0;
        if e >= 31 {
            return 65535;
        }
    }
    ((e as u32) << 11) | m
}

#[inline]
pub fn uf16_to_f32(h: u32) -> f32 {
    let e = (h >> 11) & 31;
    let m = h & 2047;
    if e == 0 {
        return m as f32 * 2.980_232_2e-8;
    }
    f32::from_bits(((e + 112) << 23) | (m << 12))
}

#[inline]
pub fn encode_alpha(a: f32) -> u32 {
    if !(a > 0.0) {
        return 0;
    }
    let mid = schema::REC_ALPHA_MID;
    let max = schema::REC_ALPHA_MAX;
    let solid = schema::REC_ALPHA_SOLID;
    if a < 1.0 {
        return (a * mid as f32).round().clamp(1.0, (mid - 1) as f32) as u32;
    }
    if a >= solid {
        return max;
    }
    (mid as f32 + (a - 1.0) * ((max - mid) as f32 / (solid - 1.0)))
        .round()
        .clamp(mid as f32, max as f32) as u32
}

#[inline]
pub fn decode_alpha(w6: u32, w7: u32) -> f32 {
    let mid = schema::REC_ALPHA_MID;
    let max = schema::REC_ALPHA_MAX;
    let solid = schema::REC_ALPHA_SOLID;
    let code = ((w6 >> schema::REC_ALPHA_LO_SHIFT) & schema::REC_ALPHA_LO_MASK)
        | (((w7 >> schema::REC_ALPHA_HI_SHIFT) & schema::REC_ALPHA_HI_MASK) << 8);
    if code == 0 {
        return 0.0;
    }
    if code < mid {
        return code as f32 / mid as f32;
    }
    1.0 + (code - mid) as f32 * ((solid - 1.0) / (max - mid) as f32)
}

#[inline]
pub fn basis_from_normal([nx, ny, nz]: [f32; 3]) -> ([f32; 3], [f32; 3], [f32; 3]) {
    let mut u = if ny.abs() < 0.9 {
        [-nz, 0.0, nx]
    } else {
        [0.0, nz, -ny]
    };
    let ul = (u[0] * u[0] + u[1] * u[1] + u[2] * u[2]).sqrt();
    let inv = if ul == 0.0 { 1.0 } else { 1.0 / ul };
    u = [u[0] * inv, u[1] * inv, u[2] * inv];
    let v = [
        ny * u[2] - nz * u[1],
        nz * u[0] - nx * u[2],
        nx * u[1] - ny * u[0],
    ];
    (u, v, [nx, ny, nz])
}

#[inline]
pub fn pack_quat(u: [f32; 3], v: [f32; 3], n: [f32; 3]) -> (u32, u32) {
    let (ux, uy, uz) = (u[0], u[1], u[2]);
    let (vx, vy, vz) = (v[0], v[1], v[2]);
    let (nx, ny, nz) = (n[0], n[1], n[2]);
    let tr = ux + vy + nz;
    let (mut qx, mut qy, mut qz, mut qw) = if tr > 0.0 {
        let s = (tr + 1.0).sqrt() * 2.0;
        ((vz - ny) / s, (nx - uz) / s, (uy - vx) / s, 0.25 * s)
    } else if ux > vy && ux > nz {
        let s = (1.0 + ux - vy - nz).sqrt() * 2.0;
        (0.25 * s, (vx + uy) / s, (nx + uz) / s, (vz - ny) / s)
    } else if vy > nz {
        let s = (1.0 + vy - ux - nz).sqrt() * 2.0;
        ((vx + uy) / s, 0.25 * s, (ny + vz) / s, (nx - uz) / s)
    } else {
        let s = (1.0 + nz - ux - vy).sqrt() * 2.0;
        ((nx + uz) / s, (ny + vz) / s, 0.25 * s, (uy - vx) / s)
    };
    let len = (qx * qx + qy * qy + qz * qz + qw * qw).sqrt();
    let inv = if len == 0.0 { 1.0 } else { 1.0 / len };
    qx *= inv;
    qy *= inv;
    qz *= inv;
    qw *= inv;
    let q = [qx, qy, qz, qw];
    let mut max_i = 0usize;
    let mut max_a = q[0].abs();
    for i in 1..4 {
        let a = q[i].abs();
        if a > max_a {
            max_a = a;
            max_i = i;
        }
    }
    let sign = if q[max_i] < 0.0 { -1.0 } else { 1.0 };
    let qmax = schema::REC_QUAT_MAX as f32;
    let enc = |c: f32| -> u32 {
        (c * sign * SQRT2 * qmax + qmax).round().clamp(0.0, qmax * 2.0) as u32
    };
    let c0 = enc(q[(max_i + 1) & 3]);
    let c1 = enc(q[(max_i + 2) & 3]);
    let c2 = enc(q[(max_i + 3) & 3]);
    (
        max_i as u32 | (c0 << schema::REC_QUAT_C0_SHIFT) | (c1 << schema::REC_QUAT_C1_SHIFT),
        c2,
    )
}

#[inline]
pub fn decode_basis(w3: u32, w4: u32) -> ([f32; 3], [f32; 3], [f32; 3]) {
    let max_i = w3 & schema::REC_QUAT_IDX_MASK;
    let qmax = schema::REC_QUAT_MAX as f32;
    let scale = INV_SQRT2 / qmax;
    let c0 = (((w3 >> schema::REC_QUAT_C0_SHIFT) & schema::REC_QUAT_MASK) as f32 - qmax) * scale;
    let c1 = (((w3 >> schema::REC_QUAT_C1_SHIFT) & schema::REC_QUAT_MASK) as f32 - qmax) * scale;
    let c2 = ((w4 & schema::REC_QUAT_MASK) as f32 - qmax) * scale;
    let m = (1.0 - c0 * c0 - c1 * c1 - c2 * c2).max(0.0).sqrt();
    let [qx, qy, qz, qw] = match max_i {
        0 => [m, c0, c1, c2],
        1 => [c2, m, c0, c1],
        2 => [c1, c2, m, c0],
        _ => [c0, c1, c2, m],
    };
    let (xx, yy, zz) = (qx * qx, qy * qy, qz * qz);
    let (xy, xz, yz) = (qx * qy, qx * qz, qy * qz);
    let (wx, wy, wz) = (qw * qx, qw * qy, qw * qz);
    (
        [1.0 - 2.0 * (yy + zz), 2.0 * (xy + wz), 2.0 * (xz - wy)],
        [2.0 * (xy - wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz + wx)],
        [2.0 * (xz + wy), 2.0 * (yz - wx), 1.0 - 2.0 * (xx + yy)],
    )
}

#[inline]
pub fn decode_scales(w4: u32, w5: u32) -> [f32; 3] {
    [
        uf16_to_f32((w4 >> schema::REC_SX_SHIFT) & schema::REC_SCALE_MASK),
        uf16_to_f32(w5 & schema::REC_SCALE_MASK),
        uf16_to_f32((w5 >> schema::REC_SZ_SHIFT) & schema::REC_SCALE_MASK),
    ]
}

#[inline]
pub fn decode_cov(w3: u32, w4: u32, w5: u32) -> [f64; 6] {
    let (u, v, n) = decode_basis(w3, w4);
    let s = decode_scales(w4, w5);
    let (su, sv, sn) = ((s[0] as f64).powi(2), (s[1] as f64).powi(2), (s[2] as f64).powi(2));
    let [ux, uy, uz] = u.map(|k| k as f64);
    let [vx, vy, vz] = v.map(|k| k as f64);
    let [nx, ny, nz] = n.map(|k| k as f64);
    [
        su * ux * ux + sv * vx * vx + sn * nx * nx,
        su * ux * uy + sv * vx * vy + sn * nx * ny,
        su * ux * uz + sv * vx * vz + sn * nx * nz,
        su * uy * uy + sv * vy * vy + sn * ny * ny,
        su * uy * uz + sv * vy * vz + sn * ny * nz,
        su * uz * uz + sv * vz * vz + sn * nz * nz,
    ]
}

#[inline]
#[allow(clippy::too_many_arguments)]
pub fn pack_record(
    pos: [f32; 3],
    u: [f32; 3],
    mut v: [f32; 3],
    n: [f32; 3],
    scales: [f32; 3],
    color: u32,
    alpha: f32,
    opacity: f32,
    flags: u32,
    shell_slot: u32,
) -> [u32; 8] {
    let det = u[0] * (v[1] * n[2] - v[2] * n[1])
        - u[1] * (v[0] * n[2] - v[2] * n[0])
        + u[2] * (v[0] * n[1] - v[1] * n[0]);
    if det < 0.0 {
        v = [-v[0], -v[1], -v[2]];
    }
    let (q_lo, q_hi) = pack_quat(u, v, n);
    let a_code = encode_alpha(alpha);
    let o_code = (opacity * schema::REC_OPACITY_MASK as f32)
        .round()
        .clamp(0.0, schema::REC_OPACITY_MASK as f32) as u32;
    let flag_mask = schema::REC_FLAG_TILE
        | (schema::REC_JOINT_MASK << schema::REC_JOINT_SHIFT)
        | schema::REC_FLAG_EMISSIVE
        | schema::REC_FLAG_HAS_NORMAL;
    [
        pos[0].to_bits(),
        pos[1].to_bits(),
        pos[2].to_bits(),
        q_lo,
        q_hi | (f32_to_uf16(scales[0]) << schema::REC_SX_SHIFT),
        f32_to_uf16(scales[1]) | (f32_to_uf16(scales[2]) << schema::REC_SZ_SHIFT),
        (color & schema::REC_COLOR_MASK)
            | ((a_code & schema::REC_ALPHA_LO_MASK) << schema::REC_ALPHA_LO_SHIFT),
        o_code
            | (flags & flag_mask)
            | ((shell_slot & schema::REC_SHELL_MASK) << schema::REC_SHELL_SHIFT)
            | (((a_code >> 8) & schema::REC_ALPHA_HI_MASK) << schema::REC_ALPHA_HI_SHIFT),
    ]
}

#[inline]
pub fn jacobi_eigen3(c: [f64; 6]) -> ([[f64; 3]; 3], [f64; 3]) {
    let mut a = [
        [c[0], c[1], c[2]],
        [c[1], c[3], c[4]],
        [c[2], c[4], c[5]],
    ];
    let mut v = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    for _ in 0..12 {
        let (mut p, mut q, mut best) = (0usize, 1usize, a[0][1].abs());
        if a[0][2].abs() > best {
            best = a[0][2].abs();
            p = 0;
            q = 2;
        }
        if a[1][2].abs() > best {
            best = a[1][2].abs();
            p = 1;
            q = 2;
        }
        if best < 1e-12 {
            break;
        }
        let app = a[p][p];
        let aqq = a[q][q];
        let apq = a[p][q];
        let phi = 0.5 * (2.0 * apq).atan2(aqq - app);
        let (s, cs) = phi.sin_cos();
        for k in 0..3 {
            if k == p || k == q {
                continue;
            }
            let akp = a[k][p];
            let akq = a[k][q];
            a[k][p] = cs * akp - s * akq;
            a[p][k] = a[k][p];
            a[k][q] = s * akp + cs * akq;
            a[q][k] = a[k][q];
        }
        a[p][p] = cs * cs * app - 2.0 * s * cs * apq + s * s * aqq;
        a[q][q] = s * s * app + 2.0 * s * cs * apq + cs * cs * aqq;
        a[p][q] = 0.0;
        a[q][p] = 0.0;
        for k in 0..3 {
            let vkp = v[k][p];
            let vkq = v[k][q];
            v[k][p] = cs * vkp - s * vkq;
            v[k][q] = s * vkp + cs * vkq;
        }
    }
    let cols = [
        [v[0][0], v[1][0], v[2][0]],
        [v[0][1], v[1][1], v[2][1]],
        [v[0][2], v[1][2], v[2][2]],
    ];
    (cols, [a[0][0].max(0.0), a[1][1].max(0.0), a[2][2].max(0.0)])
}
