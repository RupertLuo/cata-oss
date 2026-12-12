use codex_utils_absolute_path::AbsolutePathBuf;
use schemars::JsonSchema;
use serde::Deserialize;
use serde::Serialize;
use thiserror::Error;

use crate::MAX_REFERENCE_IMAGES;
use crate::SEEDREAM_MODEL;

const MIN_PIXELS: u64 = 921_600;
const MAX_PIXELS: u64 = 4_624_220;

const PRESETS: &[(&str, &str, &str)] = &[
    ("1K", "1:1", "1024x1024"),
    ("1K", "4:3", "1152x864"),
    ("1K", "3:4", "864x1152"),
    ("1K", "16:9", "1424x800"),
    ("1K", "9:16", "800x1424"),
    ("1K", "3:2", "1248x832"),
    ("1K", "2:3", "832x1248"),
    ("1K", "21:9", "1568x672"),
    ("2K", "1:1", "2048x2048"),
    ("2K", "4:3", "2368x1776"),
    ("2K", "3:4", "1776x2368"),
    ("2K", "16:9", "2816x1584"),
    ("2K", "9:16", "1584x2816"),
    ("2K", "3:2", "2496x1664"),
    ("2K", "2:3", "1664x2496"),
    ("2K", "21:9", "3136x1344"),
];

const STANDARD_PRESETS: &[(&str, &str)] = &[
    ("auto", "1536x1536"),
    ("1:1", "1536x1536"),
    ("4:3", "1728x1296"),
    ("3:4", "1296x1728"),
    ("16:9", "2048x1152"),
    ("9:16", "1152x2048"),
    ("3:2", "1872x1248"),
    ("2:3", "1248x1872"),
    ("21:9", "2240x960"),
];

const ASPECT_RATIOS: &[&str] = &["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9"];

#[derive(Clone, Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ImagegenArgs {
    pub prompt: String,
    #[schemars(length(max = 10))]
    pub referenced_image_paths: Option<Vec<AbsolutePathBuf>>,
    #[schemars(range(min = 1, max = 10))]
    pub num_last_images_to_include: Option<usize>,
    #[serde(default = "default_auto")]
    pub size: String,
    #[serde(default = "default_auto")]
    pub aspect_ratio: String,
    #[serde(default = "default_auto")]
    pub optimize_prompt_mode: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(untagged)]
