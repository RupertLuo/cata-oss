mod error_mapping;
mod image_request_adapter;
mod request_normalizer;
mod request_validation;
mod tool_alias_codec;

pub mod policy;
pub mod validator;

pub const POLICY_ID: &str = "qwen-openai-responses";
pub const API_BASE_URL: &str = "https://dashscope.aliyuncs.com/compatible-mode/v1";
pub const RESPONSES_URL: &str = "https://dashscope.aliyuncs.com/compatible-mode/v1/responses";
pub const MAX_IMAGE_BYTES: usize = 5 * 1024 * 1024;

/// The only hard limit DashScope actually imposes on a request body, measured rather than assumed:
/// 4.86 MiB of images is accepted, 6.48 MiB comes back as
/// `BadRequest.TooLarge: Exceeded limit on max bytes to request body : 6291456`.
///
/// It is not documented on either the Responses-API compatibility page or the vision page, so it is
/// pinned here with the evidence.
pub const QWEN_MAX_REQUEST_BODY_BYTES: usize = 6_291_456;

/// Codex prepares images for OpenAI — resize to 2048px, keep the source format — which can leave a
/// single lossless PNG at ~6.5 MiB of base64, over the body limit on its own. Only those are
/// re-encoded here.
///
/// Qwen's own image limits are far looser than anything we need to enforce: 10 MB per base64 image,
/// and pixels above 16384x28x28 (3584x3584) are downsampled server-side. Codex's 2048px output is
/// already well inside that, so nothing here exists for the model's benefit — only for the body
/// limit above.
///
/// A previous version added a running total across the request and replaced the oldest images that
/// no longer fit. That made an image's fate depend on how much came after it, so appending one
/// screenshot silently rewrote an image that had already been sent. DashScope matches its prefix
/// cache byte-for-byte from the start, so the cacheable prefix was truncated at that image on every
/// following turn; a production thread ran its first, image-free turn at a 65% hit rate and never
/// exceeded 15% again once a screenshot was attached. It also rules out incremental requests, which
/// require the history to be a strict prefix extension of what was sent before.
///
/// Every decision below therefore reads only the image it applies to. Same input, same bytes, no
/// matter what follows it.
pub const QWEN_IMAGE_MAX_DIMENSION: u32 = 1536;
/// Higher than it would be if this only ran on already-huge images: every image goes through it
/// now, so the quality has to hold up for the ones that were previously left alone.
pub const QWEN_IMAGE_JPEG_QUALITY: u8 = 90;

/// Images at or under this are sent as they are; anything larger is re-encoded and thereby bounded.
///
/// The threshold has to be low enough to close a gap and high enough to stay off the hot path, and
/// both halves were measured.
///
/// It was 1 MiB, which was the gap: an image just under it was bounded by nothing, so seven of
/// them summed past the 6 MiB body limit while each one passed on its own. At 400 KB, fifteen
/// images fit.
///
/// Removing it entirely was worse. Re-encoding runs on every request, not once, and a
/// 1375x869 screenshot costs 228 ms of decode, resize and encode in a debug build — 3.2 seconds
/// for a thread holding fourteen of them, on every call. What that bought was 4%: six real
/// screenshots went from 971 KB to 928 KB, and one of them grew. A typical screenshot lands near
/// 200 KB and now pays nothing, while the large images that actually shrink still get bounded.
///
/// 1536px was measured too. Transcribing a low-contrast numeric table from a UI screenshot,
/// qwen3.7-plus reads every cell correctly at 1280px and at 1024px; at 896px it misreads three
/// rows of six, and states them confidently rather than saying it cannot tell.
pub const QWEN_IMAGE_COMPRESS_THRESHOLD_BYTES: usize = 400 * 1024;
