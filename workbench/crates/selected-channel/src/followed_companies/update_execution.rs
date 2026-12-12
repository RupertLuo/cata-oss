use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::Ordering;

use super::module_collectors::{
    TABLE_MODULES, direct_module, direct_result_for, disambiguate_row_ids, page_fingerprint,
    page_marker, table_identity_matches, table_rows,
};
use super::service::user_action_error;
use super::updater::{BatchContext, UpdateErrorCode};
use super::{
    CompanyModule, ConfirmedCompany, FollowedCompaniesError, FollowedCompaniesStore,
    ModuleResultKind, QccCompanyIdentity, QccDirectModules, QccSearchCandidate, QccTablePage,
    UpdateRunState, WorkflowError,
};

const MODULE_SCHEMA_VERSION: i64 = 2;

pub(crate) async fn run_batch(context: BatchContext) -> BatchOutcome {
    if context.companies.is_empty() {
        return BatchOutcome {
            state: UpdateRunState::Succeeded,
            completed_companies: 0,
            error_code: None,
        };
    }
    if context.cancellation.cancelled() {
        return cancellation_batch_outcome(&context, 0);
    }

    let mut completed = 0;
    let mut partial = 0;
    let mut failed = 0;
    let mut first_failure = None;
    for company in &context.companies {
        if context.cancellation.cancelled() {
            return cancellation_batch_outcome(&context, completed);
        }
        context.coordinator.progress(
            completed,
            Some(company.name.clone()),
            Some(CompanyModule::Overview),
        );
        match update_company(&context, company).await {
            CompanyOutcome::Succeeded => {
                completed += 1;
            }
            CompanyOutcome::Partial(error) => {
                completed += 1;
                partial += 1;
                first_failure.get_or_insert(error);
            }
            CompanyOutcome::Failed(error) => {
                completed += 1;
                failed += 1;
                first_failure.get_or_insert(error);
            }
            CompanyOutcome::Cancelled => return BatchOutcome::cancelled(completed),
            CompanyOutcome::Interrupted => return BatchOutcome::interrupted(completed),
            CompanyOutcome::Fatal(error, company_completed) => {
                return BatchOutcome::failed(completed + usize::from(company_completed), error);
            }
        }
        context.coordinator.progress(completed, None, None);
    }
    if failed == completed && completed > 0 {
        BatchOutcome {
            state: UpdateRunState::Failed,
            completed_companies: completed,
            error_code: first_failure,
        }
    } else if partial > 0 || failed > 0 {
        BatchOutcome {
            state: UpdateRunState::Partial,
            completed_companies: completed,
            error_code: first_failure,
        }
    } else {
        BatchOutcome {
            state: UpdateRunState::Succeeded,
            completed_companies: completed,
            error_code: None,
        }
    }
}

