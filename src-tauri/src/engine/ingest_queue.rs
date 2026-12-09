//! Centralized serialized background ingestion queue.
//!
//! Throttles parallel metadata probing and thumbnail extraction via a strict
//! 2-worker background thread pool to eliminate unbounded process spawning,
//! memory spikes, and async reactor runtime panics.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

use crate::engine::probe::probe_clip_lightweight;
use crate::engine::stabilize::probe_clip_telemetry_fast;
use crate::engine::thumbnail::extract_clip_thumbnail_file;
use crate::models::ipc::{ImportBatchResult, ImportProgressPayload, IngestStatus};

/// Represents an individual media file ingestion task in the FIFO queue
#[derive(Debug, Clone)]
pub struct IngestTask {
    pub media_id: String,
    pub file_path: String,
    pub index: usize,
    pub total: usize,
}

/// Centralized state for the media ingest queue
pub struct MediaIngestQueue {
    tasks: Mutex<VecDeque<IngestTask>>,
    is_cancelled: Arc<AtomicBool>,
    total_in_batch: Arc<AtomicUsize>,
    processed_count: Arc<AtomicUsize>,
    in_flight_tasks: Arc<AtomicUsize>,
    active_workers: Arc<AtomicUsize>,
}

impl MediaIngestQueue {
    pub fn new() -> Self {
        Self {
            tasks: Mutex::new(VecDeque::new()),
            is_cancelled: Arc::new(AtomicBool::new(false)),
            total_in_batch: Arc::new(AtomicUsize::new(0)),
            processed_count: Arc::new(AtomicUsize::new(0)),
            in_flight_tasks: Arc::new(AtomicUsize::new(0)),
            active_workers: Arc::new(AtomicUsize::new(0)),
        }
    }

    /// Atomically marks one task as finished and returns `(current, total)` monotonically.
    fn complete_one_task(&self) -> (usize, usize) {
        let done = self.processed_count.fetch_add(1, Ordering::SeqCst) + 1;
        let prev_in_flight = self.in_flight_tasks.fetch_sub(1, Ordering::SeqCst);
        let remaining = prev_in_flight.saturating_sub(1);
        let batch_total = self.total_in_batch.load(Ordering::SeqCst).max(done);
        let current = if remaining == 0 { batch_total } else { done };
        (current, batch_total)
    }

    /// Returns `(processed_so_far, total_in_batch)` for in-progress states.
    fn current_progress(&self) -> (usize, usize) {
        let total = self.total_in_batch.load(Ordering::SeqCst).max(1);
        let done = self.processed_count.load(Ordering::SeqCst).min(total);
        (done, total)
    }
}

static INGEST_QUEUE: OnceLock<Arc<MediaIngestQueue>> = OnceLock::new();

pub fn get_ingest_queue() -> &'static Arc<MediaIngestQueue> {
    INGEST_QUEUE.get_or_init(|| Arc::new(MediaIngestQueue::new()))
}

