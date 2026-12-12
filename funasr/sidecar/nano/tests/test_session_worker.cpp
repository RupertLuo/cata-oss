#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <chrono>
#include <algorithm>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <span>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include <nlohmann/json.hpp>

#include "session_worker.hpp"

namespace {

class ClosingVad final : public nano_sidecar::IVadSegmenter {
public:
    std::vector<nano_sidecar::SpeechRange> accept(std::span<const float> samples) override {
        const auto start = cursor_;
        cursor_ += samples.size();
        return {{start, start + samples.size() / 2}};
    }
    std::vector<nano_sidecar::SpeechRange> flush() override { return {}; }
private:
    std::uint64_t cursor_{};
};

class SlowRecognizer final : public nano_sidecar::INanoRecognizer {
public:
    std::string decode(std::span<const float>) override {
        std::this_thread::sleep_for(std::chrono::milliseconds(150));
        return "  hello \n world  ";
    }
};

class RetryRecognizer final : public nano_sidecar::INanoRecognizer {
public:
    std::string decode(std::span<const float>) override {
        if (calls_++ == 0) throw std::runtime_error("transient");
        return "重试成功";
    }
private:
    int calls_{};
};

class WhitespaceRecognizer final : public nano_sidecar::INanoRecognizer {
public:
    std::string decode(std::span<const float>) override { return " \n\t "; }
};

class ValueRecognizer final : public nano_sidecar::INanoRecognizer {
public:
    std::string decode(std::span<const float> samples) override {
        return !samples.empty() && samples.front() > 0.045F ? "system" : "microphone";
    }
};

class CountingRecognizer final : public nano_sidecar::INanoRecognizer {
public:
    explicit CountingRecognizer(int& calls) : calls_(calls) {}
    std::string decode(std::span<const float>) override {
        ++calls_;
        return "speech";
    }
private:
    int& calls_;
};

struct ForcedSegmentResult {
    int decode_calls{};
    int final_events{};
};

std::filesystem::path fresh_session(const std::string& name) {
    const auto root = std::filesystem::temp_directory_path() / name;
    std::error_code ignored;
    std::filesystem::remove_all(root, ignored);
    std::filesystem::create_directories(root);
    std::ofstream(root / "audio.pcm", std::ios::binary);
    return root;
}

void append_samples(const std::filesystem::path& directory, int count, std::int16_t value) {
    std::ofstream output(directory / "audio.pcm", std::ios::binary | std::ios::app);
    for (int index = 0; index < count; ++index) {
        output.put(static_cast<char>(value & 0xff));
        output.put(static_cast<char>((value >> 8) & 0xff));
    }
}

void append_samples_to(
    const std::filesystem::path& path,
    int count,
    std::int16_t value
) {
    std::ofstream output(path, std::ios::binary | std::ios::app);
    for (int index = 0; index < count; ++index) {
        output.put(static_cast<char>(value & 0xff));
        output.put(static_cast<char>((value >> 8) & 0xff));
    }
}

ForcedSegmentResult run_forced_segment(std::int16_t value) {
    const auto directory = fresh_session(
        "funasr-nano-near-silence-" + std::to_string(value)
    );
    ForcedSegmentResult result;
    std::mutex event_mutex;
    nano_sidecar::SessionWorker worker(
        directory,
        "near-silence",
        std::make_unique<ClosingVad>(),
        std::make_unique<CountingRecognizer>(result.decode_calls),
        [&](portable::NanoProtocolMessage event) {
            std::lock_guard lock(event_mutex);
            if (event.type == "segment.final") ++result.final_events;
        }
    );
    append_samples(directory, 800, value);
    worker.audio_appended(800);
    worker.stop(800);
    REQUIRE(worker.wait_until_drained(std::chrono::seconds(2)));
    return result;
}

}  // namespace

TEST_CASE("near-digital-silence never reaches the Nano recognizer") {
    for (const auto value : {
        std::int16_t{0}, std::int16_t{2}, std::int16_t{8}, std::int16_t{-8}
    }) {
        const auto result = run_forced_segment(value);
        CHECK(result.decode_calls == 0);
        CHECK(result.final_events == 0);
    }
    for (const auto value : {
        std::int16_t{9}, std::int16_t{-9}, std::int16_t{1000}
    }) {
        const auto result = run_forced_segment(value);
        CHECK(result.decode_calls == 1);
        CHECK(result.final_events == 1);
    }
}