pub enum SeedreamImages {
    One(String),
    Many(Vec<String>),
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct OptimizePromptOptions {
    pub mode: &'static str,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct SeedreamRequest {
    pub model: &'static str,
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<SeedreamImages>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
    pub optimize_prompt_options: OptimizePromptOptions,
    pub response_format: &'static str,
    pub output_format: &'static str,
    pub watermark: bool,
}

#[derive(Deserialize)]
pub struct SeedreamResponse {
    #[serde(default)]
    pub data: Vec<SeedreamResult>,
    pub error: Option<SeedreamProviderError>,
}

#[derive(Deserialize)]
pub struct SeedreamResult {
    pub b64_json: Option<String>,
    pub error: Option<SeedreamProviderError>,
}

#[derive(Deserialize)]
pub struct SeedreamProviderError {}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ResolvedParameters {
    pub size: Option<String>,
    pub optimize_prompt_mode: &'static str,
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum ImageGenerationError {
    #[error("invalid image generation argument: {0}")]
    InvalidArgument(&'static str),
    #[error("managed image credential is unavailable")]
    CredentialUnavailable,
    #[error("image generation request is invalid")]
    InvalidRequest,
    #[error("managed image credential was rejected")]
    CredentialRejected,
    #[error("image generation rate limit reached")]
    RateLimited,
    #[error("image generation service is unavailable")]
    ServiceUnavailable,
    #[error("image generation provider returned an invalid response")]
    InvalidResponse,
    #[error("image reference is unavailable")]
    ReferenceUnavailable,
    #[error("image reference exceeds the size limit")]
    ReferenceTooLarge,
}

impl ImagegenArgs {
    pub fn to_request(&self, images: Vec<String>) -> Result<SeedreamRequest, ImageGenerationError> {
        self.validate_reference_arguments()?;
        if self.prompt.trim().is_empty() {
            return Err(ImageGenerationError::InvalidArgument("prompt"));
        }
        if images.len() > MAX_REFERENCE_IMAGES {
            return Err(ImageGenerationError::InvalidArgument("images"));
        }
        let parameters = self.resolve_parameters()?;
        let image = match images.len() {
            0 => None,
            1 => Some(SeedreamImages::One(
                images
                    .into_iter()
                    .next()
                    .ok_or(ImageGenerationError::InvalidArgument("images"))?,
            )),
            _ => Some(SeedreamImages::Many(images)),
        };
        Ok(SeedreamRequest {
            model: SEEDREAM_MODEL,
            prompt: self.prompt.clone(),
            image,
            size: parameters.size,
            optimize_prompt_options: OptimizePromptOptions {
                mode: parameters.optimize_prompt_mode,
            },
            response_format: "b64_json",
            output_format: "png",
            watermark: false,
        })
    }

    pub fn resolve_parameters(&self) -> Result<ResolvedParameters, ImageGenerationError> {
        let aspect_ratio = parse_aspect_ratio(&self.aspect_ratio)?;
        let size = match self.size.as_str() {
            "auto" => Some(standard_preset(&self.aspect_ratio)?.to_string()),
            tier @ ("1K" | "2K") => aspect_ratio
                .map(|_| preset(tier, &self.aspect_ratio))
                .transpose()?
                .map_or_else(|| Some(tier.to_string()), |value| Some(value.to_string())),
            explicit => {
                let (width, height) = parse_dimensions(explicit)?;
                validate_dimensions(width, height)?;
                if let Some((numerator, denominator)) = aspect_ratio {
                    let actual = f64::from(width) / f64::from(height);
                    let expected = f64::from(numerator) / f64::from(denominator);
                    if ((actual - expected).abs() / expected) > 0.01 {
                        return Err(ImageGenerationError::InvalidArgument("aspect_ratio"));
                    }
                }
                Some(explicit.to_string())
            }
        };
        let optimize_prompt_mode = match self.optimize_prompt_mode.as_str() {
            "auto" | "standard" => "standard",
            "fast" => "fast",
            _ => {
                return Err(ImageGenerationError::InvalidArgument(
                    "optimize_prompt_mode",
                ));
            }
        };
        Ok(ResolvedParameters {
            size,
            optimize_prompt_mode,
        })
    }

    fn validate_reference_arguments(&self) -> Result<(), ImageGenerationError> {
        if self.referenced_image_paths.is_some() && self.num_last_images_to_include.is_some() {
            return Err(ImageGenerationError::InvalidArgument("reference_mode"));
        }
        if let Some(paths) = &self.referenced_image_paths
            && (paths.is_empty() || paths.len() > MAX_REFERENCE_IMAGES)
        {
            return Err(ImageGenerationError::InvalidArgument(
                "referenced_image_paths",
            ));
        }
        if let Some(count) = self.num_last_images_to_include
            && !(1..=MAX_REFERENCE_IMAGES).contains(&count)
        {
            return Err(ImageGenerationError::InvalidArgument(
                "num_last_images_to_include",
            ));
        }
        Ok(())
    }
}

fn default_auto() -> String {
    "auto".to_string()
}

fn preset(tier: &str, aspect_ratio: &str) -> Result<&'static str, ImageGenerationError> {
    PRESETS
        .iter()
        .find_map(|(candidate_tier, candidate_ratio, dimensions)| {
            (*candidate_tier == tier && *candidate_ratio == aspect_ratio).then_some(*dimensions)
        })
        .ok_or(ImageGenerationError::InvalidArgument("aspect_ratio"))
}

fn standard_preset(aspect_ratio: &str) -> Result<&'static str, ImageGenerationError> {
    STANDARD_PRESETS
        .iter()
        .find_map(|(ratio, dimensions)| (*ratio == aspect_ratio).then_some(*dimensions))
        .ok_or(ImageGenerationError::InvalidArgument("aspect_ratio"))
}

fn parse_aspect_ratio(value: &str) -> Result<Option<(u32, u32)>, ImageGenerationError> {
    if value == "auto" {
        return Ok(None);
    }
    if !ASPECT_RATIOS.contains(&value) {
        return Err(ImageGenerationError::InvalidArgument("aspect_ratio"));
    }
    let (numerator, denominator) = value
        .split_once(':')
        .ok_or(ImageGenerationError::InvalidArgument("aspect_ratio"))?;
    Ok(Some((
        numerator
            .parse()
            .map_err(|_| ImageGenerationError::InvalidArgument("aspect_ratio"))?,
        denominator
            .parse()
            .map_err(|_| ImageGenerationError::InvalidArgument("aspect_ratio"))?,
    )))
}

fn parse_dimensions(value: &str) -> Result<(u32, u32), ImageGenerationError> {
    let (width, height) = value
        .split_once('x')
        .ok_or(ImageGenerationError::InvalidArgument("size"))?;
    if width.is_empty()
        || height.is_empty()
        || width.starts_with('0')
        || height.starts_with('0')
        || !width.bytes().all(|byte| byte.is_ascii_digit())
        || !height.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(ImageGenerationError::InvalidArgument("size"));
    }
    Ok((
        width
            .parse()
            .map_err(|_| ImageGenerationError::InvalidArgument("size"))?,
        height
            .parse()
            .map_err(|_| ImageGenerationError::InvalidArgument("size"))?,
    ))
}

