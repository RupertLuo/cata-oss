//! HTTP route composition, capability authentication, and WebSocket event delivery.

use axum::Json;
use axum::Router;
use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderValue, Method, Request, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::sync::broadcast;

use crate::api_state::ApiState;
use crate::conversation_routes::conversation_routes;
use crate::data_health_routes::data_health_routes;
use crate::desktop_browser::routes as desktop_browser_routes;
use crate::integration_routes::integration_routes;
use crate::local_profiles::local_profile_routes;
use crate::meeting;
use crate::meeting_transcription_routes::meeting_transcription_routes;
use crate::ppt_pro::ppt_pro_routes;
use crate::provider_routes::provider_routes;
use crate::settings_routes::settings_routes;
use crate::todo_routes::todo_routes;
use crate::workspace_routes::workspace_routes;
use crate::{
    AuthFailure, BootstrapSnapshot, EventEnvelope, EventJournal, ProductSnapshot, Replay,
    StableErrorBody, stable_error,
};

pub fn build_router(state: ApiState) -> Router {
    Router::new()
        .route("/v1/bootstrap", get(bootstrap))
        .route("/v1/snapshot", get(snapshot))
        .route("/v1/events", get(events))
        .merge(conversation_routes())
        .merge(crate::artifact_capability_routes::routes())
        .merge(desktop_browser_routes())
        .merge(integration_routes())
        .merge(meeting_transcription_routes())
        .merge(meeting::routes())
        .merge(provider_routes())
        .merge(ppt_pro_routes())
        .merge(settings_routes())
        .merge(todo_routes())
        .merge(workspace_routes())
        .merge(data_health_routes())
        .merge(local_profile_routes())
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            authorize,
        ))
        .with_state(state)
}

async fn authorize(State(state): State<ApiState>, request: Request<Body>, next: Next) -> Response {
    let origin = request.headers().get(http::header::ORIGIN).cloned();
    if state
        .authenticator()
        .authorize_origin_only(request.headers())
        .is_err()
    {
        return stable_error(
            StatusCode::FORBIDDEN,
            StableErrorBody::new("origin_denied", "request origin is not allowed", None),
        );
    }
    if request.method() == Method::OPTIONS {
        return preflight(request.headers(), origin);
    }
    let is_websocket = request
        .headers()
        .get(http::header::UPGRADE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.eq_ignore_ascii_case("websocket"));
    let result = if is_websocket {
        state.authenticator().authorize_websocket(request.headers())
    } else {
        state.authenticator().authorize_http(request.headers())
    };
    let response = match result {
        Ok(()) => next.run(request).await,
        Err(AuthFailure::Unauthorized) => stable_error(
            StatusCode::UNAUTHORIZED,
            StableErrorBody::new("unauthorized", "request capability is invalid", None),
        ),
        Err(AuthFailure::OriginDenied) => stable_error(
            StatusCode::FORBIDDEN,
            StableErrorBody::new("origin_denied", "request origin is not allowed", None),
        ),
    };
    with_cors(response, origin)
}

fn preflight(headers: &http::HeaderMap, origin: Option<HeaderValue>) -> Response {
    let method_allowed = headers
        .get(http::header::ACCESS_CONTROL_REQUEST_METHOD)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| matches!(value, "GET" | "POST" | "PUT" | "DELETE"));
    let headers_allowed = headers
        .get(http::header::ACCESS_CONTROL_REQUEST_HEADERS)
        .and_then(|value| value.to_str().ok())
        .map(|value| {
            value.split(',').all(|header| {
                matches!(
                    header.trim().to_ascii_lowercase().as_str(),
                    "authorization" | "content-type" | "x-catalyst-request-id"
                )
            })
        })
        .unwrap_or(true);
    if !method_allowed || !headers_allowed {
        return stable_error(
            StatusCode::FORBIDDEN,
            StableErrorBody::new("origin_denied", "request origin is not allowed", None),
        );
    }
    with_cors(StatusCode::NO_CONTENT.into_response(), origin)
}

fn with_cors(mut response: Response, origin: Option<HeaderValue>) -> Response {
    let Some(origin) = origin else {
        return response;
    };
    let headers = response.headers_mut();
    headers.insert(http::header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    headers.insert(
        http::header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, PUT, DELETE, OPTIONS"),
    );
    headers.insert(
        http::header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("authorization, content-type, x-catalyst-request-id"),
    );
    headers.insert(http::header::VARY, HeaderValue::from_static("Origin"));
    response
}

async fn bootstrap(State(state): State<ApiState>) -> Json<BootstrapSnapshot> {
    Json(state.into_bootstrap())
}

async fn snapshot(State(state): State<ApiState>) -> Json<ProductSnapshot> {
    Json(state.snapshot())
}

#[derive(Debug, Default, Deserialize)]
struct EventCursor {
    #[serde(default)]
    after: u64,
}

async fn events(
    State(state): State<ApiState>,
    Query(cursor): Query<EventCursor>,
    upgrade: WebSocketUpgrade,
) -> Response {
    let journal = state.into_event_journal();
    upgrade
        .protocols(["catalyst-v1"])
        .on_upgrade(move |socket| stream_events(socket, journal, cursor.after))
}

async fn stream_events(socket: WebSocket, journal: EventJournal, after: u64) {
    let mut receiver = journal.subscribe();
    let (mut sender, mut client) = socket.split();
    let mut last_sent = after;

    if !send_replay(&mut sender, &journal, &mut last_sent).await {
        return;
    }

    loop {
        tokio::select! {
            incoming = client.next() => {
                match incoming {
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => {}
                }
            }
            event = receiver.recv() => {
                match event {
                    Ok(event) if event.sequence() > last_sent => {
                        last_sent = event.sequence();
                        if !send_event(&mut sender, &event).await { break; }
                    }
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        if !send_replay(&mut sender, &journal, &mut last_sent).await { break; }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }
}

async fn send_replay(
    sender: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    journal: &EventJournal,
    last_sent: &mut u64,
) -> bool {
    match journal.replay_after(*last_sent) {
        Replay::Events(events) => {
            for event in events {
                if event.sequence() <= *last_sent {
                    continue;
                }
                *last_sent = event.sequence();
                if !send_event(sender, &event).await {
                    return false;
                }
            }
            true
        }
        Replay::ResyncRequired { latest } => {
            let message = serde_json::json!({"kind": "resyncRequired", "latest": latest});
            let _ = sender.send(Message::Text(message.to_string().into())).await;
            let _ = sender.send(Message::Close(None)).await;
            false
        }
    }
}

async fn send_event(
    sender: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    event: &EventEnvelope,
) -> bool {
    let json = String::from_utf8(event.serialized().to_vec())
        .expect("EventJournal stores serialized JSON envelopes");
    sender.send(Message::Text(json.into())).await.is_ok()
}