/// Enqueues a batch of media file paths for background serialized processing
pub fn enqueue_import_batch(app_handle: AppHandle, file_paths: Vec<String>) -> ImportBatchResult {
    let queue_mgr = get_ingest_queue();
    let total = file_paths.len();
    if total == 0 {
        return ImportBatchResult {
            total_queued: 0,
            initial_items: Vec::new(),
        };
    }

    queue_mgr.is_cancelled.store(false, Ordering::SeqCst);

    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();

    let mut initial_items = Vec::with_capacity(total);
    let mut new_tasks = VecDeque::with_capacity(total);

    for (idx, path) in file_paths.into_iter().enumerate() {
        let media_id = format!("media-{}-{}", timestamp, idx);
        let task = IngestTask {
            media_id: media_id.clone(),
            file_path: path.clone(),
            index: idx + 1,
            total,
        };

        initial_items.push(ImportProgressPayload {
            media_id,
            file_path: path,
            total,
            current: idx + 1,
            status: IngestStatus::Pending,
            metadata: None,
            error: None,
        });

        new_tasks.push_back(task);
    }

    // Update batch counters atomically under the queue lock so concurrent batches stay consistent
    let batch_total = {
        let mut lock = match queue_mgr.tasks.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };

        let existing_in_flight = queue_mgr.in_flight_tasks.load(Ordering::SeqCst);
        let new_total = if existing_in_flight == 0 {
            queue_mgr.processed_count.store(0, Ordering::SeqCst);
            queue_mgr.total_in_batch.store(total, Ordering::SeqCst);
            total
        } else {
            queue_mgr.total_in_batch.fetch_add(total, Ordering::SeqCst) + total
        };
        queue_mgr.in_flight_tasks.fetch_add(total, Ordering::SeqCst);

        lock.extend(new_tasks);
        new_total
    };

    for item in &mut initial_items {
        item.total = batch_total;
    }

    // Spawn up to 2 concurrent worker threads if not already running
    let max_workers = 2usize;
    let target_workers = max_workers.min(total);

    for i in 0..target_workers {
        let current = queue_mgr.active_workers.load(Ordering::SeqCst);
        if current >= max_workers {
            break;
        }
        queue_mgr.active_workers.fetch_add(1, Ordering::SeqCst);
        let app_clone = app_handle.clone();
        let queue_clone = Arc::clone(queue_mgr);

        if std::thread::Builder::new()
            .name(format!("ingest-worker-{}", current + i + 1))
            .spawn(move || {
                run_worker_loop(app_clone, queue_clone);
            })
            .is_err()
        {
            queue_mgr.active_workers.fetch_sub(1, Ordering::SeqCst);
        }
    }

    ImportBatchResult {
        total_queued: total,
        initial_items,
    }
}

/// RAII worker guard ensuring active_workers count is decremented on thread exit
struct WorkerGuard(Arc<AtomicUsize>);

impl Drop for WorkerGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Background worker thread loop that consumes tasks sequentially
fn run_worker_loop(app_handle: AppHandle, queue_mgr: Arc<MediaIngestQueue>) {
    let _guard = WorkerGuard(Arc::clone(&queue_mgr.active_workers));

    loop {
        if queue_mgr.is_cancelled.load(Ordering::SeqCst) {
            // Drain remaining tasks and mark them cancelled
            let mut remaining = Vec::new();
            if let Ok(mut lock) = queue_mgr.tasks.lock() {
                while let Some(t) = lock.pop_front() {
                    remaining.push(t);
                }
            }
            for task in remaining {
                let (current, total) = queue_mgr.complete_one_task();
                let payload = ImportProgressPayload {
                    media_id: task.media_id,
                    file_path: task.file_path,
                    total,
                    current,
                    status: IngestStatus::Cancelled,
                    metadata: None,
                    error: Some("Import cancelled by user".to_string()),
                };
                let _ = app_handle.emit("import-progress", &payload);
            }
            break;
        }

        // Pop next task atomically
        let task = match queue_mgr.tasks.lock() {
            Ok(mut lock) => lock.pop_front(),
            Err(poisoned) => poisoned.into_inner().pop_front(),
        };

        let task = match task {
            Some(t) => t,
            None => break, // All tasks consumed, exit thread
        };

        let task_media_id = task.media_id.clone();
        let task_file_path = task.file_path.clone();
        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            process_single_task(&app_handle, &queue_mgr, task);
        }));

        if res.is_err() {
            let (current, total) = queue_mgr.complete_one_task();
            let err_payload = ImportProgressPayload {
                media_id: task_media_id,
                file_path: task_file_path,
                total,
                current,
                status: IngestStatus::Failed,
                metadata: None,
                error: Some("Unexpected error while processing media clip".to_string()),
            };
            let _ = app_handle.emit("import-progress", &err_payload);
        }
    }
}

