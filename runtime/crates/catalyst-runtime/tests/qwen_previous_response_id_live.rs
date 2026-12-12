//! Does DashScope actually keep a conversation server-side, and what does that do to caching?
//!
//! DashScope retains Responses conversations behind `previous_response_id`, while its multimodal
//! cache and tool-output image behavior differ from the OpenAI-compatible surface in important
//! ways. These paid probes pin the observed behavior so the Qwen policy can be rechecked when the
//! provider changes.
//!
//! This talks to DashScope directly rather than through the policy, because the policy is the thing
//! under suspicion. It is `#[ignore]`d: it spends real tokens and needs a signed-in product session.
//!
//! Run with:
//!   cargo test -p catalyst-runtime --test qwen_previous_response_id_live -- --ignored --nocapture

use catalyst_auth_client::CatalystAuthClient;
use catalyst_runtime::credential_coordination::sync_managed_credentials;
use catalyst_runtime::managed_credentials::ManagedCredentialCache;
use catalyst_runtime::qwen::RESPONSES_URL;
use codex_keyring_store::DefaultKeyringStore;
use codex_login::default_client::build_reqwest_client;
use secrecy::ExposeSecret;
use serde_json::Value;
use serde_json::json;
use std::sync::Arc;

const AUTH_BASE_URL: &str = "https://easybacktest.cn/catalyst-skill-auth/";
const QWEN_PROVIDER_ID: &str = "qwen";
const QWEN_FLASH_UPSTREAM_ID: &str = "qwen3.8-flash";
const QWEN_UPSTREAM_ID: &str = "qwen3.8-max";

/// Long enough to clear the ~2000-token floor the Context Cache docs give for Qwen3.7, so a miss
/// here means the mechanism did not engage rather than that the prompt was too short to cache.
fn ballast() -> String {
    "船舶电力推进配置资料：近海与内河的差异、电池容量与续航换算、岸电接口标准。".repeat(300)
}

async fn qwen_credential() -> String {
    let sessions = match std::env::var("CATALYST_PRODUCT_SESSION_FILE") {
        Ok(session_file) => {
            catalyst_auth_client::ProductSessionStore::new_file(session_file.into())
        }
        Err(_) => catalyst_auth_client::ProductSessionStore::new(Arc::new(DefaultKeyringStore)),
    };
    // This borrows the desktop app's session. The credential it buys stays in this process — it is
    // never printed or passed through a shell.
    let auth_client = CatalystAuthClient::new(
        url::Url::parse(AUTH_BASE_URL).unwrap(),
        build_reqwest_client(),
        sessions,
    )
    .expect("auth client");
    let cache = ManagedCredentialCache::default();
    sync_managed_credentials(&auth_client, &cache)
        .await
        .expect("managed credentials should sync for a signed-in session");
    cache
        .get(QWEN_PROVIDER_ID)
        .expect("credential cache")
        .expect("a qwen credential should be present")
        .expose_secret()
        .to_string()
}

async fn post(client: &reqwest::Client, key: &str, body: Value) -> (u16, Value) {
    let response = client
        .post(RESPONSES_URL)
        .bearer_auth(key)
        .json(&body)
        .send()
        .await
        .expect("request should reach DashScope");
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    let parsed = serde_json::from_str::<Value>(&text)
        .unwrap_or_else(|_| json!({ "raw": text.chars().take(400).collect::<String>() }));
    (status, parsed)
}

fn usage(response: &Value) -> String {
    let usage = &response["usage"];
    format!(
        "input={} cached={} output={}",
        usage["input_tokens"],
        usage["input_tokens_details"]["cached_tokens"],
        usage["output_tokens"],
    )
}

fn cached_tokens(response: &Value) -> u64 {
    response["usage"]["input_tokens_details"]["cached_tokens"]
        .as_u64()
        .unwrap_or_default()
}

fn image_tokens(response: &Value) -> u64 {
    let usage = response["usage"]
        .as_array()
        .and_then(|items| {
            items
                .iter()
                .max_by_key(|item| item["input_tokens"].as_u64().unwrap_or_default())
        })
        .unwrap_or(&response["usage"]);
    usage["x_details"]
        .as_array()
        .and_then(|details| {
            details
                .iter()
                .map(|detail| detail["image_tokens"].as_u64().unwrap_or_default())
                .max()
        })
        .unwrap_or_default()
}

