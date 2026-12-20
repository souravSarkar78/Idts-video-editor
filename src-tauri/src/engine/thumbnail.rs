//! Video frame extraction engine for thumbnail generation and live filter preview cards.
//!
//! Extracts downscaled frame snapshots using sidecar FFmpeg into
//! `%LOCALAPPDATA%/idts-video-editor/cache/thumbs/` and returns local file paths.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Runtime};

use crate::engine::ffmpeg::find_ffmpeg_executable;
use crate::engine::probe::probe_clip_lightweight;
use crate::models::ipc::{
    FilmstripBatchReadyPayload, FilmstripClipRequest, FilmstripFrameEntry, FilmstripFrameReadyPayload,
};

static INFLIGHT_STRIP_FRAMES: OnceLock<Mutex<HashSet<(u64, i64)>>> = OnceLock::new();
static ACTIVE_FILMSTRIP_CLIPS: OnceLock<Mutex<HashSet<u64>>> = OnceLock::new();

fn get_inflight_strip_set() -> &'static Mutex<HashSet<(u64, i64)>> {
    INFLIGHT_STRIP_FRAMES.get_or_init(|| Mutex::new(HashSet::new()))
}

fn get_active_filmstrip_clips() -> &'static Mutex<HashSet<u64>> {
    ACTIVE_FILMSTRIP_CLIPS.get_or_init(|| Mutex::new(HashSet::new()))
}

const BASE64_CHARS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Fast zero-dependency base64 encoder for image payload streaming when needed.
pub fn encode_base64(data: &[u8]) -> String {
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;

        out.push(BASE64_CHARS[((triple >> 18) & 0x3F) as usize] as char);
        out.push(BASE64_CHARS[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64_CHARS[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64_CHARS[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Resolves the preview/thumbnail cache directory in LocalAppData (%LOCALAPPDATA%/idts-video-editor/cache/thumbs/).
pub fn get_preview_cache_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            return PathBuf::from(local_app_data)
                .join("idts-video-editor")
                .join("cache")
                .join("thumbs");
        }
    }

    std::env::temp_dir()
        .join("idts-video-editor")
        .join("cache")
        .join("thumbs")
}

/// Computes a deterministic hash for a media file's thumbnail path
fn compute_thumb_hash(file_path: &str, timestamp_sec: f64) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    std::hash::Hash::hash(&file_path, &mut hasher);
    std::hash::Hash::hash(&((timestamp_sec * 10.0) as i64), &mut hasher);
    if let Ok(meta) = std::fs::metadata(file_path) {
        std::hash::Hash::hash(&meta.len(), &mut hasher);
    }
    std::hash::Hasher::finish(&hasher)
}

/// Extracts a fast-seek single-frame poster thumbnail directly to disk.
///
/// Uses `ffmpeg -ss 00:00:01.000 -i <input> -vframes 1 -vf "scale=320:180:force_original_aspect_ratio=decrease" -q:v 3 -y <output_path>`.
/// Returns the local disk path without streaming raw base64 over IPC.
pub fn extract_clip_thumbnail_file(source_path: &str) -> Result<String, String> {
    let input_path = Path::new(source_path);
    if !input_path.exists() {
        return Err(format!("Source video file does not exist: {}", source_path));
    }

    let cache_dir = get_preview_cache_dir();
    let _ = std::fs::create_dir_all(&cache_dir);

    let hash_val = compute_thumb_hash(source_path, 1.0);
    let output_file = cache_dir.join(format!("thumb_{:016x}.jpg", hash_val));

    // Return cached thumbnail immediately if it already exists and is non-empty
    if output_file.exists() {
        if let Ok(meta) = std::fs::metadata(&output_file) {
            if meta.len() > 100 {
                return Ok(output_file.to_string_lossy().to_string());
            }
        }
    }

    let ffmpeg_bin = find_ffmpeg_executable()
        .ok_or_else(|| "Could not locate sidecar FFmpeg binary".to_string())?;

    let unique_id = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let temp_file = cache_dir.join(format!("thumb_{:016x}_{}.tmp.jpg", hash_val, unique_id));
    let temp_str = temp_file.to_string_lossy().to_string();

    let mut cmd = std::process::Command::new(&ffmpeg_bin);
    cmd.args([
        "-y",
        "-threads",
        "2",
        "-ss",
        "00:00:01.000",
        "-i",
        source_path,
        "-an",
        "-sn",
        "-dn",
        "-vframes",
        "1",
        "-vf",
        "scale=320:180:force_original_aspect_ratio=decrease",
        "-q:v",
        "3",
        &temp_str,
    ]);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    let output = cmd
        .output()
        .map_err(|e| format!("Failed to execute FFmpeg for thumbnail extraction: {}", e))?;

    let first_ok = output.status.success()
        && std::fs::metadata(&temp_file).map(|m| m.len() > 100).unwrap_or(false);

    if !first_ok {
        let _ = std::fs::remove_file(&temp_file);
        // If seek at 1s failed or produced empty frame (e.g. video shorter than 1s), retry at 00:00:00.000
        let mut fallback_cmd = std::process::Command::new(&ffmpeg_bin);
        fallback_cmd.args([
            "-y",
            "-threads",
            "2",
            "-ss",
            "00:00:00.000",
            "-i",
            source_path,
            "-an",
            "-sn",
            "-dn",
            "-vframes",
            "1",
            "-vf",
            "scale=320:180:force_original_aspect_ratio=decrease",
            "-q:v",
            "3",
            &temp_str,
        ]);

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            fallback_cmd.creation_flags(0x08000000);
        }

        let fb_output = fallback_cmd
            .output()
            .map_err(|e| format!("Failed to execute fallback FFmpeg thumbnail: {}", e))?;

        let fb_ok = fb_output.status.success()
            && std::fs::metadata(&temp_file).map(|m| m.len() > 100).unwrap_or(false);

        if !fb_ok {
            let _ = std::fs::remove_file(&temp_file);
            let err_msg = String::from_utf8_lossy(&fb_output.stderr);
            return Err(format!("FFmpeg thumbnail extraction failed: {}", err_msg));
        }
    }

    if let Err(_) = std::fs::rename(&temp_file, &output_file) {
        if !output_file.exists() {
            let _ = std::fs::copy(&temp_file, &output_file);
        }
        let _ = std::fs::remove_file(&temp_file);
    }

    Ok(output_file.to_string_lossy().to_string())
}

