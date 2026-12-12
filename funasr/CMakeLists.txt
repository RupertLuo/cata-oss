cmake_minimum_required(VERSION 3.28)
project(funasr_portable VERSION 0.1.0 LANGUAGES CXX)

option(FUNASR_BUILD_NANO_SIDECAR "Build the isolated Fun-ASR-Nano sidecar" OFF)

if(POLICY CMP0174)
    cmake_policy(SET CMP0174 NEW)
endif()

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(WIN32)
    set(VCPKG_APPLOCAL_DEPS ON)
    add_compile_definitions(NOMINMAX WIN32_LEAN_AND_MEAN UNICODE _UNICODE)
    add_compile_options("$<$<CXX_COMPILER_ID:MSVC>:/utf-8>")
else()
    set(CMAKE_OSX_DEPLOYMENT_TARGET "14.0" CACHE STRING "Minimum macOS deployment target")
endif()

find_package(CLI11 CONFIG REQUIRED)
find_package(doctest CONFIG REQUIRED)
find_package(PkgConfig REQUIRED)
pkg_check_modules(FFMPEG REQUIRED libavformat libavcodec libavutil libswresample)
find_package(nlohmann_json CONFIG REQUIRED)
find_package(Threads REQUIRED)
enable_testing()

add_library(funasr_nano_protocol STATIC src/nano/protocol.cpp)
target_include_directories(funasr_nano_protocol PUBLIC include)
target_link_libraries(funasr_nano_protocol PUBLIC nlohmann_json::nlohmann_json)

add_executable(test_pcm_wav
    tests/test_pcm_wav.cpp
    src/atomic_file.cpp
    src/audio/pcm_wav.cpp
)
target_include_directories(test_pcm_wav PRIVATE include)
target_link_libraries(test_pcm_wav PRIVATE doctest::doctest)
add_test(NAME pcm_wav COMMAND test_pcm_wav)

if(FUNASR_BUILD_NANO_SIDECAR)
    if(NOT APPLE AND NOT WIN32)
        message(FATAL_ERROR "The Nano sidecar package supports macOS and Windows only")
    endif()
    add_subdirectory(sidecar/nano)
endif()

if(WIN32)
    find_package(unofficial-webrtc CONFIG REQUIRED)
    add_library(webrtc_apm STATIC
        third_party/webrtc_apm_shim/catalyst_webrtc_aec.cc
    )
    target_include_directories(webrtc_apm PUBLIC third_party/webrtc_apm_shim)
    target_link_libraries(webrtc_apm PRIVATE unofficial::webrtc::webrtc)
elseif(APPLE)
    set(WEBRTC_APM_ROOT "${CMAKE_SOURCE_DIR}/.deps/webrtc-audio-processing")
    execute_process(
        COMMAND "${CMAKE_COMMAND}"
            -DREPO_ROOT=${CMAKE_SOURCE_DIR}
            -DWEBRTC_APM_ROOT=${WEBRTC_APM_ROOT}
            -P "${CMAKE_SOURCE_DIR}/cmake/VerifyWebRtcApm.cmake"
        RESULT_VARIABLE WEBRTC_APM_VERIFY_RESULT
    )
    if(NOT WEBRTC_APM_VERIFY_RESULT EQUAL 0)
        message(FATAL_ERROR "WebRTC APM dependency verification failed")
    endif()
    add_library(webrtc_apm STATIC IMPORTED GLOBAL)
    set_target_properties(webrtc_apm PROPERTIES
        IMPORTED_LOCATION "${WEBRTC_APM_ROOT}/lib/libcatalyst_webrtc_aec.a"
        INTERFACE_INCLUDE_DIRECTORIES "${WEBRTC_APM_ROOT}/include"
    )
endif()

set(SPEAKERLAB_RUNTIME "${CMAKE_SOURCE_DIR}/.deps/3d-speaker/runtime/onnxruntime")
add_library(speakerlab_feature STATIC
    "${SPEAKERLAB_RUNTIME}/feature/feature_basic.cpp"
    "${SPEAKERLAB_RUNTIME}/feature/feature_common.cpp"
    "${SPEAKERLAB_RUNTIME}/feature/feature_functions.cpp"
)
target_include_directories(speakerlab_feature PUBLIC "${SPEAKERLAB_RUNTIME}")
target_link_libraries(speakerlab_feature PUBLIC nlohmann_json::nlohmann_json)
if(WIN32)
    target_compile_definitions(speakerlab_feature PRIVATE _USE_MATH_DEFINES)
endif()