/// Verifies the provider behavior that requires the Qwen image relocation policy.
///
/// DashScope may reject an image nested in `function_call_output`, or return HTTP 200 without
/// consuming image tokens. The same image, attached as an adjacent user message on the same real
/// tool-call branch, is consumed. Keep this ignored probe so provider behavior can be rechecked
/// without relying on a synthetic call id or a model answer that it could guess.
#[tokio::test(flavor = "current_thread")]
#[ignore = "live: spends tokens and needs a signed-in product session"]
async fn qwen_only_processes_the_tool_image_after_user_message_relocation() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;

    let key = qwen_credential().await;
    let client = build_reqwest_client();
    let tools = json!([{
        "type": "function",
        "name": "view_image",
        "description": "读取本地截图。",
        "parameters": {
            "type": "object",
            "properties": {"path": {"type": "string"}},
            "required": ["path"]
        }
    }]);
    let seed_request = json!({
        "model": QWEN_FLASH_UPSTREAM_ID,
        "input": "请调用 view_image 查看 /tmp/probe.png；工具返回后只回答图片的主色 RGB。",
        "tools": tools,
        "tool_choice": "auto",
        "stream": false,
    });
    let (status, seed) = post(&client, &key, seed_request).await;
    assert_eq!(status, 200, "seed request failed: {seed}");
    let call_id = seed["output"]
        .as_array()
        .and_then(|items| items.iter().find(|item| item["type"] == "function_call"))
        .and_then(|call| call["call_id"].as_str())
        .expect("Qwen should return a real function call id")
        .to_string();

    let image = image::RgbImage::from_pixel(900, 600, image::Rgb([255, 0, 255]));
    let mut png = Vec::new();
    image::DynamicImage::ImageRgb8(image)
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .expect("fixture should encode");
    let image_url = format!("data:image/png;base64,{}", STANDARD.encode(png));

    let tool_output_request = json!({
        "model": QWEN_FLASH_UPSTREAM_ID,
        "input": [{
            "type": "function_call_output",
            "call_id": call_id,
            "output": [
                {"type": "input_text", "text": "图片已加载，请检查附件并回答主色 RGB。"},
                {"type": "input_image", "image_url": image_url}
            ]
        }],
        "previous_response_id": seed["id"],
        "tools": tools,
        "tool_choice": "auto",
        "stream": false,
    });
    let (tool_status, tool_response) = post(&client, &key, tool_output_request).await;

    let relocated_request = json!({
        "model": QWEN_FLASH_UPSTREAM_ID,
        "input": [
            {
                "type": "function_call_output",
                "call_id": call_id,
                "output": [{
                    "type": "input_text",
                    "text": "图片已加载，请检查随后提供的图片并回答主色 RGB。"
                }]
            },
            {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_image", "image_url": image_url}]
            }
        ],
        "previous_response_id": seed["id"],
        "tools": tools,
        "tool_choice": "auto",
        "stream": false,
    });
    let (relocated_status, relocated_response) = post(&client, &key, relocated_request).await;

    println!("tool output image: HTTP {tool_status} body={tool_response}");
    println!("relocated image: HTTP {relocated_status} body={relocated_response}");
    assert!(
        tool_status != 200 || image_tokens(&tool_response) == 0,
        "provider now consumes tool-output images; reconsider relocation: {tool_response}"
    );
    assert_eq!(relocated_status, 200, "relocated control failed");
    assert!(
        image_tokens(&relocated_response) > 0,
        "relocated user image must consume image tokens: {relocated_response}"
    );
}

