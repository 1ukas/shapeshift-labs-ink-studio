use std::env;
use std::fs;
use std::process;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::Instant;

use ink_bake::arena::Arena;
use ink_bake::post::{self, PostScratch};
use ink_bake::sdf::{Scene, INFINITE_SOLID_RADIUS};
use ink_bake::shade::BuilderNoise;
use ink_bake::{bake_window, BakeScratch, BakeWindow};

const INFLUENCE_MARGIN: f32 = 4.0;
const EDGE_EPS: f32 = 1e-3;
const MIN_BANDS: usize = 8;
const JOBS_PER_THREAD_TARGET: f64 = 6.0;

struct Config {
    path: String,
    runs: usize,
    threads: usize,
    seed: Option<u32>,
    window: Option<[f32; 6]>,
}

fn usage() -> &'static str {
    "Usage: ink-bake <scene.ir> [--runs N] [--threads T] [--seed S] [--window x0,y0,z0,x1,y1,z1]"
}

fn fail(msg: &str) -> ! {
    eprintln!("{msg}\n{}", usage());
    process::exit(1);
}

fn parse_window(raw: &str) -> Result<[f32; 6], String> {
    let parts: Vec<&str> = raw.split(',').collect();
    if parts.len() != 6 {
        return Err(format!("invalid --window '{raw}': expected 6 comma-separated floats"));
    }
    let mut vals = [0.0f32; 6];
    for (i, part) in parts.iter().enumerate() {
        vals[i] = part
            .trim()
            .parse::<f32>()
            .map_err(|_| format!("invalid --window number '{part}'"))?;
        if !vals[i].is_finite() {
            return Err(format!("non-finite --window number '{part}'"));
        }
    }
    if vals[3] <= vals[0] || vals[4] <= vals[1] || vals[5] <= vals[2] {
        return Err(format!("invalid --window '{raw}': max bounds must exceed min bounds"));
    }
    Ok(vals)
}

fn parse_args() -> Result<Config, String> {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() {
        return Err("missing <scene.ir> path".to_string());
    }
    let mut path: Option<String> = None;
    let mut runs = 1usize;
    let mut threads = thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
    let mut seed: Option<u32> = None;
    let mut window: Option<[f32; 6]> = None;

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        let take_value = |idx: &mut usize, inline: Option<&str>, flag: &str| -> Result<String, String> {
            if let Some(v) = inline {
                return Ok(v.to_string());
            }
            *idx += 1;
            args.get(*idx)
                .cloned()
                .ok_or_else(|| format!("missing value for {flag}"))
        };

        if let Some(v) = arg.strip_prefix("--runs") {
            let inline = v.strip_prefix('=');
            if !v.is_empty() && inline.is_none() {
                return Err(format!("unknown argument '{arg}'"));
            }
            let raw = take_value(&mut i, inline, "--runs")?;
            runs = raw.parse::<usize>().map_err(|_| format!("invalid --runs '{raw}'"))?;
            if runs == 0 {
                return Err("--runs must be >= 1".to_string());
            }
        } else if let Some(v) = arg.strip_prefix("--threads") {
            let inline = v.strip_prefix('=');
            if !v.is_empty() && inline.is_none() {
                return Err(format!("unknown argument '{arg}'"));
            }
            let raw = take_value(&mut i, inline, "--threads")?;
            threads = raw.parse::<usize>().map_err(|_| format!("invalid --threads '{raw}'"))?;
            if threads == 0 {
                return Err("--threads must be >= 1".to_string());
            }
        } else if let Some(v) = arg.strip_prefix("--seed") {
            let inline = v.strip_prefix('=');
            if !v.is_empty() && inline.is_none() {
                return Err(format!("unknown argument '{arg}'"));
            }
            let raw = take_value(&mut i, inline, "--seed")?;
            seed = Some(raw.parse::<u32>().map_err(|_| format!("invalid --seed '{raw}'"))?);
        } else if let Some(v) = arg.strip_prefix("--window") {
            let inline = v.strip_prefix('=');
            if !v.is_empty() && inline.is_none() {
                return Err(format!("unknown argument '{arg}'"));
            }
            let raw = take_value(&mut i, inline, "--window")?;
            window = Some(parse_window(&raw)?);
        } else if arg == "-h" || arg == "--help" {
            println!("{}", usage());
            process::exit(0);
        } else if arg.starts_with('-') {
            return Err(format!("unknown option '{arg}'"));
        } else if path.is_none() {
            path = Some(arg.clone());
        } else {
            return Err(format!("unexpected positional argument '{arg}'"));
        }
        i += 1;
    }

    Ok(Config {
        path: path.ok_or_else(|| "missing <scene.ir> path".to_string())?,
        runs,
        threads,
        seed,
        window,
    })
}

