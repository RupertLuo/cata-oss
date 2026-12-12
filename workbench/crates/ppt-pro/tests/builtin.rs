// Boundary: regression proving legacy fixture assets are not exposed as a product catalog.

#[test]
fn ppt_pro_has_no_builtin_template_catalog_api() {
    let source = include_str!("../src/lib.rs");
    assert!(!source.contains("builtin_templates"));
    assert!(!source.contains("mod builtin"));
}