async fn update_company(context: &BatchContext, company: &ConfirmedCompany) -> CompanyOutcome {
    let candidate = QccSearchCandidate {
        name: company.name.clone(),
        unified_social_credit_code: Some(company.unified_social_credit_code.clone()),
        status: company.status.clone().unwrap_or_default(),
        legal_representative: String::new(),
        registered_capital: String::new(),
        established_on: String::new(),
        region: String::new(),
        qcc_url: format!("https://www.qcc.com/firm/{}.html", company.qcc_key_no),
    };
    let (mut identity, direct) = loop {
        if let Err(error) = before_qcc_action(context).await {
            return pacing_company_outcome(context, company, error);
        }
        let login = Arc::clone(&context.qcc)
            .check_login_for_update(context.cancellation.command_guard())
            .await;
        let login_error = match login {
            Ok(super::QccLoginState::LoggedIn) => None,
            Ok(state) => Some(update_error_for_login_state(state)),
            Err(error) => match user_action_error(error) {
                Some(error) => Some(error),
                None => return base_workflow_failure(context, company, error),
            },
        };
        if let Some(error) = login_error {
            match wait_after_reset(context, company, CompanyModule::Overview, error).await {
                Ok(()) => continue,
                Err(outcome) => return outcome,
            }
        }
        if let Err(error) = before_qcc_action(context).await {
            return pacing_company_outcome(context, company, error);
        }
        let identity = match Arc::clone(&context.qcc)
            .open_company_for_update(candidate.clone(), context.cancellation.command_guard())
            .await
        {
            Ok(identity) => identity,
            Err(error) => match user_action_error(error) {
                Some(error) => {
                    match wait_after_reset(context, company, CompanyModule::Overview, error).await {
                        Ok(()) => continue,
                        Err(outcome) => return outcome,
                    }
                }
                None => return base_workflow_failure(context, company, error),
            },
        };
        if context.cancellation.cancelled() {
            return cancel_company(context, company);
        }
        if !identity_matches(company, &identity) {
            return failed_company_outcome(
                context,
                company,
                UpdateErrorCode::CompanyIdentityMismatch,
            );
        }
        if let Err(error) = before_qcc_action(context).await {
            return pacing_company_outcome(context, company, error);
        }
        let direct = match Arc::clone(&context.qcc)
            .read_direct_modules(identity.clone(), context.cancellation.command_guard())
            .await
        {
            Ok(direct) => direct,
            Err(error) => match user_action_error(error) {
                Some(error) => {
                    match wait_after_reset(context, company, CompanyModule::Overview, error).await {
                        Ok(()) => continue,
                        Err(outcome) => return outcome,
                    }
                }
                None => return base_workflow_failure(context, company, error),
            },
        };
        break (identity, direct);
    };
    if context.cancellation.cancelled() {
        return cancel_company(context, company);
    }
    if !valid_identity_gate(&direct) {
        return failed_company_outcome(context, company, UpdateErrorCode::ModuleFailed);
    }
    if let Err(error) = stage_identity_gate(context, company, &direct) {
        return fatal_company_outcome(context, company, error);
    }

    let mut partial_error = None;
    for module in [CompanyModule::RiskOverview, CompanyModule::ActualController] {
        if context.cancellation.cancelled() {
            return cancel_company(context, company);
        }
        context.coordinator.progress(
            completed_from_status(context),
            Some(company.name.clone()),
            Some(module),
        );
        match persist_direct_module(context, company, &direct, module) {
            Ok(Some(error)) => {
                partial_error.get_or_insert(error);
            }
            Ok(None) => {}
            Err(error) => {
                return fatal_after_base_outcome(context, company, module, error);
            }
        }
    }
    for module in TABLE_MODULES {
        if context.cancellation.cancelled() {
            return cancel_company(context, company);
        }
        context.coordinator.progress(
            completed_from_status(context),
            Some(company.name.clone()),
            Some(module),
        );
        loop {
            match persist_table_module(context, company, &identity, module).await {
                ModuleOutcome::Succeeded => break,
                ModuleOutcome::Failed(error) => {
                    partial_error.get_or_insert(error);
                    break;
                }
                ModuleOutcome::WaitingForUser(error, occurred_at_ms) => {
                    match context
                        .coordinator
                        .wait_for_user_action(&context.run_id, error, occurred_at_ms)
                        .await
                    {
                        super::WaitDecision::Resume => {
                            match reopen_company(context, company, candidate.clone(), module).await
                            {
                                Ok(reopened) => identity = reopened,
                                Err(outcome) => return outcome,
                            }
                        }
                        super::WaitDecision::Cancel(_) => return cancel_company(context, company),
                    }
                }
                ModuleOutcome::Cancelled => return cancel_company(context, company),
                ModuleOutcome::Fatal(error) => {
                    return fatal_after_base_outcome(context, company, module, error);
                }
            }
        }
    }
    if context.cancellation.cancelled() {
        return cancel_company(context, company);
    }
    context.coordinator.progress(
        completed_from_status(context),
        Some(company.name.clone()),
        Some(CompanyModule::PeerAnalysis),
    );
    match persist_direct_module(context, company, &direct, CompanyModule::PeerAnalysis) {
        Ok(Some(error)) => {
            partial_error.get_or_insert(error);
        }
        Ok(None) => {}
        Err(error) => {
            return fatal_after_base_outcome(context, company, CompanyModule::PeerAnalysis, error);
        }
    }
    let state = if partial_error.is_some() {
        UpdateRunState::Partial
    } else {
        UpdateRunState::Succeeded
    };
    if let Err(error) = finish_company(context, company, state, partial_error) {
        return CompanyOutcome::Fatal(error, false);
    }
    if let Some(error) = partial_error {
        CompanyOutcome::Partial(error)
    } else {
        CompanyOutcome::Succeeded
    }
}

