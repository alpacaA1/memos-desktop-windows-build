//! Immutable originals. A completed directory is published only after its bytes and metadata are synced.
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State};

use crate::sync_queue::SyncQueueState;

const CHUNK_BYTES: usize = 256 * 1024;

fn valid_mime_type(value: &str) -> bool {
    value.len() <= 256
        && value
            .bytes()
            .all(|byte| (0x20..=0x7e).contains(&byte) && !byte.is_ascii_uppercase())
        && (value.is_empty() || value.starts_with("image/"))
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoInfo {
    pub(crate) id: String,
    pub(crate) size: u64,
    pub(crate) mime_type: String,
    pub(crate) checksum: String,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Migration {
    version: u8,
    backup_id: String,
    index_id: String,
    index_checksum: String,
}

#[derive(serde::Serialize)]
pub struct PhotoRead {
    migrated: bool,
    photo: Option<PhotoInfo>,
}

#[derive(Debug, serde::Serialize)]
pub struct PhotoStore {
    migrated: bool,
    photos: Vec<PhotoInfo>,
}

pub(crate) fn photo_root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    let root = crate::recovery_activation::active_paths_at(&dir)?
        .map_or_else(|| dir.join("photos/v1"), |active| active.photos);
    // `photos` is an app-owned ancestor, unlike the system's AppData directory.
    check_root_parent(&root)?;
    Ok(root)
}

fn check_root_parent(root: &Path) -> Result<(), String> {
    if let Some(parent) = root.parent() {
        if exists(parent)? {
            regular(parent, true)?;
        }
    }
    Ok(())
}

fn prepare_root(root: &Path) -> Result<(), String> {
    check_root_parent(root)?;
    let parent_created = if let Some(parent) = root.parent() {
        if exists(parent)? {
            false
        } else {
            mkdir(parent)?;
            true
        }
    } else {
        false
    };
    mkdir(root)?;
    if let Some(parent) = root.parent() {
        sync_dir(parent)?;
        if parent_created {
            if let Some(grandparent) = parent.parent() {
                sync_dir(grandparent)?;
            }
        }
    }
    Ok(())
}

pub(crate) fn regular(path: &Path, directory: bool) -> Result<(), String> {
    let kind = fs::symlink_metadata(path)
        .map_err(|error| format!("照片文件缺失或不可读: {error}"))?
        .file_type();
    if kind.is_symlink() || (directory && !kind.is_dir()) || (!directory && !kind.is_file()) {
        return Err("照片存储包含无效文件或链接".into());
    }
    Ok(())
}

fn exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

pub(crate) fn mkdir(path: &Path) -> Result<(), String> {
    fs::create_dir_all(path).map_err(|error| error.to_string())?;
    regular(path, true)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub(crate) fn sync_dir(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    fs::File::open(path)
        .and_then(|file| file.sync_all())
        .map_err(|error| error.to_string())?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

/// Publish an already-synced temporary file to `target` without overwriting an existing file.
/// Android SELinux blocks `link(2)` on app data files, so Android uses `SYS_renameat2` (`RENAME_NOREPLACE`).
pub(crate) fn link_or_publish_new(temporary: &Path, target: &Path) -> std::io::Result<()> {
    #[cfg(not(target_os = "android"))]
    {
        let result = fs::hard_link(temporary, target);
        let _ = fs::remove_file(temporary);
        result
    }
    #[cfg(target_os = "android")]
    {
        use std::os::unix::ffi::OsStrExt;
        let from = std::ffi::CString::new(temporary.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "路径无效"))?;
        let to = std::ffi::CString::new(target.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "路径无效"))?;
        #[cfg(target_arch = "aarch64")]
        const SYS_RENAMEAT2: std::ffi::c_long = 276;
        #[cfg(target_arch = "x86_64")]
        const SYS_RENAMEAT2: std::ffi::c_long = 316;
        #[cfg(target_arch = "arm")]
        const SYS_RENAMEAT2: std::ffi::c_long = 382;
        #[cfg(target_arch = "x86")]
        const SYS_RENAMEAT2: std::ffi::c_long = 353;
        extern "C" {
            fn syscall(num: std::ffi::c_long, ...) -> std::ffi::c_long;
        }
        let rc = unsafe {
            syscall(
                SYS_RENAMEAT2,
                -100_i32,
                from.as_ptr(),
                -100_i32,
                to.as_ptr(),
                1_u32,
            )
        };
        if rc == 0 {
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        if matches!(error.raw_os_error(), Some(22 | 38 | 95)) {
            if fs::symlink_metadata(target).is_ok() {
                let _ = fs::remove_file(temporary);
                return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists));
            }
            let result = fs::rename(temporary, target);
            let _ = fs::remove_file(temporary);
            return result;
        }
        let _ = fs::remove_file(temporary);
        Err(error)
    }
}

// Hex encoding preserves case-sensitive IDs on Windows and avoids reserved device names.
fn key(id: &str) -> Result<String, String> {
    if !crate::safe_backup_name(id) {
        return Err("照片 ID 无效".into());
    }
    Ok(id.bytes().map(|byte| format!("{byte:02x}")).collect())
}

