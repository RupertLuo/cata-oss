#ifdef __APPLE__

#include "funasr_portable/capture.hpp"
#include "funasr_portable/apple_capture_clock.hpp"
#include "funasr_portable/apple_capture_format.hpp"
#include "funasr_portable/audio_normalizer.hpp"

#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <AVFoundation/AVFoundation.h>
#import <CoreMedia/CoreMedia.h>
#import <objc/runtime.h>
#include <AudioToolbox/AudioToolbox.h>

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cstddef>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <span>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

// ——— Implementation struct at global scope (needed by ObjC delegate) ———

constexpr int kTargetRate = 16000;
constexpr std::size_t kRingCapacity = kTargetRate * 8;
constexpr std::int64_t kTimestampDiscontinuityToleranceNs = 1'000'000;
static char kSckitCaptureQueueSpecificKey;

std::optional<portable::AppleStreamTime> stream_time(CMTime time) noexcept {
    if (!CMTIME_IS_VALID(time) || !CMTIME_IS_NUMERIC(time) || time.timescale <= 0) {
        return std::nullopt;
    }
    return portable::AppleStreamTime{time.value, time.timescale, time.epoch};
}

bool timestamps_discontinuous(
    std::int64_t expected_ns,
    std::int64_t observed_ns
) noexcept {
    const auto difference = observed_ns >= expected_ns
        ? observed_ns - expected_ns
        : expected_ns - observed_ns;
    return difference > kTimestampDiscontinuityToleranceNs;
}

struct RetainedBlockGuard {
    CMBlockBufferRef value{};
    ~RetainedBlockGuard() {
        if (value) CFRelease(value);
    }
};

struct SckitCaptureImpl {
    mutable std::mutex buffer_mutex;
    std::condition_variable buffer_cv;
    portable::AppleCapturePacketQueue packet_queue{kRingCapacity};
    std::atomic<std::uint64_t> dropped{0};
    std::atomic_bool stop_requested{false};
    portable::AppleCaptureTerminalState terminal_state;
    int input_sample_rate{};
    int input_channels{};
    bool input_planar{};
    std::unique_ptr<portable::StreamingAudioNormalizer> normalizer;
    portable::AppleResampledTimestampTracker timestamp_tracker;
    std::optional<std::int64_t> input_epoch;

    SCStream* stream = nil;

    void finish_with_tail(
        std::vector<std::int16_t> tail,
        std::string message = {}
    ) noexcept {
        stop_requested.store(true, std::memory_order_relaxed);
        terminal_state.preserve(std::move(message));
        portable::AppleCaptureTimestampUpdate timestamp{
            .accepted = tail.empty(),
        };
        if (timestamp_tracker.active()) {
            timestamp = timestamp_tracker.record_flush(tail.size());
        }
        {
            std::lock_guard lock(buffer_mutex);
            try {
                if (!timestamp.accepted ||
                    (!tail.empty() && !timestamp.first_sample_time_ns)) {
                    dropped.fetch_add(
                        static_cast<std::uint64_t>(tail.size()),
                        std::memory_order_relaxed
                    );
                    terminal_state.preserve(
                        "ScreenCaptureKit terminal tail timestamp is invalid"
                    );
                } else if (!tail.empty()) {
                    const auto result = packet_queue.enqueue_native(
                        std::move(tail), *timestamp.first_sample_time_ns
                    );
                    dropped.fetch_add(
                        static_cast<std::uint64_t>(result.dropped_samples),
                        std::memory_order_relaxed
                    );
                    if (!result.accepted) {
                        terminal_state.preserve(
                            "ScreenCaptureKit terminal tail enqueue was rejected"
                        );
                    }
                }
                packet_queue.publish_finished();
            } catch (const std::exception& error) {
                packet_queue.publish_finished();
                terminal_state.preserve(std::string(
                    "ScreenCaptureKit terminal tail enqueue failed: "
                ) + error.what());
            }
        }
        buffer_cv.notify_all();
    }

    void flush_and_publish_terminal(std::string message = {}) noexcept {
        std::vector<std::int16_t> tail;
        if (normalizer) {
            try {
                tail = normalizer->flush();
            } catch (const std::exception& error) {
                if (message.empty()) {
                    message = std::string(
                        "ScreenCaptureKit normalization flush failed: "
                    ) + error.what();
                }
            }
        }
        finish_with_tail(std::move(tail), std::move(message));
    }

    void publish_terminal(std::string message = {}) noexcept {
        finish_with_tail({}, std::move(message));
    }

