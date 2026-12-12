use std::time::Duration;

use tokio::process::Command;

use crate::ClientError;

pub(super) fn configure_process_group(
    command: &mut Command,
    host_process_group: bool,
) -> Result<(), ClientError> {
    use std::os::unix::process::CommandExt;

    let group = if host_process_group {
        i32::try_from(std::process::id()).map_err(|_| ClientError::Spawn)?
    } else {
        0
    };
    command.as_std_mut().process_group(group);
    Ok(())
}

pub(super) async fn stop_and_prove_process_tree(root_pid: u32) -> Result<(), ClientError> {
    if !process_group_exists(root_pid).await? {
        return Ok(());
    }
    let tree_stopped = force_stop_process_tree(root_pid).await;
    let containment_absent = wait_for_process_group_exit(root_pid).await;
    match containment_absent {
        Ok(()) => Ok(()),
        Err(error) => tree_stopped.and(Err(error)),
    }
}

async fn force_stop_process_tree(root_pid: u32) -> Result<(), ClientError> {
    let status = Command::new("kill")
        .arg("-KILL")
        .arg(format!("-{root_pid}"))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .await
        .map_err(|_| ClientError::Closed)?;
    status.success().then_some(()).ok_or(ClientError::Closed)
}

async fn process_group_exists(root_pid: u32) -> Result<bool, ClientError> {
    let status = Command::new("kill")
        .arg("-0")
        .arg(format!("-{root_pid}"))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .await
        .map_err(|_| ClientError::Closed)?;
    Ok(status.success())
}

async fn wait_for_process_group_exit(root_pid: u32) -> Result<(), ClientError> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    loop {
        if !process_group_exists(root_pid).await? {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(ClientError::Closed);
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

pub(super) fn force_stop_process_tree_sync(root_pid: u32) {
    let _ = std::process::Command::new("kill")
        .arg("-KILL")
        .arg(format!("-{root_pid}"))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
}