fn object_path(root: &Path, id: &str) -> Result<PathBuf, String> {
    let encoded = key(id)?;
    Ok(root
        .join("objects")
        .join(&encoded[..2])
        .join(format!("p{}", &encoded[2..])))
}

fn staging_path(root: &Path, upload_id: &str) -> Result<PathBuf, String> {
    if !crate::safe_backup_name(upload_id) {
        return Err("照片上传 ID 无效".into());
    }
    let encoded = key(upload_id)?;
    Ok(root
        .join("staging")
        .join(&encoded[..2])
        .join(format!("p{}", &encoded[2..])))
}

fn check_object_parents(root: &Path, path: &Path) -> Result<(), String> {
    check_root_parent(root)?;
    regular(root, true)?;
    regular(&root.join("objects"), true)?;
    regular(path.parent().ok_or("照片目录无效")?, true)
}

fn check_staging_parents(root: &Path, path: &Path) -> Result<(), String> {
    check_root_parent(root)?;
    regular(root, true)?;
    regular(&root.join("staging"), true)?;
    regular(path.parent().ok_or("照片临时目录无效")?, true)
}

fn read_info(path: &Path, complete: bool) -> Result<PhotoInfo, String> {
    regular(path, true)?;
    regular(&path.join("photo.json"), false)?;
    regular(&path.join("original.blob"), false)?;
    let info: PhotoInfo = serde_json::from_slice(
        &fs::read(path.join("photo.json")).map_err(|error| error.to_string())?,
    )
    .map_err(|error| format!("照片清单损坏: {error}"))?;
    key(&info.id)?;
    if info.size > 9_007_199_254_740_991
        || !valid_mime_type(&info.mime_type)
        || (complete
            && (info.checksum.len() != 16
                || !info.checksum.bytes().all(|byte| byte.is_ascii_hexdigit())))
    {
        return Err("照片清单字段无效".into());
    }
    if complete
        && fs::metadata(path.join("original.blob"))
            .map_err(|error| error.to_string())?
            .len()
            != info.size
    {
        return Err(format!("照片 {} 大小不一致", info.id));
    }
    Ok(info)
}

fn migration_at(root: &Path) -> Result<Option<Migration>, String> {
    check_root_parent(root)?;
    if !exists(root)? {
        return Ok(None);
    }
    regular(root, true)?;
    let marker = root.join("migration.json");
    if !exists(&marker)? {
        return Ok(None);
    }
    regular(&marker, false)?;
    let migration: Migration =
        serde_json::from_slice(&fs::read(marker).map_err(|error| error.to_string())?)
            .map_err(|error| format!("照片迁移标记损坏: {error}"))?;
    if migration.version != 1
        || !crate::safe_backup_name(&migration.backup_id)
        || !crate::safe_backup_name(&migration.index_id)
        || migration.index_checksum.len() != 16
        || !migration
            .index_checksum
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("照片迁移标记字段无效".into());
    }
    regular(&root.join(format!("{}.json", migration.index_id)), false)?;
    Ok(Some(migration))
}

fn single_at(root: &Path, id: &str) -> Result<PhotoRead, String> {
    let path = object_path(root, id)?;
    let migrated = migration_at(root)?.is_some();
    if !exists(root)? {
        return Ok(PhotoRead {
            migrated,
            photo: None,
        });
    }
    let objects = root.join("objects");
    if !exists(&objects)? {
        return Ok(PhotoRead {
            migrated,
            photo: None,
        });
    }
    regular(&objects, true)?;
    let group = path.parent().ok_or("照片目录无效")?;
    if !exists(group)? {
        return Ok(PhotoRead {
            migrated,
            photo: None,
        });
    }
    regular(group, true)?;
    if !exists(&path)? {
        return Ok(PhotoRead {
            migrated,
            photo: None,
        });
    }
    let info = read_info(&path, true)?;
    if info.id != id {
        return Err("照片目录与 ID 不一致".into());
    }
    Ok(PhotoRead {
        migrated,
        photo: Some(info),
    })
}

pub(crate) fn original_bytes_at(root: &Path, id: &str) -> Result<(PhotoInfo, Vec<u8>), String> {
    let found = single_at(root, id)?;
    if !found.migrated {
        return Err("照片原图库尚未完成迁移".into());
    }
    let photo = found.photo.ok_or("关联照片原图缺失")?;
    if photo.size > 64 * 1024 * 1024 {
        return Err("单张照片超过当前 WebDAV 传输上限".into());
    }
    let object = object_path(root, id)?;
    check_object_parents(root, &object)?;
    let blob = object.join("original.blob");
    regular(&blob, false)?;
    if crate::file_digest(&blob)? != photo.checksum {
        return Err("关联照片原图内容校验失败".into());
    }
    let bytes = fs::read(blob).map_err(|error| error.to_string())?;
    if bytes.len() as u64 != photo.size {
        return Err("关联照片原图大小不一致".into());
    }
    Ok((photo, bytes))
}