/// Legacy/Hover frame capture with base64 data URI return (used for hover scrubbing)
pub fn capture_preview_frame(source_path: String, timestamp_sec: f64) -> Result<String, String> {
    let input_path = Path::new(&source_path);
    if !input_path.exists() {
        return Err(format!("Source video file does not exist: {}", source_path));
    }

    let cache_dir = get_preview_cache_dir();
    let _ = std::fs::create_dir_all(&cache_dir);

    let hash_val = compute_thumb_hash(&source_path, timestamp_sec);
    let output_file = cache_dir.join(format!("thumb_{:016x}.jpg", hash_val));

    if output_file.exists() {
        if let Ok(cached_bytes) = std::fs::read(&output_file) {
            if !cached_bytes.is_empty() {
                let b64 = encode_base64(&cached_bytes);
                return Ok(format!("data:image/jpeg;base64,{}", b64));
            }
        }
    }

    let ffmpeg_bin = find_ffmpeg_executable()
        .ok_or_else(|| "Could not locate sidecar FFmpeg binary".to_string())?;

    let run_extract = |seek_sec: f64| -> Result<Vec<u8>, String> {
        let ss_str = format!("{:.3}", seek_sec.max(0.0));
        let mut cmd = std::process::Command::new(&ffmpeg_bin);
        cmd.args([
            "-v",
            "error",
            "-y",
            "-ss",
            &ss_str,
            "-i",
            &source_path,
            "-vframes",
            "1",
            "-vf",
            "scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2",
            "-q:v",
            "3",
            output_file.to_str().unwrap_or("current_frame.jpg"),
        ]);

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }

        let output = cmd
            .output()
            .map_err(|e| format!("Failed to execute FFmpeg for frame extraction: {}", e))?;

        if !output.status.success() {
            let err_msg = String::from_utf8_lossy(&output.stderr);
            return Err(format!("FFmpeg frame extraction failed: {}", err_msg));
        }

        let bytes = std::fs::read(&output_file)
            .map_err(|e| format!("Failed to read extracted frame file: {}", e))?;
        if bytes.is_empty() {
            return Err("FFmpeg produced empty preview frame".to_string());
        }
        Ok(bytes)
    };

    let frame_bytes = match run_extract(timestamp_sec) {
        Ok(bytes) => bytes,
        Err(_) if timestamp_sec > 0.1 => run_extract(0.0)?,
        Err(e) => return Err(e),
    };

    let b64 = encode_base64(&frame_bytes);
    Ok(format!("data:image/jpeg;base64,{}", b64))
}

/// Fast poster thumbnail extraction returning disk path or data URL
pub fn extract_clip_poster(source_path: &str) -> Option<String> {
    extract_clip_thumbnail_file(source_path).ok()
}