fn stage_identity_gate(
    context: &BatchContext,
    company: &ConfirmedCompany,
    direct: &QccDirectModules,
) -> Result<(), UpdateErrorCode> {
    for module in [CompanyModule::Overview, CompanyModule::Registration] {
        context.coordinator.progress(
            completed_from_status(context),
            Some(company.name.clone()),
            Some(module),
        );
        with_store(context, |store| {
            store.begin_update_module(
                &context.run_id,
                &company.unified_social_credit_code,
                module,
                now_ms(context)?,
            )?;
            let result = direct_result_for(
                module,
                direct_module(direct, module).ok_or(FollowedCompaniesError::InvalidMutation)?,
            );
            store.stage_rows(
                &context.run_id,
                &company.unified_social_credit_code,
                module,
                0,
                &result.rows,
            )?;
            store.finalize_staging(
                &context.run_id,
                &company.unified_social_credit_code,
                module,
                result.rows.len(),
                "direct:complete",
            )?;
            Ok(())
        })?;
    }
    with_store(context, |store| {
        store.commit_identity_modules(
            &context.run_id,
            &company.unified_social_credit_code,
            MODULE_SCHEMA_VERSION,
            now_ms(context)?,
        )?;
        Ok(())
    })
}

fn persist_direct_module(
    context: &BatchContext,
    company: &ConfirmedCompany,
    direct: &QccDirectModules,
    module: CompanyModule,
) -> Result<Option<UpdateErrorCode>, UpdateErrorCode> {
    with_store(context, |store| {
        let now = now_ms(context)?;
        store.begin_update_module(
            &context.run_id,
            &company.unified_social_credit_code,
            module,
            now,
        )?;
        let result = direct_result_for(
            module,
            direct_module(direct, module).ok_or(FollowedCompaniesError::InvalidMutation)?,
        );
        match result.kind {
            ModuleResultKind::Ready | ModuleResultKind::Empty => {
                store.stage_rows(
                    &context.run_id,
                    &company.unified_social_credit_code,
                    module,
                    0,
                    &result.rows,
                )?;
                store.finalize_staging(
                    &context.run_id,
                    &company.unified_social_credit_code,
                    module,
                    result.rows.len(),
                    "direct:complete",
                )?;
                store.commit_direct_module(
                    &context.run_id,
                    &company.unified_social_credit_code,
                    module,
                    MODULE_SCHEMA_VERSION,
                    result.kind,
                    now_ms(context)?,
                )?;
                Ok(None)
            }
            ModuleResultKind::Unavailable | ModuleResultKind::Failed => {
                let error = if result.kind == ModuleResultKind::Unavailable {
                    UpdateErrorCode::ModuleUnavailable
                } else {
                    UpdateErrorCode::ModuleFailed
                };
                store.fail_update_module(
                    &context.run_id,
                    &company.unified_social_credit_code,
                    module,
                    result.kind,
                    error.as_str(),
                    now_ms(context)?,
                )?;
                Ok(Some(error))
            }
        }
    })
}

