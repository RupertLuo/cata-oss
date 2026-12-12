use std::collections::BTreeMap;
use std::collections::BTreeSet;

use super::*;

fn files(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn visit(root: &Path, directory: &Path, result: &mut BTreeMap<PathBuf, Vec<u8>>) {
        for entry in fs::read_dir(directory).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                visit(root, &path, result);
            } else {
                result.insert(
                    path.strip_prefix(root).unwrap().to_owned(),
                    fs::read(path).unwrap(),
                );
            }
        }
    }
    let mut result = BTreeMap::new();
    visit(root, root, &mut result);
    result
}

#[test]
fn every_method_payload_has_both_schema_formats() {
    let registered = SCHEMA_TYPES
        .iter()
        .map(|schema| schema.name)
        .collect::<BTreeSet<_>>();
    assert_eq!(
        registered.len(),
        SCHEMA_TYPES.len(),
        "duplicate schema roots"
    );
    let contracts = crate::methods::method_contracts();
    let methods = contracts
        .iter()
        .map(|contract| contract.method)
        .collect::<Vec<_>>();
    assert_eq!(methods, CATALYST_METHODS);
    assert_eq!(methods.iter().collect::<BTreeSet<_>>().len(), methods.len());
    for contract in contracts {
        for (direction, payload) in [
            ("request", contract.request),
            ("response", contract.response),
        ] {
            if let Some(payload) = payload {
                assert!(
                    registered.contains(payload.as_str()),
                    "{} {direction} type {payload} is not exported",
                    contract.method
                );
            }
        }
    }

    let output = tempfile::tempdir().unwrap();
    export_all(output.path()).unwrap();
    let tree = files(&output.path().join("catalyst"));
    for (format, suffix) in [("ts", "ts"), ("json", "json")] {
        let expected = registered
            .iter()
            .map(|name| PathBuf::from(format!("{format}/{name}.{suffix}")))
            .collect::<BTreeSet<_>>();
        let actual = tree
            .keys()
            .filter(|path| path.starts_with(format))
            .cloned()
            .collect::<BTreeSet<_>>();
        assert_eq!(
            actual, expected,
            "{format} roots must match the shared registry"
        );
    }
    for (path, contents) in &tree {
        if path
            .extension()
            .is_some_and(|extension| extension == "json")
        {
            serde_json::from_slice::<serde_json::Value>(contents).unwrap();
        }
    }
    let manifest: serde_json::Value =
        serde_json::from_slice(&tree[Path::new("manifest.json")]).unwrap();
    let mut expected_methods = CATALYST_METHODS.to_vec();
    expected_methods.sort_unstable();
    assert_eq!(manifest["methods"], serde_json::json!(expected_methods));
    assert_eq!(manifest["privateProtocolVersion"], PRIVATE_PROTOCOL_VERSION);
}

#[test]
fn export_modes_replace_the_tree_with_exactly_the_requested_formats() {
    let output = tempfile::tempdir().unwrap();
    export(output.path(), CatalystExportKind::All).unwrap();
    let complete = files(&output.path().join("catalyst"));

    // Reuse the destination so each mode also proves stale output is removed.
    for (kind, format) in [
        (CatalystExportKind::TypeScript, "ts"),
        (CatalystExportKind::JsonSchema, "json"),
    ] {
        export(output.path(), kind).unwrap();
        let expected = complete
            .iter()
            .filter(|(path, _)| {
                path.as_path() == Path::new("manifest.json") || path.starts_with(format)
            })
            .map(|(path, contents)| (path.clone(), contents.clone()))
            .collect::<BTreeMap<_, _>>();
        assert_eq!(files(&output.path().join("catalyst")), expected);
        assert_eq!(
            fs::read_dir(output.path()).unwrap().count(),
            1,
            "temporary and backup trees must be removed"
        );
    }
}