if(WIN32)
    add_library(funasr_runtime SHARED IMPORTED GLOBAL)
    set_target_properties(funasr_runtime PROPERTIES
        IMPORTED_IMPLIB "${CMAKE_SOURCE_DIR}/.deps/install/lib/funasr.lib"
        IMPORTED_LOCATION "${CMAKE_SOURCE_DIR}/.deps/install/bin/funasr.dll"
        INTERFACE_INCLUDE_DIRECTORIES "${CMAKE_SOURCE_DIR}/.deps/install/include"
    )

    add_library(onnxruntime_sdk SHARED IMPORTED GLOBAL)
    set_target_properties(onnxruntime_sdk PROPERTIES
        IMPORTED_IMPLIB "${CMAKE_SOURCE_DIR}/.deps/onnxruntime-win-x64-1.16.1/lib/onnxruntime.lib"
        IMPORTED_LOCATION "${CMAKE_SOURCE_DIR}/.deps/onnxruntime-win-x64-1.16.1/lib/onnxruntime.dll"
        INTERFACE_INCLUDE_DIRECTORIES "${CMAKE_SOURCE_DIR}/.deps/onnxruntime-win-x64-1.16.1/include"
    )
else()
    add_library(funasr_runtime SHARED IMPORTED GLOBAL)
    set_target_properties(funasr_runtime PROPERTIES
        IMPORTED_LOCATION "${CMAKE_SOURCE_DIR}/.deps/install/lib/libfunasr.dylib"
        INTERFACE_INCLUDE_DIRECTORIES "${CMAKE_SOURCE_DIR}/.deps/install/include"
    )

    add_library(onnxruntime_sdk SHARED IMPORTED GLOBAL)
    set_target_properties(onnxruntime_sdk PROPERTIES
        IMPORTED_LOCATION "${CMAKE_SOURCE_DIR}/.deps/onnxruntime-osx-arm64-1.16.1/lib/libonnxruntime.1.16.1.dylib"
        INTERFACE_INCLUDE_DIRECTORIES "${CMAKE_SOURCE_DIR}/.deps/onnxruntime-osx-arm64-1.16.1/include"
    )
endif()

set(FUNASR_PORTABLE_CORE_SOURCES
    src/config.cpp
    src/runtime_paths.cpp
    src/hash.cpp
    src/manifest.cpp
    src/atomic_file.cpp
    src/nano/session_lease.cpp
    src/nano/session_store.cpp
    src/nano/live_commands.cpp
    src/nano/live_artifacts.cpp
    src/nano/sidecar_client.cpp
    src/nano/process_transport.cpp
    src/nano/meeting_pipeline.cpp
    src/cli.cpp
    src/live_capture_support.cpp
    src/audio/ffmpeg_decoder.cpp
    src/audio/prepare_cloud_audio.cpp
    src/audio/m4a_export.cpp
    src/audio/live_m4a_writer.cpp
    src/audio/pcm_wav.cpp
    src/audio/capture_normalizer.cpp
    src/audio/apple_capture_clock.cpp
    src/audio/conference_capture.cpp
    src/audio/conference_timeline.cpp
    src/audio/webrtc_echo_canceller.cpp
    src/audio/aec_diagnostics.cpp
    src/runtime/result_parser.cpp
    src/runtime/funasr_offline.cpp
    src/runtime/funasr_streaming.cpp
    src/transcribe.cpp
    src/report.cpp
    src/speaker/speaker_feature.cpp
    src/speaker/clusterer.cpp
    src/speaker/campplus.cpp
    src/speaker/speaker_labeler.cpp
    src/speaker/speaker_window.cpp
    src/streaming_session.cpp
    src/listen.cpp
    src/benchmark.cpp
    src/serve/protocol.cpp
    src/serve/audio_normalizer.cpp
    src/serve/service.cpp
    src/serve/native_backend.cpp
    src/serve/cloud_capture.cpp
    src/serve/stdio_server.cpp
)

if(WIN32)
    list(APPEND FUNASR_PORTABLE_CORE_SOURCES src/audio/wasapi_capture.cpp)
else()
    list(APPEND FUNASR_PORTABLE_CORE_SOURCES
        src/audio/coreaudio_capture.cpp
        src/audio/apple_capture_format.cpp
        src/audio/sckit_capture.mm
    )
endif()

add_library(funasr_portable_core ${FUNASR_PORTABLE_CORE_SOURCES})
if(APPLE)
    set_source_files_properties(src/audio/sckit_capture.mm PROPERTIES COMPILE_FLAGS "-fobjc-arc")
