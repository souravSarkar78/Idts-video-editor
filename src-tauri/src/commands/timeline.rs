//! Timeline manipulation IPC commands

use crate::models::ipc::ClipRepositionItem;

/// Updates `Clip.start_time` / `start_time_ms` for the specified clips in a single atomic pass
/// without triggering any cascading side effects on unselected clips, track layouts, or media pool links.
#[tauri::command]
pub fn reposition_clips_batch(
    moves: Vec<ClipRepositionItem>,
) -> Result<(), String> {
    if moves.is_empty() {
        return Ok(());
    }

    crate::engine::recovery::reposition_clips_in_cached_project(&moves);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::ipc::{Clip, ClipRepositionItem, MediaAsset, MediaTrack, TrackType};
    use crate::models::project::{MediaPool, ProjectData, ProjectMetadata, TimelineData};
    use crate::engine::recovery::update_cached_project_state;

    #[test]
    fn test_reposition_clips_batch_isolation() {
        let mut track1 = MediaTrack::new("track-1", "Video Track 1", TrackType::Video);
        let clip1 = Clip::new("clip-1", "track-1", "file1.mp4", 1000, 5000);
        let clip2 = Clip::new("clip-2", "track-1", "file2.mp4", 7000, 4000);
        track1.clips = vec![clip1, clip2];

        let mut track2 = MediaTrack::new("track-2", "Video Track 2", TrackType::Video);
        let clip3 = Clip::new("clip-3", "track-2", "file3.mp4", 3000, 2000);
        track2.clips = vec![clip3];

        let asset1 = MediaAsset {
            id: "asset-1".to_string(),
            name: "file1.mp4".to_string(),
            file_path: "file1.mp4".to_string(),
            duration_ms: 5000,
            ..Default::default()
        };

        let project = ProjectData {
            version: "1.0.0".to_string(),
            metadata: ProjectMetadata {
                id: "test-proj".to_string(),
                name: "Test Project".to_string(),
                created_at: "2026-11-09T00:00:00Z".to_string(),
                modified_at: "2026-11-09T00:00:00Z".to_string(),
                fps: 30.0,
                width: 1920,
                height: 1080,
                duration_ms: 15000,
                ..Default::default()
            },
            media_pool: MediaPool {
                bins: vec![],
                assets: vec![asset1],
            },
            timeline: TimelineData {
                tracks: vec![track1, track2],
                text_tracks: vec![],
                transitions: vec![],
                playhead_sec: 0.0,
                active_camera_track_id: None,
                master_grading: None,
            },
        };

        update_cached_project_state(&project);

        // Reposition only clip-1 and clip-3
        let batch = vec![
            ClipRepositionItem {
                clip_id: "clip-1".to_string(),
                start_time: Some(2.5),
                start_time_ms: None,
                start_position_seconds: Some(2.5),
            },
            ClipRepositionItem {
                clip_id: "clip-3".to_string(),
                start_time: Some(6.0),
                start_time_ms: None,
                start_position_seconds: Some(6.0),
            },
        ];

        let res = reposition_clips_batch(batch);
        assert!(res.is_ok());

        // Validate state
        if let Ok(store) = crate::engine::recovery::get_last_project_store().lock() {
            let proj = store.as_ref().unwrap();
            
            // Check clip-1 was updated
            let c1 = proj.timeline.tracks[0].clips.iter().find(|c| c.id == "clip-1").unwrap();
            assert_eq!(c1.start_position_seconds, Some(2.5));
            assert_eq!(c1.start_time_ms, 2500);

            // Check clip-2 (unselected) remains 100% UNTOUCHED
            let c2 = proj.timeline.tracks[0].clips.iter().find(|c| c.id == "clip-2").unwrap();
            assert_eq!(c2.start_position_seconds, Some(7.0));
            assert_eq!(c2.start_time_ms, 7000);

            // Check clip-3 was updated
            let c3 = proj.timeline.tracks[1].clips.iter().find(|c| c.id == "clip-3").unwrap();
            assert_eq!(c3.start_position_seconds, Some(6.0));
            assert_eq!(c3.start_time_ms, 6000);

            // Check track layouts untouched
            assert_eq!(proj.timeline.tracks.len(), 2);
            assert_eq!(proj.timeline.tracks[0].id, "track-1");
            assert_eq!(proj.timeline.tracks[1].id, "track-2");

            // Check media pool links untouched
            assert_eq!(proj.media_pool.assets.len(), 1);
            assert_eq!(proj.media_pool.assets[0].id, "asset-1");
        }
    }
}
