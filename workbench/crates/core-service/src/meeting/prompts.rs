use catalyst_meeting::{JobRecord, JobStage, JobTurnPurpose, MinuteKind};

pub(super) fn minutes_output_repair_prompt(job: &JobRecord, findings: &[String]) -> String {
    let outputs = job
        .goal
        .outputs()
        .iter()
        .map(|kind| match kind {
            MinuteKind::Detailed => "detailed",
            MinuteKind::Brief => "brief",
            MinuteKind::Redacted => "redacted",
        })
        .collect::<Vec<_>>()
        .join(",");
    let delivery = job_path(job, "input");
    let findings = findings.join("\n");
    format!(
        "会议任务检查结果（由 Workbench 提供）：\n\
上一个 Turn 已结束。所选交付版本：--outputs {outputs}\n\
{findings}\n\
修复请求：补齐缺失的交付文件或修复上述检查问题，已有通过检查的文件可复用。\n\
交付目录：{delivery}"
    )
}

pub(super) fn continue_prompt(
    job: &JobRecord,
    purpose: JobTurnPurpose,
    user_content: &str,
) -> String {
    let stage = match job.stage {
        JobStage::HighQualityTranscript => "highQualityTranscript",
        JobStage::Minutes => "minutes",
    };
    let purpose = match purpose {
        JobTurnPurpose::TranscriptReconciliation => "transcriptReconciliation",
        JobTurnPurpose::Minutes => "minutes",
        JobTurnPurpose::AiEdit => "aiEdit",
    };
    let user_content = user_content.trim();
    let supplement = if user_content.is_empty() {
        "无"
    } else {
        user_content
    };
    format!(
        "会议任务上下文（由 Workbench 提供）：\n\
任务：继续当前 Meeting Job。\n\
Meeting ID：{}\n\
Job ID：{}\n\
当前阶段：{stage}\n\
当前 Turn 目的：{purpose}\n\
唯一任务目录：{}\n\
只继续该 Job；不得读取或继续其他 meeting-runs 子目录，不得切换到历史 Job。\n\
用户补充：{supplement}",
        job.meeting_id.as_str(),
        job.job_id.as_str(),
        job.goal.workspace_relative_path(),
    )
}

pub(super) fn minutes_prompt(job: &JobRecord) -> String {
    let outputs = job
        .goal
        .outputs()
        .iter()
        .map(|kind| match kind {
            MinuteKind::Detailed => "detailed",
            MinuteKind::Brief => "brief",
            MinuteKind::Redacted => "redacted",
        })
        .collect::<Vec<_>>()
        .join(",");
    let transcript = job_path(job, "input/meeting-transcript.txt");
    let references = job_path(job, "input/references");
    let delivery = job_path(job, "input");
    format!(
        "会议任务上下文（由 Workbench 提供）：\n任务：生成会议纪要。\n主要输入：{transcript}\n背景资料目录：{references}\n交付目录：{delivery}\n所选交付版本：--outputs {outputs}\n路径基准：当前会议工作区；任务范围仅限当前 Job。\n\n用户要求：{}",
        job.goal.prompt()
    )
}

pub(super) fn reconciliation_prompt(job: &JobRecord, contains_docx_transcript: bool) -> String {
    let manifest = job_path(job, "input/segments.json");
    let output = job_path(job, "output/high-quality-transcript.md");
    format!(
        "会议任务上下文（由 Workbench 提供）：\n任务：对照各 Segment 的会议资料，按会议顺序整理完整逐字稿。\n资料清单：{manifest}\n会议资料范围：清单所列来源。Segment 顺序字段：sortOrder。audioTranscript 是已完成的录音转写。\n包含 Word 逐字稿：{contains_docx_transcript}\n路径基准：当前会议工作区；任务范围仅限当前 Job。\n唯一结果：{output}"
    )
}

pub(super) fn ai_edit_prompt(job: &JobRecord) -> String {
    let base = job_path(job, "input/base.docx");
    let result = job_path(job, "output/result.docx");
    format!(
        "会议任务上下文（由 Workbench 提供）：\n任务：修改当前纪要副本。\n只读原稿：{base}\n待修改副本：{result}\n路径基准：当前会议工作区；任务范围仅限当前 Job。\n交付对象：待修改副本，已从原稿复制。\n\n用户要求：{}",
        job.goal.prompt()
    )
}

pub(super) fn job_path(job: &JobRecord, relative_path: &str) -> String {
    format!("{}/{}", job.goal.workspace_relative_path(), relative_path)
}