pub(crate) fn import_remote_original_at(
    root: &Path,
    photo: &PhotoInfo,
    bytes: &[u8],
) -> Result<(), String> {
    if migration_at(root)?.is_none() {
        return Err("本机照片原图库尚未完成迁移".into());
    }
    key(&photo.id)?;
    if photo.size != bytes.len() as u64
        || photo.size > 64 * 1024 * 1024
        || !valid_mime_type(&photo.mime_type)
        || photo.checksum.len() != 16
        || !photo.checksum.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("远端照片清单无效".into());
    }
    if let Some(existing) = single_at(root, &photo.id)?.photo {
        let (verified, current) = original_bytes_at(root, &photo.id)?;
        if existing != *photo || verified != *photo || current != bytes {
            return Err("本机已有同 ID 不同内容的照片，原图未覆盖".into());
        }
        return Ok(());
    }
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    let upload_id = format!("remote-{}-{nonce}", std::process::id());
    begin_at(root, &upload_id, &photo.id, photo.size, &photo.mime_type)?;
    for (index, chunk) in bytes.chunks(CHUNK_BYTES).enumerate() {
        append_at(root, &upload_id, (index * CHUNK_BYTES) as u64, chunk)?;
    }
    let finished = finish_at(root, &upload_id, &photo.checksum)?;
    if finished != *photo {
        return Err("远端照片发布后清单不一致".into());
    }
    Ok(())
}

fn store_at(root: &Path) -> Result<PhotoStore, String> {
    check_root_parent(root)?;
    if !exists(root)? {
        return Ok(PhotoStore {
            migrated: false,
            photos: vec![],
        });
    }
    regular(root, true)?;
    let mut photos = Vec::new();
    let objects = root.join("objects");
    if exists(&objects)? {
        regular(&objects, true)?;
        for group in fs::read_dir(&objects).map_err(|error| error.to_string())? {
            let group = group.map_err(|error| error.to_string())?;
            regular(&group.path(), true)?;
            for entry in fs::read_dir(group.path()).map_err(|error| error.to_string())? {
                let entry = entry.map_err(|error| error.to_string())?;
                let info = read_info(&entry.path(), true)?;
                if entry.path() != object_path(root, &info.id)? {
                    return Err("照片目录与 ID 不一致".into());
                }
                photos.push(info);
            }
        }
    }
    photos.sort_by(|a, b| a.id.cmp(&b.id));
    let migration = migration_at(root)?;
    if let Some(migration) = &migration {
        let index = root.join(format!("{}.json", migration.index_id));
        regular(&index, false)?;
        if crate::file_digest(&index)? != migration.index_checksum {
            return Err("照片迁移索引内容校验失败".into());
        }
        let expected_photos: Vec<PhotoInfo> =
            serde_json::from_slice(&fs::read(index).map_err(|error| error.to_string())?)
                .map_err(|error| format!("照片迁移索引损坏: {error}"))?;
        let mut ids = std::collections::HashSet::new();
        let by_id: std::collections::HashMap<_, _> =
            photos.iter().map(|photo| (&photo.id, photo)).collect();
        if expected_photos.iter().any(|expected| {
            !ids.insert(&expected.id) || by_id.get(&expected.id).copied() != Some(expected)
        }) {
            return Err("照片迁移清单与原图不一致".into());
        }
    }
    Ok(PhotoStore {
        migrated: migration.is_some(),
        photos,
    })
}

pub(crate) fn backup_inventory_at(root: &Path) -> Result<Option<Vec<PhotoInfo>>, String> {
    let store = store_at(root)?;
    Ok(store.migrated.then_some(store.photos))
}

pub(crate) fn verify_recovery_originals_at(root: &Path) -> Result<(), String> {
    let photos = backup_inventory_at(root)?.ok_or("恢复原图标记缺失")?;
    for photo in photos {
        let object = object_path(root, &photo.id)?;
        check_object_parents(root, &object)?;
        if crate::file_digest(&object.join("original.blob"))? != photo.checksum {
            return Err(format!("恢复原图 {} 内容校验失败", photo.id));
        }
    }
    Ok(())
}

pub(crate) fn seal_recovery_at(
    root: &Path,
    backup_id: &str,
    restore_id: &str,
) -> Result<(), String> {
    if !crate::safe_backup_name(backup_id) || !crate::sync_queue::valid_restore_id(restore_id) {
        return Err("恢复照片标记无效".into());
    }
    prepare_root(root)?;
    let store = store_at(root)?;
    for photo in &store.photos {
        let source = object_path(root, &photo.id)?;
        check_object_parents(root, &source)?;
        if crate::file_digest(&source.join("original.blob"))? != photo.checksum {
            return Err(format!("恢复照片 {} 内容校验失败", photo.id));
        }
    }
    if store.migrated {
        return Ok(());
    }
    let index_id = format!("recovery-index-{restore_id}");
    let index = root.join(format!("{index_id}.json"));
    crate::backup_restore::write_same(
        &index,
        &serde_json::to_vec(&store.photos).map_err(|e| e.to_string())?,
    )?;
    let marker = Migration {
        version: 1,
        backup_id: backup_id.into(),
        index_id,
        index_checksum: crate::file_digest(&index)?,
    };
    crate::backup_restore::write_same(
        &root.join("migration.json"),
        &serde_json::to_vec(&marker).map_err(|e| e.to_string())?,
    )?;
    sync_dir(root)?;
    if let Some(parent) = root.parent() {
        sync_dir(parent)?;
    }
    if !store_at(root)?.migrated {
        return Err("恢复照片标记未完成".into());
    }
    Ok(())
}

