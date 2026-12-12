//! Native completion facts reach extensions before the public terminal event.
use codex_extension_api::{
    ExtensionFuture, ExtensionRegistryBuilder, TurnLifecycleContributor, TurnStopInput,
};
use codex_protocol::protocol::EventMsg;
use core_test_support::{responses, test_codex::test_codex, wait_for_event};
use pretty_assertions::assert_eq;
use std::sync::{Arc, Mutex};

#[derive(Clone, Debug, PartialEq, Eq)]
struct ObservedCompletion {
    thread: String,
    turn: String,
    text: Option<String>,
    failed: bool,
}
#[derive(Default)]
struct ObserveCompletion(Mutex<Vec<ObservedCompletion>>);
impl TurnLifecycleContributor for ObserveCompletion {
    fn on_turn_stop<'a>(&'a self, input: TurnStopInput<'a>) -> ExtensionFuture<'a, ()> {
        Box::pin(async move {
            self.0
                .lock()
                .expect("completion observer lock")
                .push(ObservedCompletion {
                    thread: input.thread_store.level_id().to_string(),
                    turn: input.turn_store.level_id().to_string(),
                    text: input.last_agent_message.map(str::to_string),
                    failed: input.error.is_some(),
                });
        })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn completed_assistant_output_is_native_scoped_and_available_before_turn_complete()
-> anyhow::Result<()> {
    let server = responses::start_mock_server().await;
    let text = "[Synthetic deck](/tmp/synthetic.pptx)";
    let response = responses::mount_sse_once(
        &server,
        responses::sse(vec![
            responses::ev_response_created("response"),
            responses::ev_assistant_message("message", text),
            responses::ev_completed("response"),
        ]),
    )
    .await;
    let observer = Arc::new(ObserveCompletion::default());
    let mut registry = ExtensionRegistryBuilder::new();
    registry.turn_lifecycle_contributor(observer.clone());
    let mut builder = test_codex().with_extensions(Arc::new(registry.build()));
    let test = builder.build_with_auto_env(&server).await?;
    test.codex
        .start_or_steer_turn(codex_core::TurnInputRequest::user_input(vec![
            codex_protocol::user_input::UserInput::Text {
                text: "produce a synthetic link".into(),
                text_elements: vec![],
            },
        ]))
        .await?;
    let EventMsg::TurnComplete(done) = wait_for_event(&test.codex, |event| {
        matches!(event, EventMsg::TurnComplete(_))
    })
    .await
    else {
        unreachable!()
    };
    assert_eq!(
        observer
            .0
            .lock()
            .expect("completion observer lock")
            .as_slice(),
        &[ObservedCompletion {
            thread: test.session_configured.session_id.to_string(),
            turn: done.turn_id,
            text: Some(text.into()),
            failed: false,
        }]
    );
    let _request = response.single_request();
    Ok(())
}