async fn persist_table_module(
    context: &BatchContext,
    company: &ConfirmedCompany,
    identity: &QccCompanyIdentity,
    module: CompanyModule,
) -> ModuleOutcome {
    if let Err(error) = with_store(context, |store| {
        store.begin_update_module(
            &context.run_id,
            &company.unified_social_credit_code,
            module,
            now_ms(context)?,
        )?;
        Ok(())
    }) {
        return ModuleOutcome::Fatal(error);
    }
    if let Err(error) = before_qcc_action(context).await {
        return pacing_module_outcome(error);
    }
    let mut page = match Arc::clone(&context.qcc)
        .read_table_page(
            identity.clone(),
            module,
            context.cancellation.command_guard(),
        )
        .await
    {
        Ok(page) => page,
        Err(error) => return handle_module_error(context, company, module, error),
    };
    if context.cancellation.cancelled() {
        return ModuleOutcome::Cancelled;
    }
    let mut seen_hashes = HashSet::new();
    let mut expected_public_total = None;
    let mut expected_total_pages = None;
    let mut previous_page = 0;
    let mut staged_rows = 0;
    let mut row_id_occurrences = HashMap::new();
    loop {
        let (current_page, total_pages) = match validate_page(
            module,
            &page,
            previous_page,
            expected_total_pages,
            expected_public_total,
            staged_rows,
            &mut seen_hashes,
        ) {
            Ok(value) => value,
            Err(()) => return invalid_module(context, company, module),
        };
        expected_total_pages = Some(total_pages);
        expected_public_total = Some(page.public_total);
        let mut rows = match table_rows(module, &page) {
            Ok(rows) => rows,
            Err(_) => return invalid_module(context, company, module),
        };
        disambiguate_row_ids(&mut rows, &mut row_id_occurrences);
        if let Err(error) = with_store(context, |store| {
            store.stage_rows(
                &context.run_id,
                &company.unified_social_credit_code,
                module,
                staged_rows,
                &rows,
            )?;
            Ok(())
        }) {
            return ModuleOutcome::Fatal(error);
        }
        staged_rows = match staged_rows.checked_add(rows.len()) {
            Some(total) => total,
            None => return invalid_module(context, company, module),
        };
        let natural_end = !page.has_next && page.next_disabled && current_page == total_pages;
        if natural_end {
            if staged_rows != page.public_total {
                return invalid_module(context, company, module);
            }
            let kind = if staged_rows == 0 {
                ModuleResultKind::Empty
            } else {
                ModuleResultKind::Ready
            };
            let result = with_store(context, |store| {
                store.finalize_staging(
                    &context.run_id,
                    &company.unified_social_credit_code,
                    module,
                    staged_rows,
                    &page.page_marker,
                )?;
                store.commit_row_module(
                    &context.run_id,
                    &company.unified_social_credit_code,
                    module,
                    MODULE_SCHEMA_VERSION,
                    kind,
                    now_ms(context)?,
                )?;
                Ok(())
            });
            return match result {
                Ok(()) => ModuleOutcome::Succeeded,
                Err(error) => ModuleOutcome::Fatal(error),
            };
        }
        if !page.has_next || page.next_disabled || current_page >= total_pages {
            return invalid_module(context, company, module);
        }
        if context.cancellation.cancelled() {
            return ModuleOutcome::Cancelled;
        }
        previous_page = current_page;
        if let Err(error) = before_qcc_action(context).await {
            return pacing_module_outcome(error);
        }
        page = match Arc::clone(&context.qcc)
            .advance_table_page(
                identity.clone(),
                module,
                page.page_marker,
                context.cancellation.command_guard(),
            )
            .await
        {
            Ok(page) => page,
            Err(error) => return handle_module_error(context, company, module, error),
        };
        if context.cancellation.cancelled() {
            return ModuleOutcome::Cancelled;
        }
    }
}