TEST_CASE("empty Nano text is completed without publishing an invalid segment") {
    const auto directory = fresh_session("funasr-nano-empty-text");
    std::mutex event_mutex;
    std::vector<portable::NanoProtocolMessage> events;
    nano_sidecar::SessionWorker worker(
        directory,
        "meeting-empty-text",
        std::make_unique<ClosingVad>(),
        std::make_unique<WhitespaceRecognizer>(),
        [&](portable::NanoProtocolMessage event) {
            std::lock_guard lock(event_mutex);
            events.push_back(std::move(event));
        }
    );
    append_samples(directory, 800, 1000);
    worker.audio_appended(800);
    worker.stop(800);
    REQUIRE(worker.wait_until_drained(std::chrono::seconds(1)));

    std::lock_guard lock(event_mutex);
    CHECK(std::none_of(events.begin(), events.end(), [](const auto& event) {
        return event.type == "segment.final";
    }));
    CHECK(std::any_of(events.begin(), events.end(), [](const auto& event) {
        return event.type == "drained";
    }));
}

TEST_CASE("dual-track near-silence drops only the silent microphone segment") {
    const auto directory = fresh_session("funasr-nano-near-silence-dual");
    std::filesystem::rename(directory / "audio.pcm", directory / "audio-microphone.pcm");
    std::ofstream(directory / "audio-system.pcm", std::ios::binary);
    std::vector<nano_sidecar::SessionAudioInput> inputs;
    inputs.push_back({
        "microphone", directory / "audio-microphone.pcm", std::make_unique<ClosingVad>()
    });
    inputs.push_back({
        "system", directory / "audio-system.pcm", std::make_unique<ClosingVad>()
    });
    int decode_calls = 0;
    std::mutex event_mutex;
    std::vector<std::string> sources;
    nano_sidecar::SessionWorker worker(
        directory,
        "near-silence-dual",
        std::move(inputs),
        std::make_unique<CountingRecognizer>(decode_calls),
        [&](portable::NanoProtocolMessage event) {
            std::lock_guard lock(event_mutex);
            if (event.type == "segment.final") {
                sources.push_back(event.fields.at("source").get<std::string>());
            }
        }
    );
    append_samples_to(directory / "audio-microphone.pcm", 800, 2);
    append_samples_to(directory / "audio-system.pcm", 800, 1000);
    worker.audio_appended(800);
    worker.stop(800);
    REQUIRE(worker.wait_until_drained(std::chrono::seconds(2)));

    std::lock_guard lock(event_mutex);
    CHECK(decode_calls == 1);
    CHECK(sources == std::vector<std::string>{"system"});
}

TEST_CASE("slow Nano decoding never blocks later durable audio ingestion") {
    const auto directory = fresh_session("funasr-nano-session-worker-slow");
    std::mutex event_mutex;
    std::vector<portable::NanoProtocolMessage> events;
    nano_sidecar::SessionWorker worker(
        directory,
        "meeting-worker",
        std::make_unique<ClosingVad>(),
        std::make_unique<SlowRecognizer>(),
        [&](portable::NanoProtocolMessage event) {
            std::lock_guard lock(event_mutex);
            events.push_back(std::move(event));
        }
    );

    append_samples(directory, 800, 1000);
    worker.audio_appended(800);
    append_samples(directory, 800, 2000);
    const auto before = std::chrono::steady_clock::now();
    worker.audio_appended(1600);
    const auto elapsed = std::chrono::steady_clock::now() - before;
    CHECK(elapsed < std::chrono::milliseconds(50));
    {
        std::ifstream checkpoint(directory / "nano-sidecar.json");
        const auto state = nlohmann::json::parse(checkpoint);
        CHECK(state.at("observedEndSample") == 1600);
        CHECK(state.at("vadResumeSample") == 0);
    }
    worker.stop(1600);
    REQUIRE(worker.wait_until_drained(std::chrono::seconds(2)));
    {
        std::ifstream checkpoint(directory / "nano-sidecar.json");
        const auto state = nlohmann::json::parse(checkpoint);
        CHECK(state.at("vadResumeSample") == 1200);
        CHECK(state.at("completedSequence") == 2);
    }

    std::lock_guard lock(event_mutex);
    int final_count = 0;
    int ack_count = 0;
    bool drained = false;
    for (const auto& event : events) {
        if (event.type == "segment.final") {
            ++final_count;
            CHECK(event.fields.at("text") == "hello world");
        } else if (event.type == "audio.ack") {
            ++ack_count;
        } else if (event.type == "drained") {
            drained = true;
            CHECK(event.fields.at("consumedSample") == 1600);
        }
    }
    CHECK(final_count == 2);
    CHECK(ack_count == 2);
    CHECK(drained);
}

