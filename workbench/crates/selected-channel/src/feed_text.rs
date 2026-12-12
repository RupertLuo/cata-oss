//! Plain-text excerpts for local aggregation; never return executable markup.
pub fn article_text(html: &str, max_chars: usize) -> String {
    let bound = html
        .char_indices()
        .nth(512000)
        .map(|(index, _)| index)
        .unwrap_or(html.len());
    let document = scraper::Html::parse_document(&html[..bound]);
    let selector = scraper::Selector::parse("article, main, #js_content").expect("static selector");
    let root = document
        .select(&selector)
        .next()
        .unwrap_or_else(|| document.root_element());
    let mut text = String::new();
    for node in root.descendants() {
        let Some(value) = node.value().as_text() else {
            continue;
        };
        if node
            .ancestors()
            .filter_map(scraper::ElementRef::wrap)
            .any(|e| {
                matches!(
                    e.value().name(),
                    "script" | "style" | "noscript" | "nav" | "header" | "footer" | "aside" | "svg"
                )
            })
        {
            continue;
        }
        for word in value.split_whitespace() {
            if !text.is_empty() {
                text.push(' ');
            }
            text.push_str(word);
        }
        if text.chars().count() >= max_chars {
            break;
        }
    }
    text.chars().take(max_chars).collect()
}

/// Source-owned image URLs only. Never synthesize artwork or execute article markup.
pub fn image_url(input: &str) -> Option<String> {
    let url = reqwest::Url::parse(input).ok()?;
    let host = url.host_str()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || host == "localhost"
        || !host.contains('.')
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host.parse::<std::net::IpAddr>().is_ok()
        || input.len() > 8000
    {
        return None;
    }
    Some(url.into())
}
pub fn article_image(html: &str, base: &str) -> Option<String> {
    let html: String = html.chars().take(512000).collect();
    let doc = scraper::Html::parse_document(&html);
    let base = reqwest::Url::parse(base).ok()?;
    for selector in [
        "meta[property='og:image']",
        "meta[name='twitter:image']",
        "#js_content img, article img, main img",
    ] {
        let selector = scraper::Selector::parse(selector).ok()?;
        for element in doc.select(&selector) {
            let attrs = element.value();
            if ["width", "height"].iter().any(|key| {
                attrs
                    .attr(key)
                    .and_then(|s| s.parse::<u32>().ok())
                    .is_some_and(|n| n < 80)
            }) {
                continue;
            }
            for attr in ["content", "data-src", "data-original", "src"] {
                if let Some(value) = attrs
                    .attr(attr)
                    .and_then(|s| base.join(s).ok())
                    .and_then(|u| image_url(u.as_str()))
                {
                    return Some(value);
                }
            }
        }
    }
    None
}
#[cfg(test)]
mod image_tests {
    use super::*;
    #[test]
    fn extracts_original_cover_and_lazy_article_image() {
        assert_eq!(article_image("<meta property='og:image' content='/cover.jpg'><article><img src='/body.jpg'></article>", "https://news.example/a").as_deref(), Some("https://news.example/cover.jpg"));
        assert_eq!(article_image("<article><img width='1' src='/pixel'><img data-src='https://cdn.example/body.jpg'></article>", "https://news.example/a").as_deref(), Some("https://cdn.example/body.jpg"));
        for url in [
            "javascript:alert(1)",
            "https://localhost/a",
            "https://127.0.0.1/a",
            "https://user:secret@news.example/a",
        ] {
            assert!(image_url(url).is_none());
        }
        assert!(article_image("<article>无图正文</article>", "https://news.example/a").is_none());
    }
}
