//! Adapt the native thread-store title callback to the product title use case.
use super::title_generation_service::{CatalystTitleGenerator, TitleInput};
use codex_thread_store::{ThreadTitleGenerator, ThreadTitleRequest};
use std::{future::Future, pin::Pin};

impl ThreadTitleGenerator for CatalystTitleGenerator {
    fn generate_title<'a>(
        &'a self,
        request: ThreadTitleRequest,
    ) -> Pin<Box<dyn Future<Output = Option<String>> + Send + 'a>> {
        Box::pin(async move {
            self.generate(TitleInput {
                first_user_message: request.first_user_message,
                first_assistant_message: request.first_assistant_message,
            })
            .await
        })
    }
}
