use std::io::Cursor;

use super::{RssError, RssFeedItem};

const MAX_FEED_ITEMS: usize = 100;

pub(super) fn parse_rss_feed(xml: &[u8]) -> Result<Vec<RssFeedItem>, RssError> {
    let channel = rss::Channel::read_from(Cursor::new(xml)).map_err(|_| RssError::InvalidFeed)?;
    if channel.items().len() > MAX_FEED_ITEMS {
        return Err(RssError::InvalidFeed);
    }
    Ok(channel.items().iter().filter_map(parse_item).collect())
}

/// Feed titles as plain text.
///
/// Publishers put markup in `<title>` — `<b>` around a lede, `&amp;` for an ampersand — and the UI
/// renders the title as text, so whatever survives here is shown literally. Parsing it as a
/// fragment and keeping only the text handles both in one pass: tags are dropped and entities are
/// decoded, including the numeric ones a hand-rolled unescape would miss.
fn title_text(raw: &str) -> String {
    if !raw.contains('<') && !raw.contains('&') {
        return raw.trim().to_owned();
    }
    let fragment = scraper::Html::parse_fragment(raw);
    let text = fragment.root_element().text().collect::<String>();
    // Collapse the runs of whitespace that dropping a tag can leave behind mid-sentence.
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn parse_item(item: &rss::Item) -> Option<RssFeedItem> {
    let title = title_text(item.title()?);
    let title = title.as_str();
    if title.is_empty() {
        return None;
    }
    let mut original_url = reqwest::Url::parse(item.link()?).ok()?;
    if !matches!(original_url.scheme(), "http" | "https")
        || !original_url.username().is_empty()
        || original_url.password().is_some()
    {
        return None;
    }
    original_url.set_fragment(None);
    let guid = item
        .guid()
        .map(rss::Guid::value)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 4_000)
        .map(str::to_owned);
    let author = item
        .dublin_core_ext()
        .and_then(|extension| extension.creators().first())
        .map(String::as_str)
        .or_else(|| item.author())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let published_at_ms = item
        .pub_date()
        .and_then(|value| chrono::DateTime::parse_from_rfc2822(value).ok())
        .map(|value| value.timestamp_millis());
    Some(RssFeedItem {
        guid,
        original_url: original_url.to_string(),
        title: title.to_owned(),
        author,
        published_at_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::parse_rss_feed;

    fn feed(items: &str) -> Vec<u8> {
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
            <rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
              <channel>
                <title>行业信息</title>
                <link>https://rss.example/</link>
                <description>测试</description>
                {items}
              </channel>
            </rss>"#
        )
        .into_bytes()
    }

    #[test]
    fn parser_reduces_a_marked_up_title_to_the_text_the_ui_will_show() {
        // The escaping is the feed's, not the test's: publishers write markup inside `<title>`, so
        // the XML carries `&lt;b&gt;`, the rss crate hands back `<b>`, and the UI renders whatever
        // survives literally.
        let parsed = parse_rss_feed(&feed(
            r#"<item>
              <title>&lt;b&gt;半导体&lt;/b&gt;设备&amp;#32;订单 &amp;amp; 产能</title>
              <link>https://news.example/one</link>
            </item>
            <item>
              <title>&lt;img src="x"/&gt;</title>
              <link>https://news.example/two</link>
            </item>"#,
        ))
        .unwrap();

        // Tags dropped, both named and numeric entities decoded, and the gap left by the closing
        // `</b>` collapsed rather than left as a double space.
        assert_eq!(parsed.len(), 1, "a title with no text left is not an item");
        assert_eq!(parsed[0].title, "半导体设备 订单 & 产能");
    }

    #[test]
    fn parser_normalizes_supported_fields_without_persisting_description() {
        let parsed = parse_rss_feed(&feed(
            r#"<item>
              <title> 文章一 </title>
              <link>https://news.example/article#section</link>
              <guid>  </guid>
              <pubDate>Sun, 19 Jul 2026 08:00:00 +0800</pubDate>
              <dc:creator> 作者甲 </dc:creator>
              <description><![CDATA[<p>不应持久化</p>]]></description>
            </item>"#,
        ))
        .unwrap();

        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].title, "文章一");
        assert_eq!(parsed[0].original_url, "https://news.example/article");
        assert_eq!(parsed[0].guid, None);
        assert_eq!(parsed[0].author.as_deref(), Some("作者甲"));
        assert_eq!(parsed[0].published_at_ms, Some(1_784_419_200_000));
    }

    #[test]
    fn parser_skips_invalid_items_individually() {
        let parsed = parse_rss_feed(&feed(
            r#"<item><title>有效</title><link>http://news.example/valid</link></item>
            <item><title> </title><link>https://news.example/no-title</link></item>
            <item><title>无链接</title></item>
            <item><title>含凭据</title><link>https://user:pass@news.example/private</link></item>
            <item><title>非 HTTP</title><link>file:///tmp/private</link></item>"#,
        ))
        .unwrap();

        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].title, "有效");
    }

    #[test]
    fn parser_rejects_malformed_xml_and_more_than_one_hundred_items() {
        assert!(parse_rss_feed(b"<not-rss>").is_err());
        let items = (0..101)
            .map(|index| {
                format!(
                    "<item><title>文章{index}</title><link>https://news.example/{index}</link></item>"
                )
            })
            .collect::<String>();
        assert!(parse_rss_feed(&feed(&items)).is_err());
    }
}
