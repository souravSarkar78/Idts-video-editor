//! Antigravity Desktop Video Editor Library
//!
//! Entry point for Tauri 2.0 desktop application backend.

pub mod commands;
pub mod engine;
pub mod models;
pub mod sync;

use commands::*;

use std::path::Path;
use engine::audio::get_waveform_data;
use engine::ffmpeg::execute_export;
use models::ipc::{ClipMetadata, ExportConfig, SyncPreset, SyncRequest, SyncResult, TrackSyncOffset};
use models::project::ProjectData;
use models::settings::AppPreferences;
use sync::audio_correlate::sync_by_audio;
use sync::{parse_camera_filename, sync_active_timeline_tracks, sync_tracks_by_filename, ParsedTimestamp};

/// Supported media extensions for video and audio import
const SUPPORTED_EXTENSIONS: &[&str] = &[
    "mp4", "mov", "mkv", "avi", "webm", "m4v",
    "wav", "mp3", "aac", "m4a", "flac", "ogg",
];

/// Helper to recursively collect supported media files in a directory
fn scan_folder_recursive(dir: &Path, media_files: &mut Vec<String>) {
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                scan_folder_recursive(&path, media_files);
            } else if path.is_file() {
                if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                    let ext_lower = ext.to_lowercase();
                    if SUPPORTED_EXTENSIONS.contains(&ext_lower.as_str()) {
                        media_files.push(path.to_string_lossy().to_string());
                    }
                }
            }
        }
    }
}

/// Prompts native Windows file picker supporting standard video and audio formats
#[tauri::command]
async fn open_file_dialog() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            let ps_script = r#"
                [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
                Add-Type -AssemblyName System.Windows.Forms
                $d = New-Object System.Windows.Forms.OpenFileDialog
                $d.Multiselect = $true
                $d.Filter = "Media Files (*.mp4;*.mov;*.mkv;*.avi;*.webm;*.m4v;*.wav;*.mp3;*.aac;*.m4a;*.flac;*.ogg)|*.mp4;*.mov;*.mkv;*.avi;*.webm;*.m4v;*.wav;*.mp3;*.aac;*.m4a;*.flac;*.ogg|All Files (*.*)|*.*"
                if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
                    $d.FileNames | ForEach-Object { Write-Output $_ }
                }
            "#;

            let output = std::process::Command::new("powershell")
                .args(["-Sta", "-NoProfile", "-NonInteractive", "-Command", ps_script])
                .creation_flags(0x08000000) // CREATE_NO_WINDOW
                .output()
                .map_err(|e| format!("Failed to launch file picker dialog: {}", e))?;

            let out_str = String::from_utf8_lossy(&output.stdout);
            let files: Vec<String> = out_str
                .lines()
                .map(|l| l.trim().trim_start_matches('\u{feff}').to_string())
                .filter(|l| !l.is_empty())
                .collect();

            Ok(files)
        }

        #[cfg(not(target_os = "windows"))]
        {
            Ok(Vec::new())
        }
    })
    .await
    .map_err(|e| format!("File dialog task failed: {}", e))?
}

/// Prompts native Windows folder picker and reads all supported video/audio files recursively
#[tauri::command]
async fn open_folder_dialog() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            let ps_script = r#"
                [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
                Add-Type -AssemblyName System.Windows.Forms
                $d = New-Object System.Windows.Forms.FolderBrowserDialog
                $d.Description = "Select Folder to Import Media"
                $d.ShowNewFolderButton = $false
                if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
                    Write-Output $d.SelectedPath
                }
            "#;

            let output = std::process::Command::new("powershell")
                .args(["-Sta", "-NoProfile", "-NonInteractive", "-Command", ps_script])
                .creation_flags(0x08000000) // CREATE_NO_WINDOW
                .output()
                .map_err(|e| format!("Failed to launch folder picker dialog: {}", e))?;

            let folder_path = String::from_utf8_lossy(&output.stdout)
                .trim()
                .trim_start_matches('\u{feff}')
                .to_string();
            if folder_path.is_empty() {
                return Ok(Vec::new());
            }

            let mut media_files = Vec::new();
            scan_folder_recursive(Path::new(&folder_path), &mut media_files);
            media_files.sort();
            Ok(media_files)
        }

        #[cfg(not(target_os = "windows"))]
        {
            Ok(Vec::new())
        }
    })
    .await
    .map_err(|e| format!("Folder dialog task failed: {}", e))?
}