/// What an expired or unknown `previous_response_id` looks like, and whether a response stays
/// referenceable without asking for it.
///
/// Incremental requests need both answers before they can be built. An id goes stale after seven
/// days, after a server-side sweep, or whenever a thread is resumed on another machine, and the
/// HTTP path has no connection lifetime to hide behind the way the websocket path does — it has to
/// recognise the failure and resend the full history. That means knowing exactly what the failure
/// looks like. And if retention turns out to need `store: true`, our policy rejects it today.
#[tokio::test(flavor = "current_thread")]
#[ignore = "live: spends tokens and needs a signed-in product session"]
async fn dashscope_says_what_it_does_with_an_id_it_does_not_know() {
    let key = qwen_credential().await;
    let client = build_reqwest_client();

    let bogus = json!({
        "model": QWEN_FLASH_UPSTREAM_ID,
        "input": [{"role": "user", "content": [{"type": "input_text", "text": "继续。"}]}],
        "previous_response_id": "resp_00000000-0000-4000-8000-000000000000",
        "stream": false,
    });
    let (status, response) = post(&client, &key, bogus).await;
    // Whole body, not `error`: the body-limit rejection puts `code` at the top level, so the
    // shape cannot be assumed.
    println!("[unknown id] HTTP {status}");
    println!(
        "    {}",
        serde_json::to_string(&response).unwrap_or_default()
    );

    // Retention without `store`: the id from a plain request, used after a pause. Five minutes is
    // the session cache's stated TTL, so a gap past it separates "the conversation is retained"
    // from "the cache happened to still be warm".
    let seed = json!({
        "model": QWEN_FLASH_UPSTREAM_ID,
        "input": [{"role": "user", "content": [
            {"type": "input_text", "text": "记住这个词：船舶。只回答'好'。"}
        ]}],
        "stream": false,
    });
    let (status, response) = post(&client, &key, seed).await;
    let id = response["id"].as_str().unwrap_or_default().to_string();
    println!(
        "[seed, no store] HTTP {status}  id={}",
        if id.is_empty() { "(none)" } else { &id }
    );

    if !id.is_empty() {
        let follow = json!({
            "model": QWEN_FLASH_UPSTREAM_ID,
            "input": [{"role": "user", "content": [
                {"type": "input_text", "text": "我刚才让你记住的词是什么？只答那个词。"}
            ]}],
            "previous_response_id": id,
            "stream": false,
        });
        let (status, response) = post(&client, &key, follow).await;
        let text = serde_json::to_string(&response["output"]).unwrap_or_default();
        println!("[recall immediately] HTTP {status}  {}", usage(&response));
        println!("    答: {}", text.chars().take(200).collect::<String>());
    }
}

/// Does an image sent once stay referenceable, and does the follow-up request actually get small?
///
/// This is the measurement the whole approach rests on. Today every turn re-sends every image as
/// base64, which is what pushes a long thread into the 6 MiB body limit. If the server keeps the
/// image behind its response id, the follow-up carries a question and nothing else and the limit
/// stops being reachable. If it does not, the payload benefit is only about text and the case for
/// the change is much weaker.
#[tokio::test(flavor = "current_thread")]
#[ignore = "live: spends tokens and needs a signed-in product session"]
async fn an_image_sent_once_stays_referenceable_and_the_next_request_is_small() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;

    let key = qwen_credential().await;
    let client = build_reqwest_client();

    // A shape the model can name unambiguously, so "did it still see the image" has a crisp answer
    // rather than one that could be guessed from the question.
    let mut canvas = image::RgbImage::from_pixel(900, 600, image::Rgb([250, 250, 250]));
    for (x, y, pixel) in canvas.enumerate_pixels_mut() {
        let (dx, dy) = (x as i32 - 450, y as i32 - 300);
        if dx * dx + dy * dy < 200 * 200 {
            *pixel = image::Rgb([220, 40, 40]);
        }
    }
    let mut jpeg = Vec::new();
    image::DynamicImage::ImageRgb8(canvas)
        .write_to(
            &mut std::io::Cursor::new(&mut jpeg),
            image::ImageFormat::Jpeg,
        )
        .expect("fixture should encode");
    let data_url = format!("data:image/jpeg;base64,{}", STANDARD.encode(&jpeg));

    let first = json!({
        "model": QWEN_FLASH_UPSTREAM_ID,
        "input": [{"role": "user", "content": [
            {"type": "input_image", "image_url": data_url},
            {"type": "input_text", "text": "这张图里有一个几何图形。它是什么形状？只答形状名。"}
        ]}],
        "stream": false,
    });
    let first_bytes = serde_json::to_vec(&first)
        .map(|bytes| bytes.len())
        .unwrap_or(0);
    let (status, response) = post(&client, &key, first).await;
    let answer = serde_json::to_string(&response["output"]).unwrap_or_default();
    println!(
        "[1] 带图     请求体 {:>8} 字节  HTTP {status}  {}",
        first_bytes,
        usage(&response)
    );
    println!(
        "    答: {}",
        answer
            .chars()
            .rev()
            .take(120)
            .collect::<String>()
            .chars()
            .rev()
            .collect::<String>()
    );
    let id = response["id"].as_str().unwrap_or_default().to_string();
    if id.is_empty() {
        println!("    (没有 response id，后续无法验证)");
        return;
    }

    let second = json!({
        "model": QWEN_FLASH_UPSTREAM_ID,
        "input": [{"role": "user", "content": [
            {"type": "input_text", "text": "刚才那张图里的形状是什么颜色？只答颜色。"}
        ]}],
        "previous_response_id": id,
        "stream": false,
    });
    let second_bytes = serde_json::to_vec(&second)
        .map(|bytes| bytes.len())
        .unwrap_or(0);
    let (status, response) = post(&client, &key, second).await;
    let answer = serde_json::to_string(&response["output"]).unwrap_or_default();
    println!(
        "[2] 只发文字 请求体 {:>8} 字节  HTTP {status}  {}",
        second_bytes,
        usage(&response)
    );
    println!(
        "    答: {}",
        answer
            .chars()
            .rev()
            .take(120)
            .collect::<String>()
            .chars()
            .rev()
            .collect::<String>()
    );
    println!(
        "    请求体缩小 {:.1}x —— 颜色答对说明服务端保留了图片",
        first_bytes as f64 / second_bytes.max(1) as f64
    );
}