    void enqueue_packet(
        std::vector<std::int16_t> samples,
        std::int64_t first_sample_time_ns
    ) {
        if (samples.empty()) return;
        std::lock_guard lock(buffer_mutex);
        const auto result = packet_queue.enqueue_native(
            std::move(samples), first_sample_time_ns
        );
        dropped.fetch_add(
            static_cast<std::uint64_t>(result.dropped_samples),
            std::memory_order_relaxed
        );
        if (!result.accepted && !stop_requested.load(std::memory_order_relaxed)) {
            throw std::runtime_error("ScreenCaptureKit packet queue is already finished");
        }
    }

    void append_callback_packet(
        std::vector<std::int16_t> samples,
        const portable::AppleCaptureTimestampPreparation& preparation
    ) {
        const auto timestamp = timestamp_tracker.commit_callback(
            preparation, samples.size()
        );
        if (!timestamp.accepted ||
            (!samples.empty() && !timestamp.first_sample_time_ns)) {
            // SWR has consumed this callback but the tracker has not. Discard
            // both states so terminal handling cannot timestamp that tail from
            // the prior observation.
            normalizer.reset();
            timestamp_tracker.reset();
            input_sample_rate = 0;
            input_channels = 0;
            input_planar = false;
            input_epoch.reset();
            throw std::runtime_error(
                "ScreenCaptureKit resampled output timestamp is invalid"
            );
        }
        if (timestamp.first_sample_time_ns) {
            enqueue_packet(std::move(samples), *timestamp.first_sample_time_ns);
        }
    }

    void append_normalizer_tail(std::vector<std::int16_t> tail) {
        const auto timestamp = timestamp_tracker.record_flush(tail.size());
        if (!timestamp.accepted ||
            (!tail.empty() && !timestamp.first_sample_time_ns)) {
            throw std::runtime_error(
                "ScreenCaptureKit resampler tail timestamp is invalid"
            );
        }
        if (timestamp.first_sample_time_ns) {
            enqueue_packet(std::move(tail), *timestamp.first_sample_time_ns);
        }
    }

    void flush_normalizer_segment() {
        if (normalizer) append_normalizer_tail(normalizer->flush());
    }

    void begin_normalizer_segment(
        int sample_rate,
        int channels,
        bool planar
    ) {
        normalizer = std::make_unique<portable::StreamingAudioNormalizer>(
            sample_rate,
            channels,
            portable::PcmSampleFormat::Float32,
            planar
        );
        if (!timestamp_tracker.begin_segment(sample_rate)) {
            throw std::runtime_error(
                "cannot initialize ScreenCaptureKit resampled timestamp tracker"
            );
        }
        input_sample_rate = sample_rate;
        input_channels = channels;
        input_planar = planar;
    }

    void reset_timing() noexcept {
        timestamp_tracker.reset();
        input_epoch.reset();
    }

    void clear_session() noexcept {
        packet_queue.reset();
        reset_timing();
    }

    ~SckitCaptureImpl() {
        publish_terminal();
        if (stream) {
            [stream stopCaptureWithCompletionHandler:^(NSError* _Nullable) {}];
            stream = nil;
        }
    }
};

@class SckitStreamDelegate;

struct SckitCaptureSession {
    std::mutex lifecycle_mutex;
    portable::AppleCaptureSessionGeneration generation;
    portable::AppleCaptureLifecycleState lifecycle;
    SckitCaptureImpl core;
    SckitStreamDelegate* delegate = nil;
    dispatch_queue_t queue = nil;
};

struct SckitDelegateContext {
    std::weak_ptr<SckitCaptureSession> session;
    std::uint64_t generation{};
    portable::AppleSckitClockSource clock_source{
        portable::AppleSckitClockSource::unavailable
    };
    CMClockRef synchronization_clock{};
    bool clock_source_resolved{};

    ~SckitDelegateContext() {
        if (synchronization_clock) CFRelease(synchronization_clock);
    }
};

