//! FFmpeg and FFprobe sidecar invocation and command builder module.
//!
//! Invokes sidecars using the Tauri v2 shell API (`app.shell().sidecar("ffmpeg")`),
//! strictly adhering to Windows path conventions and domain isolation.

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command as StdCommand, Stdio};
use std::time::Instant;
use tauri::{AppHandle, Emitter, Runtime};
use tauri_plugin_shell::process::Command;
use tauri_plugin_shell::ShellExt;

use crate::engine::filtergraph::{
    build_canvas_scaling_filters, build_color_filter_chain, build_color_grading_cuda_filters,
    build_color_grading_profile_cpu_filters, build_color_grading_profile_filters,
    build_lens_effects_filter_chain, build_motion_transform_filters, build_speed_audio_filters,
    build_speed_video_filters, build_stabilization_filter_chain, escape_ffmpeg_filter_path,
    exact_orthogonal_cw_rotation, FilterGraph, VideoEncoder,
};
use crate::models::ipc::{
    normalize_even_dimension, AudioProcessingSettings, ColorCorrection, ColorGradingProfile,
    ExportConfig as IpcExportConfig, ExportProgress, KeyframeTrack, LensEffects, MediaType,
    ScalingMode, SpeedProfile, StabilizationSettings, TrackType, Transition,
};

/// Canonical Tauri sidecar executable names registered in `tauri.conf.json`.
pub const SIDECAR_FFMPEG: &str = "ffmpeg";
pub const SIDECAR_FFPROBE: &str = "ffprobe";

/// Errors originating from FFmpeg/FFprobe sidecar operations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum EngineError {
    SidecarSpawn(String),
    SidecarExecution(String),
    InvalidConfiguration(String),
    FilterGraphError(String),
    EncoderDetectionFailed(String),
    Io(String),
}

impl std::fmt::Display for EngineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SidecarSpawn(msg) => write!(f, "Sidecar spawn error: {}", msg),
            Self::SidecarExecution(msg) => write!(f, "Sidecar execution error: {}", msg),
            Self::InvalidConfiguration(msg) => write!(f, "Invalid configuration: {}", msg),
            Self::FilterGraphError(msg) => write!(f, "Filtergraph error: {}", msg),
            Self::EncoderDetectionFailed(msg) => write!(f, "Encoder detection failed: {}", msg),
            Self::Io(msg) => write!(f, "IO error: {}", msg),
        }
    }
}

impl std::error::Error for EngineError {}

/// Instantiates a Tauri v2 sidecar command for `ffmpeg`.
pub fn sidecar_ffmpeg<R: Runtime>(app: &AppHandle<R>) -> Result<Command, EngineError> {
    app.shell()
        .sidecar(SIDECAR_FFMPEG)
        .map_err(|e| EngineError::SidecarSpawn(format!("Failed to spawn ffmpeg sidecar: {}", e)))
}

/// Instantiates a Tauri v2 sidecar command for `ffprobe`.
pub fn sidecar_ffprobe<R: Runtime>(app: &AppHandle<R>) -> Result<Command, EngineError> {
    app.shell()
        .sidecar(SIDECAR_FFPROBE)
        .map_err(|e| EngineError::SidecarSpawn(format!("Failed to spawn ffprobe sidecar: {}", e)))
}

// ============================================================================
// Probe Command Builders
// ============================================================================

/// Builds argument list for probing media files with ffprobe.
pub fn build_probe_args(file_path: &Path) -> Vec<String> {
    vec![
        "-v".to_string(),
        "quiet".to_string(),
        "-print_format".to_string(),
        "json".to_string(),
        "-show_format".to_string(),
        "-show_streams".to_string(),
        "-show_chapters".to_string(),
        "-i".to_string(),
        file_path.to_string_lossy().to_string(),
    ]
}

/// Creates a ready-to-execute ffprobe sidecar command to probe media metadata.
pub fn build_probe_command<R: Runtime>(
    app: &AppHandle<R>,
    file_path: &Path,
) -> Result<Command, EngineError> {
    let args = build_probe_args(file_path);
    Ok(sidecar_ffprobe(app)?.args(args))
}

/// Builds argument list for probing supported encoders via ffmpeg.
pub fn build_probe_encoders_args() -> Vec<String> {
    vec![
        "-v".to_string(),
        "quiet".to_string(),
        "-encoders".to_string(),
    ]
}

/// Creates a sidecar command to list available encoders.
pub fn build_probe_encoders_command<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<Command, EngineError> {
    let args = build_probe_encoders_args();
    Ok(sidecar_ffmpeg(app)?.args(args))
}

// ============================================================================
// Preview Generation Command Builders
// ============================================================================

/// Configuration for extracting a single preview frame (thumbnail/scrub preview).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PreviewFrameConfig {
    pub input_path: PathBuf,
    pub timestamp_secs: f64,
    pub output_path: PathBuf,
    pub filtergraph: Option<FilterGraph>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

impl PreviewFrameConfig {
    pub fn new(input_path: impl Into<PathBuf>, timestamp_secs: f64, output_path: impl Into<PathBuf>) -> Self {
        Self {
            input_path: input_path.into(),
            timestamp_secs,
            output_path: output_path.into(),
            filtergraph: None,
            width: None,
            height: None,
        }
    }

    pub fn with_filtergraph(mut self, filtergraph: FilterGraph) -> Self {
        self.filtergraph = Some(filtergraph);
        self
    }

    pub fn with_dimensions(mut self, width: u32, height: u32) -> Self {
        self.width = Some(width);
        self.height = Some(height);
        self
    }
}

/// Builds argument list for single preview frame generation.
pub fn build_preview_frame_args(config: &PreviewFrameConfig) -> Vec<String> {
    let mut args = Vec::new();

    // Fast seek before input
    args.push("-ss".to_string());
    args.push(format!("{:.3}", config.timestamp_secs));

    // Input path
    args.push("-i".to_string());
    args.push(config.input_path.to_string_lossy().to_string());

    // Filter complex or simple scale filter
    if let Some(ref fg) = config.filtergraph {
        if let Some(fc) = fg.build_filter_complex() {
            args.push("-filter_complex".to_string());
            args.push(fc);
            args.push("-map".to_string());
            args.push(format!("[{}]", fg.video_output_label));
        }
    } else if let (Some(w), Some(h)) = (config.width, config.height) {
        args.push("-vf".to_string());
        args.push(format!("scale={}:{}", w, h));
    }

    // Frame capture options
    args.push("-vframes".to_string());
    args.push("1".to_string());
    args.push("-q:v".to_string());
    args.push("2".to_string());
    args.push("-y".to_string());

    // Destination path
    args.push(config.output_path.to_string_lossy().to_string());

    args
}

/// Creates a sidecar command to extract a single video frame preview.
pub fn build_preview_frame_command<R: Runtime>(
    app: &AppHandle<R>,
    config: &PreviewFrameConfig,
) -> Result<Command, EngineError> {
    let args = build_preview_frame_args(config);
    Ok(sidecar_ffmpeg(app)?.args(args))
}

/// Configuration for short preview clip rendering (e.g. looped effect preview).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PreviewClipConfig {
    pub input_path: PathBuf,
    pub start_secs: f64,
    pub duration_secs: f64,
    pub output_path: PathBuf,
    pub encoder: Option<VideoEncoder>,
    pub filtergraph: Option<FilterGraph>,
}

/// Builds argument list for preview clip rendering.
pub fn build_preview_clip_args(config: &PreviewClipConfig) -> Vec<String> {
    let mut args = Vec::new();

    args.push("-ss".to_string());
    args.push(format!("{:.3}", config.start_secs));
    args.push("-t".to_string());
    args.push(format!("{:.3}", config.duration_secs));

    args.push("-i".to_string());
    args.push(config.input_path.to_string_lossy().to_string());

    if let Some(ref fg) = config.filtergraph {
        args.extend(fg.build_command_args());
    }

    let encoder = config.encoder.unwrap_or(VideoEncoder::Libx264);
    args.extend(encoder.default_args(Some(23), None));

    args.push("-c:a".to_string());
    args.push("aac".to_string());
    args.push("-b:a".to_string());
    args.push("128k".to_string());

    args.push("-y".to_string());
    args.push(config.output_path.to_string_lossy().to_string());

    args
}

/// Creates a sidecar command to render a preview video clip.
pub fn build_preview_clip_command<R: Runtime>(
    app: &AppHandle<R>,
    config: &PreviewClipConfig,
) -> Result<Command, EngineError> {
    let args = build_preview_clip_args(config);
    Ok(sidecar_ffmpeg(app)?.args(args))
}

// ============================================================================
// Export Command Builders
// ============================================================================

/// Represents a single input stream/file segment for timeline export.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExportInput {
    pub path: PathBuf,
    pub start_secs: Option<f64>,
    pub duration_secs: Option<f64>,
}

impl ExportInput {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            start_secs: None,
            duration_secs: None,
        }
    }

    pub fn with_trim(mut self, start_secs: f64, duration_secs: f64) -> Self {
        self.start_secs = Some(start_secs);
        self.duration_secs = Some(duration_secs);
        self
    }
}

/// Configuration for timeline export / rendering.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExportConfig {
    /// Video and audio inputs.
    pub inputs: Vec<ExportInput>,
    /// Target output file path.
    pub output_path: PathBuf,
    /// Video/Audio dynamic filtergraph (LUTs, afftdn, etc.).
    pub filtergraph: Option<FilterGraph>,
    /// Chosen video encoder (e.g. `H264Nvenc`, `H264Qsv`, etc.).
    pub encoder: VideoEncoder,
    /// Rate control quality metric (CRF / CQ / global_quality). Default: 23.
    pub quality: Option<u32>,
    /// Optional target video bitrate in kbps (e.g. 10000 for 10 Mbps).
    pub video_bitrate_kbps: Option<u32>,
    /// Target audio bitrate in kbps. Default: 192.
    pub audio_bitrate_kbps: Option<u32>,
    /// Target audio codec. Default: "aac".
    pub audio_codec: Option<String>,
    /// Optional output framerate.
    pub fps: Option<f64>,
    /// Overwrite destination file without prompting. Default: true.
    pub overwrite: bool,
    /// Arbitrary additional FFmpeg arguments.
    pub extra_args: Option<Vec<String>>,
}

impl ExportConfig {
    pub fn new(output_path: impl Into<PathBuf>, encoder: VideoEncoder) -> Self {
        Self {
            inputs: Vec::new(),
            output_path: output_path.into(),
            filtergraph: None,
            encoder,
            quality: Some(23),
            video_bitrate_kbps: None,
            audio_bitrate_kbps: Some(192),
            audio_codec: Some("aac".to_string()),
            fps: None,
            overwrite: true,
            extra_args: None,
        }
    }

