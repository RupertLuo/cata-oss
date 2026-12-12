// Boundary: Production private-Skill packaging and content-contract tests; verifies released
// package trees and product boundaries without owning Skill prose or Runtime behavior.

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;

use catalyst_private_skills::BundleReader;
use catalyst_private_skills::PackRequest;
use catalyst_private_skills::PackageCatalogFile;
use catalyst_private_skills::PrivateSkillError;
use catalyst_private_skills::PrivateSkillManifest;
use catalyst_private_skills::PrivateSkillProvider;
use catalyst_private_skills::PublishedSkillKey;
use catalyst_private_skills::ReleaseIdentity;
use catalyst_private_skills::SkillDataKey;
use catalyst_private_skills::SkillKeyAccess;
use catalyst_private_skills::SkillKeyFuture;
use catalyst_private_skills::pack_skills;
use codex_skills_extension::SkillProvider;
use codex_skills_extension::provider::SkillListQuery;
use proc_macro2::TokenStream;
use proc_macro2::TokenTree;
use syn::Expr;
use syn::Lit;
use syn::Pat;
use syn::visit;
use syn::visit::Visit;

const DOCUMENT_DELIVERY_SKILLS: [&str; 8] = [
    "dd-meeting-prep",
    "due-diligence-report",
    "find-a-share-comps",
    "find-ma-comparable-transactions",
    "investment-agreement-review",
    "map-industry-chain",
    "market-research-report",
    "professional-memo-writing",
];

const SCRIPTED_SKILLS_USING_PACKAGE_ROOT: [&str; 3] = [
    "company-research-report",
    "finding-market-comparable-cases",
    "html-transfer-pptx",
];

static EMBEDDED_RELEASE_SCAN_BUNDLE: &[u8] = include_bytes!("fixtures/release-scan.bundle");

#[test]
fn every_production_skill_has_complete_unique_version_two_metadata() {
    let skills_root = production_skills_root();
    let all_directories = immediate_directories(&skills_root);
    let catalog_contents = fs::read_to_string(skills_root.join("catalog.toml")).unwrap();
    let catalog = PackageCatalogFile::load(&skills_root, &catalog_contents).unwrap();
    let directory_names = all_directories
        .iter()
        .map(|path| path.file_name().unwrap().to_string_lossy().to_string())
        .collect::<BTreeSet<_>>();
    let packaged_skill_ids = catalog
        .iter()
        .map(|package| package.id.as_str())
        .collect::<BTreeSet<_>>();
    for retired in [
        "officecli-xlsx",
        "officecli-financial-model",
        "opencli-browser",
    ] {
        assert!(!directory_names.contains(retired));
        assert!(!packaged_skill_ids.contains(retired));
    }
    for replacement in ["xlsx", "financial-model", "browser-automation"] {
        assert!(directory_names.contains(replacement));
        assert!(packaged_skill_ids.contains(replacement));
    }
    assert!(
        packaged_skill_ids
            .iter()
            .all(|id| directory_names.contains(*id))
    );
    let data_sync_shadows = BTreeSet::<&str>::new();
    assert_eq!(
        directory_names
            .iter()
            .map(String::as_str)
            .filter(|id| !packaged_skill_ids.contains(id))
            .collect::<BTreeSet<_>>(),
        data_sync_shadows
    );
    let directories = all_directories
        .into_iter()
        .filter(|path| {
            packaged_skill_ids.contains(path.file_name().unwrap().to_string_lossy().as_ref())
        })
        .collect::<Vec<_>>();
    for skill_id in [
        "map-industry-chain",
        "find-ma-comparable-transactions",
        "investment-agreement-review",
    ] {
        assert!(
            catalog.get(skill_id).is_some(),
            "new production Skill is missing from the package catalog: {skill_id}"
        );
    }

    let mut manifests = BTreeMap::new();
    for directory in directories {
        assert!(directory.join("SKILL.md").is_file());
        let directory_name = directory.file_name().unwrap().to_string_lossy();
        assert!(
            catalog.get(&directory_name).is_some(),
            "{directory_name} is in the private tree and must be cataloged"
        );

        assert!(directory.join("catalyst-skill.toml").is_file());
        let manifest = PrivateSkillManifest::load(&directory).unwrap();
        assert_eq!(manifest.skill_id, directory_name);
        assert!(catalog.get(&manifest.skill_id).is_some());
        assert_eq!(
            manifest.required_capability,
            format!("skill.{}", manifest.skill_id)
        );
        assert!(
            manifests
                .insert(manifest.skill_id.clone(), manifest)
                .is_none(),
            "duplicate production private Skill ID"
        );
    }

    for manifest in manifests.values() {
        assert_eq!(manifest.schema_version, 2);
    }

    let packed = pack_skills(PackRequest {
        source: skills_root.clone(),
    })
    .unwrap();
    // The catalog no longer holds anything but private packages, so it packs one for one.
    assert_eq!(packed.encrypted.catalog.len(), catalog.iter().count());
    assert_eq!(packed.encrypted.releases.len(), catalog.iter().count());
    // `catalyst.access` was the Expert packages' capability; nothing claims it now.
    assert_eq!(
        packed
            .encrypted
            .catalog
            .iter()
            .filter(|entry| entry.required_capability == "catalyst.access")
            .count(),
        0
    );
}

#[test]
fn production_skill_dependencies_resolve_inside_an_acyclic_catalog() {
    let skills_root = production_skills_root();
    let mut graph = BTreeMap::<String, BTreeSet<String>>::new();

    for skill_root in immediate_directories(&skills_root) {
        if !skill_root.join("catalyst-skill.toml").is_file() {
            continue;
        }
        let manifest = PrivateSkillManifest::load(&skill_root).unwrap();
        assert!(
            graph
                .insert(manifest.skill_id.clone(), manifest.dependencies)
                .is_none(),
            "duplicate production private Skill ID"
        );
    }

    for (skill_id, dependencies) in &graph {
        assert!(
            !dependencies.contains(skill_id),
            "{skill_id} depends on itself"
        );
        for dependency in dependencies {
            assert!(
                graph.contains_key(dependency),
                "{skill_id} depends on missing production Skill {dependency}"
            );
            assert!(
                !dependency.to_ascii_lowercase().contains("officecli"),
                "{skill_id} depends on retired OfficeCLI Skill {dependency}"
            );
        }
    }

    let mut unresolved = graph;
    while !unresolved.is_empty() {
        let ready = unresolved
            .iter()
            .filter_map(|(skill_id, dependencies)| {
                dependencies.is_empty().then_some(skill_id.clone())
            })
            .collect::<Vec<_>>();
        assert!(
            !ready.is_empty(),
            "production Skill dependency cycle: {:?}",
            unresolved.keys().collect::<Vec<_>>()
        );
        for skill_id in ready {
            unresolved.remove(&skill_id);
            for dependencies in unresolved.values_mut() {
                dependencies.remove(&skill_id);
            }
        }
    }
}

