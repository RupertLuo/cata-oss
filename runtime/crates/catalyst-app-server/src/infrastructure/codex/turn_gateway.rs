use catalyst_desktop_core::application::ports::turn_gateway::{
    NativeTurnAccepted, NativeTurnAttachmentKind, NativeTurnRequest, TurnGateway, TurnGatewayError,
    TurnGatewayFuture,
};
use codex_app_server::AppServerRpcContext;
use codex_app_server_protocol::{
    AdditionalContextEntry, AdditionalContextKind, TurnStartParams, UserInput,
};
use std::collections::HashMap;
use std::path::Path;

pub(crate) struct CodexTurnGateway<'a> {
    context: &'a AppServerRpcContext,
}

impl<'a> CodexTurnGateway<'a> {
    pub(crate) fn new(context: &'a AppServerRpcContext) -> Self {
        Self { context }
    }
}

impl TurnGateway for CodexTurnGateway<'_> {
    fn start<'a>(&'a self, request: NativeTurnRequest) -> TurnGatewayFuture<'a> {
        Box::pin(async move {
            let response = match self
                .context
                .start_turn_with_plugins(
                    native_turn_params(&request),
                    request.selected_plugin_ids().to_vec(),
                )
                .await
            {
                Ok(response) => response,
                Err(_) => return Err(TurnGatewayError),
            };
            Ok(NativeTurnAccepted {
                turn_id: response.turn.id,
            })
        })
    }
}

fn native_turn_params(request: &NativeTurnRequest) -> TurnStartParams {
    TurnStartParams {
        thread_id: request.thread_id.as_str().to_string(),
        input: native_inputs(request),
        additional_context: native_additional_context(request),
        cwd: request.cwd().map(Path::to_path_buf),
        ..Default::default()
    }
}

fn native_inputs(request: &NativeTurnRequest) -> Vec<UserInput> {
    let mut inputs = vec![UserInput::Text {
        text: request.visible_prompt().to_string(),
        text_elements: Vec::new(),
    }];
    inputs.extend(request.attachments().iter().filter_map(|attachment| {
        match attachment.kind() {
            // Files and directories are surfaced as context lines (see native_additional_context),
            // not as UserInput; only images are inlined as LocalImage.
            NativeTurnAttachmentKind::File | NativeTurnAttachmentKind::Directory => None,
            NativeTurnAttachmentKind::Image => UserInput::LocalImage {
                path: std::path::PathBuf::from(attachment.path()),
                detail: None,
            }
            .into(),
        }
    }));
    inputs.extend(
        request
            .selected_skills()
            .iter()
            .map(|skill| UserInput::Mention {
                name: skill.name().to_string(),
                path: skill.path().to_string(),
            }),
    );
    inputs
}

fn native_additional_context(
    request: &NativeTurnRequest,
) -> Option<HashMap<String, AdditionalContextEntry>> {
    let mut value = request.application_context().trim().to_string();
    for attachment in request.attachments() {
        let label = match attachment.kind() {
            NativeTurnAttachmentKind::File => "Attached local file",
            NativeTurnAttachmentKind::Directory => "Attached local directory",
            // Images are inlined as LocalImage, not described here.
            NativeTurnAttachmentKind::Image => continue,
        };
        if !value.is_empty() {
            value.push('\n');
        }
        value.push_str(&format!(
            "{label}: {}",
            serde_json::json!({
                "name": attachment.name(),
                "path": attachment.path(),
            }),
        ));
    }
    if value.is_empty() {
        return None;
    }
    Some(HashMap::from([(
        "catalyst.preflight".to_string(),
        AdditionalContextEntry {
            value,
            kind: AdditionalContextKind::Application,
        },
    )]))
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use catalyst_desktop_core::application::ports::turn_gateway::{
        NativeSkillSelection, NativeTurnAttachment, NativeTurnAttachmentKind, NativeTurnRequest,
    };
    use catalyst_desktop_core::domain::placements::ThreadId;
    use codex_app_server_protocol::UserInput;

    use super::{native_additional_context, native_inputs, native_turn_params};

    #[test]
    fn native_turn_params_forward_the_resolved_primary_workspace() {
        let request = NativeTurnRequest::new(
            ThreadId::new("thread-1"),
            "prompt".to_string(),
            String::new(),
            vec![],
            vec![],
        )
        .with_cwd(Some(PathBuf::from("/projects/alpha")));

        assert_eq!(
            native_turn_params(&request).cwd.as_deref(),
            Some(Path::new("/projects/alpha")),
        );
    }

    #[test]
    fn native_input_keeps_file_metadata_out_of_user_messages() {
        let request = NativeTurnRequest::new(
            ThreadId::new("thread-1"),
            "visible prompt".to_string(),
            "private application context".to_string(),
            vec![
                NativeSkillSelection::new("research", "skill://catalyst-private/research/SKILL.md")
                    .unwrap(),
            ],
            vec![],
        )
        .with_attachments(vec![
            NativeTurnAttachment::new(
                "brief.pdf",
                "/tmp/brief.pdf",
                NativeTurnAttachmentKind::File,
            )
            .unwrap(),
            NativeTurnAttachment::new(
                "chart.png",
                "/tmp/chart.png",
                NativeTurnAttachmentKind::Image,
            )
            .unwrap(),
        ]);

        let inputs = native_inputs(&request);
        assert!(matches!(
            &inputs[0],
            UserInput::Text { text, .. } if text == "visible prompt"
        ));
        assert!(matches!(
            &inputs[1],
            UserInput::LocalImage { path, detail: None }
                if path.to_string_lossy() == "/tmp/chart.png"
        ));
        assert!(matches!(
            &inputs[2],
            UserInput::Mention { name, path }
                if name == "research"
                    && path == "skill://catalyst-private/research/SKILL.md"
        ));
        let context = native_additional_context(&request).unwrap();
        assert_eq!(context.len(), 1);
        assert_eq!(
            context["catalyst.preflight"].value,
            "private application context\nAttached local file: {\"name\":\"brief.pdf\",\"path\":\"/tmp/brief.pdf\"}"
        );
        assert!(matches!(
            context["catalyst.preflight"].kind,
            codex_app_server_protocol::AdditionalContextKind::Application
        ));
        assert!(!format!("{inputs:?}").contains("private application context"));
        assert!(!format!("{inputs:?}").contains("brief.pdf"));
        assert!(!format!("{inputs:?}").contains("DECRYPTED PRIVATE SKILL BODY"));
    }
}