    pub fn add_input(mut self, input: ExportInput) -> Self {
        self.inputs.push(input);
        self
    }

    pub fn with_filtergraph(mut self, filtergraph: FilterGraph) -> Self {
        self.filtergraph = Some(filtergraph);
        self
    }

    pub fn with_quality(mut self, quality: u32) -> Self {
        self.quality = Some(quality);
        self
    }

    pub fn with_video_bitrate(mut self, kbps: u32) -> Self {
        self.video_bitrate_kbps = Some(kbps);
        self
    }

    pub fn with_fps(mut self, fps: f64) -> Self {
        self.fps = Some(fps);
        self
    }
}

/// Builds the complete argument list for timeline export.
pub fn build_export_args(config: &ExportConfig) -> Vec<String> {
    let mut args = Vec::new();

    // Overwrite flag
    if config.overwrite {
        args.push("-y".to_string());
    }

    // Input files with optional trim parameters
    for input in &config.inputs {
        if let Some(start) = input.start_secs {
            args.push("-ss".to_string());
            args.push(format!("{:.3}", start));
        }
        if let Some(duration) = input.duration_secs {
            args.push("-t".to_string());
            args.push(format!("{:.3}", duration));
        }
        args.push("-i".to_string());
        args.push(input.path.to_string_lossy().to_string());
    }

    // Filtergraph arguments and stream mapping
    if let Some(ref fg) = config.filtergraph {
        args.extend(fg.build_command_args());
    } else {
        // Direct stream mapping without filtergraph
        args.push("-map".to_string());
        args.push("0:v".to_string());
        args.push("-map".to_string());
        args.push("0:a?".to_string());
    }

    // Video encoder parameters
    args.extend(config.encoder.default_args(config.quality, config.video_bitrate_kbps));

    // Optional framerate lock
    if let Some(fps) = config.fps {
        args.push("-r".to_string());
        args.push(format!("{:.2}", fps));
    }

    // Audio encoding parameters
    let audio_codec = config.audio_codec.as_deref().unwrap_or("aac");
    args.push("-c:a".to_string());
    args.push(audio_codec.to_string());

    let audio_bitrate = config.audio_bitrate_kbps.unwrap_or(192);
    args.push("-b:a".to_string());
    args.push(format!("{}k", audio_bitrate));

    // Container optimization for streaming & web playback
    args.push("-movflags".to_string());
    args.push("+faststart".to_string());

    // Extra user-specified args
    if let Some(ref extra) = config.extra_args {
        args.extend(extra.clone());
    }

    // Destination output path
    args.push(config.output_path.to_string_lossy().to_string());

    args
}

/// Creates a sidecar command to execute the timeline export.
pub fn build_export_command<R: Runtime>(
    app: &AppHandle<R>,
    config: &ExportConfig,
) -> Result<Command, EngineError> {
    if config.inputs.is_empty() {
        return Err(EngineError::InvalidConfiguration(
            "Export configuration must contain at least one input".to_string(),
        ));
    }

    let args = build_export_args(config);
    Ok(sidecar_ffmpeg(app)?.args(args))
}

/// Resolves the absolute or relative path to the bundled ffmpeg executable.
pub fn find_ffmpeg_executable() -> Option<PathBuf> {
    let candidate_paths = [
        PathBuf::from("src-tauri/binaries/ffmpeg-x86_64-pc-windows-msvc.exe"),
        PathBuf::from("binaries/ffmpeg-x86_64-pc-windows-msvc.exe"),
        PathBuf::from("ffmpeg-x86_64-pc-windows-msvc.exe"),
        PathBuf::from("ffmpeg.exe"),
        PathBuf::from("src-tauri/binaries/ffmpeg/ffmpeg-9.0.2-essentials_build/bin/ffmpeg.exe"),
    ];

    for path in &candidate_paths {
        if path.exists() {
            return Some(path.clone());
        }
    }

    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(exe_dir) = current_exe.parent() {
            let relative_candidates = [
                exe_dir.join("ffmpeg.exe"),
                exe_dir.join("binaries").join("ffmpeg-x86_64-pc-windows-msvc.exe"),
                exe_dir.join("ffmpeg-x86_64-pc-windows-msvc.exe"),
                exe_dir.join("../src-tauri/binaries/ffmpeg-x86_64-pc-windows-msvc.exe"),
                exe_dir.join("../../src-tauri/binaries/ffmpeg-x86_64-pc-windows-msvc.exe"),
                exe_dir.join("../../../src-tauri/binaries/ffmpeg-x86_64-pc-windows-msvc.exe"),
                exe_dir.join("../../binaries/ffmpeg-x86_64-pc-windows-msvc.exe"),
                exe_dir.join("../binaries/ffmpeg-x86_64-pc-windows-msvc.exe"),
            ];
            for path in &relative_candidates {
                if path.exists() {
                    return Some(path.clone());
                }
            }
        }
    }

    // Try testing if system ffmpeg exists on PATH
    if let Ok(output) = std::process::Command::new("ffmpeg").arg("-version").output() {
        if output.status.success() {
            return Some(PathBuf::from("ffmpeg"));
        }
    }

    None
}

#[derive(Debug, Clone)]
struct ExportClipItem {
    id: String,
    _track_id: String,
    path: String,
    start_sec: f64,
    duration_sec: f64,
    in_point_sec: f64,
    is_video: bool,
    has_audio: bool,
    input_index: usize,
    brightness: Option<f32>,
    contrast: Option<f32>,
    saturation: Option<f32>,
    temperature: Option<f32>,
    lut_path: Option<String>,
    volume_db: Option<f32>,
    scale: Option<f32>,
    position_x: Option<f32>,
    position_y: Option<f32>,
    rotation: Option<f32>,
    opacity: Option<f32>,
    video_fade_in_seconds: Option<f64>,
    video_fade_out_seconds: Option<f64>,
    keyframe_tracks: Option<Vec<KeyframeTrack>>,
    speed_profile: Option<SpeedProfile>,
    lens_effects: Option<LensEffects>,
    stabilization: Option<StabilizationSettings>,
    color_grading: Option<ColorGradingProfile>,
    track_grading: Option<ColorGradingProfile>,
    audio_processing: Option<AudioProcessingSettings>,
    source_width: Option<u32>,
    source_height: Option<u32>,
    has_effective_dims: bool,
    is_adjustment_layer: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GpuPipelineMode {
    CudaAccelerated,
    NvdecHybrid,
    QsvAccelerated,
    Standard,
}

/// Returns `Some(0 | 180)` when the clip has no rotation keyframes and its Inspector rotation is
/// within 0.05° of 0° or ±180° (which preserves frame dimensions and can use fast `hflip,vflip`
/// inside sequential concat instead of CPU `rotate` + `overlay`).
fn inspector_180_rotation_cw(clip: &ExportClipItem) -> Option<i32> {
    let has_rot_kf = clip
        .keyframe_tracks
        .as_ref()
        .map_or(false, |ts| ts.iter().any(|t| t.property == "rotation" && t.keyframes.len() > 1));
    if has_rot_kf {
        return None;
    }
    match clip.rotation {
        None => Some(0),
        Some(deg) => match exact_orthogonal_cw_rotation(deg) {
            Some(0) => Some(0),
            Some(180) => Some(180),
            _ => None,
        },
    }
}

/// Returns true if the clip has spatial motion/keyframes that cannot be handled by sequential concat
/// (i.e. anything other than an optional static 180° Inspector flip).
fn has_non_180_motion_or_keyframes(clip: &ExportClipItem) -> bool {
    clip.scale.map_or(false, |v| (v - 1.0).abs() > 0.01)
        || inspector_180_rotation_cw(clip).is_none()
        || clip.opacity.map_or(false, |v| v < 0.999)
        || clip.position_x.map_or(false, |v| v.abs() > 0.5)
        || clip.position_y.map_or(false, |v| v.abs() > 0.5)
        || clip
            .keyframe_tracks
            .as_ref()
            .map_or(false, |ts| ts.iter().any(|t| t.keyframes.len() > 1))
}

/// Converts normalized ffprobe metadata rotation (`0, 90, 180, 270`) into the clockwise pixel
/// rotation needed to make raw decoded frames upright.
fn metadata_rot_to_cw(clip_rot: i32) -> i32 {
    match clip_rot {
        90 => 270,
        180 => 180,
        270 => 90,
        _ => 0,
    }
}

fn resolved_video_fades(clip: &ExportClipItem) -> (f64, f64) {
    let dur = clip.duration_sec.max(0.0);
    let mut f_in = clip.video_fade_in_seconds.unwrap_or(0.0).max(0.0);
    let mut f_out = clip.video_fade_out_seconds.unwrap_or(0.0).max(0.0);
    if dur > 0.02 && f_in + f_out > dur {
        let ratio = dur / (f_in + f_out);
        f_in *= ratio;
        f_out *= ratio;
    }
    (f_in, f_out)
}

fn clip_has_cpu_filters(clip: &ExportClipItem, transitions: &[Transition], cuda_available: bool) -> bool {
    let (v_in, v_out) = resolved_video_fades(clip);
    if v_in > 0.01 || v_out > 0.01 {
        return true;
    }
    if !build_speed_video_filters(clip.speed_profile.as_ref()).is_empty()
        || !build_lens_effects_filter_chain(clip.lens_effects.as_ref()).is_empty()
        || !build_stabilization_filter_chain(clip.stabilization.as_ref()).is_empty()
    {
        return true;
    }
    if clip.color_grading.as_ref().map_or(false, |p| {
        !build_color_grading_profile_cpu_filters(p, cuda_available).is_empty()
    }) {
        return true;
    }
    if clip.track_grading.as_ref().map_or(false, |p| {
        !build_color_grading_profile_cpu_filters(p, cuda_available).is_empty()
    }) {
        return true;
    }
    let color_corr = ColorCorrection {
        brightness: clip.brightness.unwrap_or(0.0),
        contrast: clip.contrast.unwrap_or(1.0),
        saturation: clip.saturation.unwrap_or(1.0),
        temperature: clip.temperature.unwrap_or(0.0),
        lut_path: clip.lut_path.clone(),
    };
    if !build_color_filter_chain(&color_corr).is_empty() {
        return true;
    }
    if transitions
        .iter()
        .any(|t| t.from_clip_id == clip.id || t.to_clip_id == clip.id)
    {
        return true;
    }
    has_non_180_motion_or_keyframes(clip)
}

fn clip_matches_output_aspect(clip: &ExportClipItem, width: u32, height: u32, clip_rot: i32) -> bool {
    match (clip.source_width, clip.source_height) {
        (Some(raw_w), Some(raw_h)) if raw_w > 0 && raw_h > 0 && width > 0 && height > 0 => {
            let (sw, sh) = if !clip.has_effective_dims && (clip_rot == 90 || clip_rot == 270) {
                (raw_h, raw_w)
            } else {
                (raw_w, raw_h)
            };
            let src_ar = sw as f64 / sh as f64;
            let dst_ar = width as f64 / height as f64;
            ((src_ar - dst_ar).abs() / dst_ar) <= 0.005
        }
        _ => false,
    }
}

fn clip_effective_dims(clip: &ExportClipItem, clip_rot: i32) -> (Option<u32>, Option<u32>) {
    match (clip.source_width, clip.source_height) {
        (Some(w), Some(h)) if !clip.has_effective_dims && (clip_rot == 90 || clip_rot == 270) => {
            (Some(h), Some(w))
        }
        other => other,
    }
}

fn push_cw_rotation_filter(v_filters: &mut Vec<String>, cw_deg: i32) {
    match cw_deg {
        90 => v_filters.push("transpose=1".to_string()),
        180 => v_filters.push("hflip,vflip".to_string()),
        270 => v_filters.push("transpose=2".to_string()),
        _ => {}
    }
}

fn push_cuda_prescale_and_download(
    v_filters: &mut Vec<String>,
    width: u32,
    height: u32,
    scaling_mode: ScalingMode,
    matches_aspect: bool,
    exact_same_dims: bool,
    fps_opt: Option<f64>,
    meta_rot: i32,
    cw_rot: i32,
    cuda_grading_filters: &[String],
) {
    if let Some(fps_val) = fps_opt {
        // Drop excess high-FPS frames directly on CUDA references before GPU scaling & PCIe download
        v_filters.push(format!("fps=fps={:.2}", fps_val));
    }

    let is_swapped_rot = meta_rot == 90 || meta_rot == 270;
    let (pre_w, pre_h) = if is_swapped_rot {
        (height, width)
    } else {
        (width, height)
    };

    if !exact_same_dims {
        match scaling_mode {
            ScalingMode::Stretch if !matches_aspect => {
                v_filters.push(format!(
                    "scale_cuda=w={}:h={}:interp_algo=bilinear:format=nv12",
                    pre_w, pre_h
                ));
            }
            ScalingMode::FillCrop if !matches_aspect => {
                v_filters.push(format!(
                    "scale_cuda=w={}:h={}:interp_algo=bilinear:force_original_aspect_ratio=increase:force_divisible_by=2:format=nv12",
                    pre_w, pre_h
                ));
            }
            _ => {
                v_filters.push(format!(
                    "scale_cuda=w={}:h={}:interp_algo=bilinear:force_original_aspect_ratio=decrease:force_divisible_by=2:format=nv12",
                    pre_w, pre_h
                ));
            }
        }
    } else {
        // Ensure any 10-bit P010 CUDA frames convert cleanly to NV12 on GPU before CPU filters
        v_filters.push(format!(
            "scale_cuda=w={}:h={}:passthrough=1:format=nv12",
            pre_w, pre_h
        ));
    }

    // Run GPU-offloadable grading (e.g. bilateral_cuda negative Clarity) directly in VRAM
    v_filters.extend(cuda_grading_filters.iter().cloned());

    v_filters.push("hwdownload".to_string());
    v_filters.push("format=nv12".to_string());
    push_cw_rotation_filter(v_filters, cw_rot);

    if !matches_aspect {
        match scaling_mode {
            ScalingMode::FitLetterbox => {
                v_filters.push(format!("pad={}:{}:(ow-iw)/2:(oh-ih)/2:black", width, height));
            }
            ScalingMode::FillCrop => {
                v_filters.push(format!("crop={}:{}:(iw-ow)/2:(ih-oh)/2", width, height));
            }
            ScalingMode::Stretch => {}
        }
    }
}

/// Runs GPU FPS drop, P010->NV12 conversion, and CUDA grading before `hwdownload` when full-res spatial CPU filters are needed.
fn push_cuda_fps_grade_and_download(
    v_filters: &mut Vec<String>,
    fps: f64,
    cw_rot: i32,
    cuda_grading_filters: &[String],
) {
    v_filters.push(format!("fps=fps={:.2}", fps));
    // Convert any 10-bit P010 CUDA frames to NV12 on GPU so hwdownload never fails and PCIe bandwidth stays halved
    v_filters.push("scale_cuda=format=nv12".to_string());
    v_filters.extend(cuda_grading_filters.iter().cloned());
    v_filters.push("hwdownload".to_string());
    v_filters.push("format=nv12".to_string());
    push_cw_rotation_filter(v_filters, cw_rot);
}

fn collect_clip_cuda_grading_filters(clip: &ExportClipItem) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(ref prof) = clip.color_grading {
        out.extend(build_color_grading_cuda_filters(prof));
    }
    if let Some(ref t_prof) = clip.track_grading {
        out.extend(build_color_grading_cuda_filters(t_prof));
    }
    out
}

