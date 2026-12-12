#include "funasr_portable/nano_pipeline.hpp"
#include "funasr_portable/live_m4a_writer.hpp"
#include "funasr_portable/session_lease.hpp"

#include <algorithm>
#include <fstream>
#include <iostream>
#include <mutex>
#include <stdexcept>
#include <utility>

namespace portable {

namespace {

NanoAudioSource parse_audio_source(const std::string& source) {
    if (source == "microphone") return NanoAudioSource::microphone;
    if (source == "system") return NanoAudioSource::system;
    return NanoAudioSource::mono;
}

}  // namespace

struct NanoMeetingPipeline::Impl {
    std::filesystem::path directory;
    NanoSessionStore store;
    SessionLease lease;
    std::unique_ptr<NanoSidecarClient> client;
    std::unique_ptr<LiveM4aWriter> live_m4a;
    mutable std::mutex lifecycle_mutex;
    bool capture_stopped{};
    bool aborted{};
    NanoSidecarClient::EventSink observer;

    Impl(
        std::filesystem::path directory,
        NanoSessionStore store,
        SessionLease lease
    )
        : directory(std::move(directory)),
          store(std::move(store)),
          lease(std::move(lease)) {}

    void handle_event(NanoProtocolMessage event) {
        if (event.type == "audio.ack") {
            const auto end = event.fields.at("endSample").get<std::uint64_t>();
            const auto current = store.snapshot().sidecar_acked_sample;
            if (end >= current) store.update_sidecar_ack(end);
        } else if (event.type == "segment.final") {
            NanoSessionSegment segment;
            segment.sequence = event.fields.at("sequence").get<std::uint64_t>();
            segment.start_sample = event.fields.at("startSample").get<std::uint64_t>();
            segment.end_sample = event.fields.at("endSample").get<std::uint64_t>();
            segment.decoder_start_sample =
                event.fields.at("decoderStartSample").get<std::uint64_t>();
            segment.decoder_end_sample =
                event.fields.at("decoderEndSample").get<std::uint64_t>();
            segment.text = event.fields.at("text").get<std::string>();
            segment.speaker = event.fields.at("speaker").get<std::string>();
            segment.speaker_committed = event.fields.at("speakerCommitted").get<bool>();
            segment.source = parse_audio_source(event.fields.value("source", "mono"));
            store.append_segment(segment);
        } else if (event.type == "progress") {
            const auto state = store.snapshot().state;
            if (state == NanoSessionState::capture_stopped) {
                store.transition_to(NanoSessionState::finalizing);
            }
        } else if (event.type == "drained") {
            store.update_vad_consumed(
                event.fields.at("consumedSample").get<std::uint64_t>()
            );
            store.transition_to(NanoSessionState::completed);
        }
        if (observer) observer(std::move(event));
    }

