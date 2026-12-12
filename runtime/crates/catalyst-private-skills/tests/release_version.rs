use catalyst_private_skills::release_scoped_version;

#[test]
fn derives_release_build_metadata() {
    assert_eq!(
        release_scoped_version("1.0.2", 7).unwrap(),
        "1.0.2+release.7"
    );
}

#[test]
fn preserves_existing_build_metadata() {
    assert_eq!(
        release_scoped_version("1.0.2+source.4", 7).unwrap(),
        "1.0.2+source.4.release.7"
    );
}

#[test]
fn rejects_zero_sequence_and_invalid_semver() {
    assert!(release_scoped_version("1.0.2", 0).is_err());
    assert!(release_scoped_version("not-semver", 7).is_err());
}
