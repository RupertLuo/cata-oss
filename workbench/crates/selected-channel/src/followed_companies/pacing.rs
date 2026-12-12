use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use super::updater::CancellationFlag;

pub type PacingFuture = Pin<Box<dyn Future<Output = Result<(), PacingError>> + Send + 'static>>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PacingError {
    Cancelled,
    RandomUnavailable,
}

pub trait UpdatePacer: Send + Sync {
    fn wait(&self, cancellation: CancellationFlag) -> PacingFuture;
}

#[derive(Default)]
pub struct SystemUpdatePacer;

impl UpdatePacer for SystemUpdatePacer {
    fn wait(&self, cancellation: CancellationFlag) -> PacingFuture {
        Box::pin(async move {
            let delay = random_delay_ms()?;
            cancellation
                .wait_or_cancel(Duration::from_millis(delay))
                .await
        })
    }
}

fn random_delay_ms() -> Result<u64, PacingError> {
    const SPAN: u32 = 3_001;
    const ACCEPT_BELOW: u32 = u32::MAX - (u32::MAX % SPAN);
    loop {
        let mut bytes = [0_u8; 4];
        getrandom::fill(&mut bytes).map_err(|_| PacingError::RandomUnavailable)?;
        let value = u32::from_le_bytes(bytes);
        if value < ACCEPT_BELOW {
            return Ok(2_000 + u64::from(value % SPAN));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn random_delays_stay_inside_the_inclusive_two_to_five_second_range() {
        for _ in 0..1_000 {
            assert!((2_000..=5_000).contains(&random_delay_ms().unwrap()));
        }
    }

    #[tokio::test]
    async fn system_wait_wakes_immediately_when_the_update_is_cancelled() {
        let cancellation = CancellationFlag::default();
        let wait = SystemUpdatePacer.wait(cancellation.clone());
        tokio::pin!(wait);
        tokio::task::yield_now().await;
        cancellation.cancel();

        assert_eq!(
            tokio::time::timeout(Duration::from_millis(100), &mut wait)
                .await
                .unwrap(),
            Err(PacingError::Cancelled)
        );
    }
}