/// Reveals an exported file or its parent folder in the native OS file manager
#[tauri::command]
fn reveal_in_explorer(path: String) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Export path is empty".to_string());
    }
    let target = Path::new(trimmed);

    #[cfg(target_os = "windows")]
    {
        if target.exists() && target.is_file() {
            let win_path = target.to_string_lossy().replace('/', "\\");
            std::process::Command::new("explorer")
                .args(["/select,", &win_path])
                .spawn()
                .map_err(|e| format!("Failed to open Explorer: {}", e))?;
            return Ok(());
        }
        let dir = if target.is_dir() {
            target.to_path_buf()
        } else if let Some(parent) = target.parent() {
            parent.to_path_buf()
        } else {
            return Err("Export folder path does not exist".to_string());
        };
        if !dir.exists() {
            return Err(format!("Folder does not exist: {}", dir.display()));
        }
        let win_dir = dir.to_string_lossy().replace('/', "\\");
        std::process::Command::new("explorer")
            .arg(win_dir)
            .spawn()
            .map_err(|e| format!("Failed to open Explorer folder: {}", e))?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        if target.exists() && target.is_file() {
            std::process::Command::new("open")
                .args(["-R", trimmed])
                .spawn()
                .map_err(|e| format!("Failed to open Finder: {}", e))?;
        } else {
            let dir = if target.is_dir() { target } else { target.parent().unwrap_or(target) };
            std::process::Command::new("open")
                .arg(dir)
                .spawn()
                .map_err(|e| format!("Failed to open Finder: {}", e))?;
        }
        return Ok(());
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let dir = if target.is_dir() { target } else { target.parent().unwrap_or(target) };
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| format!("Failed to open file manager: {}", e))?;
        Ok(())
    }
}

/// Prompts native Windows save file picker for video export destination
#[tauri::command]
fn save_file_dialog(default_path: Option<String>) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let (initial_dir, file_name) = match default_path {
            Some(ref p) if !p.trim().is_empty() => {
                let path = Path::new(p);
                let dir = path.parent().map(|d| d.to_string_lossy().to_string()).unwrap_or_default();
                let file = path.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_else(|| "Master_Render.mp4".to_string());
                (dir, file)
            }
            _ => (String::new(), "Master_Render.mp4".to_string()),
        };

        let initial_dir_escaped = initial_dir.replace('"', "`\"");
        let file_name_escaped = file_name.replace('"', "`\"");

        let ps_script = format!(
            r#"
            Add-Type -AssemblyName System.Windows.Forms
            $d = New-Object System.Windows.Forms.SaveFileDialog
            $d.Title = "Select Export Video Destination"
            $d.Filter = "MP4 Video (*.mp4)|*.mp4|QuickTime Movie (*.mov)|*.mov|MKV Video (*.mkv)|*.mkv|All Files (*.*)|*.*"
            $d.DefaultExt = "mp4"
            $d.AddExtension = $true
            if ("{dir}" -ne "") {{ $d.InitialDirectory = "{dir}" }}
            $d.FileName = "{name}"
            if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {{
                Write-Output $d.FileName
            }}
            "#,
            dir = initial_dir_escaped,
            name = file_name_escaped
        );

        let output = std::process::Command::new("powershell")
            .args(["-Sta", "-NoProfile", "-NonInteractive", "-Command", &ps_script])
            .creation_flags(0x08000000) // CREATE_NO_WINDOW
            .output()
            .map_err(|e| format!("Failed to launch save file dialog: {}", e))?;

        let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if path.is_empty() {
            Ok(None)
        } else {
            Ok(Some(path))
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

/// Prompts native file picker for a 3D LUT (.cube) file
#[tauri::command]
fn open_lut_dialog() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let ps_script = r#"
            Add-Type -AssemblyName System.Windows.Forms
            $d = New-Object System.Windows.Forms.OpenFileDialog
            $d.Title = "Select 3D LUT File"
            $d.Filter = "3D LUT Files (*.cube)|*.cube|All Files (*.*)|*.*"
            $d.Multiselect = $false
            if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
                Write-Output $d.FileName
            }
        "#;

        let output = std::process::Command::new("powershell")
            .args(["-Sta", "-NoProfile", "-NonInteractive", "-Command", ps_script])
            .creation_flags(0x08000000)
            .output()
            .map_err(|e| format!("Failed to launch LUT picker dialog: {}", e))?;

        let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if path.is_empty() {
            Ok(None)
        } else {
            Ok(Some(path))
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

/// Extracts a 16:9 downscaled preview frame at timestamp_sec and returns base64 data URI
#[tauri::command]
async fn capture_preview_frame(source_path: String, timestamp_sec: f64) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::engine::thumbnail::capture_preview_frame(source_path, timestamp_sec)
    })
    .await
    .map_err(|e| format!("capture_preview_frame task failed: {}", e))?
}