/// Can a tool result be sent as the increment, with the call it answers left on the server?
///
/// A turn is mostly tool loops, not user messages, so this is where incremental requests would
/// spend their time. The awkward part is that a `function_call_output` refers to a `call_id` the
/// client never re-sends under this scheme — the call itself stays behind the response id — so the
/// server has to resolve it from its own copy of the conversation.
#[tokio::test(flavor = "current_thread")]
#[ignore = "live: spends tokens and needs a signed-in product session"]
async fn a_tool_result_can_be_sent_without_resending_the_call_it_answers() {
    let key = qwen_credential().await;
    let client = build_reqwest_client();

    let tools = json!([{
        "type": "function",
        "name": "get_berth_count",
        "description": "查询某个港口的泊位数量。",
        "parameters": {
            "type": "object",
            "properties": {"port": {"type": "string", "description": "港口名称"}},
            "required": ["port"]
        }
    }]);

    let first = json!({
        "model": QWEN_FLASH_UPSTREAM_ID,
        "input": [{"role": "user", "content": [
            {"type": "input_text", "text": "用工具查一下宁波港有多少泊位，然后把数字告诉我。"}
        ]}],
        "tools": tools,
        "tool_choice": "auto",
        "stream": false,
    });
    let (status, response) = post(&client, &key, first).await;
    let call = response["output"]
        .as_array()
        .and_then(|items| items.iter().find(|item| item["type"] == "function_call"))
        .cloned();
    println!(
        "[1] 提问          HTTP {status}  产生 function_call: {}",
        call.is_some()
    );
    let Some(call) = call else {
        println!(
            "    模型没有调用工具，本项无法验证：{}",
            serde_json::to_string(&response["output"])
                .unwrap_or_default()
                .chars()
                .take(200)
                .collect::<String>()
        );
        return;
    };
    let call_id = call["call_id"].as_str().unwrap_or_default().to_string();
    let id = response["id"].as_str().unwrap_or_default().to_string();
    println!("    call_id={call_id}  response id={id}");

    // The increment is the output alone. The call it answers is not in `input` — if the server
    // cannot match `call_id` against its own copy, this is where it fails.
    let second = json!({
        "model": QWEN_FLASH_UPSTREAM_ID,
        "input": [{"type": "function_call_output", "call_id": call_id, "output": "191"}],
        "previous_response_id": id,
        "tools": tools,
        "tool_choice": "auto",
        "stream": false,
    });
    let bytes = serde_json::to_vec(&second)
        .map(|value| value.len())
        .unwrap_or(0);
    let (status, response) = post(&client, &key, second).await;
    println!(
        "[2] 只发工具结果  请求体 {bytes} 字节  HTTP {status}  {}",
        usage(&response)
    );
    if status == 200 {
        let text = serde_json::to_string(&response["output"]).unwrap_or_default();
        println!(
            "    答: {}",
            text.chars()
                .rev()
                .take(140)
                .collect::<String>()
                .chars()
                .rev()
                .collect::<String>()
        );
    } else {
        println!(
            "    {}",
            serde_json::to_string(&response).unwrap_or_default()
        );
    }
}