fn sorted_non_overlapping_video_indices(video_clips: &[&ExportClipItem]) -> Option<Vec<usize>> {
    if video_clips.is_empty() {
        return None;
    }
    let mut order: Vec<usize> = (0..video_clips.len()).collect();
    order.sort_by(|&a, &b| {
        video_clips[a]
            .start_sec
            .partial_cmp(&video_clips[b].start_sec)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    for w in order.windows(2) {
        let prev = video_clips[w[0]];
        let next = video_clips[w[1]];
        if prev.start_sec + prev.duration_sec > next.start_sec + 0.05 {
            return None;
        }
    }
    Some(order)
}

/// Maps frontend audio fade curve identifier to FFmpeg `afade` curve algorithm.
fn map_audio_fade_curve(curve: Option<&str>) -> &'static str {
    match curve.unwrap_or("linear") {
        "s_curve" | "ease_in_out" | "hsin" => "hsin",
        "logarithmic" | "log" | "qsin" => "qsin",
        "exponential" | "exp" => "exp",
        _ => "tri",
    }
}

/// Executes timeline project export via FFmpeg sidecar, streaming real-time progress events.
pub fn execute_export<R: Runtime>(
    app: &AppHandle<R>,
    ipc_config: &IpcExportConfig,
) -> Result<(), String> {
    let ffmpeg_bin = find_ffmpeg_executable()
        .ok_or_else(|| "Could not locate ffmpeg sidecar binary".to_string())?;

    // Collect active tracks
    let tracks = if !ipc_config.tracks.is_empty() {
        &ipc_config.tracks
    } else if let Some(ref proj) = ipc_config.project {
        &proj.tracks
    } else {
        return Err("No tracks found to export".to_string());
    };

    // Collect project-level and track-level transitions
    let mut transitions: Vec<Transition> = if let Some(ref proj) = ipc_config.project {
        proj.transitions.clone()
    } else {
        Vec::new()
    };
    for track in tracks {
        if let Some(ref tr_list) = track.transitions {
            for t in tr_list {
                if !transitions.iter().any(|existing| existing.id == t.id) {
                    transitions.push(t.clone());
                }
            }
        }
    }

    // Filter active clips
    let mut active_clips: Vec<ExportClipItem> = Vec::new();
    let mut input_idx = 0;

    for track in tracks {
        let is_video_track = track.track_type == TrackType::Video;
        // Muting an audio-only track produces no streams, whereas muting a video track keeps its video and silences audio.
        if track.muted && !is_video_track {
            continue;
        }

        for clip in &track.clips {
            let start_sec = clip.start_position_seconds.unwrap_or(clip.start_time_ms as f64 / 1000.0);
            let duration_sec = clip.duration_seconds.unwrap_or(clip.duration_ms as f64 / 1000.0);
            let in_point_sec = clip.in_point_seconds.unwrap_or(0.0);

            if duration_sec <= 0.05 {
                continue;
            }

            let is_adj = clip.is_adjustment_layer.unwrap_or(false)
                || matches!(clip.media_type, Some(MediaType::AdjustmentLayer))
                || clip.file_path == "adjustment_layer";

            let is_video = match clip.media_type {
                Some(MediaType::Video) => true,
                Some(MediaType::AdjustmentLayer) => true,
                Some(MediaType::Audio) => false,
                _ => is_video_track,
            };

            let has_audio = if is_adj || track.muted {
                false
            } else {
                match clip.media_type {
                    Some(MediaType::Audio) => true,
                    Some(MediaType::Video) => clip.metadata.as_ref().and_then(|m| m.channels).unwrap_or(2) > 0,
                    _ => true,
                }
            };

            if !is_video && !has_audio {
                continue;
            }

            let b = clip.color.as_ref().map(|c| c.brightness).or(clip.brightness);
            let c = clip.color.as_ref().map(|c| c.contrast).or(clip.contrast);
            let s = clip.color.as_ref().map(|c| c.saturation).or(clip.saturation);
            let t = clip.color.as_ref().map(|c| c.temperature).or(clip.temperature);
            let lut = clip.color.as_ref().and_then(|c| c.lut_path.clone()).or_else(|| clip.lut_path.clone());

            let curr_input_idx = if is_adj { 9999 } else { input_idx };
            if !is_adj {
                input_idx += 1;
            }

            active_clips.push(ExportClipItem {
                id: clip.id.clone(),
                _track_id: track.id.clone(),
                path: clip.file_path.clone(),
                start_sec,
                duration_sec,
                in_point_sec,
                is_video,
                has_audio,
                input_index: curr_input_idx,
                brightness: b,
                contrast: c,
                saturation: s,
                temperature: t,
                lut_path: lut,
                volume_db: clip.volume_db,
                scale: clip.scale,
                position_x: clip.position_x,
                position_y: clip.position_y,
                rotation: clip.rotation,
                opacity: clip.opacity,
                video_fade_in_seconds: clip.video_fade_in_seconds,
                video_fade_out_seconds: clip.video_fade_out_seconds,
                keyframe_tracks: clip.keyframe_tracks.clone(),
                speed_profile: clip.speed_profile.clone(),
                lens_effects: clip.lens_effects.clone(),
                stabilization: {
                    let mut s = clip.stabilization_profile.clone().or_else(|| clip.stabilization.clone());
                    if let Some(ref mut prof) = s {
                        if prof.file_path.is_none() {
                            prof.file_path = Some(clip.file_path.clone());
                        }
                        if prof.in_point_seconds.is_none() {
                            prof.in_point_seconds = Some(in_point_sec);
                        }
                        if prof.out_point_seconds.is_none() {
                            prof.out_point_seconds = Some(in_point_sec + duration_sec);
                        }
                    }
                    s
                },
                color_grading: clip.color_grading.clone(),
                track_grading: track.track_grading.clone(),
                audio_processing: clip.audio_processing.clone().or_else(|| {
                    let b = clip.bass_gain.unwrap_or(0.0);
                    let m = clip.mid_gain.unwrap_or(0.0);
                    let t = clip.treble_gain.unwrap_or(0.0);
                    let p = clip.pan.unwrap_or(0.0);
                    if b.abs() > 0.05 || m.abs() > 0.05 || t.abs() > 0.05 || p.abs() > 0.05 {
                        Some(crate::models::ipc::AudioProcessingSettings {
                            gain_db: clip.volume_db.unwrap_or(0.0),
                            pan: p,
                            bass_gain: b,
                            mid_gain: m,
                            treble_gain: t,
                            ..Default::default()
                        })
                    } else {
                        None
                    }
                }),
                source_width: clip.metadata.as_ref().and_then(|m| m.effective_width.or(m.width)),
                source_height: clip.metadata.as_ref().and_then(|m| m.effective_height.or(m.height)),
                has_effective_dims: clip.metadata.as_ref().map_or(false, |m| m.effective_width.is_some()),
                is_adjustment_layer: is_adj,
            });
        }
    }

    if active_clips.is_empty() {
        return Err("No active clips found on timeline to render".to_string());
    }

    // Ensure output parent directory exists
    let out_path = PathBuf::from(&ipc_config.output_path);
    if let Some(parent) = out_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    // Check if input clips exist on disk.
    for clip in &active_clips {
        let p = Path::new(&clip.path);
        if !p.exists() {
            return Err(format!(
                "Input media file not found on disk: {}. Please import local media files to render.",
                clip.path
            ));
        }
    }

    let width = normalize_even_dimension(
        if ipc_config.width > 0 { ipc_config.width } else { 1920 },
        16,
    );
    let height = normalize_even_dimension(
        if ipc_config.height > 0 { ipc_config.height } else { 1080 },
        16,
    );
    let scaling_mode = ipc_config
        .scaling_mode
        .or_else(|| ipc_config.project.as_ref().map(|p| p.scaling_mode))
        .unwrap_or_default();
    let fps = if ipc_config.fps > 0.0 { ipc_config.fps } else { 30.0 };

    let total_duration_secs = active_clips
        .iter()
        .map(|c| c.start_sec + c.duration_sec)
        .fold(0.0f64, f64::max)
        .max(1.0);

    // Initial 0% progress
    let _ = app.emit(
        "export-progress",
        ExportProgress {
            percentage: 0.0,
            current_frame: 0,
            fps: 0.0,
            eta_seconds: None,
        },
    );

    // Try GPU CUDA-accelerated export first (when NVENC), falling back to NVDEC hybrid -> standard NVENC -> libx264 only on driver error
    let encoders_to_try: Vec<(&str, GpuPipelineMode)> = if ipc_config.codec.to_lowercase().contains("nvenc") {
        vec![
            ("h264_nvenc", GpuPipelineMode::CudaAccelerated),
            ("h264_nvenc", GpuPipelineMode::NvdecHybrid),
            ("h264_nvenc", GpuPipelineMode::Standard),
            ("libx264", GpuPipelineMode::Standard),
        ]
    } else if ipc_config.codec.to_lowercase().contains("qsv") {
        vec![
            ("h264_qsv", GpuPipelineMode::QsvAccelerated),
            ("h264_qsv", GpuPipelineMode::Standard),
            ("libx264", GpuPipelineMode::Standard),
        ]
    } else if ipc_config.codec.to_lowercase().contains("amf") {
        vec![
            ("h264_amf", GpuPipelineMode::Standard),
            ("libx264", GpuPipelineMode::Standard),
        ]
    } else {
        vec![("libx264", GpuPipelineMode::Standard)]
    };

    let mut last_error = String::new();

    for (idx, &(codec, gpu_mode)) in encoders_to_try.iter().enumerate() {
        match run_ffmpeg_export_process(
            app,
            &ffmpeg_bin,
            ipc_config,
            &active_clips,
            &transitions,
            width,
            height,
            scaling_mode,
            fps,
            total_duration_secs,
            codec,
            gpu_mode,
        ) {
            Ok(()) => {
                let _ = app.emit(
                    "export-progress",
                    ExportProgress {
                        percentage: 100.0,
                        current_frame: (total_duration_secs * fps).round() as u64,
                        fps: fps as f32,
                        eta_seconds: Some(0.0),
                    },
                );
                return Ok(());
            }
            Err((is_retryable, err)) => {
                if is_retryable {
                    if let Some(&(next_codec, next_mode)) = encoders_to_try.get(idx + 1) {
                        eprintln!(
                            "[Export WARN] Falling back from ({}, {:?}) -> ({}, {:?}): {}",
                            codec, gpu_mode, next_codec, next_mode, err
                        );
                    }
                }
                last_error = err;
                if !is_retryable {
                    break;
                }
            }
        }
    }

    Err(last_error)
}

fn run_ffmpeg_export_process<R: Runtime>(
    app: &AppHandle<R>,
    ffmpeg_bin: &Path,
    ipc_config: &IpcExportConfig,
    active_clips: &[ExportClipItem],
    transitions: &[Transition],
    width: u32,
    height: u32,
    scaling_mode: ScalingMode,
    fps: f64,
    total_duration_secs: f64,
    codec: &str,
    gpu_mode: GpuPipelineMode,
) -> Result<(), (bool, String)> {
    let mut args: Vec<String> = Vec::new();
    args.push("-y".to_string());
    args.push("-nostdin".to_string());

    let use_cuda_pipeline = gpu_mode == GpuPipelineMode::CudaAccelerated && codec == "h264_nvenc";
    let use_nvdec_decode =
        (gpu_mode == GpuPipelineMode::CudaAccelerated || gpu_mode == GpuPipelineMode::NvdecHybrid)
            && codec == "h264_nvenc";
    let use_qsv_pipeline = gpu_mode == GpuPipelineMode::QsvAccelerated && codec == "h264_qsv";
    let video_clips: Vec<&ExportClipItem> = active_clips
        .iter()
        .filter(|c| c.is_video && !c.is_adjustment_layer)
        .collect();
    let adjustment_clips: Vec<&ExportClipItem> = active_clips
        .iter()
        .filter(|c| c.is_adjustment_layer)
        .collect();
    let audio_clips: Vec<&ExportClipItem> = active_clips
        .iter()
        .filter(|c| c.has_audio && !c.is_adjustment_layer)
        .collect();

    let master_grading = ipc_config
        .project
        .as_ref()
        .and_then(|p| p.master_grading.as_ref());
    let has_master_filters = master_grading
        .map(|p| !build_color_grading_profile_filters(p).is_empty())
        .unwrap_or(false);
    let has_global_lut = ipc_config
        .applied_lut_path
        .as_ref()
        .map_or(false, |s| !s.trim().is_empty());
    let has_adj_filters = adjustment_clips.iter().any(|adj| {
        adj.color_grading
            .as_ref()
            .map_or(false, |p| !build_color_grading_profile_filters(p).is_empty())
    });

    // Probe displaymatrix/rotate tags once per unique video path so rotated camera/phone clips
    // (e.g. 180° inverted action cam) undergo autorotation instead of being decoded upside-down.
    let mut path_rot_cache: std::collections::HashMap<String, i32> = std::collections::HashMap::new();
    let mut clip_rotations: std::collections::HashMap<usize, i32> = std::collections::HashMap::new();
    for clip in &video_clips {
        let rot = *path_rot_cache
            .entry(clip.path.clone())
            .or_insert_with(|| crate::engine::metadata::probe_video_rotation_degrees(&clip.path));
        clip_rotations.insert(clip.input_index, rot);
    }

    let effective_cw_for = |clip: &ExportClipItem| -> i32 {
        let meta_rot = *clip_rotations.get(&clip.input_index).unwrap_or(&0);
        let insp_180 = inspector_180_rotation_cw(clip).unwrap_or(0);
        (metadata_rot_to_cw(meta_rot) + insp_180) % 360
    };

    let any_rotated = video_clips
        .iter()
        .any(|c| effective_cw_for(c) != 0);
    let seq_order = sorted_non_overlapping_video_indices(&video_clips);
    let any_cpu_filters = video_clips
        .iter()
        .any(|c| clip_has_cpu_filters(c, transitions, use_cuda_pipeline));
    let any_qsv_cpu_filters = video_clips
        .iter()
        .any(|c| clip_has_cpu_filters(c, transitions, false));
    let has_seq_gaps = if let Some(ref order) = seq_order {
        let mut cursor = 0.0f64;
        let mut gap_found = false;
        for &idx in order {
            let clip = video_clips[idx];
            if clip.start_sec - cursor > 0.05 {
                gap_found = true;
                break;
            }
            cursor = clip.start_sec + clip.duration_sec;
        }
        gap_found || (total_duration_secs - cursor > 0.05)
    } else {
        true
    };

    let qsv_eligible = use_qsv_pipeline
        && video_clips.len() == 1
        && !has_seq_gaps
        && !any_qsv_cpu_filters
        && !has_adj_filters
        && !has_master_filters
        && !has_global_lut
        && {
            let clip = video_clips[0];
            let clip_rot = *clip_rotations.get(&clip.input_index).unwrap_or(&0);
            let matches_aspect = clip_matches_output_aspect(clip, width, height, clip_rot);
            let (eff_sw, eff_sh) = clip_effective_dims(clip, clip_rot);
            matches_aspect
                || scaling_mode != ScalingMode::FitLetterbox
                || (eff_sw.unwrap_or(0) > 0 && eff_sh.unwrap_or(0) > 0)
        };

    if use_qsv_pipeline && !qsv_eligible {
        return Err((
            true,
            "QSV full-GPU VPP path requires a single gapless clip without CPU filters; falling back to standard QSV".to_string(),
        ));
    }

    // Pure Zero-Copy CUDA concat: stays 100% in NVDEC -> scale_cuda / overlay_cuda -> NVENC VRAM surfaces
    // Supports exact aspect, FitLetterbox & FillCrop (via scale_cuda + overlay_cuda), Stretch, and sequential gaps.
    let use_full_cuda_concat = use_cuda_pipeline
        && !video_clips.is_empty()
        && seq_order.is_some()
        && !any_cpu_filters
        && !any_rotated
        && !has_adj_filters
        && !has_master_filters
        && !has_global_lut;

    // Fast sequential Hybrid concat when clips don't overlap and have no alpha/overlay transitions
    // (static 180° Inspector rotations stay in this fast sequential path instead of CPU rotate+overlay)
    let can_use_seq_concat = seq_order.is_some()
        && !video_clips.is_empty()
        && transitions.is_empty()
        && video_clips.iter().all(|c| !has_non_180_motion_or_keyframes(c));

    if qsv_eligible {
        args.extend([
            "-init_hw_device".to_string(),
            "qsv=hw".to_string(),
            "-filter_hw_device".to_string(),
            "hw".to_string(),
            "-filter_complex_threads".to_string(),
            "0".to_string(),
        ]);
    } else if (use_cuda_pipeline || use_nvdec_decode) && !video_clips.is_empty() {
        args.extend([
            "-init_hw_device".to_string(),
            "cuda=gpu:0".to_string(),
            "-filter_hw_device".to_string(),
            "gpu".to_string(),
            "-filter_complex_threads".to_string(),
            "0".to_string(),
        ]);
    } else {
        args.extend([
            "-filter_complex_threads".to_string(),
            "0".to_string(),
        ]);
    }

    // Inputs with trim and per-input hardware decode (+ autorotate-safe handling for rotated streams)
    for clip in active_clips {
        if clip.is_adjustment_layer || clip.path.is_empty() || clip.path == "adjustment_layer" {
            continue;
        }
        if qsv_eligible && clip.is_video {
            let clip_rot = *clip_rotations.get(&clip.input_index).unwrap_or(&0);
            if clip_rot != 0 {
                args.push("-noautorotate".to_string());
                args.push("-display_rotation:v:0".to_string());
                args.push("0".to_string());
            }
            args.extend([
                "-hwaccel".to_string(),
                "qsv".to_string(),
                "-hwaccel_output_format".to_string(),
                "qsv".to_string(),
                "-hwaccel_device".to_string(),
                "hw".to_string(),
                "-extra_hw_frames".to_string(),
                "8".to_string(),
            ]);
        } else if use_nvdec_decode && clip.is_video {
            let clip_rot = *clip_rotations.get(&clip.input_index).unwrap_or(&0);
            if use_cuda_pipeline && clip_rot != 0 {
                // Preserve CUDA decode + GPU prescale BEFORE lightweight rotation on downscaled frames,
                // and clear input displaymatrix so the muxer never re-applies rotation to already-upright pixels.
                args.push("-noautorotate".to_string());
                args.push("-display_rotation:v:0".to_string());
                args.push("0".to_string());
            }
            // Cap NVDEC threads & extra surfaces to stay within hardware's 32-surface limit (matches proxy pipeline)
            args.extend([
                "-hwaccel".to_string(),
                "cuda".to_string(),
            ]);
            if use_cuda_pipeline {
                args.extend([
                    "-hwaccel_output_format".to_string(),
                    "cuda".to_string(),
                ]);
            }
            args.extend([
                "-hwaccel_device".to_string(),
                "gpu".to_string(),
                "-extra_hw_frames".to_string(),
                "4".to_string(),
                "-threads".to_string(),
                "2".to_string(),
            ]);
        }
        if clip.in_point_sec > 0.0 {
            args.push("-ss".to_string());
            args.push(format!("{:.3}", clip.in_point_sec));
        }
        args.push("-t".to_string());
        args.push(format!("{:.3}", clip.duration_sec));
        args.push("-i".to_string());
        args.push(clip.path.clone());
    }

    let mut filter_chains: Vec<String> = Vec::new();

    // 1. Video Filtergraph
    let mut last_v: String;

    if qsv_eligible {
        let clip = video_clips[0];
        let clip_rot = *clip_rotations.get(&clip.input_index).unwrap_or(&0);
        let eff_cw = effective_cw_for(clip);
        let matches_aspect = clip_matches_output_aspect(clip, width, height, clip_rot);
        let (eff_sw, eff_sh) = clip_effective_dims(clip, clip_rot);
        let transpose_opt = match eff_cw {
            90 => Some("clock"),
            180 => Some("reversal"),
            270 => Some("cclock"),
            _ => None,
        };
        let needs_pre_transpose = matches!(transpose_opt, Some("clock" | "cclock"));
        let inline_transpose = if !needs_pre_transpose {
            transpose_opt.map(|t| format!(":transpose={}", t)).unwrap_or_default()
        } else {
            String::new()
        };
        let pre_rot_filter = if needs_pre_transpose {
            format!("vpp_qsv=transpose={}:format=nv12,", transpose_opt.unwrap())
        } else {
            String::new()
        };

        last_v = "v_qsv_out".to_string();
        if !matches_aspect && scaling_mode == ScalingMode::FitLetterbox {
            let sw = eff_sw.unwrap_or(width).max(2) as f64;
            let sh = eff_sh.unwrap_or(height).max(2) as f64;
            let (fit_w, fit_h) = if (sw / sh) > (width as f64 / height as f64) {
                let h_fit = normalize_even_dimension(((width as f64 * sh / sw).round() as u32).max(2), 2).min(height);
                (width, h_fit)
            } else {
                let w_fit = normalize_even_dimension(((height as f64 * sw / sh).round() as u32).max(2), 2).min(width);
                (w_fit, height)
            };
            filter_chains.push(format!(
                "[{}:v]fps=fps={:.2},{}vpp_qsv=w={}:h={}{}:format=nv12[v_qsv_fg]",
                clip.input_index, fps, pre_rot_filter, fit_w, fit_h, inline_transpose
            ));
            filter_chains.push(format!(
                "color=c=black:s=64x64:r={:.2}:d={:.3},format=nv12,hwupload=extra_hw_frames=16,vpp_qsv=w={}:h={}:format=nv12,setsar=1[v_qsv_bg]",
                fps, clip.duration_sec, width, height
            ));
            filter_chains.push(format!(
                "[v_qsv_bg][v_qsv_fg]overlay_qsv=x=(W-w)/2:y=(H-h)/2:shortest=1,vpp_qsv=w={}:h={}:format=nv12,setsar=1,setpts=PTS-STARTPTS[{}]",
                width, height, last_v
            ));
        } else if !matches_aspect && scaling_mode == ScalingMode::FillCrop {
            filter_chains.push(format!(
                "[{}:v]fps=fps={:.2},{}vpp_qsv=w={}:h={}:cw='if(gt(iw/ih,{w}/{h}),ih*{w}/{h},iw)':ch='if(gt(iw/ih,{w}/{h}),ih,iw*{h}/{w})':cx='(iw-ow)/2':cy='(ih-oh)/2'{}:format=nv12,setsar=1,setpts=PTS-STARTPTS[{}]",
                clip.input_index, fps, pre_rot_filter, width, height, inline_transpose, last_v,
                w = width, h = height
            ));
        } else {
            filter_chains.push(format!(
                "[{}:v]fps=fps={:.2},{}vpp_qsv=w={}:h={}{}:format=nv12,setsar=1,setpts=PTS-STARTPTS[{}]",
                clip.input_index, fps, pre_rot_filter, width, height, inline_transpose, last_v
            ));
        }
    } else if use_full_cuda_concat {
        let _ = has_seq_gaps;
        let order = seq_order.as_ref().unwrap();
        let mut concat_labels: Vec<String> = Vec::new();
        let mut cursor_sec = 0.0f64;

        for (seg_idx, &clip_idx) in order.iter().enumerate() {
            let clip = video_clips[clip_idx];
            if clip.start_sec - cursor_sec > 0.05 {
                let gap_dur = clip.start_sec - cursor_sec;
                let gap_label = format!("v_cuda_gap_{}", seg_idx);
                filter_chains.push(format!(
                    "color=c=black:s=64x64:r={:.2}:d={:.3},format=nv12,hwupload_cuda,scale_cuda=w={}:h={}:passthrough=0:format=nv12,setsar=1,setpts=PTS-STARTPTS[{}]",
                    fps, gap_dur, width, height, gap_label
                ));
                concat_labels.push(format!("[{}]", gap_label));
            }

            let clip_rot = *clip_rotations.get(&clip.input_index).unwrap_or(&0);
            let matches_aspect = clip_matches_output_aspect(clip, width, height, clip_rot);
            let v_label = format!("v_cuda_{}", seg_idx);
            let cuda_grading = collect_clip_cuda_grading_filters(clip);
            let post_scale_grading = if cuda_grading.is_empty() {
                String::new()
            } else {
                format!(",{}", cuda_grading.join(","))
            };

            if !matches_aspect
                && (scaling_mode == ScalingMode::FitLetterbox || scaling_mode == ScalingMode::FillCrop)
            {
                let fg_label = format!("v_cuda_fg_{}", seg_idx);
                let bg_label = format!("v_cuda_bg_{}", seg_idx);
                let aspect_mode = if scaling_mode == ScalingMode::FillCrop {
                    "increase"
                } else {
                    "decrease"
                };
                filter_chains.push(format!(
                    "[{}:v]fps=fps={:.2},scale_cuda=w={}:h={}:interp_algo=bilinear:force_original_aspect_ratio={}:force_divisible_by=2:format=nv12{}[{}]",
                    clip.input_index, fps, width, height, aspect_mode, post_scale_grading, fg_label
                ));
                filter_chains.push(format!(
                    "color=c=black:s=64x64:r={:.2}:d={:.3},format=nv12,hwupload_cuda,scale_cuda=w={}:h={}:passthrough=0:format=nv12,setsar=1[{}]",
                    fps, clip.duration_sec, width, height, bg_label
                ));
                filter_chains.push(format!(
                    "[{}][{}]overlay_cuda=x=(W-w)/2:y=(H-h)/2:shortest=1,scale_cuda=w={}:h={}:passthrough=0:format=nv12,setsar=1,setpts=PTS-STARTPTS[{}]",
                    bg_label, fg_label, width, height, v_label
                ));
            } else {
                filter_chains.push(format!(
                    "[{}:v]fps=fps={:.2},scale_cuda=w={}:h={}:interp_algo=bilinear:passthrough=0:format=nv12{},setsar=1,setpts=PTS-STARTPTS[{}]",
                    clip.input_index, fps, width, height, post_scale_grading, v_label
                ));
            }
            concat_labels.push(format!("[{}]", v_label));
            cursor_sec = clip.start_sec + clip.duration_sec;
        }

        let tail_gap = total_duration_secs - cursor_sec;
        if tail_gap > 0.05 {
            let tail_label = "v_cuda_gap_tail".to_string();
            filter_chains.push(format!(
                "color=c=black:s=64x64:r={:.2}:d={:.3},format=nv12,hwupload_cuda,scale_cuda=w={}:h={}:passthrough=0:format=nv12,setsar=1,setpts=PTS-STARTPTS[{}]",
                fps, tail_gap, width, height, tail_label
            ));
            concat_labels.push(format!("[{}]", tail_label));
        }

        if concat_labels.len() == 1 {
            last_v = concat_labels[0]
                .trim_start_matches('[')
                .trim_end_matches(']')
                .to_string();
        } else {
            let v_cat = "v_cuda_cat".to_string();
            filter_chains.push(format!(
                "{}concat=n={}:v=1:a=0,scale_cuda=w={}:h={}:passthrough=0:format=nv12[{}]",
                concat_labels.join(""),
                concat_labels.len(),
                width,
                height,
                v_cat
            ));
            last_v = v_cat;
        }
    } else if can_use_seq_concat {
        let order = seq_order.as_ref().unwrap();
        let mut concat_labels: Vec<String> = Vec::new();
        let mut cursor_sec: f64 = 0.0;

        for (seg_idx, &clip_idx) in order.iter().enumerate() {
            let clip = video_clips[clip_idx];
            let gap = clip.start_sec - cursor_sec;
            if gap > 0.05 {
                let gap_label = format!("v_gap_{}", seg_idx);
                filter_chains.push(format!(
                    "color=c=black:s={}x{}:r={:.2}:d={:.3},format=nv12,setsar=1[{}]",
                    width, height, fps, gap, gap_label
                ));
                concat_labels.push(format!("[{}]", gap_label));
            }

            let v_label = format!("v_seq_{}", seg_idx);
            let mut v_filters = Vec::new();
            let lens_v = build_lens_effects_filter_chain(clip.lens_effects.as_ref());
            let stab_v = build_stabilization_filter_chain(clip.stabilization.as_ref());
            let has_fullres_spatial = !lens_v.is_empty() || !stab_v.is_empty();
            let clip_rot = *clip_rotations.get(&clip.input_index).unwrap_or(&0);
            let insp_180 = inspector_180_rotation_cw(clip).unwrap_or(0);
            let effective_cw = effective_cw_for(clip);
            let clip_cuda_surface = use_cuda_pipeline;
            let matches_aspect = clip_matches_output_aspect(clip, width, height, clip_rot);
            let (eff_sw, eff_sh) = clip_effective_dims(clip, clip_rot);
            let exact_same_dims = matches_aspect
                && eff_sw == Some(width)
                && eff_sh == Some(height);
            let can_cuda_prescale = clip_cuda_surface && !has_fullres_spatial;
            let cuda_grading = if clip_cuda_surface {
                collect_clip_cuda_grading_filters(clip)
            } else {
                Vec::new()
            };
            let cuda_clarity_applied = !cuda_grading.is_empty();

            if can_cuda_prescale {
                push_cuda_prescale_and_download(
                    &mut v_filters,
                    width,
                    height,
                    scaling_mode,
                    matches_aspect,
                    exact_same_dims,
                    Some(fps),
                    clip_rot,
                    effective_cw,
                    &cuda_grading,
                );
                v_filters.extend(build_speed_video_filters(clip.speed_profile.as_ref()));
                v_filters.push("setsar=1".to_string());
                v_filters.push("setpts=PTS-STARTPTS".to_string());
            } else {
                if clip_cuda_surface {
                    push_cuda_fps_grade_and_download(&mut v_filters, fps, effective_cw, &cuda_grading);
                }
                v_filters.extend(build_speed_video_filters(clip.speed_profile.as_ref()));
                v_filters.extend(lens_v);
                v_filters.extend(stab_v);
                v_filters.extend(build_canvas_scaling_filters(
                    width,
                    height,
                    scaling_mode,
                    matches_aspect,
                    exact_same_dims,
                    has_fullres_spatial,
                ));
                if !clip_cuda_surface {
                    push_cw_rotation_filter(&mut v_filters, insp_180);
                    v_filters.push("format=nv12".to_string());
                    v_filters.push(format!("fps=fps={:.2}", fps));
                }
                v_filters.push("setsar=1".to_string());
                v_filters.push("setpts=PTS-STARTPTS".to_string());
            }

            if let Some(ref prof) = clip.color_grading {
                v_filters.extend(build_color_grading_profile_cpu_filters(prof, cuda_clarity_applied));
            } else {
                let color_corr = ColorCorrection {
                    brightness: clip.brightness.unwrap_or(0.0),
                    contrast: clip.contrast.unwrap_or(1.0),
                    saturation: clip.saturation.unwrap_or(1.0),
                    temperature: clip.temperature.unwrap_or(0.0),
                    lut_path: clip.lut_path.clone(),
                };
                v_filters.extend(build_color_filter_chain(&color_corr));
            }
            if let Some(ref t_prof) = clip.track_grading {
                v_filters.extend(build_color_grading_profile_cpu_filters(t_prof, cuda_clarity_applied));
            }

            let (v_fade_in, v_fade_out) = resolved_video_fades(clip);
            if v_fade_in > 0.01 {
                v_filters.push(format!("fade=t=in:st=0:d={:.3}", v_fade_in));
            }
            if v_fade_out > 0.01 {
                let fade_out_st = (clip.duration_sec - v_fade_out).max(0.0);
                v_filters.push(format!("fade=t=out:st={:.3}:d={:.3}", fade_out_st, v_fade_out));
            }

            filter_chains.push(format!(
                "[{}:v]{}[{}]",
                clip.input_index,
                v_filters.join(","),
                v_label
            ));
            concat_labels.push(format!("[{}]", v_label));
            cursor_sec = clip.start_sec + clip.duration_sec;
        }

        let tail_gap = total_duration_secs - cursor_sec;
        if tail_gap > 0.05 {
            let tail_label = "v_gap_tail".to_string();
            filter_chains.push(format!(
                "color=c=black:s={}x{}:r={:.2}:d={:.3},format=nv12,setsar=1[{}]",
                width, height, fps, tail_gap, tail_label
            ));
            concat_labels.push(format!("[{}]", tail_label));
        }

        if concat_labels.len() == 1 {
            last_v = concat_labels[0]
                .trim_start_matches('[')
                .trim_end_matches(']')
                .to_string();
        } else {
            let v_cat = "v_seq_cat".to_string();
            filter_chains.push(format!(
                "{}concat=n={}:v=1:a=0[{}]",
                concat_labels.join(""),
                concat_labels.len(),
                v_cat
            ));
            last_v = v_cat;
        }
    } else {
        last_v = "v_base".to_string();
        filter_chains.push(format!(
            "color=c=black:s={}x{}:r={:.2}:d={:.3}[v_base]",
            width, height, fps, total_duration_secs
        ));

        for (idx, clip) in video_clips.iter().enumerate() {
            let v_scaled = format!("v_scaled_{}", idx);
            let next_v = format!("v_layer_{}", idx);
            let start = clip.start_sec;
            let end = clip.start_sec + clip.duration_sec;

            let mut v_filters = Vec::new();
            let lens_v = build_lens_effects_filter_chain(clip.lens_effects.as_ref());
            let stab_v = build_stabilization_filter_chain(clip.stabilization.as_ref());
            let clip_rot = *clip_rotations.get(&clip.input_index).unwrap_or(&0);
            let clip_cuda_surface = use_cuda_pipeline;
            let matches_aspect = clip_matches_output_aspect(clip, width, height, clip_rot);
            let (eff_sw, eff_sh) = clip_effective_dims(clip, clip_rot);
            let exact_same_dims = matches_aspect
                && eff_sw == Some(width)
                && eff_sh == Some(height);

            let has_scale_kf = clip
                .keyframe_tracks
                .as_ref()
                .map_or(false, |ts| ts.iter().any(|t| t.property == "scale" && t.keyframes.len() > 1));
            let can_cuda_prescale = clip_cuda_surface
                && lens_v.is_empty()
                && stab_v.is_empty()
                && !has_scale_kf;
            let cuda_grading = if clip_cuda_surface {
                collect_clip_cuda_grading_filters(clip)
            } else {
                Vec::new()
            };
            let cuda_clarity_applied = !cuda_grading.is_empty();

            let has_fullres_spatial = !lens_v.is_empty() || !stab_v.is_empty();
            let meta_cw = metadata_rot_to_cw(clip_rot);
            if can_cuda_prescale {
                push_cuda_prescale_and_download(
                    &mut v_filters,
                    width,
                    height,
                    scaling_mode,
                    matches_aspect,
                    exact_same_dims,
                    Some(fps),
                    clip_rot,
                    meta_cw,
                    &cuda_grading,
                );
                v_filters.extend(build_speed_video_filters(clip.speed_profile.as_ref()));
                v_filters.push("setsar=1".to_string());
            } else {
                if clip_cuda_surface {
                    push_cuda_fps_grade_and_download(&mut v_filters, fps, meta_cw, &cuda_grading);
                }
                v_filters.extend(build_speed_video_filters(clip.speed_profile.as_ref()));
                v_filters.extend(lens_v);
                v_filters.extend(stab_v);
                v_filters.extend(build_canvas_scaling_filters(
                    width,
                    height,
                    scaling_mode,
                    matches_aspect,
                    exact_same_dims,
                    has_fullres_spatial || clip.scale.unwrap_or(1.0) > 1.01,
                ));
                if !clip_cuda_surface {
                    v_filters.push("format=nv12".to_string());
                    v_filters.push(format!("fps=fps={:.2}", fps));
                }
                v_filters.push("setsar=1".to_string());
            }

            if let Some(ref prof) = clip.color_grading {
                v_filters.extend(build_color_grading_profile_cpu_filters(prof, cuda_clarity_applied));
            } else {
                let color_corr = ColorCorrection {
                    brightness: clip.brightness.unwrap_or(0.0),
                    contrast: clip.contrast.unwrap_or(1.0),
                    saturation: clip.saturation.unwrap_or(1.0),
                    temperature: clip.temperature.unwrap_or(0.0),
                    lut_path: clip.lut_path.clone(),
                };
                v_filters.extend(build_color_filter_chain(&color_corr));
            }

            if let Some(ref t_prof) = clip.track_grading {
                v_filters.extend(build_color_grading_profile_cpu_filters(t_prof, cuda_clarity_applied));
            }

            // Apply clip-relative transform & keyframed opacity before shifting PTS to timeline `start`
            v_filters.push("setpts=PTS-STARTPTS".to_string());
            let (transform_filters, overlay_x, overlay_y) = build_motion_transform_filters(
                clip.scale,
                clip.position_x,
                clip.position_y,
                clip.rotation,
                clip.opacity,
                clip.keyframe_tracks.as_deref(),
                width,
                height,
            );
            v_filters.extend(transform_filters);

            if start > 0.001 {
                v_filters.push(format!("setpts=PTS+{:.3}/TB", start));
            }

            if let Some(trans) = transitions.iter().find(|t| t.to_clip_id == clip.id) {
                let dur = trans.duration.min(clip.duration_sec * 0.5).max(0.1);
                match trans.transition_type.to_lowercase().as_str() {
                    "fadewhite" | "dip_white" | "white" => {
                        v_filters.push(format!("fade=t=in:st={:.3}:d={:.3}:color=white:alpha=1", start, dur));
                    }
                    _ => {
                        v_filters.push(format!("fade=t=in:st={:.3}:d={:.3}:alpha=1", start, dur));
                    }
                }
            }

            if let Some(trans) = transitions.iter().find(|t| t.from_clip_id == clip.id) {
                let dur = trans.duration.min(clip.duration_sec * 0.5).max(0.1);
                v_filters.push(format!("fade=t=out:st={:.3}:d={:.3}:alpha=1", (end - dur).max(start), dur));
            }

            let (v_fade_in, v_fade_out) = resolved_video_fades(clip);
            if v_fade_in > 0.01 || v_fade_out > 0.01 {
                let has_underlay_at_in = video_clips[..idx]
                    .iter()
                    .any(|u| start >= u.start_sec - 0.02 && start < u.start_sec + u.duration_sec - 0.02);
                let has_underlay_at_out = video_clips[..idx]
                    .iter()
                    .any(|u| end > u.start_sec + 0.02 && end <= u.start_sec + u.duration_sec + 0.02);
                let needs_alpha = has_underlay_at_in || has_underlay_at_out || clip.opacity.unwrap_or(1.0) < 0.999;

                if needs_alpha {
                    v_filters.push("format=yuva420p".to_string());
                    if v_fade_in > 0.01 {
                        v_filters.push(format!("fade=t=in:st={:.3}:d={:.3}:alpha=1", start, v_fade_in));
                    }
                    if v_fade_out > 0.01 {
                        v_filters.push(format!(
                            "fade=t=out:st={:.3}:d={:.3}:alpha=1",
                            (end - v_fade_out).max(start),
                            v_fade_out
                        ));
                    }
                } else {
                    // Fading over black base: fast in-place luma/chroma fade without yuva420p conversion
                    if v_fade_in > 0.01 {
                        v_filters.push(format!("fade=t=in:st={:.3}:d={:.3}", start, v_fade_in));
                    }
                    if v_fade_out > 0.01 {
                        v_filters.push(format!(
                            "fade=t=out:st={:.3}:d={:.3}",
                            (end - v_fade_out).max(start),
                            v_fade_out
                        ));
                    }
                }
            }

            filter_chains.push(format!(
                "[{}:v]{}[{}]",
                clip.input_index, v_filters.join(","), v_scaled
            ));

            filter_chains.push(format!(
                "[{}][{}]overlay={}:{}:enable='between(t,{:.3},{:.3})':eof_action=pass[{}]",
                last_v, v_scaled, overlay_x, overlay_y, start, end, next_v
            ));
            last_v = next_v;
        }
    }

    // 8. Adjustment Layer Pass: Apply active adjustment layers directly over composited stream
    for (a_idx, adj) in adjustment_clips.iter().enumerate() {
        if let Some(ref prof) = adj.color_grading {
            let adj_filters = build_color_grading_profile_filters(prof);
            if !adj_filters.is_empty() {
                let adj_v = format!("v_adj_{}", a_idx);
                filter_chains.push(format!(
                    "[{}]{}[{}]",
                    last_v, adj_filters.join(","), adj_v
                ));
                last_v = adj_v;
            }
        }
    }

    // 9. Master Pass: Chain timeline.master_grading directly before final encoder
    if let Some(prof) = master_grading {
        let master_filters = build_color_grading_profile_filters(prof);
        if !master_filters.is_empty() {
            let v_master = "v_master".to_string();
            filter_chains.push(format!("[{}]{}[{}]", last_v, master_filters.join(","), v_master));
            last_v = v_master;
        }
    }

    // Apply global project 3D LUT if requested
    if let Some(ref lut_path) = ipc_config.applied_lut_path {
        let trimmed = lut_path.trim();
        if !trimmed.is_empty() && !trimmed.starts_with("builtin://") {
            let escaped_lut = escape_ffmpeg_filter_path(Path::new(trimmed));
            let v_lut = "v_lut".to_string();
            filter_chains.push(format!("[{}]{}[{}]", last_v, format!("lut3d=file='{}'", escaped_lut), v_lut));
            last_v = v_lut;
        }
    }

    // Keep final encoder frame upload on GPU VRAM when CUDA device is active
    let uses_cuda_surface_out = use_full_cuda_concat
        || ((use_cuda_pipeline || use_nvdec_decode) && !video_clips.is_empty());
    if !use_full_cuda_concat && uses_cuda_surface_out {
        let v_nvenc_in = "v_nvenc_in".to_string();
        filter_chains.push(format!("[{}]format=nv12,hwupload_cuda[{}]", last_v, v_nvenc_in));
        last_v = v_nvenc_in;
    }

    // 2. Audio Filtergraph
    let last_a = "a_out".to_string();
    if audio_clips.is_empty() {
        filter_chains.push(format!("anullsrc=r=48000:cl=stereo:d={:.3}[a_out]", total_duration_secs));
    } else {
        let mut a_labels = Vec::new();
        for (idx, clip) in audio_clips.iter().enumerate() {
            let a_delayed = format!("a_del_{}", idx);
            let delay_ms = (clip.start_sec * 1000.0).round() as i64;
            let mut a_filters = Vec::new();

            // Reset trimmed audio timestamps to 0 so afade in/out envelopes align accurately
            a_filters.push("asetpts=PTS-STARTPTS".to_string());

            // Speed audio tempo cascading or pitch correction
            let speed_a = build_speed_audio_filters(clip.speed_profile.as_ref());
            a_filters.extend(speed_a);

            // Clip-local Fade In / Fade Out envelopes (applied before timeline adelay so t=0..duration matches)
            if let Some(ref ap) = clip.audio_processing {
                let dur = clip.duration_sec.max(0.0);
                let mut fade_in = ap.fade_in_seconds.unwrap_or(0.0).max(0.0);
                let mut fade_out = ap.fade_out_seconds.unwrap_or(0.0).max(0.0);
                if dur > 0.02 && fade_in + fade_out > dur {
                    let ratio = dur / (fade_in + fade_out);
                    fade_in *= ratio;
                    fade_out *= ratio;
                }
                if fade_in > 0.01 {
                    let curve = map_audio_fade_curve(ap.fade_in_curve.as_deref());
                    a_filters.push(format!("afade=t=in:ss=0:d={:.3}:curve={}", fade_in, curve));
                }
                if fade_out > 0.01 {
                    let curve = map_audio_fade_curve(ap.fade_out_curve.as_deref());
                    let fade_out_start = (dur - fade_out).max(0.0);
                    a_filters.push(format!(
                        "afade=t=out:st={:.3}:d={:.3}:curve={}",
                        fade_out_start, fade_out, curve
                    ));
                }
            }

            a_filters.push(format!("adelay={}|{}", delay_ms, delay_ms));

            // Clip-level Inspector audio volume / float headroom attenuation in dB (apply before dynamics/limiter)
            let resolved_vol_db = clip
                .volume_db
                .or_else(|| clip.audio_processing.as_ref().map(|ap| ap.gain_db));
            if let Some(vol_db) = resolved_vol_db {
                if vol_db.abs() > 0.05 {
                    a_filters.push(format!("volume={:.1}dB", vol_db));
                }
            }

            if let Some(ref ap) = clip.audio_processing {
                if ap.high_pass_enabled == Some(true) {
                    let hp_hz = ap.high_pass_hz.unwrap_or(80.0).clamp(20.0, 500.0);
                    // Cascaded 4th-order (-24 dB/oct) Linkwitz-Riley high-pass matching Web Audio DSP preview
                    a_filters.push(format!("highpass=f={:.0},highpass=f={:.0}", hp_hz, hp_hz));
                }
                if ap.bass_gain.abs() > 0.05 {
                    a_filters.push(format!("bass=g={:.1}:f=100:t=s:w=1.0", ap.bass_gain.clamp(-15.0, 15.0)));
                }
                if ap.mid_gain.abs() > 0.05 {
                    a_filters.push(format!(
                        "equalizer=f=1000:t=q:w=1.0:g={:.1}",
                        ap.mid_gain.clamp(-15.0, 15.0)
                    ));
                }
                if ap.treble_gain.abs() > 0.05 {
                    a_filters.push(format!("treble=g={:.1}:f=8000:t=s:w=1.0", ap.treble_gain.clamp(-15.0, 15.0)));
                }
                if ap.dynamics_enabled == Some(true) {
                    let ratio = ap.compressor_ratio.unwrap_or(3.0).clamp(1.0, 20.0);
                    let ceiling_db = ap.ceiling_db.unwrap_or(-1.0).clamp(-12.0, -0.1);
                    let limit_lin = 10f32.powf(ceiling_db / 20.0).clamp(0.0625, 1.0);
                    a_filters.push(format!(
                        "acompressor=threshold=-16dB:ratio={:.2}:attack=5:release=80",
                        ratio
                    ));
                    a_filters.push(format!(
                        "alimiter=limit={:.4}:attack=2:release=40:level=disabled",
                        limit_lin
                    ));
                }
            }

            filter_chains.push(format!(
                "[{}:a]{}[{}]",
                clip.input_index, a_filters.join(","), a_delayed
            ));
            a_labels.push(format!("[{}]", a_delayed));
        }

        let a_mixed = "a_mix".to_string();
        if audio_clips.len() == 1 {
            filter_chains.push(format!("{}anull[{}]", a_labels[0], a_mixed));
        } else {
            filter_chains.push(format!(
                "{}amix=inputs={}:dropout_transition=0:normalize=0[{}]",
                a_labels.join(""),
                audio_clips.len(),
                a_mixed
            ));
        }

        if ipc_config.denoise_enabled {
            filter_chains.push(format!("[{}]afftdn=nr=12:nf=-50[a_out]", a_mixed));
        } else {
            filter_chains.push(format!("[{}]anull[a_out]", a_mixed));
        }
    }

    args.push("-filter_complex".to_string());
    args.push(filter_chains.join(";"));

    args.push("-map".to_string());
    args.push(format!("[{}]", last_v));

    args.push("-map".to_string());
    args.push(format!("[{}]", last_a));

    // Encoder parameters
    match codec {
        "h264_nvenc" => {
            args.extend([
                "-r".to_string(), format!("{:.2}", fps),
                "-fps_mode".to_string(), "cfr".to_string(),
                "-c:v".to_string(), "h264_nvenc".to_string(),
                "-gpu".to_string(), "0".to_string(),
                "-preset".to_string(), "p1".to_string(),
                "-rc".to_string(), "vbr".to_string(),
                "-cq".to_string(), "23".to_string(),
                "-b:v".to_string(), "0".to_string(),
            ]);

            if !uses_cuda_surface_out {
                // Only needed when frames are uploaded from CPU/RAM instead of zero-copy VRAM
                args.extend([
                    "-pix_fmt".to_string(), "nv12".to_string(),
                ]);
            }
        }
        "h264_qsv" => {
            args.extend([
                "-r".to_string(), format!("{:.2}", fps),
                "-fps_mode".to_string(), "cfr".to_string(),
                "-c:v".to_string(), "h264_qsv".to_string(),
                "-preset".to_string(), "medium".to_string(),
                "-global_quality".to_string(), "23".to_string(),
            ]);
            if !qsv_eligible {
                args.extend([
                    "-pix_fmt".to_string(), "nv12".to_string(),
                ]);
            }
        }
        "h264_amf" => {
            args.extend([
                "-c:v".to_string(), "h264_amf".to_string(),
                "-quality".to_string(), "balanced".to_string(),
                "-rc".to_string(), "cqp".to_string(),
                "-qp_p".to_string(), "23".to_string(),
                "-qp_i".to_string(), "23".to_string(),
                "-pix_fmt".to_string(), "nv12".to_string(),
            ]);
        }
        _ => {
            args.extend([
                "-c:v".to_string(), "libx264".to_string(),
                "-preset".to_string(), "medium".to_string(),
                "-crf".to_string(), "23".to_string(),
                "-pix_fmt".to_string(), "yuv420p".to_string(),
            ]);
        }
    }

    // Audio & container options
    args.extend([
        "-c:a".to_string(), "aac".to_string(),
        "-b:a".to_string(), "192k".to_string(),
        "-max_muxing_queue_size".to_string(), "4096".to_string(),
        "-movflags".to_string(), "+faststart".to_string(),
        "-nostats".to_string(),
        "-progress".to_string(), "pipe:1".to_string(),
    ]);

    args.push(ipc_config.output_path.clone());

    // Launch FFmpeg process with pipe:1 for real-time progress and null stdin
    let mut cmd = StdCommand::new(ffmpeg_bin);
    cmd.args(&args);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| {
        (false, format!("Failed to spawn ffmpeg ({}): {}", ffmpeg_bin.display(), e))
    })?;

    let child_pid = child.id();
    crate::engine::process_manager::register_process(child_pid, "ffmpeg export master");

    let stdout = child.stdout.take().ok_or_else(|| {
        (false, "Failed to capture ffmpeg stdout".to_string())
    })?;

    // Drain stderr concurrently on a dedicated thread to prevent Windows 64KB pipe deadlock
    let stderr_handle = child.stderr.take().map(|err_pipe| {
        std::thread::spawn(move || {
            let mut tail_lines = std::collections::VecDeque::with_capacity(120);
            let err_reader = BufReader::new(err_pipe);
            for line in err_reader.lines().map_while(Result::ok) {
                if tail_lines.len() >= 120 {
                    tail_lines.pop_front();
                }
                tail_lines.push_back(line);
            }
            tail_lines.into_iter().collect::<Vec<_>>().join("\n")
        })
    });

    let start_time = Instant::now();
    let reader = BufReader::new(stdout);

    let mut current_frame: u64 = 0;
    let mut current_fps: f32 = 0.0;
    let mut last_emit = Instant::now();

    for line in reader.lines() {
        if let Ok(l) = line {
            let trimmed = l.trim();
            if let Some(frame_str) = trimmed.strip_prefix("frame=") {
                current_frame = frame_str.trim().parse::<u64>().unwrap_or(current_frame);
            } else if let Some(fps_str) = trimmed.strip_prefix("fps=") {
                current_fps = fps_str.trim().parse::<f32>().unwrap_or(current_fps);
            } else if let Some(time_us_str) = trimmed.strip_prefix("out_time_us=") {
                if let Ok(us) = time_us_str.trim().parse::<i64>() {
                    let cur_sec = (us as f64 / 1_000_000.0).max(0.0);
                    let percentage = ((cur_sec / total_duration_secs) * 100.0).clamp(0.0, 99.0) as f32;

                    // Emit progress throttled to ~100ms
                    if last_emit.elapsed().as_millis() >= 90 {
                        last_emit = Instant::now();
                        let elapsed_sec = start_time.elapsed().as_secs_f32();
                        let eta = if percentage > 2.0 && percentage < 99.0 {
                            Some(((100.0 - percentage) / (percentage / elapsed_sec)).max(0.0))
                        } else {
                            None
                        };

                        let _ = app.emit(
                            "export-progress",
                            ExportProgress {
                                percentage,
                                current_frame,
                                fps: current_fps,
                                eta_seconds: eta,
                            },
                        );
                    }
                }
            } else if trimmed == "progress=end" {
                let _ = app.emit(
                    "export-progress",
                    ExportProgress {
                        percentage: 99.5,
                        current_frame,
                        fps: current_fps,
                        eta_seconds: Some(0.0),
                    },
                );
            }
        }
    }

    let status = child.wait().map_err(|e| {
        crate::engine::process_manager::unregister_process(child_pid);
        (false, format!("FFmpeg wait error: {}", e))
    })?;
    crate::engine::process_manager::unregister_process(child_pid);

    let stderr_out = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    if !status.success() {
        let is_hw_error = gpu_mode == GpuPipelineMode::CudaAccelerated
            || gpu_mode == GpuPipelineMode::NvdecHybrid
            || gpu_mode == GpuPipelineMode::QsvAccelerated
            || (codec != "libx264"
                && (stderr_out.contains("Device creation failed")
                    || stderr_out.contains("Cannot load nvcuda")
                    || stderr_out.contains("No NVENC capable devices")
                    || stderr_out.contains("Function not implemented")
                    || stderr_out.contains("Error while opening encoder")));

        return Err((is_hw_error, format!("FFmpeg render failed (codec: {}): {}", codec, stderr_out)));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::filtergraph::{AfftdnConfig, FilterGraph, VideoEncoder};
    use std::path::PathBuf;

    #[test]
    fn test_build_probe_args() {
        let path = PathBuf::from(r"C:\Media\sample.mp4");
        let args = build_probe_args(&path);
        assert_eq!(
            args,
            vec![
                "-v",
                "quiet",
                "-print_format",
                "json",
                "-show_format",
                "-show_streams",
                "-show_chapters",
                "-i",
                r"C:\Media\sample.mp4"
            ]
        );
    }

    #[test]
    fn test_build_preview_frame_args_with_lut() {
        let input = PathBuf::from(r"C:\Media\raw_footage.mp4");
        let output = PathBuf::from(r"C:\Media\thumb.jpg");
        let lut_path = PathBuf::from(r"C:\LUTs\teal_orange.cube");

        let graph = FilterGraph::builder()
            .add_lut3d(lut_path)
            .build();

        let config = PreviewFrameConfig::new(input, 15.5, output)
            .with_filtergraph(graph);

        let args = build_preview_frame_args(&config);
        assert_eq!(
            args,
            vec![
                "-ss",
                "15.500",
                "-i",
                r"C:\Media\raw_footage.mp4",
                "-filter_complex",
                "[0:v]lut3d=file='C\\:/LUTs/teal_orange.cube'[v_out]",
                "-map",
                "[v_out]",
                "-vframes",
                "1",
                "-q:v",
                "2",
                "-y",
                r"C:\Media\thumb.jpg"
            ]
        );
    }

    #[test]
    fn test_build_export_args_with_nvenc_and_denoise() {
        let input = ExportInput::new(r"C:\Clips\clip1.mp4").with_trim(2.0, 10.0);
        let output = PathBuf::from(r"C:\Exports\final_render.mp4");
        let lut = PathBuf::from(r"C:\LUTs\warm.cube");

        let graph = FilterGraph::builder()
            .add_lut3d(lut)
            .add_audio_denoise(Some(AfftdnConfig::default()))
            .build();

        let config = ExportConfig::new(output, VideoEncoder::H264Nvenc)
            .add_input(input)
            .with_filtergraph(graph)
            .with_quality(21)
            .with_fps(60.0);

        let args = build_export_args(&config);

        // Verify key command arguments
        assert!(args.contains(&"-y".to_string()));
        assert!(args.contains(&"-ss".to_string()));
        assert!(args.contains(&"2.000".to_string()));
        assert!(args.contains(&"-t".to_string()));
        assert!(args.contains(&"10.000".to_string()));
        assert!(args.contains(&"-filter_complex".to_string()));
        assert!(args.contains(&"-c:v".to_string()));
        assert!(args.contains(&"h264_nvenc".to_string()));
        assert!(args.contains(&"-preset".to_string()));
        assert!(args.contains(&"p4".to_string()));
        assert!(args.contains(&"-tune".to_string()));
        assert!(args.contains(&"hq".to_string()));
        assert!(args.contains(&"-cq".to_string()));
        assert!(args.contains(&"21".to_string()));
        assert!(args.contains(&"-r".to_string()));
        assert!(args.contains(&"60.00".to_string()));
        assert!(args.contains(&"-c:a".to_string()));
        assert!(args.contains(&"aac".to_string()));
        assert!(args.contains(&"+faststart".to_string()));
        assert_eq!(args.last().unwrap(), r"C:\Exports\final_render.mp4");
    }

    fn make_test_clip(rotation: Option<f32>) -> ExportClipItem {
        ExportClipItem {
            id: "c1".to_string(),
            _track_id: "t1".to_string(),
            path: "test.mp4".to_string(),
            start_sec: 0.0,
            duration_sec: 5.0,
            in_point_sec: 0.0,
            is_video: true,
            has_audio: false,
            input_index: 0,
            brightness: None,
            contrast: None,
            saturation: None,
            temperature: None,
            lut_path: None,
            volume_db: None,
            scale: Some(1.0),
            position_x: Some(0.0),
            position_y: Some(0.0),
            rotation,
            opacity: Some(1.0),
            video_fade_in_seconds: None,
            video_fade_out_seconds: None,
            keyframe_tracks: None,
            speed_profile: None,
            lens_effects: None,
            stabilization: None,
            color_grading: None,
            track_grading: None,
            audio_processing: None,
            source_width: Some(1920),
            source_height: Some(1080),
            has_effective_dims: true,
            is_adjustment_layer: false,
        }
    }

    #[test]
    fn test_inspector_180_rotation_stays_sequential_and_combines_with_metadata() {
        let clip_180 = make_test_clip(Some(180.0));
        assert_eq!(inspector_180_rotation_cw(&clip_180), Some(180));
        assert!(!has_non_180_motion_or_keyframes(&clip_180));

        let clip_neg_180 = make_test_clip(Some(-180.0));
        assert_eq!(inspector_180_rotation_cw(&clip_neg_180), Some(180));
        assert!(!has_non_180_motion_or_keyframes(&clip_neg_180));

        let clip_90 = make_test_clip(Some(90.0));
        assert_eq!(inspector_180_rotation_cw(&clip_90), None);
        assert!(has_non_180_motion_or_keyframes(&clip_90));

        let clip_45 = make_test_clip(Some(45.0));
        assert_eq!(inspector_180_rotation_cw(&clip_45), None);
        assert!(has_non_180_motion_or_keyframes(&clip_45));

        assert_eq!(metadata_rot_to_cw(0), 0);
        assert_eq!(metadata_rot_to_cw(90), 270);
        assert_eq!(metadata_rot_to_cw(180), 180);
        assert_eq!(metadata_rot_to_cw(270), 90);
        // 180° metadata + 180° Inspector cancel out to 0°
        assert_eq!((metadata_rot_to_cw(180) + inspector_180_rotation_cw(&clip_180).unwrap()) % 360, 0);
    }
}