/// Processes a single media file ingestion task
fn process_single_task(app: &AppHandle, queue_mgr: &Arc<MediaIngestQueue>, task: IngestTask) {
    if queue_mgr.is_cancelled.load(Ordering::SeqCst) {
        let (current, total) = queue_mgr.complete_one_task();
        let payload = ImportProgressPayload {
            media_id: task.media_id,
            file_path: task.file_path,
            total,
            current,
            status: IngestStatus::Cancelled,
            metadata: None,
            error: Some("Import cancelled by user".to_string()),
        };
        let _ = app.emit("import-progress", &payload);
        return;
    }

    // State 1: Probing
    let (prog_cur, prog_total) = queue_mgr.current_progress();
    let probing_payload = ImportProgressPayload {
        media_id: task.media_id.clone(),
        file_path: task.file_path.clone(),
        total: prog_total,
        current: prog_cur,
        status: IngestStatus::Probing,
        metadata: None,
        error: None,
    };
    let _ = app.emit("import-progress", &probing_payload);

    let mut metadata = match probe_clip_lightweight(&task.file_path) {
        Ok(m) => m,
        Err(e) => {
            let (current, total) = queue_mgr.complete_one_task();
            let err_payload = ImportProgressPayload {
                media_id: task.media_id,
                file_path: task.file_path,
                total,
                current,
                status: IngestStatus::Failed,
                metadata: None,
                error: Some(e),
            };
            let _ = app.emit("import-progress", &err_payload);
            return;
        }
    };

    // Check if file is audio or video
    let path_lower = task.file_path.to_lowercase();
    let is_audio = path_lower.ends_with(".wav")
        || path_lower.ends_with(".mp3")
        || path_lower.ends_with(".aac")
        || path_lower.ends_with(".flac")
        || path_lower.ends_with(".m4a")
        || path_lower.ends_with(".ogg");

    // State 2: Generating Thumbnail (video only)
    if !is_audio {
        let (thumb_cur, thumb_total) = queue_mgr.current_progress();
        let thumb_payload = ImportProgressPayload {
            media_id: task.media_id.clone(),
            file_path: task.file_path.clone(),
            total: thumb_total,
            current: thumb_cur,
            status: IngestStatus::GeneratingThumb,
            metadata: None,
            error: None,
        };
        let _ = app.emit("import-progress", &thumb_payload);

        if let Ok(thumb_path) = extract_clip_thumbnail_file(&task.file_path) {
            metadata.thumbnail_data_url = Some(thumb_path);
        }

        // Fast binary telemetry header/footer scan if ffprobe stream tags didn't already detect gyro data
        if metadata.has_gyro_data != Some(true) {
            let telemetry = probe_clip_telemetry_fast(&task.file_path);
            if telemetry.has_gyro {
                metadata.has_gyro_data = Some(true);
                metadata.gyro_format = telemetry.gyro_format;
            }
        }
    }

    // State 3: Ready (monotonic completion count guarantees out-of-order workers never regress progress)
    let (current, total) = queue_mgr.complete_one_task();
    let ready_payload = ImportProgressPayload {
        media_id: task.media_id,
        file_path: task.file_path,
        total,
        current,
        status: IngestStatus::Ready,
        metadata: Some(metadata),
        error: None,
    };
    let _ = app.emit("import-progress", &ready_payload);
}

/// Cancels all remaining queued import tasks
pub fn cancel_ingest_queue() {
    let queue_mgr = get_ingest_queue();
    queue_mgr.is_cancelled.store(true, Ordering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_complete_one_task_is_monotonic_for_out_of_order_workers() {
        let q = MediaIngestQueue::new();
        q.total_in_batch.store(2, Ordering::SeqCst);
        q.in_flight_tasks.store(2, Ordering::SeqCst);
        q.processed_count.store(0, Ordering::SeqCst);

        // Before completion, progress is 0 of 2
        assert_eq!(q.current_progress(), (0, 2));

        // Even if Worker 2 finishes before Worker 1, completion count advances monotonically: 1 of 2 -> 2 of 2
        assert_eq!(q.complete_one_task(), (1, 2));
        assert_eq!(q.complete_one_task(), (2, 2));
    }
}
