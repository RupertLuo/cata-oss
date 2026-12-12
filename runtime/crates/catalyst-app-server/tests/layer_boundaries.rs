//! Source-level architecture lint for the application module tree.
//!
//! This parses Rust syntax and follows declared modules. It does not expand
//! macros, resolve import aliases, or prove all feature combinations. Exact
//! `#[cfg(test)]` items are excluded; other conditional code is conservatively
//! inspected so optional production paths do not silently escape the boundary.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use syn::visit::Visit;

fn test_only(attributes: &[syn::Attribute]) -> bool {
    attributes.iter().any(|attribute| {
        attribute.path().is_ident("cfg")
            && attribute
                .parse_args::<syn::Path>()
                .is_ok_and(|path| path.is_ident("test"))
    })
}

fn item_attributes(item: &syn::Item) -> &[syn::Attribute] {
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
        _ => &[],
    }
}

#[derive(Default)]
struct ApplicationLint {
    file: PathBuf,
    module_directory: PathBuf,
    attribute_directory: PathBuf,
    module_path: Vec<String>,
    violations: BTreeSet<String>,
    visited_files: BTreeSet<PathBuf>,
}

impl ApplicationLint {
    fn check_file(&mut self, file: &Path) {
        self.visited_files.insert(file.to_owned());
        let source = std::fs::read_to_string(file).unwrap_or_else(|error| {
            panic!(
                "read declared application module {}: {error}",
                file.display()
            )
        });
        let syntax = syn::parse_file(&source)
            .unwrap_or_else(|error| panic!("parse application module {}: {error}", file.display()));
        if test_only(&syntax.attrs) {
            return;
        }
        self.visit_file(&syntax);
    }

    fn check_path(&mut self, segments: &[String]) {
        let Some(first) = segments.first() else {
            return;
        };
        let mut resolved = segments.to_vec();
        if first == "super" || first == "self" {
            let mut prefix = self.module_path.clone();
            let mut count = 0;
            for segment in segments {
                if segment == "super" {
                    prefix.pop();
                    count += 1;
                } else if segment == "self" {
                    count += 1;
                } else {
                    break;
                }
            }
            resolved = vec!["crate".to_owned()];
            resolved.extend(prefix);
            resolved.extend_from_slice(&segments[count..]);
        }
        let first = resolved[0].as_str();
        let forbidden = first == "catalyst_app_server_protocol"
            || first == "catalyst_private_skills"
            // Account ports retain these published value/error types for compatibility.
            // Concrete authentication behavior remains in infrastructure/account.
            || (first == "catalyst_auth_client"
                && !resolved.get(1).is_some_and(|name| {
                    matches!(name.as_str(), "ClientError" | "VerifiedSession" | "VerifiedAccountStatus")
                }))
            || first.starts_with("codex_")
            || first == "rusqlite"
            || (first == "crate"
                && resolved.get(1).is_some_and(|name| {
                    matches!(name.as_str(), "rpc" | "bootstrap" | "infrastructure")
                }))
            || (first.starts_with("catalyst_")
                && resolved.iter().any(|name| name == "infrastructure"))
            || (matches!(first, "std" | "tokio")
                && resolved
                    .get(1)
                    .is_some_and(|name| matches!(name.as_str(), "fs" | "net" | "process")));
        if forbidden {
            self.violations
                .insert(format!("{}: {}", self.file.display(), segments.join("::")));
        }
    }

    fn check_use(&mut self, prefix: Vec<String>, tree: &syn::UseTree) {
        match tree {
            syn::UseTree::Path(path) => {
                let mut prefix = prefix;
                prefix.push(path.ident.to_string());
                self.check_use(prefix, &path.tree);
            }
            syn::UseTree::Group(group) => {
                for tree in &group.items {
                    self.check_use(prefix.clone(), tree);
                }
            }
            syn::UseTree::Name(name) => {
                let mut prefix = prefix;
                prefix.push(name.ident.to_string());
                self.check_path(&prefix);
            }
            syn::UseTree::Rename(rename) => {
                let mut prefix = prefix;
                prefix.push(rename.ident.to_string());
                self.check_path(&prefix);
            }
            syn::UseTree::Glob(_) => self.check_path(&prefix),
        }
    }
}