void resolve_sckit_clock_source(
    SckitDelegateContext& context,
    SCStream* stream
) noexcept {
    if (context.clock_source_resolved) return;
    context.clock_source_resolved = true;
    if (stream == nil) return;

    // Use a string selector so macOS 14 SDK builds do not require the newer
    // property declaration. Only selector absence selects the documented
    // legacy direct-host PTS interpretation.
    const SEL selector = sel_registerName("synchronizationClock");
    if (![stream respondsToSelector:selector]) {
        context.clock_source =
            portable::AppleSckitClockSource::legacy_direct_host_clock;
        return;
    }

    const IMP implementation = [stream methodForSelector:selector];
    if (implementation == nullptr) return;
    using SynchronizationClockGetter = CMClockRef (*)(id, SEL);
    const auto getter = reinterpret_cast<SynchronizationClockGetter>(
        implementation
    );
    const auto clock = getter(stream, selector);
    if (clock == nullptr) return;

    // The readonly CF property getter returns +0. The generation-specific
    // delegate context retains exactly one association until its destructor.
    CFRetain(clock);
    context.synchronization_clock = clock;
    context.clock_source = portable::AppleSckitClockSource::synchronization_clock;
}

std::optional<std::int64_t> sckit_presentation_time_to_host_ns(
    SckitDelegateContext& context,
    SCStream* stream,
    CMTime presentation_time
) noexcept {
    const auto portable_presentation_time = stream_time(presentation_time);
    if (!portable_presentation_time) return std::nullopt;

    resolve_sckit_clock_source(context, stream);
    std::optional<portable::AppleStreamTime> synchronized_host_time;
    if (context.clock_source ==
            portable::AppleSckitClockSource::synchronization_clock) {
        if (context.synchronization_clock == nullptr) return std::nullopt;
        const auto host_clock = CMClockGetHostTimeClock();
        if (host_clock == nullptr) return std::nullopt;
        const auto host_time = CMSyncConvertTime(
            presentation_time,
            context.synchronization_clock,
            host_clock
        );
        synchronized_host_time = stream_time(host_time);
    }
    return portable::map_sckit_presentation_time_to_host_ns(
        *portable_presentation_time,
        context.clock_source,
        synchronized_host_time
    );
}

void publish_sckit_terminal_on_producer(
    const std::shared_ptr<SckitCaptureSession>& session,
    std::uint64_t generation,
    std::string message
) {
    dispatch_queue_t queue = nil;
    {
        std::lock_guard lifecycle_lock(session->lifecycle_mutex);
        if (!session->generation.is_current(generation)) return;
        if (!session->core.terminal_state.preserve_if_current(
                generation, std::move(message)
            )) {
            return;
        }
        queue = session->queue;
    }

    const auto publish = ^{
        session->generation.run_if_current(generation, [&] {
            if (session->core.stop_requested.load(std::memory_order_relaxed)) return;
            session->core.flush_and_publish_terminal();
        });
    };
    if (queue == nil || portable::apple_capture_queue_matches_session(
            dispatch_get_specific(&kSckitCaptureQueueSpecificKey),
            session.get()
        )) {
        publish();
    } else {
        dispatch_async(queue, publish);
    }
}

// ——— ObjC delegate (global scope) ———

@interface SckitStreamDelegate : NSObject <SCStreamDelegate, SCStreamOutput>
@property (nonatomic, assign) SckitDelegateContext* context;
@property (nonatomic, assign) double srcSampleRate;
@property (nonatomic, assign) int srcChannels;
@end

@implementation SckitStreamDelegate