/// Rechecks the two cache-affinity controls our policy forwards to DashScope.
///
/// `prompt_cache_key` is Codex's own cache-affinity hint — it sets it to the thread id — and our
/// `normalize_request` preserves it. `x-dashscope-session-cache` is the header the Context Cache
/// page names, and our transport adds it. This paid probe keeps those assumptions checked against
/// the current Qwen 3.8 Max Responses surface.
///
/// Each is sent twice with an identical body, because a cache hint can only show up on the second
/// request — the first one is what writes the entry.
#[tokio::test(flavor = "current_thread")]
#[ignore = "live: spends tokens and needs a signed-in product session"]
async fn dashscope_accepts_cache_affinity_controls() {
    let key = qwen_credential().await;
    let client = build_reqwest_client();
    let ask = || {
        json!({
            "model": QWEN_UPSTREAM_ID,
            "input": [{"role": "user", "content": [
                {"type": "input_text", "text": format!("{}\n\n只回答一个数字：上面有多少段资料？", ballast())}
            ]}],
            "stream": false,
        })
    };

    for round in 1..=2 {
        let mut body = ask();
        body["prompt_cache_key"] = json!("catalyst-live-probe");
        let (status, response) = post(&client, &key, body).await;
        println!("[cache_key {round}] HTTP {status}  {}", usage(&response));
        if status != 200 {
            println!(
                "    {}",
                serde_json::to_string(&response["error"]).unwrap_or_default()
            );
        }
    }

    for round in 1..=2 {
        let response = client
            .post(RESPONSES_URL)
            .bearer_auth(&key)
            .header("x-dashscope-session-cache", "enable")
            .json(&ask())
            .send()
            .await
            .expect("request should reach DashScope");
        let status = response.status().as_u16();
        let body = response.json::<Value>().await.unwrap_or_else(|_| json!({}));
        println!("[session-cache {round}] HTTP {status}  {}", usage(&body));
        if round == 2 {
            assert!(
                cached_tokens(&body) > 0,
                "second identical Qwen 3.8 Max request must report a cache hit: {body}"
            );
        }
    }

    // Control: the same body with neither, so the numbers above have something to beat.
    for round in 1..=2 {
        let (status, response) = post(&client, &key, ask()).await;
        println!("[plain {round}] HTTP {status}  {}", usage(&response));
    }
}