fn compute_file_key(file_path: &str) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    std::hash::Hash::hash(&file_path, &mut hasher);
    if let Ok(meta) = std::fs::metadata(file_path) {
        std::hash::Hash::hash(&meta.len(), &mut hasher);
    }
    std::hash::Hasher::finish(&hasher)
}

fn extract_single_filmstrip_jpeg(
    ffmpeg_bin: &Path,
    source_path: &str,
    seek_sec: f64,
    output_file: &Path,
) -> Result<String, String> {
    if output_file.exists() {
        if let Ok(meta) = std::fs::metadata(output_file) {
            if meta.len() > 100 {
                return Ok(output_file.to_string_lossy().to_string());
            }
        }
    }

    let parent_dir = output_file.parent().unwrap_or_else(|| Path::new("."));
    let unique_id = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let file_stem = output_file
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("strip");
    let temp_file = parent_dir.join(format!("{}_{}.tmp.jpg", file_stem, unique_id));
    let temp_str = temp_file.to_string_lossy().to_string();

    let run_seek = |t: f64| -> bool {
        let ss_str = format!("{:.3}", t.max(0.0));
        let mut cmd = std::process::Command::new(ffmpeg_bin);
        cmd.args([
            "-y",
            "-threads",
            "2",
            "-ss",
            &ss_str,
            "-i",
            source_path,
            "-an",
            "-sn",
            "-dn",
            "-vframes",
            "1",
            "-vf",
            "scale=180:-2:force_original_aspect_ratio=decrease",
            "-q:v",
            "4",
            &temp_str,
        ]);

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }

        cmd.output()
            .map(|o| {
                o.status.success()
                    && std::fs::metadata(&temp_file)
                        .map(|m| m.len() > 100)
                        .unwrap_or(false)
            })
            .unwrap_or(false)
    };

    let ok = if run_seek(seek_sec) {
        true
    } else {
        let _ = std::fs::remove_file(&temp_file);
        seek_sec > 0.5 && run_seek((seek_sec - 0.5).max(0.0))
    };

    if !ok {
        let _ = std::fs::remove_file(&temp_file);
        return Err(format!("Failed extracting frame at {:.2}s", seek_sec));
    }

    if std::fs::rename(&temp_file, output_file).is_err() {
        if !output_file.exists() {
            let _ = std::fs::copy(&temp_file, output_file);
        }
        let _ = std::fs::remove_file(&temp_file);
    }

    Ok(output_file.to_string_lossy().to_string())
}

