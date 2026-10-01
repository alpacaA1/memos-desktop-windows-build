use crate::photo_store::{self, PhotoInfo};
use crate::webdav_upload::{ensure_collections, put_verified, Dav};
use std::collections::HashSet;
use std::path::Path;

fn paths(id: &str) -> Result<(String, String), String> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err("远端照片 ID 无效".into());
    }
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in id.bytes() {
        hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
    }
    let prefix = format!("MemosDesktop/v1/photos/{:02x}/{id}", hash & 0xff);
    Ok((format!("{prefix}.blob"), format!("{prefix}.json")))
}

pub(crate) fn upload_original(
    client: &mut impl Dav,
    root: &Path,
    id: &str,
    created: &mut HashSet<String>,
) -> Result<(), String> {
    let (info, bytes) = photo_store::original_bytes_at(root, id)?;
    let (blob, metadata) = paths(id)?;
    ensure_collections(client, &blob, created)?;
    put_verified(client, &blob, &bytes)?;
    put_verified(
        client,
        &metadata,
        &serde_json::to_vec(&info).map_err(|error| error.to_string())?,
    )
}

pub(crate) fn download_original(
    client: &mut impl Dav,
    root: &Path,
    id: &str,
) -> Result<(), String> {
    if photo_store::original_bytes_at(root, id).is_ok() {
        return Ok(());
    }
    let (blob, metadata) = paths(id)?;
    let response = client.request("GET", &metadata, None, false)?;
    if response.status != 200 {
        return Err(format!("远端照片清单下载失败：HTTP {}", response.status));
    }
    let info: PhotoInfo =
        serde_json::from_slice(&response.body).map_err(|_| "远端照片清单无效".to_string())?;
    if info.id != id {
        return Err("远端照片清单 ID 与引用不一致".into());
    }
    let response = client.request("GET", &blob, None, false)?;
    if response.status != 200 {
        return Err(format!("远端照片原图下载失败：HTTP {}", response.status));
    }
    photo_store::import_remote_original_at(root, &info, &response.body)
}