#[test]
fn every_production_skill_declares_its_complete_runtime_tree() {
    let skills_root = production_skills_root();
    for skill_root in immediate_directories(&skills_root) {
        let manifest_path = skill_root.join("catalyst-skill.toml");
        if !manifest_path.is_file() {
            continue;
        }
        let manifest = PrivateSkillManifest::load(&skill_root).unwrap();
        let expected_runtime_files = walkdir::WalkDir::new(&skill_root)
            .follow_links(false)
            .into_iter()
            .map(Result::unwrap)
            .filter(|entry| entry.file_type().is_file())
            .map(|entry| {
                entry
                    .path()
                    .strip_prefix(&skill_root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/")
            })
            .filter(|path| {
                !matches!(path.as_str(), "SKILL.md" | "catalyst-skill.toml")
                    && !path.starts_with("tests/")
                    && !path.contains("/__pycache__/")
                    && !path.ends_with(".pyc")
            })
            .collect::<BTreeSet<_>>();
        assert_eq!(
            manifest
                .runtime
                .files
                .iter()
                .cloned()
                .collect::<BTreeSet<_>>(),
            expected_runtime_files,
            "{} runtime.files must equal its complete production attachment tree",
            manifest.skill_id
        );
        assert_eq!(manifest.runtime.files.len(), expected_runtime_files.len());
    }
}

#[test]
fn documents_manifest_and_skill_use_package_materialization() {
    let documents_root = production_skills_root().join("documents");
    let manifest = PrivateSkillManifest::load(&documents_root).unwrap();
    assert_eq!(manifest.version, "1.1.0");
    assert!(
        manifest
            .runtime
            .files
            .contains(&"scripts/validate_docx.py".to_string())
    );
    assert!(
        !manifest
            .runtime
            .files
            .contains(&"render_docx.py".to_string())
    );
    let expected_manifest_files = manifest
        .runtime
        .files
        .iter()
        .cloned()
        .chain(["SKILL.md".to_string()])
        .collect::<BTreeSet<_>>();
    let listed_manifest_files = fs::read_to_string(documents_root.join("manifest.txt"))
        .unwrap()
        .lines()
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect::<BTreeSet<_>>();
    assert_eq!(listed_manifest_files, expected_manifest_files);

    let skill = fs::read_to_string(documents_root.join("SKILL.md")).unwrap();
    assert!(skill.contains("private_skills.materialize"));
    assert!(!skill.contains("materialize_script"));
    assert!(skill.contains("scripts/validate_docx.py"));
    assert!(!skill.to_ascii_lowercase().contains("officecli"));
}

#[test]
fn market_report_uses_package_materialization() {
    let market_root = production_skills_root().join("market-research-report");
    let manifest = PrivateSkillManifest::load(&market_root).unwrap();

    assert_eq!(manifest.version, "1.3.2");
    let skill = fs::read_to_string(market_root.join("SKILL.md")).unwrap();
    assert!(skill.contains("private_skills.materialize"));
    assert!(!skill.contains("materialize_script"));
}

#[test]
fn market_report_profile_and_source_appendix_enforce_readable_tables() {
    let skill_root = production_skills_root().join("market-research-report");
    let profile: serde_yaml::Value = serde_yaml::from_str(
        &fs::read_to_string(skill_root.join("assets/docx-profile.yaml")).unwrap(),
    )
    .unwrap();
    assert_eq!(profile["tables"]["market"]["max_columns"].as_u64(), Some(6));

    let source_rules =
        fs::read_to_string(skill_root.join("references/source_and_evidence_rules.md")).unwrap();
    assert!(
        source_rules.contains("| 材料（标题超链接） | 来源与日期 | 推荐理由 | 复核与使用说明 |")
    );
    assert!(source_rules.contains("更完整的来源元数据保留在本 Skill 的事实—来源工作台账"));

    let word_rules =
        fs::read_to_string(skill_root.join("references/word_delivery_format.md")).unwrap();
    assert!(word_rules.contains("每张表最多 6 列"));
}

#[test]
fn market_report_contract_uses_plain_markdown_and_one_terminal_risk_component() {
    let skill_root = production_skills_root().join("market-research-report");
    let skill = fs::read_to_string(skill_root.join("SKILL.md")).unwrap();
    assert!(skill.contains("正文只使用标准 Markdown"));
    assert!(skill.contains("不得用临时 PowerShell 脚本或直接修补 OOXML"));
    assert!(skill.contains("`documents` Skill 独占 DOCX"));

    let workflow = fs::read_to_string(skill_root.join("references/workflow.md")).unwrap();
    assert!(workflow.contains("普通 Markdown"));
    assert!(workflow.contains("第四章末尾"));

    let word_rules =
        fs::read_to_string(skill_root.join("references/word_delivery_format.md")).unwrap();
    assert!(word_rules.contains("全篇一次"));
    assert!(word_rules.contains("不得出现宿主专用引用 token"));
}

#[test]
fn document_business_skills_delegate_word_implementation_to_documents() {
    let skills_root = production_skills_root();
    for skill_id in DOCUMENT_DELIVERY_SKILLS {
        let root = skills_root.join(skill_id);
        for required in ["assets/documents-profile.json", "assets/docx-profile.yaml"] {
            assert!(
                root.join(required).is_file(),
                "{skill_id} must retain `{required}`"
            );
        }

        let skill = fs::read_to_string(root.join("SKILL.md")).unwrap();
        assert!(skill.contains("private_skills.materialize"));
        assert!(skill.contains("文档职责边界：业务 Skill 冻结内容和格式契约"));
        for retired in [
            "documents-runtime.mjs",
            "documents_adapter.py",
            "apply-word-profile.mjs",
            "verify-word-format.mjs",
        ] {
            assert!(!root.join("scripts").join(retired).exists());
            assert!(!skill.contains(retired));
        }
    }
}

#[test]
fn spreadsheet_skills_have_an_explicit_acyclic_dependency_boundary() {
    let skills_root = production_skills_root();
    let xlsx = PrivateSkillManifest::load(&skills_root.join("xlsx")).unwrap();
    let financial_model = PrivateSkillManifest::load(&skills_root.join("financial-model")).unwrap();
    let comps = PrivateSkillManifest::load(&skills_root.join("comps-analysis")).unwrap();
    let checklist = PrivateSkillManifest::load(&skills_root.join("dd-checklist")).unwrap();

    assert!(xlsx.dependencies.is_empty());
    assert_eq!(
        financial_model.dependencies,
        BTreeSet::from(["xlsx".to_string()])
    );
    assert_eq!(comps.dependencies, BTreeSet::from(["xlsx".to_string()]));
    assert_eq!(checklist.dependencies, BTreeSet::from(["xlsx".to_string()]));
    assert_eq!(financial_model.version, "1.1.0");

    let xlsx_skill = fs::read_to_string(skills_root.join("xlsx/SKILL.md")).unwrap();
    let model_skill = fs::read_to_string(skills_root.join("financial-model/SKILL.md")).unwrap();
    for manifest in [&xlsx, &financial_model, &comps, &checklist] {
        assert!(
            manifest
                .dependencies
                .iter()
                .all(|dependency| !dependency.starts_with("officecli"))
        );
        assert!(
            manifest
                .runtime
                .files
                .iter()
                .all(|path| !path.to_ascii_lowercase().contains("officecli"))
        );
    }
    assert!(xlsx_skill.contains("Do not use a spreadsheet gateway"));
    assert!(!xlsx_skill.contains("MCP spreadsheet gateway"));
    assert!(model_skill.contains("declared `xlsx` dependency"));
    for recipe in [
        "references/three-statement.md",
        "references/dcf.md",
        "references/lbo.md",
        "references/review-and-delivery.md",
    ] {
        assert!(model_skill.contains(recipe));
        assert!(financial_model.runtime.files.contains(&recipe.to_string()));
    }
    assert!(
        financial_model
            .runtime
            .files
            .contains(&"scripts/validate_model.py".to_string())
    );

    let transactions =
        fs::read_to_string(skills_root.join("find-ma-comparable-transactions/SKILL.md")).unwrap();
    assert!(transactions.contains("`financial-model`"));
    assert!(!transactions.contains("documents-financial-model"));
}

#[test]
fn qcc_uses_the_supported_browser_capability_directly() {
    let skills_root = production_skills_root();
    let qcc = PrivateSkillManifest::load(&skills_root.join("qcc")).unwrap();
    assert_eq!(
        qcc.dependencies,
        BTreeSet::from(["browser-automation".to_string()])
    );

    let skill = fs::read_to_string(skills_root.join("qcc/SKILL.md")).unwrap();
    let workflow =
        fs::read_to_string(skills_root.join("qcc/references/browser-workflow.md")).unwrap();
    assert!(!skill.contains("opencli-browser"));
    assert!(!workflow.contains("opencli-browser"));
}

#[test]
fn catalyst_ppt_pro_runtime_has_no_retired_officecli_dependency() {
    let root = production_skills_root().join("catalyst-ppt-pro");
    let manifest = PrivateSkillManifest::load(&root).unwrap();
    for relative in &manifest.runtime.files {
        let path = root.join(relative);
        let extension = path.extension().and_then(|value| value.to_str());
        if matches!(extension, Some("py" | "md" | "json" | "toml")) {
            let content = fs::read_to_string(&path).unwrap();
            assert!(
                !content.to_ascii_lowercase().contains("officecli"),
                "PPT Pro runtime file still depends on retired OfficeCLI: {relative}"
            );
        }
    }
}

#[test]
fn due_diligence_report_has_a_product_neutral_iterative_production_contract() {
    let root = production_skills_root().join("due-diligence-report");
    let manifest = PrivateSkillManifest::load(&root).unwrap();
    assert_eq!(manifest.version, "1.0.7");
    assert!(manifest.dependencies.is_empty());
    assert!(
        manifest
            .runtime
            .files
            .contains(&"references/production_workflow.md".to_string())
    );
    assert!(
        manifest
            .runtime
            .files
            .contains(&"references/information-request-data.schema.json".to_string())
    );
    assert!(
        manifest
            .runtime
            .files
            .contains(&"scripts/validate_information_request_data.py".to_string())
    );
    assert!(
        root.join("scripts/validate_information_request_data.py")
            .is_file()
    );

    let skill = fs::read_to_string(root.join("SKILL.md")).unwrap();
    for required in [
        "references/production_workflow.md",
        "initial-draft",
        "supplement-revision",
        "文档生产硬门禁",
        "顶层 `schemaVersion + mode + requests`",
        "严禁写成“认缴111.1111万元×2”",
        "未取得 `VALID` 不得声称完成",
        "不得改用其他文档写入器",
    ] {
        assert!(
            skill.contains(required),
            "SKILL.md must require `{required}`"
        );
    }

    let contract = fs::read_to_string(root.join("references/production_workflow.md")).unwrap();
    for required in [
        "模板工作树",
        "清单—工作树映射",
        "材料清单",
        "覆盖与冲突",
        "initial-draft",
        "supplement-revision",
        "content-markdown",
        "source-ledger",
        "information-request-list",
        "information-request-data",
        "deliverables/information-request-data.json",
        "`kind=chapter|section`",
        "`paragraphSlot`",
        "`tableSlot`",
        "delivery-docx",
        "`documents`",
        "同一主体、同一余额或认缴总额",
        "分期实缴或本期发生额才逐行求和",
        "不得把重复展示的认缴总额改写成各期认缴额",
        "生成前必须实际读取",
        "scripts/validate_information_request_data.py",
        "未取得 `VALID` 结果前禁止进入 Word 交付",
        "`changeFromPrevious` 只允许 `new|carried|modified|resolutionProposed`",
        "不得把同年3月写成晚于同年5月",
        "实际列出的去重主体数一致",
    ] {
        assert!(
            contract.contains(required),
            "production contract must include `{required}`"
        );
    }

    let gates = fs::read_to_string(root.join("references/quality_gates.md")).unwrap();
    assert!(gates.contains("重复认缴额只能计一次"));
    assert!(gates.contains("分期实缴额才可求和"));
    assert!(gates.contains("其他独立总额来源勾稽"));
    assert!(gates.contains("数值正确但列语义被改写仍属于事实错误"));
    assert!(gates.contains("逐字复制自本轮输入提供的32位小写十六进制稳定引用"));
    assert!(gates.contains("输入未提供相应引用时必须写空数组"));
    assert!(gates.contains("任何一条 schema 错误都必须返工"));
    assert!(gates.contains("没有取得该脚本的 `VALID` 结果"));
    assert!(gates.contains("日期先后关系写反"));
    assert!(gates.contains("实际列出的去重主体数不一致"));
    for forbidden in [
        "SQLite",
        "projectId",
        "project_id",
        "Core Local API",
        "Renderer",
        "runtime_artifact_id",
        "officecli",
        "OfficeCLI",
    ] {
        assert!(
            !contract.contains(forbidden),
            "production contract must not depend on `{forbidden}`"
        );
    }

    let schema: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(root.join("references/information-request-data.schema.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(schema["type"], "object");
    assert_eq!(schema["additionalProperties"], false);
    assert_eq!(schema["properties"]["schemaVersion"]["const"], 1);
    assert_eq!(schema["properties"]["requests"]["maxItems"], 2_000);
    let request = &schema["properties"]["requests"]["items"];
    assert_eq!(request["additionalProperties"], false);
    assert_eq!(request["properties"]["sectionRefs"]["maxItems"], 64);
    assert_eq!(
        request["properties"]["sectionRefs"]["items"]["pattern"],
        "^[0-9a-f]{32}$"
    );
    assert_eq!(
        request["properties"]["checklistLinks"]["items"]["properties"]["itemRef"]["pattern"],
        "^[0-9a-f]{32}$"
    );
    assert_eq!(
        request["properties"]["responseMaterialRefs"]["items"]["pattern"],
        "^[0-9a-f]{32}$"
    );
    assert_eq!(
        request["properties"]["priority"]["enum"],
        serde_json::json!(["a", "b", "c"])
    );
    assert_eq!(
        request["properties"]["recommendedAction"]["enum"],
        serde_json::json!(["keepOpen", "fulfill", "waive"]),
    );
    assert_eq!(
        request["required"],
        serde_json::json!([
            "proposalKey",
            "sectionRefs",
            "checklistLinks",
            "subject",
            "requestedMaterials",
            "verificationPurpose",
            "priority",
            "coverageBasis",
            "changeFromPrevious",
            "recommendedAction",
            "responseMaterialRefs",
            "rationale",
        ]),
    );
}

#[test]
fn scripted_skills_use_the_materialized_package_root_directly() {
    let skills_root = production_skills_root();
    for skill_id in SCRIPTED_SKILLS_USING_PACKAGE_ROOT {
        let skill = fs::read_to_string(skills_root.join(skill_id).join("SKILL.md")).unwrap();
        assert!(skill.contains("private_skills.materialize"));
        assert!(skill.contains("returned `root`") || skill.contains("返回的 `root`"));
        assert!(!skill.contains("materialize_script"));
    }
}

#[test]
fn investment_agreement_business_gate_survives_the_word_workflow_cleanup() {
    let skills_root = production_skills_root();

    let agreement = skills_root.join("investment-agreement-review");
    assert!(agreement.join("scripts/delivery-gate.mjs").is_file());
    assert!(agreement.join("tests/delivery-gate.test.mjs").is_file());
    assert!(!agreement.join("scripts/workflow.mjs").exists());
}

#[test]
fn meeting_minute_keeps_business_orchestration_but_delegates_word_validation() {
    let root = production_skills_root().join("meeting-minute");
    let skill = fs::read_to_string(root.join("SKILL.md")).unwrap();
    assert!(skill.contains("private_skills.materialize"));
    assert!(skill.contains("`documents` Skill"));
    assert!(root.join("scripts/workflow.mjs").is_file());
    assert!(!root.join("scripts/verify-word-format.mjs").exists());
    assert!(!skill.contains("verify-word-format.mjs"));
}

#[tokio::test]
async fn market_report_is_packaged_without_private_skill_dependencies() {
    let skills_root = production_skills_root();
    let manifest = PrivateSkillManifest::load(&skills_root.join("market-research-report")).unwrap();
    assert!(manifest.dependencies.is_empty());

    let packed = pack_skills(PackRequest {
        source: skills_root,
    })
    .unwrap();
    let parent_entries = packed
        .encrypted
        .catalog
        .iter()
        .filter(|entry| entry.skill_id == "market-research-report")
        .collect::<Vec<_>>();
    assert_eq!(parent_entries.len(), 1);
    assert!(parent_entries[0].dependencies.is_empty());

    let capabilities = BTreeSet::from(["skill.market-research-report".to_string()]);
    let provider = PrivateSkillProvider::new(
        Arc::new(BundleReader::new(packed.encrypted.bundle).unwrap()),
        Arc::new(ProductionKeyAccess {
            keys: packed.encrypted.keys,
        }),
    );
    provider.initialize_entitlements(capabilities).unwrap();
    let catalog = provider
        .list(production_list_query("market-report-without-dependencies"))
        .await
        .unwrap();
    let parent = catalog
        .entries
        .iter()
        .find(|entry| entry.name == "market-research-report")
        .unwrap();
    assert!(parent.enabled);
    assert!(parent.package_dependencies.is_empty());
}

#[test]
fn market_report_dependency_graph_is_not_hard_coded_in_application_sources() {
    let repository = production_skills_root().parent().unwrap().to_path_buf();
    for relative in tracked_application_sources(&repository) {
        let contents = fs::read_to_string(repository.join(&relative)).unwrap();
        assert!(
            !contains_market_report_dependency_mapping(&contents),
            "{relative} hard-codes the market report dependency graph"
        );
    }
}

#[test]
fn dependency_mapping_scanner_detects_structural_rust_associations() {
    for source in [
        r#"fn check() { let mapping = ("market-research-report", "evidence-draft"); }"#,
        r###"fn check() { map.insert(r#"market-research-report"#, r##"render-docx"##); }"###,
        r#"fn check() { let dependencies = ["market-research-report", "render-docx"]; }"#,
        r#"fn check() { register("market-research-report", "evidence-draft"); }"#,
        r#"fn check() { dependencies!("market-research-report", "render-docx"); }"#,
        r#"
            fn check() {
                const PARENT: &str = "market-research-report";
                const CHILD: &str = "evidence-draft";
                register(PARENT, CHILD);
            }
        "#,
        &format!(
            "fn check() {{ let mapping = (\"market-research-report\",{}\"render-docx\"); }}",
            " ".repeat(8_192)
        ),
        r#"
            #[cfg(test)]
            mod tests {
                fn test_mapping() {
                    register("market-research-report", "render-docx");
                }
            }
            fn production() { register("market-research-report", "evidence-draft"); }
        "#,
        r#"
            fn mapping<'a>(value: &'a str) -> &'a str {
                let before = 'a';
                'label: loop { break 'label; }
                register("market-research-report", "evidence-draft");
                let after = 'z';
                value
            }
        "#,
        r#"
            #[cfg(any(test, unix))]
            fn production_mapping() {
                register("market-research-report", "evidence-draft");
            }
        "#,
        r#"
            struct Service;
            impl Service {
                #[cfg(test)]
                fn test_mapping() {
                    register("market-research-report", "render-docx");
                }

                fn production_mapping() {
                    register("market-research-report", "evidence-draft");
                }
            }
        "#,
    ] {
        assert!(
            contains_market_report_dependency_mapping(source),
            "mapping was not detected: {source}"
        );
    }
}