/// Extracts a batch of timeline filmstrip frames using fast FFmpeg keyframe input seeking,
/// caches JPEGs to disk, and emits `filmstrip-frame-ready` progressively as each frame completes.
pub fn extract_filmstrip_frames<R: Runtime>(
    app: &AppHandle<R>,
    source_path: String,
    timestamps_sec: Vec<f64>,
) -> Result<Vec<FilmstripFrameEntry>, String> {
    let input_path = Path::new(&source_path);
    if !input_path.exists() {
        return Err(format!("Source video file does not exist: {}", source_path));
    }

    let ffmpeg_bin = find_ffmpeg_executable()
        .ok_or_else(|| "Could not locate sidecar FFmpeg binary".to_string())?;

    let cache_dir = get_preview_cache_dir();
    let _ = std::fs::create_dir_all(&cache_dir);
    let file_hash = compute_file_key(&source_path);

    let mut cached_results: Vec<FilmstripFrameEntry> = Vec::new();
    let mut pending_jobs: Vec<(i64, f64, PathBuf)> = Vec::new();
    let mut seen_tenths: HashSet<i64> = HashSet::new();

    for raw_ts in timestamps_sec.into_iter().take(32) {
        if !raw_ts.is_finite() {
            continue;
        }
        let clamped = raw_ts.max(0.0);
        let tenths = (clamped * 10.0).round() as i64;
        if !seen_tenths.insert(tenths) {
            continue;
        }
        let quantized_sec = tenths as f64 / 10.0;
        let out_file = cache_dir.join(format!("strip_{:016x}_{}.jpg", file_hash, tenths));

        if out_file.exists() {
            if let Ok(meta) = std::fs::metadata(&out_file) {
                if meta.len() > 100 {
                    cached_results.push(FilmstripFrameEntry {
                        timestamp_sec: quantized_sec,
                        image_path: out_file.to_string_lossy().to_string(),
                    });
                    continue;
                }
            }
        }

        if let Ok(mut inflight) = get_inflight_strip_set().lock() {
            if !inflight.insert((file_hash, tenths)) {
                continue;
            }
        }
        pending_jobs.push((tenths, quantized_sec, out_file));
    }

    if pending_jobs.is_empty() {
        return Ok(cached_results);
    }

    let next_idx = AtomicUsize::new(0);
    let extracted_mutex: Mutex<Vec<FilmstripFrameEntry>> = Mutex::new(cached_results);
    let worker_count = pending_jobs.len().min(3);

    std::thread::scope(|scope| {
        for _ in 0..worker_count {
            let jobs = &pending_jobs;
            let idx_ref = &next_idx;
            let res_ref = &extracted_mutex;
            let ffmpeg_ref = &ffmpeg_bin;
            let src_ref = &source_path;
            scope.spawn(move || loop {
                let idx = idx_ref.fetch_add(1, Ordering::Relaxed);
                if idx >= jobs.len() {
                    break;
                }
                let (tenths, quantized_sec, ref out_file) = jobs[idx];
                let res = extract_single_filmstrip_jpeg(
                    ffmpeg_ref,
                    src_ref,
                    quantized_sec,
                    out_file,
                );

                if let Ok(mut inflight) = get_inflight_strip_set().lock() {
                    inflight.remove(&(file_hash, tenths));
                }

                if let Ok(image_path) = res {
                    let payload = FilmstripFrameReadyPayload {
                        file_path: src_ref.clone(),
                        timestamp_sec: quantized_sec,
                        image_path: image_path.clone(),
                    };
                    let _ = app.emit("filmstrip-frame-ready", &payload);

                    if let Ok(mut guard) = res_ref.lock() {
                        guard.push(FilmstripFrameEntry {
                            timestamp_sec: quantized_sec,
                            image_path,
                        });
                    }
                }
            });
        }
    });

    let mut out = extracted_mutex
        .into_inner()
        .unwrap_or_else(|e| e.into_inner());
    out.sort_by(|a, b| {
        a.timestamp_sec
            .partial_cmp(&b.timestamp_sec)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    Ok(out)
}

/// Resolves `%TEMP%/idts-video-editor/filmstrip-frames/{file_hash}` for reusable 5-second low-res frames.
pub fn get_temp_filmstrip_root_dir() -> PathBuf {
    std::env::temp_dir()
        .join("idts-video-editor")
        .join("filmstrip-frames")
}

pub fn get_clip_temp_filmstrip_dir(file_hash: u64) -> PathBuf {
    get_temp_filmstrip_root_dir().join(format!("{:016x}", file_hash))
}

fn is_pure_audio_file(path: &str) -> bool {
    let lower = path.to_lowercase();
    lower.ends_with(".wav")
        || lower.ends_with(".mp3")
        || lower.ends_with(".aac")
        || lower.ends_with(".flac")
        || lower.ends_with(".m4a")
        || lower.ends_with(".ogg")
}

/// Parses `f_000015.jpg` -> `Some(15)` while ignoring staging/sentinel files.
pub fn parse_5s_frame_filename(name: &str) -> Option<u64> {
    let rest = name.strip_prefix("f_")?;
    let digits = rest.strip_suffix(".jpg")?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<u64>().ok()
}

/// Computes 60-second chunk boundaries (`0, 60, 120, ...`) covering `duration_sec`.
pub fn compute_60s_chunk_starts(duration_sec: f64) -> Vec<u64> {
    let dur = if duration_sec.is_finite() && duration_sec > 0.0 {
        duration_sec
    } else {
        5.0
    };
    let max_sec = dur.ceil() as u64;
    let mut chunks = Vec::new();
    let mut start = 0u64;
    while start == 0 || start < max_sec {
        chunks.push(start);
        start = start.saturating_add(60);
    }
    chunks
}

/// Reads the covered duration (in seconds) stored in `.complete_5s`.
/// Legacy `"ok"` sentinels return `None` so incomplete caches self-heal automatically.
fn read_complete_5s_duration(clip_dir: &Path) -> Option<f64> {
    let text = std::fs::read_to_string(clip_dir.join(".complete_5s")).ok()?;
    let val = text.trim().parse::<f64>().ok()?;
    if val.is_finite() && val > 0.0 {
        Some(val)
    } else {
        None
    }
}

/// Checks whether a 60-second chunk has all expected 5-second frames on disk.
/// Checking both the chunk start and the +5s frame prevents Pass 1 anchor frames
/// from marking an unfinished chunk as complete.
fn is_chunk_5s_complete(clip_dir: &Path, chunk_start: u64, duration_sec: f64) -> bool {
    let first_frame = clip_dir.join(format!("f_{:06}.jpg", chunk_start));
    if !first_frame.exists() {
        return false;
    }
    let second_sec = chunk_start + 5;
    if (second_sec as f64) + 1.0 < duration_sec {
        let second_frame = clip_dir.join(format!("f_{:06}.jpg", second_sec));
        if !second_frame.exists() {
            return false;
        }
    }
    true
}

/// Checks whether the 5-second filmstrip cache covers `expected_dur`.
fn is_5s_cache_complete(
    clip_dir: &Path,
    expected_dur: f64,
    existing_frames: &[FilmstripFrameEntry],
) -> bool {
    if existing_frames.is_empty() {
        return false;
    }
    let Some(done_dur) = read_complete_5s_duration(clip_dir) else {
        return false;
    };
    if expected_dur > 0.0 && done_dur + 1.0 < expected_dur {
        return false;
    }
    let check_dur = expected_dur.max(done_dur);
    for chunk_start in compute_60s_chunk_starts(check_dur) {
        if !is_chunk_5s_complete(clip_dir, chunk_start, check_dur) {
            return false;
        }
    }
    true
}

/// Fast single-frame anchor extraction for Pass 1 coarse overview (1 frame per 60s chunk).
fn extract_anchor_5s_frame(
    ffmpeg_bin: &Path,
    source_path: &str,
    clip_dir: &Path,
    timestamp_sec: u64,
) -> Option<FilmstripFrameEntry> {
    let final_file = clip_dir.join(format!("f_{:06}.jpg", timestamp_sec));
    if final_file.exists()
        && std::fs::metadata(&final_file)
            .map(|m| m.len() > 100)
            .unwrap_or(false)
    {
        return Some(FilmstripFrameEntry {
            timestamp_sec: timestamp_sec as f64,
            image_path: final_file.to_string_lossy().to_string(),
        });
    }

    let unique_id = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let temp_file = clip_dir.join(format!("_anchor_{}_{}.tmp.jpg", timestamp_sec, unique_id));
    let temp_str = temp_file.to_string_lossy().to_string();
    let ss_str = format!("{}", timestamp_sec);

    let mut cmd = std::process::Command::new(ffmpeg_bin);
    cmd.args([
        "-y",
        "-threads",
        "2",
        "-ss",
        &ss_str,
        "-i",
        source_path,
        "-an",
        "-sn",
        "-dn",
        "-vframes",
        "1",
        "-vf",
        "scale=144:-2:force_original_aspect_ratio=decrease",
        "-q:v",
        "7",
        &temp_str,
    ]);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000 | 0x00004000);
    }

    let ok = cmd
        .output()
        .map(|o| {
            o.status.success()
                && std::fs::metadata(&temp_file)
                    .map(|m| m.len() > 100)
                    .unwrap_or(false)
        })
        .unwrap_or(false);

    if !ok {
        let _ = std::fs::remove_file(&temp_file);
        return None;
    }

    if std::fs::rename(&temp_file, &final_file).is_err() {
        if !final_file.exists() {
            let _ = std::fs::copy(&temp_file, &final_file);
        }
        let _ = std::fs::remove_file(&temp_file);
    }

    if final_file.exists() {
        Some(FilmstripFrameEntry {
            timestamp_sec: timestamp_sec as f64,
            image_path: final_file.to_string_lossy().to_string(),
        })
    } else {
        None
    }
}

