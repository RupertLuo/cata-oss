use std::collections::HashMap;

use rusqlite::{OptionalExtension, Row, Transaction, TransactionBehavior, params};
use sha2::{Digest, Sha256};

use crate::wechat::{
    HubErrorCode, HubErrorResource, HubNotificationEventType, HubSourceState,
    HubSubscriptionOrigin, StoreError, SubscriptionOperationState, WechatHubMembership,
    WechatHubMembershipList, WechatHubSource, WechatSubscriptionNotification,
    WechatSubscriptionOperation, WechatSubscriptionPollSchedule, WechatSubscriptionQuota,
};

use super::{
    HUB_ACCOUNT_PREFIX, SelectedChannelStore, UNCATEGORIZED_ID, current_time_ms,
    ensure_uncategorized, invalid_stored_value, stored_bool, validate_product_account_id,
};

impl SelectedChannelStore {
    pub fn advance_subscription_owner_epoch(
        &mut self,
        product_account_id: &str,
        account_epoch: u64,
    ) -> Result<(), StoreError> {
        validate_product_account_id(product_account_id)?;
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_owner_epoch(&transaction, product_account_id, account_epoch, now_ms)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn upsert_subscription_operation(
        &mut self,
        product_account_id: &str,
        account_epoch: u64,
        request_id: Option<&str>,
        operation: &WechatSubscriptionOperation,
    ) -> Result<(), StoreError> {
        validate_product_account_id(product_account_id)?;
        validate_operation(operation)?;
        if request_id.is_some_and(|value| !valid_request_id(value)) {
            return Err(StoreError::InvalidMutation);
        }
        let epoch = epoch_i64(account_epoch)?;
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_owner_epoch(&transaction, product_account_id, account_epoch, now_ms)?;
        if let Some(request_id) = request_id {
            let existing_operation_id = transaction
                .query_row(
                    "SELECT operation_id FROM wechat_subscription_operations
                     WHERE product_account_id=?1 AND request_id=?2",
                    params![product_account_id, request_id],
                    |row| row.get::<_, String>(0),
                )
                .optional()?;
            if existing_operation_id
                .as_deref()
                .is_some_and(|existing| existing != operation.operation_id)
            {
                return Err(StoreError::InvalidMutation);
            }
            let existing_request_id = transaction
                .query_row(
                    "SELECT request_id FROM wechat_subscription_operations
                     WHERE product_account_id=?1 AND operation_id=?2",
                    params![product_account_id, operation.operation_id],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()?
                .flatten();
            if existing_request_id
                .as_deref()
                .is_some_and(|existing| existing != request_id)
            {
                return Err(StoreError::InvalidMutation);
            }
        }
        let source = operation.source.as_ref();
        let error = operation.error.as_ref();
        let changed = transaction.execute(
            "INSERT INTO wechat_subscription_operations (
                product_account_id,operation_id,request_id,account_epoch,state,
                source_id,source_display_name,source_state,source_feed_url,
                quota_used,quota_limit,message,retry_after_seconds,
                error_code,error_message,error_retryable,created_at_ms,updated_at_ms
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)
             ON CONFLICT(product_account_id,operation_id) DO UPDATE SET
                request_id=COALESCE(wechat_subscription_operations.request_id,excluded.request_id),
                account_epoch=excluded.account_epoch,state=excluded.state,
                source_id=excluded.source_id,source_display_name=excluded.source_display_name,
                source_state=excluded.source_state,source_feed_url=excluded.source_feed_url,
                quota_used=excluded.quota_used,quota_limit=excluded.quota_limit,
                message=excluded.message,retry_after_seconds=excluded.retry_after_seconds,
                error_code=excluded.error_code,error_message=excluded.error_message,
                error_retryable=excluded.error_retryable,updated_at_ms=excluded.updated_at_ms
             WHERE excluded.updated_at_ms >= wechat_subscription_operations.updated_at_ms",
            params![
                product_account_id,
                operation.operation_id,
                request_id,
                epoch,
                operation_state(operation.state),
                source.map(|value| value.source_id.as_str()),
                source.map(|value| value.display_name.as_str()),
                source.map(|value| source_state(value.state)),
                source.map(|value| value.feed_url.as_str()),
                operation.quota.used,
                operation.quota.limit,
                operation.message,
                operation.retry_after_seconds,
                error.map(|value| error_code(value.code)),
                error.map(|value| value.message.as_str()),
                error.map(|value| value.retryable),
                operation.created_at_ms,
                operation.updated_at_ms,
            ],
        )?;
        if changed == 1 {
            upsert_quota(&transaction, product_account_id, operation.quota, now_ms)?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn subscription_operation(
        &self,
        product_account_id: &str,
        operation_id: &str,
    ) -> Result<WechatSubscriptionOperation, StoreError> {
        validate_product_account_id(product_account_id)?;
        self.connection
            .query_row(
                "SELECT operation_id,state,source_id,source_display_name,source_state,
                        source_feed_url,quota_used,quota_limit,message,retry_after_seconds,
                        error_code,error_message,error_retryable,created_at_ms,updated_at_ms
                   FROM wechat_subscription_operations
                  WHERE product_account_id=?1 AND operation_id=?2",
                params![product_account_id, operation_id],
                map_operation,
            )
            .optional()?
            .ok_or(StoreError::NotFound)
    }

    pub fn list_subscription_operations(
        &self,
        product_account_id: &str,
        limit: usize,
    ) -> Result<Vec<WechatSubscriptionOperation>, StoreError> {
        validate_product_account_id(product_account_id)?;
        if !(1..=100).contains(&limit) {
            return Err(StoreError::InvalidQuery);
        }
        let mut statement = self.connection.prepare(
            "SELECT operation_id,state,source_id,source_display_name,source_state,
                    source_feed_url,quota_used,quota_limit,message,retry_after_seconds,
                    error_code,error_message,error_retryable,created_at_ms,updated_at_ms
               FROM wechat_subscription_operations WHERE product_account_id=?1
              ORDER BY updated_at_ms DESC,operation_id LIMIT ?2",
        )?;
        Ok(statement
            .query_map(params![product_account_id, limit as i64], map_operation)?
            .collect::<Result<Vec<_>, _>>()?)
    }

    pub fn list_pending_subscription_operations(
        &self,
        product_account_id: &str,
        offset: usize,
        limit: usize,
    ) -> Result<Vec<WechatSubscriptionOperation>, StoreError> {
        validate_product_account_id(product_account_id)?;
        if !(1..=100).contains(&limit) {
            return Err(StoreError::InvalidQuery);
        }
        let offset = i64::try_from(offset).map_err(|_| StoreError::InvalidQuery)?;
        let mut statement = self.connection.prepare(
            "SELECT operation_id,state,source_id,source_display_name,source_state,
                    source_feed_url,quota_used,quota_limit,message,retry_after_seconds,
                    error_code,error_message,error_retryable,created_at_ms,updated_at_ms
               FROM wechat_subscription_operations
              WHERE product_account_id=?1 AND state IN ('queued','resolving','following')
              ORDER BY updated_at_ms ASC,operation_id LIMIT ?2 OFFSET ?3",
        )?;
        Ok(statement
            .query_map(
                params![product_account_id, limit as i64, offset],
                map_operation,
            )?
            .collect::<Result<Vec<_>, _>>()?)
    }

    pub fn replace_hub_memberships(
        &mut self,
        product_account_id: &str,
        account_epoch: u64,
        memberships: &WechatHubMembershipList,
    ) -> Result<(), StoreError> {
        validate_product_account_id(product_account_id)?;
        validate_quota(memberships.quota)?;
        if memberships.items.len() > 100 {
            return Err(StoreError::InvalidMutation);
        }
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_owner_epoch(&transaction, product_account_id, account_epoch, now_ms)?;
        transaction.execute(
            "DELETE FROM wechat_hub_memberships WHERE product_account_id=?1",
            [product_account_id],
        )?;
        for membership in &memberships.items {
            validate_source(&membership.source)?;
            transaction.execute(
                "INSERT INTO wechat_hub_memberships (
                    product_account_id,source_id,origin,source_display_name,source_state,
                    source_feed_url,created_at_ms,updated_at_ms
                 ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
                params![
                    product_account_id,
                    membership.source.source_id,
                    membership_origin(membership.origin),
                    membership.source.display_name,
                    source_state(membership.source.state),
                    membership.source.feed_url,
                    membership.created_at_ms,
                    now_ms,
                ],
            )?;
        }
        reconcile_hub_feed_accounts(&transaction, product_account_id, None)?;
        upsert_quota(&transaction, product_account_id, memberships.quota, now_ms)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn upsert_hub_membership(
        &mut self,
        product_account_id: &str,
        account_epoch: u64,
        membership: &WechatHubMembership,
        quota: WechatSubscriptionQuota,
    ) -> Result<(), StoreError> {
        validate_product_account_id(product_account_id)?;
        validate_source(&membership.source)?;
        validate_quota(quota)?;
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_owner_epoch(&transaction, product_account_id, account_epoch, now_ms)?;
        transaction.execute(
            "INSERT INTO wechat_hub_memberships (
                product_account_id,source_id,origin,source_display_name,source_state,
                source_feed_url,created_at_ms,updated_at_ms
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
             ON CONFLICT(product_account_id,source_id) DO UPDATE SET
                origin=excluded.origin,source_display_name=excluded.source_display_name,
                source_state=excluded.source_state,source_feed_url=excluded.source_feed_url,
                updated_at_ms=excluded.updated_at_ms",
            params![
                product_account_id,
                membership.source.source_id,
                membership_origin(membership.origin),
                membership.source.display_name,
                source_state(membership.source.state),
                membership.source.feed_url,
                membership.created_at_ms,
                now_ms,
            ],
        )?;
        reconcile_hub_feed_accounts(&transaction, product_account_id, None)?;
        upsert_quota(&transaction, product_account_id, quota, now_ms)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn hub_memberships(
        &self,
        product_account_id: &str,
    ) -> Result<WechatHubMembershipList, StoreError> {
        validate_product_account_id(product_account_id)?;
        let mut statement = self.connection.prepare(
            "SELECT source_id,source_display_name,source_state,source_feed_url,origin,created_at_ms
               FROM wechat_hub_memberships WHERE product_account_id=?1
              ORDER BY created_at_ms,source_id",
        )?;
        let items = statement
            .query_map([product_account_id], |row| {
                Ok(WechatHubMembership {
                    source: map_source(row, 0)?,
                    origin: parse_membership_origin(row.get::<_, String>(4)?.as_str(), 4)?,
                    created_at_ms: row.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let quota = self
            .connection
            .query_row(
                "SELECT quota_used,quota_limit FROM wechat_subscription_quota
                 WHERE product_account_id=?1",
                [product_account_id],
                |row| {
                    Ok(WechatSubscriptionQuota {
                        used: row.get(0)?,
                        limit: row.get(1)?,
                    })
                },
            )
            .optional()?
            .unwrap_or(WechatSubscriptionQuota { used: 0, limit: 20 });
        Ok(WechatHubMembershipList { items, quota })
    }

    pub fn remove_hub_membership(
        &mut self,
        product_account_id: &str,
        account_epoch: u64,
        source_id: &str,
        quota: WechatSubscriptionQuota,
    ) -> Result<(), StoreError> {
        validate_product_account_id(product_account_id)?;
        validate_quota(quota)?;
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_owner_epoch(&transaction, product_account_id, account_epoch, now_ms)?;
        if transaction.execute(
            "DELETE FROM wechat_hub_memberships WHERE product_account_id=?1 AND source_id=?2",
            params![product_account_id, source_id],
        )? == 0
        {
            return Err(StoreError::NotFound);
        }
        reconcile_hub_feed_accounts(&transaction, product_account_id, None)?;
        upsert_quota(&transaction, product_account_id, quota, now_ms)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn apply_hub_unsubscribe(
        &mut self,
        product_account_id: &str,
        account_epoch: u64,
        source_id: &str,
        quota: WechatSubscriptionQuota,
    ) -> Result<(), StoreError> {
        validate_product_account_id(product_account_id)?;
        if !valid_public_id(source_id, "wxs_") {
            return Err(StoreError::InvalidMutation);
        }
        validate_quota(quota)?;
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_owner_epoch(&transaction, product_account_id, account_epoch, now_ms)?;
        transaction.execute(
            "DELETE FROM wechat_hub_memberships
              WHERE product_account_id=?1 AND source_id=?2",
            params![product_account_id, source_id],
        )?;
        reconcile_hub_feed_accounts(&transaction, product_account_id, None)?;
        upsert_quota(&transaction, product_account_id, quota, now_ms)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn upsert_subscription_notification(
        &mut self,
        product_account_id: &str,
        account_epoch: u64,
        notification: &WechatSubscriptionNotification,
    ) -> Result<bool, StoreError> {
        validate_product_account_id(product_account_id)?;
        validate_notification(notification)?;
        let epoch = epoch_i64(account_epoch)?;
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_owner_epoch(&transaction, product_account_id, account_epoch, now_ms)?;
        let existing = transaction
            .query_row(
                "SELECT notification_id,operation_id,event_type,title,message,
                        source_id,source_display_name,source_state,source_feed_url,
                        error_code,error_message,error_retryable,created_at_ms,seen_at_ms
                   FROM wechat_subscription_notifications
                  WHERE product_account_id=?1 AND notification_id=?2",
                params![product_account_id, notification.notification_id],
                map_notification,
            )
            .optional()?;
        if existing.as_ref().is_some_and(|existing| {
            existing.operation_id != notification.operation_id
                || existing.event_type != notification.event_type
                || existing.title != notification.title
                || existing.message != notification.message
                || existing.source != notification.source
                || existing.error != notification.error
                || existing.created_at_ms != notification.created_at_ms
        }) {
            return Err(StoreError::InvalidMutation);
        }
        let source = notification.source.as_ref();
        let error = notification.error.as_ref();
        transaction.execute(
            "INSERT INTO wechat_subscription_notifications (
                product_account_id,notification_id,operation_id,account_epoch,event_type,
                title,message,source_id,source_display_name,source_state,source_feed_url,
                error_code,error_message,error_retryable,created_at_ms,seen_at_ms,
                toast_receipt_at_ms,updated_at_ms
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,NULL,?17)
             ON CONFLICT(product_account_id,notification_id) DO UPDATE SET
                account_epoch=excluded.account_epoch,
                seen_at_ms=COALESCE(excluded.seen_at_ms,wechat_subscription_notifications.seen_at_ms),
                updated_at_ms=excluded.updated_at_ms",
            params![
                product_account_id,
                notification.notification_id,
                notification.operation_id,
                epoch,
                notification_event(notification.event_type),
                notification.title,
                notification.message,
                source.map(|value| value.source_id.as_str()),
                source.map(|value| value.display_name.as_str()),
                source.map(|value| source_state(value.state)),
                source.map(|value| value.feed_url.as_str()),
                error.map(|value| error_code(value.code)),
                error.map(|value| value.message.as_str()),
                error.map(|value| value.retryable),
                notification.created_at_ms,
                notification.seen_at_ms,
                now_ms,
            ],
        )?;
        let inserted = existing.is_none();
        transaction.commit()?;
        Ok(inserted)
    }

    pub fn subscription_notifications(
        &self,
        product_account_id: &str,
        limit: usize,
    ) -> Result<Vec<WechatSubscriptionNotification>, StoreError> {
        validate_product_account_id(product_account_id)?;
        if !(1..=100).contains(&limit) {
            return Err(StoreError::InvalidQuery);
        }
        let mut statement = self.connection.prepare(
            "SELECT notification_id,operation_id,event_type,title,message,
                    source_id,source_display_name,source_state,source_feed_url,
                    error_code,error_message,error_retryable,created_at_ms,seen_at_ms
               FROM wechat_subscription_notifications WHERE product_account_id=?1
              ORDER BY created_at_ms DESC,notification_id DESC LIMIT ?2",
        )?;
        Ok(statement
            .query_map(params![product_account_id, limit as i64], map_notification)?
            .collect::<Result<Vec<_>, _>>()?)
    }

    pub fn mark_subscription_notification_seen(
        &mut self,
        product_account_id: &str,
        account_epoch: u64,
        notification_id: &str,
        seen_at_ms: i64,
    ) -> Result<(), StoreError> {
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_owner_epoch(&transaction, product_account_id, account_epoch, now_ms)?;
        if transaction.execute(
            "UPDATE wechat_subscription_notifications
                SET seen_at_ms=COALESCE(seen_at_ms,?3),updated_at_ms=?4
              WHERE product_account_id=?1 AND notification_id=?2 AND created_at_ms<=?3",
            params![product_account_id, notification_id, seen_at_ms, now_ms],
        )? == 0
        {
            return Err(StoreError::NotFound);
        }
        transaction.commit()?;
        Ok(())
    }

    /// Persists the receipt before the caller emits a toast. `true` means this is the first receipt.
    pub fn record_subscription_toast_receipt(
        &mut self,
        product_account_id: &str,
        account_epoch: u64,
        notification_id: &str,
        delivered_at_ms: i64,
    ) -> Result<bool, StoreError> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_owner_epoch(
            &transaction,
            product_account_id,
            account_epoch,
            delivered_at_ms,
        )?;
        let changed = transaction.execute(
            "UPDATE wechat_subscription_notifications SET toast_receipt_at_ms=?3,updated_at_ms=?3
              WHERE product_account_id=?1 AND notification_id=?2 AND toast_receipt_at_ms IS NULL",
            params![product_account_id, notification_id, delivered_at_ms],
        )?;
        if changed == 0 {
            let exists: bool = transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM wechat_subscription_notifications
                  WHERE product_account_id=?1 AND notification_id=?2)",
                params![product_account_id, notification_id],
                |row| row.get(0),
            )?;
            if !exists {
                return Err(StoreError::NotFound);
            }
        }
        transaction.commit()?;
        Ok(changed == 1)
    }

    pub fn set_subscription_notification_cursor(
        &mut self,
        product_account_id: &str,
        account_epoch: u64,
        cursor: Option<&str>,
    ) -> Result<(), StoreError> {
        if cursor.is_some_and(|value| !(16..=256).contains(&value.len())) {
            return Err(StoreError::InvalidMutation);
        }
        let epoch = epoch_i64(account_epoch)?;
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_owner_epoch(&transaction, product_account_id, account_epoch, now_ms)?;
        transaction.execute(
            "INSERT INTO wechat_subscription_notification_cursor
                (product_account_id,account_epoch,cursor,updated_at_ms) VALUES (?1,?2,?3,?4)
             ON CONFLICT(product_account_id) DO UPDATE SET
                account_epoch=excluded.account_epoch,cursor=excluded.cursor,updated_at_ms=excluded.updated_at_ms",
            params![product_account_id, epoch, cursor, now_ms],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn subscription_notification_cursor(
        &self,
        product_account_id: &str,
    ) -> Result<Option<String>, StoreError> {
        validate_product_account_id(product_account_id)?;
        Ok(self
            .connection
            .query_row(
                "SELECT cursor FROM wechat_subscription_notification_cursor
                 WHERE product_account_id=?1",
                [product_account_id],
                |row| row.get(0),
            )
            .optional()?
            .flatten())
    }

    pub fn set_subscription_poll_schedule(
        &mut self,
        product_account_id: &str,
        schedule: WechatSubscriptionPollSchedule,
    ) -> Result<(), StoreError> {
        if !matches!(schedule.interval_seconds, 3 | 10 | 30) {
            return Err(StoreError::InvalidMutation);
        }
        let epoch = epoch_i64(schedule.account_epoch)?;
        let now_ms = current_time_ms()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_owner_epoch(
            &transaction,
            product_account_id,
            schedule.account_epoch,
            now_ms,
        )?;
        transaction.execute(
            "INSERT INTO wechat_subscription_poll_schedule (
                product_account_id,account_epoch,next_poll_at_ms,interval_seconds,
                consecutive_failures,updated_at_ms
             ) VALUES (?1,?2,?3,?4,?5,?6)
             ON CONFLICT(product_account_id) DO UPDATE SET
                account_epoch=excluded.account_epoch,next_poll_at_ms=excluded.next_poll_at_ms,
                interval_seconds=excluded.interval_seconds,
                consecutive_failures=excluded.consecutive_failures,updated_at_ms=excluded.updated_at_ms",
            params![
                product_account_id,
                epoch,
                schedule.next_poll_at_ms,
                schedule.interval_seconds,
                schedule.consecutive_failures,
                now_ms,
            ],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn subscription_poll_schedule(
        &self,
        product_account_id: &str,
    ) -> Result<Option<WechatSubscriptionPollSchedule>, StoreError> {
        validate_product_account_id(product_account_id)?;
        self.connection
            .query_row(
                "SELECT account_epoch,next_poll_at_ms,interval_seconds,consecutive_failures,updated_at_ms
                   FROM wechat_subscription_poll_schedule WHERE product_account_id=?1",
                [product_account_id],
                |row| {
                    Ok(WechatSubscriptionPollSchedule {
                        account_epoch: stored_epoch(row.get(0)?, 0)?,
                        next_poll_at_ms: row.get(1)?,
                        interval_seconds: row.get(2)?,
                        consecutive_failures: row.get(3)?,
                        updated_at_ms: row.get(4)?,
                    })
                },
            )
            .optional()
            .map_err(StoreError::from)
    }
}

pub(super) fn reconcile_hub_feed_accounts(
    transaction: &Transaction<'_>,
    product_account_id: &str,
    hub_origin: Option<&reqwest::Url>,
) -> Result<(), StoreError> {
    validate_product_account_id(product_account_id)?;
    let mut statement = transaction.prepare(
        "SELECT source_id,source_display_name,source_state,source_feed_url
         FROM wechat_hub_memberships WHERE product_account_id=?1 ORDER BY source_id",
    )?;
    let sources = statement
        .query_map([product_account_id], |row| map_source(row, 0))?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);
    if let Some(origin) = hub_origin {
        for source in &sources {
            if !super::super::server::valid_hub_feed_url_for_origin(origin, &source.feed_url) {
                return Err(StoreError::Database(invalid_stored_value(
                    3,
                    rusqlite::types::Type::Text,
                )));
            }
        }
    }

    let desired = sources
        .into_iter()
        .filter(|source| source.state == HubSourceState::Active)
        .map(|source| {
            (
                hub_account_id(product_account_id, &source.source_id),
                source,
            )
        })
        .collect::<HashMap<_, _>>();
    let mut statement = transaction.prepare(
        "SELECT account_id,nickname,discovery_url,subscribed FROM wechat_accounts
         WHERE product_account_id=?1 AND account_id LIKE ?2 ORDER BY account_id",
    )?;
    let existing = statement
        .query_map(
            params![product_account_id, format!("{HUB_ACCOUNT_PREFIX}%")],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    (
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        stored_bool(row.get(3)?, 3)?,
                    ),
                ))
            },
        )?
        .collect::<Result<HashMap<_, _>, _>>()?;
    drop(statement);

    let now_ms = current_time_ms()?;
    for (account_id, (nickname, discovery_url, subscribed)) in &existing {
        let Some(source) = desired.get(account_id) else {
            if *subscribed {
                transaction.execute(
                    "UPDATE wechat_accounts SET subscribed=0,updated_at_ms=?1
                     WHERE product_account_id=?2 AND account_id=?3",
                    params![now_ms, product_account_id, account_id],
                )?;
            }
            continue;
        };
        let url_changed = discovery_url.as_deref() != Some(source.feed_url.as_str());
        if nickname != &source.display_name || url_changed || !subscribed {
            transaction.execute(
                "UPDATE wechat_accounts
                 SET nickname=?1,discovery_url=?2,subscribed=1,updated_at_ms=?3
                 WHERE product_account_id=?4 AND account_id=?5",
                params![
                    source.display_name,
                    source.feed_url,
                    now_ms,
                    product_account_id,
                    account_id
                ],
            )?;
        }
        if url_changed {
            reset_hub_feed_state(transaction, product_account_id, account_id)?;
        }
    }
    if desired
        .keys()
        .any(|account_id| !existing.contains_key(account_id))
    {
        ensure_uncategorized(transaction, product_account_id)?;
    }
    for (account_id, source) in desired {
        if existing.contains_key(&account_id) {
            continue;
        }
        transaction.execute(
            "INSERT INTO wechat_accounts (
                product_account_id,account_id,fakeid,nickname,alias,avatar_url,discovery_url,
                server_category_id,local_category_id,category_assignment,subscribed,server_present,
                user_managed,created_at_ms,updated_at_ms
             ) VALUES (?1,?2,?2,?3,'','',?4,NULL,?5,'server',1,0,1,?6,?6)",
            params![
                product_account_id,
                account_id,
                source.display_name,
                source.feed_url,
                UNCATEGORIZED_ID,
                now_ms
            ],
        )?;
    }
    Ok(())
}

fn reset_hub_feed_state(
    transaction: &Transaction<'_>,
    product_account_id: &str,
    account_id: &str,
) -> Result<(), StoreError> {
    transaction.execute(
        "UPDATE wechat_feed_sync_state
         SET etag=NULL,last_modified=NULL,cache_until_ms=NULL,last_checked_at_ms=NULL,
             last_success_at_ms=NULL,next_due_at_ms=NULL,head_guid=NULL,archive_cursor=NULL,
             initial_sync_complete=0,continuity='unknown',consecutive_errors=0,last_error=NULL
         WHERE product_account_id=?1 AND account_id=?2",
        params![product_account_id, account_id],
    )?;
    Ok(())
}

fn hub_account_id(product_account_id: &str, source_id: &str) -> String {
    // account_id is globally unique in v10, so the owner must participate in Hub identity.
    let mut hasher = Sha256::new();
    hasher.update(product_account_id.as_bytes());
    hasher.update([0]);
    hasher.update(source_id.as_bytes());
    format!("{HUB_ACCOUNT_PREFIX}{}", hex::encode(hasher.finalize()))
}

fn ensure_owner_epoch(
    transaction: &Transaction<'_>,
    product_account_id: &str,
    account_epoch: u64,
    now_ms: i64,
) -> Result<(), StoreError> {
    validate_product_account_id(product_account_id)?;
    let epoch = epoch_i64(account_epoch)?;
    let current = transaction
        .query_row(
            "SELECT account_epoch FROM wechat_subscription_owner_epoch
             WHERE product_account_id=?1",
            [product_account_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()?;
    if current.is_some_and(|current| epoch < current) {
        return Err(StoreError::StaleAccountEpoch);
    }
    transaction.execute(
        "INSERT INTO wechat_subscription_owner_epoch(product_account_id,account_epoch,updated_at_ms)
         VALUES (?1,?2,?3)
         ON CONFLICT(product_account_id) DO UPDATE SET
            account_epoch=excluded.account_epoch,updated_at_ms=excluded.updated_at_ms
         WHERE excluded.account_epoch >= wechat_subscription_owner_epoch.account_epoch",
        params![product_account_id, epoch, now_ms],
    )?;
    Ok(())
}

fn upsert_quota(
    transaction: &Transaction<'_>,
    product_account_id: &str,
    quota: WechatSubscriptionQuota,
    now_ms: i64,
) -> Result<(), StoreError> {
    validate_quota(quota)?;
    transaction.execute(
        "INSERT INTO wechat_subscription_quota(product_account_id,quota_used,quota_limit,updated_at_ms)
         VALUES (?1,?2,?3,?4)
         ON CONFLICT(product_account_id) DO UPDATE SET
            quota_used=excluded.quota_used,quota_limit=excluded.quota_limit,
            updated_at_ms=excluded.updated_at_ms",
        params![product_account_id, quota.used, quota.limit, now_ms],
    )?;
    Ok(())
}

fn map_operation(row: &Row<'_>) -> rusqlite::Result<WechatSubscriptionOperation> {
    let source_id: Option<String> = row.get(2)?;
    let error_code_value: Option<String> = row.get(10)?;
    let operation = WechatSubscriptionOperation {
        operation_id: row.get(0)?,
        state: parse_operation_state(row.get::<_, String>(1)?.as_str(), 1)?,
        source: source_id
            .map(|source_id| map_source_from_parts(row, source_id, 3))
            .transpose()?,
        quota: WechatSubscriptionQuota {
            used: row.get(6)?,
            limit: row.get(7)?,
        },
        message: row.get(8)?,
        retry_after_seconds: row.get(9)?,
        error: error_code_value
            .map(|code| map_error_from_parts(row, code, 11))
            .transpose()?,
        created_at_ms: row.get(13)?,
        updated_at_ms: row.get(14)?,
    };
    validate_operation(&operation)
        .map_err(|_| invalid_stored_value(0, rusqlite::types::Type::Text))?;
    Ok(operation)
}

fn map_notification(row: &Row<'_>) -> rusqlite::Result<WechatSubscriptionNotification> {
    let source_id: Option<String> = row.get(5)?;
    let error_code_value: Option<String> = row.get(9)?;
    let notification = WechatSubscriptionNotification {
        notification_id: row.get(0)?,
        operation_id: row.get(1)?,
        event_type: parse_notification_event(row.get::<_, String>(2)?.as_str(), 2)?,
        title: row.get(3)?,
        message: row.get(4)?,
        source: source_id
            .map(|source_id| map_source_from_parts(row, source_id, 6))
            .transpose()?,
        error: error_code_value
            .map(|code| map_error_from_parts(row, code, 10))
            .transpose()?,
        created_at_ms: row.get(12)?,
        seen_at_ms: row.get(13)?,
    };
    validate_notification(&notification)
        .map_err(|_| invalid_stored_value(0, rusqlite::types::Type::Text))?;
    Ok(notification)
}

fn map_source(row: &Row<'_>, start: usize) -> rusqlite::Result<WechatHubSource> {
    map_source_from_parts(row, row.get(start)?, start + 1)
}

fn map_source_from_parts(
    row: &Row<'_>,
    source_id: String,
    start: usize,
) -> rusqlite::Result<WechatHubSource> {
    let source = WechatHubSource {
        source_id,
        display_name: row.get(start)?,
        state: parse_source_state(row.get::<_, String>(start + 1)?.as_str(), start + 1)?,
        feed_url: row.get(start + 2)?,
    };
    validate_source(&source)
        .map_err(|_| invalid_stored_value(start, rusqlite::types::Type::Text))?;
    Ok(source)
}

fn map_error_from_parts(
    row: &Row<'_>,
    code: String,
    start: usize,
) -> rusqlite::Result<HubErrorResource> {
    Ok(HubErrorResource {
        code: parse_error_code(&code, start - 1)?,
        message: row.get(start)?,
        retryable: row.get(start + 1)?,
    })
}

fn validate_operation(operation: &WechatSubscriptionOperation) -> Result<(), StoreError> {
    let valid_shape = match operation.state {
        SubscriptionOperationState::Queued | SubscriptionOperationState::Resolving => {
            operation.source.is_none()
                && operation.error.is_none()
                && operation.retry_after_seconds.is_some()
        }
        SubscriptionOperationState::Following => {
            operation.source.is_some()
                && operation.error.is_none()
                && operation.retry_after_seconds.is_some()
        }
        SubscriptionOperationState::Active => {
            operation.source.is_some()
                && operation.error.is_none()
                && operation.retry_after_seconds.is_none()
        }
        SubscriptionOperationState::Failed => {
            operation.source.is_none()
                && operation.error.is_some()
                && operation.retry_after_seconds.is_none()
        }
        SubscriptionOperationState::Cancelled => {
            operation.source.is_none()
                && operation.error.is_none()
                && operation.retry_after_seconds.is_none()
        }
    };
    if !valid_public_id(&operation.operation_id, "wsi_")
        || operation.message.is_empty()
        || operation.message.chars().count() > 200
        || operation.updated_at_ms < operation.created_at_ms
        || !valid_shape
        || operation
            .retry_after_seconds
            .is_some_and(|value| !(1..=300).contains(&value))
    {
        return Err(StoreError::InvalidMutation);
    }
    validate_quota(operation.quota)?;
    if let Some(source) = operation.source.as_ref() {
        validate_source(source)?;
    }
    if let Some(error) = operation.error.as_ref() {
        validate_error(error)?;
    }
    Ok(())
}

fn validate_notification(notification: &WechatSubscriptionNotification) -> Result<(), StoreError> {
    let valid_shape = match notification.event_type {
        HubNotificationEventType::SubscriptionSucceeded => {
            notification.source.is_some() && notification.error.is_none()
        }
        HubNotificationEventType::SubscriptionFailed => {
            notification.source.is_none() && notification.error.is_some()
        }
    };
    if !valid_public_id(&notification.notification_id, "wxn_")
        || !valid_public_id(&notification.operation_id, "wsi_")
        || notification.title.is_empty()
        || notification.title.chars().count() > 100
        || notification.message.is_empty()
        || notification.message.chars().count() > 500
        || notification
            .seen_at_ms
            .is_some_and(|seen| seen < notification.created_at_ms)
        || !valid_shape
    {
        return Err(StoreError::InvalidMutation);
    }
    if let Some(source) = notification.source.as_ref() {
        validate_source(source)?;
    }
    if let Some(error) = notification.error.as_ref() {
        validate_error(error)?;
    }
    Ok(())
}

fn validate_error(error: &HubErrorResource) -> Result<(), StoreError> {
    let (message, retryable) = match error.code {
        HubErrorCode::SubscriptionQuotaExceeded => ("已达到自订阅公众号数量上限", false),
        HubErrorCode::IdempotencyConflict => ("请求标识已用于不同的订阅请求", false),
        HubErrorCode::InvalidWechatArticleLink => ("请提交有效的微信公众号文章链接", false),
        HubErrorCode::QueuePaused => ("订阅队列暂时不可用，请稍后重试", true),
        HubErrorCode::DeviceUnavailable => ("采集设备暂时不可用，请稍后重试", true),
        HubErrorCode::SourceIdentityConflict => ("公众号身份存在冲突，已暂停处理", false),
        HubErrorCode::RateLimited => ("提交过于频繁，请稍后重试", true),
    };
    if error.message == message && error.retryable == retryable {
        Ok(())
    } else {
        Err(StoreError::InvalidMutation)
    }
}

fn validate_source(source: &WechatHubSource) -> Result<(), StoreError> {
    let url = reqwest::Url::parse(&source.feed_url).ok();
    let loopback_http = url.as_ref().is_some_and(|url| {
        url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "::1"))
    });
    if !valid_public_id(&source.source_id, "wxs_")
        || source.display_name.is_empty()
        || source.display_name.chars().count() > 200
        || source.feed_url.len() > 2048
        || url.as_ref().is_none_or(|url| {
            (url.scheme() != "https" && !loopback_http)
                || !url.username().is_empty()
                || url.password().is_some()
                || url.fragment().is_some()
        })
    {
        return Err(StoreError::InvalidMutation);
    }
    Ok(())
}

fn validate_quota(quota: WechatSubscriptionQuota) -> Result<(), StoreError> {
    if quota.limit == 0 || quota.limit > 1_000 || quota.used > quota.limit {
        Err(StoreError::InvalidMutation)
    } else {
        Ok(())
    }
}

fn valid_request_id(value: &str) -> bool {
    (16..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn valid_public_id(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|suffix| {
        (16..=64).contains(&suffix.len())
            && suffix
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    })
}

fn epoch_i64(value: u64) -> Result<i64, StoreError> {
    i64::try_from(value).map_err(|_| StoreError::InvalidMutation)
}

fn stored_epoch(value: i64, index: usize) -> rusqlite::Result<u64> {
    u64::try_from(value).map_err(|_| invalid_stored_value(index, rusqlite::types::Type::Integer))
}

fn operation_state(value: SubscriptionOperationState) -> &'static str {
    match value {
        SubscriptionOperationState::Queued => "queued",
        SubscriptionOperationState::Resolving => "resolving",
        SubscriptionOperationState::Following => "following",
        SubscriptionOperationState::Active => "active",
        SubscriptionOperationState::Failed => "failed",
        SubscriptionOperationState::Cancelled => "cancelled",
    }
}

fn source_state(value: HubSourceState) -> &'static str {
    match value {
        HubSourceState::Provisioning => "provisioning",
        HubSourceState::Active => "active",
        HubSourceState::Dormant => "dormant",
        HubSourceState::Failed => "failed",
        HubSourceState::Quarantined => "quarantined",
    }
}

fn membership_origin(value: HubSubscriptionOrigin) -> &'static str {
    match value {
        HubSubscriptionOrigin::Preset => "preset",
        HubSubscriptionOrigin::UserLink => "user_link",
    }
}

fn notification_event(value: HubNotificationEventType) -> &'static str {
    match value {
        HubNotificationEventType::SubscriptionSucceeded => "subscription_succeeded",
        HubNotificationEventType::SubscriptionFailed => "subscription_failed",
    }
}

fn error_code(value: HubErrorCode) -> &'static str {
    match value {
        HubErrorCode::SubscriptionQuotaExceeded => "wechat_subscription_quota_exceeded",
        HubErrorCode::IdempotencyConflict => "idempotency_conflict",
        HubErrorCode::InvalidWechatArticleLink => "invalid_wechat_article_link",
        HubErrorCode::QueuePaused => "queue_paused",
        HubErrorCode::DeviceUnavailable => "device_unavailable",
        HubErrorCode::SourceIdentityConflict => "source_identity_conflict",
        HubErrorCode::RateLimited => "rate_limited",
    }
}

fn parse_operation_state(
    value: &str,
    index: usize,
) -> rusqlite::Result<SubscriptionOperationState> {
    match value {
        "queued" => Ok(SubscriptionOperationState::Queued),
        "resolving" => Ok(SubscriptionOperationState::Resolving),
        "following" => Ok(SubscriptionOperationState::Following),
        "active" => Ok(SubscriptionOperationState::Active),
        "failed" => Ok(SubscriptionOperationState::Failed),
        "cancelled" => Ok(SubscriptionOperationState::Cancelled),
        _ => Err(invalid_value(index)),
    }
}

fn parse_source_state(value: &str, index: usize) -> rusqlite::Result<HubSourceState> {
    match value {
        "provisioning" => Ok(HubSourceState::Provisioning),
        "active" => Ok(HubSourceState::Active),
        "dormant" => Ok(HubSourceState::Dormant),
        "failed" => Ok(HubSourceState::Failed),
        "quarantined" => Ok(HubSourceState::Quarantined),
        _ => Err(invalid_value(index)),
    }
}

fn parse_membership_origin(value: &str, index: usize) -> rusqlite::Result<HubSubscriptionOrigin> {
    match value {
        "preset" => Ok(HubSubscriptionOrigin::Preset),
        "user_link" => Ok(HubSubscriptionOrigin::UserLink),
        _ => Err(invalid_value(index)),
    }
}

fn parse_notification_event(
    value: &str,
    index: usize,
) -> rusqlite::Result<HubNotificationEventType> {
    match value {
        "subscription_succeeded" => Ok(HubNotificationEventType::SubscriptionSucceeded),
        "subscription_failed" => Ok(HubNotificationEventType::SubscriptionFailed),
        _ => Err(invalid_value(index)),
    }
}

fn parse_error_code(value: &str, index: usize) -> rusqlite::Result<HubErrorCode> {
    match value {
        "wechat_subscription_quota_exceeded" => Ok(HubErrorCode::SubscriptionQuotaExceeded),
        "idempotency_conflict" => Ok(HubErrorCode::IdempotencyConflict),
        "invalid_wechat_article_link" => Ok(HubErrorCode::InvalidWechatArticleLink),
        "queue_paused" => Ok(HubErrorCode::QueuePaused),
        "device_unavailable" => Ok(HubErrorCode::DeviceUnavailable),
        "source_identity_conflict" => Ok(HubErrorCode::SourceIdentityConflict),
        "rate_limited" => Ok(HubErrorCode::RateLimited),
        _ => Err(invalid_value(index)),
    }
}

fn invalid_value(index: usize) -> rusqlite::Error {
    invalid_stored_value(index, rusqlite::types::Type::Text)
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use rusqlite::Connection;
    use tempfile::tempdir;

    use super::*;
    use crate::wechat::ServerAccount;

    const A: &str = "product-account-a";
    const B: &str = "product-account-b";
    const OPERATION_ID: &str = "wsi_0000000000000001";
    const REQUEST_ID: &str = "request_0000000000000001";
    const SOURCE_ID: &str = "wxs_0000000000000001";
    const NOTIFICATION_ID: &str = "wxn_0000000000000001";

    fn source(display_name: &str) -> WechatHubSource {
        hub_source(
            SOURCE_ID,
            display_name,
            HubSourceState::Active,
            "https://feeds.example.invalid/private/account.xml",
        )
    }

    fn hub_source(
        source_id: &str,
        display_name: &str,
        state: HubSourceState,
        feed_url: &str,
    ) -> WechatHubSource {
        WechatHubSource {
            source_id: source_id.into(),
            display_name: display_name.into(),
            state,
            feed_url: feed_url.into(),
        }
    }

    fn queued(message: &str, used: u16, updated_at_ms: i64) -> WechatSubscriptionOperation {
        WechatSubscriptionOperation {
            operation_id: OPERATION_ID.into(),
            state: SubscriptionOperationState::Queued,
            source: None,
            quota: WechatSubscriptionQuota { used, limit: 20 },
            message: message.into(),
            retry_after_seconds: Some(3),
            error: None,
            created_at_ms: 100,
            updated_at_ms,
        }
    }

    fn success_notification(display_name: &str) -> WechatSubscriptionNotification {
        WechatSubscriptionNotification {
            notification_id: NOTIFICATION_ID.into(),
            operation_id: OPERATION_ID.into(),
            event_type: HubNotificationEventType::SubscriptionSucceeded,
            title: "关注成功".into(),
            message: format!("已关注 {display_name}"),
            source: Some(source(display_name)),
            error: None,
            created_at_ms: 300,
            seen_at_ms: None,
        }
    }

    fn database(root: &Path) -> std::path::PathBuf {
        root.join("wechat-v1.sqlite3")
    }

    #[test]
    fn fresh_v10_schema_is_owner_scoped_and_contains_no_credentials() {
        let directory = tempdir().unwrap();
        drop(SelectedChannelStore::open(directory.path()).unwrap());
        let connection = Connection::open(database(directory.path())).unwrap();
        let version: i64 = connection
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, 10);

        let tables = [
            "wechat_subscription_owner_epoch",
            "wechat_subscription_quota",
            "wechat_subscription_operations",
            "wechat_hub_memberships",
            "wechat_subscription_notifications",
            "wechat_subscription_notification_cursor",
            "wechat_subscription_poll_schedule",
        ];
        for table in tables {
            let ddl: String = connection
                .query_row(
                    "SELECT sql FROM sqlite_master WHERE type='table' AND name=?1",
                    [table],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(ddl.contains("product_account_id"));
            let normalized = ddl.to_ascii_lowercase();
            assert!(!normalized.contains("access_token"));
            assert!(!normalized.contains("refresh_token"));
            assert!(!normalized.contains("session_token"));
        }
    }

    #[test]
    fn v9_upgrade_creates_a_verified_backup_before_v10_projection() {
        let directory = tempdir().unwrap();
        let mut store = SelectedChannelStore::open(directory.path()).unwrap();
        let mut old_sources = Vec::new();
        for (owner, title) in [(A, "A 的旧文章"), (B, "B 的旧文章")] {
            store
                .merge_server_catalog(
                    owner,
                    &[ServerAccount {
                        fakeid: "same-legacy-source".into(),
                        nickname: "旧公众号".into(),
                        alias: "legacy".into(),
                        avatar_url: String::new(),
                        server_category_id: None,
                        server_category_name: None,
                        discovery_url: "https://example.invalid/legacy.xml".into(),
                    }],
                )
                .unwrap();
            let account_id = store.read_catalog(owner).unwrap().accounts[0]
                .account_id
                .clone();
            store
                .set_subscription(owner, &account_id, true, false)
                .unwrap();
            let article_id = format!("legacy-{owner}");
            store
                .connection
                .execute(
                    "INSERT INTO wechat_articles
                 (product_account_id,article_id,account_id,original_url,title,
                  discovered_at_ms,parse_status,download_state,created_at_ms,updated_at_ms)
                 VALUES (?1,?2,?3,'https://mp.weixin.qq.com/s/shared-legacy',?4,
                         100,'pending','not_downloaded',100,100)",
                    rusqlite::params![owner, article_id, account_id, title],
                )
                .unwrap();
            old_sources.push((owner, account_id, article_id, title));
        }
        drop(store);
        let path = database(directory.path());
        let connection = Connection::open(&path).unwrap();
        connection
            .execute_batch(
                "DROP TABLE wechat_subscription_poll_schedule;
                 DROP TABLE wechat_subscription_notification_cursor;
                 DROP TABLE wechat_subscription_notifications;
                 DROP TABLE wechat_hub_memberships;
                 DROP TABLE wechat_subscription_operations;
                 DROP TABLE wechat_subscription_quota;
                 DROP TABLE wechat_subscription_owner_epoch;
                 PRAGMA user_version=9;",
            )
            .unwrap();
        drop(connection);

        drop(SelectedChannelStore::open(directory.path()).unwrap());
        let backup = directory.path().join("wechat-v1.pre-v10.sqlite3");
        assert!(backup.is_file());
        let backup = Connection::open(backup).unwrap();
        let version: i64 = backup
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        let integrity: String = backup
            .pragma_query_value(None, "quick_check", |row| row.get(0))
            .unwrap();
        assert_eq!(version, 9);
        assert_eq!(integrity, "ok");
        let preserved: i64 = backup
            .query_row(
                "SELECT count(*) FROM wechat_articles WHERE product_account_id IN (?1,?2)",
                rusqlite::params![A, B],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(preserved, 2);
        drop(backup);

        // Repeat the current open to prove migration does not duplicate history or
        // reassign the two owners' previously subscribed source identities.
        for _ in 0..2 {
            let store = SelectedChannelStore::open(directory.path()).unwrap();
            assert_eq!(store.schema_version().unwrap(), 10);
            for (owner, account_id, article_id, title) in &old_sources {
                let catalog = store.read_catalog(owner).unwrap();
                assert_eq!(catalog.accounts.len(), 1);
                assert_eq!(&catalog.accounts[0].account_id, account_id);
                assert!(catalog.accounts[0].subscribed);
                let article = store.get_article(owner, article_id).unwrap();
                assert_eq!(article.title.as_deref(), Some(*title));
                let other_owner = if *owner == A { B } else { A };
                assert!(matches!(
                    store.get_article(other_owner, article_id),
                    Err(StoreError::NotFound)
                ));
                let count: i64 = store
                    .connection
                    .query_row(
                        "SELECT count(*) FROM wechat_articles WHERE product_account_id=?1",
                        [owner],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert_eq!(count, 1);
            }
            for table in ["wechat_subscription_operations", "wechat_hub_memberships"] {
                let count: i64 = store
                    .connection
                    .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                        row.get(0)
                    })
                    .unwrap();
                assert_eq!(
                    count, 0,
                    "v9 history must not fabricate v10 operations or memberships"
                );
            }
        }
    }

    #[test]
    fn operations_are_isolated_deduplicated_and_reject_stale_epochs() {
        let directory = tempdir().unwrap();
        let mut store = SelectedChannelStore::open(directory.path()).unwrap();
        store
            .upsert_subscription_operation(A, 1, Some(REQUEST_ID), &queued("A", 1, 200))
            .unwrap();
        store
            .upsert_subscription_operation(B, 2, Some(REQUEST_ID), &queued("B", 2, 210))
            .unwrap();
        assert_eq!(
            store
                .subscription_operation(A, OPERATION_ID)
                .unwrap()
                .message,
            "A"
        );
        assert_eq!(
            store
                .subscription_operation(B, OPERATION_ID)
                .unwrap()
                .message,
            "B"
        );

        store
            .replace_hub_memberships(
                A,
                1,
                &WechatHubMembershipList {
                    items: vec![WechatHubMembership {
                        source: source("A source"),
                        origin: HubSubscriptionOrigin::UserLink,
                        created_at_ms: 250,
                    }],
                    quota: WechatSubscriptionQuota { used: 1, limit: 20 },
                },
            )
            .unwrap();
        store
            .replace_hub_memberships(
                B,
                2,
                &WechatHubMembershipList {
                    items: vec![WechatHubMembership {
                        source: source("B source"),
                        origin: HubSubscriptionOrigin::UserLink,
                        created_at_ms: 250,
                    }],
                    quota: WechatSubscriptionQuota { used: 2, limit: 20 },
                },
            )
            .unwrap();
        assert_eq!(
            store.hub_memberships(A).unwrap().items[0]
                .source
                .display_name,
            "A source"
        );
        assert_eq!(
            store.hub_memberships(B).unwrap().items[0]
                .source
                .display_name,
            "B source"
        );

        store
            .upsert_subscription_operation(A, 1, Some(REQUEST_ID), &queued("old", 9, 150))
            .unwrap();
        assert_eq!(
            store
                .subscription_operation(A, OPERATION_ID)
                .unwrap()
                .message,
            "A"
        );
        assert_eq!(store.hub_memberships(A).unwrap().quota.used, 1);

        store.advance_subscription_owner_epoch(A, 3).unwrap();
        store
            .upsert_hub_membership(
                A,
                3,
                &WechatHubMembership {
                    source: source("Immediate source"),
                    origin: HubSubscriptionOrigin::UserLink,
                    created_at_ms: 260,
                },
                WechatSubscriptionQuota { used: 1, limit: 20 },
            )
            .unwrap();
        assert_eq!(
            store.hub_memberships(A).unwrap().items[0]
                .source
                .display_name,
            "Immediate source"
        );
        assert!(matches!(
            store.upsert_subscription_operation(A, 1, Some(REQUEST_ID), &queued("stale", 3, 220)),
            Err(StoreError::StaleAccountEpoch)
        ));
        assert!(matches!(
            store.subscription_operation("product-account-c", OPERATION_ID),
            Err(StoreError::NotFound)
        ));

        let conflict = queued("conflict", 1, 230);
        assert!(matches!(
            store.upsert_subscription_operation(A, 3, Some("request_9999999999999999"), &conflict),
            Err(StoreError::InvalidMutation)
        ));
    }

    #[test]
    fn pending_operations_are_filtered_before_limit_and_support_rotation() {
        let directory = tempdir().unwrap();
        let mut store = SelectedChannelStore::open(directory.path()).unwrap();
        store
            .upsert_subscription_operation(A, 1, Some(REQUEST_ID), &queued("pending", 1, 100))
            .unwrap();
        let mut terminal = queued("terminal", 1, 200);
        terminal.operation_id = "wsi_0000000000000002".into();
        terminal.state = SubscriptionOperationState::Cancelled;
        terminal.retry_after_seconds = None;
        store
            .upsert_subscription_operation(A, 1, Some("request_0000000000000002"), &terminal)
            .unwrap();
        let mut second_pending = queued("second pending", 1, 150);
        second_pending.operation_id = "wsi_0000000000000003".into();
        store
            .upsert_subscription_operation(A, 1, Some("request_0000000000000003"), &second_pending)
            .unwrap();

        assert_eq!(
            store.list_subscription_operations(A, 1).unwrap()[0].operation_id,
            terminal.operation_id
        );
        assert_eq!(
            store.list_pending_subscription_operations(A, 0, 1).unwrap()[0].operation_id,
            OPERATION_ID
        );
        assert_eq!(
            store.list_pending_subscription_operations(A, 1, 1).unwrap()[0].operation_id,
            second_pending.operation_id
        );
        let custom_https = hub_source(
            "wxs_9999999999999999",
            "Custom HTTPS",
            HubSourceState::Active,
            "https://feeds.example.invalid:8443/feeds/private/account.xml",
        );
        assert!(validate_source(&custom_https).is_ok());
    }

    #[test]
    fn personal_subscription_articles_carry_names_without_exposing_catalog_accounts() {
        use crate::wechat::ArticleQuery;
        let directory = tempdir().unwrap();
        let mut store = SelectedChannelStore::open(directory.path()).unwrap();
        for (owner, name) in [(A, "QuantSeek"), (B, "Other owner name")] {
            store
                .replace_hub_memberships(
                    owner,
                    1,
                    &WechatHubMembershipList {
                        items: vec![WechatHubMembership {
                            source: hub_source(
                                "wxs_1111111111111111",
                                name,
                                HubSourceState::Active,
                                "https://feeds.example.invalid/feeds/personal.xml",
                            ),
                            origin: HubSubscriptionOrigin::UserLink,
                            created_at_ms: 100,
                        }],
                        quota: WechatSubscriptionQuota { used: 1, limit: 20 },
                    },
                )
                .unwrap();
            let account_id = store.subscribed_feed_sources(owner).unwrap()[0]
                .account_id
                .clone();
            store
                .record_refresh_success(
                    owner,
                    &account_id,
                    &[reqwest::Url::parse("https://mp.weixin.qq.com/s/personal").unwrap()],
                )
                .unwrap();
            assert!(store.read_catalog(owner).unwrap().accounts.is_empty());
            let article = store
                .list_articles(owner, &ArticleQuery::default())
                .unwrap()
                .data
                .remove(0);
            assert_eq!(article.account_name, name);
            assert_eq!(
                store
                    .get_article(owner, &article.article_id)
                    .unwrap()
                    .account_name,
                name
            );
            assert_eq!(
                store.metadata_candidates(owner).unwrap()[0].account_name,
                name
            );
        }
        let article = store
            .list_articles(A, &ArticleQuery::default())
            .unwrap()
            .data
            .remove(0);
        assert!(matches!(
            store.get_article(B, &article.article_id),
            Err(StoreError::NotFound)
        ));
    }

    #[test]
    fn active_hub_feed_identity_is_hidden_stable_and_deactivated_without_read_churn() {
        const DUPLICATE_SOURCE_ID: &str = "wxs_1111111111111111";
        const ACTIVE_SOURCE_ID: &str = "wxs_2222222222222222";
        const DORMANT_SOURCE_ID: &str = "wxs_3333333333333333";
        const LEGACY_DUPLICATE_FEED: &str =
            "https://feeds.example.invalid/feeds/private/shared.xml?limit=30";
        const HUB_DUPLICATE_FEED: &str =
            "https://feeds.example.invalid/feeds/private/shared.xml?limit=99";
        const ACTIVE_FEED: &str = "https://feeds.example.invalid/feeds/private/active-secret.xml";
        const DORMANT_FEED: &str = "https://feeds.example.invalid/feeds/private/dormant-secret.xml";

        let directory = tempdir().unwrap();
        let mut store = SelectedChannelStore::open(directory.path()).unwrap();
        store
            .merge_server_catalog(
                A,
                &[ServerAccount {
                    fakeid: "legacy-feed".into(),
                    nickname: "Legacy feed".into(),
                    alias: "legacy".into(),
                    avatar_url: String::new(),
                    server_category_id: None,
                    server_category_name: None,
                    discovery_url: LEGACY_DUPLICATE_FEED.into(),
                }],
            )
            .unwrap();
        let legacy_account_id = store.list_accounts(A).unwrap()[0].account_id.clone();
        store
            .set_subscription(A, &legacy_account_id, true, false)
            .unwrap();

        store
            .replace_hub_memberships(
                A,
                1,
                &WechatHubMembershipList {
                    items: vec![
                        WechatHubMembership {
                            source: hub_source(
                                DUPLICATE_SOURCE_ID,
                                "Duplicate Hub feed",
                                HubSourceState::Active,
                                HUB_DUPLICATE_FEED,
                            ),
                            origin: HubSubscriptionOrigin::Preset,
                            created_at_ms: 100,
                        },
                        WechatHubMembership {
                            source: hub_source(
                                ACTIVE_SOURCE_ID,
                                "Active Hub feed",
                                HubSourceState::Active,
                                ACTIVE_FEED,
                            ),
                            origin: HubSubscriptionOrigin::UserLink,
                            created_at_ms: 101,
                        },
                        WechatHubMembership {
                            source: hub_source(
                                DORMANT_SOURCE_ID,
                                "Dormant Hub feed",
                                HubSourceState::Dormant,
                                DORMANT_FEED,
                            ),
                            origin: HubSubscriptionOrigin::Preset,
                            created_at_ms: 102,
                        },
                    ],
                    quota: WechatSubscriptionQuota { used: 3, limit: 20 },
                },
            )
            .unwrap();

        let sources = store.subscribed_feed_sources(A).unwrap();

        assert_eq!(sources.len(), 2);
        let duplicate_account_id = hub_account_id(A, DUPLICATE_SOURCE_ID);
        let active_account_id = hub_account_id(A, ACTIVE_SOURCE_ID);
        assert!(sources.iter().any(|source| {
            source.account_id == duplicate_account_id && source.discovery_url == HUB_DUPLICATE_FEED
        }));
        assert!(
            sources
                .iter()
                .any(|source| source.account_id == active_account_id
                    && source.discovery_url == ACTIVE_FEED)
        );
        assert!(
            sources
                .iter()
                .all(|source| source.account_id != legacy_account_id
                    && source.discovery_url != DORMANT_FEED)
        );

        let public_accounts = store.list_accounts(A).unwrap();
        assert_eq!(public_accounts.len(), 1);
        assert_eq!(public_accounts[0].account_id, legacy_account_id);
        assert_eq!(store.read_catalog(A).unwrap().accounts, public_accounts);
        assert!(
            store
                .feed_repair_candidate(A, &active_account_id)
                .unwrap()
                .is_none()
        );
        assert!(matches!(
            store.set_subscription(A, &active_account_id, false, false),
            Err(StoreError::NotFound)
        ));

        let stable_hub_ids = sources
            .iter()
            .map(|source| source.account_id.clone())
            .collect::<Vec<_>>();
        store
            .set_subscription(A, &legacy_account_id, false, false)
            .unwrap();
        assert_eq!(
            store
                .subscribed_feed_sources(A)
                .unwrap()
                .into_iter()
                .map(|source| source.account_id)
                .collect::<Vec<_>>(),
            stable_hub_ids
        );
        store
            .set_subscription(A, &legacy_account_id, true, false)
            .unwrap();
        assert_eq!(
            store
                .subscribed_feed_sources(A)
                .unwrap()
                .into_iter()
                .map(|source| source.account_id)
                .collect::<Vec<_>>(),
            stable_hub_ids
        );

        let projection_updated_at = |store: &SelectedChannelStore, account_id: &str| {
            store
                .connection
                .query_row(
                    "SELECT updated_at_ms FROM wechat_accounts
                     WHERE product_account_id=?1 AND account_id=?2",
                    params![A, account_id],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap()
        };
        let before = projection_updated_at(&store, &active_account_id);
        let changes_before = store.connection.total_changes();
        store.subscribed_feed_sources(A).unwrap();
        store.subscribed_feed_sources(A).unwrap();
        let origin = reqwest::Url::parse("https://feeds.example.invalid/").unwrap();
        store.refresh_feed_sources(A, &origin).unwrap();
        store.refresh_feed_sources(A, &origin).unwrap();
        assert_eq!(projection_updated_at(&store, &active_account_id), before);
        assert_eq!(store.connection.total_changes(), changes_before);

        store.set_all_subscriptions(A, false, false).unwrap();
        assert_eq!(store.subscribed_feed_sources(A).unwrap().len(), 2);

        store
            .apply_hub_unsubscribe(
                A,
                1,
                ACTIVE_SOURCE_ID,
                WechatSubscriptionQuota { used: 2, limit: 20 },
            )
            .unwrap();
        let sources = store.subscribed_feed_sources(A).unwrap();
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].account_id, duplicate_account_id);
    }