#[test]
fn dependency_mapping_scanner_ignores_non_associations() {
    for source in [
        r#"// "market-research-report" -> "evidence-draft""#,
        r#"/* map["market-research-report"] = "render-docx"; */"#,
        r#"const PARENT: &str = "market-research-report"; // "evidence-draft""#,
        r#"const CHILD: &str = "evidence-draft";"#,
        r#"const UNRELATED: &str = "market-research-reporting"; const CHILD: &str = "evidence-draft";"#,
        r#"
            fn parent_name() -> &'static str { "market-research-report" }
            fn child_name() -> &'static str { "evidence-draft" }
        "#,
        r#"
            const UNUSED_PARENT: &str = "market-research-report";
            const UNUSED_CHILD: &str = "render-docx";
        "#,
        r#"
            #[cfg(test)]
            mod tests {
                fn mapping() { register("market-research-report", "evidence-draft"); }
            }
        "#,
        r#"
            #[cfg(all(test, feature = "private-tests"))]
            fn mapping() { register("market-research-report", "render-docx"); }
        "#,
        r#"
            #[test]
            fn mapping() { register("market-research-report", "evidence-draft"); }
        "#,
        r#"
            #[cfg_attr(not(test), cfg(test))]
            fn mapping() { register("market-research-report", "render-docx"); }
        "#,
        r#"
            struct Service;
            impl Service {
                #[cfg(test)]
                fn mapping() { register("market-research-report", "evidence-draft"); }

                #[cfg(test)]
                const MAPPING: (&'static str, &'static str) =
                    ("market-research-report", "render-docx");

                #[cfg(test)]
                associated_mapping!("market-research-report" => "evidence-draft");
            }

            trait Contract {
                #[cfg(test)]
                fn mapping() { register("market-research-report", "evidence-draft"); }

                #[cfg(test)]
                const MAPPING: (&'static str, &'static str) =
                    ("market-research-report", "render-docx");

                #[cfg(test)]
                associated_mapping!("market-research-report" => "evidence-draft");
            }

            extern "C" {
                #[cfg(test)]
                foreign_mapping!("market-research-report" => "evidence-draft");
            }
        "#,
    ] {
        assert!(
            !contains_market_report_dependency_mapping(source),
            "non-mapping was rejected: {source}"
        );
    }
}