async fn before_qcc_action(context: &BatchContext) -> Result<(), UpdateErrorCode> {
    if context.first_qcc_action.swap(false, Ordering::AcqRel) {
        return Ok(());
    }
    context
        .pacer
        .wait(context.cancellation.clone())
        .await
        .map_err(|error| match error {
            super::PacingError::Cancelled => UpdateErrorCode::UserCancelled,
            super::PacingError::RandomUnavailable => UpdateErrorCode::RuntimeUnavailable,
        })
}

fn pacing_company_outcome(
    context: &BatchContext,
    company: &ConfirmedCompany,
    error: UpdateErrorCode,
) -> CompanyOutcome {
    if error == UpdateErrorCode::UserCancelled {
        cancel_company(context, company)
    } else {
        fatal_company_outcome(context, company, error)
    }
}

fn pacing_module_outcome(error: UpdateErrorCode) -> ModuleOutcome {
    if error == UpdateErrorCode::UserCancelled {
        ModuleOutcome::Cancelled
    } else {
        ModuleOutcome::Fatal(error)
    }
}

fn validate_page(
    module: CompanyModule,
    page: &QccTablePage,
    previous_page: usize,
    expected_total_pages: Option<usize>,
    expected_public_total: Option<usize>,
    staged_rows: usize,
    seen_hashes: &mut HashSet<String>,
) -> Result<(usize, usize), ()> {
    if !table_identity_matches(module, page)
        || expected_public_total.is_some_and(|total| total != page.public_total)
        || staged_rows
            .checked_add(page.rows.len())
            .is_none_or(|total| total > page.public_total)
        || !seen_hashes.insert(page_fingerprint(page))
    {
        return Err(());
    }
    let (current, total) = page_marker(&page.page_marker).map_err(|_| ())?;
    if current != previous_page.checked_add(1).ok_or(())?
        || expected_total_pages.is_some_and(|expected| expected != total)
    {
        return Err(());
    }
    Ok((current, total))
}

fn handle_module_error(
    context: &BatchContext,
    company: &ConfirmedCompany,
    module: CompanyModule,
    error: WorkflowError,
) -> ModuleOutcome {
    if let Some(error) = user_action_error(error) {
        return match reset_module_for_user_action(context, company, module, error) {
            Ok(occurred_at_ms) => ModuleOutcome::WaitingForUser(error, occurred_at_ms),
            Err(error) => ModuleOutcome::Fatal(error),
        };
    }
    match classify_workflow_error(error) {
        ErrorClass::Cancelled => ModuleOutcome::Cancelled,
        ErrorClass::Fatal(code) => ModuleOutcome::Fatal(code),
        ErrorClass::Local(kind, code) => match fail_module(context, company, module, kind, code) {
            Ok(()) => ModuleOutcome::Failed(code),
            Err(error) => ModuleOutcome::Fatal(error),
        },
    }
}

fn reset_module_for_user_action(
    context: &BatchContext,
    company: &ConfirmedCompany,
    module: CompanyModule,
    error: UpdateErrorCode,
) -> Result<i64, UpdateErrorCode> {
    let occurred_at_ms = now_ms(context).map_err(|_| UpdateErrorCode::RuntimeUnavailable)?;
    with_store(context, |store| {
        store.reset_update_module_for_user_action(
            &context.run_id,
            &company.unified_social_credit_code,
            module,
            error.as_str(),
            occurred_at_ms,
        )
    })?;
    Ok(occurred_at_ms)
}

async fn wait_after_reset(
    context: &BatchContext,
    company: &ConfirmedCompany,
    module: CompanyModule,
    error: UpdateErrorCode,
) -> Result<(), CompanyOutcome> {
    let occurred_at_ms = reset_module_for_user_action(context, company, module, error)
        .map_err(|error| CompanyOutcome::Fatal(error, false))?;
    match context
        .coordinator
        .wait_for_user_action(&context.run_id, error, occurred_at_ms)
        .await
    {
        super::WaitDecision::Resume => Ok(()),
        super::WaitDecision::Cancel(_) => Err(cancel_company(context, company)),
    }
}

