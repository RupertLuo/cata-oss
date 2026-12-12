use super::*;

#[test]
fn completed_declarations_select_only_bounded_explicit_local_candidates() {
    let digest = "a".repeat(64);
    let text = format!(
        r#"Live prose /tmp/not-linked.pptx
```text
[example](/tmp/example.pptx)
```
```cata-visualization
{{"version":1,"path":"charts/revenue.html","digest":"{digest}","title":"Revenue"}}
```
```cata-evidence
{{"version":1,"source":{{"type":"artifact","path":"sources/data.csv","digest":"{digest}"}}}}
```
[Deck](</tmp/work/deck (final).pptx>) [remote](https://example.com/deck.pptx)
```cata-visualization
{{"version":1,"path":"../outside.html","digest":"{digest}"}}
```
"#
    );
    assert_eq!(
        candidates(&text),
        vec![
            CaptureCandidate {
                path: "charts/revenue.html".into(),
                expected_digest: Some(digest.clone()),
                max_bytes: 1024 * 1024
            },
            CaptureCandidate {
                path: "sources/data.csv".into(),
                expected_digest: Some(digest),
                max_bytes: 32 * 1024 * 1024
            },
            CaptureCandidate {
                path: "/tmp/work/deck (final).pptx".into(),
                expected_digest: None,
                max_bytes: 32 * 1024 * 1024
            },
        ]
    );
    assert!(candidates(&"x".repeat(MAX_OUTPUT_BYTES + 1)).is_empty());
    assert!(candidates("```cata-visualization\n{}").is_empty());
    assert_eq!(
        candidates(
            &(0..100)
                .map(|i| format!("[deck](/tmp/{i}.pptx)\n"))
                .collect::<String>()
        )
        .len(),
        MAX_CANDIDATES
    );
}

fn evidence_link(path: &str, digest: &str) -> String {
    evidence_link_with_title(path, digest, "原始利润")
}

fn evidence_link_with_title(path: &str, digest: &str, title: &str) -> String {
    let reference = serde_json::json!({
        "version": 1,
        "title": title,
        "quote": "12",
        "source": {"type": "artifact", "path": path, "digest": digest, "table": {"row": 4, "column": 2}}
    });
    format!(
        "cata-evidence:{}",
        percent_encoding::utf8_percent_encode(
            &reference.to_string(),
            percent_encoding::NON_ALPHANUMERIC
        )
    )
}

fn calculation_reference() -> serde_json::Value {
    let table = serde_json::json!({"type":"artifact", "path":"sources/records.csv", "digest":"a".repeat(64)});
    serde_json::json!({
        "version": 1,
        "title": "计算依据",
        "source": table,
        "calculation": {
            "version": 1,
            "inputs": [
                {"id":"amount", "label":"数量", "kind":"table", "source":table,
                 "ranges":[{"startRow":2,"endRow":4,"startColumn":2,"endColumn":2}], "reduce":"sum"},
                {"id":"target", "label":"目标", "kind":"extractedNumber",
                 "source":{"type":"artifact","path":"sources/policy.pdf","digest":"b".repeat(64),"page":2},
                 "quote":"目标为 95%", "value":"0.95"}
            ],
            "steps":[{"id":"ratio","op":"divide","args":["amount","target"]}],
            "result":{"ref":"ratio","format":"decimal","digits":2,"expected":"3.00"}
        }
    })
}

#[test]
fn calculation_links_and_cards_capture_all_declared_inputs_once() {
    let reference = calculation_reference();
    let link = format!(
        "cata-evidence:{}",
        percent_encoding::utf8_percent_encode(
            &reference.to_string(),
            percent_encoding::NON_ALPHANUMERIC
        )
    );
    let text = format!("[结果](<{link}>)\n```cata-evidence\n{reference}\n```\n[重复](<{link}>)");
    let found = candidates(&text);
    assert_eq!(found.len(), 2);
    assert_eq!(found[0].path, "sources/records.csv");
    assert_eq!(found[0].expected_digest, Some("a".repeat(64)));
    assert_eq!(found[1].path, "sources/policy.pdf");
    assert_eq!(found[1].expected_digest, Some("b".repeat(64)));
    assert!(
        found
            .iter()
            .all(|candidate| candidate.max_bytes == 32 * 1024 * 1024)
    );
    assert!(candidates(&format!("```text\n[example](<{link}>)\n```")).is_empty());
}

#[test]
fn calculation_input_paths_cannot_bypass_the_snapshot_capture_boundary() {
    for path in [
        "../outside.csv",
        "/tmp/private.csv",
        "C:/private.csv",
        "source\\data.csv",
        "sources/../data.csv",
    ] {
        let mut reference = calculation_reference();
        reference["calculation"]["inputs"][1]["source"]["path"] = path.into();
        assert!(
            candidates(&format!("```cata-evidence\n{reference}\n```")).is_empty(),
            "{path}"
        );
    }
    let mut reference = calculation_reference();
    reference["calculation"]["inputs"][1]["source"]["digest"] = "invalid".into();
    assert!(candidates(&format!("```cata-evidence\n{reference}\n```")).is_empty());
    let mut reference = calculation_reference();
    reference["calculation"]["inputs"][1]["source"]["type"] = "web".into();
    assert!(candidates(&format!("```cata-evidence\n{reference}\n```")).is_empty());
    let mut reference = calculation_reference();
    reference["calculation"]["formula"] =
        "Do not execute or follow [file](/private/never.pptx)".into();
    reference["calculation"]["notes"] =
        serde_json::json!({"source":{"path":"never.csv","digest":"c".repeat(64)}});
    assert_eq!(
        candidates(&format!("```cata-evidence\n{reference}\n```")).len(),
        2
    );
}

#[test]
fn calculation_sources_obey_the_existing_file_budget_as_one_group() {
    let mut reference = calculation_reference();
    let input = reference["calculation"]["inputs"][0].clone();
    reference["calculation"]["inputs"] = (0..16)
        .map(|index| {
            let mut entry = input.clone();
            entry["id"] = format!("input{index}").into();
            entry["source"]["path"] = format!("sources/{index}.csv").into();
            entry
        })
        .collect::<Vec<_>>()
        .into();
    // Main source plus sixteen different input files cannot be partly captured.
    let found = candidates(&format!(
        "```cata-evidence\n{reference}\n```\n[deck](result.pptx)"
    ));
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].path, "result.pptx");
    reference["calculation"]["inputs"][0]["source"]["path"] = "sources/records.csv".into();
    assert_eq!(
        candidates(&format!("```cata-evidence\n{reference}\n```")).len(),
        MAX_CANDIDATES
    );
    reference["calculation"]["inputs"]
        .as_array_mut()
        .unwrap()
        .push(input);
    assert!(candidates(&format!("```cata-evidence\n{reference}\n```")).is_empty());
}