#[test]
fn dependency_mapping_scanner_resolves_lexical_bindings_and_shadowing() {
    for source in [
        r#"
            fn a() {
                let ID = "market-research-report";
                register(ID, "evidence-draft");
            }
            fn b() {
                let ID = "render-docx";
                consume(ID);
            }
        "#,
        r#"
            fn check() {
                let ID = "market-research-report";
                { let ID = "render-docx"; consume(ID); }
                register(ID, "evidence-draft");
            }
        "#,
        r#"
            mod a {
                const ID: &str = "market-research-report";
                fn check() { register(ID, "evidence-draft"); }
            }
            mod b {
                const ID: &str = "render-docx";
                fn unrelated() { consume(ID); }
            }
        "#,
        r#"
            fn check() {
                register(ID, "evidence-draft");
                const ID: &str = "market-research-report";
            }
        "#,
    ] {
        assert!(
            contains_market_report_dependency_mapping(source),
            "scoped mapping was not detected: {source}"
        );
    }

    for source in [
        r#"
            fn a() { let ID = "market-research-report"; consume(ID); }
            fn b() { let ID = "evidence-draft"; consume(ID); }
        "#,
        r#"
            fn check() {
                let ID = "market-research-report";
                { let ID = "evidence-draft"; consume(ID); }
                consume(ID);
            }
        "#,
    ] {
        assert!(
            !contains_market_report_dependency_mapping(source),
            "unrelated scoped bindings were rejected: {source}"
        );
    }
}