- (void)dealloc {
    delete _context;
    _context = nullptr;
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    (void)stream;
    auto* context = self.context;
    if (!context) return;
    const auto session = context->session.lock();
    if (!session) return;
    const char* error_text = error
        ? [[error localizedDescription] UTF8String]
        : nullptr;
    const auto description = error_text
        ? std::string(error_text)
        : "unknown ScreenCaptureKit error";
    publish_sckit_terminal_on_producer(
        session,
        context->generation,
        std::string("ScreenCaptureKit stream stopped: ") + description
    );
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
         ofType:(SCStreamOutputType)type {
    if (type != SCStreamOutputTypeAudio) return;
    auto* context = self.context;
    if (!context) return;
    const auto session = context->session.lock();
    if (!session) return;

    session->generation.run_if_current(context->generation, [&] {
        auto* impl = &session->core;
        if (impl->stop_requested.load(std::memory_order_relaxed)) return;

        CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sampleBuffer);
        const AudioStreamBasicDescription* asbd =
            CMAudioFormatDescriptionGetStreamBasicDescription(fmt);
        if (!asbd) return;

        try {
        const auto geometry = portable::validate_screen_capture_format(*asbd);
        const auto sample_count = CMSampleBufferGetNumSamples(sampleBuffer);
        if (sample_count == 0) return;
        if (sample_count < 0 ||
            sample_count > static_cast<CMItemCount>(std::numeric_limits<int>::max())) {
            throw std::runtime_error("invalid ScreenCaptureKit audio frame count");
        }
        const auto frames = static_cast<std::size_t>(sample_count);
        const auto pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);
        const auto input_time = stream_time(pts);
        if (!input_time) {
            throw std::runtime_error("invalid ScreenCaptureKit audio PTS");
        }
        const auto mapped_input_time = sckit_presentation_time_to_host_ns(
            *context, stream, pts
        );
        if (!mapped_input_time) {
            throw std::runtime_error(
                "cannot convert ScreenCaptureKit audio PTS to the Core Media host clock"
            );
        }
        const auto next_pts = CMTimeAdd(
            pts,
            CMTimeMake(static_cast<std::int64_t>(frames), geometry.sample_rate)
        );
        const auto next_input_time = stream_time(next_pts);
        if (!next_input_time) {
            throw std::runtime_error("invalid ScreenCaptureKit audio PTS duration");
        }
        const auto mapped_next_input_time = sckit_presentation_time_to_host_ns(
            *context, stream, next_pts
        );
        if (!mapped_next_input_time) {
            throw std::runtime_error(
                "cannot convert ScreenCaptureKit audio PTS duration to the Core Media host clock"
            );
        }
        if (*mapped_next_input_time <= *mapped_input_time) {
            throw std::runtime_error(
                "ScreenCaptureKit mapped audio PTS duration is nonpositive"
            );
        }

        size_t list_size{};
        auto status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer, &list_size, nullptr, 0, nullptr, nullptr,
            kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment, nullptr
        );
        if (status != noErr && list_size == 0) {
            throw std::runtime_error(
                "cannot query ScreenCaptureKit AudioBufferList size: " +
                std::to_string(status)
            );
        }
        std::vector<std::byte> list_storage(list_size);
        auto* list = reinterpret_cast<AudioBufferList*>(list_storage.data());
        RetainedBlockGuard retained_block;
        status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer, &list_size, list, list_storage.size(), nullptr, nullptr,
            kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
            &retained_block.value
        );
        if (status != noErr) {
            throw std::runtime_error(
                "cannot read ScreenCaptureKit AudioBufferList: " +
                std::to_string(status)
            );
        }

        const bool format_changed = !impl->normalizer ||
            impl->input_sample_rate != geometry.sample_rate ||
            impl->input_channels != geometry.channels ||
            impl->input_planar != geometry.planar;
        const bool epoch_changed = impl->timestamp_tracker.active() &&
            impl->input_epoch && *impl->input_epoch != input_time->epoch;
        const auto expected_next_input_time =
            impl->timestamp_tracker.expected_next_input_time_ns();

        if (format_changed || epoch_changed) {
            if (impl->normalizer) {
                impl->flush_normalizer_segment();
            }
            impl->begin_normalizer_segment(
                geometry.sample_rate, geometry.channels, geometry.planar
            );
            impl->input_epoch = input_time->epoch;
        } else if (!impl->timestamp_tracker.active()) {
            if (!impl->timestamp_tracker.begin_segment(geometry.sample_rate)) {
                throw std::runtime_error(
                    "cannot anchor ScreenCaptureKit resampled timestamps"
                );
            }
            impl->input_epoch = input_time->epoch;
        } else if (expected_next_input_time &&
                   timestamps_discontinuous(
                       *expected_next_input_time,
                       *mapped_input_time
                   )) {
            impl->flush_normalizer_segment();
            impl->begin_normalizer_segment(
                geometry.sample_rate, geometry.channels, geometry.planar
            );
        }

        auto timestamp_preparation = impl->timestamp_tracker.prepare_callback(
            *mapped_input_time,
            *mapped_next_input_time,
            frames
        );
        if (!timestamp_preparation.accepted &&
            timestamp_preparation.discontinuity) {
            impl->flush_normalizer_segment();
            impl->begin_normalizer_segment(
                geometry.sample_rate, geometry.channels, geometry.planar
            );
            timestamp_preparation = impl->timestamp_tracker.prepare_callback(
                *mapped_input_time,
                *mapped_next_input_time,
                frames
            );
        }
        if (!timestamp_preparation.accepted) {
            throw std::runtime_error(
                "cannot prepare ScreenCaptureKit resampled output timestamp"
            );
        }

        std::vector<std::int16_t> normalized;
        if (geometry.planar) {
            if (list->mNumberBuffers != static_cast<UInt32>(geometry.channels)) {
                throw std::runtime_error("planar ScreenCaptureKit buffer count mismatch");
            }
            std::vector<std::span<const float>> planes;
            planes.reserve(list->mNumberBuffers);
            for (UInt32 index = 0; index < list->mNumberBuffers; ++index) {
                const auto& buffer = list->mBuffers[index];
                if (buffer.mNumberChannels != 1 || buffer.mData == nullptr ||
                    buffer.mDataByteSize < frames * sizeof(float)) {
                    throw std::runtime_error("invalid planar ScreenCaptureKit audio buffer");
                }
                planes.emplace_back(static_cast<const float*>(buffer.mData), frames);
            }
            normalized = impl->normalizer->push_planar_f32(planes);
        } else {
            if (list->mNumberBuffers != 1 || list->mBuffers[0].mData == nullptr ||
                list->mBuffers[0].mNumberChannels != static_cast<UInt32>(geometry.channels) ||
                list->mBuffers[0].mDataByteSize <
                    frames * static_cast<std::size_t>(geometry.channels) * sizeof(float)) {
                throw std::runtime_error("invalid interleaved ScreenCaptureKit audio buffer");
            }
            normalized = impl->normalizer->push_interleaved_f32(
                std::span<const float>(
                    static_cast<const float*>(list->mBuffers[0].mData),
                    frames * static_cast<std::size_t>(geometry.channels)
                )
            );
        }
        impl->append_callback_packet(
            std::move(normalized),
            timestamp_preparation
        );
        impl->buffer_cv.notify_one();
        } catch (const std::exception& error) {
            impl->flush_and_publish_terminal(
                std::string("ScreenCaptureKit audio normalization failed: ") + error.what()
            );
        }
    });
}