async fn reopen_company(
    context: &BatchContext,
    company: &ConfirmedCompany,
    candidate: QccSearchCandidate,
    module: CompanyModule,
) -> Result<QccCompanyIdentity, CompanyOutcome> {
    loop {
        if let Err(error) = before_qcc_action(context).await {
            return Err(pacing_company_outcome(context, company, error));
        }
        match Arc::clone(&context.qcc)
            .open_company_for_update(candidate.clone(), context.cancellation.command_guard())
            .await
        {
            Ok(identity) if identity_matches(company, &identity) => return Ok(identity),
            Ok(_) => {
                return Err(failed_company_outcome(
                    context,
                    company,
                    UpdateErrorCode::CompanyIdentityMismatch,
                ));
            }
            Err(error) => match user_action_error(error) {
                Some(error) => match wait_after_reset(context, company, module, error).await {
                    Ok(()) => continue,
                    Err(outcome) => return Err(outcome),
                },
                None => return Err(base_workflow_failure(context, company, error)),
            },
        }
    }
}

fn update_error_for_login_state(state: super::QccLoginState) -> UpdateErrorCode {
    match state {
        super::QccLoginState::LoggedIn => unreachable!("logged-in state has no error"),
        super::QccLoginState::LoggedOut => UpdateErrorCode::LoginRequired,
        super::QccLoginState::Captcha => UpdateErrorCode::HumanVerificationRequired,
        super::QccLoginState::RateLimited => UpdateErrorCode::RateLimited,
        super::QccLoginState::Unknown => UpdateErrorCode::BrowserStateUnknown,
    }
}

fn base_workflow_failure(
    context: &BatchContext,
    company: &ConfirmedCompany,
    error: WorkflowError,
) -> CompanyOutcome {
    let local_code = if error == WorkflowError::CompanyIdentityMismatch {
        UpdateErrorCode::CompanyIdentityMismatch
    } else {
        UpdateErrorCode::ModuleFailed
    };
    match classify_workflow_error(error) {
        ErrorClass::Cancelled => cancel_company(context, company),
        ErrorClass::Fatal(code) => fatal_company_outcome(context, company, code),
        ErrorClass::Local(_, _) => failed_company_outcome(context, company, local_code),
    }
}

fn classify_workflow_error(error: WorkflowError) -> ErrorClass {
    match error {
        WorkflowError::Cancelled => ErrorClass::Cancelled,
        WorkflowError::LoginRequired => ErrorClass::Fatal(UpdateErrorCode::LoginRequired),
        WorkflowError::HumanVerificationRequired => {
            ErrorClass::Fatal(UpdateErrorCode::HumanVerificationRequired)
        }
        WorkflowError::RateLimited => ErrorClass::Fatal(UpdateErrorCode::RateLimited),
        WorkflowError::BrowserCommandFailed | WorkflowError::BrowserProtocolFailed => {
            ErrorClass::Fatal(UpdateErrorCode::BrowserUnavailable)
        }
        WorkflowError::ModuleUnavailable => ErrorClass::Local(
            ModuleResultKind::Unavailable,
            UpdateErrorCode::ModuleUnavailable,
        ),
        WorkflowError::BrowserStateUnknown
        | WorkflowError::InvalidOrigin
        | WorkflowError::UnexpectedPage => ErrorClass::Fatal(UpdateErrorCode::BrowserStateUnknown),
        WorkflowError::InvalidInput
        | WorkflowError::InvalidBrowserResponse
        | WorkflowError::BrowserExecutionFailed
        | WorkflowError::CompanyIdentityMismatch
        | WorkflowError::PageIdentityMismatch
        | WorkflowError::NoNextPage
        | WorkflowError::PageAdvanceFailed => {
            ErrorClass::Local(ModuleResultKind::Failed, UpdateErrorCode::ModuleFailed)
        }
    }
}