impl<'ast> Visit<'ast> for ApplicationLint {
    fn visit_impl_item(&mut self, item: &'ast syn::ImplItem) {
        let attributes = match item {
            syn::ImplItem::Const(item) => &item.attrs,
            syn::ImplItem::Fn(item) => &item.attrs,
            syn::ImplItem::Type(item) => &item.attrs,
            syn::ImplItem::Macro(item) => &item.attrs,
            _ => return,
        };
        if !test_only(attributes) {
            syn::visit::visit_impl_item(self, item);
        }
    }

    fn visit_trait_item(&mut self, item: &'ast syn::TraitItem) {
        let attributes = match item {
            syn::TraitItem::Const(item) => &item.attrs,
            syn::TraitItem::Fn(item) => &item.attrs,
            syn::TraitItem::Type(item) => &item.attrs,
            syn::TraitItem::Macro(item) => &item.attrs,
            _ => return,
        };
        if !test_only(attributes) {
            syn::visit::visit_trait_item(self, item);
        }
    }

    fn visit_item(&mut self, item: &'ast syn::Item) {
        if !test_only(item_attributes(item)) {
            syn::visit::visit_item(self, item);
        }
    }

    fn visit_item_use(&mut self, item: &'ast syn::ItemUse) {
        self.check_use(Vec::new(), &item.tree);
    }

    fn visit_path(&mut self, path: &'ast syn::Path) {
        self.check_path(
            &path
                .segments
                .iter()
                .map(|segment| segment.ident.to_string())
                .collect::<Vec<_>>(),
        );
        syn::visit::visit_path(self, path);
    }

    fn visit_item_mod(&mut self, module: &'ast syn::ItemMod) {
        let old_file = self.file.clone();
        let old_directory = self.module_directory.clone();
        let old_attribute_directory = self.attribute_directory.clone();
        self.module_path.push(module.ident.to_string());
        if let Some((_, items)) = &module.content {
            self.module_directory.push(module.ident.to_string());
            self.attribute_directory = self.module_directory.clone();
            for item in items {
                self.visit_item(item);
            }
        } else {
            let explicit = module.attrs.iter().find_map(|attribute| {
                if !attribute.path().is_ident("path") {
                    return None;
                }
                let syn::Meta::NameValue(value) = &attribute.meta else {
                    return None;
                };
                let syn::Expr::Lit(value) = &value.value else {
                    return None;
                };
                let syn::Lit::Str(value) = &value.lit else {
                    return None;
                };
                Some(self.attribute_directory.join(value.value()))
            });
            let file = explicit.unwrap_or_else(|| {
                let direct = self.module_directory.join(format!("{}.rs", module.ident));
                if direct.exists() {
                    direct
                } else {
                    self.module_directory
                        .join(module.ident.to_string())
                        .join("mod.rs")
                }
            });
            self.file = file.clone();
            self.attribute_directory = file.parent().unwrap().to_owned();
            self.module_directory = if file.file_name().unwrap() == "mod.rs" {
                self.attribute_directory.clone()
            } else {
                file.with_extension("")
            };
            self.check_file(&file);
        }
        self.module_path.pop();
        self.file = old_file;
        self.module_directory = old_directory;
        self.attribute_directory = old_attribute_directory;
    }
}

