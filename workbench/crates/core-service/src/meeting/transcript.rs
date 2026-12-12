use std::collections::BTreeMap;

use catalyst_meeting::{MeetingDetail, SegmentId, SourceId, SourceMediaType, SourceRole};

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TranscriptPreparationStrategy {
    ExistingFormalTranscript,
    Build(TranscriptPlan),
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TranscriptPlan {
    pub segments: Vec<TranscriptSegmentPlan>,
    pub requires_reconciliation: bool,
    pub contains_docx_transcript: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TranscriptSegmentPlan {
    pub segment_id: SegmentId,
    pub sort_order: u32,
    pub sources: Vec<TranscriptSourcePlan>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TranscriptSourcePlan {
    pub source_id: SourceId,
    pub original_name: String,
    pub media_type: SourceMediaType,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TimestampedTranscriptFragment {
    pub source_id: SourceId,
    pub source_name: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub speaker: Option<String>,
    pub text: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RenderedTranscriptSegment {
    pub sort_order: u32,
    pub markdown: String,
}

struct SegmentAccumulator {
    sort_order: u32,
    sources: Vec<TranscriptSourcePlan>,
    audio_count: usize,
    transcript_count: usize,
    contains_docx_transcript: bool,
}

pub fn prepare_high_quality_transcript(
    detail: &MeetingDetail,
) -> Result<TranscriptPreparationStrategy, &'static str> {
    if detail.transcript.is_some() {
        return Ok(TranscriptPreparationStrategy::ExistingFormalTranscript);
    }
    if !detail.meeting.sources_confirmed {
        return Err("meeting_sources_unconfirmed");
    }

    let mut grouped = BTreeMap::<SegmentId, SegmentAccumulator>::new();
    for source in detail
        .sources
        .iter()
        .filter(|source| source.role == SourceRole::SegmentMaterial)
    {
        let segment_id = source
            .segment_id
            .as_ref()
            .ok_or("meeting_segment_missing")?;
        let entry = grouped
            .entry(segment_id.clone())
            .or_insert_with(|| SegmentAccumulator {
                sort_order: source.sort_order,
                sources: Vec::new(),
                audio_count: 0,
                transcript_count: 0,
                contains_docx_transcript: false,
            });
        if entry.sort_order != source.sort_order {
            return Err("meeting_segment_order_inconsistent");
        }
        match source.media_type {
            SourceMediaType::Audio => entry.audio_count += 1,
            SourceMediaType::Transcript => {
                entry.transcript_count += 1;
                entry.contains_docx_transcript |= source
                    .original_name
                    .rsplit_once('.')
                    .is_some_and(|(_, extension)| extension.eq_ignore_ascii_case("docx"));
            }
            SourceMediaType::Document => return Err("meeting_segment_document_invalid"),
        }
        entry.sources.push(TranscriptSourcePlan {
            source_id: source.source_id.clone(),
            original_name: source.original_name.clone(),
            media_type: source.media_type,
        });
    }
    if grouped.is_empty() {
        return Err("meeting_segments_empty");
    }

    let contains_docx_transcript = grouped
        .values()
        .any(|segment| segment.contains_docx_transcript);
    let requires_reconciliation = grouped.values().any(|segment| {
        segment.contains_docx_transcript
            || segment.transcript_count > 1
            || (segment.audio_count > 0 && segment.transcript_count > 0)
    });
    let mut segments = grouped
        .into_iter()
        .map(|(segment_id, mut segment)| {
            segment
                .sources
                .sort_by(|left, right| left.source_id.cmp(&right.source_id));
            TranscriptSegmentPlan {
                segment_id,
                sort_order: segment.sort_order,
                sources: segment.sources,
            }
        })
        .collect::<Vec<_>>();
    segments.sort_by_key(|segment| segment.sort_order);
    if segments
        .windows(2)
        .any(|pair| pair[0].sort_order == pair[1].sort_order)
    {
        return Err("meeting_segment_order_duplicate");
    }

    Ok(TranscriptPreparationStrategy::Build(TranscriptPlan {
        segments,
        requires_reconciliation,
        contains_docx_transcript,
    }))
}

pub fn merge_audio_fragments(
    mut fragments: Vec<TimestampedTranscriptFragment>,
) -> Vec<TimestampedTranscriptFragment> {
    fragments.sort_by(|left, right| {
        (left.start_ms, left.end_ms, left.source_id.as_str()).cmp(&(
            right.start_ms,
            right.end_ms,
            right.source_id.as_str(),
        ))
    });
    fragments
}

pub fn render_audio_fragments(
    fragments: Vec<TimestampedTranscriptFragment>,
) -> Result<String, &'static str> {
    let mut lines = Vec::with_capacity(fragments.len());
    for fragment in merge_audio_fragments(fragments) {
        let text = fragment
            .text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if text.is_empty() || fragment.end_ms < fragment.start_ms {
            return Err("meeting_transcript_fragment_invalid");
        }
        let speaker = fragment
            .speaker
            .as_deref()
            .map(|speaker| format!(" {speaker}"))
            .unwrap_or_default();
        lines.push(format!(
            "[{} - {}] [{}]{speaker} {text}",
            format_timestamp(fragment.start_ms),
            format_timestamp(fragment.end_ms),
            fragment.source_name,
        ));
    }
    if lines.is_empty() {
        return Err("meeting_transcript_fragments_empty");
    }
    Ok(lines.join("\n"))
}

pub fn render_segments(
    mut segments: Vec<RenderedTranscriptSegment>,
) -> Result<String, &'static str> {
    segments.sort_by_key(|segment| segment.sort_order);
    if segments.is_empty()
        || segments
            .windows(2)
            .any(|pair| pair[0].sort_order == pair[1].sort_order)
        || segments
            .iter()
            .any(|segment| segment.markdown.trim().is_empty())
    {
        return Err("meeting_rendered_segments_invalid");
    }
    Ok(segments
        .into_iter()
        .map(|segment| {
            format!(
                "## Segment {}\n\n{}",
                segment.sort_order + 1,
                segment.markdown.trim()
            )
        })
        .collect::<Vec<_>>()
        .join("\n\n"))
}

fn format_timestamp(value_ms: u64) -> String {
    let total_seconds = value_ms / 1_000;
    let milliseconds = value_ms % 1_000;
    let seconds = total_seconds % 60;
    let total_minutes = total_seconds / 60;
    let minutes = total_minutes % 60;
    let hours = total_minutes / 60;
    if hours == 0 {
        format!("{minutes:02}:{seconds:02}.{milliseconds:03}")
    } else {
        format!("{hours:02}:{minutes:02}:{seconds:02}.{milliseconds:03}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    use catalyst_meeting::{
        MeetingId, MeetingKind, MeetingLifecycle, MeetingRecord, MeetingTitle, SourceRecord,
        TranscriptRecord,
    };

    #[test]
    fn transcript_path_selection_uses_a_turn_only_for_real_reconciliation() {
        let mut existing = detail(Vec::new());
        existing.transcript = Some(transcript(existing.meeting.meeting_id.clone()));
        assert_eq!(
            prepare_high_quality_transcript(&existing).unwrap(),
            TranscriptPreparationStrategy::ExistingFormalTranscript
        );

        for sources in [
            vec![source("part.txt", SourceMediaType::Transcript, 0)],
            vec![
                source("part-1.txt", SourceMediaType::Transcript, 0),
                source("part-2.vtt", SourceMediaType::Transcript, 1),
            ],
            vec![
                source("recording.wav", SourceMediaType::Audio, 0),
                source("supplied.txt", SourceMediaType::Transcript, 1),
            ],
            vec![source("recording.wav", SourceMediaType::Audio, 0)],
        ] {
            let plan = build_plan(prepare_high_quality_transcript(&detail(sources)).unwrap());
            assert!(!plan.requires_reconciliation);
            assert!(!plan.contains_docx_transcript);
        }

        let plan = build_plan(
            prepare_high_quality_transcript(&detail(vec![source(
                "transcript.docx",
                SourceMediaType::Transcript,
                0,
            )]))
            .unwrap(),
        );
        assert!(plan.requires_reconciliation);
        assert!(plan.contains_docx_transcript);
        for sources in [
            vec![
                source("recording.wav", SourceMediaType::Audio, 0),
                source("supplied.txt", SourceMediaType::Transcript, 0),
            ],
            vec![
                source("first.txt", SourceMediaType::Transcript, 0),
                source("second.srt", SourceMediaType::Transcript, 0),
            ],
        ] {
            let plan = build_plan(prepare_high_quality_transcript(&detail(sources)).unwrap());
            assert!(plan.requires_reconciliation);
            assert!(!plan.contains_docx_transcript);
        }
    }

    #[test]
    fn meeting_m4a_transcript_source_is_the_only_planned_source_without_reconciliation() {
        let plan = build_plan(
            prepare_high_quality_transcript(&detail(vec![source(
                "recording.m4a",
                SourceMediaType::Audio,
                0,
            )]))
            .unwrap(),
        );

        assert_eq!(plan.segments.len(), 1);
        assert_eq!(plan.segments[0].sources.len(), 1);
        assert_eq!(plan.segments[0].sources[0].original_name, "recording.m4a");
        assert_eq!(
            plan.segments[0].sources[0].media_type,
            SourceMediaType::Audio
        );
        assert!(!plan.requires_reconciliation);
        assert!(!plan.contains_docx_transcript);
    }

    #[test]
    fn transcript_plan_groups_sources_by_segment_and_orders_segments() {
        let mut system = source("system.wav", SourceMediaType::Audio, 1);
        let notes = source("notes.md", SourceMediaType::Transcript, 0);
        let mut microphone = source("microphone.wav", SourceMediaType::Audio, 1);
        microphone.segment_id = system.segment_id.clone();
        system.source_id = SourceId::parse("22222222222222222222222222222222").unwrap();

        let plan = build_plan(
            prepare_high_quality_transcript(&detail(vec![system, notes, microphone])).unwrap(),
        );
        assert_eq!(
            plan.segments
                .iter()
                .map(|segment| segment.sort_order)
                .collect::<Vec<_>>(),
            vec![0, 1]
        );
        assert_eq!(plan.segments[1].sources.len(), 2);
        assert!(!plan.requires_reconciliation);
    }

    #[test]
    fn historical_non_segment_sources_are_ignored() {
        let mut draft = source("draft.md", SourceMediaType::Transcript, 1);
        draft.role = SourceRole::LiveDraftTranscript;
        draft.segment_id = None;
        let official = source("official.md", SourceMediaType::Transcript, 0);

        let plan =
            build_plan(prepare_high_quality_transcript(&detail(vec![draft, official])).unwrap());
        assert_eq!(plan.segments.len(), 1);
        assert_eq!(plan.segments[0].sources[0].original_name, "official.md");
    }

    #[test]
    fn transcript_plan_rejects_ambiguous_segment_order() {
        let first = source("first.md", SourceMediaType::Transcript, 0);
        let mut same_segment_different_order = source("second.md", SourceMediaType::Transcript, 1);
        same_segment_different_order.segment_id = first.segment_id.clone();
        assert!(
            prepare_high_quality_transcript(&detail(vec![
                first.clone(),
                same_segment_different_order,
            ]))
            .is_err()
        );

        let mut different_segment_same_order = source("third.md", SourceMediaType::Transcript, 0);
        different_segment_same_order.segment_id =
            Some(SegmentId::parse("33333333333333333333333333333333").unwrap());
        assert!(
            prepare_high_quality_transcript(&detail(vec![first, different_segment_same_order,]))
                .is_err()
        );
    }

    #[test]
    fn interleaves_microphone_and_system_fragments_by_time() {
        let merged = merge_audio_fragments(vec![
            fragment(
                "11111111111111111111111111111111",
                "MIC",
                2_000,
                2_500,
                "第二句",
            ),
            fragment(
                "22222222222222222222222222222222",
                "SYS",
                1_000,
                1_500,
                "第一句",
            ),
            fragment(
                "11111111111111111111111111111111",
                "MIC",
                3_000,
                3_500,
                "第三句",
            ),
        ]);

        assert_eq!(
            merged
                .iter()
                .map(|item| (item.source_name.as_str(), item.text.as_str()))
                .collect::<Vec<_>>(),
            vec![("SYS", "第一句"), ("MIC", "第二句"), ("MIC", "第三句")]
        );
    }

    #[test]
    fn segment_order_wins_over_cross_segment_timestamps() {
        let markdown = render_segments(vec![
            RenderedTranscriptSegment {
                sort_order: 0,
                markdown: "[00:10.000 - 00:11.000] A 第一部分".to_owned(),
            },
            RenderedTranscriptSegment {
                sort_order: 1,
                markdown: "[00:00.000 - 00:01.000] B 第二部分".to_owned(),
            },
        ])
        .unwrap();

        assert!(markdown.find("第一部分").unwrap() < markdown.find("第二部分").unwrap());
    }

    fn fragment(
        source_id: &str,
        source_name: &str,
        start_ms: u64,
        end_ms: u64,
        text: &str,
    ) -> TimestampedTranscriptFragment {
        TimestampedTranscriptFragment {
            source_id: SourceId::parse(source_id).unwrap(),
            source_name: source_name.to_owned(),
            start_ms,
            end_ms,
            speaker: None,
            text: text.to_owned(),
        }
    }

    fn detail(sources: Vec<SourceRecord>) -> MeetingDetail {
        let meeting_id = sources
            .first()
            .map(|source| source.meeting_id.clone())
            .unwrap_or_else(|| MeetingId::generate().unwrap());
        MeetingDetail {
            meeting: MeetingRecord {
                meeting_id,
                account_id: "account-1".to_owned(),
                title: MeetingTitle::new("会议").unwrap(),
                kind: MeetingKind::Imported,
                lifecycle: MeetingLifecycle::Active,
                sources_confirmed: true,
                sources_frozen: true,
                thread_id: None,
                workspace_path: None,
                created_at_ms: 1,
                updated_at_ms: 1,
                ended_at_ms: None,
                trashed_at_ms: None,
            },
            live_session: None,
            sources,
            transcript: None,
            minute_versions: Vec::new(),
            active_job: None,
        }
    }

    fn source(name: &str, media_type: SourceMediaType, order: u32) -> SourceRecord {
        SourceRecord {
            source_id: SourceId::generate().unwrap(),
            meeting_id: MeetingId::parse("11111111111111111111111111111111").unwrap(),
            segment_id: Some(SegmentId::parse(&format!("{:032x}", u64::from(order) + 1)).unwrap()),
            role: SourceRole::SegmentMaterial,
            media_type,
            original_name: name.to_owned(),
            relative_path: PathBuf::from(format!("source-{order}")),
            digest: "a".repeat(64),
            byte_size: 1,
            sort_order: order,
        }
    }

    fn build_plan(strategy: TranscriptPreparationStrategy) -> TranscriptPlan {
        let TranscriptPreparationStrategy::Build(plan) = strategy else {
            panic!("expected a transcript build plan");
        };
        plan
    }

    fn transcript(meeting_id: MeetingId) -> TranscriptRecord {
        TranscriptRecord {
            meeting_id,
            markdown_relative_path: PathBuf::from("transcript.md"),
            markdown_digest: "a".repeat(64),
            markdown_byte_size: 1,
            json_relative_path: PathBuf::from("transcript.json"),
            json_digest: "b".repeat(64),
            json_byte_size: 1,
            job_id: None,
            turn_id: None,
            created_at_ms: 1,
            modified_at_ms: 1,
        }
    }
}
