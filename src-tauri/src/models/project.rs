use std::fs;
use std::path::Path;
use serde::{Deserialize, Serialize};

use super::ipc::{
    normalize_even_dimension, MediaAsset, MediaBin, MediaTrack, ResolutionPreset, ScalingMode,
    Transition,
};
pub use super::ipc::{
    AudioDeviceInfo, AudioProcessingSettings, CaptionSegment, Clip, ClipTransformCache, ColorCorrection,
    ColorGradingProfile, ColorWheel, CropModePolicy, DuckingConfig, FrameTransformMatrix, HslQualifier,
    KeyframePoint, KeyframeTrack, LensEffects, NoiseDenoiseAndFillProfile, SpeedProfile, SplineCurves,
    SplitToning, StabilizationDebugMode, StabilizationDiagnostics, StabilizationEngine, StabilizationMode,
    StabilizationProfile, StabilizationProgressEvent, StabilizationSettings, StabilizationStatus,
    SelectiveColorAdjustment, TelemetryProbeResult,
    TextClip, TextClipStyle, TextTrack, VolumeKeyframePoint, WaveformChunkPayload, WaveformStatus,
};

fn default_true_val() -> bool {
    true
}

/// High-level project metadata for .idts project file
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMetadata {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub modified_at: String,
    pub fps: f64,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub preset: ResolutionPreset,
    #[serde(default = "default_true_val")]
    pub aspect_ratio_locked: bool,
    #[serde(default)]
    pub scaling_mode: ScalingMode,
    pub duration_ms: u64,
}

impl Default for ProjectMetadata {
    fn default() -> Self {
        Self {
            id: "default-project".to_string(),
            name: "Untitled Project".to_string(),
            created_at: String::new(),
            modified_at: String::new(),
            fps: 30.0,
            width: 1920,
            height: 1080,
            preset: ResolutionPreset::Landscape16_9,
            aspect_ratio_locked: true,
            scaling_mode: ScalingMode::FitLetterbox,
            duration_ms: 0,
        }
    }
}

impl ProjectMetadata {
    /// Enforces minimum 256px and even integer alignment for hardware encoder compatibility.
    pub fn normalize_dimensions(&mut self) {
        self.width = normalize_even_dimension(self.width, 256);
        self.height = normalize_even_dimension(self.height, 256);
    }
}

/// Media pool container for bins and assets
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MediaPool {
    #[serde(default)]
    pub bins: Vec<MediaBin>,
    #[serde(default)]
    pub assets: Vec<MediaAsset>,
}

/// Multi-track timeline state
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TimelineData {
    #[serde(default)]
    pub tracks: Vec<MediaTrack>,
    #[serde(default)]
    pub text_tracks: Vec<TextTrack>,
    #[serde(default)]
    pub transitions: Vec<Transition>,
    #[serde(default)]
    pub playhead_sec: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_camera_track_id: Option<String>,
    // Phase 7: Hierarchical Master Bus Color Grading
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub master_grading: Option<ColorGradingProfile>,
}

/// Complete serializable project schema saved as `.idts`
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectData {
    #[serde(default = "default_project_version")]
    pub version: String,
    pub metadata: ProjectMetadata,
    #[serde(default)]
    pub media_pool: MediaPool,
    pub timeline: TimelineData,
}

fn default_project_version() -> String {
    "1.0.0".to_string()
}

impl ProjectData {
    /// Save project to disk with .idts extension
    pub fn save_to_file(&self, path: &Path) -> Result<(), String> {
        let serialized = serde_json::to_string_pretty(self)
            .map_err(|e| format!("Failed to serialize project: {}", e))?;

        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create project directory: {}", e))?;
        }

        fs::write(path, serialized)
            .map_err(|e| format!("Failed to write .idts project file: {}", e))?;

        Ok(())
    }

    /// Load project from .idts file
    pub fn load_from_file(path: &Path) -> Result<Self, String> {
        if !path.exists() {
            return Err(format!("Project file not found: {}", path.display()));
        }

        let content = fs::read_to_string(path)
            .map_err(|e| format!("Failed to read project file: {}", e))?;

        let project: Self = serde_json::from_str(&content)
            .map_err(|e| format!("Failed to parse .idts project: {}", e))?;

        Ok(project)
    }
}