    #[test]
    fn notification_receipts_are_exactly_once_per_owner_and_survive_restart() {
        let directory = tempdir().unwrap();
        let mut store = SelectedChannelStore::open(directory.path()).unwrap();
        let notification = success_notification("A");
        store
            .upsert_subscription_notification(A, 1, &notification)
            .unwrap();
        store
            .upsert_subscription_notification(A, 1, &notification)
            .unwrap();
        assert_eq!(store.subscription_notifications(A, 100).unwrap().len(), 1);
        assert!(
            store
                .record_subscription_toast_receipt(A, 1, NOTIFICATION_ID, 400)
                .unwrap()
        );
        assert!(
            !store
                .record_subscription_toast_receipt(A, 1, NOTIFICATION_ID, 401)
                .unwrap()
        );
        assert!(matches!(
            store.record_subscription_toast_receipt(B, 2, NOTIFICATION_ID, 402),
            Err(StoreError::NotFound)
        ));

        let mut conflicting = notification.clone();
        conflicting.title = "不同内容".into();
        assert!(matches!(
            store.upsert_subscription_notification(A, 1, &conflicting),
            Err(StoreError::InvalidMutation)
        ));

        store
            .set_subscription_notification_cursor(A, 1, Some("cursor_0000000000000001"))
            .unwrap();
        store
            .set_subscription_poll_schedule(
                A,
                WechatSubscriptionPollSchedule {
                    account_epoch: 1,
                    next_poll_at_ms: 500,
                    interval_seconds: 10,
                    consecutive_failures: 2,
                    updated_at_ms: 0,
                },
            )
            .unwrap();
        drop(store);

        let store = SelectedChannelStore::open(directory.path()).unwrap();
        assert_eq!(
            store
                .subscription_notification_cursor(A)
                .unwrap()
                .as_deref(),
            Some("cursor_0000000000000001")
        );
        assert_eq!(
            store
                .subscription_poll_schedule(A)
                .unwrap()
                .unwrap()
                .consecutive_failures,
            2
        );
    }

    #[test]
    fn corrupt_private_feed_url_and_any_newer_schema_fail_closed() {
        let directory = tempdir().unwrap();
        let mut store = SelectedChannelStore::open(directory.path()).unwrap();
        store
            .upsert_subscription_notification(A, 1, &success_notification("A"))
            .unwrap();
        store
            .connection
            .execute(
                "UPDATE wechat_subscription_notifications SET source_feed_url='http://unsafe.invalid'",
                [],
            )
            .unwrap();
        assert!(matches!(
            store.subscription_notifications(A, 100),
            Err(StoreError::Database(_))
        ));
        drop(store);

        let connection = Connection::open(database(directory.path())).unwrap();
        connection.pragma_update(None, "user_version", 11).unwrap();
        drop(connection);
        assert!(matches!(
            SelectedChannelStore::open(directory.path()),
            Err(StoreError::SchemaTooNew(11))
        ));
    }
}
