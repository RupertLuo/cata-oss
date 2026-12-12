#include "session_worker.hpp"

#include <algorithm>
#include <condition_variable>
#include <cctype>
#include <cmath>
#include <deque>
#include <fstream>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#ifdef _WIN32
#include <Windows.h>
#else
#include <fcntl.h>
#include <unistd.h>
#endif

namespace nano_sidecar {
namespace {

constexpr float kMinimumDecodablePeak = 8.0F / 32768.0F;

bool has_decodable_signal(std::span<const float> samples) {
    return std::any_of(samples.begin(), samples.end(), [](float sample) {
        return std::abs(sample) > kMinimumDecodablePeak;
    });
}

struct DecodeJob {
    std::uint64_t sequence{};
    DecodeRange range;
    std::size_t source_index{};
};

std::vector<float> read_pcm(
    const std::filesystem::path& path,
    std::uint64_t start,
    std::uint64_t end
) {
    if (end < start) throw std::runtime_error("PCM read range cannot decrease");
    const auto samples = end - start;
    std::ifstream input(path, std::ios::binary);
    if (!input) throw std::runtime_error("cannot open durable session audio");
    input.seekg(static_cast<std::streamoff>(start * 2));
    std::vector<unsigned char> bytes(samples * 2);
    input.read(reinterpret_cast<char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
    if (input.gcount() != static_cast<std::streamsize>(bytes.size())) {
        throw std::runtime_error("announced audio range is not durable");
    }
    std::vector<float> result(samples);
    for (std::size_t index = 0; index < result.size(); ++index) {
        const auto raw = static_cast<std::uint16_t>(bytes[index * 2]) |
                         (static_cast<std::uint16_t>(bytes[index * 2 + 1]) << 8U);
        result[index] = static_cast<float>(static_cast<std::int16_t>(raw)) / 32768.0F;
    }
    return result;
}

std::string normalize_whitespace(const std::string& input) {
    std::string result;
    bool pending_space = false;
    for (const auto character : input) {
        if (std::isspace(static_cast<unsigned char>(character))) {
            pending_space = !result.empty();
        } else {
            if (pending_space) result.push_back(' ');
            result.push_back(character);
            pending_space = false;
        }
    }
    return result;
}

void durable_flush(const std::filesystem::path& path) {
#ifdef _WIN32
    const auto handle = CreateFileW(
        path.c_str(), GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
        OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr
    );
    if (handle == INVALID_HANDLE_VALUE) throw std::runtime_error("cannot open sidecar checkpoint");
    const auto ok = FlushFileBuffers(handle);
    CloseHandle(handle);
    if (!ok) throw std::runtime_error("cannot flush sidecar checkpoint");
#else
    const auto descriptor = ::open(path.c_str(), O_RDONLY);
    if (descriptor < 0) throw std::runtime_error("cannot open sidecar checkpoint");
    const auto ok = ::fsync(descriptor);
    ::close(descriptor);
    if (ok != 0) throw std::runtime_error("cannot flush sidecar checkpoint");
#endif
}

void durable_replace(const std::filesystem::path& from, const std::filesystem::path& to) {
#ifdef _WIN32
    if (!MoveFileExW(from.c_str(), to.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        throw std::runtime_error("cannot replace sidecar checkpoint");
    }
#else
    std::filesystem::rename(from, to);
    const auto directory = ::open(to.parent_path().c_str(), O_RDONLY | O_DIRECTORY);
    if (directory >= 0) {
        ::fsync(directory);
        ::close(directory);
    }
#endif
}

std::vector<SessionAudioInput> mono_input(
    const std::filesystem::path& session_directory,
    std::unique_ptr<IVadSegmenter> vad
) {
    std::vector<SessionAudioInput> inputs;
    inputs.push_back({"mono", session_directory / "audio.pcm", std::move(vad)});
    return inputs;
}

}  // namespace

struct SessionWorker::Impl {
    struct SourceState {
        std::string name;
        std::filesystem::path audio_path;
        std::unique_ptr<IVadSegmenter> vad;
        std::uint64_t read_cursor{};
        std::uint64_t vad_resume_sample{};
    };

    std::filesystem::path session_directory;
    std::vector<SourceState> sources;
    std::string session_id;
    std::unique_ptr<INanoRecognizer> recognizer;
    EventSink sink;
    std::mutex mutex;
    std::mutex sink_mutex;
    std::mutex checkpoint_mutex;
    std::condition_variable changed;
    std::deque<DecodeJob> queue;
    std::thread thread;
    std::uint64_t next_sequence{1};
    std::uint64_t completed_sequence{};
    std::uint64_t discovered_segments{};
    std::uint64_t completed_segments{};
    std::uint64_t completed_through_sample{};
    bool stopping{};
    bool aborted{};
    bool drained{};

    void emit(portable::NanoProtocolMessage message) {
        std::lock_guard lock(sink_mutex);
        sink(std::move(message));
    }

    portable::NanoProtocolMessage event(std::string type, std::string event_id) const {
        portable::NanoProtocolMessage message;
        message.session_id = session_id;
        message.event_id = std::move(event_id);
        message.type = std::move(type);
        return message;
    }

    void emit_progress() {
        std::size_t queued = 0;
        std::uint64_t discovered = 0;
        std::uint64_t completed = 0;
        std::uint64_t completed_through = 0;
        bool total_known = false;
        {
            std::lock_guard lock(mutex);
            queued = queue.size();
            discovered = discovered_segments;
            completed = completed_segments;
            completed_through = completed_through_sample;
            total_known = stopping;
        }
        auto message = event("progress", "progress:" + std::to_string(completed) + ":" +
                                             std::to_string(queued));
        message.fields["queuedSegments"] = queued;
        message.fields["discoveredSegments"] = discovered;
        message.fields["completedSegments"] = completed;
        message.fields["completedThroughSample"] = completed_through;
        message.fields["totalSegmentsKnown"] = total_known;
        message.fields["speakerWindowState"] = "pending";
        emit(std::move(message));
    }

    void enqueue(std::vector<DecodeJob> jobs) {
        const bool has_jobs = !jobs.empty();
        {
            std::lock_guard lock(mutex);
            std::stable_sort(jobs.begin(), jobs.end(), [&](const auto& left, const auto& right) {
                if (left.range.start_sample != right.range.start_sample) {
                    return left.range.start_sample < right.range.start_sample;
                }
                return sources[left.source_index].name < sources[right.source_index].name;
            });
            for (auto& job : jobs) {
                job.sequence = next_sequence++;
                queue.push_back(std::move(job));
                ++discovered_segments;
            }
        }
        changed.notify_one();
        if (has_jobs) emit_progress();
    }

    void checkpoint() {
        std::lock_guard checkpoint_lock(checkpoint_mutex);
        std::uint64_t observed = 0;
        std::uint64_t resume = 0;
        std::uint64_t completed = 0;
        std::uint64_t discovered = 0;
        std::uint64_t completed_segments_count = 0;
        std::uint64_t completed_through = 0;
        bool input_closed = false;
        {
            std::lock_guard lock(mutex);
            if (!sources.empty()) {
                observed = sources.front().read_cursor;
                resume = sources.front().vad_resume_sample;
                for (const auto& source : sources) {
                    observed = std::min(observed, source.read_cursor);
                    resume = std::min(resume, source.vad_resume_sample);
                }
            }
            completed = completed_sequence;
            discovered = discovered_segments;
            completed_segments_count = completed_segments;
            completed_through = completed_through_sample;
            input_closed = stopping;
        }
        const auto path = session_directory / "nano-sidecar.json";
        const auto temporary = session_directory / "nano-sidecar.json.tmp";
        nlohmann::json source_state = nlohmann::json::object();
        {
            std::lock_guard lock(mutex);
            for (const auto& source : sources) {
                source_state[source.name] = {
                    {"observedEndSample", source.read_cursor},
                    {"vadResumeSample", source.vad_resume_sample},
                };
            }
        }
        {
            std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
            output << nlohmann::json{
                {"schema", 1},
                {"sessionId", session_id},
                {"observedEndSample", observed},
                {"vadResumeSample", resume},
                {"completedSequence", completed},
                {"discoveredSegments", discovered},
                {"completedSegments", completed_segments_count},
                {"completedThroughSample", completed_through},
                {"inputClosed", input_closed},
                {"sources", std::move(source_state)},
            }.dump(2) << '\n';
            output.flush();
            if (!output) throw std::runtime_error("cannot checkpoint Nano sidecar cursor");
        }
        durable_flush(temporary);
        durable_replace(temporary, path);
    }

    void run() {
        for (;;) {
            DecodeJob job;
            {
                std::unique_lock lock(mutex);
                changed.wait(lock, [&] { return aborted || !queue.empty() || stopping; });
                if (aborted) return;
                if (queue.empty() && stopping) {
                    drained = true;
                    std::uint64_t consumed = 0;
                    if (!sources.empty()) {
                        consumed = sources.front().read_cursor;
                        for (const auto& source : sources) {
                            consumed = std::min(consumed, source.read_cursor);
                        }
                    }
                    const auto completed = completed_sequence;
                    lock.unlock();
                    auto message = event("drained", "drained:" + std::to_string(consumed));
                    message.fields["consumedSample"] = consumed;
                    message.fields["completedSequence"] = completed;
                    emit(std::move(message));
                    changed.notify_all();
                    return;
                }
                job = queue.front();
                queue.pop_front();
            }

            const auto segment_id = portable::stable_nano_segment_id(
                session_id, job.sequence, job.range.start_sample, job.range.end_sample
            );
            try {
                const auto audio = read_pcm(
                    sources[job.source_index].audio_path,
                    job.range.decoder_start_sample,
                    job.range.decoder_end_sample
                );
                if (has_decodable_signal(audio)) {
                    std::string text;
                    try {
                        text = recognizer->decode(audio);
                    } catch (const std::exception&) {
                        text = recognizer->decode(audio);
                    }
                    text = normalize_whitespace(text);
                    if (!text.empty()) {
                        auto message = event("segment.final", "segment:" + segment_id);
                        message.fields["segmentId"] = segment_id;
                        message.fields["sequence"] = job.sequence;
                        message.fields["startSample"] = job.range.start_sample;
                        message.fields["endSample"] = job.range.end_sample;
                        message.fields["decoderStartSample"] = job.range.decoder_start_sample;
                        message.fields["decoderEndSample"] = job.range.decoder_end_sample;
                        message.fields["text"] = std::move(text);
                        message.fields["speaker"] = "";
                        message.fields["speakerCommitted"] = false;
                        message.fields["source"] = sources[job.source_index].name;
                        emit(std::move(message));
                    }
                }
            } catch (const std::exception& error) {
                auto message = event("error", "error:" + segment_id);
                message.fields["code"] = "nano_decode_failed";
                message.fields["message"] = error.what();
                message.fields["retryable"] = true;
                message.fields["segmentId"] = segment_id;
                emit(std::move(message));
            }
            {
                std::lock_guard lock(mutex);
                completed_sequence = job.sequence;
                auto& source = sources[job.source_index];
                source.vad_resume_sample = std::max(
                    source.vad_resume_sample, job.range.end_sample
                );
                ++completed_segments;
                completed_through_sample = std::max(
                    completed_through_sample, job.range.end_sample
                );
            }
            checkpoint();
            emit_progress();
        }
    }
};

SessionWorker::SessionWorker(
    std::filesystem::path session_directory,
    std::string session_id,
    std::unique_ptr<IVadSegmenter> vad,
    std::unique_ptr<INanoRecognizer> recognizer,
    EventSink sink
) : SessionWorker(
        session_directory,
        std::move(session_id),
        mono_input(session_directory, std::move(vad)),
        std::move(recognizer),
        std::move(sink)
    ) {}

SessionWorker::SessionWorker(
    std::filesystem::path session_directory,
    std::string session_id,
    std::vector<SessionAudioInput> inputs,
    std::unique_ptr<INanoRecognizer> recognizer,
    EventSink sink
) : impl_(std::make_unique<Impl>()) {
    if (inputs.empty() || !recognizer || !sink) {
        throw std::runtime_error("session worker dependencies are required");
    }
    impl_->session_directory = std::move(session_directory);
    impl_->session_id = std::move(session_id);
    impl_->recognizer = std::move(recognizer);
    impl_->sink = std::move(sink);
    for (auto& input : inputs) {
        if (input.source.empty() || input.audio_path.empty() || !input.vad) {
            throw std::runtime_error("session audio input is incomplete");
        }
        impl_->sources.push_back({
            std::move(input.source), std::move(input.audio_path), std::move(input.vad), 0, 0
        });
    }
    const auto checkpoint = impl_->session_directory / "nano-sidecar.json";
    if (std::filesystem::is_regular_file(checkpoint)) {
        std::ifstream input(checkpoint);
        const auto value = nlohmann::json::parse(input);
        if (value.value("schema", 0) == 1 &&
            value.value("sessionId", std::string{}) == impl_->session_id) {
            for (auto& source : impl_->sources) {
                const auto fallback = value.value("vadResumeSample", 0ULL);
                const auto sources = value.value("sources", nlohmann::json::object());
                const auto state = sources.value(source.name, nlohmann::json::object());
                source.vad_resume_sample = state.value("vadResumeSample", fallback);
                source.read_cursor = source.vad_resume_sample;
            }
            impl_->completed_sequence = value.value("completedSequence", 0ULL);
            impl_->completed_segments = value.value(
                "completedSegments", impl_->completed_sequence
            );
            impl_->discovered_segments = value.value(
                "discoveredSegments", impl_->completed_segments
            );
            impl_->completed_through_sample = value.value(
                "completedThroughSample", 0ULL
            );
            impl_->next_sequence = impl_->completed_sequence + 1;
        }
    }
    impl_->thread = std::thread([this] { impl_->run(); });
}

SessionWorker::~SessionWorker() { abort(); }

void SessionWorker::audio_appended(std::uint64_t durable_end_sample) {
    std::vector<DecodeJob> jobs;
    for (std::size_t index = 0; index < impl_->sources.size(); ++index) {
        std::uint64_t start = 0;
        {
            std::lock_guard lock(impl_->mutex);
            if (impl_->stopping || impl_->aborted) {
                throw std::runtime_error("session is no longer capturing");
            }
            start = impl_->sources[index].read_cursor;
            if (durable_end_sample < start) {
                throw std::runtime_error("durable audio cursor cannot decrease");
            }
        }
        if (durable_end_sample == start) continue;
        const auto audio = read_pcm(
            impl_->sources[index].audio_path, start, durable_end_sample
        );
        const auto ranges = impl_->sources[index].vad->accept(audio);
        for (const auto& range : ranges) {
            for (auto& decode_range : make_decode_ranges(range, durable_end_sample)) {
                jobs.push_back({0, std::move(decode_range), index});
            }
        }
        {
            std::lock_guard lock(impl_->mutex);
            impl_->sources[index].read_cursor = durable_end_sample;
        }
    }
    impl_->enqueue(std::move(jobs));
    impl_->checkpoint();
    auto message = impl_->event("audio.ack", "ack:" + std::to_string(durable_end_sample));
    message.fields["endSample"] = durable_end_sample;
    impl_->emit(std::move(message));
}

void SessionWorker::stop(std::uint64_t durable_end_sample) {
    {
        std::lock_guard lock(impl_->mutex);
        if (impl_->stopping || impl_->aborted) return;
    }
    bool has_unread = false;
    {
        std::lock_guard lock(impl_->mutex);
        for (const auto& source : impl_->sources) {
            has_unread = has_unread || durable_end_sample > source.read_cursor;
        }
    }
    if (has_unread) audio_appended(durable_end_sample);
    std::vector<DecodeJob> jobs;
    for (std::size_t index = 0; index < impl_->sources.size(); ++index) {
        for (const auto& range : impl_->sources[index].vad->flush()) {
            for (auto& decode_range : make_decode_ranges(range, durable_end_sample)) {
                jobs.push_back({0, std::move(decode_range), index});
            }
        }
    }
    impl_->enqueue(std::move(jobs));
    {
        std::lock_guard lock(impl_->mutex);
        impl_->stopping = true;
    }
    impl_->checkpoint();
    impl_->emit_progress();
    impl_->changed.notify_all();
}

void SessionWorker::abort() {
    if (!impl_) return;
    {
        std::lock_guard lock(impl_->mutex);
        impl_->aborted = true;
        impl_->queue.clear();
    }
    impl_->changed.notify_all();
    if (impl_->thread.joinable()) impl_->thread.join();
}

bool SessionWorker::wait_until_drained(std::chrono::milliseconds timeout) {
    std::unique_lock lock(impl_->mutex);
    return impl_->changed.wait_for(lock, timeout, [&] { return impl_->drained; });
}

}  // namespace nano_sidecar
