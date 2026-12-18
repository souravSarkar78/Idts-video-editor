//! Media metadata extraction module using ffprobe sidecar.
//!
//! Invokes ffprobe to extract stream, codec, format, framerate, and timing information
//! from video and audio containers.

use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::models::ipc::ClipMetadata;

/// Internal raw structure for deserializing ffprobe JSON stream entries
#[derive(Debug, Deserialize)]
struct FFprobeStream {
    codec_type: Option<String>,
    codec_name: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    r_frame_rate: Option<String>,
    avg_frame_rate: Option<String>,
    sample_rate: Option<String>,
    channels: Option<u16>,
    sample_fmt: Option<String>,
    bits_per_raw_sample: Option<String>,
    bits_per_sample: Option<u16>,
    duration: Option<String>,
    tags: Option<serde_json::Value>,
    side_data_list: Option<Vec<serde_json::Value>>,
}

/// Normalizes any displaymatrix/tag rotation angle (in degrees) to clockwise 0, 90, 180, or 270.
pub fn normalize_rotation_degrees(deg: f64) -> i32 {
    let rounded = deg.round() as i32;
    let snapped = ((rounded % 360) + 360) % 360;
    match snapped {
        45..=134 => 90,
        135..=224 => 180,
        225..=314 => 270,
        _ => 0,
    }
}

/// Extracts stream rotation degrees from ffprobe `side_data_list` displaymatrix or `tags.rotate`.
pub fn extract_stream_rotation(
    side_data_list: Option<&[serde_json::Value]>,
    rotate_tag: Option<&str>,
) -> i32 {
    if let Some(side_list) = side_data_list {
        for sd in side_list {
            if let Some(rot) = sd.get("rotation").and_then(|r| r.as_f64()) {
                let norm = normalize_rotation_degrees(rot);
                if norm != 0 {
                    return norm;
                }
            }
        }
    }

    if let Some(rot) = rotate_tag.and_then(|s| s.trim().parse::<f64>().ok()) {
        return normalize_rotation_degrees(rot);
    }

    0
}

/// Computes `(effective_width, effective_height, is_vertical)` accounting for 90°/270° rotation tags.
pub fn compute_effective_video_dimensions(
    raw_width: u32,
    raw_height: u32,
    rotation_degrees: i32,
) -> (u32, u32, bool) {
    let norm = ((rotation_degrees % 360) + 360) % 360;
    let (eff_w, eff_h) = if norm == 90 || norm == 270 {
        (raw_height, raw_width)
    } else {
        (raw_width, raw_height)
    };
    (eff_w, eff_h, eff_h > eff_w)
}

/// Internal raw structure for deserializing ffprobe JSON format entries
#[derive(Debug, Deserialize)]
struct FFprobeFormat {
    duration: Option<String>,
    size: Option<String>,
    tags: Option<serde_json::Value>,
}

/// Internal top-level container for ffprobe `-print_format json` output
#[derive(Debug, Deserialize)]
struct FFprobeOutput {
    streams: Option<Vec<FFprobeStream>>,
    format: Option<FFprobeFormat>,
}

/// Resolves the absolute or relative path to the bundled ffprobe executable.
pub fn find_ffprobe_executable() -> Option<PathBuf> {
    // 1. Check relative to current working directory
    let candidate_paths = [
        PathBuf::from("src-tauri/binaries/ffprobe-x86_64-pc-windows-msvc.exe"),
        PathBuf::from("binaries/ffprobe-x86_64-pc-windows-msvc.exe"),
        PathBuf::from("ffprobe-x86_64-pc-windows-msvc.exe"),
        PathBuf::from("ffprobe.exe"),
    ];

    for path in &candidate_paths {
        if path.exists() {
            return Some(path.clone());
        }
    }

    // 2. Check relative to current running executable
    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(exe_dir) = current_exe.parent() {
            let relative_candidates = [
                exe_dir.join("ffprobe.exe"),
                exe_dir.join("binaries").join("ffprobe-x86_64-pc-windows-msvc.exe"),
                exe_dir.join("ffprobe-x86_64-pc-windows-msvc.exe"),
                exe_dir.join("../src-tauri/binaries/ffprobe-x86_64-pc-windows-msvc.exe"),
            ];
            for path in &relative_candidates {
                if path.exists() {
                    return Some(path.clone());
                }
            }
        }
    }

    // 3. Fallback to system PATH `ffprobe`
    Some(PathBuf::from("ffprobe"))
}