/// Extracts a batch of timeline filmstrip frames asynchronously via bundled FFmpeg
#[tauri::command]
async fn extract_filmstrip_frames(
    app: tauri::AppHandle,
    file_path: String,
    timestamps_sec: Vec<f64>,
) -> Result<Vec<models::ipc::FilmstripFrameEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::engine::thumbnail::extract_filmstrip_frames(&app, file_path, timestamps_sec)
    })
    .await
    .map_err(|e| format!("Filmstrip extraction worker panic: {}", e))?
}

/// Cache-first multiprocessing 5-second temp filmstrip generator for project open/restore/import
#[tauri::command]
async fn ensure_project_filmstrips(
    app: tauri::AppHandle,
    clips: Vec<models::ipc::FilmstripClipRequest>,
) -> Result<Vec<models::ipc::FilmstripBatchReadyPayload>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::engine::thumbnail::ensure_project_filmstrips(&app, clips)
    })
    .await
    .map_err(|e| format!("Project filmstrip pipeline panic: {}", e))?
}

/// Retrieves the complete built-in filter and 3D LUT category hierarchy
#[tauri::command]
fn get_filter_catalog() -> Result<Vec<crate::models::filters::FilterCategory>, String> {
    Ok(crate::models::filters::get_built_in_categories(0))
}

/// Retrieves filter presets, optionally filtered by category
#[tauri::command]
fn get_filter_presets(category: Option<String>) -> Result<Vec<crate::models::filters::FilterPreset>, String> {
    let presets = crate::models::filters::get_built_in_presets();
    if let Some(cat) = category {
        if cat == "all" || cat.is_empty() {
            Ok(presets)
        } else {
            Ok(presets.into_iter().filter(|p| p.category == cat).collect())
        }
    } else {
        Ok(presets)
    }
}

/// Probes metadata and extracts fast poster thumbnails for a list of file paths in parallel (throttled to 2 concurrent tasks)
#[tauri::command]
fn get_clip_metadata(paths: Vec<String>) -> Vec<ClipMetadata> {
    if paths.is_empty() {
        return Vec::new();
    }

    let mut results = Vec::with_capacity(paths.len());
    // Process in batches of 2 to avoid memory and CPU thread contention
    for chunk in paths.chunks(2) {
        let chunk_vec: Vec<String> = chunk.to_vec();
        let chunk_res: Vec<ClipMetadata> = std::thread::scope(|s| {
            let mut handles = Vec::with_capacity(chunk_vec.len());
            for path in chunk_vec {
                handles.push(s.spawn(move || {
                    let mut meta = match engine::probe::probe_clip_lightweight(&path) {
                        Ok(m) => m,
                        Err(_) => ClipMetadata {
                            duration_seconds: 10.0,
                            width: Some(1920),
                            height: Some(1080),
                            framerate: Some(30.0),
                            codec: Some("h264".to_string()),
                            ..Default::default()
                        },
                    };

                    let path_lower = path.to_lowercase();
                    let is_audio = path_lower.ends_with(".wav")
                        || path_lower.ends_with(".mp3")
                        || path_lower.ends_with(".aac")
                        || path_lower.ends_with(".flac")
                        || path_lower.ends_with(".m4a")
                        || path_lower.ends_with(".ogg");

                    if !is_audio {
                        if let Ok(thumb_path) = engine::thumbnail::extract_clip_thumbnail_file(&path) {
                            meta.thumbnail_data_url = Some(thumb_path);
                        }
                    }

                    meta
                }));
            }
            handles.into_iter().map(|h| h.join().unwrap_or_default()).collect()
        });
        results.extend(chunk_res);
    }

    results
}

/// Enqueues a batch of media file paths for throttled serialized background ingestion
#[tauri::command]
fn import_media_batch(app_handle: tauri::AppHandle, file_paths: Vec<String>) -> Result<models::ipc::ImportBatchResult, String> {
    Ok(engine::ingest_queue::enqueue_import_batch(app_handle, file_paths))
}

