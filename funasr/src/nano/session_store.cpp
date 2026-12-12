#include "funasr_portable/nano_session.hpp"

#include <algorithm>
#include <array>
#include <fstream>
#include <iterator>
#include <limits>
#include <mutex>
#include <sstream>
#include <stdexcept>
#include <unordered_set>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#ifdef _WIN32
#include <Windows.h>
#else
#include <fcntl.h>
#include <unistd.h>
#endif

namespace portable {
namespace {

using Json = nlohmann::json;

std::string source_name(NanoSessionSource source) {
    switch (source) {
        case NanoSessionSource::file:
            return "file";
        case NanoSessionSource::offline:
            return "offline";
        case NanoSessionSource::online:
            return "online";
    }
    throw std::runtime_error("unknown Nano session source");
}

NanoSessionSource parse_source(const std::string& value) {
    if (value == "file") return NanoSessionSource::file;
    if (value == "offline") return NanoSessionSource::offline;
    if (value == "online") return NanoSessionSource::online;
    throw std::runtime_error("invalid Nano session source: " + value);
}

std::string audio_source_name(NanoAudioSource source) {
    switch (source) {
        case NanoAudioSource::mono: return "mono";
        case NanoAudioSource::microphone: return "microphone";
        case NanoAudioSource::system: return "system";
    }
    throw std::runtime_error("unknown Nano audio source");
}

std::string state_name(NanoSessionState state) {
    switch (state) {
        case NanoSessionState::capturing:
            return "capturing";
        case NanoSessionState::capture_stopped:
            return "capture-stopped";
        case NanoSessionState::finalizing:
            return "finalizing";
        case NanoSessionState::completed:
            return "completed";
        case NanoSessionState::failed:
            return "failed";
        case NanoSessionState::aborted:
            return "aborted";
    }
    throw std::runtime_error("unknown Nano session state");
}

NanoSessionState parse_state(const std::string& value) {
    if (value == "capturing") return NanoSessionState::capturing;
    if (value == "capture-stopped") return NanoSessionState::capture_stopped;
    if (value == "finalizing") return NanoSessionState::finalizing;
    if (value == "completed") return NanoSessionState::completed;
    if (value == "failed") return NanoSessionState::failed;
    if (value == "aborted") return NanoSessionState::aborted;
    throw std::runtime_error("invalid Nano session state: " + value);
}

void flush_file(const std::filesystem::path& path) {
#ifdef _WIN32
    HANDLE handle = CreateFileW(
        path.c_str(), GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL, nullptr
    );
    if (handle == INVALID_HANDLE_VALUE) {
        throw std::runtime_error("cannot open file for durable flush: " + path.string());
    }
    const auto ok = FlushFileBuffers(handle);
    CloseHandle(handle);
    if (!ok) {
        throw std::runtime_error("cannot durably flush file: " + path.string());
    }
#else
    const int descriptor = ::open(path.c_str(), O_RDONLY);
    if (descriptor < 0) {
        throw std::runtime_error("cannot open file for durable flush: " + path.string());
    }
    const int result = ::fsync(descriptor);
    ::close(descriptor);
    if (result != 0) {
        throw std::runtime_error("cannot durably flush file: " + path.string());
    }
#endif
}

void replace_file(const std::filesystem::path& from, const std::filesystem::path& to) {
#ifdef _WIN32
    if (!MoveFileExW(from.c_str(), to.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        throw std::runtime_error("cannot replace metadata file: " + to.string());
    }
#else
    std::filesystem::rename(from, to);
    const int directory = ::open(to.parent_path().c_str(), O_RDONLY | O_DIRECTORY);
    if (directory >= 0) {
        ::fsync(directory);
        ::close(directory);
    }
#endif
}

void touch_durable(const std::filesystem::path& path) {
    std::ofstream output(path, std::ios::binary | std::ios::app);
    if (!output) {
        throw std::runtime_error("cannot create session file: " + path.string());
    }
    output.flush();
    flush_file(path);
}

Json snapshot_json(const NanoSessionSnapshot& snapshot) {
    auto json = Json{
        {"schema_version", snapshot.schema_version},
        {"session_id", snapshot.session_id},
        {"source", source_name(snapshot.source)},
        {"state", state_name(snapshot.state)},
        {"sample_rate", snapshot.sample_rate},
        {"captured_end_sample", snapshot.captured_end_sample},
        {"sidecar_acked_sample", snapshot.sidecar_acked_sample},
        {"vad_consumed_sample", snapshot.vad_consumed_sample},
        {"nano_completed_sequence", snapshot.nano_completed_sequence},
        {"speaker_commit_sample", snapshot.speaker_commit_sample},
    };
    if (snapshot.source == NanoSessionSource::online) {
        json["track_recovery"] = Json{
            {"microphone_original_samples",
             snapshot.track_recovery.microphone_original_samples},
            {"system_original_samples", snapshot.track_recovery.system_original_samples},
            {"microphone_padded_samples",
             snapshot.track_recovery.microphone_padded_samples},
            {"system_padded_samples", snapshot.track_recovery.system_padded_samples},
        };
    }
    return json;
}

NanoSessionSnapshot parse_snapshot(const Json& json) {
    NanoSessionSnapshot snapshot;
    snapshot.schema_version = json.at("schema_version").get<int>();
    if (snapshot.schema_version != 1) {
        throw std::runtime_error("unsupported Nano session schema version");
    }
    snapshot.session_id = json.at("session_id").get<std::string>();
    snapshot.source = parse_source(json.at("source").get<std::string>());
    snapshot.state = parse_state(json.at("state").get<std::string>());
    snapshot.sample_rate = json.at("sample_rate").get<int>();
    if (snapshot.sample_rate != 16000) {
        throw std::runtime_error("Nano session sample rate must be 16000 Hz");
    }
    snapshot.captured_end_sample = json.value("captured_end_sample", 0ULL);
    snapshot.sidecar_acked_sample = json.value("sidecar_acked_sample", 0ULL);
    snapshot.vad_consumed_sample = json.value("vad_consumed_sample", 0ULL);
    snapshot.nano_completed_sequence = json.value("nano_completed_sequence", 0ULL);
    snapshot.speaker_commit_sample = json.value("speaker_commit_sample", 0ULL);
    if (const auto recovery = json.find("track_recovery");
        recovery != json.end() && recovery->is_object()) {
        snapshot.track_recovery.microphone_original_samples =
            recovery->value("microphone_original_samples", 0ULL);
        snapshot.track_recovery.system_original_samples =
            recovery->value("system_original_samples", 0ULL);
        snapshot.track_recovery.microphone_padded_samples =
            recovery->value("microphone_padded_samples", 0ULL);
        snapshot.track_recovery.system_padded_samples =
            recovery->value("system_padded_samples", 0ULL);
    }
    return snapshot;
}

std::uint64_t normalize_pcm16_file(const std::filesystem::path& path) {
    auto bytes = std::filesystem::file_size(path);
    if ((bytes % sizeof(std::int16_t)) != 0) {
        --bytes;
        std::filesystem::resize_file(path, bytes);
    }
    return static_cast<std::uint64_t>(bytes / sizeof(std::int16_t));
}

void append_pcm16_silence(
    const std::filesystem::path& path,
    std::uint64_t sample_count
) {
    if (sample_count == 0) return;
    if (sample_count >
        static_cast<std::uint64_t>(std::numeric_limits<std::size_t>::max()) /
            sizeof(std::int16_t)) {
        throw std::overflow_error("Nano recovery silence size overflow");
    }
    const std::vector<char> silence(
        static_cast<std::size_t>(sample_count * sizeof(std::int16_t)), 0
    );
    std::ofstream output(path, std::ios::binary | std::ios::app);
    if (!output) {
        throw std::runtime_error("cannot pad Nano conference audio");
    }
    output.write(silence.data(), static_cast<std::streamsize>(silence.size()));
    output.flush();
    if (!output) {
        throw std::runtime_error("cannot flush padded Nano conference audio");
    }
}

}  // namespace

struct NanoSessionStore::Impl {
    std::filesystem::path directory;
    NanoSessionSnapshot snapshot;
    std::unordered_set<std::string> segment_ids;
    std::unordered_set<std::string> speaker_window_ids;
    std::map<std::string, std::string> committed_speakers;
    mutable std::mutex mutex;

