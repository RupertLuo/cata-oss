use super::*;
use std::io::Write;
use tempfile::TempDir;
use zip::write::SimpleFileOptions;

#[test]
fn repair_findings_distinguish_missing_invalid_and_structurally_valid_outputs() {
    let root = TempDir::new().unwrap();
    fs::write(
        root.path()
            .join("【会议纪要·详细版】meeting-transcript.docx"),
        "not a DOCX",
    )
    .unwrap();
    let file = File::create(
        root.path()
            .join("【会议纪要·精简版】meeting-transcript.docx"),
    )
    .unwrap();
    let mut archive = zip::ZipWriter::new(file);
    for name in ["[Content_Types].xml", "word/document.xml"] {
        archive
            .start_file(name, SimpleFileOptions::default())
            .unwrap();
        archive.write_all(b"<document/>").unwrap();
    }
    archive.finish().unwrap();

    let selected = [
        MinuteKind::Detailed,
        MinuteKind::Brief,
        MinuteKind::Redacted,
    ];
    assert_eq!(
        minute_output_findings(root.path(), &selected).unwrap(),
        [
            "detailed：检查失败：meeting output is not a valid DOCX",
            "brief：DOCX 结构检查通过（未做内容及视觉验收）",
            "redacted：缺失",
        ]
    );
    assert!(discover_minute_outputs(root.path(), &selected).is_err());
}

#[test]
fn repair_findings_report_unselected_and_ambiguous_versions() {
    let root = TempDir::new().unwrap();
    for name in [
        "【会议纪要·精简版】meeting-transcript.docx",
        "【会议纪要·脱敏版】one.docx",
        "【会议纪要·脱敏版】two.docx",
    ] {
        fs::write(root.path().join(name), "candidate").unwrap();
    }
    assert_eq!(
        minute_output_findings(root.path(), &[MinuteKind::Redacted]).unwrap(),
        [
            "brief：未选择的交付版本，发现 1 个文件",
            "redacted：发现 2 个候选文件，交付版本不唯一",
        ]
    );
    assert!(matches!(
        discover_minute_outputs(root.path(), &[MinuteKind::Redacted]),
        Err(MeetingOutputError::CandidateMismatch)
    ));
}

#[test]
fn unreadable_output_directory_is_not_reported_as_missing_files() {
    let root = TempDir::new().unwrap();
    assert!(matches!(
        minute_output_findings(&root.path().join("absent"), &[MinuteKind::Detailed]),
        Err(MeetingOutputError::InvalidDirectory)
    ));
}
