use std::fs;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use image::{DynamicImage, ImageFormat, ImageReader, Limits};
use sha2::{Digest, Sha256};

use crate::wechat::{AVATAR_MAX_BYTES, RemoteImage};

const AVATAR_THUMBNAIL_EDGE: u32 = 128;
const AVATAR_SOURCE_MAX_EDGE: u32 = 4_096;
const AVATAR_DECODE_MAX_BYTES: u64 = 64 * 1024 * 1024;
const AVATAR_MISS_TTL: Duration = Duration::from_secs(15 * 60);
const CACHE_VERSION: &[u8] = b"avatar-thumbnail-v1";

pub(crate) fn prepare_thumbnail(image: RemoteImage) -> RemoteImage {
    let format = match image.content_type {
        "image/gif" => ImageFormat::Gif,
        "image/jpeg" => ImageFormat::Jpeg,
        "image/png" => ImageFormat::Png,
        "image/webp" => ImageFormat::WebP,
        _ => return image,
    };
    let Ok(decoded) = decode(&image.bytes, format) else {
        return image;
    };
    let thumbnail = decoded.thumbnail(AVATAR_THUMBNAIL_EDGE, AVATAR_THUMBNAIL_EDGE);
    let mut encoded = Cursor::new(Vec::new());
    if thumbnail.write_to(&mut encoded, ImageFormat::Png).is_err() {
        return image;
    }
    let bytes = encoded.into_inner();
    if bytes.is_empty() || bytes.len() > AVATAR_MAX_BYTES {
        return image;
    }
    RemoteImage {
        bytes,
        content_type: "image/png",
    }
}

pub(crate) fn read(root: &Path, account_id: &str, source: &str) -> Option<RemoteImage> {
    let path = cache_path(root, account_id, source);
    let metadata = fs::metadata(&path).ok()?;
    if metadata.len() == 0 || metadata.len() > AVATAR_MAX_BYTES as u64 {
        let _ = fs::remove_file(path);
        return None;
    }
    let bytes = fs::read(&path).ok()?;
    let decoded = decode(&bytes, ImageFormat::Png).ok()?;
    if decoded.width() > AVATAR_THUMBNAIL_EDGE || decoded.height() > AVATAR_THUMBNAIL_EDGE {
        let _ = fs::remove_file(path);
        return None;
    }
    Some(RemoteImage {
        bytes,
        content_type: "image/png",
    })
}

pub(crate) fn write(
    root: &Path,
    account_id: &str,
    source: &str,
    image: &RemoteImage,
) -> std::io::Result<()> {
    if image.content_type != "image/png" || image.bytes.is_empty() {
        return Ok(());
    }
    let Ok(decoded) = decode(&image.bytes, ImageFormat::Png) else {
        return Ok(());
    };
    if decoded.width() > AVATAR_THUMBNAIL_EDGE || decoded.height() > AVATAR_THUMBNAIL_EDGE {
        return Ok(());
    }
    let final_path = cache_path(root, account_id, source);
    if final_path.exists() {
        return Ok(());
    }
    let parent = final_path.parent().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "avatar cache path")
    })?;
    fs::create_dir_all(parent)?;
    let mut random = [0_u8; 8];
    getrandom::fill(&mut random).map_err(|error| std::io::Error::other(error.to_string()))?;
    let temporary = parent.join(format!(".avatar-{}.tmp", hex::encode(random)));
    let result = (|| {
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temporary)?;
        file.write_all(&image.bytes)?;
        file.sync_all()?;
        match fs::rename(&temporary, &final_path) {
            Ok(()) => Ok(()),
            Err(_) if final_path.exists() => Ok(()),
            Err(error) => Err(error),
        }
    })();
    let _ = fs::remove_file(temporary);
    result
}

pub(crate) fn recent_miss(root: &Path, account_id: &str, source: &str) -> bool {
    let path = miss_path(root, account_id, source);
    let Ok(metadata) = fs::metadata(&path) else {
        return false;
    };
    if metadata.is_file()
        && metadata
            .modified()
            .map(|modified| modified.elapsed().unwrap_or_default() <= AVATAR_MISS_TTL)
            .unwrap_or(false)
    {
        return true;
    }
    let _ = fs::remove_file(path);
    false
}

pub(crate) fn record_miss(root: &Path, account_id: &str, source: &str) -> std::io::Result<()> {
    let path = miss_path(root, account_id, source);
    let parent = path.parent().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "avatar miss cache path")
    })?;
    fs::create_dir_all(parent)?;
    fs::File::create(path)?.sync_all()
}

fn cache_path(root: &Path, account_id: &str, source: &str) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(CACHE_VERSION);
    hasher.update([0]);
    hasher.update(account_id.as_bytes());
    hasher.update([0]);
    hasher.update(source.as_bytes());
    root.join("cache/avatars")
        .join(format!("{}.png", hex::encode(hasher.finalize())))
}

fn miss_path(root: &Path, account_id: &str, source: &str) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(CACHE_VERSION);
    hasher.update(b"\0missing\0");
    hasher.update(account_id.as_bytes());
    hasher.update([0]);
    hasher.update(source.as_bytes());
    root.join("cache/avatars/missing")
        .join(format!("{}.miss", hex::encode(hasher.finalize())))
}

fn decode(bytes: &[u8], format: ImageFormat) -> image::ImageResult<DynamicImage> {
    let mut limits = Limits::default();
    limits.max_image_width = Some(AVATAR_SOURCE_MAX_EDGE);
    limits.max_image_height = Some(AVATAR_SOURCE_MAX_EDGE);
    limits.max_alloc = Some(AVATAR_DECODE_MAX_BYTES);
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(limits);
    reader.decode()
}
