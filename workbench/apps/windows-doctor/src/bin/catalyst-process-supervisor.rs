fn main() {
    let arguments = std::env::args_os().collect::<Vec<_>>();
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        catalyst_windows_doctor::run_process_supervisor(arguments)
    }));
    match outcome {
        Ok(Ok(exit_code)) => std::process::exit(exit_code),
        Ok(Err(error)) => fail(error.to_string()),
        Err(_) => fail("unexpected process supervisor panic"),
    }
}

fn fail(message: impl std::fmt::Display) -> ! {
    eprintln!("catalyst-process-supervisor: {message}");
    std::process::exit(catalyst_windows_doctor::PROCESS_SUPERVISOR_UNKNOWN_FAILURE_EXIT_CODE)
}
