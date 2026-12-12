#include "funasr_portable/benchmark.hpp"

#ifdef _WIN32
#include <Windows.h>
#include <Psapi.h>
#else
#include <sys/sysctl.h>
#include <mach/mach.h>
#include <mach/task_info.h>
#include <time.h>
#endif

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cwctype>
#include <fstream>
#include <limits>
#include <memory>
#include <stdexcept>
#include <thread>

#include <nlohmann/json.hpp>

#include "funasr_portable/asr.hpp"
#include "funasr_portable/audio.hpp"
#include "funasr_portable/hash.hpp"
#include "funasr_portable/streaming.hpp"

namespace portable {
namespace {

// ---- Clock ----
#ifdef _WIN32
class QpcClock {
public:
    QpcClock() {
        if (!QueryPerformanceFrequency(&frequency_)) {
            throw std::runtime_error("QueryPerformanceFrequency failed");
        }
    }

    std::int64_t now() const {
        LARGE_INTEGER value{};
        if (!QueryPerformanceCounter(&value)) {
            throw std::runtime_error("QueryPerformanceCounter failed");
        }
        return value.QuadPart;
    }

    double milliseconds(std::int64_t start, std::int64_t end) const {
        return static_cast<double>(end - start) * 1000.0 /
               static_cast<double>(frequency_.QuadPart);
    }

private:
    LARGE_INTEGER frequency_{};
};
#else
class QpcClock {
public:
    QpcClock() = default;

    std::int64_t now() const {
        struct timespec ts{};
        clock_gettime(CLOCK_MONOTONIC_RAW, &ts);
        return static_cast<std::int64_t>(ts.tv_sec) * 1'000'000'000LL +
               static_cast<std::int64_t>(ts.tv_nsec);
    }

