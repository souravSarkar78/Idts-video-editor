//! Proxy generation engine for low-resolution, high-framerate preview workflows.
//!
//! Generates fast-decode H.264 proxy MP4s scaled to 720p/540p/360p with ultrafast presets
//! and low bitrates, storing them in `%LOCALAPPDATA%/idts-video-editor/proxies/`.
//! Provides IPC commands with cancellation and real-time progress events.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command as StdCommand, Stdio};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Runtime};

use crate::engine::ffmpeg::find_ffmpeg_executable;
use crate::engine::metadata::probe_media_file;
use crate::models::ipc::ProxyProgressEvent;

/// Map of active proxy generation jobs: Source File Path -> Process ID
static RUNNING_JOBS: OnceLock<Mutex<HashMap<String, u32>>> = OnceLock::new();
/// Set of explicitly cancelled proxy jobs so cancellation does not trigger fallback passes
static CANCELLED_JOBS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn get_running_jobs() -> &'static Mutex<HashMap<String, u32>> {
    RUNNING_JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn get_cancelled_jobs() -> &'static Mutex<HashSet<String>> {
    CANCELLED_JOBS.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Resolves standard proxy storage directory in `%LOCALAPPDATA%/idts-video-editor/proxies/`
pub fn get_proxy_dir() -> PathBuf {
    let base = std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(|_| {
            std::env::var("USERPROFILE")
                .map(|p| PathBuf::from(p).join("AppData").join("Local"))
        })
        .or_else(|_| std::env::var("HOME").map(|h| PathBuf::from(h).join(".cache")))
        .unwrap_or_else(|_| std::env::temp_dir());

    let dir = base.join("idts-video-editor").join("proxies");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// Computes a deterministic 64-bit FNV-1a hash across process restarts and platforms
pub fn deterministic_hash(input: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in input.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

/// Derives a deterministic proxy file path for a source media file and resolution
pub fn get_proxy_path(source_path: &str, resolution: &str) -> PathBuf {
    let hash_val = deterministic_hash(source_path);

    let stem = Path::new(source_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("clip");

    let clean_stem: String = stem
        .chars()
        .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-')
        .collect();

    let dir = get_proxy_dir();
    dir.join(format!("{}_{:016x}_{}.mp4", clean_stem, hash_val, resolution))
}

/// Maps resolution label string to vertical height and horizontal constraint
pub fn parse_resolution(resolution: &str) -> (u32, u32) {
    match resolution.to_lowercase().trim() {
        "360p" | "360" => (640, 360),
        "540p" | "540" => (960, 540),
        "720p" | "720" => (1280, 720),
        "1080p" | "1080" => (1920, 1080),
        _ => (1280, 720),
    }
}

/// Proxy encoding pipeline tiers ordered from fastest full-GPU zero-copy to CPU fallback.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProxyEncodeMode {
    /// Zero-copy NVIDIA CUDA pipeline: NVDEC decode -> scale_cuda VRAM resize -> h264_nvenc
    CudaZeroCopy,
    /// CUDA NVDEC decode + GPU scale_cuda prescale -> hwdownload + lightweight rotate -> h264_nvenc
    CudaPrescaleRotate(i32),
    /// Hybrid GPU encode: CPU decode/scale -> format=nv12 -> external GPU h264_nvenc
    NvencHybrid,
    /// Software CPU fallback (libx264 ultrafast) when no NVIDIA GPU is available
    CpuX264,
}

fn rotation_filter_expr(rotation_deg: i32) -> Option<&'static str> {
    match rotation_deg {
        90 => Some("transpose=2"),
        180 => Some("hflip,vflip"),
        270 => Some("transpose=1"),
        _ => None,
    }
}

fn push_cuda_decode_input_args(args: &mut Vec<String>, source_path: &str, strip_rotation: bool) {
    if strip_rotation {
        // Keep NVDEC zero-copy decode active and clear input displaymatrix so rotated frames are not double-rotated
        args.extend([
            "-noautorotate".to_string(),
            "-display_rotation:v:0".to_string(),
            "0".to_string(),
        ]);
    }
    args.extend([
        "-init_hw_device".to_string(),
        "cuda=gpu:0".to_string(),
        "-filter_hw_device".to_string(),
        "gpu".to_string(),
        "-hwaccel".to_string(),
        "cuda".to_string(),
        "-hwaccel_output_format".to_string(),
        "cuda".to_string(),
        "-hwaccel_device".to_string(),
        "gpu".to_string(),
        "-extra_hw_frames".to_string(),
        "8".to_string(),
        "-threads".to_string(),
        "2".to_string(),
        "-i".to_string(),
        source_path.to_string(),
    ]);
}

fn push_nvenc_proxy_encode_args(args: &mut Vec<String>) {
    args.extend([
        "-c:v".to_string(),
        "h264_nvenc".to_string(),
        "-gpu".to_string(),
        "0".to_string(),
        "-preset".to_string(),
        "p1".to_string(),
        "-rc".to_string(),
        "constqp".to_string(),
        "-qp".to_string(),
        "26".to_string(),
        "-g".to_string(),
        "30".to_string(),
        "-bf".to_string(),
        "0".to_string(),
    ]);
}

/// Constructs FFmpeg arguments for a specific proxy acceleration tier.
pub fn build_proxy_args_for_mode(
    source_path: &str,
    output_path: &str,
    resolution: (u32, u32),
    mode: ProxyEncodeMode,
) -> Vec<String> {
    let mut args = vec![
        "-nostdin".to_string(),
        "-y".to_string(),
        "-progress".to_string(),
        "pipe:1".to_string(),
        "-v".to_string(),
        "error".to_string(),
    ];

    match mode {
        ProxyEncodeMode::CudaZeroCopy => {
            // Bind CUDA context directly to discrete NVIDIA GPU (device 0) and decode/scale in VRAM
            push_cuda_decode_input_args(&mut args, source_path, false);
            args.extend([
                "-vf".to_string(),
                format!(
                    "scale_cuda=w={}:h={}:interp_algo=bilinear:force_original_aspect_ratio=decrease:force_divisible_by=2:format=nv12",
                    resolution.0, resolution.1
                ),
            ]);
            push_nvenc_proxy_encode_args(&mut args);
        }
        ProxyEncodeMode::CudaPrescaleRotate(rot_deg) => {
            push_cuda_decode_input_args(&mut args, source_path, true);
            let (pre_w, pre_h) = if rot_deg == 90 || rot_deg == 270 {
                (resolution.1, resolution.0)
            } else {
                resolution
            };
            let mut vf = format!(
                "scale_cuda=w={}:h={}:interp_algo=bilinear:force_original_aspect_ratio=decrease:force_divisible_by=2:format=nv12,hwdownload,format=nv12",
                pre_w, pre_h
            );
            if let Some(rot_filter) = rotation_filter_expr(rot_deg) {
                vf.push(',');
                vf.push_str(rot_filter);
            }
            args.extend(["-vf".to_string(), vf]);
            push_nvenc_proxy_encode_args(&mut args);
        }
        ProxyEncodeMode::NvencHybrid => {
            // Explicit nv12 conversion ensures 10-bit / 4:2:2 clips still run on GTX NVENC
            args.extend([
                "-i".to_string(),
                source_path.to_string(),
                "-vf".to_string(),
                format!("scale=-2:{},format=nv12", resolution.1),
            ]);
            push_nvenc_proxy_encode_args(&mut args);
        }
        ProxyEncodeMode::CpuX264 => {
            args.extend([
                "-i".to_string(),
                source_path.to_string(),
                "-vf".to_string(),
                format!("scale=-2:{},format=yuv420p", resolution.1),
                "-c:v".to_string(),
                "libx264".to_string(),
                "-preset".to_string(),
                "ultrafast".to_string(),
                "-crf".to_string(),
                "28".to_string(),
                "-g".to_string(),
                "30".to_string(),
            ]);
        }
    }

    // Audio & container flags: lightweight aac with faststart moov atom
    args.extend([
        "-c:a".to_string(),
        "aac".to_string(),
        "-b:a".to_string(),
        "128k".to_string(),
        "-ar".to_string(),
        "48000".to_string(),
        "-movflags".to_string(),
        "+faststart".to_string(),
        output_path.to_string(),
    ]);

    args
}

/// Helper to construct FFmpeg argument list for proxy generation
pub fn build_proxy_args(
    source_path: &str,
    output_path: &str,
    resolution: (u32, u32),
    use_hardware: bool,
) -> Vec<String> {
    build_proxy_args_for_mode(
        source_path,
        output_path,
        resolution,
        if use_hardware {
            ProxyEncodeMode::CudaZeroCopy
        } else {
            ProxyEncodeMode::CpuX264
        },
    )
}

fn select_proxy_modes(source_path: &str, use_hardware: bool) -> Vec<ProxyEncodeMode> {
    if !use_hardware {
        return vec![ProxyEncodeMode::CpuX264];
    }
    let rotation_deg = crate::engine::metadata::probe_video_rotation_degrees(source_path);
    if rotation_deg != 0 {
        vec![
            ProxyEncodeMode::CudaPrescaleRotate(rotation_deg),
            ProxyEncodeMode::NvencHybrid,
            ProxyEncodeMode::CpuX264,
        ]
    } else {
        vec![
            ProxyEncodeMode::CudaZeroCopy,
            ProxyEncodeMode::NvencHybrid,
            ProxyEncodeMode::CpuX264,
        ]
    }
}

/// Generates a lightweight fast-decode proxy MP4 for the given source file synchronously
pub fn generate_proxy(
    source_path: &str,
    output_path: &str,
    resolution: (u32, u32),
    use_hardware: bool,
) -> Result<(), String> {
    let ffmpeg_bin = find_ffmpeg_executable()
        .ok_or_else(|| "Could not locate ffmpeg executable for proxy generation".to_string())?;

    let p = Path::new(source_path);
    if !p.exists() {
        return Err(format!("Source media file does not exist: {}", source_path));
    }

    if let Some(parent) = Path::new(output_path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    let modes = select_proxy_modes(source_path, use_hardware);

    let temp_output = format!("{}.tmp.mp4", output_path);
    let mut last_err = String::new();

    for mode in &modes {
        let _ = std::fs::remove_file(&temp_output);
        let args = build_proxy_args_for_mode(source_path, &temp_output, resolution, *mode);

        let mut cmd = StdCommand::new(&ffmpeg_bin);
        cmd.args(&args);
        cmd.stdin(Stdio::null());
        cmd.stdout(Stdio::null());
        cmd.stderr(Stdio::piped());

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }

        let output = cmd
            .output()
            .map_err(|e| format!("Failed to execute ffmpeg for proxy: {}", e))?;

        if output.status.success() {
            std::fs::rename(&temp_output, output_path)
                .map_err(|e| format!("Failed to move temp proxy to final destination: {}", e))?;
            return Ok(());
        }

        let _ = std::fs::remove_file(&temp_output);
        last_err = String::from_utf8_lossy(&output.stderr).to_string();
    }

    Err(format!("FFmpeg proxy generation failed: {}", last_err))
}

/// Helper to execute an FFmpeg proxy process with line-by-line stdout progress and non-blocking stderr drain
fn run_proxy_ffmpeg<R: Runtime>(
    app: &AppHandle<R>,
    ffmpeg_bin: &Path,
    source_path: &str,
    temp_output: &str,
    args: &[String],
    total_duration_sec: f64,
) -> Result<(), String> {
    let mut cmd = StdCommand::new(ffmpeg_bin);
    cmd.args(args);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    let mut child = cmd.spawn().map_err(|e| format!("Failed to spawn ffmpeg: {}", e))?;
    let pid = child.id();
    crate::engine::process_manager::register_process(pid, "ffmpeg proxy transcode");
    {
        let mut jobs = get_running_jobs().lock().unwrap();
        jobs.insert(source_path.to_string(), pid);
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let app_handle_clone = app.clone();
    let source_path_clone = source_path.to_string();

    // Stream progress line-by-line from stdout (-progress pipe:1)
    let progress_handle = std::thread::spawn(move || {
        if let Some(pipe) = stdout {
            let reader = BufReader::new(pipe);
            for line_res in reader.lines() {
                if let Ok(line) = line_res {
                    let trimmed = line.trim();
                    if trimmed.starts_with("out_time_us=") {
                        if let Ok(us) = trimmed[12..].parse::<u64>() {
                            let cur_sec = (us as f64) / 1_000_000.0;
                            let pct = ((cur_sec / total_duration_sec) * 100.0).clamp(0.0, 99.0) as f32;
                            let _ = app_handle_clone.emit(
                                "proxy-progress",
                                ProxyProgressEvent {
                                    path: source_path_clone.clone(),
                                    progress: pct,
                                    status: "transcoding".to_string(),
                                    proxy_path: None,
                                    error_message: None,
                                },
                            );
                        }
                    } else if trimmed == "progress=end" {
                        let _ = app_handle_clone.emit(
                            "proxy-progress",
                            ProxyProgressEvent {
                                path: source_path_clone.clone(),
                                progress: 99.5,
                                status: "transcoding".to_string(),
                                proxy_path: None,
                                error_message: None,
                            },
                        );
                    }
                }
            }
        }
    });

    // Drain stderr concurrently to prevent pipe buffer deadlocks
    let err_handle = std::thread::spawn(move || {
        let mut err_str = String::new();
        if let Some(pipe) = stderr {
            let mut reader = BufReader::new(pipe);
            let _ = std::io::Read::read_to_string(&mut reader, &mut err_str);
        }
        err_str
    });

    let status = child.wait().map_err(|e| format!("Error waiting on ffmpeg: {}", e))?;

    {
        let mut jobs = get_running_jobs().lock().unwrap();
        jobs.remove(source_path);
    }
    crate::engine::process_manager::unregister_process(pid);

    let _ = progress_handle.join();
    let stderr_output = err_handle.join().unwrap_or_default();

    if !status.success() {
        let _ = std::fs::remove_file(temp_output);
        return Err(format!("FFmpeg exited with status {}: {}", status, stderr_output.trim()));
    }

    Ok(())
}

/// Transcodes a media asset to a proxy MP4 asynchronously with progress events and cancellation
pub async fn create_proxy_task<R: Runtime>(
    app: AppHandle<R>,
    source_path: String,
    resolution: String,
) -> Result<String, String> {
    let target_path = get_proxy_path(&source_path, &resolution);
    let target_path_str = target_path.to_string_lossy().to_string();

    // Check if valid proxy already exists
    if target_path.exists() {
        if let Ok(meta) = std::fs::metadata(&target_path) {
            if meta.len() > 100_000 {
                let _ = app.emit(
                    "proxy-progress",
                    ProxyProgressEvent {
                        path: source_path.clone(),
                        progress: 100.0,
                        status: "completed".to_string(),
                        proxy_path: Some(target_path_str.clone()),
                        error_message: None,
                    },
                );
                return Ok(target_path_str);
            }
        }
    }

    if let Ok(mut cancelled) = get_cancelled_jobs().lock() {
        cancelled.remove(&source_path);
    }

    let ffmpeg_bin = find_ffmpeg_executable()
        .ok_or_else(|| "Could not locate ffmpeg executable".to_string())?;

    // Probe total duration for accurate progress calculation
    let total_duration_sec = probe_media_file(&source_path)
        .map(|m| m.duration_seconds)
        .unwrap_or(30.0)
        .max(0.1);

    let res_dims = parse_resolution(&resolution);
    let temp_output = format!("{}.tmp.mp4", target_path_str);

    // Initial 0% progress notification
    let _ = app.emit(
        "proxy-progress",
        ProxyProgressEvent {
            path: source_path.clone(),
            progress: 0.0,
            status: "transcoding".to_string(),
            proxy_path: None,
            error_message: None,
        },
    );

    let app_for_task = app.clone();
    let source_for_task = source_path.clone();
    let temp_for_task = temp_output.clone();

    // Run blocking FFmpeg execution off Tokio async worker threads:
    // 1) Zero-copy CUDA NVDEC + scale_cuda + h264_nvenc (unrotated inputs)
    //    or CUDA NVDEC + scale_cuda prescale + hwdownload/rotate + h264_nvenc (rotated inputs)
    // 2) Hybrid NVENC (CPU decode/scale + h264_nvenc) fallback
    // 3) Software libx264 fallback
    let final_res = tokio::task::spawn_blocking(move || {
        let is_cancelled = || {
            get_cancelled_jobs()
                .lock()
                .map(|c| c.contains(&source_for_task))
                .unwrap_or(false)
        };
        if is_cancelled() {
            return Err("Proxy generation cancelled by user".to_string());
        }

        let modes = select_proxy_modes(&source_for_task, true);
        let mut last_err = String::from("Proxy transcode failed");

        for &mode in &modes {
            if is_cancelled() {
                return Err("Proxy generation cancelled by user".to_string());
            }

            let _ = std::fs::remove_file(&temp_for_task);
            let args = build_proxy_args_for_mode(&source_for_task, &temp_for_task, res_dims, mode);
            match run_proxy_ffmpeg(
                &app_for_task,
                &ffmpeg_bin,
                &source_for_task,
                &temp_for_task,
                &args,
                total_duration_sec,
            ) {
                Ok(()) => {
                    if is_cancelled() {
                        let _ = std::fs::remove_file(&temp_for_task);
                        return Err("Proxy generation cancelled by user".to_string());
                    }
                    return Ok(());
                }
                Err(err) => {
                    if is_cancelled() {
                        let _ = std::fs::remove_file(&temp_for_task);
                        return Err("Proxy generation cancelled by user".to_string());
                    }
                    eprintln!("[Proxy] {:?} failed ({}), trying next tier...", mode, err);
                    last_err = err;
                }
            }
        }
        Err(last_err)
    })
    .await
    .map_err(|e| format!("Proxy task join failed: {}", e))?;

    let was_cancelled = get_cancelled_jobs()
        .lock()
        .map(|mut cancelled| cancelled.remove(&source_path))
        .unwrap_or(false);

    match final_res {
        Ok(()) if !was_cancelled => {
            if Path::new(&temp_output).exists() {
                let _ = std::fs::rename(&temp_output, &target_path);
            }
            let _ = app.emit(
                "proxy-progress",
                ProxyProgressEvent {
                    path: source_path.clone(),
                    progress: 100.0,
                    status: "completed".to_string(),
                    proxy_path: Some(target_path_str.clone()),
                    error_message: None,
                },
            );
            Ok(target_path_str)
        }
        Ok(()) => {
            let _ = std::fs::remove_file(&temp_output);
            let _ = app.emit(
                "proxy-progress",
                ProxyProgressEvent {
                    path: source_path.clone(),
                    progress: 0.0,
                    status: "cancelled".to_string(),
                    proxy_path: None,
                    error_message: None,
                },
            );
            Err("Proxy generation cancelled by user".to_string())
        }
        Err(err) => {
            let _ = std::fs::remove_file(&temp_output);
            let is_cancel_err = was_cancelled || err.to_lowercase().contains("cancelled");
            let _ = app.emit(
                "proxy-progress",
                ProxyProgressEvent {
                    path: source_path.clone(),
                    progress: 0.0,
                    status: if is_cancel_err { "cancelled" } else { "error" }.to_string(),
                    proxy_path: None,
                    error_message: if is_cancel_err { None } else { Some(err.clone()) },
                },
            );
            Err(err)
        }
    }
}

/// Cancels an in-progress proxy generation job and deletes any partial files
pub fn cancel_proxy(source_path: &str) -> Result<(), String> {
    if let Ok(mut cancelled) = get_cancelled_jobs().lock() {
        cancelled.insert(source_path.to_string());
    }
    let pid_opt = {
        let mut jobs = get_running_jobs().lock().unwrap();
        jobs.remove(source_path)
    };

    if let Some(pid) = pid_opt {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            let _ = StdCommand::new("taskkill")
                .args(["/F", "/PID", &pid.to_string()])
                .creation_flags(0x08000000)
                .output();
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = StdCommand::new("kill")
                .args(["-9", &pid.to_string()])
                .output();
        }
    }

    // Clean up partial temp file
    for res in &["720p", "540p", "360p"] {
        let p = get_proxy_path(source_path, res);
        let tmp = format!("{}.tmp.mp4", p.display());
        let _ = std::fs::remove_file(tmp);
    }

    Ok(())
}

/// Deletes generated proxy files for the given source path across all resolutions
pub fn delete_proxy_files(source_path: &str) -> Result<(), String> {
    let mut deleted_any = false;
    for res in &["720p", "540p", "360p", "1080p"] {
        let p = get_proxy_path(source_path, res);
        if p.exists() {
            let _ = std::fs::remove_file(&p);
            deleted_any = true;
        }
        let tmp = format!("{}.tmp.mp4", p.display());
        if Path::new(&tmp).exists() {
            let _ = std::fs::remove_file(&tmp);
        }
    }

    if deleted_any {
        Ok(())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_proxy_args_cuda_zero_copy() {
        let args = build_proxy_args_for_mode(
            "input.mp4",
            "out.mp4",
            (1280, 720),
            ProxyEncodeMode::CudaZeroCopy,
        );
        assert!(args.contains(&"-hwaccel".to_string()));
        assert!(args.contains(&"cuda".to_string()));
        assert!(args.contains(&"h264_nvenc".to_string()));
        assert!(!args.contains(&"-noautorotate".to_string()));
        let vf_idx = args.iter().position(|a| a == "-vf").unwrap();
        assert!(args[vf_idx + 1].starts_with("scale_cuda=w=1280:h=720"));
        assert!(!args[vf_idx + 1].contains("hwdownload"));
    }

    #[test]
    fn test_build_proxy_args_cuda_prescale_rotate_180() {
        let args = build_proxy_args_for_mode(
            "input.mp4",
            "out.mp4",
            (1280, 720),
            ProxyEncodeMode::CudaPrescaleRotate(180),
        );
        assert!(args.contains(&"-noautorotate".to_string()));
        assert!(args.contains(&"-display_rotation:v:0".to_string()));
        assert!(args.contains(&"-hwaccel_output_format".to_string()));
        assert!(args.contains(&"h264_nvenc".to_string()));
        let vf_idx = args.iter().position(|a| a == "-vf").unwrap();
        assert!(args[vf_idx + 1].contains("scale_cuda=w=1280:h=720"));
        assert!(args[vf_idx + 1].contains("hwdownload,format=nv12,hflip,vflip"));
    }

    #[test]
    fn test_build_proxy_args_cuda_prescale_rotate_90_and_270_swap_bounds() {
        let args_90 = build_proxy_args_for_mode(
            "input.mp4",
            "out.mp4",
            (1280, 720),
            ProxyEncodeMode::CudaPrescaleRotate(90),
        );
        let vf_90 = &args_90[args_90.iter().position(|a| a == "-vf").unwrap() + 1];
        assert!(vf_90.contains("scale_cuda=w=720:h=1280"));
        assert!(vf_90.ends_with(",hwdownload,format=nv12,transpose=2"));

        let args_270 = build_proxy_args_for_mode(
            "input.mp4",
            "out.mp4",
            (1280, 720),
            ProxyEncodeMode::CudaPrescaleRotate(270),
        );
        let vf_270 = &args_270[args_270.iter().position(|a| a == "-vf").unwrap() + 1];
        assert!(vf_270.contains("scale_cuda=w=720:h=1280"));
        assert!(vf_270.ends_with(",hwdownload,format=nv12,transpose=1"));
    }
}