    void finish_live_m4a_best_effort(std::uint64_t duration) {
        if (!live_m4a) return;
        try {
            live_m4a->finish(duration);
        } catch (const std::exception& error) {
            std::cerr << "warning: live M4A finish failed: " << error.what() << '\n';
            live_m4a->abandon();
        }
        live_m4a.reset();
    }
};

NanoMeetingPipeline::NanoMeetingPipeline(std::unique_ptr<Impl> impl) : impl_(std::move(impl)) {}
NanoMeetingPipeline::~NanoMeetingPipeline() {
    if (impl_ && impl_->client) impl_->client->abort();
}

std::unique_ptr<NanoMeetingPipeline> NanoMeetingPipeline::create(
    const std::filesystem::path& session_directory,
    std::string session_id,
    NanoSessionSource source,
    NanoSidecarClient::TransportFactory transport_factory,
    NanoSidecarClient::EventSink observer
) {
    auto store = NanoSessionStore::create(session_directory, session_id, source);
    auto lease = SessionLease::try_acquire(session_directory);
    if (!lease) {
        throw std::runtime_error("live_session_in_use");
    }
    auto impl = std::make_unique<Impl>(
        session_directory, std::move(store), std::move(*lease)
    );
    auto pipeline = std::unique_ptr<NanoMeetingPipeline>(
        new NanoMeetingPipeline(std::move(impl))
    );
    pipeline->impl_->observer = std::move(observer);
    try {
        pipeline->impl_->live_m4a = LiveM4aWriter::create(
            session_directory, session_id, source
        );
    } catch (const std::exception& error) {
        std::cerr << "warning: live M4A writer unavailable: " << error.what() << '\n';
        pipeline->impl_->live_m4a.reset();
    }
    pipeline->impl_->client = std::make_unique<NanoSidecarClient>(
        std::move(transport_factory),
        session_directory,
        std::move(session_id),
        [state = pipeline->impl_.get()](NanoProtocolMessage event) {
            state->handle_event(std::move(event));
        }
    );
    pipeline->impl_->client->start(0);
    return pipeline;
}

std::unique_ptr<NanoMeetingPipeline> NanoMeetingPipeline::resume(
    const std::filesystem::path& session_directory,
    NanoSidecarClient::TransportFactory transport_factory,
    NanoSidecarClient::EventSink observer,
    NanoResumeMode mode
) {
    if (std::filesystem::exists(session_directory / "capture-engine.json")) {
        throw std::runtime_error("capture_engine_mismatch");
    }
    auto lease = SessionLease::try_acquire(session_directory);
    if (!lease) {
        throw std::runtime_error("live_session_in_use");
    }
    auto store = NanoSessionStore::open(session_directory);
    const auto snapshot = store.snapshot();
    if (snapshot.state == NanoSessionState::aborted ||
        (mode == NanoResumeMode::capture &&
         snapshot.state == NanoSessionState::completed)) {
        throw std::runtime_error("completed or aborted meeting sessions cannot be resumed");
    }
    auto impl = std::make_unique<Impl>(
        session_directory, std::move(store), std::move(*lease)
    );
    auto pipeline = std::unique_ptr<NanoMeetingPipeline>(
        new NanoMeetingPipeline(std::move(impl))
    );
    pipeline->impl_->observer = std::move(observer);
    pipeline->impl_->capture_stopped =
        snapshot.state == NanoSessionState::capture_stopped ||
        snapshot.state == NanoSessionState::finalizing;
    pipeline->impl_->client = std::make_unique<NanoSidecarClient>(
        std::move(transport_factory),
        session_directory,
        snapshot.session_id,
        [state = pipeline->impl_.get()](NanoProtocolMessage event) {
            state->handle_event(std::move(event));
        }
    );
    pipeline->impl_->client->start(snapshot.captured_end_sample);
    if (mode == NanoResumeMode::finalize) {
        if (snapshot.state != NanoSessionState::completed) {
            pipeline->impl_->store.transition_to(NanoSessionState::capture_stopped);
        }
        pipeline->impl_->capture_stopped = true;
        pipeline->impl_->client->stop(snapshot.captured_end_sample);
    } else if (pipeline->impl_->capture_stopped) {
        pipeline->impl_->client->stop(snapshot.captured_end_sample);
    }
    return pipeline;
}

std::unique_ptr<NanoMeetingPipeline> NanoMeetingPipeline::continue_capture(
    const std::filesystem::path& session_directory,
    NanoSidecarClient::TransportFactory transport_factory,
    NanoSidecarClient::EventSink observer
) {
    if (std::filesystem::exists(session_directory / "capture-engine.json")) {
        throw std::runtime_error("capture_engine_mismatch");
    }
    auto lease = SessionLease::try_acquire(session_directory);
    if (!lease) {
        throw std::runtime_error("live_session_in_use");
    }
    const auto inspection = NanoSessionStore::inspect(session_directory);
    if (!inspection.recoverable) {
        throw std::runtime_error(inspection.error_code);
    }
    if (inspection.snapshot.state != NanoSessionState::capturing &&
        inspection.snapshot.state != NanoSessionState::capture_stopped) {
        throw std::runtime_error("live_session_not_resumable");
    }

    auto store = NanoSessionStore::open(session_directory);
    store.transition_to(NanoSessionState::capturing);
    const auto snapshot = store.snapshot();
    auto impl = std::make_unique<Impl>(
        session_directory, std::move(store), std::move(*lease)
    );
    auto pipeline = std::unique_ptr<NanoMeetingPipeline>(
        new NanoMeetingPipeline(std::move(impl))
    );
    pipeline->impl_->observer = std::move(observer);
    pipeline->impl_->client = std::make_unique<NanoSidecarClient>(
        std::move(transport_factory),
        session_directory,
        snapshot.session_id,
        [state = pipeline->impl_.get()](NanoProtocolMessage event) {
            state->handle_event(std::move(event));
        }
    );
    pipeline->impl_->client->start(snapshot.captured_end_sample);
    return pipeline;
}

std::uint64_t NanoMeetingPipeline::append_audio(std::span<const std::int16_t> samples) {
    std::lock_guard lock(impl_->lifecycle_mutex);
    if (impl_->capture_stopped || impl_->aborted) {
        throw std::runtime_error("meeting capture has stopped");
    }
    const auto end = impl_->store.append_pcm(samples);
    if (impl_->live_m4a) {
        try {
            impl_->live_m4a->append_mono(samples);
        } catch (const std::exception& error) {
            std::cerr << "warning: live M4A append failed: " << error.what() << '\n';
            impl_->live_m4a->abandon();
            impl_->live_m4a.reset();
        }
    }
    impl_->client->notify_audio_appended(end);
    return end;
}

std::uint64_t NanoMeetingPipeline::append_conference_audio(
    std::span<const std::int16_t> microphone,
    std::span<const std::int16_t> system
) {
    std::lock_guard lock(impl_->lifecycle_mutex);
    if (impl_->capture_stopped || impl_->aborted) {
        throw std::runtime_error("Nano meeting capture is not active");
    }
    const auto end = impl_->store.append_conference_pcm(microphone, system);
    if (impl_->live_m4a) {
        try {
            impl_->live_m4a->append_conference(microphone, system);
        } catch (const std::exception& error) {
            std::cerr << "warning: live M4A append failed: " << error.what() << '\n';
            impl_->live_m4a->abandon();
            impl_->live_m4a.reset();
        }
    }
    impl_->client->notify_audio_appended(end);
    return end;
}

bool NanoMeetingPipeline::commit_speaker_window(const NanoSpeakerWindowCommit& commit) {
    if (!impl_->store.append_speaker_window(commit)) return false;
    impl_->store.update_speaker_commit_sample(std::max(
        impl_->store.snapshot().speaker_commit_sample,
        commit.committed_through_sample
    ));
    return true;
}

void NanoMeetingPipeline::interrupt_capture() {
    {
        std::lock_guard lock(impl_->lifecycle_mutex);
        if (impl_->capture_stopped || impl_->aborted) return;
        impl_->capture_stopped = true;
        impl_->finish_live_m4a_best_effort(
            impl_->store.snapshot().captured_end_sample
        );
        impl_->store.transition_to(NanoSessionState::capture_stopped);
    }
    impl_->client->abort();
}

void NanoMeetingPipeline::stop_capture() {
    std::lock_guard lock(impl_->lifecycle_mutex);
    if (impl_->capture_stopped || impl_->aborted) return;
    impl_->capture_stopped = true;
    const auto duration = impl_->store.snapshot().captured_end_sample;
    impl_->finish_live_m4a_best_effort(duration);
    impl_->store.transition_to(NanoSessionState::capture_stopped);
    impl_->client->stop(duration);
}

void NanoMeetingPipeline::abort(bool discard_artifacts) {
    {
        std::lock_guard lock(impl_->lifecycle_mutex);
        if (impl_->aborted) return;
        if (impl_->store.snapshot().state == NanoSessionState::completed) return;
        impl_->aborted = true;
        impl_->capture_stopped = true;
        if (impl_->live_m4a) {
            impl_->live_m4a->abandon();
            impl_->live_m4a.reset();
        }
        impl_->store.transition_to(NanoSessionState::aborted);
    }
    impl_->client->abort();
    if (discard_artifacts) {
        std::filesystem::remove_all(impl_->directory);
    }
}

bool NanoMeetingPipeline::wait_until_completed(std::chrono::milliseconds timeout) {
    return impl_->client->wait_until_drained(timeout) &&
           impl_->store.snapshot().state == NanoSessionState::completed;
}

NanoSessionSnapshot NanoMeetingPipeline::snapshot() const { return impl_->store.snapshot(); }

NanoLiveRecoveryResult recover_live_session(
    const std::filesystem::path& session_directory,
    NanoSidecarClient::TransportFactory transport_factory,
    std::chrono::milliseconds timeout,
    NanoSidecarClient::EventSink observer
) {
    auto pipeline = NanoMeetingPipeline::resume(
        session_directory,
        std::move(transport_factory),
        std::move(observer),
        NanoResumeMode::finalize
    );
    if (!pipeline->wait_until_completed(timeout)) {
        throw std::runtime_error("live transcript recovery timed out");
    }
    std::ifstream segments(session_directory / "segments.jsonl");
    std::size_t stable_segment_count = 0;
    for (std::string line; std::getline(segments, line);) {
        if (!line.empty()) ++stable_segment_count;
    }
    return {pipeline->snapshot(), stable_segment_count};
}

}  // namespace portable
