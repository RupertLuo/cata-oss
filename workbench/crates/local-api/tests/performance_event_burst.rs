use std::time::Duration;

use catalyst_local_api::{EventJournal, Replay};

#[tokio::test]
async fn synthetic_event_burst_preserves_order_without_theoretical_payload_lag() {
    let profile = std::env::var("CATALYST_PERFORMANCE_PROFILE").unwrap_or_else(|_| "smoke".into());
    let event_count = if profile == "stress" {
        25_000_u64
    } else {
        2_000_u64
    };
    let journal = EventJournal::new("synthetic-service", 2_048);
    let mut receiver = journal.subscribe();
    let consumer = tokio::spawn(async move {
        for expected in 1..=event_count {
            let event = tokio::time::timeout(Duration::from_secs(5), receiver.recv())
                .await
                .expect("synthetic event burst stalled")
                .expect("synthetic event burst lagged");
            assert_eq!(event.sequence(), expected);
            assert_eq!(event.kind(), "synthetic.delta");
        }
    });

    for sequence in 1..=event_count {
        journal.publish(
            sequence,
            "synthetic.delta",
            serde_json::json!({"sequence": sequence, "delta": "synthetic"}),
        );
        if sequence % 64 == 0 {
            tokio::task::yield_now().await;
        }
    }
    consumer.await.unwrap();

    assert_eq!(
        journal.replay_after(event_count),
        Replay::Events(Vec::new())
    );
    assert!(journal.retained_serialized_bytes() <= 64 * 1024 * 1024);
}