    double milliseconds(std::int64_t start, std::int64_t end) const {
        return static_cast<double>(end - start) / 1'000'000.0;
    }
};
#endif

// ---- Memory ----
#ifdef _WIN32
std::uint64_t current_private_bytes() {
    PROCESS_MEMORY_COUNTERS_EX counters{};
    if (!GetProcessMemoryInfo(
            GetCurrentProcess(),
            reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&counters),
            sizeof(counters)
        )) {
        throw std::runtime_error("GetProcessMemoryInfo failed");
    }
    return static_cast<std::uint64_t>(counters.PrivateUsage);
}
#else
std::uint64_t current_private_bytes() {
    task_vm_info_data_t info{};
    mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
    if (task_info(mach_task_self(), TASK_VM_INFO, reinterpret_cast<task_info_t>(&info), &count) != KERN_SUCCESS) {
        throw std::runtime_error("task_info failed");
    }
    return static_cast<std::uint64_t>(info.phys_footprint);
}
#endif

// ---- MemoryMonitor (common) ----
class MemoryMonitor {
public:
    MemoryMonitor() : worker_([this] {
        while (!stop_requested_.load(std::memory_order_relaxed)) {
            try {
                const auto sample = current_private_bytes();
                auto peak = peak_.load(std::memory_order_relaxed);
                while (sample > peak && !peak_.compare_exchange_weak(
                    peak, sample, std::memory_order_relaxed
                )) {}
            } catch (...) {
                failed_.store(true, std::memory_order_relaxed);
                return;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }
    }) {}

    ~MemoryMonitor() { stop_worker(); }

    std::uint64_t stop() {
        stop_worker();
        if (failed_.load(std::memory_order_relaxed)) {
            throw std::runtime_error("peak memory sampling failed");
        }
        return std::max(peak_.load(std::memory_order_relaxed), current_private_bytes());
    }

private:
    void stop_worker() noexcept {
        stop_requested_.store(true, std::memory_order_relaxed);
        if (worker_.joinable()) worker_.join();
    }

    std::atomic_uint64_t peak_{0};
    std::atomic_bool failed_{false};
    std::atomic_bool stop_requested_{false};
    std::thread worker_;
};

// ---- normalized_codepoints ----
#ifdef _WIN32
std::u32string normalized_codepoints(const std::string& input) {
    if (input.empty()) {
        return {};
    }
    const auto wide_length = MultiByteToWideChar(
        CP_UTF8, MB_ERR_INVALID_CHARS, input.data(), static_cast<int>(input.size()),
        nullptr, 0
    );
    if (wide_length <= 0) {
        throw std::runtime_error("invalid UTF-8 benchmark text");
    }
    std::wstring wide(static_cast<std::size_t>(wide_length), L'\0');
    if (MultiByteToWideChar(
            CP_UTF8, MB_ERR_INVALID_CHARS, input.data(), static_cast<int>(input.size()),
            wide.data(), wide_length
        ) != wide_length) {
        throw std::runtime_error("failed to decode benchmark text");
    }

    constexpr std::wstring_view punctuation = L"，。！？、；：,.!?;:";
    std::u32string output;
    for (std::size_t index = 0; index < wide.size(); ++index) {
        const auto value = wide[index];
        if (std::iswspace(value) || punctuation.find(value) != std::wstring_view::npos) {
            continue;
        }
        if (value >= 0xD800 && value <= 0xDBFF && index + 1 < wide.size()) {
            const auto low = wide[index + 1];
            if (low >= 0xDC00 && low <= 0xDFFF) {
                output.push_back(
                    0x10000 + ((static_cast<char32_t>(value) - 0xD800) << 10) +
                    (static_cast<char32_t>(low) - 0xDC00)
                );
                ++index;
                continue;
            }
        }
        output.push_back(static_cast<char32_t>(value));
    }
    return output;
}
#else
std::u32string normalized_codepoints(const std::string& input) {
    if (input.empty()) {
        return {};
    }
    constexpr std::u32string_view punctuation = U"，。！？、；：,.!?;:";
    std::u32string output;
    std::size_t index = 0;
    while (index < input.size()) {
        char32_t cp = 0;
        unsigned char lead = static_cast<unsigned char>(input[index]);
        std::size_t advance = 0;

        if (lead < 0x80) {
            cp = lead;
            advance = 1;
        } else if ((lead & 0xE0) == 0xC0 && index + 1 < input.size()) {
            cp = (static_cast<char32_t>(lead & 0x1F) << 6) |
                 static_cast<char32_t>(static_cast<unsigned char>(input[index + 1]) & 0x3F);
            advance = 2;
        } else if ((lead & 0xF0) == 0xE0 && index + 2 < input.size()) {
            cp = (static_cast<char32_t>(lead & 0x0F) << 12) |
                 (static_cast<char32_t>(static_cast<unsigned char>(input[index + 1]) & 0x3F) << 6) |
                 static_cast<char32_t>(static_cast<unsigned char>(input[index + 2]) & 0x3F);
            advance = 3;
        } else if ((lead & 0xF8) == 0xF0 && index + 3 < input.size()) {
            cp = (static_cast<char32_t>(lead & 0x07) << 18) |
                 (static_cast<char32_t>(static_cast<unsigned char>(input[index + 1]) & 0x3F) << 12) |
                 (static_cast<char32_t>(static_cast<unsigned char>(input[index + 2]) & 0x3F) << 6) |
                 static_cast<char32_t>(static_cast<unsigned char>(input[index + 3]) & 0x3F);
            advance = 4;
        } else {
            throw std::runtime_error("invalid UTF-8 in benchmark text");
        }

        if (cp != 0x20 && cp != 0x09 && cp != 0x0A && cp != 0x0D &&
            punctuation.find(cp) == std::u32string_view::npos) {
            output.push_back(cp);
        }
        index += advance;
    }
    return output;
}
#endif

// ---- levenshtein (common) ----
std::size_t levenshtein(const std::u32string& left, const std::u32string& right) {
    std::vector<std::size_t> previous(right.size() + 1);
    std::vector<std::size_t> current(right.size() + 1);
    for (std::size_t index = 0; index <= right.size(); ++index) {
        previous[index] = index;
    }
    for (std::size_t row = 1; row <= left.size(); ++row) {
        current[0] = row;
        for (std::size_t column = 1; column <= right.size(); ++column) {
            const auto substitution = previous[column - 1] +
                (left[row - 1] == right[column - 1] ? 0 : 1);
            current[column] = std::min({
                previous[column] + 1,
                current[column - 1] + 1,
                substitution,
            });
        }
        previous.swap(current);
    }
    return previous.back();
}

// ---- baseline_text (common) ----
std::string baseline_text(
    const std::filesystem::path& path,
    std::int64_t audio_ms
) {
    std::ifstream input(path, std::ios::binary);
    if (!input) {
        throw std::runtime_error("cannot open baseline JSON: " + path.string());
    }
    const auto json = nlohmann::json::parse(input);
    const auto& segments = json.is_array() ? json : json.at("segments");
    std::string text;
    for (const auto& segment : segments) {
        if (segment.contains("start_ms") &&
            segment.at("start_ms").get<std::int64_t>() >= audio_ms) {
            continue;
        }
        text += segment.at("text").get<std::string>();
    }
    return text;
}

// ---- hardware_name ----
#ifdef _WIN32
std::string hardware_name() {
    char buffer[1024]{};
    const auto count = GetEnvironmentVariableA(
        "PROCESSOR_IDENTIFIER", buffer, static_cast<DWORD>(std::size(buffer))
    );
    return count > 0 && count < std::size(buffer)
        ? std::string(buffer, count)
        : std::string("unknown Windows x64 CPU");
}
#else
std::string hardware_name() {
    char buffer[256]{};
    size_t size = sizeof(buffer);
    if (sysctlbyname("machdep.cpu.brand_string", buffer, &size, nullptr, 0) == 0) {
        return std::string(buffer, size - 1);
    }
    return "unknown Apple Silicon CPU";
}
#endif

// ---- atomic_write ----
#ifdef _WIN32
void atomic_write(const std::filesystem::path& path, const std::string& contents) {
    auto temporary = path;
    temporary += L".tmp";
    try {
        {
            std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
            if (!output) {
                throw std::runtime_error("cannot open benchmark temporary file");
            }
            output.write(contents.data(), static_cast<std::streamsize>(contents.size()));
            output.flush();
            if (!output) {
                throw std::runtime_error("cannot write benchmark temporary file");
            }
        }
        if (!MoveFileExW(
                temporary.c_str(), path.c_str(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH
            )) {
            throw std::runtime_error("cannot replace benchmark JSON");
        }
    } catch (...) {
        std::error_code ignored;
        std::filesystem::remove(temporary, ignored);
        throw;
    }
}
#else
void atomic_write(const std::filesystem::path& path, const std::string& contents) {
    auto temporary = path;
    temporary += ".tmp";
    try {
        {
            std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
            if (!output) {
                throw std::runtime_error("cannot open benchmark temporary file");
            }
            output.write(contents.data(), static_cast<std::streamsize>(contents.size()));
            output.flush();
            if (!output) {
                throw std::runtime_error("cannot write benchmark temporary file");
            }
        }
        std::error_code ec;
        std::filesystem::rename(temporary, path, ec);
        if (ec) {
            throw std::runtime_error("cannot replace benchmark JSON: " + ec.message());
        }
    } catch (...) {
        std::error_code ignored;
        std::filesystem::remove(temporary, ignored);
        throw;
    }
}
#endif

}  // namespace

double realtime_multiple(double audio_ms, double inference_ms) {
    if (!(audio_ms > 0.0) || !(inference_ms > 0.0)) {
        throw std::invalid_argument("audio and inference durations must be positive");
    }
    return audio_ms / inference_ms;
}

double rtf(double audio_ms, double inference_ms) {
    return 1.0 / realtime_multiple(audio_ms, inference_ms);
}

double percentile(std::vector<double> values, double probability) {
    if (values.empty() || probability < 0.0 || probability > 1.0) {
        throw std::invalid_argument("invalid percentile input");
    }
    std::sort(values.begin(), values.end());
    const auto rank = std::max<std::size_t>(
        1,
        static_cast<std::size_t>(std::ceil(probability * values.size()))
    );
    return values[rank - 1];
}

double normalized_character_difference(
    const std::string& candidate,
    const std::string& reference
) {
    const auto candidate_points = normalized_codepoints(candidate);
    const auto reference_points = normalized_codepoints(reference);
    if (reference_points.empty()) {
        return candidate_points.empty() ? 0.0 : 1.0;
    }
    return static_cast<double>(levenshtein(candidate_points, reference_points)) /
           static_cast<double>(reference_points.size());
}

BenchmarkReport run_benchmark(
    const BenchmarkRequest& request,
    const AppConfig& config,
    const std::string& manifest_digest
) {
    QpcClock clock;
    MemoryMonitor memory;
    BenchmarkReport report;
    report.thread_count = config.threads;
    report.model_manifest_digest = manifest_digest;
    report.hardware = hardware_name();
    const auto package_path = config.models_dir.parent_path() /
        "artifacts/funasr-portable-win-x64.zip";
    if (std::filesystem::is_regular_file(package_path)) {
        report.package_bytes = std::filesystem::file_size(package_path);
    }

    auto started = clock.now();
    const auto audio = decode_audio(request.input, request.limit_ms);
    auto finished = clock.now();
    report.decode_ms = static_cast<std::int64_t>(clock.milliseconds(started, finished));
    report.audio_ms = audio.duration_ms();

    started = clock.now();
    {
        OfflineAsr cold(config, config.models_dir, true);
    }
    finished = clock.now();
    report.cold_model_ready_ms = clock.milliseconds(started, finished);

    started = clock.now();
    auto offline = std::make_unique<OfflineAsr>(config, config.models_dir, true);
    finished = clock.now();
    report.warm_model_ready_ms = clock.milliseconds(started, finished);

    started = clock.now();
    const auto candidate = offline->transcribe(audio.samples);
    finished = clock.now();
    report.offline_inference_ms = clock.milliseconds(started, finished);
    report.offline_rtf = rtf(report.audio_ms, report.offline_inference_ms);
    report.offline_realtime_multiple = realtime_multiple(
        report.audio_ms, report.offline_inference_ms
    );
    report.candidate_text_sha256 = sha256_string(candidate.text);
    offline.reset();

    if (request.reference_models) {
        OfflineAsr reference(config, *request.reference_models, false);
        const auto reference_result = reference.transcribe(audio.samples);
        report.fp32_normalized_difference = normalized_character_difference(
            candidate.text, reference_result.text
        );
        report.fp32_text_sha256 = sha256_string(reference_result.text);
    }
    if (request.baseline_json) {
        const auto baseline = baseline_text(*request.baseline_json, report.audio_ms);
        report.baseline_normalized_difference = normalized_character_difference(
            candidate.text, baseline
        );
        report.baseline_text_sha256 = sha256_string(baseline);
    }

    if (request.paced_streaming) {
        StreamingAsr streaming(config, config.models_dir, true);
        const auto stream = run_paced_stream(audio, streaming);
        report.streaming_p50_ms = percentile(stream.feed_latency_ms, 0.50);
        report.streaming_p95_ms = percentile(stream.feed_latency_ms, 0.95);
        report.streaming_p99_ms = percentile(stream.feed_latency_ms, 0.99);
        report.first_text_ms = stream.first_text_ms;
        report.streaming_event_count = stream.events.size();
    }

    report.peak_private_bytes = memory.stop();
    return report;
}

void write_benchmark_atomic(
    const BenchmarkReport& report,
    const std::filesystem::path& output_directory
) {
    std::filesystem::create_directories(output_directory);
    nlohmann::json json{
        {"schema_version", 1},
        {"audio_ms", report.audio_ms},
        {"decode_ms", report.decode_ms},
        {"cold_model_ready_ms", report.cold_model_ready_ms},
        {"warm_model_ready_ms", report.warm_model_ready_ms},
        {"offline_inference_ms", report.offline_inference_ms},
        {"offline_rtf", report.offline_rtf},
        {"offline_realtime_multiple", report.offline_realtime_multiple},
        {"peak_private_bytes", report.peak_private_bytes},
        {"package_bytes", report.package_bytes},
        {"streaming_p50_ms", report.streaming_p50_ms},
        {"streaming_p95_ms", report.streaming_p95_ms},
        {"streaming_p99_ms", report.streaming_p99_ms},
        {"first_text_ms", report.first_text_ms},
        {"streaming_event_count", report.streaming_event_count},
        {"fp32_normalized_difference", report.fp32_normalized_difference},
        {"baseline_normalized_difference", report.baseline_normalized_difference},
        {"candidate_text_sha256", report.candidate_text_sha256},
        {"fp32_text_sha256", report.fp32_text_sha256},
        {"baseline_text_sha256", report.baseline_text_sha256},
        {"hardware", report.hardware},
        {"thread_count", report.thread_count},
        {"model_manifest_digest", report.model_manifest_digest},
    };
    atomic_write(output_directory / "benchmark.json", json.dump(2) + '\n');
}

}  // namespace portable
