#pragma once

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct catalyst_webrtc_aec catalyst_webrtc_aec;

catalyst_webrtc_aec* catalyst_webrtc_aec_create(
    int sample_rate_hz,
    int delay_ms
);

int catalyst_webrtc_aec_process(
    catalyst_webrtc_aec* instance,
    const int16_t* render,
    const int16_t* capture,
    size_t frames,
    int16_t* clean_capture
);

const char* catalyst_webrtc_aec_last_error(
    const catalyst_webrtc_aec* instance
);

void catalyst_webrtc_aec_destroy(catalyst_webrtc_aec* instance);

#ifdef __cplusplus
}
#endif
