use serde_yaml::{Mapping, Value};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

const SKILL_ROOT: &str = "skills/market-research-report";

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("repository root must exist")
}

fn read_repo_file(relative: &str) -> String {
    fs::read_to_string(repo_root().join(relative))
        .unwrap_or_else(|error| panic!("failed to read {relative}: {error}"))
        .replace("\r\n", "\n")
}

fn split_frontmatter(input: &str) -> (&str, &str) {
    let rest = input
        .strip_prefix("---\n")
        .expect("document must start with YAML frontmatter");
    rest.split_once("\n---\n")
        .expect("document must close YAML frontmatter")
}

fn mapping<'a>(value: &'a Value, context: &str) -> &'a Mapping {
    value
        .as_mapping()
        .unwrap_or_else(|| panic!("{context} must be a YAML mapping"))
}

fn get<'a>(map: &'a Mapping, key: &str) -> &'a Value {
    map.get(Value::String(key.to_owned()))
        .unwrap_or_else(|| panic!("missing YAML key: {key}"))
}

#[test]
fn migrated_skill_has_private_bundle_metadata_and_all_references() {
    let skill = read_repo_file(&format!("{SKILL_ROOT}/SKILL.md"));
    let (frontmatter, body) = split_frontmatter(&skill);
    let yaml: Value = serde_yaml::from_str(frontmatter).expect("SKILL frontmatter must parse");
    let root = mapping(&yaml, "SKILL frontmatter");
    let keys: BTreeSet<&str> = root
        .keys()
        .map(|key| key.as_str().expect("SKILL metadata keys must be strings"))
        .collect();
    assert_eq!(keys, BTreeSet::from(["description", "metadata", "name"]));
    assert_eq!(get(root, "name").as_str(), Some("market-research-report"));
    assert!(
        get(root, "description")
            .as_str()
            .is_some_and(|description| description.contains("行业研究报告"))
    );

    let metadata = mapping(get(root, "metadata"), "metadata");
    assert_eq!(
        get(metadata, "short-description").as_str(),
        Some("撰写一级市场行业研究报告")
    );

    for resource in [
        "references/workflow.md",
        "references/content_quality_rules.md",
        "references/report_pattern_library.md",
        "references/source_and_evidence_rules.md",
        "references/word_delivery_format.md",
    ] {
        assert!(
            body.contains(resource),
            "SKILL does not route to {resource}"
        );
        assert!(repo_root().join(SKILL_ROOT).join(resource).is_file());
    }

    assert!(!repo_root().join(SKILL_ROOT).join("scripts").exists());
    assert!(!repo_root().join(SKILL_ROOT).join("agents").exists());
}

#[test]
fn migrated_skill_owns_research_evidence_and_routes_word_delivery_to_documents() {
    let skill = read_repo_file(&format!("{SKILL_ROOT}/SKILL.md"));
    for required in [
        "普通 Markdown",
        "事实—来源台账",
        "`documents` Skill 独占 DOCX",
        "assets/docx-profile.yaml",
        "最终文件、哈希",
    ] {
        assert!(
            skill.contains(required),
            "missing composition rule: {required}"
        );
    }

    let source_rules = read_repo_file(&format!(
        "{SKILL_ROOT}/references/source_and_evidence_rules.md"
    ));
    for required in ["来源内容契约", "事实—来源台账", "人类可读"] {
        assert!(
            source_rules.contains(required),
            "source rules missing evidence contract term: {required}"
        );
    }
}

#[test]
fn market_report_owns_a_declarative_docx_profile_and_plain_markdown_fixture() {
    let profile_path = format!("{SKILL_ROOT}/assets/docx-profile.yaml");
    let compiled_profile_path = format!("{SKILL_ROOT}/assets/documents-profile.json");
    let fixture_path = format!("{SKILL_ROOT}/examples/format-fixture.md");
    let profile_text = read_repo_file(&profile_path);
    let profile: Value = serde_yaml::from_str(&profile_text).expect("profile YAML must parse");
    let profile_root = mapping(&profile, "profile");
    assert_eq!(get(profile_root, "schema_version").as_i64(), Some(1));
    assert_eq!(
        get(profile_root, "id").as_str(),
        Some("market-research-report")
    );
    let styles = mapping(get(profile_root, "styles"), "styles");
    let risk_heading = mapping(get(styles, "MarketRiskHeading"), "MarketRiskHeading");
    assert_eq!(get(risk_heading, "based_on").as_str(), Some("Heading2"));
    assert_eq!(get(risk_heading, "outline_level").as_i64(), Some(1));
    assert!(repo_root().join(&profile_path).is_file());
    assert!(repo_root().join(&compiled_profile_path).is_file());
    assert!(repo_root().join(&fixture_path).is_file());
    let fixture = read_repo_file(&fixture_path);
    assert!(!fixture.contains("::: {role="));
    assert!(fixture.contains("# 一、行业现实与驱动因素"));
    assert!(fixture.lines().any(|line| line.starts_with('|')));

    let compiled: serde_json::Value = serde_json::from_str(&read_repo_file(&compiled_profile_path))
        .expect("compiled documents profile JSON must parse");
    assert_eq!(compiled["schema_version"], 1);
    assert_eq!(compiled["id"], "market-research-report");
}