fn scene_bounds(scene: &Scene) -> Option<[f32; 6]> {
    let mut lo = [f32::INFINITY; 3];
    let mut hi = [f32::NEG_INFINITY; 3];
    let mut found = false;
    for p in &scene.prims {
        if p.br > INFINITE_SOLID_RADIUS {
            continue;
        }
        let r = p.br + p.k + 1.0;
        for axis in 0..3 {
            lo[axis] = lo[axis].min(p.bc[axis] - r);
            hi[axis] = hi[axis].max(p.bc[axis] + r);
        }
        found = true;
    }
    if found && (0..3).all(|a| lo[a].is_finite() && hi[a].is_finite() && hi[a] > lo[a]) {
        Some([lo[0], lo[1], lo[2], hi[0], hi[1], hi[2]])
    } else {
        None
    }
}

fn build_tile_windows(bounds: [f32; 6], threads: usize, sun_k: f32) -> Vec<BakeWindow> {
    let [x0, y0, z0, x1, y1, z1] = bounds;
    let bands = ((threads as f64 * JOBS_PER_THREAD_TARGET).sqrt().ceil() as usize).max(MIN_BANDS);
    let span_x = x1 - x0;
    let span_z = z1 - z0;
    let cx_mid = (x0 + x1) * 0.5;
    let cz_mid = (z0 + z1) * 0.5;
    let mut jobs: Vec<(f32, BakeWindow)> = Vec::with_capacity(bands * bands);
    for br in 0..bands {
        let kz0 = z0 + (span_z * br as f32) / bands as f32;
        let mut kz1 = z0 + (span_z * (br + 1) as f32) / bands as f32;
        if br + 1 == bands {
            kz1 += EDGE_EPS;
        }
        for bc in 0..bands {
            let kx0 = x0 + (span_x * bc as f32) / bands as f32;
            let mut kx1 = x0 + (span_x * (bc + 1) as f32) / bands as f32;
            if bc + 1 == bands {
                kx1 += EDGE_EPS;
            }
            let dx = (kx0 + kx1) * 0.5 - cx_mid;
            let dz = (kz0 + kz1) * 0.5 - cz_mid;
            jobs.push((
                dx * dx + dz * dz,
                BakeWindow {
                    mode: 1,
                    keep: [kx0, kz0, kx1, kz1],
                    near: [
                        kx0 - INFLUENCE_MARGIN,
                        y0 - INFLUENCE_MARGIN,
                        kz0 - INFLUENCE_MARGIN,
                        kx1 + INFLUENCE_MARGIN,
                        y1 + INFLUENCE_MARGIN,
                        kz1 + INFLUENCE_MARGIN,
                    ],
                    sun_k,
                },
            ));
        }
    }
    jobs.sort_by(|a, b| a.0.total_cmp(&b.0));
    jobs.into_iter().map(|(_, w)| w).collect()
}