fn load_cached_5s_frames(clip_dir: &Path) -> Vec<FilmstripFrameEntry> {
    let mut entries = Vec::new();
    let Ok(read_dir) = std::fs::read_dir(clip_dir) else {
        return entries;
    };
    for item in read_dir.flatten() {
        let path = item.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if let Some(sec) = parse_5s_frame_filename(name) {
            if let Ok(meta) = item.metadata() {
                if meta.len() > 100 {
                    entries.push(FilmstripFrameEntry {
                        timestamp_sec: sec as f64,
                        image_path: path.to_string_lossy().to_string(),
                    });
                }
            }
        }
    }
    entries.sort_by(|a, b| {
        a.timestamp_sec
            .partial_cmp(&b.timestamp_sec)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    entries
}

fn run_chunk_5s_extraction(
    ffmpeg_bin: &Path,
    source_path: &str,
    clip_dir: &Path,
    chunk_start_sec: u64,
    use_keyframe_skip: bool,
) -> Vec<FilmstripFrameEntry> {
    let unique_id = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let stage_dir = clip_dir.join(format!("_stage_{}_{}", chunk_start_sec, unique_id));
    if std::fs::create_dir_all(&stage_dir).is_err() {
        return Vec::new();
    }

    let pattern = stage_dir.join("c_%04d.jpg");
    let pattern_str = pattern.to_string_lossy().to_string();
    let ss_str = format!("{}", chunk_start_sec);

    let mut args: Vec<String> = vec!["-y".to_string(), "-threads".to_string(), "2".to_string()];
    if use_keyframe_skip {
        args.extend(["-skip_frame".to_string(), "nokey".to_string()]);
    }
    args.extend([
        "-ss".to_string(),
        ss_str,
        "-t".to_string(),
        "60".to_string(),
        "-i".to_string(),
        source_path.to_string(),
        "-an".to_string(),
        "-sn".to_string(),
        "-dn".to_string(),
        "-vf".to_string(),
        "fps=1/5:start_time=0,scale=144:-2:force_original_aspect_ratio=decrease".to_string(),
        "-q:v".to_string(),
        "7".to_string(),
        "-start_number".to_string(),
        "0".to_string(),
        pattern_str,
    ]);

    let mut cmd = std::process::Command::new(ffmpeg_bin);
    cmd.args(&args);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW (0x08000000) | BELOW_NORMAL_PRIORITY_CLASS (0x00004000)
        cmd.creation_flags(0x08000000 | 0x00004000);
    }

    let status_ok = cmd.output().map(|o| o.status.success()).unwrap_or(false);
    let mut created = Vec::new();

    if status_ok {
        // Rename up to 12 frames (0, 5, ..., 55 within this 60s window) atomically
        for idx in 0u64..12u64 {
            let staged = stage_dir.join(format!("c_{:04}.jpg", idx));
            if !staged.exists() {
                continue;
            }
            let valid_len = std::fs::metadata(&staged).map(|m| m.len() > 100).unwrap_or(false);
            if !valid_len {
                continue;
            }
            let abs_sec = chunk_start_sec + idx * 5;
            let final_file = clip_dir.join(format!("f_{:06}.jpg", abs_sec));
            let already_exists = final_file.exists()
                && std::fs::metadata(&final_file)
                    .map(|m| m.len() > 100)
                    .unwrap_or(false);
            if !already_exists && std::fs::rename(&staged, &final_file).is_err() {
                if !final_file.exists() {
                    let _ = std::fs::copy(&staged, &final_file);
                }
            }
            if final_file.exists() {
                created.push(FilmstripFrameEntry {
                    timestamp_sec: abs_sec as f64,
                    image_path: final_file.to_string_lossy().to_string(),
                });
            }
        }
    }

    let _ = std::fs::remove_dir_all(&stage_dir);
    created
}

/// Cache-first multiprocessing 5-second filmstrip pipeline:
/// 1. Checks `%TEMP%/idts-video-editor/filmstrip-frames/{hash}` first and returns all existing mini frames immediately.
/// 2. Spawns background multiprocessing FFmpeg workers (non-blocking) for any missing clips/chunks,
///    emitting `filmstrip-batch-ready` as each chunk finishes.
pub fn ensure_project_filmstrips<R: Runtime>(
    app: &AppHandle<R>,
    clips: Vec<FilmstripClipRequest>,
) -> Result<Vec<FilmstripBatchReadyPayload>, String> {
    let mut immediate_batches: Vec<FilmstripBatchReadyPayload> = Vec::new();
    let mut clips_to_generate: Vec<(String, u64, f64, PathBuf)> = Vec::new();
    let mut seen_paths: HashSet<String> = HashSet::new();

    for req in clips {
        let trimmed = req.file_path.trim().to_string();
        if trimmed.is_empty() || is_pure_audio_file(&trimmed) || !seen_paths.insert(trimmed.clone()) {
            continue;
        }
        let path_obj = Path::new(&trimmed);
        if !path_obj.exists() {
            continue;
        }

        let file_hash = compute_file_key(&trimmed);
        let clip_dir = get_clip_temp_filmstrip_dir(file_hash);
        let _ = std::fs::create_dir_all(&clip_dir);

        let existing_frames = load_cached_5s_frames(&clip_dir);
        let req_dur = req.duration_seconds.unwrap_or(0.0);
        let is_complete = is_5s_cache_complete(&clip_dir, req_dur, &existing_frames);

        if !existing_frames.is_empty() {
            let payload = FilmstripBatchReadyPayload {
                file_path: trimmed.clone(),
                frames: existing_frames,
                is_complete,
            };
            let _ = app.emit("filmstrip-batch-ready", &payload);
            immediate_batches.push(payload);
        }

        if is_complete {
            continue;
        }

        if let Ok(mut active) = get_active_filmstrip_clips().lock() {
            if !active.insert(file_hash) {
                continue;
            }
        }

        clips_to_generate.push((
            trimmed,
            file_hash,
            req_dur,
            clip_dir,
        ));
    }

    if clips_to_generate.is_empty() {
        return Ok(immediate_batches);
    }

    let app_clone = app.clone();
    std::thread::spawn(move || {
        let Some(ffmpeg_bin) = find_ffmpeg_executable() else {
            if let Ok(mut active) = get_active_filmstrip_clips().lock() {
                for (_, h, _, _) in &clips_to_generate {
                    active.remove(h);
                }
            }
            return;
        };

        struct AnchorJob {
            file_path: String,
            clip_dir: PathBuf,
            timestamp_sec: u64,
        }

        struct ChunkJob {
            file_path: String,
            file_hash: u64,
            clip_dir: PathBuf,
            chunk_start: u64,
            total_dur: f64,
        }

        let mut anchor_jobs: Vec<AnchorJob> = Vec::new();
        let mut all_jobs: Vec<ChunkJob> = Vec::new();
        let mut remaining_chunks_per_clip: HashMap<u64, usize> = HashMap::new();

        for (file_path, file_hash, req_dur, clip_dir) in &clips_to_generate {
            let probed_dur = probe_clip_lightweight(file_path)
                .map(|m| m.duration_seconds)
                .unwrap_or(0.0);
            let dur = if probed_dur > 0.0 {
                probed_dur.max(*req_dur)
            } else if *req_dur > 0.0 {
                *req_dur
            } else {
                30.0
            };

            let chunk_starts = compute_60s_chunk_starts(dur);
            let mut missing_chunks = 0usize;

            for chunk_start in chunk_starts {
                if is_chunk_5s_complete(clip_dir, chunk_start, dur) {
                    continue;
                }
                let anchor_file = clip_dir.join(format!("f_{:06}.jpg", chunk_start));
                if !anchor_file.exists() {
                    anchor_jobs.push(AnchorJob {
                        file_path: file_path.clone(),
                        clip_dir: clip_dir.clone(),
                        timestamp_sec: chunk_start,
                    });
                }
                missing_chunks += 1;
                all_jobs.push(ChunkJob {
                    file_path: file_path.clone(),
                    file_hash: *file_hash,
                    clip_dir: clip_dir.clone(),
                    chunk_start,
                    total_dur: dur,
                });
            }

            if missing_chunks == 0 {
                let _ = std::fs::write(clip_dir.join(".complete_5s"), format!("{:.2}", dur));
                let final_frames = load_cached_5s_frames(clip_dir);
                let _ = app_clone.emit(
                    "filmstrip-batch-ready",
                    &FilmstripBatchReadyPayload {
                        file_path: file_path.clone(),
                        frames: final_frames,
                        is_complete: true,
                    },
                );
                if let Ok(mut active) = get_active_filmstrip_clips().lock() {
                    active.remove(file_hash);
                }
            } else {
                remaining_chunks_per_clip.insert(*file_hash, missing_chunks);
            }
        }

        if all_jobs.is_empty() {
            return;
        }

        // Multiprocessing worker pool: capped between 2 and 4 concurrent FFmpeg processes
        let cpu_count = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4);
        let worker_count = (cpu_count / 2).clamp(2, 4);

        // Pass 1: Fast-seek 1 anchor frame per 60s chunk across the whole clip so zoomed-out tracks populate in ~1-2s
        if !anchor_jobs.is_empty() {
            let anchor_workers = anchor_jobs.len().min(worker_count);
            let next_anchor_idx = AtomicUsize::new(0);
            std::thread::scope(|scope| {
                for _ in 0..anchor_workers {
                    let jobs_ref = &anchor_jobs;
                    let idx_ref = &next_anchor_idx;
                    let ffmpeg_ref = &ffmpeg_bin;
                    let app_ref = &app_clone;
                    scope.spawn(move || loop {
                        let idx = idx_ref.fetch_add(1, Ordering::Relaxed);
                        if idx >= jobs_ref.len() {
                            break;
                        }
                        let job = &jobs_ref[idx];
                        if let Some(entry) = extract_anchor_5s_frame(
                            ffmpeg_ref,
                            &job.file_path,
                            &job.clip_dir,
                            job.timestamp_sec,
                        ) {
                            let _ = app_ref.emit(
                                "filmstrip-frame-ready",
                                &FilmstripFrameReadyPayload {
                                    file_path: job.file_path.clone(),
                                    timestamp_sec: entry.timestamp_sec,
                                    image_path: entry.image_path,
                                },
                            );
                        }
                    });
                }
            });
        }

        // Pass 2: Extract full 5-second filmstrip chunks progressively
        let chunk_workers = all_jobs.len().min(worker_count);
        let next_job_idx = AtomicUsize::new(0);
        let completion_lock = Mutex::new(remaining_chunks_per_clip);

        std::thread::scope(|scope| {
            for _ in 0..chunk_workers {
                let jobs_ref = &all_jobs;
                let idx_ref = &next_job_idx;
                let comp_ref = &completion_lock;
                let ffmpeg_ref = &ffmpeg_bin;
                let app_ref = &app_clone;
                scope.spawn(move || loop {
                    let idx = idx_ref.fetch_add(1, Ordering::Relaxed);
                    if idx >= jobs_ref.len() {
                        break;
                    }
                    let job = &jobs_ref[idx];

                    let mut chunk_frames = run_chunk_5s_extraction(
                        ffmpeg_ref,
                        &job.file_path,
                        &job.clip_dir,
                        job.chunk_start,
                        true,
                    );
                    if chunk_frames.is_empty() {
                        chunk_frames = run_chunk_5s_extraction(
                            ffmpeg_ref,
                            &job.file_path,
                            &job.clip_dir,
                            job.chunk_start,
                            false,
                        );
                    }

                    let mut clip_finished = false;
                    if let Ok(mut map) = comp_ref.lock() {
                        if let Some(left) = map.get_mut(&job.file_hash) {
                            *left = left.saturating_sub(1);
                            if *left == 0 {
                                clip_finished = true;
                            }
                        }
                    }

                    if clip_finished {
                        let _ = std::fs::write(
                            job.clip_dir.join(".complete_5s"),
                            format!("{:.2}", job.total_dur),
                        );
                        if let Ok(mut active) = get_active_filmstrip_clips().lock() {
                            active.remove(&job.file_hash);
                        }
                    }

                    if !chunk_frames.is_empty() || clip_finished {
                        let _ = app_ref.emit(
                            "filmstrip-batch-ready",
                            &FilmstripBatchReadyPayload {
                                file_path: job.file_path.clone(),
                                frames: chunk_frames,
                                is_complete: clip_finished,
                            },
                        );
                    }
                });
            }
        });
    });

    Ok(immediate_batches)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_5s_frame_filename() {
        assert_eq!(parse_5s_frame_filename("f_000000.jpg"), Some(0));
        assert_eq!(parse_5s_frame_filename("f_000015.jpg"), Some(15));
        assert_eq!(parse_5s_frame_filename("f_001235.jpg"), Some(1235));
        assert_eq!(parse_5s_frame_filename(".complete_5s"), None);
        assert_eq!(parse_5s_frame_filename("c_0001.jpg"), None);
        assert_eq!(parse_5s_frame_filename("f_abc.jpg"), None);
    }

    #[test]
    fn test_compute_60s_chunk_starts() {
        assert_eq!(compute_60s_chunk_starts(5.0), vec![0]);
        assert_eq!(compute_60s_chunk_starts(60.0), vec![0]);
        assert_eq!(compute_60s_chunk_starts(135.0), vec![0, 60, 120]);
    }

    #[test]
    fn test_cache_completeness_self_heals_legacy_and_partial_sentinels() {
        let uniq = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("idts_thumb_test_{}", uniq));
        std::fs::create_dir_all(&dir).unwrap();

        let dummy_frames = vec![FilmstripFrameEntry {
            timestamp_sec: 0.0,
            image_path: dir.join("f_000000.jpg").to_string_lossy().to_string(),
        }];
        std::fs::write(dir.join("f_000000.jpg"), vec![1u8; 256]).unwrap();
        std::fs::write(dir.join("f_000005.jpg"), vec![1u8; 256]).unwrap();

        // Legacy "ok" sentinel must be treated as incomplete so missing chunks regenerate
        std::fs::write(dir.join(".complete_5s"), b"ok").unwrap();
        assert!(!is_5s_cache_complete(&dir, 120.0, &dummy_frames));

        // Duration sentinel shorter than requested duration must also be treated as incomplete
        std::fs::write(dir.join(".complete_5s"), b"10.00").unwrap();
        assert!(!is_5s_cache_complete(&dir, 120.0, &dummy_frames));

        // Pass 1 anchor frame at 60s without +5s frame does not mark chunk 60 complete
        std::fs::write(dir.join("f_000060.jpg"), vec![1u8; 256]).unwrap();
        assert!(!is_chunk_5s_complete(&dir, 60, 120.0));
        std::fs::write(dir.join(".complete_5s"), b"120.00").unwrap();
        assert!(!is_5s_cache_complete(&dir, 120.0, &dummy_frames));

        // Once chunk 60 has +5s frame too, cache is complete
        std::fs::write(dir.join("f_000065.jpg"), vec![1u8; 256]).unwrap();
        assert!(is_chunk_5s_complete(&dir, 60, 120.0));
        assert!(is_5s_cache_complete(&dir, 120.0, &dummy_frames));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