/// Where does DashScope actually stop accepting a request body?
///
/// Our Qwen module states a 6 MiB cap in three comments and sizes an entire image budget around
/// it, but neither the Responses-API compatibility page nor the vision page mentions a body limit
/// or `BadRequest.TooLarge`. The number decides whether a request-level guard is needed at all, so
/// it is worth measuring rather than inheriting.
///
/// Probing with images rather than text keeps the two limits apart: an image is a few megabytes of
/// base64 but only about a thousand tokens, so this reaches a body limit long before it reaches the
/// context window and cannot mistake one error for the other.
#[tokio::test(flavor = "current_thread")]
#[ignore = "live: spends tokens and needs a signed-in product session"]
async fn dashscope_body_limit_is_where_the_comments_claim() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;

    let key = qwen_credential().await;
    let client = build_reqwest_client();

    // Noise so JPEG cannot pack it away: the point is bytes on the wire, not fidelity.
    let mut noise = image::RgbImage::new(1400, 1400);
    for (x, y, pixel) in noise.enumerate_pixels_mut() {
        *pixel = image::Rgb([
            (x * 7 % 251) as u8,
            (y * 13 % 241) as u8,
            (x * y % 239) as u8,
        ]);
    }
    let mut jpeg = Vec::new();
    image::DynamicImage::ImageRgb8(noise)
        .write_to(
            &mut std::io::Cursor::new(&mut jpeg),
            image::ImageFormat::Jpeg,
        )
        .expect("fixture should encode");
    let one = format!("data:image/jpeg;base64,{}", STANDARD.encode(&jpeg));
    println!(
        "单张图片 base64 = {:.2} MiB",
        one.len() as f64 / 1024.0 / 1024.0
    );

    for count in [3usize, 4] {
        let mut content = vec![json!({"type": "input_text", "text": "这些图里有什么？一个词。"})];
        content.extend((0..count).map(|_| json!({"type": "input_image", "image_url": one})));
        let body = json!({
            "model": QWEN_FLASH_UPSTREAM_ID,
            "input": [{"role": "user", "content": content}],
            "stream": false,
        });
        let approx = serde_json::to_vec(&body)
            .map(|bytes| bytes.len())
            .unwrap_or(0);
        let (status, response) = post(&client, &key, body).await;
        let note = if status == 200 {
            usage(&response)
        } else {
            let code = response["error"]["code"].as_str().unwrap_or("");
            let message = response["error"]["message"].as_str().unwrap_or("");
            format!("{code} {}", message.chars().take(140).collect::<String>())
        };
        println!(
            "{count:>3} 张  请求体 {:>6.2} MiB  -> HTTP {status}  {note}",
            approx as f64 / 1024.0 / 1024.0
        );
        if status != 200 {
            println!(
                "    原始报文: {}",
                serde_json::to_string(&response).unwrap_or_default()
            );
            break;
        }
    }
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "live: spends tokens and needs a signed-in product session"]
async fn dashscope_accepts_previous_response_id_and_reports_what_it_cached() {
    let key = qwen_credential().await;
    let client = build_reqwest_client();

    // 1. Baseline: establish a Qwen 3.8 Max response with a cacheable prompt.
    let first = json!({
        "model": QWEN_UPSTREAM_ID,
        "input": [{"role": "user", "content": [
            {"type": "input_text", "text": format!("{}\n\n只回答一个数字：上面有多少段资料？", ballast())}
        ]}],
        "stream": false,
    });
    let (status, body) = post(&client, &key, first.clone()).await;
    println!(
        "[1] full input, no store   -> HTTP {status}  {}",
        usage(&body)
    );
    if status != 200 {
        println!(
            "    body: {}",
            serde_json::to_string(&body).unwrap_or_default()
        );
    }
    let response_id = body["id"].as_str().unwrap_or_default().to_string();
    println!(
        "    response id: {}",
        if response_id.is_empty() {
            "(none)"
        } else {
            &response_id
        }
    );

    // 2. The question this test exists for: can the next turn send only the new item?
    if !response_id.is_empty() {
        let incremental = json!({
            "model": QWEN_UPSTREAM_ID,
            "input": [{"role": "user", "content": [
                {"type": "input_text", "text": "再答一次，同一个数字。"}
            ]}],
            "previous_response_id": response_id,
            "stream": false,
        });
        let (status, body) = post(&client, &key, incremental).await;
        println!(
            "[2] previous_response_id   -> HTTP {status}  {}",
            usage(&body)
        );
        if status != 200 {
            println!(
                "    body: {}",
                serde_json::to_string(&body).unwrap_or_default()
            );
        } else {
            assert!(
                cached_tokens(&body) > 0,
                "Qwen 3.8 Max previous_response_id turn must report cached input tokens: {body}"
            );
        }
    }

    // 3. Whether server-side retention has to be asked for. Our policy rejects `store: true`
    //    outright, so if DashScope requires it we are refusing the only way in.
    let stored = json!({
        "model": QWEN_UPSTREAM_ID,
        "input": [{"role": "user", "content": [
            {"type": "input_text", "text": format!("{}\n\n只回答一个数字：上面有多少段资料？", ballast())}
        ]}],
        "store": true,
        "stream": false,
    });
    let (status, body) = post(&client, &key, stored).await;
    println!(
        "[3] store: true            -> HTTP {status}  {}",
        usage(&body)
    );
    if status != 200 {
        println!(
            "    body: {}",
            serde_json::to_string(&body).unwrap_or_default()
        );
    }
    let stored_id = body["id"].as_str().unwrap_or_default().to_string();
    if !stored_id.is_empty() {
        let follow = json!({
            "model": QWEN_UPSTREAM_ID,
            "input": [{"role": "user", "content": [
                {"type": "input_text", "text": "再答一次，同一个数字。"}
            ]}],
            "previous_response_id": stored_id,
            "store": true,
            "stream": false,
        });
        let (status, body) = post(&client, &key, follow).await;
        println!(
            "[4] store + previous_id    -> HTTP {status}  {}",
            usage(&body)
        );
        if status != 200 {
            println!(
                "    body: {}",
                serde_json::to_string(&body).unwrap_or_default()
            );
        }
    }

    // 5. The session-cache header our transport adds to every routed Qwen request.
    let response = client
        .post(RESPONSES_URL)
        .bearer_auth(&key)
        .header("x-dashscope-session-cache", "enable")
        .json(&first)
        .send()
        .await
        .expect("request should reach DashScope");
    let status = response.status().as_u16();
    let body = response.json::<Value>().await.unwrap_or_else(|_| json!({}));
    println!(
        "[5] session-cache header   -> HTTP {status}  {}",
        usage(&body)
    );
}