fn validate_dimensions(width: u32, height: u32) -> Result<(), ImageGenerationError> {
    let pixels = u64::from(width)
        .checked_mul(u64::from(height))
        .ok_or(ImageGenerationError::InvalidArgument("size"))?;
    let ratio = f64::from(width) / f64::from(height);
    if !(MIN_PIXELS..=MAX_PIXELS).contains(&pixels) || !(1.0 / 16.0..=16.0).contains(&ratio) {
        return Err(ImageGenerationError::InvalidArgument("size"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::SEEDREAM_MODEL;

    fn args(size: &str, aspect_ratio: &str, optimize_prompt_mode: &str) -> ImagegenArgs {
        ImagegenArgs {
            prompt: "draw a safe fixture".to_string(),
            referenced_image_paths: None,
            num_last_images_to_include: None,
            size: size.to_string(),
            aspect_ratio: aspect_ratio.to_string(),
            optimize_prompt_mode: optimize_prompt_mode.to_string(),
        }
    }

    #[test]
    fn every_documented_tier_and_ratio_preset_is_exact() {
        for (tier, ratio, expected) in PRESETS {
            assert_eq!(
                args(tier, ratio, "auto")
                    .resolve_parameters()
                    .unwrap()
                    .size
                    .as_deref(),
                Some(*expected)
            );
        }
    }

    #[test]
    fn auto_and_prompt_optimization_are_resolved_before_serialization() {
        assert_eq!(
            args("auto", "auto", "auto").resolve_parameters().unwrap(),
            ResolvedParameters {
                size: Some("1536x1536".to_string()),
                optimize_prompt_mode: "standard"
            }
        );
        assert_eq!(
            args("1K", "auto", "standard").resolve_parameters().unwrap(),
            ResolvedParameters {
                size: Some("1K".to_string()),
                optimize_prompt_mode: "standard"
            }
        );
        assert_eq!(
            args("auto", "1:1", "fast").resolve_parameters().unwrap(),
            ResolvedParameters {
                size: Some("1536x1536".to_string()),
                optimize_prompt_mode: "fast"
            }
        );
    }

    #[test]
    fn every_auto_preset_is_concrete_and_inside_the_default_price_band() {
        const DEFAULT_PRICE_BAND_MAX_PIXELS: u64 = 2_360_000;
        let expected = [
            ("auto", "1536x1536"),
            ("1:1", "1536x1536"),
            ("4:3", "1728x1296"),
            ("3:4", "1296x1728"),
            ("16:9", "2048x1152"),
            ("9:16", "1152x2048"),
            ("3:2", "1872x1248"),
            ("2:3", "1248x1872"),
            ("21:9", "2240x960"),
        ];
        for (ratio, dimensions) in expected {
            let resolved = args("auto", ratio, "auto").resolve_parameters().unwrap();
            assert_eq!(resolved.size.as_deref(), Some(dimensions));
            let (width, height) = parse_dimensions(dimensions).unwrap();
            assert!(
                u64::from(width) * u64::from(height) <= DEFAULT_PRICE_BAND_MAX_PIXELS,
                "{ratio} exceeded the default price band"
            );
        }
        assert_eq!(
            args("2K", "4:3", "auto")
                .resolve_parameters()
                .unwrap()
                .size
                .as_deref(),
            Some("2368x1776")
        );
    }

    #[test]
    fn explicit_dimensions_enforce_pixels_ratio_and_ratio_agreement() {
        assert!(args("960x960", "auto", "auto").to_request(vec![]).is_ok());
        for invalid in ["959x959", "3000x2000", "16000x100", "0960x960", "960X960"] {
            assert_eq!(
                args(invalid, "auto", "auto").to_request(vec![]),
                Err(ImageGenerationError::InvalidArgument("size"))
            );
        }
        assert!(args("2816x1584", "16:9", "auto").to_request(vec![]).is_ok());
        assert_eq!(
            args("2048x2048", "16:9", "auto").to_request(vec![]),
            Err(ImageGenerationError::InvalidArgument("aspect_ratio"))
        );
    }

    #[test]
    fn reference_images_serialize_as_absent_string_or_ordered_array() {
        let none =
            serde_json::to_value(args("auto", "auto", "auto").to_request(vec![]).unwrap()).unwrap();
        assert!(none.get("image").is_none());
        assert!(none.get("stream").is_none());
        assert!(none.get("sequential_image_generation").is_none());
        assert!(none.get("tools").is_none());

        let one = serde_json::to_value(
            args("auto", "auto", "auto")
                .to_request(vec!["data:image/png;base64,one".to_string()])
                .unwrap(),
        )
        .unwrap();
        assert_eq!(one["image"], "data:image/png;base64,one");

        let many = serde_json::to_value(
            args("auto", "auto", "auto")
                .to_request(vec!["one".to_string(), "two".to_string()])
                .unwrap(),
        )
        .unwrap();
        assert_eq!(many["image"], json!(["one", "two"]));
        assert_eq!(many["model"], SEEDREAM_MODEL);
        assert_eq!(many["response_format"], "b64_json");
        assert_eq!(many["output_format"], "png");
        assert_eq!(many["watermark"], false);
    }

    #[test]
    fn invalid_arguments_and_unknown_fields_fail_closed() {
        let mut empty_prompt = args("auto", "auto", "auto");
        empty_prompt.prompt = "  ".to_string();
        assert_eq!(
            empty_prompt.to_request(vec![]),
            Err(ImageGenerationError::InvalidArgument("prompt"))
        );
        assert_eq!(
            args("auto", "auto", "auto").to_request(vec!["image".to_string(); 11]),
            Err(ImageGenerationError::InvalidArgument("images"))
        );
        assert!(
            serde_json::from_value::<ImagegenArgs>(json!({
                "prompt": "fixture",
                "unknown": true
            }))
            .is_err()
        );
    }
}