endif()
target_include_directories(funasr_portable_core PUBLIC include)
target_include_directories(funasr_portable_core PRIVATE ${FFMPEG_INCLUDE_DIRS})
target_link_directories(funasr_portable_core PUBLIC ${FFMPEG_LIBRARY_DIRS})
target_link_libraries(funasr_portable_core
    PUBLIC
        CLI11::CLI11
        nlohmann_json::nlohmann_json
        funasr_runtime
        speakerlab_feature
        onnxruntime_sdk
        funasr_nano_protocol
    PRIVATE
        ${FFMPEG_LIBRARIES}
        webrtc_apm
)

if(WIN32)
    target_link_libraries(funasr_portable_core PUBLIC bcrypt ole32 propsys psapi)
else()
    target_link_libraries(funasr_portable_core PUBLIC
        Threads::Threads
        "-framework CoreAudio"
        "-framework AudioUnit"
        "-framework AudioToolbox"
        "-framework CoreFoundation"
        "-framework ScreenCaptureKit"
        "-framework AVFoundation"
        "-framework CoreMedia"
    )
endif()

if(WIN32)
    add_executable(funasr src/main_windows.cpp)
else()
    add_executable(funasr src/main_macos.cpp)
endif()
target_link_libraries(funasr PRIVATE funasr_portable_core funasr_runtime)
set_target_properties(funasr PROPERTIES OUTPUT_NAME funasr)

if(WIN32)
function(deploy_funasr_dependencies target)
    foreach(runtime_dll IN ITEMS funasr.dll onnxruntime.dll glog.dll yaml-cpp.dll)
        add_custom_command(TARGET ${target} POST_BUILD
            COMMAND ${CMAKE_COMMAND} -E copy_if_different
                "${CMAKE_SOURCE_DIR}/.deps/install/bin/${runtime_dll}"
                "$<TARGET_FILE_DIR:${target}>"
        )
    endforeach()
endfunction()

deploy_funasr_dependencies(funasr)
endif()

add_executable(funasr_portable_tests
    tests/test_config_manifest.cpp
    tests/test_audio.cpp
    tests/test_result_parser.cpp
    tests/test_report.cpp
    tests/test_transcribe.cpp
    tests/test_speaker_feature.cpp
    tests/test_clusterer.cpp
    tests/test_streaming.cpp
    tests/test_listen.cpp
    tests/test_capture_timestamps.cpp
    tests/test_capture_packet_queue.cpp
    tests/test_conference_capture.cpp
    tests/test_conference_timeline.cpp
    tests/test_benchmark.cpp
    tests/test_serve_protocol.cpp
    tests/test_audio_normalizer.cpp
    tests/test_capture_normalizer.cpp
    tests/test_apple_capture_format.cpp
    tests/test_echo_canceller.cpp
    tests/test_aec_diagnostics.cpp
    tests/test_serve_service.cpp
    tests/test_stdio_server.cpp
)
target_link_libraries(funasr_portable_tests
    PRIVATE
        funasr_portable_core
        doctest::doctest
)
add_test(NAME funasr_portable_tests COMMAND funasr_portable_tests)

add_executable(test_m4a_export tests/test_m4a_export.cpp)
target_link_libraries(test_m4a_export
    PRIVATE
        funasr_portable_core
        doctest::doctest
)
add_test(NAME m4a_export COMMAND test_m4a_export)

add_executable(test_live_m4a_writer tests/test_live_m4a_writer.cpp)
target_link_libraries(test_live_m4a_writer PRIVATE funasr_portable_core doctest::doctest)
add_test(NAME live_m4a_writer COMMAND test_live_m4a_writer)

add_executable(test_nano_session tests/test_nano_session.cpp)
target_link_libraries(test_nano_session PRIVATE funasr_portable_core doctest::doctest)
add_test(NAME nano_session COMMAND test_nano_session)

add_executable(session_lease_holder
    tests/fakes/session_lease_holder.cpp
    src/nano/session_lease.cpp
)
target_include_directories(session_lease_holder PRIVATE include)

add_executable(test_session_lease
    tests/test_session_lease.cpp
    src/nano/session_lease.cpp
)
target_include_directories(test_session_lease PRIVATE include)
target_compile_definitions(
    test_session_lease PRIVATE
    FUNASR_SESSION_LEASE_HOLDER="$<TARGET_FILE:session_lease_holder>"
)
add_dependencies(test_session_lease session_lease_holder)
target_link_libraries(test_session_lease PRIVATE doctest::doctest)
add_test(NAME session_lease COMMAND test_session_lease)

add_executable(test_nano_protocol tests/test_nano_protocol.cpp)
target_compile_definitions(test_nano_protocol PRIVATE FUNASR_TEST_SOURCE_DIR="${CMAKE_SOURCE_DIR}")
target_link_libraries(test_nano_protocol PRIVATE funasr_nano_protocol doctest::doctest)
add_test(NAME nano_protocol COMMAND test_nano_protocol)