/// Cancels remaining pending items in the media ingestion queue
#[tauri::command]
fn cancel_media_import() -> Result<bool, String> {
    engine::ingest_queue::cancel_ingest_queue();
    Ok(true)
}

/// Computes multi-track relative timeline synchronization offsets anchored at 00:00:00.000
#[tauri::command]
fn sync_active_timeline(request: SyncRequest) -> Result<Vec<TrackSyncOffset>, String> {
    sync_active_timeline_tracks(&request).map_err(|e| e.to_string())
}

#[tauri::command]
fn sync_timeline_tracks(request: SyncRequest) -> Result<SyncResult, String> {
    sync_tracks_by_filename(&request.tracks, request.pattern.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn parse_filename_timestamp_cmd(filename: String) -> Result<ParsedTimestamp, String> {
    parse_camera_filename(&filename).map_err(|e| e.to_string())
}

#[tauri::command]
fn get_sync_presets() -> Vec<SyncPreset> {
    SyncPreset::default_presets()
}

/// Renders the multi-track timeline project into a final master video file
#[tauri::command]
async fn render_project(app: tauri::AppHandle, export_config: ExportConfig) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        execute_export(&app, &export_config)
    })
    .await
    .map_err(|e| format!("Task execution error: {}", e))?
}

/// Helper to resolve preferences path (%APPDATA%/idts-video-editor/preferences.json)
fn get_preferences_path() -> std::path::PathBuf {
    let base_dir = std::env::var("APPDATA")
        .map(std::path::PathBuf::from)
        .or_else(|_| {
            std::env::var("USERPROFILE")
                .map(|p| std::path::PathBuf::from(p).join("AppData").join("Roaming"))
        })
        .or_else(|_| {
            std::env::var("HOME")
                .map(|h| std::path::PathBuf::from(h).join(".config"))
        })
        .unwrap_or_else(|_| std::env::temp_dir());

    base_dir.join("idts-video-editor").join("preferences.json")
}

/// Saves application preferences (keyboard shortcuts, auto-save settings)
#[tauri::command]
fn save_preferences(prefs: AppPreferences) -> Result<(), String> {
    let path = get_preferences_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create preferences directory: {}", e))?;
    }
    let serialized = serde_json::to_string_pretty(&prefs)
        .map_err(|e| format!("Failed to serialize preferences: {}", e))?;
    std::fs::write(&path, serialized)
        .map_err(|e| format!("Failed to write preferences to {}: {}", path.display(), e))?;
    Ok(())
}

/// Loads application preferences from disk (%APPDATA%/idts-video-editor/preferences.json)
#[tauri::command]
fn load_preferences() -> Result<AppPreferences, String> {
    let path = get_preferences_path();
    if !path.exists() {
        return Ok(AppPreferences::default());
    }
    let content = std::fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read preferences: {}", e))?;
    let prefs: AppPreferences = serde_json::from_str(&content)
        .unwrap_or_default();
    Ok(prefs)
}

/// Saves the complete project schema as a `.idts` file
#[tauri::command]
fn save_project(path: String, mut project_data: ProjectData) -> Result<(), String> {
    let mut normalized_path = path.trim().to_string();
    if !normalized_path.to_lowercase().ends_with(".idts") {
        normalized_path.push_str(".idts");
    }
    project_data.metadata.normalize_dimensions();
    crate::engine::recovery::update_cached_project_state(&project_data);
    project_data.save_to_file(Path::new(&normalized_path))
}

/// Triggers atomic auto-save of active project state to recovery folder
#[tauri::command]
fn trigger_autosave(project_data: ProjectData) -> Result<models::ipc::AutosaveSnapshotInfo, String> {
    crate::engine::recovery::atomic_autosave(&project_data)
}

/// Checks if an unexpected crash/dirty exit occurred and locates latest recovery snapshot
#[tauri::command]
fn check_recovery_snapshot() -> Result<models::ipc::RecoveryCheckResult, String> {
    Ok(crate::engine::recovery::check_for_recovery_snapshot())
}

/// Restores a project from an auto-save or emergency dump snapshot
#[tauri::command]
fn restore_autosave_snapshot(file_path: String) -> Result<ProjectData, String> {
    crate::engine::recovery::restore_snapshot(&file_path)
}

/// Discards recovery state and cleans up snapshot files
#[tauri::command]
fn discard_autosave_snapshot(file_path: Option<String>) -> Result<(), String> {
    crate::engine::recovery::discard_snapshot(file_path)
}