fn fail_module(
    context: &BatchContext,
    company: &ConfirmedCompany,
    module: CompanyModule,
    kind: ModuleResultKind,
    error: UpdateErrorCode,
) -> Result<(), UpdateErrorCode> {
    with_store(context, |store| {
        store.fail_update_module(
            &context.run_id,
            &company.unified_social_credit_code,
            module,
            kind,
            error.as_str(),
            now_ms(context)?,
        )?;
        Ok(())
    })
}

fn invalid_module(
    context: &BatchContext,
    company: &ConfirmedCompany,
    module: CompanyModule,
) -> ModuleOutcome {
    match fail_module(
        context,
        company,
        module,
        ModuleResultKind::Failed,
        UpdateErrorCode::ModuleFailed,
    ) {
        Ok(()) => ModuleOutcome::Failed(UpdateErrorCode::ModuleFailed),
        Err(error) => ModuleOutcome::Fatal(error),
    }
}

fn failed_company_outcome(
    context: &BatchContext,
    company: &ConfirmedCompany,
    error: UpdateErrorCode,
) -> CompanyOutcome {
    match finish_company(context, company, UpdateRunState::Failed, Some(error)) {
        Ok(()) => CompanyOutcome::Failed(error),
        Err(error) => CompanyOutcome::Fatal(error, false),
    }
}

fn fatal_company_outcome(
    context: &BatchContext,
    company: &ConfirmedCompany,
    error: UpdateErrorCode,
) -> CompanyOutcome {
    match finish_company(context, company, UpdateRunState::Failed, Some(error)) {
        Ok(()) => CompanyOutcome::Fatal(error, true),
        Err(error) => CompanyOutcome::Fatal(error, false),
    }
}

fn fatal_after_base_outcome(
    context: &BatchContext,
    company: &ConfirmedCompany,
    module: CompanyModule,
    error: UpdateErrorCode,
) -> CompanyOutcome {
    let finished_at_ms = now_ms(context).unwrap_or(context.started_at_ms);
    let settled = context
        .store
        .lock()
        .map_err(|_| UpdateErrorCode::Storage)
        .and_then(|mut store| {
            store
                .fail_active_update_module(
                    &context.run_id,
                    &company.unified_social_credit_code,
                    module,
                    ModuleResultKind::Failed,
                    error.as_str(),
                    finished_at_ms,
                )
                .map_err(|_| UpdateErrorCode::Storage)?;
            store
                .finish_update_company(
                    &context.run_id,
                    &company.unified_social_credit_code,
                    UpdateRunState::Partial,
                    Some(error.as_str()),
                    finished_at_ms,
                )
                .map_err(|_| UpdateErrorCode::Storage)
        });
    match settled {
        Ok(()) => CompanyOutcome::Fatal(error, true),
        Err(error) => CompanyOutcome::Fatal(error, false),
    }
}

fn cancel_company(context: &BatchContext, company: &ConfirmedCompany) -> CompanyOutcome {
    let (state, error, outcome) = match context
        .cancellation
        .cause()
        .unwrap_or(super::CancellationCause::UserStop)
    {
        super::CancellationCause::UserStop => (
            UpdateRunState::Cancelled,
            UpdateErrorCode::UserCancelled,
            CompanyOutcome::Cancelled,
        ),
        super::CancellationCause::Shutdown => (
            UpdateRunState::Interrupted,
            UpdateErrorCode::AppShutdown,
            CompanyOutcome::Interrupted,
        ),
    };
    match finish_company(context, company, state, Some(error)) {
        Ok(()) => outcome,
        Err(error) => CompanyOutcome::Fatal(error, false),
    }
}