fn run_once(
    scene: &Scene,
    noise: &BuilderNoise,
    window_override: Option<[f32; 6]>,
    threads: usize,
) -> (usize, u32) {
    let mut data = Vec::<f32>::new();
    let mut normals = Vec::<f32>::new();
    let mut owners = Vec::<u32>::new();

    if threads <= 1 {
        let mut scratch = BakeScratch::new();
        let window = match window_override {
            Some([x0, y0, z0, x1, y1, z1]) => BakeWindow {
                mode: 1,
                keep: [x0, z0, x1 + EDGE_EPS, z1 + EDGE_EPS],
                near: [
                    x0 - INFLUENCE_MARGIN,
                    y0 - INFLUENCE_MARGIN,
                    z0 - INFLUENCE_MARGIN,
                    x1 + INFLUENCE_MARGIN,
                    y1 + INFLUENCE_MARGIN,
                    z1 + INFLUENCE_MARGIN,
                ],
                sun_k: scene.sun_k,
            },
            None => BakeWindow {
                mode: 0,
                keep: [0.0; 4],
                near: [0.0; 6],
                sun_k: scene.sun_k,
            },
        };
        bake_window(scene, noise, &mut scratch, window);
        data = scratch.out_data;
        normals = scratch.out_normals;
        owners = scratch.out_owners;
    } else if let Some(bounds) = window_override.or_else(|| scene_bounds(scene)) {
        let jobs = build_tile_windows(bounds, threads, scene.sun_k);
        let worker_count = threads.min(jobs.len());
        let cursor = AtomicUsize::new(0);
        let chunks: Vec<(Vec<f32>, Vec<f32>, Vec<u32>)> = thread::scope(|scope| {
            let mut handles = Vec::with_capacity(worker_count);
            for _ in 0..worker_count {
                let jobs_ref = &jobs;
                let cursor_ref = &cursor;
                handles.push(scope.spawn(move || {
                    let mut scratch = BakeScratch::new();
                    let mut local_data = Vec::new();
                    let mut local_normals = Vec::new();
                    let mut local_owners = Vec::new();
                    loop {
                        let idx = cursor_ref.fetch_add(1, Ordering::Relaxed);
                        if idx >= jobs_ref.len() {
                            break;
                        }
                        if bake_window(scene, noise, &mut scratch, jobs_ref[idx]) > 0 {
                            local_data.extend_from_slice(&scratch.out_data);
                            local_normals.extend_from_slice(&scratch.out_normals);
                            local_owners.extend_from_slice(&scratch.out_owners);
                        }
                    }
                    (local_data, local_normals, local_owners)
                }));
            }
            handles.into_iter().map(|h| h.join().expect("worker panicked")).collect()
        });
        let total_rows: usize = chunks.iter().map(|(_, _, o)| o.len()).sum();
        data.reserve(total_rows * ink_bake::schema::SPLAT_STRIDE);
        normals.reserve(total_rows * ink_bake::schema::NORMAL_STRIDE);
        owners.reserve(total_rows);
        for (d, n, o) in chunks {
            data.extend_from_slice(&d);
            normals.extend_from_slice(&n);
            owners.extend_from_slice(&o);
        }
    } else {
        let mut scratch = BakeScratch::new();
        let window = BakeWindow {
            mode: 0,
            keep: [0.0; 4],
            near: [0.0; 6],
            sun_k: scene.sun_k,
        };
        bake_window(scene, noise, &mut scratch, window);
        data = scratch.out_data;
        normals = scratch.out_normals;
        owners = scratch.out_owners;
    }

    let count = owners.len();
    let mut arena = Arena::new();
    let mut post_scratch = PostScratch::new();
    let mut level_meta = Vec::new();
    let lod_levels = post::post_process(
        &mut data,
        &mut normals,
        &mut owners,
        count,
        true,
        &mut arena,
        &mut post_scratch,
        &mut level_meta,
    );
    (count, lod_levels)
}

fn main() {
    let config = match parse_args() {
        Ok(c) => c,
        Err(err) => fail(&err),
    };
    let bytes = match fs::read(&config.path) {
        Ok(b) => b,
        Err(err) => fail(&format!("failed to read '{}': {err}", config.path)),
    };
    let Some(scene) = Scene::parse(&bytes) else {
        fail(&format!("invalid BakeIR file '{}'", config.path));
    };
    let noise = BuilderNoise::new(config.seed.unwrap_or(scene.seed));

    let mut timings_ms = Vec::with_capacity(config.runs);
    let mut splats = 0usize;
    let mut lod_levels = 0u32;
    for _ in 0..config.runs {
        let start = Instant::now();
        let (count, lods) = run_once(&scene, &noise, config.window, config.threads);
        timings_ms.push(start.elapsed().as_secs_f64() * 1000.0);
        splats = count;
        lod_levels = lods;
    }
    timings_ms.sort_by(|a, b| a.total_cmp(b));
    let mid = timings_ms.len() / 2;
    let median_ms = if timings_ms.len() % 2 == 1 {
        timings_ms[mid]
    } else {
        (timings_ms[mid - 1] + timings_ms[mid]) * 0.5
    };
    println!(
        "{{\"splats\":{},\"runs\":{},\"medianMs\":{:.2},\"threads\":{},\"lodLevels\":{}}}",
        splats, config.runs, median_ms, config.threads, lod_levels
    );
}