add_executable(test_nano_pipeline tests/test_nano_pipeline.cpp)
add_executable(fake_nano_sidecar tests/fakes/fake_nano_sidecar.cpp)
target_link_libraries(fake_nano_sidecar PRIVATE funasr_nano_protocol)
target_compile_definitions(
    test_nano_pipeline PRIVATE
    FUNASR_FAKE_NANO_SIDECAR="$<TARGET_FILE:fake_nano_sidecar>"
)
add_dependencies(test_nano_pipeline fake_nano_sidecar)
target_link_libraries(test_nano_pipeline PRIVATE funasr_portable_core doctest::doctest)
add_test(NAME nano_pipeline COMMAND test_nano_pipeline)

add_executable(test_live_recovery tests/test_live_recovery.cpp)
target_link_libraries(test_live_recovery PRIVATE funasr_portable_core doctest::doctest)
add_test(NAME live_recovery COMMAND test_live_recovery)

add_executable(test_live_sealing tests/test_live_sealing.cpp)
target_link_libraries(test_live_sealing PRIVATE funasr_portable_core doctest::doctest)
add_test(NAME live_sealing COMMAND test_live_sealing)

add_executable(test_live_artifacts tests/test_live_artifacts.cpp)
target_link_libraries(test_live_artifacts PRIVATE funasr_portable_core doctest::doctest)
add_test(NAME live_artifacts COMMAND test_live_artifacts)

add_executable(test_live_finish tests/test_live_finish.cpp)
target_link_libraries(test_live_finish PRIVATE funasr_portable_core doctest::doctest)
add_test(NAME live_finish COMMAND test_live_finish)

add_executable(test_speaker_window tests/test_speaker_window.cpp)
target_link_libraries(test_speaker_window PRIVATE funasr_portable_core doctest::doctest)
add_test(NAME speaker_window COMMAND test_speaker_window)

if(APPLE)
    add_executable(funasr_aec3_integration_tests
        tests/test_aec3_integration.cpp
    )
    target_link_libraries(funasr_aec3_integration_tests
        PRIVATE
            funasr_portable_core
            doctest::doctest
    )
    add_test(NAME aec3_integration COMMAND funasr_aec3_integration_tests)
endif()

add_executable(funasr_offline_integration_tests
    tests/test_offline_integration.cpp
)
target_link_libraries(funasr_offline_integration_tests
    PRIVATE
        funasr_portable_core
        doctest::doctest
)
if(WIN32)
    deploy_funasr_dependencies(funasr_offline_integration_tests)
endif()
add_test(NAME offline_integration COMMAND funasr_offline_integration_tests)

add_executable(funasr_campplus_integration_tests
    tests/test_campplus_integration.cpp
)
target_link_libraries(funasr_campplus_integration_tests
    PRIVATE
        funasr_portable_core
        doctest::doctest
)
if(WIN32)
    deploy_funasr_dependencies(funasr_campplus_integration_tests)
endif()
add_test(NAME campplus_integration COMMAND funasr_campplus_integration_tests)

add_executable(funasr_streaming_integration_tests
    tests/test_streaming_integration.cpp
)
target_link_libraries(funasr_streaming_integration_tests
    PRIVATE
        funasr_portable_core
        doctest::doctest
)
if(WIN32)
    deploy_funasr_dependencies(funasr_streaming_integration_tests)
endif()
add_test(NAME streaming_integration COMMAND funasr_streaming_integration_tests)

add_executable(funasr_serve_integration_tests
    tests/test_serve_integration.cpp
    tests/test_native_speaker.cpp
)
add_executable(speaker_nano_sidecar tests/fakes/speaker_nano_sidecar.cpp)
target_link_libraries(speaker_nano_sidecar PRIVATE funasr_nano_protocol)
target_compile_definitions(funasr_serve_integration_tests PRIVATE
    FUNASR_SPEAKER_NANO_SIDECAR="$<TARGET_FILE:speaker_nano_sidecar>"
    FUNASR_TEST_SOURCE_DIR="${CMAKE_SOURCE_DIR}"
)
add_dependencies(funasr_serve_integration_tests speaker_nano_sidecar)
target_link_libraries(funasr_serve_integration_tests
    PRIVATE
        funasr_portable_core
        doctest::doctest
)
if(WIN32)
    deploy_funasr_dependencies(funasr_serve_integration_tests)
endif()
add_test(NAME serve_integration COMMAND funasr_serve_integration_tests)

add_executable(test_cloud_capture tests/test_cloud_capture.cpp)
target_link_libraries(test_cloud_capture PRIVATE funasr_portable_core doctest::doctest)
add_test(NAME cloud_capture COMMAND test_cloud_capture)