    std::filesystem::path metadata_path() const { return directory / "session.json"; }
    std::filesystem::path audio_path() const { return directory / "audio.pcm"; }
    std::filesystem::path audio_path(NanoAudioSource source) const {
        switch (source) {
            case NanoAudioSource::mono: return audio_path();
            case NanoAudioSource::microphone: return directory / "audio-microphone.pcm";
            case NanoAudioSource::system: return directory / "audio-system.pcm";
        }
        throw std::runtime_error("unknown Nano audio source");
    }
    std::filesystem::path segments_path() const { return directory / "segments.jsonl"; }
    std::filesystem::path speaker_windows_path() const {
        return directory / "speaker-windows.jsonl";
    }
    std::filesystem::path transcript_path() const { return directory / "transcript.md"; }

    void write_metadata() const {
        const auto temporary = directory / "session.json.tmp";
        {
            std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
            if (!output) {
                throw std::runtime_error("cannot write Nano session metadata");
            }
            output << snapshot_json(snapshot).dump(2) << '\n';
            output.flush();
            if (!output) {
                throw std::runtime_error("cannot flush Nano session metadata");
            }
        }
        flush_file(temporary);
        replace_file(temporary, metadata_path());
    }
};

NanoSessionStore::NanoSessionStore(std::unique_ptr<Impl> impl) : impl_(std::move(impl)) {}
NanoSessionStore::NanoSessionStore(NanoSessionStore&&) noexcept = default;
NanoSessionStore& NanoSessionStore::operator=(NanoSessionStore&&) noexcept = default;
NanoSessionStore::~NanoSessionStore() = default;

NanoSessionStore NanoSessionStore::create(
    const std::filesystem::path& directory,
    std::string session_id,
    NanoSessionSource source
) {
    if (session_id.empty()) {
        throw std::runtime_error("Nano session id cannot be empty");
    }
    if (std::filesystem::exists(directory) && !std::filesystem::is_empty(directory)) {
        throw std::runtime_error("Nano session directory is not empty: " + directory.string());
    }
    std::filesystem::create_directories(directory);

    auto impl = std::make_unique<Impl>();
    impl->directory = std::filesystem::absolute(directory).lexically_normal();
    impl->snapshot.session_id = std::move(session_id);
    impl->snapshot.source = source;
    touch_durable(impl->audio_path());
    if (source == NanoSessionSource::online) {
        touch_durable(impl->audio_path(NanoAudioSource::microphone));
        touch_durable(impl->audio_path(NanoAudioSource::system));
    }
    touch_durable(impl->segments_path());
    touch_durable(impl->speaker_windows_path());
    touch_durable(impl->transcript_path());
    impl->write_metadata();
    return NanoSessionStore(std::move(impl));
}

NanoSessionStore NanoSessionStore::open(const std::filesystem::path& directory) {
    auto impl = std::make_unique<Impl>();
    impl->directory = std::filesystem::absolute(directory).lexically_normal();
    if (!std::filesystem::is_regular_file(impl->metadata_path()) ||
        !std::filesystem::is_regular_file(impl->audio_path())) {
        throw std::runtime_error("Nano session is missing required files: " + directory.string());
    }
    {
        std::ifstream input(impl->metadata_path());
        impl->snapshot = parse_snapshot(Json::parse(input));
    }

    const auto temporary = impl->directory / "session.json.tmp";
    std::error_code ignored;
    std::filesystem::remove(temporary, ignored);

    if (impl->snapshot.source == NanoSessionSource::online) {
        touch_durable(impl->audio_path(NanoAudioSource::microphone));
        touch_durable(impl->audio_path(NanoAudioSource::system));
    }
    auto durable_audio_path = impl->audio_path();
    auto audio_bytes = std::filesystem::file_size(durable_audio_path);
    if (impl->snapshot.source == NanoSessionSource::online) {
        const auto microphone_path = impl->audio_path(NanoAudioSource::microphone);
        const auto system_path = impl->audio_path(NanoAudioSource::system);
        const auto microphone_samples = normalize_pcm16_file(microphone_path);
        const auto system_samples = normalize_pcm16_file(system_path);
        const auto durable_samples = std::max(microphone_samples, system_samples);
        impl->snapshot.track_recovery = NanoTrackRecovery{
            .microphone_original_samples = microphone_samples,
            .system_original_samples = system_samples,
            .microphone_padded_samples = durable_samples - microphone_samples,
            .system_padded_samples = durable_samples - system_samples,
        };
        append_pcm16_silence(microphone_path, durable_samples - microphone_samples);
        append_pcm16_silence(system_path, durable_samples - system_samples);
        flush_file(microphone_path);
        flush_file(system_path);
        audio_bytes = durable_samples * sizeof(std::int16_t);
        durable_audio_path = microphone_path;
    }
    if ((audio_bytes % sizeof(std::int16_t)) != 0) {
        --audio_bytes;
        std::filesystem::resize_file(durable_audio_path, audio_bytes);
        flush_file(durable_audio_path);
    }
    const auto durable_samples =
        static_cast<std::uint64_t>(audio_bytes / sizeof(std::int16_t));
    impl->snapshot.captured_end_sample = durable_samples;
    impl->snapshot.sidecar_acked_sample =
        std::min(impl->snapshot.sidecar_acked_sample, durable_samples);
    impl->snapshot.vad_consumed_sample =
        std::min(impl->snapshot.vad_consumed_sample, durable_samples);

    touch_durable(impl->segments_path());
    touch_durable(impl->speaker_windows_path());
    touch_durable(impl->transcript_path());
    {
        std::ifstream input(impl->segments_path(), std::ios::binary);
        const std::string journal{
            std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>()
        };
        const auto final_newline = journal.find_last_of('\n');
        const auto durable_bytes =
            final_newline == std::string::npos ? 0 : final_newline + 1;
        std::istringstream records(journal.substr(0, durable_bytes));
        std::string line;
        while (std::getline(records, line)) {
            if (line.empty()) continue;
            try {
                const auto record = Json::parse(line);
                impl->segment_ids.insert(record.at("segment_id").get<std::string>());
                impl->snapshot.nano_completed_sequence = std::max(
                    impl->snapshot.nano_completed_sequence,
                    record.at("sequence").get<std::uint64_t>()
                );
            } catch (const Json::exception&) {
                throw std::runtime_error("corrupt Nano segment journal");
            }
        }
        if (durable_bytes != journal.size()) {
            std::filesystem::resize_file(impl->segments_path(), durable_bytes);
            flush_file(impl->segments_path());
        }
    }
    {
        std::ifstream input(impl->speaker_windows_path(), std::ios::binary);
        const std::string journal{
            std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>()
        };
        const auto final_newline = journal.find_last_of('\n');
        const auto durable_bytes =
            final_newline == std::string::npos ? 0 : final_newline + 1;
        std::istringstream records(journal.substr(0, durable_bytes));
        std::string line;
        while (std::getline(records, line)) {
            if (line.empty()) continue;
            try {
                const auto record = Json::parse(line);
                if (record.at("schema_version").get<int>() != 1 ||
                    !record.at("assignments").is_object()) {
                    throw std::runtime_error("corrupt Nano speaker window journal");
                }
                impl->speaker_window_ids.insert(
                    record.at("window_id").get<std::string>()
                );
                impl->snapshot.speaker_commit_sample = std::max(
                    impl->snapshot.speaker_commit_sample,
                    record.at("committed_through_sample").get<std::uint64_t>()
                );
                for (const auto& [segment_id, speaker] :
                     record.at("assignments").items()) {
                    impl->committed_speakers[segment_id] = speaker.get<std::string>();
                }
            } catch (const Json::exception&) {
                throw std::runtime_error("corrupt Nano speaker window journal");
            }
        }
        if (durable_bytes != journal.size()) {
            std::filesystem::resize_file(impl->speaker_windows_path(), durable_bytes);
            flush_file(impl->speaker_windows_path());
        }
    }
    impl->write_metadata();
    return NanoSessionStore(std::move(impl));
}

NanoLiveInspection NanoSessionStore::inspect(
    const std::filesystem::path& directory
) {
    const auto absolute_directory =
        std::filesystem::absolute(directory).lexically_normal();
    const auto metadata_path = absolute_directory / "session.json";
    if (!std::filesystem::is_regular_file(metadata_path)) {
        throw std::runtime_error("live_session_metadata_missing");
    }

    NanoLiveInspection inspection;
    try {
        std::ifstream input(metadata_path);
        inspection.snapshot = parse_snapshot(Json::parse(input));
    } catch (const std::exception&) {
        throw std::runtime_error("live_session_metadata_invalid");
    }

    const auto complete_samples = [](const std::filesystem::path& path) {
        return static_cast<std::uint64_t>(
            std::filesystem::file_size(path) / sizeof(std::int16_t)
        );
    };

    if (inspection.snapshot.source == NanoSessionSource::online) {
        const auto microphone_path = absolute_directory / "audio-microphone.pcm";
        const auto system_path = absolute_directory / "audio-system.pcm";
        if (!std::filesystem::is_regular_file(microphone_path)) {
            inspection.error_code = "live_microphone_audio_missing";
            return inspection;
        }
        if (!std::filesystem::is_regular_file(system_path)) {
            inspection.error_code = "live_system_audio_missing";
            return inspection;
        }
        inspection.microphone_complete_samples = complete_samples(microphone_path);
        inspection.system_complete_samples = complete_samples(system_path);
        inspection.recoverable =
            std::max(inspection.microphone_complete_samples,
                     inspection.system_complete_samples) > 0;
    } else {
        const auto audio_path = absolute_directory / "audio.pcm";
        if (!std::filesystem::is_regular_file(audio_path)) {
            inspection.error_code = "live_audio_missing";
            return inspection;
        }
        inspection.mono_complete_samples = complete_samples(audio_path);
        inspection.recoverable = inspection.mono_complete_samples > 0;
    }

    if (!inspection.recoverable) {
        inspection.error_code = "live_audio_empty";
    }
    return inspection;
}

NanoSessionSnapshot NanoSessionStore::snapshot() const {
    std::lock_guard lock(impl_->mutex);
    return impl_->snapshot;
}

std::uint64_t NanoSessionStore::append_pcm(std::span<const std::int16_t> samples) {
    std::lock_guard lock(impl_->mutex);
    if (samples.empty()) return impl_->snapshot.captured_end_sample;
    if (samples.size() >
        std::numeric_limits<std::uint64_t>::max() - impl_->snapshot.captured_end_sample) {
        throw std::overflow_error("Nano session sample offset overflow");
    }

    std::vector<char> bytes(samples.size() * sizeof(std::int16_t));
    for (std::size_t index = 0; index < samples.size(); ++index) {
        const auto value = static_cast<std::uint16_t>(samples[index]);
        bytes[index * 2] = static_cast<char>(value & 0xffU);
        bytes[index * 2 + 1] = static_cast<char>((value >> 8U) & 0xffU);
    }
    {
        std::ofstream output(impl_->audio_path(), std::ios::binary | std::ios::app);
        if (!output) throw std::runtime_error("cannot append Nano session audio");
        output.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
        output.flush();
        if (!output) throw std::runtime_error("cannot flush Nano session audio");
    }
    flush_file(impl_->audio_path());
    impl_->snapshot.captured_end_sample += samples.size();
    impl_->write_metadata();
    return impl_->snapshot.captured_end_sample;
}

std::uint64_t NanoSessionStore::append_conference_pcm(
    std::span<const std::int16_t> microphone,
    std::span<const std::int16_t> system
) {
    std::lock_guard lock(impl_->mutex);
    if (impl_->snapshot.source != NanoSessionSource::online) {
        throw std::runtime_error("conference audio requires an online Nano session");
    }
    if (microphone.size() != system.size()) {
        throw std::runtime_error("conference tracks must contain the same number of samples");
    }
    if (microphone.empty()) return impl_->snapshot.captured_end_sample;
    if (microphone.size() >
        std::numeric_limits<std::uint64_t>::max() - impl_->snapshot.captured_end_sample) {
        throw std::overflow_error("Nano session sample offset overflow");
    }

    const auto append = [&](NanoAudioSource source, std::span<const std::int16_t> samples) {
        std::vector<char> bytes(samples.size() * sizeof(std::int16_t));
        for (std::size_t index = 0; index < samples.size(); ++index) {
            const auto value = static_cast<std::uint16_t>(samples[index]);
            bytes[index * 2] = static_cast<char>(value & 0xffU);
            bytes[index * 2 + 1] = static_cast<char>((value >> 8U) & 0xffU);
        }
        const auto path = impl_->audio_path(source);
        std::ofstream output(path, std::ios::binary | std::ios::app);
        if (!output) throw std::runtime_error("cannot append Nano conference audio");
        output.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
        output.flush();
        if (!output) throw std::runtime_error("cannot flush Nano conference audio");
        flush_file(path);
    };
    append(NanoAudioSource::microphone, microphone);
    append(NanoAudioSource::system, system);
    impl_->snapshot.captured_end_sample += microphone.size();
    impl_->write_metadata();
    return impl_->snapshot.captured_end_sample;
}

bool NanoSessionStore::append_segment(const NanoSessionSegment& segment) {
    if (segment.end_sample <= segment.start_sample ||
        segment.decoder_end_sample <= segment.decoder_start_sample) {
        throw std::runtime_error("Nano segment ranges must be non-empty");
    }
    const auto segment_id = stable_nano_segment_id(
        impl_->snapshot.session_id, segment.sequence, segment.start_sample, segment.end_sample
    );
    std::lock_guard lock(impl_->mutex);
    if (impl_->segment_ids.contains(segment_id)) return false;

    const Json record{
        {"segment_id", segment_id},
        {"sequence", segment.sequence},
        {"start_sample", segment.start_sample},
        {"end_sample", segment.end_sample},
        {"decoder_start_sample", segment.decoder_start_sample},
        {"decoder_end_sample", segment.decoder_end_sample},
        {"text", segment.text},
        {"speaker", segment.speaker},
        {"speaker_committed", segment.speaker_committed},
        {"source", audio_source_name(segment.source)},
    };
    {
        std::ofstream output(impl_->segments_path(), std::ios::binary | std::ios::app);
        if (!output) throw std::runtime_error("cannot append Nano segment journal");
        output << record.dump() << '\n';
        output.flush();
        if (!output) throw std::runtime_error("cannot flush Nano segment journal");
    }
    flush_file(impl_->segments_path());
    impl_->segment_ids.insert(segment_id);
    impl_->snapshot.nano_completed_sequence =
        std::max(impl_->snapshot.nano_completed_sequence, segment.sequence);
    impl_->write_metadata();
    return true;
}

bool NanoSessionStore::append_speaker_window(const NanoSpeakerWindowCommit& commit) {
    if (commit.window_id.empty() || commit.source.empty()) {
        throw std::runtime_error("Nano speaker window identity cannot be empty");
    }
    Json assignments = Json::object();
    for (const auto& [segment_id, speaker] : commit.assignments) {
        if (segment_id.empty() || speaker.empty()) {
            throw std::runtime_error("Nano speaker assignments cannot be empty");
        }
        assignments[segment_id] = speaker;
    }

    std::lock_guard lock(impl_->mutex);
    if (impl_->speaker_window_ids.contains(commit.window_id)) return false;
    const Json record{
        {"schema_version", 1},
        {"window_id", commit.window_id},
        {"source", commit.source},
        {"committed_through_sample", commit.committed_through_sample},
        {"assignments", std::move(assignments)},
    };
    {
        std::ofstream output(
            impl_->speaker_windows_path(), std::ios::binary | std::ios::app
        );
        if (!output) throw std::runtime_error("cannot append Nano speaker window journal");
        output << record.dump() << '\n';
        output.flush();
        if (!output) throw std::runtime_error("cannot flush Nano speaker window journal");
    }
    flush_file(impl_->speaker_windows_path());
    impl_->speaker_window_ids.insert(commit.window_id);
    for (const auto& [segment_id, speaker] : commit.assignments) {
        impl_->committed_speakers[segment_id] = speaker;
    }
    return true;
}

void NanoSessionStore::update_sidecar_ack(std::uint64_t end_sample) {
    std::lock_guard lock(impl_->mutex);
    if (end_sample < impl_->snapshot.sidecar_acked_sample) {
        throw std::runtime_error("sidecar acknowledgement cannot decrease");
    }
    if (end_sample > impl_->snapshot.captured_end_sample) {
        throw std::runtime_error("sidecar acknowledgement exceeds captured audio");
    }
    impl_->snapshot.sidecar_acked_sample = end_sample;
    impl_->write_metadata();
}

void NanoSessionStore::update_vad_consumed(std::uint64_t end_sample) {
    std::lock_guard lock(impl_->mutex);
    if (end_sample < impl_->snapshot.vad_consumed_sample) {
        throw std::runtime_error("VAD cursor cannot decrease");
    }
    if (end_sample > impl_->snapshot.captured_end_sample) {
        throw std::runtime_error("VAD cursor exceeds captured audio");
    }
    impl_->snapshot.vad_consumed_sample = end_sample;
    impl_->write_metadata();
}

void NanoSessionStore::update_speaker_commit_sample(std::uint64_t end_sample) {
    std::lock_guard lock(impl_->mutex);
    if (end_sample < impl_->snapshot.speaker_commit_sample) {
        throw std::runtime_error("speaker commit cursor cannot decrease");
    }
    impl_->snapshot.speaker_commit_sample = end_sample;
    impl_->write_metadata();
}

void NanoSessionStore::transition_to(NanoSessionState state) {
    std::lock_guard lock(impl_->mutex);
    impl_->snapshot.state = state;
    impl_->write_metadata();
}

const std::filesystem::path& NanoSessionStore::directory() const { return impl_->directory; }
std::filesystem::path NanoSessionStore::metadata_path() const { return impl_->metadata_path(); }
std::filesystem::path NanoSessionStore::audio_path() const { return impl_->audio_path(); }
std::filesystem::path NanoSessionStore::audio_path(NanoAudioSource source) const {
    return impl_->audio_path(source);
}
std::filesystem::path NanoSessionStore::segments_path() const { return impl_->segments_path(); }
std::filesystem::path NanoSessionStore::speaker_windows_path() const {
    return impl_->speaker_windows_path();
}
std::filesystem::path NanoSessionStore::transcript_path() const { return impl_->transcript_path(); }

}  // namespace portable