#[test]
fn production_application_modules_depend_on_ports_and_domain() {
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    for required in [
        "rpc/account_controller.rs",
        "rpc/credential_controller.rs",
        "rpc/provider_controller.rs",
        "rpc/runtime_controller.rs",
        "rpc/turn_controller.rs",
        "application/turns/turn_submission_service.rs",
        "application/turns/ports.rs",
        "infrastructure/codex/turn_gateway.rs",
        "infrastructure/sqlite/run_metadata_store.rs",
        "infrastructure/skills/private_skill_preparation.rs",
        "infrastructure/filesystem/local_attachment_normalizer.rs",
        "rpc/workspace_controller.rs",
        "application/workspace/workspace_service.rs",
        "application/workspace/thread_metadata_service.rs",
        "infrastructure/sqlite/workspace_session.rs",
        "rpc/artifact_controller.rs",
        "application/artifacts/artifact_application_service.rs",
        "bootstrap/workspace.rs",
        "rpc/quickstart_controller.rs",
        "rpc/plugin_controller.rs",
        "rpc/capability_controller.rs",
        "rpc/skill_defaults_controller.rs",
        "rpc/turn_input_controller.rs",
        "rpc/turn_presentation_controller.rs",
    ] {
        assert!(
            source.join(required).is_file(),
            "missing architectural owner {required}"
        );
    }
    let directory = source.join("application");
    let file = directory.join("mod.rs");
    let mut lint = ApplicationLint {
        file: file.clone(),
        module_directory: directory.clone(),
        attribute_directory: directory,
        module_path: vec!["application".into()],
        ..Default::default()
    };
    lint.check_file(&file);
    for service in [
        "application/turns/turn_submission_service.rs",
        "application/workspace/workspace_service.rs",
        "application/workspace/thread_metadata_service.rs",
        "application/artifacts/artifact_application_service.rs",
        "application/quickstarts/quickstart_run_service.rs",
        "application/plugins/plugin_grant_service.rs",
        "application/skills/skill_defaults_service.rs",
        "application/skills/capability_catalog_service.rs",
        "application/turn_history/turn_history_service.rs",
        "application/account/product_account_service.rs",
        "application/usage/usage_submission_service.rs",
        "application/updates/update_service.rs",
        "application/migration/migration_service.rs",
    ] {
        assert!(
            lint.visited_files.contains(&source.join(service)),
            "must follow the service module declaration: {service}"
        );
    }
    assert!(
        lint.violations.is_empty(),
        "application infrastructure dependencies:\n{}",
        lint.violations.into_iter().collect::<Vec<_>>().join("\n")
    );
}

fn lint_source(source: &str) -> BTreeSet<String> {
    let mut lint = ApplicationLint {
        file: "fixture.rs".into(),
        module_path: vec!["application".into()],
        ..Default::default()
    };
    lint.visit_file(&syn::parse_file(source).unwrap());
    lint.violations
}

#[test]
fn source_lint_rejects_imports_and_qualified_paths() {
    for source in [
        "use crate::{rpc::Router, bootstrap::App};",
        "use catalyst_desktop_core::infrastructure::sqlite::*;",
        "use catalyst_private_skills::PrivateSkillProvider as Provider;",
        "use catalyst_auth_client::CatalystAuthClient;",
        "use catalyst_app_server_protocol::CatalystTurnStartParams;",
        "fn run() { codex_core::start(); }",
        "fn run() { rusqlite::Connection::open(); }",
        "fn run() { std::fs::read(); tokio::fs::read(); }",
        "mod nested { use super::super::infrastructure::Store; }",
    ] {
        assert!(!lint_source(source).is_empty(), "lint missed {source}");
    }
}

#[test]
fn source_lint_ignores_test_only_items_and_allows_domain_ports() {
    assert!(
        lint_source(
            r#"
        use catalyst_auth_client::{ClientError, VerifiedSession, VerifiedAccountStatus};
        use catalyst_desktop_core::domain::placements::ThreadId;
        use catalyst_desktop_core::application::ports::turn_gateway::TurnGateway;
        #[cfg(test)] mod tests { use rusqlite::Connection; }
        #[cfg(test)] mod missing_test_file;
        #[cfg(test)] fn fixture() { std::fs::read(); }
        #[cfg(test)] use codex_core::Model;
        struct Service;
        impl Service {
            #[cfg(test)] fn fixture() { std::fs::read(); }
        }
        fn service() { let _ = "std::fs is only a string"; }
    "#
        )
        .is_empty()
    );
}