@end

// ——— C++ wrapper (back in namespace) ———

namespace portable {

struct SckitCapture::Impl {
    std::shared_ptr<SckitCaptureSession> session =
        std::make_shared<SckitCaptureSession>();
};

SckitCapture::SckitCapture(std::string device_id)
    : impl_(std::make_unique<Impl>()) {
    (void)device_id;
}

SckitCapture::~SckitCapture() { stop(); }

void SckitCapture::start() {
    const auto session = impl_->session;
    std::uint64_t generation{};
    {
        std::lock_guard lifecycle_lock(session->lifecycle_mutex);
        const auto started_generation = session->lifecycle.begin_start([&] {
            return session->generation.begin();
        });
        if (!started_generation) return;
        generation = *started_generation;
        session->core.terminal_state.begin(generation);

        {
            std::lock_guard buffer_lock(session->core.buffer_mutex);
            session->core.clear_session();
        }
        session->core.dropped.store(0, std::memory_order_relaxed);
        session->core.normalizer.reset();
        session->core.input_sample_rate = 0;
        session->core.input_channels = 0;
        session->core.input_planar = false;
        session->core.stop_requested.store(false, std::memory_order_relaxed);
        session->queue = dispatch_queue_create(
            "com.catalyst.sckit.audio", DISPATCH_QUEUE_SERIAL
        );
        dispatch_queue_set_specific(
            session->queue,
            &kSckitCaptureQueueSpecificKey,
            session.get(),
            nullptr
        );

        session->delegate = [[SckitStreamDelegate alloc] init];
        session->delegate.context = new SckitDelegateContext{
            .session = session,
            .generation = generation,
        };
    }

    [SCShareableContent getShareableContentWithCompletionHandler:^(
        SCShareableContent* _Nullable content, NSError* _Nullable error
    ) {
        std::lock_guard lifecycle_lock(session->lifecycle_mutex);
        if (!session->generation.is_current(generation) ||
            session->core.stop_requested.load(std::memory_order_relaxed)) {
            return;
        }
        if (error || !content || content.displays.count == 0) {
            const auto message = error
                ? std::string("SCShareableContent: ") + [[error localizedDescription] UTF8String]
                : "No displays available for audio capture";
            session->core.publish_terminal(message);
            fprintf(stderr, "[sckit] ScreenCaptureKit error: %s\n",
                message.c_str());
            fprintf(stderr, "[sckit] Please grant Screen Recording permission in:\n");
            fprintf(stderr, "[sckit]   System Settings → Privacy & Security → Screen Recording\n");
            return;
        }

        SCDisplay* display = content.displays.firstObject;
        SCContentFilter* filter = [[SCContentFilter alloc] initWithDisplay:display
                                                         excludingWindows:@[]];

        SCStreamConfiguration* config = [[SCStreamConfiguration alloc] init];
        config.capturesAudio = YES;
        config.showsCursor = NO;
        // Use minimum valid resolution for display capture (audio-only, video discarded)
        config.width = 320;
        config.height = 240;
        config.pixelFormat = kCVPixelFormatType_32BGRA;
        config.minimumFrameInterval = CMTimeMake(1, 1);  // 1 fps

        NSError* streamError = nil;
        session->core.stream = [[SCStream alloc] initWithFilter:filter
                                                  configuration:config
                                                       delegate:session->delegate];

        [session->core.stream addStreamOutput:session->delegate
                                         type:SCStreamOutputTypeAudio
                           sampleHandlerQueue:session->queue
                                        error:&streamError];

        if (streamError) {
            session->core.publish_terminal(
                std::string("addStreamOutput: ") +
                [[streamError localizedDescription] UTF8String]
            );
            return;
        }

        [session->core.stream startCaptureWithCompletionHandler:^(NSError* _Nullable e) {
            if (e) {
                const auto message = std::string("startCapture: ") +
                    [[e localizedDescription] UTF8String] +
                    " (domain=" + std::string([[e domain] UTF8String]) +
                    " code=" + std::to_string([e code]) + ")";
                publish_sckit_terminal_on_producer(
                    session, generation, message
                );
                fprintf(stderr, "[sckit] startCapture failed: %s\n",
                    message.c_str());
            } else {
                session->generation.run_if_current(generation, [&] {
                    fprintf(stderr, "[sckit] ScreenCaptureKit started successfully\n");
                });
            }
        }];
    }];
}

CaptureReadState SckitCapture::read(
    std::vector<std::int16_t>& samples,
    std::chrono::milliseconds timeout
) {
    CapturePacket packet;
    const auto state = read_packet(packet, timeout);
    samples = std::move(packet.samples);
    return state;
}

CaptureReadState SckitCapture::read_packet(
    CapturePacket& packet,
    std::chrono::milliseconds timeout
) {
    packet = {};
    auto& core = impl_->session->core;
    std::unique_lock lock(core.buffer_mutex);

    if (!core.packet_queue.has_packets() && !core.packet_queue.finished()) {
        core.buffer_cv.wait_for(lock, timeout, [&] {
            return core.packet_queue.has_packets() || core.packet_queue.finished();
        });
    }

    if (auto next = core.packet_queue.pop()) {
        packet = std::move(*next);
        return CaptureReadState::Data;
    }

    return core.packet_queue.finished()
        ? CaptureReadState::Finished
        : CaptureReadState::Timeout;
}

bool SckitCapture::provides_native_timestamps() const noexcept {
    return true;
}

void SckitCapture::stop() noexcept {
    const auto session = impl_->session;
    std::unique_lock lifecycle_lock(session->lifecycle_mutex);
    auto& core = session->core;
    const auto stop_owner = session->lifecycle.claim_stop();
    if (!stop_owner) {
        if (session->lifecycle.idle()) core.publish_terminal();
        return;
    }
    const auto active_generation = *stop_owner;
    core.stop_requested.store(true, std::memory_order_relaxed);
    SCStream* stream = core.stream;
    dispatch_queue_t producer_queue = session->queue;

    portable::drain_apple_capture_producer_without_lifecycle_lock(
        lifecycle_lock,
        [&] {
            if (stream) {
                [stream stopCaptureWithCompletionHandler:^(NSError* _Nullable) {}];
            }
            if (producer_queue) {
                const auto flush_tail = ^{
                    core.flush_and_publish_terminal();
                };
                if (portable::apple_capture_queue_matches_session(
                        dispatch_get_specific(&kSckitCaptureQueueSpecificKey),
                        session.get()
                    )) {
                    flush_tail();
                } else {
                    dispatch_sync(producer_queue, flush_tail);
                }
            } else {
                core.publish_terminal();
            }
        }
    );
    session->lifecycle.complete_stop_if_owner(active_generation, [&] {
        session->generation.invalidate();
        core.terminal_state.invalidate(active_generation);
        core.reset_timing();
        core.stream = nil;
        session->delegate = nil;
        session->queue = nil;
    });
}

std::string SckitCapture::error() const {
    return impl_->session->core.terminal_state.error();
}

std::uint64_t SckitCapture::dropped_frames() const noexcept {
    return impl_->session->core.dropped.load(std::memory_order_relaxed);
}

}  // namespace portable

#endif  // __APPLE__
