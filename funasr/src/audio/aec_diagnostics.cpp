#include "funasr_portable/aec_diagnostics.hpp"
#include "funasr_portable/capture.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <cwctype>
#include <fstream>
#include <iomanip>
#include <limits>
#include <locale>
#include <map>
#include <memory>
#include <mutex>
#include <sstream>
#include <stdexcept>
#include <string>
#include <system_error>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#endif

namespace portable {
namespace {

std::string stable_double(double value) {
    std::ostringstream output;
    output.imbue(std::locale::classic());
    output << std::setprecision(std::numeric_limits<double>::max_digits10) << value;
    return output.str();
}

void write_u16(std::ostream& output, std::uint16_t value) {
    output.put(static_cast<char>(value & 0xff));
    output.put(static_cast<char>((value >> 8) & 0xff));
}

void write_u32(std::ostream& output, std::uint32_t value) {
    for (int shift = 0; shift < 32; shift += 8) {
        output.put(static_cast<char>((value >> shift) & 0xff));
    }
}

void write_wav_header(std::ostream& output, std::uint32_t data_bytes) {
    output.write("RIFF", 4);
    write_u32(output, 36 + data_bytes);
    output.write("WAVEfmt ", 8);
    write_u32(output, 16);
    write_u16(output, 1);
    write_u16(output, 1);
    write_u32(output, 16000);
    write_u32(output, 16000 * 2);
    write_u16(output, 2);
    write_u16(output, 16);
    output.write("data", 4);
    write_u32(output, data_bytes);
}

void atomic_replace(
    const std::filesystem::path& temporary,
    const std::filesystem::path& final
) {
#ifdef _WIN32
    if (!MoveFileExW(
            temporary.c_str(), final.c_str(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH
        )) {
        throw std::system_error(
            static_cast<int>(GetLastError()), std::system_category(),
            "cannot publish AEC diagnostic artifact"
        );
    }
#else
    std::filesystem::rename(temporary, final);
#endif
}

std::filesystem::path canonical_publication_directory(
    const std::filesystem::path& output
) {
    auto canonical = std::filesystem::weakly_canonical(output);
#ifdef _WIN32
    auto native = canonical.native();
    std::transform(native.begin(), native.end(), native.begin(), [](wchar_t value) {
        return static_cast<wchar_t>(std::towlower(value));
    });
    canonical = std::filesystem::path(std::move(native));
#endif
    return canonical;
}

std::shared_ptr<std::mutex> publication_mutex_for(
    const std::filesystem::path& output
) {
    static std::mutex registry_mutex;
    static std::map<std::filesystem::path, std::weak_ptr<std::mutex>> registry;

    const auto key = canonical_publication_directory(output);
    std::lock_guard lock(registry_mutex);
    auto& weak = registry[key];
    if (auto existing = weak.lock()) return existing;

    auto created = std::make_shared<std::mutex>();
    weak = created;
    for (auto current = registry.begin(); current != registry.end();) {
        if (current->first != key && current->second.expired()) {
            current = registry.erase(current);
        } else {
            ++current;
        }
    }
    return created;
}

class WavWriter {
public:
    explicit WavWriter(std::filesystem::path temporary)
        : temporary_(std::move(temporary)),
          stream_(temporary_, std::ios::binary | std::ios::in |
              std::ios::out | std::ios::trunc) {
        if (!stream_) throw std::runtime_error("cannot create AEC diagnostic WAV");
        write_wav_header(stream_, 0);
        if (!stream_) {
            stream_.close();
            std::error_code error;
            std::filesystem::remove(temporary_, error);
            throw std::runtime_error("cannot initialize AEC diagnostic WAV");
        }
    }

    void write(const AecBlock& block, std::size_t count) {
        count = std::min(count, block.size());
        for (std::size_t index = 0; index < count; ++index) {
            write_u16(stream_, static_cast<std::uint16_t>(block[index]));
        }
        data_bytes_ += static_cast<std::uint32_t>(count * sizeof(std::int16_t));
        if (!stream_) throw std::runtime_error("failed to write AEC diagnostic WAV");
    }

    void prepare() {
        stream_.seekp(0);
        write_wav_header(stream_, data_bytes_);
        stream_.flush();
        stream_.close();
        if (!stream_) throw std::runtime_error("failed to finalize AEC diagnostic WAV");
    }

    const std::filesystem::path& temporary() const noexcept { return temporary_; }
    void published() noexcept { published_ = true; }

    ~WavWriter() {
        stream_.close();
        if (!published_) {
            std::error_code error;
            std::filesystem::remove(temporary_, error);
        }
    }

private:
    std::filesystem::path temporary_;
    std::fstream stream_;
    std::uint32_t data_bytes_{};
    bool published_{false};
};

class WavAecDiagnostics final : public IAecDiagnosticSink {
public:
    WavAecDiagnostics(std::filesystem::path output, int initial_delay_ms)
        : output_(std::move(output)),
          initial_delay_ms_(initial_delay_ms) {
        reset();
    }

    void reset() override {
        std::filesystem::create_directories(output_);
        const auto suffix = next_session_suffix();
        std::array<std::unique_ptr<WavWriter>, 4> next_writers;
        for (std::size_t index = 0; index < artifact_names_.size(); ++index) {
            next_writers[index] = std::make_unique<WavWriter>(
                output_ / (std::string(artifact_names_[index]) + suffix)
            );
        }
        writers_ = std::move(next_writers);
        temporary_log_ = output_ / (std::string("aec-run.log") + suffix);
        publication_suffix_ = suffix + ".backup";
        active_ = true;
        finished_ = false;
    }

    void abort() noexcept override {
        for (auto& writer : writers_) writer.reset();
        std::error_code error;
        std::filesystem::remove(temporary_log_, error);
        active_ = false;
    }

    void record(const AecDiagnosticFrame& frame) override {
        if (!active_) throw std::logic_error("AEC diagnostics session is not active");
        writers_[0]->write(frame.system, frame.logical_samples);
        writers_[1]->write(frame.microphone_raw, frame.logical_samples);
        writers_[2]->write(frame.microphone_clean, frame.logical_samples);
        writers_[3]->write(frame.mixed, frame.logical_samples);
    }

    void finish(const AecDiagnosticStats& stats) override {
        finish(stats, {});
    }

    void finish(
        const AecDiagnosticStats& stats,
        const ConferenceSynchronizationStats& synchronization
    ) override {
        if (finished_) return;
        if (!active_) throw std::logic_error("AEC diagnostics session is not active");
        try {
            for (auto& writer : writers_) writer->prepare();

            std::ofstream log(temporary_log_, std::ios::trunc);
            if (!log) throw std::runtime_error("cannot create AEC diagnostic log");
            log.imbue(std::locale::classic());
            log << "enabled=true\n"
                << "initial_delay_ms=" << initial_delay_ms_ << '\n'
                << "processed_blocks=" << stats.processed_blocks << '\n'
                << "render_rms=" << stats.render_rms << '\n'
                << "capture_input_rms=" << stats.capture_input_rms << '\n'
                << "capture_output_rms=" << stats.capture_output_rms << '\n'
                << "processing_failures=" << stats.processing_failures << '\n'
                << "microphone_native_timestamp="
                << (synchronization.microphone.native_timestamp ? "true" : "false")
                << '\n'
                << "system_native_timestamp="
                << (synchronization.system.native_timestamp ? "true" : "false")
                << '\n'
                << "microphone_initial_offset_samples="
                << synchronization.microphone.initial_offset_samples << '\n'
                << "system_initial_offset_samples="
                << synchronization.system.initial_offset_samples << '\n'
                << "microphone_drift_ppm="
                << stable_double(synchronization.microphone.estimated_drift_ppm)
                << '\n'
                << "system_drift_ppm="
                << stable_double(synchronization.system.estimated_drift_ppm) << '\n'
                << "microphone_correction_samples="
                << synchronization.microphone.correction_samples << '\n'
                << "system_correction_samples="
                << synchronization.system.correction_samples << '\n'
                << "microphone_gap_samples="
                << synchronization.microphone.gap_samples << '\n'
                << "system_gap_samples=" << synchronization.system.gap_samples << '\n'
                << "microphone_overlap_samples="
                << synchronization.microphone.overlap_samples << '\n'
                << "system_overlap_samples="
                << synchronization.system.overlap_samples << '\n';
            log.flush();
            if (!log) throw std::runtime_error("failed to write AEC diagnostic log");
            log.close();
            publish();
        } catch (...) {
            abort();
            throw;
        }
        active_ = false;
        finished_ = true;
    }

private:
    static std::string next_session_suffix() {
        static std::atomic_uint64_t next_session{0};
        return ".session-" + std::to_string(
            next_session.fetch_add(1, std::memory_order_relaxed) + 1
        ) + ".tmp";
    }

    void publish() {
        const auto directory_mutex = publication_mutex_for(output_);
        std::lock_guard publication_lock(*directory_mutex);
        std::array<std::filesystem::path, 5> temporary;
        std::array<std::filesystem::path, 5> final;
        std::array<std::filesystem::path, 5> backup;
        for (std::size_t index = 0; index < writers_.size(); ++index) {
            temporary[index] = writers_[index]->temporary();
            final[index] = output_ / artifact_names_[index];
            backup[index] = output_ /
                (std::string(artifact_names_[index]) + publication_suffix_);
        }
        temporary.back() = temporary_log_;
        final.back() = output_ / "aec-run.log";
        backup.back() = output_ / (std::string("aec-run.log") + publication_suffix_);

        std::array<bool, 5> backed_up{};
        std::array<bool, 5> published{};
        try {
            for (std::size_t index = 0; index < final.size(); ++index) {
                if (std::filesystem::exists(final[index])) {
                    std::filesystem::copy_file(
                        final[index], backup[index],
                        std::filesystem::copy_options::overwrite_existing
                    );
                    backed_up[index] = true;
                }
            }
            for (std::size_t index = 0; index < final.size(); ++index) {
                atomic_replace(temporary[index], final[index]);
                published[index] = true;
                if (index < writers_.size()) writers_[index]->published();
            }
            for (std::size_t index = 0; index < backup.size(); ++index) {
                if (backed_up[index]) {
                    std::error_code error;
                    std::filesystem::remove(backup[index], error);
                }
            }
        } catch (...) {
            for (std::size_t index = 0; index < final.size(); ++index) {
                std::error_code error;
                if (backed_up[index]) {
                    try {
                        atomic_replace(backup[index], final[index]);
                    } catch (...) {
                    }
                } else if (published[index]) {
                    std::filesystem::remove(final[index], error);
                }
            }
            throw;
        }
    }

    static constexpr std::array<const char*, 4> artifact_names_{
        "aec-system.wav", "aec-microphone-raw.wav",
        "aec-microphone-clean.wav", "aec-mixed.wav",
    };
    std::filesystem::path output_;
    std::filesystem::path temporary_log_;
    std::string publication_suffix_;
    int initial_delay_ms_{};
    std::array<std::unique_ptr<WavWriter>, 4> writers_;
    bool active_{false};
    bool finished_{false};
};

}  // namespace

std::unique_ptr<IAecDiagnosticSink> make_wav_aec_diagnostics(
    const std::filesystem::path& output_directory,
    bool enabled,
    int initial_delay_ms
) {
    if (!enabled) return nullptr;
    return std::make_unique<WavAecDiagnostics>(output_directory, initial_delay_ms);
}

}  // namespace portable