/// Originals are immutable after publication. Copy outside the record lock, then verify every byte.
pub(crate) fn copy_backup_original_at(
    root: &Path,
    photo: &PhotoInfo,
    target: &Path,
) -> Result<(), String> {
    let source = object_path(root, &photo.id)?;
    check_object_parents(root, &source)?;
    if read_info(&source, true)? != *photo {
        return Err("备份期间照片信息发生变化".into());
    }
    regular(target, false)?;
    let size = fs::copy(source.join("original.blob"), target).map_err(|error| error.to_string())?;
    if size != photo.size || crate::file_digest(target)? != photo.checksum {
        return Err(format!("照片 {} 内容校验失败", photo.id));
    }
    fs::OpenOptions::new()
        .write(true)
        .open(target)
        .and_then(|file| file.sync_all())
        .map_err(|error| error.to_string())
}

fn begin_at(
    root: &Path,
    upload_id: &str,
    id: &str,
    size: u64,
    mime_type: &str,
) -> Result<(), String> {
    key(id)?;
    if size > 9_007_199_254_740_991 || !valid_mime_type(mime_type) {
        return Err("照片格式无效".into());
    }
    let partial = staging_path(root, upload_id)?;
    prepare_root(root)?;
    mkdir(&root.join("objects"))?;
    mkdir(&root.join("staging"))?;
    mkdir(partial.parent().ok_or("照片临时目录无效")?)?;
    fs::create_dir(&partial).map_err(|error| error.to_string())?;
    mkdir(&partial)?;
    crate::write_synced(&partial.join("original.blob"), &[])?;
    let info = PhotoInfo {
        id: id.into(),
        size,
        mime_type: mime_type.into(),
        checksum: String::new(),
    };
    crate::write_synced(
        &partial.join("photo.json"),
        &serde_json::to_vec(&info).map_err(|error| error.to_string())?,
    )?;
    sync_dir(&partial)?;
    sync_dir(partial.parent().ok_or("照片临时目录无效")?)?;
    sync_dir(&root.join("staging"))?;
    sync_dir(root)?;
    if let Some(parent) = root.parent() {
        sync_dir(parent)?;
    }
    Ok(())
}

fn append_at(root: &Path, upload_id: &str, offset: u64, bytes: &[u8]) -> Result<(), String> {
    let partial = staging_path(root, upload_id)?;
    check_staging_parents(root, &partial)?;
    let info = read_info(&partial, false)?;
    if bytes.len() > CHUNK_BYTES || offset > info.size || bytes.len() as u64 > info.size - offset {
        return Err("照片分块大小无效".into());
    }
    let path = partial.join("original.blob");
    if fs::metadata(&path)
        .map_err(|error| error.to_string())?
        .len()
        != offset
    {
        return Err("照片分块偏移不一致".into());
    }
    let mut file = fs::OpenOptions::new()
        .append(true)
        .open(path)
        .map_err(|error| error.to_string())?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|error| error.to_string())
}

pub(crate) fn same_bytes(first: &Path, second: &Path) -> Result<bool, String> {
    let mut a = fs::File::open(first).map_err(|error| error.to_string())?;
    let mut b = fs::File::open(second).map_err(|error| error.to_string())?;
    let mut left = [0; 64 * 1024];
    let mut right = [0; 64 * 1024];
    loop {
        let count = a.read(&mut left).map_err(|error| error.to_string())?;
        if count == 0 {
            return Ok(b.read(&mut right).map_err(|error| error.to_string())? == 0);
        }
        if b.read_exact(&mut right[..count]).is_err() || left[..count] != right[..count] {
            return Ok(false);
        }
    }
}

fn finish_at(root: &Path, upload_id: &str, expected_checksum: &str) -> Result<PhotoInfo, String> {
    let partial = staging_path(root, upload_id)?;
    check_staging_parents(root, &partial)?;
    let mut info = read_info(&partial, false)?;
    let blob = partial.join("original.blob");
    if fs::metadata(&blob)
        .map_err(|error| error.to_string())?
        .len()
        != info.size
    {
        return Err("照片尚未完整写入".into());
    }
    info.checksum = crate::file_digest(&blob)?;
    if info.checksum != expected_checksum {
        return Err("照片内容校验失败".into());
    }
    crate::write_synced(
        &partial.join("photo.json"),
        &serde_json::to_vec(&info).map_err(|error| error.to_string())?,
    )?;
    sync_dir(&partial)?;
    let target = object_path(root, &info.id)?;
    regular(&root.join("objects"), true)?;
    mkdir(target.parent().ok_or("照片目录无效")?)?;
    if exists(&target)? {
        if read_info(&target, true)? != info || !same_bytes(&target.join("original.blob"), &blob)? {
            return Err("相同照片 ID 已有不同内容，原图未覆盖".into());
        }
        return Ok(info);
    }
    fs::rename(&partial, &target).map_err(|error| error.to_string())?;
    sync_dir(target.parent().ok_or("照片目录无效")?)?;
    sync_dir(&root.join("objects"))?;
    sync_dir(&root.join("staging"))?;
    sync_dir(partial.parent().ok_or("照片临时目录无效")?)?;
    Ok(info)
}