/// Parses a fractional framerate string like "60/1" or "30000/1001" to f64.
pub fn parse_fractional_fps(fps_str: &str) -> Option<f64> {
    if fps_str.is_empty() || fps_str == "0/0" {
        return None;
    }

    if let Some((num_str, den_str)) = fps_str.split_once('/') {
        let num: f64 = num_str.trim().parse().ok()?;
        let den: f64 = den_str.trim().parse().ok()?;
        if den > 0.0 {
            Some(num / den)
        } else {
            None
        }
    } else {
        fps_str.trim().parse::<f64>().ok()
    }
}

/// Populates standardized audio stream metadata including true 32-bit float PCM detection.
pub fn populate_audio_stream_metadata(
    metadata: &mut ClipMetadata,
    codec_name: Option<&str>,
    codec_tag_string: Option<&str>,
    sample_fmt: Option<&str>,
    bits_per_raw_sample: Option<&str>,
    bits_per_sample: Option<u16>,
    sample_rate_str: Option<&str>,
    channels: Option<u16>,
) {
    if let Some(sr_str) = sample_rate_str {
        metadata.sample_rate = sr_str.trim().parse::<u32>().ok();
    }
    metadata.channels = channels;

    if let Some(cn) = codec_name {
        let trimmed = cn.trim();
        if !trimmed.is_empty() {
            metadata.audio_codec = Some(trimmed.to_string());
            if metadata.codec.is_none() {
                metadata.codec = Some(trimmed.to_string());
            }
        }
    }

    if let Some(fmt) = sample_fmt {
        let trimmed = fmt.trim();
        if !trimmed.is_empty() {
            metadata.audio_sample_format = Some(trimmed.to_string());
        }
    }

    let raw_bits = bits_per_raw_sample
        .and_then(|b| b.trim().parse::<u16>().ok())
        .filter(|&b| b > 0)
        .or_else(|| bits_per_sample.filter(|&b| b > 0));

    let codec_lower = codec_name.unwrap_or("").trim().to_ascii_lowercase();
    let tag_lower = codec_tag_string.unwrap_or("").trim().to_ascii_lowercase();
    let fmt_lower = sample_fmt.unwrap_or("").trim().to_ascii_lowercase();

    let inferred_bits = raw_bits.or_else(|| {
        if codec_lower.contains("f64") || fmt_lower.starts_with("dbl") {
            Some(64)
        } else if codec_lower.contains("f32") || codec_lower.contains("fl32") || codec_lower.contains("s32") {
            Some(32)
        } else if codec_lower.contains("s24") {
            Some(24)
        } else if codec_lower.contains("s16") {
            Some(16)
        } else {
            None
        }
    });
    metadata.audio_bit_depth = inferred_bits;

    // Distinguish uncompressed floating-point PCM (e.g. DJI Mic pcm_f32le, IEEE Float WAV tag [3][0][0][0])
    // from lossy codecs like AAC/MP3 whose decoders merely output `fltp`.
    let is_float_pcm = codec_lower.starts_with("pcm_f32")
        || codec_lower.starts_with("pcm_f64")
        || codec_lower == "fl32"
        || codec_lower == "fl64"
        || tag_lower == "[3][0][0][0]"
        || tag_lower == "0x0003"
        || (codec_lower.contains("pcm") && (fmt_lower == "flt" || fmt_lower == "fltp" || fmt_lower == "dbl"));
    metadata.is_float_audio = Some(is_float_pcm);
}