#[test]
fn dependency_mapping_scanner_reads_structural_macro_tokens() {
    for source in [
        r#"fn check() { phf_map! { "market-research-report" => "evidence-draft" }; }"#,
        r#"fn check() { maplit::hashmap! { "market-research-report" => "render-docx" }; }"#,
        r#"fn check() { nested!({ ["market-research-report"] => ("evidence-draft") }); }"#,
        r#"
            fn check() {
                let ID = "market-research-report";
                phf_map! { ID => "render-docx" };
            }
        "#,
    ] {
        assert!(
            contains_market_report_dependency_mapping(source),
            "macro mapping was not detected: {source}"
        );
    }

    for source in [
        r#"
            fn check() {
                first!("market-research-report");
                second!("evidence-draft");
            }
        "#,
        r#"fn check() { phf_map! { "market-research-report" => /* "evidence-draft" */ "other" }; }"#,
    ] {
        assert!(
            !contains_market_report_dependency_mapping(source),
            "unrelated macro tokens were rejected: {source}"
        );
    }
}

#[test]
fn tracked_application_rust_source_filter_excludes_tests_generated_and_typescript() {
    let listed = b"crates/core/src/lib.rs\0apps/ui/src/view.tsx\0services/api/src/main.ts\0crates/core/tests/integration.rs\0apps/ui/src/view.test.tsx\0services/api/src/generated/bindings.ts\0crates/core/src/vendor/copied.rs\0crates/core/target/debug.rs\0apps/ui/dist/app.ts\0apps/ui/src/view.js\0docs/src/example.rs\0";
    assert_eq!(
        tracked_application_sources_from_git_output(listed),
        ["crates/core/src/lib.rs"]
    );
}

