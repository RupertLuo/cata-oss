#include "funasr_portable/capture.hpp"
#include "funasr_portable/conference_timeline.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <stdexcept>
#include <string>
#include <vector>

namespace portable {

namespace {

class DiagnosticCallbackScope {
public:
    explicit DiagnosticCallbackScope(bool& active) : active_(active) {
        active_ = true;
    }

    ~DiagnosticCallbackScope() { active_ = false; }

private:
    bool& active_;
};

void reject_diagnostic_mutation(bool callback_active) {
    if (callback_active) {
        throw std::logic_error(
            "conference capture mutation from diagnostic callback"
        );
    }
}

}  // namespace

CaptureReadState IAudioCapture::read_packet(
    CapturePacket& packet,
    std::chrono::milliseconds timeout
) {
    packet = {};
    return read(packet.samples, timeout);
}

bool IAudioCapture::provides_native_timestamps() const noexcept {
    return false;
}

std::size_t realtime_backend_batch_samples(int sample_rate) {
    if (sample_rate <= 0) {
        throw std::invalid_argument("realtime sample rate must be positive");
    }
    return static_cast<std::size_t>(sample_rate) / 10;  // 100 ms
}

RealtimeAudioBatcher::RealtimeAudioBatcher(std::size_t target_samples)
    : target_samples_(target_samples) {
    if (target_samples_ == 0) {
        throw std::invalid_argument("realtime audio batch size must not be zero");
    }
}

std::vector<std::vector<std::int16_t>> RealtimeAudioBatcher::push(
    std::span<const std::int16_t> samples
) {
    pending_.insert(pending_.end(), samples.begin(), samples.end());
    std::vector<std::vector<std::int16_t>> batches;
    std::size_t consumed = 0;
    while (pending_.size() - consumed >= target_samples_) {
        batches.emplace_back(
            pending_.begin() + static_cast<std::ptrdiff_t>(consumed),
            pending_.begin() + static_cast<std::ptrdiff_t>(consumed + target_samples_)
        );
        consumed += target_samples_;
    }
    if (consumed != 0) {
        pending_.erase(
            pending_.begin(), pending_.begin() + static_cast<std::ptrdiff_t>(consumed)
        );
    }
    return batches;
}

std::optional<std::vector<std::int16_t>> RealtimeAudioBatcher::flush() {
    if (pending_.empty()) return std::nullopt;
    auto tail = std::move(pending_);
    pending_.clear();
    return tail;
}

ConferenceAudioBatcher::ConferenceAudioBatcher(std::size_t target_samples)
    : target_samples_(target_samples) {
    if (target_samples_ == 0) {
        throw std::invalid_argument("conference audio batch size must not be zero");
    }
}

std::optional<ConferenceAudioFrame> ConferenceAudioBatcher::push(
    const ConferenceAudioFrame& frame
) {
    if (frame.microphone.size() != frame.system.size()) {
        throw std::invalid_argument("conference audio tracks must have equal lengths");
    }
    pending_.microphone.insert(
        pending_.microphone.end(), frame.microphone.begin(), frame.microphone.end()
    );
    pending_.system.insert(
        pending_.system.end(), frame.system.begin(), frame.system.end()
    );
    if (pending_.microphone.size() < target_samples_) return std::nullopt;
    return flush();
}

std::optional<ConferenceAudioFrame> ConferenceAudioBatcher::flush() {
    if (pending_.microphone.empty()) return std::nullopt;
    ConferenceAudioFrame result;
    result.microphone = std::move(pending_.microphone);
    result.system = std::move(pending_.system);
    pending_ = {};
    return result;
}

ConferenceCapture::ConferenceCapture(
    std::unique_ptr<IAudioCapture> mic,
    std::unique_ptr<IAudioCapture> system
) : ConferenceCapture(
        std::move(mic), std::move(system), make_bypass_echo_canceller()
    ) {}

ConferenceCapture::ConferenceCapture(
    std::unique_ptr<IAudioCapture> mic,
    std::unique_ptr<IAudioCapture> system,
    std::unique_ptr<IEchoCanceller> echo_canceller,
    std::unique_ptr<IAecDiagnosticSink> diagnostics
) : mic_(std::move(mic)),
    system_(std::move(system)),
    echo_canceller_(std::move(echo_canceller)),
    diagnostics_(std::move(diagnostics)),
    synchronizer_(std::make_unique<ConferenceTimelineSynchronizer>()) {
    if (!mic_ || !system_ || !echo_canceller_) {
        throw std::invalid_argument("conference capture dependencies must not be null");
    }
}

ConferenceCapture::~ConferenceCapture() {
    stop();
}

void ConferenceCapture::start() {
    std::scoped_lock lock(capture_mutex_);
    reject_diagnostic_mutation(diagnostic_callback_active_);
    stop_backends_locked(false);
    synchronizer_ = std::make_unique<ConferenceTimelineSynchronizer>();
    mic_finished_ = false;
    system_finished_ = false;
    failed_ = false;
    diagnostics_finished_.store(false, std::memory_order_release);
    mic_timeout_padding_ = 0;
    system_timeout_padding_ = 0;
    mic_samples_read_ = 0;
    system_samples_read_ = 0;
    mic_has_packet_ = false;
    system_has_packet_ = false;
    mic_pre_origin_staged_packet_.reset();
    system_pre_origin_staged_packet_.reset();
    mic_native_timeline_ = mic_->provides_native_timestamps();
    system_native_timeline_ = system_->provides_native_timestamps();
    output_samples_ = 0;
    near_end_attack_blocks_ = 0;
    near_end_hold_blocks_ = 0;
    capture_error_.clear();
    bool microphone_start_attempted = false;
    bool system_start_attempted = false;
    try {
        echo_canceller_->reset();
        if (diagnostics_) {
            DiagnosticCallbackScope callback(diagnostic_callback_active_);
            diagnostics_->reset();
        }
        microphone_start_attempted = true;
        mic_->start();
        system_start_attempted = true;
        system_->start();
        backends_started_ = true;
    } catch (...) {
        if (system_start_attempted) system_->abort();
        if (microphone_start_attempted) mic_->abort();
        backends_started_ = false;
        if (diagnostics_) {
            DiagnosticCallbackScope callback(diagnostic_callback_active_);
            diagnostics_->abort();
        }
        mic_finished_ = true;
        system_finished_ = true;
        failed_ = true;
        diagnostics_finished_.store(true, std::memory_order_release);
        throw;
    }
}

CaptureReadState ConferenceCapture::read(
    std::vector<std::int16_t>& samples,
    std::chrono::milliseconds timeout
) {
    ConferenceAudioFrame frame;
    const auto state = read_channels(frame, timeout);
    samples = std::move(frame.legacy_mixed);
    return state;
}

CaptureReadState ConferenceCapture::read_channels(
    ConferenceAudioFrame& frame,
    std::chrono::milliseconds timeout
) {
    std::scoped_lock lock(capture_mutex_);
    reject_diagnostic_mutation(diagnostic_callback_active_);
    frame.microphone.clear();
    frame.system.clear();
    frame.legacy_mixed.clear();
    if (failed_) return CaptureReadState::Finished;

    constexpr std::size_t aec_frames = 160;  // 10 ms at 16 kHz
    const auto source_timeout = std::chrono::milliseconds(timeout.count() / 2);
    bool mic_timed_out = false;
    bool system_timed_out = false;
    std::size_t mic_examined_samples = 0;
    std::size_t system_examined_samples = 0;
    bool mic_pre_origin_pull_attempted = false;
    bool system_pre_origin_pull_attempted = false;

    auto terminate_source_error = [&](std::string error) {
        if (capture_error_.empty()) {
            capture_error_ = std::move(error);
        }
        mic_finished_ = true;
        system_finished_ = true;
        synchronizer_->finish_microphone();
        synchronizer_->finish_system();
        stop_backends_locked(true);
    };

    if (!mic_finished_) {
        if (const auto visible_error = mic_->error(); !visible_error.empty()) {
            terminate_source_error(visible_error);
        }
    }
    if (!system_finished_) {
        if (const auto visible_error = system_->error(); !visible_error.empty()) {
            terminate_source_error(visible_error);
        }
    }
    auto aligned = synchronizer_->pop();

    auto pull = [&](IAudioCapture& source, bool microphone,
                    bool& finished, bool& timed_out,
                     bool& has_packet, bool& native_timeline,
                     std::size_t& samples_read, std::size_t& examined_samples,
                     bool& pre_origin_pull_attempted,
                     std::optional<CapturePacket>& pre_origin_staged_packet,
                     bool should_pull,
                     std::chrono::milliseconds read_timeout) {
        if (!should_pull || finished || timed_out) return;

        if (const auto visible_error = source.error(); !visible_error.empty()) {
            terminate_source_error(visible_error);
            return;
        }

        const auto before_pull = synchronizer_->stats();
        if (!before_pull.initialized) {
            pre_origin_pull_attempted = true;
        }
        CapturePacket packet;
        const auto state = source.read_packet(packet, read_timeout);
        if (const auto visible_error = source.error(); !visible_error.empty()) {
            terminate_source_error(visible_error);
            return;
        }
        if (state == CaptureReadState::Data && !packet.samples.empty()) {
            if (native_timeline &&
                (!packet.native_timestamp || !packet.first_sample_time_ns.has_value())) {
                terminate_source_error(std::string("capture_timestamp_missing: ") +
                    (microphone ? "microphone" : "system") +
                    " source omitted its native timestamp");
                return;
            }
            samples_read += packet.samples.size();
            examined_samples += packet.samples.size();
            has_packet = true;
            const auto queued_before_packet = microphone
                ? before_pull.microphone.pre_origin_queued_samples
                : before_pull.system.pre_origin_queued_samples;
            if (!before_pull.initialized &&
                packet.samples.size() >
                    conference_pre_origin_horizon_samples - queued_before_packet) {
                pre_origin_staged_packet = std::move(packet);
                return;
            }
            if (microphone) {
                synchronizer_->push_microphone(std::move(packet));
            } else {
                synchronizer_->push_system(std::move(packet));
            }
            return;
        }
        if (state == CaptureReadState::Finished) {
            const auto source_error = source.error();
            if (!source_error.empty()) {
                terminate_source_error(source_error);
                return;
            }
            finished = true;
            if (microphone) {
                synchronizer_->finish_microphone();
            } else {
                synchronizer_->finish_system();
            }
            return;
        }
        timed_out = true;
    };

    auto flush_pre_origin_staging = [&] {
        auto stats = synchronizer_->stats();
        if (!stats.initialized && mic_pre_origin_staged_packet_.has_value() &&
            (stats.system.pre_origin_queued_samples != 0 ||
             system_pre_origin_staged_packet_.has_value() || system_finished_)) {
            synchronizer_->push_microphone(
                std::move(*mic_pre_origin_staged_packet_)
            );
            mic_pre_origin_staged_packet_.reset();
            stats = synchronizer_->stats();
        }
        if (!stats.initialized && system_pre_origin_staged_packet_.has_value() &&
            (stats.microphone.pre_origin_queued_samples != 0 ||
             mic_pre_origin_staged_packet_.has_value() || mic_finished_)) {
            synchronizer_->push_system(
                std::move(*system_pre_origin_staged_packet_)
            );
            system_pre_origin_staged_packet_.reset();
            stats = synchronizer_->stats();
        }
        if (!stats.initialized) return;
        if (mic_pre_origin_staged_packet_.has_value()) {
            synchronizer_->push_microphone(
                std::move(*mic_pre_origin_staged_packet_)
            );
            mic_pre_origin_staged_packet_.reset();
        }
        if (system_pre_origin_staged_packet_.has_value()) {
            synchronizer_->push_system(
                std::move(*system_pre_origin_staged_packet_)
            );
            system_pre_origin_staged_packet_.reset();
        }
    };

    while (!aligned.has_value()) {
        auto synchronization_stats = synchronizer_->stats();
        const bool can_pull_microphone = !mic_finished_ && !mic_timed_out &&
            ((!synchronization_stats.initialized &&
              !mic_pre_origin_pull_attempted &&
              !mic_pre_origin_staged_packet_.has_value() &&
              synchronization_stats.microphone.pre_origin_queued_samples <
                  conference_pre_origin_horizon_samples) ||
             (synchronization_stats.initialized &&
              synchronization_stats.microphone.queued_samples <
                  static_cast<std::int64_t>(aec_frames) &&
              mic_examined_samples < aec_frames));
        pull(
            *mic_, true, mic_finished_, mic_timed_out,
            mic_has_packet_, mic_native_timeline_,
            mic_samples_read_, mic_examined_samples,
            mic_pre_origin_pull_attempted, mic_pre_origin_staged_packet_,
            can_pull_microphone, source_timeout
        );
        synchronization_stats = synchronizer_->stats();
        const auto system_read_timeout =
            synchronization_stats.microphone.queued_samples >=
                static_cast<std::int64_t>(aec_frames) ||
            (!synchronization_stats.initialized && mic_has_packet_)
            ? std::chrono::milliseconds(0)
            : source_timeout;
        const bool can_pull_system = !system_finished_ && !system_timed_out &&
            ((!synchronization_stats.initialized &&
              !system_pre_origin_pull_attempted &&
              !system_pre_origin_staged_packet_.has_value() &&
              synchronization_stats.system.pre_origin_queued_samples <
                  conference_pre_origin_horizon_samples) ||
             (synchronization_stats.initialized &&
              synchronization_stats.system.queued_samples <
                  static_cast<std::int64_t>(aec_frames) &&
              system_examined_samples < aec_frames));
        pull(
            *system_, false, system_finished_, system_timed_out,
            system_has_packet_, system_native_timeline_,
            system_samples_read_, system_examined_samples,
            system_pre_origin_pull_attempted, system_pre_origin_staged_packet_,
            can_pull_system, system_read_timeout
        );
        flush_pre_origin_staging();

        synchronization_stats = synchronizer_->stats();
        const bool any_queued =
            synchronization_stats.microphone.queued_samples != 0 ||
            synchronization_stats.system.queued_samples != 0 ||
            (!synchronization_stats.initialized &&
             (mic_has_packet_ || system_has_packet_));
        const bool can_pad_microphone = !mic_native_timeline_ &&
            (synchronization_stats.initialized ||
             system_has_packet_);
        if (any_queued && mic_timed_out && can_pad_microphone &&
            synchronization_stats.microphone.queued_samples <
                static_cast<std::int64_t>(aec_frames)) {
            const auto padding = aec_frames - static_cast<std::size_t>(
                std::max<std::int64_t>(
                    0, synchronization_stats.microphone.queued_samples
                )
            );
            mic_timeout_padding_ += padding;
            mic_has_packet_ = true;
            synchronizer_->push_microphone(CapturePacket{
                .samples = std::vector<std::int16_t>(padding, 0),
            });
        }
        synchronization_stats = synchronizer_->stats();
        const bool can_pad_system = !system_native_timeline_ &&
            (synchronization_stats.initialized ||
             mic_has_packet_);
        if (any_queued && system_timed_out && can_pad_system &&
            synchronization_stats.system.queued_samples <
                static_cast<std::int64_t>(aec_frames)) {
            const auto padding = aec_frames - static_cast<std::size_t>(
                std::max<std::int64_t>(
                    0, synchronization_stats.system.queued_samples
                )
            );
            system_timeout_padding_ += padding;
            system_has_packet_ = true;
            synchronizer_->push_system(CapturePacket{
                .samples = std::vector<std::int16_t>(padding, 0),
            });
        }
        flush_pre_origin_staging();

        aligned = synchronizer_->pop();
        if (aligned.has_value()) break;
        synchronization_stats = synchronizer_->stats();
        if (synchronization_stats.drained) {
            finish_diagnostics();
            return CaptureReadState::Finished;
        }

        const bool may_pull_microphone = !mic_finished_ && !mic_timed_out &&
            ((!synchronization_stats.initialized &&
              !mic_pre_origin_pull_attempted &&
              !mic_pre_origin_staged_packet_.has_value() &&
              synchronization_stats.microphone.pre_origin_queued_samples <
                  conference_pre_origin_horizon_samples) ||
             (synchronization_stats.initialized &&
              synchronization_stats.microphone.queued_samples <
                  static_cast<std::int64_t>(aec_frames) &&
              mic_examined_samples < aec_frames));
        const bool may_pull_system = !system_finished_ && !system_timed_out &&
            ((!synchronization_stats.initialized &&
              !system_pre_origin_pull_attempted &&
              !system_pre_origin_staged_packet_.has_value() &&
              synchronization_stats.system.pre_origin_queued_samples <
                  conference_pre_origin_horizon_samples) ||
             (synchronization_stats.initialized &&
              synchronization_stats.system.queued_samples <
                  static_cast<std::int64_t>(aec_frames) &&
              system_examined_samples < aec_frames));
        if (!may_pull_microphone && !may_pull_system) {
            return CaptureReadState::Timeout;
        }
    }

    const bool sequential_fallback = !mic_native_timeline_ &&
        !system_native_timeline_;
    if (sequential_fallback && mic_finished_ && mic_timeout_padding_ == 0 &&
        system_timeout_padding_ > 0 && output_samples_ >= mic_samples_read_) {
        finish_diagnostics();
        return CaptureReadState::Finished;
    }
    if (sequential_fallback && system_finished_ && system_timeout_padding_ == 0 &&
        mic_timeout_padding_ > 0 && output_samples_ >= system_samples_read_) {
        finish_diagnostics();
        return CaptureReadState::Finished;
    }

    const auto out_size = aligned->microphone.size();
    if (out_size != aligned->system.size() || out_size > aec_frames) {
        capture_error_ = "conference synchronization produced an invalid frame";
        failed_ = true;
        stop();
        return CaptureReadState::Finished;
    }
    AecBlock capture_block{};
    AecBlock render_block{};
    std::copy(aligned->microphone.begin(), aligned->microphone.end(),
              capture_block.begin());
    std::copy(aligned->system.begin(), aligned->system.end(), render_block.begin());

    try {
        const auto clean = echo_canceller_->process(render_block, capture_block);
        AecBlock mixed_block{};
        double clean_energy = 0.0;
        double render_energy = 0.0;
        for (std::size_t index = 0; index < out_size; ++index) {
            clean_energy += static_cast<double>(clean[index]) * clean[index];
            render_energy += static_cast<double>(render_block[index]) * render_block[index];
        }
        const auto clean_rms = out_size == 0 ? 0.0 : std::sqrt(clean_energy / out_size);
        const auto render_rms = out_size == 0 ? 0.0 : std::sqrt(render_energy / out_size);
        constexpr double active_render_rms = 200.0;
        constexpr double near_end_rms = 500.0;
        constexpr int attack_blocks = 3;
        constexpr int hold_blocks = 30;
        if (render_rms < active_render_rms) {
            near_end_attack_blocks_ = 0;
            if (clean_rms >= near_end_rms) near_end_hold_blocks_ = hold_blocks;
        } else if (clean_rms >= near_end_rms) {
            near_end_attack_blocks_ = std::min(
                attack_blocks, near_end_attack_blocks_ + 1
            );
            if (clean_rms >= render_rms || near_end_attack_blocks_ == attack_blocks) {
                near_end_hold_blocks_ = hold_blocks;
            }
        } else {
            near_end_attack_blocks_ = 0;
        }
        const bool include_near_end = near_end_hold_blocks_ > 0;
        if (near_end_hold_blocks_ > 0) --near_end_hold_blocks_;
        frame.microphone.resize(out_size);
        frame.system.resize(out_size);
        frame.legacy_mixed.resize(out_size);
        for (std::size_t index = 0; index < out_size; ++index) {
            const auto mixed = static_cast<long>(render_block[index]) +
                (include_near_end ? static_cast<long>(clean[index]) : 0L);
            mixed_block[index] = static_cast<std::int16_t>(
                std::clamp(mixed, -32768L, 32767L)
            );
            frame.microphone[index] = clean[index];
            frame.system[index] = render_block[index];
            frame.legacy_mixed[index] = mixed_block[index];
        }
        if (diagnostics_) {
            DiagnosticCallbackScope callback(diagnostic_callback_active_);
            diagnostics_->record({
                render_block,
                capture_block,
                clean,
                mixed_block,
                out_size,
            });
        }
        output_samples_ += out_size;
    } catch (const std::exception& exception) {
        if (capture_error_.empty()) {
            capture_error_ = exception.what();
            if (capture_error_.find("aec_process_failed") == std::string::npos) {
                capture_error_ = "aec_process_failed: " + capture_error_;
            }
        }
        failed_ = true;
        if (diagnostics_) {
            try {
                finish_diagnostics();
            } catch (...) {
            }
        }
        stop();
        frame.microphone.clear();
        frame.system.clear();
        frame.legacy_mixed.clear();
        return CaptureReadState::Finished;
    }

    return CaptureReadState::Data;
}

void ConferenceCapture::finish_diagnostics() {
    if (diagnostics_ &&
        !diagnostics_finished_.exchange(true, std::memory_order_acq_rel)) {
        const auto synchronization = synchronization_stats_locked();
        DiagnosticCallbackScope callback(diagnostic_callback_active_);
        diagnostics_->finish(echo_canceller_->stats(), synchronization);
    }
}

void ConferenceCapture::stop_backends_locked(bool abort) noexcept {
    if (!backends_started_) return;
    if (abort) {
        mic_->abort();
        system_->abort();
    } else {
        mic_->stop();
        system_->stop();
    }
    backends_started_ = false;
}

void ConferenceCapture::stop() noexcept {
    std::scoped_lock lock(capture_mutex_);
    stop_backends_locked(false);
}

std::string ConferenceCapture::error() const {
    if (!capture_error_.empty()) return capture_error_;
    auto mic_err = mic_->error();
    auto sys_err = system_->error();
    if (!mic_err.empty() && !sys_err.empty()) {
        return mic_err + "; " + sys_err;
    }
    if (!mic_err.empty()) return mic_err;
    return sys_err;
}

EchoCancellerStats ConferenceCapture::aec_stats() const noexcept {
    return echo_canceller_->stats();
}

ConferenceSynchronizationStats ConferenceCapture::synchronization_stats() const {
    std::scoped_lock lock(capture_mutex_);
    return synchronization_stats_locked();
}

ConferenceSynchronizationStats ConferenceCapture::synchronization_stats_locked() const {
    auto synchronization = synchronizer_->stats();
    synchronization.microphone.native_timestamp = mic_native_timeline_;
    synchronization.system.native_timestamp = system_native_timeline_;
    synchronization.microphone.pre_origin_staged_samples =
        mic_pre_origin_staged_packet_.has_value()
        ? mic_pre_origin_staged_packet_->samples.size()
        : 0;
    synchronization.system.pre_origin_staged_samples =
        system_pre_origin_staged_packet_.has_value()
        ? system_pre_origin_staged_packet_->samples.size()
        : 0;
    return synchronization;
}

std::uint64_t ConferenceCapture::dropped_frames() const noexcept {
    return mic_->dropped_frames() + system_->dropped_frames();
}

}  // namespace portable
