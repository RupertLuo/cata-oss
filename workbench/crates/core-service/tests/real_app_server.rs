use std::path::PathBuf;

#[tokio::test]
#[ignore = "requires CATALYST_APP_SERVER_BIN"]
async fn doctor_reaches_the_real_pinned_runtime() {
    let executable = PathBuf::from(std::env::var_os("CATALYST_APP_SERVER_BIN").unwrap());
    let report = catalyst_core_service::run_doctor(executable).await.unwrap();
    assert_eq!(report.protocol_version(), 36);
}