#[test]
fn encrypted_release_bundle_and_embedding_hide_private_markers() {
    let fixture_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/release-scan-source")
        .canonicalize()
        .unwrap();
    let skill_root = fixture_root.join("release-scan-fixture");
    let marker_files = [
        skill_root.join("SKILL.md"),
        skill_root.join("references/private-marker.md"),
        skill_root.join("scripts/private-marker.js"),
    ];
    let markers = marker_files
        .iter()
        .map(|path| {
            fs::read(path)
                .unwrap()
                .split(|byte| byte.is_ascii_whitespace())
                .find(|token| token.starts_with(b"CATALYST_TEST_PRIVATE_"))
                .unwrap()
                .to_vec()
        })
        .collect::<Vec<_>>();
    let packed = pack_skills(PackRequest {
        source: fixture_root,
    })
    .unwrap();
    let executable = fs::read(std::env::current_exe().unwrap()).unwrap();

    BundleReader::new(EMBEDDED_RELEASE_SCAN_BUNDLE.to_vec()).unwrap();
    for marker in markers {
        assert!(!contains_bytes(&packed.bundle, &marker));
        assert!(!contains_bytes(EMBEDDED_RELEASE_SCAN_BUNDLE, &marker));
        assert!(!contains_bytes(&executable, &marker));
    }
}

fn production_skills_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("skills")
        .canonicalize()
        .unwrap()
}

fn production_list_query(turn_id: &str) -> SkillListQuery {
    SkillListQuery {
        turn_id: turn_id.to_string(),
        executor_roots: Vec::new(),
        resolved_executor_roots: Vec::new(),
        host_snapshot: None,
        include_host_skills: false,
        include_bundled_skills: false,
        include_orchestrator_skills: false,
        mcp_resources: None,
        executor_capability_discovery: None,
    }
}

fn tracked_application_sources(repository: &Path) -> Vec<String> {
    let output = Command::new("git")
        .args(["ls-files", "-z", "--", "crates", "apps", "services"])
        .current_dir(repository)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git ls-files failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    tracked_application_sources_from_git_output(&output.stdout)
}

fn tracked_application_sources_from_git_output(output: &[u8]) -> Vec<String> {
    let mut paths = output
        .split(|byte| *byte == 0)
        .filter(|path| !path.is_empty())
        .map(|path| String::from_utf8(path.to_vec()).unwrap())
        .filter(|path| is_application_source_path(path))
        .collect::<Vec<_>>();
    paths.sort();
    paths.dedup();
    paths
}

fn is_application_source_path(path: &str) -> bool {
    let components = path.split('/').collect::<Vec<_>>();
    let Some(file_name) = components.last() else {
        return false;
    };
    matches!(
        components.first().copied(),
        Some("crates" | "apps" | "services")
    ) && components.contains(&"src")
        && !components.iter().any(|component| {
            matches!(
                *component,
                "tests"
                    | "__tests__"
                    | "generated"
                    | "vendor"
                    | "node_modules"
                    | "target"
                    | "build"
                    | "dist"
            )
        })
        && !file_name.contains(".test.")
        && !file_name.contains(".spec.")
        && !file_name.ends_with("_test.rs")
        && Path::new(file_name)
            .extension()
            .and_then(|extension| extension.to_str())
            == Some("rs")
}

fn contains_market_report_dependency_mapping(source: &str) -> bool {
    let file = syn::parse_file(source).expect("tracked application Rust source must parse");
    let mut associations = AssociationVisitor {
        scopes: Vec::new(),
        prohibited: false,
    };
    associations.visit_file(&file);
    associations.prohibited
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum DependencyLiteral {
    Parent,
    Child,
}

fn dependency_literal(expr: &Expr) -> Option<DependencyLiteral> {
    let Expr::Lit(literal) = expr else {
        return None;
    };
    let Lit::Str(literal) = &literal.lit else {
        return None;
    };
    dependency_literal_value(&literal.value())
}

fn dependency_literal_value(value: &str) -> Option<DependencyLiteral> {
    match value {
        "market-research-report" => Some(DependencyLiteral::Parent),
        "evidence-draft" | "render-docx" | "officecli-docx" => Some(DependencyLiteral::Child),
        _ => None,
    }
}

type BindingScope = BTreeMap<String, Option<DependencyLiteral>>;

struct AssociationVisitor {
    scopes: Vec<BindingScope>,
    prohibited: bool,
}

impl AssociationVisitor {
    fn inspect_expression(&mut self, expr: &Expr) {
        let mut literals = ExpressionLiteralCollector {
            scopes: &self.scopes,
            found: BTreeSet::new(),
        };
        literals.visit_expr(expr);
        self.record(literals.found);
    }

    fn inspect_macro(&mut self, expression: &syn::Macro) {
        let mut literals = ExpressionLiteralCollector {
            scopes: &self.scopes,
            found: BTreeSet::new(),
        };
        literals.visit_macro(expression);
        self.record(literals.found);
    }

    fn record(&mut self, literals: BTreeSet<DependencyLiteral>) {
        self.prohibited |= literals.contains(&DependencyLiteral::Parent)
            && literals.contains(&DependencyLiteral::Child);
    }

    fn push_item_scope<'a>(&mut self, items: impl IntoIterator<Item = &'a syn::Item>) {
        self.scopes.push(item_bindings(items));
    }
}