/// Probes a media file using ffprobe and extracts comprehensive container and stream metadata.
pub fn probe_media_file(file_path: &str) -> Result<ClipMetadata, String> {
    let path = Path::new(file_path);
    if !path.exists() {
        return Err(format!("File does not exist: {}", file_path));
    }

    let ffprobe_bin = find_ffprobe_executable()
        .ok_or_else(|| "Could not locate ffprobe executable".to_string())?;

    let mut cmd = Command::new(&ffprobe_bin);
    cmd.args([
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        file_path,
    ]);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    let output = cmd
        .output()
        .map_err(|e| format!("Failed to execute ffprobe: {}", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("ffprobe exited with status {}: {}", output.status, stderr));
    }

    let stdout_str = String::from_utf8_lossy(&output.stdout);
    let probe_data: FFprobeOutput = serde_json::from_str(&stdout_str)
        .map_err(|e| format!("Failed to parse ffprobe JSON output: {}", e))?;

    let mut metadata = ClipMetadata::default();

    // 1. Container-level metadata from `format`
    if let Some(format) = &probe_data.format {
        if let Some(dur_str) = &format.duration {
            if let Ok(dur) = dur_str.trim().parse::<f64>() {
                metadata.duration_seconds = dur;
            }
        }

        if let Some(size_str) = &format.size {
            if let Ok(size) = size_str.trim().parse::<u64>() {
                metadata.file_size_bytes = Some(size);
            }
        }

        if let Some(tags) = &format.tags {
            if let Some(creation_time) = tags.get("creation_time").and_then(|v| v.as_str()) {
                metadata.creation_time = Some(creation_time.to_string());
            }
        }
    }

    // 2. Stream-level metadata from `streams`
    if let Some(streams) = &probe_data.streams {
        // Find primary video stream
        let video_stream = streams.iter().find(|s| s.codec_type.as_deref() == Some("video"));
        if let Some(v) = video_stream {
            let rotate_tag = v
                .tags
                .as_ref()
                .and_then(|t| t.get("rotate"))
                .and_then(|r| r.as_str());
            let rot_deg = extract_stream_rotation(v.side_data_list.as_deref(), rotate_tag);
            metadata.rotation_degrees = Some(rot_deg);

            if let (Some(rw), Some(rh)) = (v.width, v.height) {
                let (eff_w, eff_h, is_vertical) =
                    compute_effective_video_dimensions(rw, rh, rot_deg);
                metadata.width = Some(eff_w);
                metadata.height = Some(eff_h);
                metadata.effective_width = Some(eff_w);
                metadata.effective_height = Some(eff_h);
                metadata.is_vertical = Some(is_vertical);
            } else {
                metadata.width = v.width;
                metadata.height = v.height;
            }
            metadata.codec = v.codec_name.clone();

            // Extract framerate (try r_frame_rate first, then avg_frame_rate)
            if let Some(r_fps) = &v.r_frame_rate {
                metadata.framerate = parse_fractional_fps(r_fps);
            }
            if metadata.framerate.is_none() {
                if let Some(avg_fps) = &v.avg_frame_rate {
                    metadata.framerate = parse_fractional_fps(avg_fps);
                }
            }

            // Fallback duration from stream if format duration was absent
            if metadata.duration_seconds <= 0.0 {
                if let Some(dur_str) = &v.duration {
                    if let Ok(dur) = dur_str.trim().parse::<f64>() {
                        metadata.duration_seconds = dur;
                    }
                }
            }

            // Check stream tags for creation_time if format tag was absent
            if metadata.creation_time.is_none() {
                if let Some(tags) = &v.tags {
                    if let Some(ct) = tags.get("creation_time").and_then(|t| t.as_str()) {
                        metadata.creation_time = Some(ct.to_string());
                    }
                }
            }
        }

        // Find primary audio stream
        let audio_stream = streams.iter().find(|s| s.codec_type.as_deref() == Some("audio"));
        if let Some(a) = audio_stream {
            populate_audio_stream_metadata(
                &mut metadata,
                a.codec_name.as_deref(),
                None,
                a.sample_fmt.as_deref(),
                a.bits_per_raw_sample.as_deref(),
                a.bits_per_sample,
                a.sample_rate.as_deref(),
                a.channels,
            );

            // Fallback duration from audio stream if still missing
            if metadata.duration_seconds <= 0.0 {
                if let Some(dur_str) = &a.duration {
                    if let Ok(dur) = dur_str.trim().parse::<f64>() {
                        metadata.duration_seconds = dur;
                    }
                }
            }
        }
    }

    // Probe embedded IMU telemetry (GoPro, Sony, DJI, Insta360)
    let telemetry = crate::engine::stabilize::probe_clip_telemetry(file_path);
    if telemetry.has_gyro {
        metadata.has_gyro_data = Some(true);
        metadata.gyro_format = telemetry.gyro_format;
    }

    Ok(metadata)
}

