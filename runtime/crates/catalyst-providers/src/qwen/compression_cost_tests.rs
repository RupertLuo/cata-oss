use crate::qwen::image_request_adapter::compress_images_for_qwen;
use serde_json::json;

/// Screenshots stay off the re-encoding path, and a real generated image proves why it exists.
///
/// The fixture is an actual image-tool output — 2048x1152, 4 MB on disk, 5.4 MB once base64'd.
/// One of those very nearly fills the 6 MiB body limit by itself, which is the case the
/// threshold is here to catch, and no synthetic stand-in had reproduced it: a smooth gradient
/// compresses to a tenth of this in PNG, and noise comes out larger as JPEG than it went in.
///
/// The other half is that re-encoding runs on every request, not once. A 1375x869 screenshot
/// costs 228 ms of decode, resize and encode in a debug build, so a thread holding fourteen of
/// them would pay 3.2 seconds per call to save 4%. The threshold sits between the two.
#[test]
fn a_generated_image_is_re_encoded_and_a_screenshot_is_left_alone() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;

    fn data_url(png: &[u8]) -> String {
        format!("data:image/png;base64,{}", STANDARD.encode(png))
    }

    // Screenshot-shaped, and passed through untouched.
    let mut shot = image::RgbImage::new(1375, 869);
    for (x, y, pixel) in shot.enumerate_pixels_mut() {
        let panel = if x > 900 { 40 } else { 250 };
        *pixel = image::Rgb([
            panel,
            panel.saturating_sub((y % 37) as u8),
            panel.saturating_add((x % 23) as u8),
        ]);
    }
    let mut png = Vec::new();
    image::DynamicImage::ImageRgb8(shot)
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .unwrap();
    let screenshot = data_url(&png);
    assert!(
        screenshot.len() <= crate::qwen::QWEN_IMAGE_COMPRESS_THRESHOLD_BYTES,
        "a screenshot should sit under the threshold, got {} bytes",
        screenshot.len()
    );
    let mut untouched = vec![json!({"role": "user", "content": [
        {"type": "input_image", "image_url": screenshot}
    ]})];
    let before = untouched.clone();
    compress_images_for_qwen(&mut untouched);
    assert_eq!(
        untouched, before,
        "a screenshot must be sent exactly as it arrived"
    );

    // The real thing. Codex resizes to 2048px at history-write time and keeps the source
    // format, so this is already the shape that reaches us.
    let generated = data_url(include_bytes!("tests/fixtures/generated-image-2048.png"));
    assert!(
        generated.len() > crate::qwen::QWEN_IMAGE_COMPRESS_THRESHOLD_BYTES,
        "the fixture is the case this threshold exists for"
    );
    let mut items = vec![json!({"role": "user", "content": [
        {"type": "input_image", "image_url": generated.clone()}
    ]})];
    let started = std::time::Instant::now();
    compress_images_for_qwen(&mut items);
    let after = items[0]["content"][0]["image_url"]
        .as_str()
        .unwrap_or_default();
    println!(
        "生成图 {:.0} KB → {:.0} KB (省 {:.1}%),耗时 {:.0} ms",
        generated.len() as f64 / 1024.0,
        after.len() as f64 / 1024.0,
        (1.0 - after.len() as f64 / generated.len() as f64) * 100.0,
        started.elapsed().as_secs_f64() * 1000.0
    );

    // Measured at 397 KB, a 93% saving. Asserted loosely because the encoder is free to differ
    // slightly across versions, and what matters is that one of these stops being most of a
    // request on its own — fifteen now fit where one nearly did not.
    assert!(
        after.len() < 600 * 1024,
        "a generated image must come down to something a thread can hold several of, got {} bytes",
        after.len()
    );
    assert!(after.starts_with("data:image/jpeg;base64,"));
}