pub(crate) fn import_backup_at(root: &Path, backups: &Path, backup_id: &str) -> Result<(), String> {
    if store_at(root)?.migrated {
        return Ok(());
    }
    let backup = crate::verify_backup_at(backups, backup_id)?;
    let manifest = crate::read_backup_manifest(&backup)?;
    let checksums: crate::BackupChecksums = serde_json::from_slice(
        &fs::read(backup.join("checksums.json")).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    let mut photos = Vec::new();
    for (index, photo) in crate::backup_photos(&manifest.snapshot)?
        .into_iter()
        .enumerate()
    {
        let upload_id = format!(
            "migration-{}-{index}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|error| error.to_string())?
                .as_nanos()
        );
        let mime_type = manifest.snapshot["photos"][index]["mimeType"]
            .as_str()
            .ok_or("备份照片类型缺失")?;
        let source = backup.join("photos").join(format!("{}.blob", photo.id));
        let expected_checksum = &checksums
            .photos
            .iter()
            .find(|(id, _)| id == &photo.id)
            .ok_or("备份照片校验值缺失")?
            .1;
        regular(&source, false)?;
        let target = object_path(root, &photo.id)?;
        if exists(&target)? {
            check_object_parents(root, &target)?;
            let existing = read_info(&target, true)?;
            if existing.id != photo.id
                || existing.size != photo.size
                || existing.mime_type != mime_type
                || expected_checksum != &existing.checksum
                || !same_bytes(&source, &target.join("original.blob"))?
            {
                return Err("相同照片 ID 已有不同内容，原图未覆盖".into());
            }
            photos.push(existing);
            continue;
        }
        begin_at(root, &upload_id, &photo.id, photo.size, mime_type)?;
        fs::copy(
            &source,
            staging_path(root, &upload_id)?.join("original.blob"),
        )
        .map_err(|error| error.to_string())?;
        fs::OpenOptions::new()
            .write(true)
            .open(staging_path(root, &upload_id)?.join("original.blob"))
            .and_then(|file| file.sync_all())
            .map_err(|error| error.to_string())?;
        photos.push(finish_at(root, &upload_id, expected_checksum)?);
    }
    crate::verify_backup_at(backups, backup_id)?;
    prepare_root(root)?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    let index_id = format!("migration-index-{stamp}");
    let index_path = root.join(format!("{index_id}.json"));
    crate::write_synced(
        &index_path,
        &serde_json::to_vec(&photos).map_err(|error| error.to_string())?,
    )?;
    let migration = Migration {
        version: 1,
        backup_id: backup_id.into(),
        index_id,
        index_checksum: crate::file_digest(&index_path)?,
    };
    let temporary = root.join(format!(
        "migration-{}.tmp",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_nanos()
    ));
    crate::write_synced(
        &temporary,
        &serde_json::to_vec(&migration).map_err(|error| error.to_string())?,
    )?;
    link_or_publish_new(&temporary, &root.join("migration.json")).map_err(|error| error.to_string())?;
    sync_dir(root)?;
    if let Some(parent) = root.parent() {
        sync_dir(parent)?;
    }
    store_at(root)?;
    Ok(())
}

/// Restore copies get fresh IDs, so a damaged existing original is never overwritten.
pub(crate) fn copy_original_at(
    root: &Path,
    id: &str,
    size: u64,
    mime_type: &str,
    source: &Path,
    checksum: &str,
) -> Result<(), String> {
    regular(source, false)?;
    let target = object_path(root, id)?;
    if exists(&target)? {
        check_object_parents(root, &target)?;
        let existing = read_info(&target, true)?;
        if existing.id != id
            || existing.size != size
            || existing.mime_type != mime_type
            || existing.checksum != checksum
            || !same_bytes(source, &target.join("original.blob"))?
        {
            return Err("恢复照片与已有副本不同".into());
        }
        return Ok(());
    }
    let upload_id = format!(
        "restore-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_nanos()
    );
    begin_at(root, &upload_id, id, size, mime_type)?;
    let temporary = staging_path(root, &upload_id)?.join("original.blob");
    fs::copy(source, &temporary).map_err(|error| error.to_string())?;
    fs::OpenOptions::new()
        .write(true)
        .open(&temporary)
        .and_then(|file| file.sync_all())
        .map_err(|error| error.to_string())?;
    finish_at(root, &upload_id, checksum)?;
    Ok(())
}

/// Import an already-written local temporary file (e.g. copied from Android ContentResolver)
/// into the immutable photo store with checksum verification.
#[cfg_attr(not(any(target_os = "android", test)), allow(dead_code))]
pub(crate) fn import_temp_file_at(
    root: &Path,
    id: &str,
    mime_type: &str,
    source: &Path,
    max_bytes: u64,
) -> Result<PhotoInfo, String> {
    regular(source, false)?;
    let size = fs::metadata(source)
        .map_err(|error| error.to_string())?
        .len();
    if size == 0 {
        return Err("图片文件为空或无法读取".into());
    }
    if size > max_bytes {
        return Err("单张照片超过允许大小限制".into());
    }
    let checksum = crate::file_digest(source)?;
    let upload_id = format!(
        "import-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_nanos()
    );
    begin_at(root, &upload_id, id, size, mime_type)?;
    let temporary = staging_path(root, &upload_id)?.join("original.blob");
    fs::copy(source, &temporary).map_err(|error| error.to_string())?;
    fs::OpenOptions::new()
        .write(true)
        .open(&temporary)
        .and_then(|file| file.sync_all())
        .map_err(|error| error.to_string())?;
    finish_at(root, &upload_id, &checksum)
}

#[tauri::command]
pub async fn is_local_photo_migration_complete(
    app: AppHandle,
    state: State<'_, SyncQueueState>,
) -> Result<bool, String> {
    let _guard = state.0.lock().map_err(|_| "照片存储锁失败")?;
    Ok(migration_at(&photo_root(&app)?)?.is_some())
}

#[tauri::command]
pub async fn read_local_photo_info(
    app: AppHandle,
    state: State<'_, SyncQueueState>,
    photo_id: String,
) -> Result<PhotoRead, String> {
    let _guard = state.0.lock().map_err(|_| "照片存储锁失败")?;
    single_at(&photo_root(&app)?, &photo_id)
}

pub(crate) fn ensure_references(root: &Path, drafts: &[serde_json::Value]) -> Result<(), String> {
    for draft in drafts {
        if !matches!(draft["kind"].as_str(), Some("plan" | "memo" | "visit")) || draft["operation"] != "put" {
            continue;
        }
        if let Some(ids) = draft["value"]["photoIds"].as_array() {
            for id in ids {
                let id = id.as_str().ok_or("照片引用无效")?;
                let path = object_path(root, id)?;
                check_object_parents(root, &path)?;
                let info = read_info(&path, true)?;
                if info.id != id
                    || crate::file_digest(&path.join("original.blob"))? != info.checksum
                {
                    return Err(format!("照片 {id} 内容校验失败，记录未提交"));
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn read_local_photo_store(
    app: AppHandle,
    state: State<'_, SyncQueueState>,
) -> Result<PhotoStore, String> {
    let _guard = state.0.lock().map_err(|_| "照片存储锁失败")?;
    store_at(&photo_root(&app)?)
}

#[tauri::command]
pub async fn begin_local_photo(
    app: AppHandle,
    state: State<'_, SyncQueueState>,
    upload_id: String,
    photo_id: String,
    size: u64,
    mime_type: String,
) -> Result<(), String> {
    let _guard = state.0.lock().map_err(|_| "照片存储锁失败")?;
    begin_at(&photo_root(&app)?, &upload_id, &photo_id, size, &mime_type)
}

#[tauri::command]
pub async fn append_local_photo(
    app: AppHandle,
    state: State<'_, SyncQueueState>,
    upload_id: String,
    offset: u64,
    bytes: Vec<u8>,
) -> Result<(), String> {
    let _guard = state.0.lock().map_err(|_| "照片存储锁失败")?;
    append_at(&photo_root(&app)?, &upload_id, offset, &bytes)
}

#[tauri::command]
pub async fn finish_local_photo(
    app: AppHandle,
    state: State<'_, SyncQueueState>,
    upload_id: String,
    checksum: String,
) -> Result<PhotoInfo, String> {
    let _guard = state.0.lock().map_err(|_| "照片存储锁失败")?;
    finish_at(&photo_root(&app)?, &upload_id, &checksum)
}

#[tauri::command]
pub async fn read_local_photo_chunk(
    app: AppHandle,
    state: State<'_, SyncQueueState>,
    photo_id: String,
    offset: u64,
) -> Result<Vec<u8>, String> {
    let _guard = state.0.lock().map_err(|_| "照片存储锁失败")?;
    let root = photo_root(&app)?;
    regular(&root, true)?;
    regular(&root.join("objects"), true)?;
    let path = object_path(&root, &photo_id)?;
    regular(path.parent().ok_or("照片目录无效")?, true)?;
    let info = read_info(&path, true)?;
    if info.id != photo_id || offset > info.size {
        return Err("照片读取偏移或 ID 无效".into());
    }
    let mut file = fs::File::open(path.join("original.blob")).map_err(|error| error.to_string())?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|error| error.to_string())?;
    let mut bytes = vec![0; CHUNK_BYTES.min((info.size - offset) as usize)];
    file.read_exact(&mut bytes)
        .map_err(|error| error.to_string())?;
    Ok(bytes)
}

#[tauri::command]
pub async fn migrate_local_photos_from_backup(
    app: AppHandle,
    state: State<'_, SyncQueueState>,
    backup_id: String,
) -> Result<(), String> {
    let _guard = state.0.lock().map_err(|_| "照片存储锁失败")?;
    import_backup_at(&photo_root(&app)?, &crate::backup_root(&app)?, &backup_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn temp(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "memos-photo-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }
    fn put(root: &Path, upload: &str, id: &str, bytes: &[u8]) -> PhotoInfo {
        begin_at(root, upload, id, bytes.len() as u64, "image/png").unwrap();
        for (index, chunk) in bytes.chunks(CHUNK_BYTES).enumerate() {
            append_at(root, upload, (index * CHUNK_BYTES) as u64, chunk).unwrap();
        }
        let checksum =
            crate::file_digest(&staging_path(root, upload).unwrap().join("original.blob")).unwrap();
        finish_at(root, upload, &checksum).unwrap()
    }
    fn backup(base: &Path, bytes: &[u8]) -> (PathBuf, String) {
        let root = base.join("backups");
        let source = base.join("markdown");
        fs::create_dir_all(&source).unwrap();
        let snapshot = serde_json::json!({"format":"memos-local-backup-v1", "savedMemos":[], "todoItems":[], "planItems":[], "planTags":[], "photos":[{"id":"photo-1", "size":bytes.len(), "mimeType":"image/png"}]});
        let id = crate::begin_backup_at(&root, &source, snapshot).unwrap();
        for (index, chunk) in bytes.chunks(CHUNK_BYTES).enumerate() {
            crate::append_backup_photo_at(
                &root,
                &id,
                "photo-1",
                (index * CHUNK_BYTES) as u64,
                chunk,
            )
            .unwrap();
        }
        crate::finish_backup_at(&root, &id).unwrap();
        (root, id)
    }

    #[test]
    fn interrupted_or_bad_chunks_never_publish_and_a_new_upload_can_retry() {
        let root = temp("retry");
        begin_at(&root, "interrupted", "p", 3, "image/png").unwrap();
        append_at(&root, "interrupted", 0, &[1, 2]).unwrap();
        assert!(append_at(&root, "interrupted", 0, &[3]).is_err());
        assert!(append_at(&root, "interrupted", 2, &[3, 4]).is_err());
        assert!(finish_at(&root, "interrupted", "wrong").is_err());
        assert!(store_at(&root).unwrap().photos.is_empty());
        let info = put(&root, "retry", "p", &[1, 2, 3]);
        assert_eq!(store_at(&root).unwrap().photos, vec![info]);
        assert!(staging_path(&root, "interrupted").unwrap().exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn immutable_ids_are_idempotent_and_distinct_on_case_insensitive_filesystems() {
        let root = temp("identity");
        let info = put(&root, "a", "CON", b"abc");
        assert_eq!(info.checksum, "e71fa2190541574b");
        assert_eq!(put(&root, "b", "CON", b"abc"), info);
        begin_at(&root, "c", "CON", 3, "image/png").unwrap();
        append_at(&root, "c", 0, b"bad").unwrap();
        let checksum =
            crate::file_digest(&staging_path(&root, "c").unwrap().join("original.blob")).unwrap();
        assert!(finish_at(&root, "c", &checksum)
            .unwrap_err()
            .contains("未覆盖"));
        put(&root, "d", "con", b"other");
        put(&root, "e", &"A".repeat(128), b"long-id");
        assert_eq!(store_at(&root).unwrap().photos.len(), 3);
        assert!(key("../outside").is_err());
        assert!(staging_path(&root, "../escape").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn original_larger_than_two_chunks_reopens_with_exact_bytes() {
        let root = temp("large");
        let bytes: Vec<u8> = (0..700 * 1024).map(|index| (index % 251) as u8).collect();
        let info = put(&root, "a", "large", &bytes);
        assert_eq!(
            fs::read(object_path(&root, "large").unwrap().join("original.blob")).unwrap(),
            bytes
        );
        assert_eq!(store_at(&root).unwrap().photos, vec![info]);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn migration_requires_verified_backup_and_detects_missing_originals_without_fallback() {
        let base = temp("migration");
        let root = base.join("photos/v1");
        let (backups, id) = backup(&base, &[1, 2, 3]);
        let source = backups.join(&id).join("photos/photo-1.blob");
        fs::write(&source, [1, 2, 4]).unwrap();
        assert!(import_backup_at(&root, &backups, &id).is_err());
        assert!(!store_at(&root).unwrap().migrated);
        fs::write(&source, [1, 2, 3]).unwrap();
        // Simulate an interrupted import: original published, migration marker not yet published.
        put(&root, "partial-migration", "photo-1", &[1, 2, 3]);
        import_backup_at(&root, &backups, &id).unwrap();
        import_backup_at(&root, &backups, &id).unwrap();
        assert!(store_at(&root).unwrap().migrated);
        assert_eq!(store_at(&root).unwrap().photos.len(), 1);
        assert_eq!(fs::read(&source).unwrap(), vec![1, 2, 3]);
        fs::remove_dir_all(object_path(&root, "photo-1").unwrap()).unwrap();
        assert!(store_at(&root).is_err());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn migration_will_not_replace_an_existing_different_original() {
        let base = temp("migration-conflict");
        let root = base.join("photos/v1");
        let (backups, id) = backup(&base, &[1, 2, 3]);
        put(&root, "a", "photo-1", &[4, 5, 6]);
        assert!(import_backup_at(&root, &backups, &id)
            .unwrap_err()
            .contains("未覆盖"));
        assert!(!store_at(&root).unwrap().migrated);
        assert_eq!(
            fs::read(object_path(&root, "photo-1").unwrap().join("original.blob")).unwrap(),
            vec![4, 5, 6]
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn corrupted_or_missing_originals_cannot_be_referenced_by_a_new_plan_version() {
        let root = temp("references");
        put(&root, "a", "p", &[1, 2, 3]);
        let draft =
            serde_json::json!({"kind":"plan", "operation":"put", "value":{"photoIds":["p"]}});
        ensure_references(&root, &[draft.clone()]).unwrap();
        fs::write(
            object_path(&root, "p").unwrap().join("original.blob"),
            [1, 2, 4],
        )
        .unwrap();
        assert!(ensure_references(&root, &[draft.clone()])
            .unwrap_err()
            .contains("未提交"));
        fs::remove_dir_all(object_path(&root, "p").unwrap()).unwrap();
        assert!(ensure_references(&root, &[draft]).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_cannot_replace_published_originals() {
        let root = temp("symlink");
        put(&root, "a", "p", &[1, 2, 3]);
        let blob = object_path(&root, "p").unwrap().join("original.blob");
        fs::remove_file(&blob).unwrap();
        std::os::unix::fs::symlink("/etc/passwd", &blob).unwrap();
        assert!(store_at(&root).unwrap_err().contains("链接"));
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn symlink_ancestors_and_broken_migration_links_are_rejected_before_mutation() {
        let base = temp("ancestor-links");
        let outside = base.join("outside");
        fs::create_dir_all(&outside).unwrap();
        let root = base.join("photos/v1");
        std::os::unix::fs::symlink(&outside, base.join("photos")).unwrap();
        assert!(begin_at(&root, "u", "p", 3, "image/png")
            .unwrap_err()
            .contains("链接"));
        assert!(fs::read_dir(&outside).unwrap().next().is_none());
        fs::remove_file(base.join("photos")).unwrap();
        begin_at(&root, "u", "p", 3, "image/png").unwrap();
        append_at(&root, "u", 0, &[1, 2, 3]).unwrap();
        let checksum =
            crate::file_digest(&staging_path(&root, "u").unwrap().join("original.blob")).unwrap();
        fs::rename(root.join("objects"), root.join("old-objects")).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("objects")).unwrap();
        assert!(finish_at(&root, "u", &checksum)
            .unwrap_err()
            .contains("链接"));
        assert!(fs::read_dir(&outside).unwrap().next().is_none());
        fs::remove_file(root.join("objects")).unwrap();
        fs::rename(root.join("old-objects"), root.join("objects")).unwrap();
        let partial = staging_path(&root, "u").unwrap();
        let group = partial.parent().unwrap();
        fs::rename(group, root.join("old-staging-group")).unwrap();
        std::os::unix::fs::symlink(&outside, group).unwrap();
        assert!(append_at(&root, "u", 3, &[]).unwrap_err().contains("链接"));
        fs::remove_file(group).unwrap();
        std::os::unix::fs::symlink(base.join("missing"), root.join("migration.json")).unwrap();
        assert!(store_at(&root).unwrap_err().contains("链接"));
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn noncanonical_mime_cannot_poison_backups_and_single_reads_do_not_scan_other_photos() {
        let root = temp("mime-and-read");
        for mime in ["image/PNG", "image/png\n", "image/png\u{7f}", "text/plain"] {
            assert!(begin_at(&root, "bad", "p", 1, mime).is_err());
        }
        put(&root, "a", "one", &[1, 2, 3]);
        put(&root, "b", "two", &[4, 5, 6]);
        fs::write(
            object_path(&root, "two").unwrap().join("photo.json"),
            b"invalid",
        )
        .unwrap();
        assert_eq!(single_at(&root, "one").unwrap().photo.unwrap().size, 3);
        assert!(migration_at(&root).unwrap().is_none());
        assert!(store_at(&root).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn migration_of_an_empty_photo_library_is_complete_and_its_index_is_validated() {
        let base = temp("empty");
        let root = base.join("photos/v1");
        let source = base.join("markdown");
        fs::create_dir_all(&source).unwrap();
        let backups = base.join("backups");
        let snapshot = serde_json::json!({"format":"memos-local-backup-v1", "savedMemos":[], "todoItems":[], "planItems":[], "planTags":[], "photos":[]});
        let id = crate::begin_backup_at(&backups, &source, snapshot).unwrap();
        crate::finish_backup_at(&backups, &id).unwrap();
        import_backup_at(&root, &backups, &id).unwrap();
        assert!(store_at(&root).unwrap().migrated);
        assert!(store_at(&root).unwrap().photos.is_empty());
        let index_id = migration_at(&root).unwrap().unwrap().index_id;
        fs::write(root.join(format!("{index_id}.json")), b"{}").unwrap();
        assert!(store_at(&root).unwrap_err().contains("索引内容校验失败"));
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn import_temp_file_publishes_verified_immutable_original() {
        let base = temp("import-temp");
        let root = base.join("photos/v1");
        let tmp = base.join("memos-photo-test.tmp");
        fs::create_dir_all(&base).unwrap();
        let bytes = vec![0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5];
        fs::write(&tmp, &bytes).unwrap();
        let info = import_temp_file_at(&root, "ap-test-1", "image/jpeg", &tmp, 1024).unwrap();
        assert_eq!(info.id, "ap-test-1");
        assert_eq!(info.size, bytes.len() as u64);
        assert_eq!(info.mime_type, "image/jpeg");
        assert_eq!(single_at(&root, "ap-test-1").unwrap().photo, Some(info));
        fs::remove_dir_all(base).unwrap();
    }
}
