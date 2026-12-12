use crate::MAX_IMAGE_BYTES;
use crate::types::AnthropicImageMediaType;
use crate::types::AnthropicImageSource;
use crate::types::AnthropicImageSourceType;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use catalyst_provider_core::error::ADAPTER_CONTENT_UNSUPPORTED;
use catalyst_provider_core::error::CatalystError;
use catalyst_provider_core::error::CatalystResult;

pub fn parse_base64_image_data_url(value: &str) -> CatalystResult<AnthropicImageSource> {
    let Some(encoded) = value.strip_prefix("data:") else {
        return Err(image_error(
            "Remote image URLs are not supported by this provider adapter.",
        ));
    };
    let Some((media_type, data)) = encoded.split_once(";base64,") else {
        return Err(image_error("Image data URL encoding is invalid."));
    };
    let media_type = match media_type {
        "image/png" => AnthropicImageMediaType::Png,
        "image/jpeg" => AnthropicImageMediaType::Jpeg,
        "image/webp" => AnthropicImageMediaType::Webp,
        "image/gif" => AnthropicImageMediaType::Gif,
        _ => return Err(image_error("Image media type is not supported.")),
    };
    if data.is_empty() {
        return Err(image_error("Image data is empty."));
    }
    let max_encoded_len = MAX_IMAGE_BYTES.div_ceil(3) * 4;
    if data.len() > max_encoded_len {
        return Err(image_error("Image exceeds the local size limit."));
    }
    let decoded = STANDARD
        .decode(data)
        .map_err(|_| image_error("Image base64 encoding is invalid."))?;
    if decoded.is_empty() {
        return Err(image_error("Image data is empty."));
    }
    if decoded.len() > MAX_IMAGE_BYTES {
        return Err(image_error("Image exceeds the local size limit."));
    }
    Ok(AnthropicImageSource {
        r#type: AnthropicImageSourceType::Base64,
        media_type,
        data: data.to_string(),
    })
}

fn image_error(message: &str) -> CatalystError {
    CatalystError::new(
        ADAPTER_CONTENT_UNSUPPORTED,
        message,
        Some("Attach a supported base64 image and retry.".to_string()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::MAX_IMAGE_BYTES;
    use crate::types::AnthropicImageMediaType;
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;

    #[test]
    fn parses_each_supported_base64_image_type() {
        let cases = [
            ("image/png", AnthropicImageMediaType::Png),
            ("image/jpeg", AnthropicImageMediaType::Jpeg),
            ("image/webp", AnthropicImageMediaType::Webp),
            ("image/gif", AnthropicImageMediaType::Gif),
        ];
        for (mime, expected) in cases {
            let source = parse_base64_image_data_url(&format!(
                "data:{mime};base64,{}",
                STANDARD.encode(b"image")
            ))
            .unwrap();
            assert_eq!(source.media_type, expected);
            assert_eq!(source.data, STANDARD.encode(b"image"));
        }
    }

    #[test]
    fn rejects_urls_bad_mime_bad_base64_empty_and_oversized_images_without_echoing_input() {
        const SECRET: &str = "seeded-image-marker-7f3c";
        for invalid in [
            "https://example.com/image.png".to_string(),
            format!("data:image/svg+xml;base64,{SECRET}"),
            format!("data:image/png;base64,{SECRET}"),
            "data:image/png;base64,".to_string(),
        ] {
            let error = parse_base64_image_data_url(&invalid).unwrap_err();
            assert!(!format!("{error:?}\n{error}").contains(SECRET));
            assert!(!format!("{error:?}\n{error}").contains(&invalid));
        }

        let oversized = STANDARD.encode(vec![0u8; MAX_IMAGE_BYTES + 1]);
        assert!(
            parse_base64_image_data_url(&format!("data:image/png;base64,{oversized}")).is_err()
        );
    }
}
