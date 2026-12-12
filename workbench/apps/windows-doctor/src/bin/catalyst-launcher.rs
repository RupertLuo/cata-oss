#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    use catalyst_windows_doctor::{LaunchOutcome, LaunchSupervisor, windows::WindowsPlatform};

    let arguments = std::env::args().skip(1).collect::<Vec<_>>();
    if arguments.as_slice() == ["--repair-electron-ffmpeg"] {
        return match catalyst_windows_doctor::windows::run_elevated_repair_child() {
            Ok(()) => std::process::ExitCode::SUCCESS,
            Err(_) => std::process::ExitCode::FAILURE,
        };
    }
    #[cfg(feature = "startup-fault-injection")]
    if test_build_enabled() {
        match arguments.as_slice() {
            [command, fault] if command == "--launcher-fault-child" => {
                return run_launcher_fault_child(fault);
            }
            _ => {}
        }
    }
    if arguments.as_slice() == ["--launcher-smoke-child"] {
        return run_launcher_smoke_child();
    }
    let Some(request) = launch_request(&arguments) else {
        return std::process::ExitCode::FAILURE;
    };
    let mut supervisor = LaunchSupervisor::new(WindowsPlatform::new());
    match supervisor.run(request) {
        Ok(outcome) => {
            #[cfg(feature = "startup-fault-injection")]
            if test_build_enabled() {
                let _ = catalyst_windows_doctor::windows::write_startup_test_result(&outcome);
            }
            match outcome {
                LaunchOutcome::Started => std::process::ExitCode::SUCCESS,
                LaunchOutcome::StartupFailed { .. } => std::process::ExitCode::FAILURE,
            }
        }
        Err(_) => {
            catalyst_windows_doctor::windows::show_launcher_failure();
            std::process::ExitCode::FAILURE
        }
    }
}

#[cfg(all(windows, feature = "startup-fault-injection"))]
fn run_launcher_fault_child(fault: &str) -> std::process::ExitCode {
    match catalyst_windows_doctor::windows::run_launcher_fault_child(fault) {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(_) => std::process::ExitCode::FAILURE,
    }
}

#[cfg(windows)]
fn run_launcher_smoke_child() -> std::process::ExitCode {
    match catalyst_windows_doctor::windows::run_launcher_smoke_child() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(_) => std::process::ExitCode::FAILURE,
    }
}

#[cfg(windows)]
#[cfg(feature = "startup-fault-injection")]
fn launch_request(arguments: &[String]) -> Option<catalyst_windows_doctor::LaunchRequest> {
    use catalyst_windows_doctor::{LaunchRequest, TestFault};

    if test_build_enabled() {
        if let Ok(value) = std::env::var("CATALYST_TEST_FAULT") {
            if !arguments.is_empty() {
                return None;
            }
            return TestFault::parse(&value).map(LaunchRequest::fault);
        }
    } else {
        strip_test_environment();
    }
    match arguments {
        [] => Some(LaunchRequest::normal()),
        [argument] if argument == "--updated" => Some(LaunchRequest::updated()),
        [argument] if argument == "--smoke" => Some(LaunchRequest::smoke()),
        _ => None,
    }
}

#[cfg(windows)]
#[cfg(not(feature = "startup-fault-injection"))]
fn launch_request(arguments: &[String]) -> Option<catalyst_windows_doctor::LaunchRequest> {
    use catalyst_windows_doctor::LaunchRequest;

    strip_test_environment();
    match arguments {
        [] => Some(LaunchRequest::normal()),
        [argument] if argument == "--updated" => Some(LaunchRequest::updated()),
        [argument] if argument == "--smoke" => Some(LaunchRequest::smoke()),
        _ => None,
    }
}

#[cfg(windows)]
#[cfg(feature = "startup-fault-injection")]
fn test_build_enabled() -> bool {
    std::env::var("CATALYST_TEST_BUILD").as_deref() == Ok("1")
}

#[cfg(windows)]
fn strip_test_environment() {
    // SAFETY: this runs before the launcher creates any threads.
    unsafe {
        std::env::remove_var("CATALYST_TEST_BUILD");
        std::env::remove_var("CATALYST_TEST_FAULT");
        std::env::remove_var("CATALYST_TEST_RESULT_ID");
    }
}

#[cfg(not(windows))]
fn main() -> std::process::ExitCode {
    std::process::ExitCode::FAILURE
}