/// Probes the primary video stream's display rotation (normalized clockwise degrees: 0, 90, 180, 270).
/// Used so CUDA hardware decode (`-hwaccel_output_format cuda`) never bypasses container `rotate`/`displaymatrix`
/// tags and exports rotated phone/action-cam clips upside down or sideways.
pub fn probe_video_rotation_degrees(file_path: &str) -> i32 {
    let path = Path::new(file_path);
    if !path.exists() {
        return 0;
    }

    let ffprobe_bin = match find_ffprobe_executable() {
        Some(b) => b,
        None => return 0,
    };

    let mut cmd = Command::new(&ffprobe_bin);
    cmd.args([
        "-v",
        "quiet",
        "-select_streams",
        "v:0",
        "-print_format",
        "json",
        "-show_entries",
        "stream=tags:stream_side_data=rotation",
        file_path,
    ]);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    let output = match cmd.output() {
        Ok(o) if o.status.success() => o,
        _ => return 0,
    };

    let json_val: serde_json::Value = match serde_json::from_slice(&output.stdout) {
        Ok(v) => v,
        Err(_) => return 0,
    };

    let stream = match json_val
        .get("streams")
        .and_then(|s| s.as_array())
        .and_then(|arr| arr.first())
    {
        Some(s) => s,
        None => return 0,
    };

    let side_slice = stream
        .get("side_data_list")
        .and_then(|s| s.as_array())
        .map(|arr| arr.as_slice());
    let rot_tag = stream
        .get("tags")
        .and_then(|t| t.get("rotate"))
        .and_then(|r| r.as_str());

    extract_stream_rotation(side_slice, rot_tag)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_fractional_fps() {
        assert_eq!(parse_fractional_fps("60/1"), Some(60.0));
        assert_eq!(parse_fractional_fps("30/1"), Some(30.0));
        let ntsc = parse_fractional_fps("30000/1001").unwrap();
        assert!((ntsc - 29.970029).abs() < 0.001);
        assert_eq!(parse_fractional_fps("24/1"), Some(24.0));
        assert_eq!(parse_fractional_fps("0/0"), None);
        assert_eq!(parse_fractional_fps(""), None);
    }

    #[test]
    fn test_populate_audio_stream_metadata_float_detection() {
        let mut dji_meta = ClipMetadata::default();
        populate_audio_stream_metadata(
            &mut dji_meta,
            Some("pcm_f32le"),
            Some("[3][0][0][0]"),
            Some("flt"),
            Some("32"),
            Some(32),
            Some("48000"),
            Some(1),
        );
        assert_eq!(dji_meta.is_float_audio, Some(true));
        assert_eq!(dji_meta.audio_bit_depth, Some(32));
        assert_eq!(dji_meta.audio_codec.as_deref(), Some("pcm_f32le"));

        let mut aac_meta = ClipMetadata::default();
        populate_audio_stream_metadata(
            &mut aac_meta,
            Some("aac"),
            Some("mp4a"),
            Some("fltp"),
            None,
            None,
            Some("48000"),
            Some(2),
        );
        assert_eq!(aac_meta.is_float_audio, Some(false));
        assert_eq!(aac_meta.audio_codec.as_deref(), Some("aac"));
    }

    #[test]
    fn test_effective_vertical_dimensions_with_rotation() {
        let side_data = vec![serde_json::json!({ "rotation": -90 })];
        let rot = extract_stream_rotation(Some(&side_data), None);
        assert_eq!(rot, 270);
        let (eff_w, eff_h, is_vertical) = compute_effective_video_dimensions(1920, 1080, rot);
        assert_eq!((eff_w, eff_h, is_vertical), (1080, 1920, true));

        // Explicit rotate=90 tag swaps dimensions into vertical
        let rot_tag = extract_stream_rotation(None, Some("90"));
        assert_eq!(rot_tag, 90);
        assert_eq!(
            compute_effective_video_dimensions(3840, 2160, rot_tag),
            (2160, 3840, true)
        );

        // 180-degree inverted clip remains landscape
        assert_eq!(
            compute_effective_video_dimensions(1920, 1080, 180),
            (1920, 1080, false)
        );
    }
}