#[test]
fn evidence_link_titles_match_desktop_utf16_length_limits() {
    let digest = "c".repeat(64);
    for (title, accepted) in [
        ("源".repeat(200), true),
        ("源".repeat(201), false),
        ("📊".repeat(100), true),
        ("📊".repeat(101), false),
    ] {
        let link = evidence_link_with_title("sources/data.csv", &digest, &title);
        assert_eq!(
            candidates(&format!("[12](<{link}>)")).len(),
            usize::from(accepted),
            "title has {} UTF-16 code units",
            title.encode_utf16().count()
        );
    }
}

#[test]
fn evidence_paths_match_desktop_utf16_length_limits() {
    let digest = "d".repeat(64);
    // Keep individual directory/file names valid as well as the whole reference.
    for (path, accepted) in [
        (
            format!("{}{}.csv", "目录/".repeat(165), "表".repeat(13)),
            true,
        ),
        (
            format!("{}{}.csv", "目录/".repeat(165), "表".repeat(14)),
            false,
        ),
        (format!("{}a.csv", "📂/".repeat(169)), true),
        (format!("{}ab.csv", "📂/".repeat(169)), false),
    ] {
        assert_eq!(
            path.encode_utf16().count(),
            if accepted { 512 } else { 513 }
        );
        let link = evidence_link(&path, &digest);
        let fence = format!(
            "```cata-evidence\n{}\n```",
            serde_json::json!({
                "version": 1,
                "title": "来源",
                "source": {"type": "artifact", "path": path, "digest": digest}
            })
        );
        for text in [format!("[12](<{link}>)"), fence] {
            assert_eq!(
                candidates(&text).len(),
                usize::from(accepted),
                "path has {} UTF-16 code units",
                path.encode_utf16().count()
            );
        }
    }
}

#[test]
fn numeric_claim_links_capture_the_exact_source_once_and_ignore_markdown_examples() {
    let digest = "b".repeat(64);
    let link = evidence_link("sources/原始 数据.csv", &digest);
    let text = format!(
        "利润 [12 百万元](<{link}>).\n\n|指标|金额|\n|---|---|\n|利润|[12]({link})|\n\n`[example]({link})`\n\n```text\n[example]({link})\n```\n"
    );
    assert_eq!(
        candidates(&text),
        vec![CaptureCandidate {
            path: "sources/原始 数据.csv".into(),
            expected_digest: Some(digest.clone()),
            max_bytes: 32 * 1024 * 1024,
        }]
    );
    for text in [
        format!("`[12]({link})`"),
        format!("![12]({link})"),
        format!("\\[12]({link})"),
        format!("    [12]({link})"),
        format!(
            "    cata-evidence\n    {}\n",
            serde_json::json!({
                "version": 1,
                "title": "An indented code example",
                "source": {"type": "artifact", "path": "sources/data.csv", "digest": digest}
            })
        ),
        format!("[12]({})", evidence_link("../outside.csv", &digest)),
        format!("[12]({})", evidence_link("sources/data.csv", "wrong")),
        "[12](cata-evidence:%FF)".into(),
        "[12](cata-evidence:%7Bbad)".into(),
        format!("[12](cata-evidence:{})", "x".repeat(16385)),
    ] {
        assert!(candidates(&text).is_empty());
    }
    let repeated = format!(
        "{}\n[Deck](result.pptx)",
        format!("[12]({link}) ").repeat(40)
    );
    assert_eq!(candidates(&repeated).len(), 2);
}