TEST_CASE("Nano segment gets one retry before succeeding") {
    const auto directory = fresh_session("funasr-nano-session-worker-retry");
    std::mutex event_mutex;
    std::vector<portable::NanoProtocolMessage> events;
    nano_sidecar::SessionWorker worker(
        directory,
        "meeting-retry",
        std::make_unique<ClosingVad>(),
        std::make_unique<RetryRecognizer>(),
        [&](portable::NanoProtocolMessage event) {
            std::lock_guard lock(event_mutex);
            events.push_back(std::move(event));
        }
    );
    append_samples(directory, 800, 1000);
    worker.audio_appended(800);
    worker.stop(800);
    REQUIRE(worker.wait_until_drained(std::chrono::seconds(1)));

    std::lock_guard lock(event_mutex);
    CHECK(std::count_if(events.begin(), events.end(), [](const auto& event) {
        return event.type == "segment.final" && event.fields.at("text") == "重试成功";
    }) == 1);
    CHECK(std::none_of(events.begin(), events.end(), [](const auto& event) {
        return event.type == "error";
    }));
}

TEST_CASE("Nano progress is monotonic and confirms the final segment total") {
    const auto directory = fresh_session("funasr-nano-session-worker-progress");
    std::mutex event_mutex;
    std::vector<portable::NanoProtocolMessage> events;
    nano_sidecar::SessionWorker worker(
        directory,
        "meeting-progress",
        std::make_unique<ClosingVad>(),
        std::make_unique<SlowRecognizer>(),
        [&](portable::NanoProtocolMessage event) {
            std::lock_guard lock(event_mutex);
            events.push_back(std::move(event));
        }
    );

    for (std::uint64_t index = 1; index <= 3; ++index) {
        append_samples(directory, 800, 1000);
        worker.audio_appended(index * 800);
    }
    worker.stop(2400);
    REQUIRE(worker.wait_until_drained(std::chrono::seconds(2)));

    std::lock_guard lock(event_mutex);
    std::uint64_t previous_discovered = 0;
    std::uint64_t previous_completed = 0;
    std::uint64_t previous_through = 0;
    const portable::NanoProtocolMessage* final_progress = nullptr;
    for (const auto& event : events) {
        if (event.type != "progress") continue;
        REQUIRE(event.fields.contains("discoveredSegments"));
        REQUIRE(event.fields.contains("completedSegments"));
        REQUIRE(event.fields.contains("completedThroughSample"));
        REQUIRE(event.fields.contains("totalSegmentsKnown"));
        const auto discovered = event.fields.at("discoveredSegments").get<std::uint64_t>();
        const auto completed = event.fields.at("completedSegments").get<std::uint64_t>();
        const auto through = event.fields.at("completedThroughSample").get<std::uint64_t>();
        CHECK(discovered >= previous_discovered);
        CHECK(completed >= previous_completed);
        CHECK(through >= previous_through);
        CHECK(completed <= discovered);
        previous_discovered = discovered;
        previous_completed = completed;
        previous_through = through;
        final_progress = &event;
    }

    REQUIRE(final_progress != nullptr);
    CHECK(final_progress->fields.at("queuedSegments") == 0);
    CHECK(final_progress->fields.at("discoveredSegments") == 3);
    CHECK(final_progress->fields.at("completedSegments") == 3);
    CHECK(final_progress->fields.at("completedThroughSample") == 2000);
    CHECK(final_progress->fields.at("totalSegmentsKnown") == true);
}

TEST_CASE("one Nano worker decodes microphone and system queues with source tags") {
    const auto directory = fresh_session("funasr-nano-session-worker-dual");
    std::filesystem::rename(directory / "audio.pcm", directory / "audio-microphone.pcm");
    std::ofstream(directory / "audio-system.pcm", std::ios::binary);
    std::mutex event_mutex;
    std::vector<portable::NanoProtocolMessage> events;
    std::vector<nano_sidecar::SessionAudioInput> inputs;
    inputs.push_back({
        "microphone", directory / "audio-microphone.pcm", std::make_unique<ClosingVad>()
    });
    inputs.push_back({
        "system", directory / "audio-system.pcm", std::make_unique<ClosingVad>()
    });
    nano_sidecar::SessionWorker worker(
        directory,
        "meeting-dual",
        std::move(inputs),
        std::make_unique<ValueRecognizer>(),
        [&](portable::NanoProtocolMessage event) {
            std::lock_guard lock(event_mutex);
            events.push_back(std::move(event));
        }
    );

    append_samples_to(directory / "audio-microphone.pcm", 800, 1000);
    append_samples_to(directory / "audio-system.pcm", 800, 2000);
    worker.audio_appended(800);
    worker.stop(800);
    REQUIRE(worker.wait_until_drained(std::chrono::seconds(1)));

    std::lock_guard lock(event_mutex);
    std::vector<std::string> sources;
    for (const auto& event : events) {
        if (event.type == "segment.final") {
            sources.push_back(event.fields.at("source").get<std::string>());
        }
    }
    CHECK(sources == std::vector<std::string>{"microphone", "system"});
}