fn finish_company(
    context: &BatchContext,
    company: &ConfirmedCompany,
    state: UpdateRunState,
    error: Option<UpdateErrorCode>,
) -> Result<(), UpdateErrorCode> {
    with_store(context, |store| {
        store.finish_update_company(
            &context.run_id,
            &company.unified_social_credit_code,
            state,
            error.map(UpdateErrorCode::as_str),
            now_ms(context)?,
        )?;
        Ok(())
    })
}

fn identity_matches(company: &ConfirmedCompany, identity: &QccCompanyIdentity) -> bool {
    identity.unified_social_credit_code == company.unified_social_credit_code
        && identity.qcc_key_no == company.qcc_key_no
        && !identity.company_name.trim().is_empty()
}

fn valid_identity_gate(direct: &QccDirectModules) -> bool {
    [
        direct_module(direct, CompanyModule::Overview),
        direct_module(direct, CompanyModule::Registration),
    ]
    .into_iter()
    .flatten()
    .all(|module| module.state == super::QccDirectModuleState::Ready && !module.fields.is_empty())
}

fn completed_from_status(context: &BatchContext) -> usize {
    context
        .coordinator
        .snapshot()
        .map_or(0, |status| status.completed_companies)
}

fn with_store<T>(
    context: &BatchContext,
    action: impl FnOnce(&mut FollowedCompaniesStore) -> Result<T, FollowedCompaniesError>,
) -> Result<T, UpdateErrorCode> {
    let mut store = context.store.lock().map_err(|_| UpdateErrorCode::Storage)?;
    action(&mut store).map_err(|error| match error {
        FollowedCompaniesError::InvalidTimestamp => UpdateErrorCode::RuntimeUnavailable,
        _ => UpdateErrorCode::Storage,
    })
}

pub(crate) fn now_ms(context: &BatchContext) -> Result<i64, FollowedCompaniesError> {
    context
        .runtime
        .now_ms()
        .ok()
        .filter(|value| *value >= 0)
        .ok_or(FollowedCompaniesError::InvalidTimestamp)
}

enum ErrorClass {
    Cancelled,
    Fatal(UpdateErrorCode),
    Local(ModuleResultKind, UpdateErrorCode),
}

enum ModuleOutcome {
    Succeeded,
    Failed(UpdateErrorCode),
    WaitingForUser(UpdateErrorCode, i64),
    Cancelled,
    Fatal(UpdateErrorCode),
}

enum CompanyOutcome {
    Succeeded,
    Partial(UpdateErrorCode),
    Failed(UpdateErrorCode),
    Cancelled,
    Interrupted,
    Fatal(UpdateErrorCode, bool),
}

#[derive(Clone, Copy)]
pub(crate) struct BatchOutcome {
    pub(crate) state: UpdateRunState,
    pub(crate) completed_companies: usize,
    pub(crate) error_code: Option<UpdateErrorCode>,
}

impl BatchOutcome {
    pub(crate) fn failed(completed_companies: usize, error_code: UpdateErrorCode) -> Self {
        Self {
            state: UpdateRunState::Failed,
            completed_companies,
            error_code: Some(error_code),
        }
    }

    fn cancelled(completed_companies: usize) -> Self {
        Self {
            state: UpdateRunState::Cancelled,
            completed_companies,
            error_code: Some(UpdateErrorCode::UserCancelled),
        }
    }

    fn interrupted(completed_companies: usize) -> Self {
        Self {
            state: UpdateRunState::Interrupted,
            completed_companies,
            error_code: Some(UpdateErrorCode::AppShutdown),
        }
    }
}

fn cancellation_batch_outcome(context: &BatchContext, completed: usize) -> BatchOutcome {
    match context
        .cancellation
        .cause()
        .unwrap_or(super::CancellationCause::UserStop)
    {
        super::CancellationCause::UserStop => BatchOutcome::cancelled(completed),
        super::CancellationCause::Shutdown => BatchOutcome::interrupted(completed),
    }
}