impl<'ast> Visit<'ast> for AssociationVisitor {
    fn visit_item(&mut self, item: &'ast syn::Item) {
        if !item_is_test_only(item) {
            visit::visit_item(self, item);
        }
    }

    fn visit_impl_item(&mut self, item: &'ast syn::ImplItem) {
        if !attributes_are_test_only(impl_item_attrs(item)) {
            visit::visit_impl_item(self, item);
        }
    }

    fn visit_trait_item(&mut self, item: &'ast syn::TraitItem) {
        if !attributes_are_test_only(trait_item_attrs(item)) {
            visit::visit_trait_item(self, item);
        }
    }

    fn visit_foreign_item(&mut self, item: &'ast syn::ForeignItem) {
        if !attributes_are_test_only(foreign_item_attrs(item)) {
            visit::visit_foreign_item(self, item);
        }
    }

    fn visit_file(&mut self, file: &'ast syn::File) {
        self.push_item_scope(&file.items);
        for item in &file.items {
            self.visit_item(item);
        }
        self.scopes.pop();
    }

    fn visit_item_mod(&mut self, module: &'ast syn::ItemMod) {
        if let Some((_, items)) = &module.content {
            self.push_item_scope(items);
            for item in items {
                self.visit_item(item);
            }
            self.scopes.pop();
        }
    }

    fn visit_item_fn(&mut self, function: &'ast syn::ItemFn) {
        let parameters = function
            .sig
            .inputs
            .iter()
            .filter_map(|argument| match argument {
                syn::FnArg::Typed(argument) => pat_ident(&argument.pat),
                syn::FnArg::Receiver(_) => None,
            })
            .map(|ident| (ident.to_string(), None))
            .collect();
        self.scopes.push(parameters);
        self.visit_block(&function.block);
        self.scopes.pop();
    }

    fn visit_block(&mut self, block: &'ast syn::Block) {
        let items = block.stmts.iter().filter_map(|statement| match statement {
            syn::Stmt::Item(item) => Some(item),
            _ => None,
        });
        self.push_item_scope(items);
        visit::visit_block(self, block);
        self.scopes.pop();
    }

    fn visit_local(&mut self, local: &'ast syn::Local) {
        if let Some(initializer) = &local.init {
            self.visit_expr(&initializer.expr);
            if let Some(diverge) = &initializer.diverge {
                self.visit_expr(&diverge.1);
            }
        }
        if let Some(ident) = pat_ident(&local.pat) {
            self.scopes.last_mut().unwrap().insert(
                ident.to_string(),
                local
                    .init
                    .as_ref()
                    .and_then(|initializer| dependency_literal(&initializer.expr)),
            );
        }
    }

    fn visit_expr(&mut self, expr: &'ast Expr) {
        if is_association_expression(expr) {
            self.inspect_expression(expr);
        }
        visit::visit_expr(self, expr);
    }

    fn visit_stmt_macro(&mut self, statement: &'ast syn::StmtMacro) {
        self.inspect_macro(&statement.mac);
        visit::visit_stmt_macro(self, statement);
    }
}

fn item_bindings<'a>(items: impl IntoIterator<Item = &'a syn::Item>) -> BindingScope {
    items
        .into_iter()
        .filter(|item| !item_is_test_only(item))
        .filter_map(|item| match item {
            syn::Item::Const(item) => Some((&item.ident, dependency_literal(&item.expr))),
            syn::Item::Static(item) => Some((&item.ident, dependency_literal(&item.expr))),
            _ => None,
        })
        .map(|(ident, value)| (ident.to_string(), value))
        .collect()
}

fn item_is_test_only(item: &syn::Item) -> bool {
    attributes_are_test_only(item_attrs(item))
}

fn attributes_are_test_only(attributes: &[syn::Attribute]) -> bool {
    attributes.iter().any(attribute_is_test_only)
}

fn item_attrs(item: &syn::Item) -> &[syn::Attribute] {
    match item {
        syn::Item::Const(item) => &item.attrs,
        syn::Item::Enum(item) => &item.attrs,
        syn::Item::ExternCrate(item) => &item.attrs,
        syn::Item::Fn(item) => &item.attrs,
        syn::Item::ForeignMod(item) => &item.attrs,
        syn::Item::Impl(item) => &item.attrs,
        syn::Item::Macro(item) => &item.attrs,
        syn::Item::Mod(item) => &item.attrs,
        syn::Item::Static(item) => &item.attrs,
        syn::Item::Struct(item) => &item.attrs,
        syn::Item::Trait(item) => &item.attrs,
        syn::Item::TraitAlias(item) => &item.attrs,
        syn::Item::Type(item) => &item.attrs,
        syn::Item::Union(item) => &item.attrs,
        syn::Item::Use(item) => &item.attrs,
        syn::Item::Verbatim(_) => &[],
        _ => &[],
    }
}

fn impl_item_attrs(item: &syn::ImplItem) -> &[syn::Attribute] {
    match item {
        syn::ImplItem::Const(item) => &item.attrs,
        syn::ImplItem::Fn(item) => &item.attrs,
        syn::ImplItem::Type(item) => &item.attrs,
        syn::ImplItem::Macro(item) => &item.attrs,
        syn::ImplItem::Verbatim(_) => &[],
        _ => &[],
    }
}

fn trait_item_attrs(item: &syn::TraitItem) -> &[syn::Attribute] {
    match item {
        syn::TraitItem::Const(item) => &item.attrs,
        syn::TraitItem::Fn(item) => &item.attrs,
        syn::TraitItem::Type(item) => &item.attrs,
        syn::TraitItem::Macro(item) => &item.attrs,
        syn::TraitItem::Verbatim(_) => &[],
        _ => &[],
    }
}