#[test]
fn word_delivery_routes_exact_values_to_the_profile() {
    let delivery = read_repo_file(&format!("{SKILL_ROOT}/references/word_delivery_format.md"));
    assert!(delivery.contains("assets/docx-profile.yaml"));
    assert!(delivery.contains("共同构成行业研究报告最终 Word 的格式合同"));
    for duplicate in ["w:sz=24", "w:sz=44", "2.54cm", "9000 DXA", "D9EAF7"] {
        assert!(
            !delivery.contains(duplicate),
            "Word delivery duplicates profile value: {duplicate}"
        );
    }
}

#[test]
fn market_report_table_format_is_an_explicit_profile_contract() {
    let profile_text = read_repo_file(&format!("{SKILL_ROOT}/assets/docx-profile.yaml"));
    let profile: Value = serde_yaml::from_str(&profile_text).expect("profile YAML must parse");
    let root = mapping(&profile, "profile");

    let styles = mapping(get(root, "styles"), "styles");
    let table_style = mapping(get(styles, "MarketTable"), "MarketTable");
    assert_eq!(get(table_style, "type").as_str(), Some("table"));
    let table_run = mapping(get(table_style, "run"), "MarketTable.run");
    assert_eq!(
        get(table_run, "cjk_font").as_str(),
        Some("{fonts.body_cjk}")
    );
    assert_eq!(get(table_run, "latin_font").as_str(), Some("{fonts.latin}"));
    assert_eq!(get(table_run, "size").as_str(), Some("10.5pt"));

    let tables = mapping(get(root, "tables"), "tables");
    let market = mapping(get(tables, "market"), "tables.market");
    for (key, expected) in [
        ("style", "MarketTable"),
        ("layout", "fixed"),
        ("width", "158.75mm"),
        ("column_widths", "content"),
        ("numeric_alignment", "center"),
        ("text_alignment", "left"),
        ("vertical_alignment", "center"),
        ("border", "single;4;B4C6D7"),
        ("header_fill", "{colors.table_header}"),
    ] {
        assert_eq!(
            get(market, key).as_str(),
            Some(expected),
            "tables.market.{key}"
        );
    }
    assert_eq!(get(market, "repeat_header").as_bool(), Some(true));
    assert_eq!(get(market, "header_bold").as_bool(), Some(true));
    assert_eq!(get(market, "max_columns").as_i64(), Some(6));
    assert_eq!(
        get(market, "allow_row_break_across_pages").as_bool(),
        Some(false)
    );
    let padding = mapping(get(market, "cell_padding"), "tables.market.cell_padding");
    for (side, expected) in [
        ("top", "4pt"),
        ("right", "5pt"),
        ("bottom", "4pt"),
        ("left", "5pt"),
    ] {
        assert_eq!(get(padding, side).as_str(), Some(expected));
    }

    let delivery = read_repo_file(&format!("{SKILL_ROOT}/references/word_delivery_format.md"));
    for required in ["docx-profile.yaml", "每张表最多 6 列", "普通段落表题"] {
        assert!(
            delivery.contains(required),
            "table manual missing: {required}"
        );
    }
}

#[test]
fn migrated_skill_preserves_industry_report_quality_gates() {
    let skill = read_repo_file(&format!("{SKILL_ROOT}/SKILL.md"));
    for required in [
        "行业现实与驱动因素",
        "产业结构与价值分配",
        "竞争格局与机会约束",
        "投资判断与跟踪框架",
        "12 至 24 个月",
    ] {
        assert!(
            skill.contains(required),
            "industry report gate missing: {required}"
        );
    }
    assert!(
        skill.contains("正文每张 Markdown 表格")
            && skill.contains("普通段落表题")
            && skill.contains("紧邻"),
        "industry report gate must require an adjacent plain caption for every body table"
    );
    assert!(
        skill.contains("正文范围从 `# 行业入门` 开始") && skill.contains("直到附录开始之前"),
        "industry report gate must define the auditable body-table range"
    );
    assert!(
        skill.contains("事实—来源台账") && skill.contains("人类可读来源"),
        "industry report gate must keep auditable research evidence"
    );
    assert!(
        skill.contains("把冻结稿和格式契约交给 `documents` Skill"),
        "industry report gate must route DOCX mechanics to documents"
    );
    assert!(!skill.to_ascii_lowercase().contains("officecli"));
}

#[test]
fn migrated_skill_has_no_ib_tools_runtime_dependency() {
    let files = [
        "SKILL.md",
        "references/workflow.md",
        "references/content_quality_rules.md",
        "references/report_pattern_library.md",
        "references/source_and_evidence_rules.md",
        "references/word_delivery_format.md",
    ];
    for file in files {
        let contents = read_repo_file(&format!("{SKILL_ROOT}/{file}"));
        for forbidden in [
            "IB-Tools",
            "EvidenceFS",
            "curated_feeds",
            "server.mjs",
            "localhost",
        ] {
            assert!(
                !contents.contains(forbidden),
                "{file} contains private runtime dependency: {forbidden}"
            );
        }
    }
}
