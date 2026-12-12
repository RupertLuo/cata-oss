//! Validate, relocate, and deterministically compress Qwen request images.

use super::request_validation::unsupported;
use base64::Engine;
use catalyst_provider_core::error::CatalystResult;
use serde_json::Value;

/// Re-encode large inline images to a smaller JPEG so the request fits DashScope's 6 MiB body limit.
///
/// Codex prepares images for OpenAI (resize to 2048px, keep the source format), which leaves a
/// generated 2048px PNG at ~6.5 MiB base64 — over DashScope's cap on its own. This provider-specific
/// pass runs the same kind of decode/resize/re-encode Codex uses, but forces JPEG (and a smaller max
/// dimension) for oversized images.
///
/// Every decision here reads only the image it is applied to. That is what makes the pass safe to
/// re-run on each request: history is re-sent whole every turn, and a rule that consulted the other
/// images would let a later image change an earlier one's bytes and break DashScope's prefix cache
/// from that point on. See the module docs on [`crate::qwen::QWEN_IMAGE_MAX_DIMENSION`].
///
/// Fail-open: an image that cannot be decoded is left exactly as-is. Failing open on a decode error
/// risks one oversized request; rewriting or dropping it would risk every request in the thread.
pub(super) fn compress_images_for_qwen(items: &mut [Value]) {
    for item in items.iter_mut() {
        let Some(content) = item.get_mut("content").and_then(Value::as_array_mut) else {
            continue;
        };
        for part in content.iter_mut() {
            if part.get("type").and_then(Value::as_str) != Some("input_image") {
                continue;
            }
            let Some(url) = part.get("image_url").and_then(Value::as_str) else {
                continue;
            };
            if url.len() <= crate::qwen::QWEN_IMAGE_COMPRESS_THRESHOLD_BYTES {
                continue;
            }
            let Some(decoded) = decode_data_url_image(url) else {
                continue;
            };
            if let Some(compressed) = encode_image_data_url(
                &decoded,
                crate::qwen::QWEN_IMAGE_MAX_DIMENSION,
                crate::qwen::QWEN_IMAGE_JPEG_QUALITY,
            ) && compressed.len() < url.len()
                && let Some(object) = part.as_object_mut()
            {
                object.insert("image_url".to_string(), Value::String(compressed));
            }
        }
    }
}

/// Decode an inline base64 image data URL, shrink it to `QWEN_IMAGE_MAX_DIMENSION`, and re-encode as
/// JPEG. Returns `None` (leave the original) for non-data URLs, small images below the threshold, or
/// any decode/encode failure — never propagates an error into the request.
/// Decode an inline base64 image data URL. Returns `None` for remote URLs and undecodable payloads.
pub(super) fn decode_data_url_image(image_url: &str) -> Option<image::DynamicImage> {
    use base64::engine::general_purpose::STANDARD;

    let rest = image_url.strip_prefix("data:")?;
    let (_mime_and_encoding, payload) = rest.split_once(',')?;
    let bytes = STANDARD.decode(payload).ok()?;
    image::load_from_memory(&bytes).ok()
}

/// Shrink to `max_dimension` and re-encode as JPEG at `quality`.
///
/// Deterministic: fixed resize filter, fixed quality, and the source is the history item's own
/// bytes rather than the previous rung's output, so re-running this on the same image on every
/// request produces the same string every time. That is what keeps the prefix cache alive, and
/// `re_encoding_the_same_history_image_is_byte_stable` pins it.
pub(super) fn encode_image_data_url(
    decoded: &image::DynamicImage,
    max_dimension: u32,
    quality: u8,
) -> Option<String> {
    use base64::engine::general_purpose::STANDARD;
    use image::ImageEncoder as _;

    let resized = if decoded.width() > max_dimension || decoded.height() > max_dimension {
        decoded.resize(
            max_dimension,
            max_dimension,
            image::imageops::FilterType::Triangle,
        )
    } else {
        decoded.clone()
    };
    let rgb = resized.to_rgb8();
    let mut buffer = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buffer, quality)
        .write_image(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            image::ExtendedColorType::Rgb8,
        )
        .ok()?;
    Some(format!(
        "data:image/jpeg;base64,{}",
        STANDARD.encode(&buffer)
    ))
}

pub(super) fn normalize_function_output_images(
    value: &mut Value,
    path: &str,
) -> CatalystResult<Vec<Value>> {
    let Some(item) = value.as_object_mut() else {
        return Ok(Vec::new());
    };
    if item.get("type").and_then(Value::as_str) != Some("function_call_output") {
        return Ok(Vec::new());
    }
    let Some(output) = item.get_mut("output") else {
        return Ok(Vec::new());
    };
    let Some(parts) = output.as_array_mut() else {
        return Ok(Vec::new());
    };
    let mut images = Vec::new();
    for (index, part) in parts.iter().enumerate() {
        let part_path = format!("{path}.output[{index}]");
        let object = part
            .as_object()
            .ok_or_else(|| unsupported(&part_path, "must be an object"))?;
        match object.get("type").and_then(Value::as_str) {
            Some("input_text" | "output_text") => {
                object
                    .get("text")
                    .and_then(Value::as_str)
                    .ok_or_else(|| unsupported(&format!("{part_path}.text"), "must be a string"))?;
            }
            Some("input_image") => images.push(part.clone()),
            _ => {}
        }
    }
    parts.retain(|part| part.get("type").and_then(Value::as_str) != Some("input_image"));
    Ok(images)
}

pub(super) fn validate_image(value: &str, path: &str) -> CatalystResult<()> {
    if let Some(encoded) = value.strip_prefix("data:") {
        let (mime_and_encoding, payload) = encoded
            .split_once(',')
            .ok_or_else(|| unsupported(path, "contains an invalid data URL"))?;
        if !matches!(
            mime_and_encoding,
            "image/png;base64" | "image/jpeg;base64" | "image/webp;base64" | "image/gif;base64"
        ) {
            return Err(unsupported(path, "uses an unsupported image MIME type"));
        }
        if payload.len() > (crate::qwen::MAX_IMAGE_BYTES * 4 / 3 + 4) {
            return Err(unsupported(path, "exceeds the inline image size limit"));
        }
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(payload)
            .map_err(|_| unsupported(path, "contains invalid base64"))?;
        if decoded.len() > crate::qwen::MAX_IMAGE_BYTES {
            return Err(unsupported(path, "exceeds the inline image size limit"));
        }
        return Ok(());
    }
    let url = url::Url::parse(value).map_err(|_| unsupported(path, "must be an HTTP(S) URL"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(unsupported(path, "must be an HTTP(S) URL"));
    }
    Ok(())
}
