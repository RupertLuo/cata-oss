set(SHERPA_NANO_ROOT "${CMAKE_SOURCE_DIR}/.deps/sherpa-nano" CACHE PATH
    "Staged sherpa-onnx Nano SDK root")
set(SHERPA_NANO_PACKAGE "${SHERPA_NANO_ROOT}/sdk/sherpa_onnx")
set(SHERPA_NANO_INCLUDE "${SHERPA_NANO_PACKAGE}/include")
set(SHERPA_NANO_LIB "${SHERPA_NANO_PACKAGE}/lib")

if(WIN32)
    set(SHERPA_NANO_C_API "${SHERPA_NANO_LIB}/sherpa-onnx-c-api.dll")
    set(SHERPA_NANO_IMPORT "${SHERPA_NANO_LIB}/sherpa-onnx-c-api.lib")
    set(SHERPA_NANO_ONNX "${SHERPA_NANO_LIB}/onnxruntime.dll")
else()
    set(SHERPA_NANO_C_API "${SHERPA_NANO_LIB}/libsherpa-onnx-c-api.dylib")
    set(SHERPA_NANO_ONNX "${SHERPA_NANO_LIB}/libonnxruntime.1.27.0.dylib")
endif()

set(SHERPA_NANO_REQUIRED
    "${SHERPA_NANO_INCLUDE}/sherpa-onnx/c-api/c-api.h"
    "${SHERPA_NANO_C_API}"
    "${SHERPA_NANO_ONNX}"
)
if(WIN32)
    list(APPEND SHERPA_NANO_REQUIRED "${SHERPA_NANO_IMPORT}")
endif()
foreach(required_path IN LISTS SHERPA_NANO_REQUIRED)
    if(NOT EXISTS "${required_path}")
        message(FATAL_ERROR
            "Missing staged Nano dependency: ${required_path}. "
            "Run the platform-specific bootstrap-sherpa-nano script first.")
    endif()
endforeach()

add_library(sherpa-onnx-c-api SHARED IMPORTED GLOBAL)
set_target_properties(sherpa-onnx-c-api PROPERTIES
    IMPORTED_LOCATION "${SHERPA_NANO_C_API}"
    INTERFACE_INCLUDE_DIRECTORIES "${SHERPA_NANO_INCLUDE}"
)
if(WIN32)
    set_target_properties(sherpa-onnx-c-api PROPERTIES
        IMPORTED_IMPLIB "${SHERPA_NANO_IMPORT}"
    )
endif()

add_executable(funasr-nano-sidecar
    main.cpp
    protocol.cpp
    vad_segmenter.cpp
    nano_recognizer.cpp
    session_worker.cpp
)
target_link_libraries(funasr-nano-sidecar PRIVATE sherpa-onnx-c-api funasr_nano_protocol)
set_target_properties(funasr-nano-sidecar PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/sidecar/nano"
)
if(APPLE)
    set_target_properties(funasr-nano-sidecar PROPERTIES
        BUILD_RPATH "@loader_path/lib/nano;${SHERPA_NANO_LIB}"
        INSTALL_RPATH "@loader_path/lib/nano"
    )
endif()

add_executable(nano_sidecar_protocol_test tests/test_protocol.cpp protocol.cpp)
target_include_directories(nano_sidecar_protocol_test PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}")
target_compile_definitions(
    nano_sidecar_protocol_test PRIVATE FUNASR_TEST_SOURCE_DIR="${CMAKE_SOURCE_DIR}"
)
target_link_libraries(nano_sidecar_protocol_test PRIVATE funasr_nano_protocol doctest::doctest)
add_test(NAME nano_sidecar_protocol COMMAND nano_sidecar_protocol_test)

add_executable(nano_vad_test tests/test_vad_segmenter.cpp vad_segmenter.cpp)
target_include_directories(nano_vad_test PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}")
target_link_libraries(nano_vad_test PRIVATE sherpa-onnx-c-api doctest::doctest)
add_test(NAME nano_vad COMMAND nano_vad_test)

add_executable(
    nano_session_worker_test
    tests/test_session_worker.cpp
    session_worker.cpp
    vad_segmenter.cpp
    nano_recognizer.cpp
)
target_include_directories(nano_session_worker_test PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}")
target_link_libraries(
    nano_session_worker_test PRIVATE
    sherpa-onnx-c-api
    funasr_nano_protocol
    doctest::doctest
)
add_test(NAME nano_session_worker COMMAND nano_session_worker_test)
