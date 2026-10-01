//! Debug-only desktop process drill. The runner supplies a throwaway HOME and bundle ID.
use crate::sync_queue::{self, SyncDraft, SyncQueueState};
use std::fs;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;
use tauri::{App, Manager};

fn drill_root() -> Result<PathBuf, String> {
    let value = std::env::var("MEMOS_FAULT_DRILL_ROOT").map_err(|error| error.to_string())?;
    let root = fs::canonicalize(value).map_err(|error| error.to_string())?;
    let temporary = fs::canonicalize(std::env::temp_dir()).map_err(|error| error.to_string())?;
    if !root.is_dir() || !root.starts_with(temporary) {
        return Err("故障演练目录必须位于系统临时目录".into());
    }
    Ok(root)
}

pub(crate) fn run(app: &mut App) -> Result<(), String> {
    let root = drill_root()?;
    let home = PathBuf::from(std::env::var("HOME").map_err(|e| e.to_string())?);
    let canonical_home = fs::canonicalize(&home).map_err(|e| e.to_string())?;
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    if app.config().identifier != "com.memos.desktop.faultdrill"
        || canonical_home != root.join("home")
        || !data.starts_with(&home)
        || !data.ends_with("com.memos.desktop.faultdrill")
    {
        return Err(format!(
            "演练隔离检查失败，应用数据目录：{}",
            data.display()
        ));
    }
    let phase = std::env::var("MEMOS_FAULT_DRILL_PHASE").map_err(|e| e.to_string())?;
    if phase != "crash" && phase != "verify" {
        return Err("故障演练阶段无效".into());
    }
    let journal = sync_queue::queue_root(app.handle())?;
    let state = app.state::<SyncQueueState>();
    let view = sync_queue::view_at(&journal)?;
    if !view.initialized {
        if phase != "crash" || view.sequence != 0 {
            return Err("重启后初始化标记丢失".into());
        }
        sync_queue::initialize_at(
            &journal,
            &state,
            "fault-drill-device",
            "fault-drill-backup",
            serde_json::json!({"savedMemos":[],"todoItems":[],"planItems":[],"planTags":[]}),
            vec![],
            serde_json::json!([]),
        )?;
    }
    let view = sync_queue::view_at(&journal)?;
    if view.sequence == 0 {
        let draft = SyncDraft {
            kind: "tag".into(),
            record_id: "fault-drill-tag".into(),
            parents: vec![],
            operation: "put".into(),
            value: Some(serde_json::json!({
                "id":"fault-drill-tag","name":"强退演练","hue":220
            })),
        };
        let result = tauri::async_runtime::block_on(sync_queue::commit_local_record_changes(
            app.handle().clone(),
            state,
            0,
            "fault-drill-device".into(),
            vec![draft],
        ))?;
        if !result.committed {
            return Err("故障演练提交未生效".into());
        }
    } else if phase == "crash" {
        return Err("首次演练发现已有正式事务".into());
    }
    let after = sync_queue::view_at(&journal)?;
    if !after.initialized
        || after.sequence != 1
        || after.changes.len() != 1
        || after.changes[0]["value"]["name"] != "强退演练"
    {
        return Err("重启后记录重放不一致".into());
    }
    if phase == "crash" {
        return Err("预期在发布前被终止，但事务已完成".into());
    }
    let result = serde_json::json!({
        "status":"verified", "appDataDir":data, "sequence":after.sequence,
        "recordId":after.changes[0]["recordId"]
    });
    fs::write(root.join("result.json"), result.to_string()).map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn pause_before_batch_publish(path: &Path, temporary: &Path) -> Result<(), String> {
    if std::env::var("MEMOS_FAULT_DRILL_PHASE").ok().as_deref() != Some("crash")
        || !path.components().any(|part| part.as_os_str() == "batches")
    {
        return Ok(());
    }
    let root = drill_root()?;
    let home = PathBuf::from(std::env::var("HOME").map_err(|e| e.to_string())?);
    if fs::canonicalize(&home).map_err(|e| e.to_string())? != root.join("home") {
        return Err("演练 HOME 不属于临时目录".into());
    }
    if !path.starts_with(&home) || !temporary.starts_with(&home) {
        return Err("演练暂停点越过临时目录".into());
    }
    fs::write(
        root.join("paused.json"),
        serde_json::json!({
            "target":path,"temporary":temporary
        })
        .to_string(),
    )
    .map_err(|e| e.to_string())?;
    for _ in 0..1200 {
        thread::sleep(Duration::from_millis(100));
    }
    Err("故障演练未在暂停点终止进程".into())
}