fn foreign_item_attrs(item: &syn::ForeignItem) -> &[syn::Attribute] {
    match item {
        syn::ForeignItem::Fn(item) => &item.attrs,
        syn::ForeignItem::Static(item) => &item.attrs,
        syn::ForeignItem::Type(item) => &item.attrs,
        syn::ForeignItem::Macro(item) => &item.attrs,
        syn::ForeignItem::Verbatim(_) => &[],
        _ => &[],
    }
}

fn attribute_is_test_only(attribute: &syn::Attribute) -> bool {
    if attribute.path().is_ident("test") {
        return true;
    }
    if attribute.path().is_ident("cfg") {
        return cfg_attribute_is_test_only(&attribute.meta);
    }
    if !attribute.path().is_ident("cfg_attr") {
        return false;
    }
    let syn::Meta::List(list) = &attribute.meta else {
        return false;
    };
    let Ok(arguments) = list.parse_args_with(
        syn::punctuated::Punctuated::<syn::Meta, syn::Token![,]>::parse_terminated,
    ) else {
        return false;
    };
    let mut arguments = arguments.iter();
    let Some(condition) = arguments.next() else {
        return false;
    };
    let (condition_can_be_true, condition_can_be_false) = cfg_possibilities(condition);
    condition_can_be_true
        && !condition_can_be_false
        && arguments.any(|meta| {
            meta.path().is_ident("test")
                || (meta.path().is_ident("cfg") && cfg_attribute_is_test_only(meta))
        })
}

fn cfg_attribute_is_test_only(meta: &syn::Meta) -> bool {
    let syn::Meta::List(list) = meta else {
        return false;
    };
    syn::parse2::<syn::Meta>(list.tokens.clone())
        .is_ok_and(|predicate| !cfg_possibilities(&predicate).0)
}

fn cfg_possibilities(meta: &syn::Meta) -> (bool, bool) {
    match meta {
        syn::Meta::Path(path) if path.is_ident("test") => (false, true),
        syn::Meta::Path(_) | syn::Meta::NameValue(_) => (true, true),
        syn::Meta::List(list) => {
            let Ok(arguments) = list.parse_args_with(
                syn::punctuated::Punctuated::<syn::Meta, syn::Token![,]>::parse_terminated,
            ) else {
                return (true, true);
            };
            if list.path.is_ident("all") {
                return arguments.iter().fold((true, false), |combined, meta| {
                    let current = cfg_possibilities(meta);
                    (combined.0 && current.0, combined.1 || current.1)
                });
            }
            if list.path.is_ident("any") {
                return arguments.iter().fold((false, true), |combined, meta| {
                    let current = cfg_possibilities(meta);
                    (combined.0 || current.0, combined.1 && current.1)
                });
            }
            if list.path.is_ident("not") && arguments.len() == 1 {
                let inner = cfg_possibilities(&arguments[0]);
                return (inner.1, inner.0);
            }
            (true, true)
        }
    }
}

fn pat_ident(pattern: &Pat) -> Option<&syn::Ident> {
    match pattern {
        Pat::Ident(pattern) => Some(&pattern.ident),
        Pat::Type(pattern) => pat_ident(&pattern.pat),
        _ => None,
    }
}

fn is_association_expression(expr: &Expr) -> bool {
    matches!(
        expr,
        Expr::Array(_)
            | Expr::Assign(_)
            | Expr::Call(_)
            | Expr::Macro(_)
            | Expr::MethodCall(_)
            | Expr::Struct(_)
            | Expr::Tuple(_)
    )
}

struct ExpressionLiteralCollector<'a> {
    scopes: &'a [BindingScope],
    found: BTreeSet<DependencyLiteral>,
}

impl ExpressionLiteralCollector<'_> {
    fn resolve(&self, ident: &syn::Ident) -> Option<DependencyLiteral> {
        self.scopes
            .iter()
            .rev()
            .find_map(|scope| scope.get(&ident.to_string()).copied())
            .flatten()
    }

    fn visit_macro_tokens(&mut self, tokens: TokenStream) {
        for token in tokens {
            match token {
                TokenTree::Group(group) => self.visit_macro_tokens(group.stream()),
                TokenTree::Ident(ident) => {
                    if let Some(value) = self.resolve(&ident) {
                        self.found.insert(value);
                    }
                }
                TokenTree::Literal(literal) => {
                    if let Ok(literal) = syn::parse_str::<syn::LitStr>(&literal.to_string())
                        && let Some(value) = dependency_literal_value(&literal.value())
                    {
                        self.found.insert(value);
                    }
                }
                TokenTree::Punct(_) => {}
            }
        }
    }
}

impl<'ast> Visit<'ast> for ExpressionLiteralCollector<'_> {
    fn visit_expr_lit(&mut self, literal: &'ast syn::ExprLit) {
        if let Some(value) = dependency_literal(&Expr::Lit(literal.clone())) {
            self.found.insert(value);
        }
    }

    fn visit_expr_path(&mut self, path: &'ast syn::ExprPath) {
        if path.qself.is_none()
            && path.path.segments.len() == 1
            && let Some(value) = self.resolve(&path.path.segments[0].ident)
        {
            self.found.insert(value);
        }
    }

    fn visit_expr_macro(&mut self, expression: &'ast syn::ExprMacro) {
        self.visit_macro(&expression.mac);
    }

    fn visit_macro(&mut self, expression: &'ast syn::Macro) {
        self.visit_macro_tokens(expression.tokens.clone());
    }

    fn visit_expr_block(&mut self, _block: &'ast syn::ExprBlock) {}

    fn visit_expr_closure(&mut self, _closure: &'ast syn::ExprClosure) {}
}

fn immediate_directories(root: &Path) -> Vec<PathBuf> {
    let mut directories = fs::read_dir(root)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.is_dir())
        .collect::<Vec<_>>();
    directories.sort();
    directories
}

fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

struct ProductionKeyAccess {
    keys: Vec<PublishedSkillKey>,
}

impl SkillKeyAccess for ProductionKeyAccess {
    fn data_key(&self, release: ReleaseIdentity) -> SkillKeyFuture<'_, SkillDataKey> {
        Box::pin(async move {
            self.keys
                .iter()
                .find(|key| key.identity == release)
                .ok_or(PrivateSkillError::ReleaseKey(
                    "production fixture release not found",
                ))?
                .data_key()
        })
    }
}