/// Marks session as cleanly exited
#[tauri::command]
fn mark_clean_exit() -> Result<(), String> {
    crate::engine::recovery::mark_session_clean_exit();
    Ok(())
}

/// Gets telemetry on currently active sidecar process PIDs
#[tauri::command]
fn get_process_health_stats() -> Result<models::ipc::ProcessHealthStats, String> {
    Ok(crate::engine::process_manager::get_health_stats())
}

/// Terminates all running sidecar child processes immediately
#[tauri::command]
fn kill_all_sidecar_processes() -> Result<(), String> {
    crate::engine::process_manager::kill_all_active_processes();
    Ok(())
}

/// Loads a `.idts` project file from disk
#[tauri::command]
fn load_project(path: String) -> Result<ProjectData, String> {
    ProjectData::load_from_file(Path::new(&path))
}

/// Prompts native Windows save file picker for `.idts` project files
#[tauri::command]
fn save_project_dialog(default_name: Option<String>) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut file_name = default_name.unwrap_or_else(|| "Untitled_Project.idts".to_string());
        if !file_name.to_lowercase().ends_with(".idts") {
            file_name.push_str(".idts");
        }
        let file_name_escaped = file_name.replace('"', "`\"");

        let ps_script = format!(
            r#"
            Add-Type -AssemblyName System.Windows.Forms
            $d = New-Object System.Windows.Forms.SaveFileDialog
            $d.Title = "Save idts Video Editor Project"
            $d.Filter = "idts Project (*.idts)|*.idts|All Files (*.*)|*.*"
            $d.DefaultExt = "idts"
            $d.AddExtension = $true
            $d.FileName = "{name}"
            if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {{
                Write-Output $d.FileName
            }}
            "#,
            name = file_name_escaped
        );

        let output = std::process::Command::new("powershell")
            .args(["-Sta", "-NoProfile", "-NonInteractive", "-Command", &ps_script])
            .creation_flags(0x08000000)
            .output()
            .map_err(|e| format!("Failed to launch save project dialog: {}", e))?;

        let mut out_path = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if out_path.is_empty() {
            Ok(None)
        } else {
            if !out_path.to_lowercase().ends_with(".idts") {
                out_path.push_str(".idts");
            }
            Ok(Some(out_path))
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

/// Prompts native Windows file picker to open a `.idts` project file
#[tauri::command]
fn open_project_dialog() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let ps_script = r#"
            Add-Type -AssemblyName System.Windows.Forms
            $d = New-Object System.Windows.Forms.OpenFileDialog
            $d.Title = "Open idts Video Editor Project"
            $d.Filter = "idts Project (*.idts)|*.idts|All Files (*.*)|*.*"
            $d.Multiselect = $false
            if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
                Write-Output $d.FileName
            }
        "#;

        let output = std::process::Command::new("powershell")
            .args(["-Sta", "-NoProfile", "-NonInteractive", "-Command", ps_script])
            .creation_flags(0x08000000)
            .output()
            .map_err(|e| format!("Failed to launch open project dialog: {}", e))?;

        let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if path.is_empty() {
            Ok(None)
        } else {
            Ok(Some(path))
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

/// Generates a lightweight editing proxy for a clip with real-time progress events
#[tauri::command]
async fn create_clip_proxy(
    app: tauri::AppHandle,
    path: String,
    resolution: String,
) -> Result<String, String> {
    crate::engine::proxy::create_proxy_task(app, path, resolution).await
}

/// Cancels an active proxy generation task
#[tauri::command]
fn cancel_clip_proxy(path: String) -> Result<(), String> {
    crate::engine::proxy::cancel_proxy(&path)
}

/// Deletes cached proxy files for a media asset
#[tauri::command]
fn delete_clip_proxy(path: String) -> Result<(), String> {
    crate::engine::proxy::delete_proxy_files(&path)
}

/// Checks if a proxy file already exists on disk for a given media path and resolution
#[tauri::command]
fn check_clip_proxy(path: String, resolution: Option<String>) -> Option<String> {
    if path.trim().is_empty() {
        return None;
    }
    let res = resolution.unwrap_or_else(|| "720p".to_string());
    let p = crate::engine::proxy::get_proxy_path(&path, &res);
    if p.exists() {
        if let Ok(meta) = std::fs::metadata(&p) {
            if meta.len() > 100_000 {
                return Some(p.to_string_lossy().to_string());
            }
        }
    }
    None
}

/// Pass 1: Motion Vector Analysis via sidecar FFmpeg vidstabdetect
#[tauri::command]
async fn analyze_clip_stabilization(
    app: tauri::AppHandle,
    clip_id: String,
    file_path: Option<String>,
    settings: Option<models::ipc::StabilizationSettings>,
) -> Result<String, String> {
    engine::stabilize::run_analyze_stabilization(app, clip_id, file_path, settings).await
}

/// Pass 2: Generates motion-smoothed preview stream via sidecar FFmpeg vidstabtransform
#[tauri::command]
async fn apply_stabilization_preview(
    clip_id: String,
    file_path: Option<String>,
    settings: Option<models::ipc::StabilizationSettings>,
) -> Result<String, String> {
    engine::stabilize::run_apply_stabilization_preview(clip_id, file_path, settings).await
}

/// Validates stabilization cache data (.trf or .mat) and returns diagnostic metrics
#[tauri::command]
fn validate_stabilization_data(
    clip_id: String,
    file_path: Option<String>,
    in_point: Option<f64>,
    out_point: Option<f64>,
) -> Result<models::ipc::StabilizationDiagnostics, String> {
    engine::stabilize::validate_stabilization_data(&clip_id, file_path.as_deref(), in_point, out_point)
}

/// Probes a media file container for embedded action cam/drone IMU telemetry (GoPro, Sony, DJI, Insta360)
#[tauri::command]
fn probe_clip_telemetry(file_path: String) -> Result<models::ipc::TelemetryProbeResult, String> {
    Ok(engine::stabilize::probe_clip_telemetry(&file_path))
}

/// Detects audio silence intervals in a media file using FFmpeg silencedetect
#[tauri::command]
fn detect_track_silence(
    path: String,
    threshold_db: f32,
    duration_sec: f32,
) -> Result<Vec<(f64, f64)>, String> {
    crate::engine::silence::detect_track_silence(path, threshold_db, duration_sec)
}

/// Detects audio silence intervals returning structured SilenceInterval items
#[tauri::command]
fn detect_track_silence_intervals(
    path: String,
    threshold_db: f32,
    duration_sec: f32,
) -> Result<Vec<models::ipc::SilenceInterval>, String> {
    crate::engine::silence::detect_track_silence_intervals(path, threshold_db, duration_sec)
}

/// Captures two-pass spectral noise profile from media audio sample and synthesizes seamless room tone tile
#[tauri::command]
async fn capture_noise_profile(
    source_path: String,
    start_sec: f64,
    duration_sec: f64,
) -> Result<(String, String), String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::engine::audio_denoise::capture_noise_profile(source_path, start_sec, duration_sec)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Renders a fast preview snippet of clean denoised audio
#[tauri::command]
async fn preview_spectral_denoise(
    source_path: String,
    profile_path: Option<String>,
    start_sec: f64,
    duration_sec: f64,
    reduction_db: f32,
    sensitivity: Option<f32>,
    smoothing_bands: Option<u32>,
    audition_noise: bool,
    use_float32: Option<bool>,
) -> Result<String, String> {
    let mode = if audition_noise { Some("n".to_string()) } else { Some("o".to_string()) };
    tauri::async_runtime::spawn_blocking(move || {
        crate::engine::audio_denoise::preview_spectral_denoise(
            source_path,
            profile_path,
            start_sec,
            duration_sec,
            reduction_db,
            sensitivity,
            smoothing_bands,
            mode,
            use_float32,
        )
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Applies spectral FFT noise reduction using FFmpeg's afftdn filter
#[tauri::command]
async fn apply_spectral_denoise(
    input_path: String,
    profile_path: String,
    reduction_db: f32,
    sensitivity: Option<f32>,
    smoothing_bands: Option<u32>,
    audition_noise: bool,
    use_float32: Option<bool>,
) -> Result<String, String> {
    let mode = if audition_noise { Some("n".to_string()) } else { Some("o".to_string()) };
    tauri::async_runtime::spawn_blocking(move || {
        crate::engine::audio_denoise::apply_spectral_denoise(
            input_path,
            profile_path,
            reduction_db,
            sensitivity,
            smoothing_bands,
            mode,
            use_float32,
        )
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Auto-cuts silence with edge padding margin and intelligent ambient noise fill bridging
#[tauri::command]
async fn auto_cut_silence_with_ambient_fill(
    source_path: String,
    total_duration_sec: f64,
    threshold_db: f32,
    min_duration_sec: f32,
    padding_ms: u32,
    ambient_recovery: bool,
    ambient_fill_intensity: f32,
    room_tone_path: Option<String>,
) -> Result<crate::engine::audio_denoise::AutoCutResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let raw_silences = crate::engine::silence::detect_track_silence_intervals(
            source_path,
            threshold_db,
            min_duration_sec,
        )?;
        Ok(crate::engine::audio_denoise::plan_auto_cut_silence_with_ambient(
            total_duration_sec,
            raw_silences,
            padding_ms,
            ambient_recovery,
            ambient_fill_intensity,
            room_tone_path,
        ))
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Transcribes track audio using local Whisper speech recognition or acoustic cadence engine
#[tauri::command]
fn transcribe_track_audio(path: String, model: String) -> Result<Vec<models::ipc::CaptionSegment>, String> {
    crate::engine::transcribe::transcribe_audio_file(&path, &model)
}

/// Enumerates available native audio input devices
#[tauri::command]
fn get_audio_input_devices() -> Result<Vec<models::ipc::AudioDeviceInfo>, String> {
    Ok(crate::engine::audio_capture::enumerate_audio_input_devices())
}

/// Begins streaming voiceover audio recording
#[tauri::command]
fn start_audio_recording(
    app: tauri::AppHandle,
    device_id: Option<String>,
    sample_rate: Option<u32>,
) -> Result<(), String> {
    crate::engine::audio_capture::start_recording(&app, device_id, sample_rate)
}

/// Appends a chunk of audio samples during recording
#[tauri::command]
fn append_audio_recording_chunk(chunk_base64: String) -> Result<(), String> {
    crate::engine::audio_capture::append_recording_chunk(&chunk_base64)
}

/// Stops voiceover audio recording and flushes a clean 48kHz WAV file
#[tauri::command]
fn stop_audio_recording(
    output_filename: Option<String>,
    audio_data_base64: Option<String>,
) -> Result<String, String> {
    crate::engine::audio_capture::stop_recording(output_filename, audio_data_base64)
}

/// Reads an audio or media file directly from disk into raw binary bytes (zero JSON bloat)
#[tauri::command]
async fn read_audio_file(path: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let meta = std::fs::metadata(&path)
            .map_err(|e| format!("Failed to stat file '{}': {}", path, e))?;
        if meta.len() > 512 * 1024 * 1024 {
            return Err(format!(
                "Audio file '{}' exceeds 512MB in-memory decode cap",
                path
            ));
        }
        let bytes = std::fs::read(&path)
            .map_err(|e| format!("Failed to read file '{}': {}", path, e))?;
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|e| format!("read_audio_file task failed: {}", e))?
}

/// Extracts and caches an uncompressed float32 WAV for video containers or oversized audio files
#[tauri::command]
async fn extract_dsp_preview_audio(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::engine::audio::extract_dsp_preview_audio_file(&path)
    })
    .await
    .map_err(|e| format!("extract_dsp_preview_audio task failed: {}", e))?
}

/// Native window control: Minimize window to taskbar
#[tauri::command]
fn minimize_window(window: tauri::Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

/// Native window control: Toggle maximize / restore
#[tauri::command]
fn toggle_maximize_window(window: tauri::Window) -> Result<bool, String> {
    let is_max = window.is_maximized().unwrap_or(false);
    if is_max {
        window.unmaximize().map_err(|e| e.to_string())?;
        Ok(false)
    } else {
        window.maximize().map_err(|e| e.to_string())?;
        Ok(true)
    }
}

/// Native window control: Query whether window is maximized
#[tauri::command]
fn is_window_maximized(window: tauri::Window) -> Result<bool, String> {
    window.is_maximized().map_err(|e| e.to_string())
}

/// Native window control: Clean shutdown and close window
#[tauri::command]
fn close_window(window: tauri::Window) -> Result<(), String> {
    crate::engine::recovery::mark_session_clean_exit();
    crate::engine::process_manager::kill_all_active_processes();
    window.close().map_err(|e| e.to_string())
}

/// Zero-cost non-blocking timeline clip placement with fire-and-forget background waveform kickoff
#[tauri::command]
fn add_clip_to_timeline(
    app: tauri::AppHandle,
    mut track: models::ipc::MediaTrack,
    mut new_clip: models::ipc::Clip,
) -> Result<models::ipc::MediaTrack, String> {
    new_clip.waveform_status = Some(models::ipc::WaveformStatus::Pending);

    // Fire-and-forget background waveform streaming
    let clip_id = new_clip.id.clone();
    let file_path = new_clip.file_path.clone();
    crate::engine::waveform::start_background_waveform_stream(app, clip_id, file_path, 25);

    // Instant in-memory track mutation
    track.clips.push(new_clip);
    if !track.clips.is_empty() {
        let min_offset = track
            .clips
            .iter()
            .map(|c| c.start_position_seconds.unwrap_or(0.0))
            .fold(f64::INFINITY, f64::min);
        track.time_offset_seconds = if min_offset.is_infinite() { Some(0.0) } else { Some(min_offset) };
    }

    Ok(track)
}

/// Initiates asynchronous background waveform streaming for an inserted or existing clip
#[tauri::command]
fn start_background_waveform(
    app: tauri::AppHandle,
    clip_id: String,
    file_path: String,
    points_per_sec: Option<usize>,
) -> Result<(), String> {
    crate::engine::waveform::start_background_waveform_stream(
        app,
        clip_id,
        file_path,
        points_per_sec.unwrap_or(25),
    );
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;

        // Ensure Windows DirectX UserGpuPreferences marks current exe as High-Performance GPU
        if let Ok(exe_path) = std::env::current_exe() {
            let exe_str = exe_path.to_string_lossy().to_string();
            let _ = std::process::Command::new("reg")
                .args([
                    "add",
                    r"HKCU\Software\Microsoft\DirectX\UserGpuPreferences",
                    "/v",
                    &exe_str,
                    "/t",
                    "REG_SZ",
                    "/d",
                    "GpuPreference=2;",
                    "/f",
                ])
                .creation_flags(0x08000000)
                .output();
        }

        let gpu_args = [
            "--gpu-preference=2",
            "--force-high-performance-gpu",
            "--enable-gpu-rasterization",
            "--enable-zero-copy",
            "--ignore-gpu-blocklist",
            "--enable-hardware-overlays",
        ].join(" ");

        for var_name in [
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGS",
        ] {
            let current = std::env::var(var_name).unwrap_or_default();
            if !current.contains("--gpu-preference=2") {
                let combined = if current.is_empty() {
                    gpu_args.clone()
                } else {
                    format!("{} {}", current, gpu_args)
                };
                std::env::set_var(var_name, combined);
            }
        }
    }

    // Milestone 12: Install panic crash recovery hook & mark active session
    crate::engine::recovery::install_panic_hook();
    crate::engine::recovery::mark_session_active();

    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .on_window_event(|_window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed = event {
                crate::engine::recovery::mark_session_clean_exit();
                crate::engine::process_manager::kill_all_active_processes();
            }
        })
        .invoke_handler(tauri::generate_handler![
            open_file_dialog,
            open_folder_dialog,
            save_file_dialog,
            open_lut_dialog,
            reveal_in_explorer,
            import_media_batch,
            cancel_media_import,
            get_waveform_data,
            sync_by_audio,
            get_clip_metadata,
            sync_active_timeline,
            sync_timeline_tracks,
            parse_filename_timestamp_cmd,
            get_sync_presets,
            render_project,
            save_preferences,
            load_preferences,
            save_project,
            load_project,
            save_project_dialog,
            open_project_dialog,
            trigger_autosave,
            check_recovery_snapshot,
            restore_autosave_snapshot,
            discard_autosave_snapshot,
            mark_clean_exit,
            get_process_health_stats,
            kill_all_sidecar_processes,
            create_clip_proxy,
            cancel_clip_proxy,
            delete_clip_proxy,
            check_clip_proxy,
            analyze_clip_stabilization,
            apply_stabilization_preview,
            validate_stabilization_data,
            probe_clip_telemetry,
            detect_track_silence,
            detect_track_silence_intervals,
            capture_noise_profile,
            preview_spectral_denoise,
            apply_spectral_denoise,
            auto_cut_silence_with_ambient_fill,
            transcribe_track_audio,
            get_audio_input_devices,
            start_audio_recording,
            append_audio_recording_chunk,
            stop_audio_recording,
            read_audio_file,
            extract_dsp_preview_audio,
            capture_preview_frame,
            extract_filmstrip_frames,
            ensure_project_filmstrips,
            get_filter_catalog,
            get_filter_presets,
            minimize_window,
            toggle_maximize_window,
            is_window_maximized,
            close_window,
            add_clip_to_timeline,
            start_background_waveform,
            delete_media_batch,
            get_available_effects,
            reposition_clips_batch
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