/// Does an id made by one model work when the next request names a different one?
///
/// `responses_request_properties_match` compares `model`, so Codex already refuses to send a delta
/// across a model switch and this cannot happen through the normal path. It is worth knowing
/// anyway: if the provider accepts it, that check is the only thing preventing a thread from
/// carrying one model's context into another, and it should stay that way deliberately rather than
/// by accident.
#[tokio::test(flavor = "current_thread")]
#[ignore = "live: spends tokens and needs a signed-in product session"]
async fn an_id_from_one_model_used_with_another() {
    let key = qwen_credential().await;
    let client = build_reqwest_client();

    let seed = json!({
        "model": QWEN_FLASH_UPSTREAM_ID,
        "input": [{"role": "user", "content": [
            {"type": "input_text", "text": "记住这个词：泊位。只回答'好'。"}
        ]}],
        "stream": false,
    });
    let (status, response) = post(&client, &key, seed).await;
    let id = response["id"].as_str().unwrap_or_default().to_string();
    println!(
        "[flash 建立] HTTP {status}  id={}",
        if id.is_empty() { "(none)" } else { &id }
    );
    if id.is_empty() {
        return;
    }

    for (label, model) in [
        ("flash -> max", "qwen3.8-max"),
        ("flash → flash", QWEN_FLASH_UPSTREAM_ID),
    ] {
        let follow = json!({
            "model": model,
            "input": [{"role": "user", "content": [
                {"type": "input_text", "text": "我刚才让你记住的词是什么？只答那个词。"}
            ]}],
            "previous_response_id": id,
            "stream": false,
        });
        let (status, response) = post(&client, &key, follow).await;
        let answer = serde_json::to_string(&response["output"]).unwrap_or_default();
        let recalled = answer.contains("泊位");
        println!(
            "[{label}] HTTP {status}  {}  记起来了: {recalled}",
            usage(&response)
        );
        if status != 200 {
            println!(
                "    {}",
                serde_json::to_string(&response)
                    .unwrap_or_default()
                    .chars()
                    .take(220)
                    .collect::<String>()
            );
        }
    }
}

/// Records only the SSE event type names returned by the current Qwen endpoints.
///
/// This deliberately does not print response bodies, generated text, credentials, or request
/// headers. It exists to distinguish provider protocol drift from transport and packaging issues.
#[tokio::test(flavor = "current_thread")]
#[ignore = "live: spends tokens and needs a signed-in product session"]
async fn qwen_stream_event_types_match_the_runtime_contract() {
    let key = qwen_credential().await;
    let client = build_reqwest_client();
    for (label, model) in [
        ("Qwen Flash", QWEN_FLASH_UPSTREAM_ID),
        ("Qwen Max", QWEN_UPSTREAM_ID),
    ] {
        let request = json!({
            "model": model,
            "input": [{"role": "user", "content": [
                {"type": "input_text", "text": "你好，只回答：你好。"}
            ]}],
            "reasoning": {"effort": "max"},
            "tools": [{
                "type": "function",
                "name": "diagnostic_noop",
                "description": "A diagnostic tool that should not be called for a greeting.",
                "parameters": {"type": "object", "properties": {}}
            }],
            "tool_choice": "auto",
            "stream": true,
        });

        let response = client
            .post(RESPONSES_URL)
            .bearer_auth(&key)
            .header("x-dashscope-session-cache", "enable")
            .json(&request)
            .send()
            .await
            .expect("request should reach DashScope");
        let status = response.status();
        let stream = response.text().await.expect("SSE body should be readable");
        assert!(
            status.is_success(),
            "{label} stream request failed with HTTP {status}"
        );

        let mut event_headers = std::collections::BTreeSet::new();
        let mut data_types = std::collections::BTreeSet::new();
        for line in stream.lines() {
            if let Some(event_type) = line.strip_prefix("event:") {
                event_headers.insert(event_type.trim().to_string());
            }
            if let Some(data) = line.strip_prefix("data:")
                && let Ok(value) = serde_json::from_str::<Value>(data.trim())
                && let Some(event_type) = value.get("type").and_then(Value::as_str)
            {
                data_types.insert(event_type.to_string());
            }
        }

        println!("{label} SSE event headers: {event_headers:?}");
        println!("{label} SSE data types: {data_types:?}");
        assert!(
            !data_types.is_empty(),
            "{label} stream returned no JSON event types"
        );
    }
}
