use crate::{AutomationSchedule, ValidationError};
use chrono::{DateTime, Utc};
use chrono_tz::Tz;
use cron::Schedule;
use std::str::FromStr;

#[derive(Debug, Clone)]
pub struct ValidatedSchedule {
    spec: AutomationSchedule,
    cron: Option<Schedule>,
    timezone: Option<Tz>,
}

impl ValidatedSchedule {
    pub fn new(spec: AutomationSchedule) -> Result<Self, ValidationError> {
        match &spec {
            AutomationSchedule::Once { .. } => Ok(Self {
                spec,
                cron: None,
                timezone: None,
            }),
            AutomationSchedule::Cron {
                expression,
                timezone,
            } => {
                if expression.starts_with('@') || expression.split_ascii_whitespace().count() != 5 {
                    return Err(ValidationError::new("invalid_cron_expression"));
                }
                let timezone =
                    Tz::from_str(timezone).map_err(|_| ValidationError::new("invalid_timezone"))?;
                let cron = Schedule::from_str(&format!("0 {expression}"))
                    .map_err(|_| ValidationError::new("invalid_cron_expression"))?;
                Ok(Self {
                    spec,
                    cron: Some(cron),
                    timezone: Some(timezone),
                })
            }
        }
    }

    pub fn next_after(&self, after: DateTime<Utc>) -> Option<DateTime<Utc>> {
        match &self.spec {
            AutomationSchedule::Once { at } => (*at > after).then_some(*at),
            AutomationSchedule::Cron { .. } => {
                let timezone = self.timezone.expect("validated cron has timezone");
                self.cron
                    .as_ref()
                    .expect("validated cron has schedule")
                    .after(&after.with_timezone(&timezone))
                    .next()
                    .map(|next| next.with_timezone(&Utc))
            }
        }
    }
}
