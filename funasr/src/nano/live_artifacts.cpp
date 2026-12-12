#include "funasr_portable/live_artifacts.hpp"
#include "funasr_portable/cloud_capture.hpp"
#include "funasr_portable/session_lease.hpp"
#include "funasr_portable/live_m4a_writer.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <cstdint>
#include <fstream>
#include <initializer_list>
#include <limits>
#include <set>
#include <stdexcept>
#include <string_view>
#include <vector>

#include <nlohmann/json.hpp>

#include "funasr_portable/hash.hpp"
#include "funasr_portable/m4a_export.hpp"
#include "funasr_portable/pcm_wav.hpp"

#include "../atomic_file.hpp"

#ifdef _WIN32
#include <Windows.h>
#endif

namespace portable {
namespace {

constexpr auto manifest_name = "artifacts.json";
constexpr auto temporary_manifest_name = "artifacts.json.tmp";
constexpr auto m4a_provenance_name = ".recording.m4a.provenance.json";
constexpr auto temporary_m4a_provenance_name =
    ".recording.m4a.provenance.json.tmp";
constexpr std::uintmax_t maximum_manifest_bytes = 64U * 1024U;
constexpr std::size_t maximum_manifest_artifacts = 16;

template <typename Character>
bool has_temporary_suffix(std::basic_string_view<Character> filename) {
    if (filename.size() < 4 || filename[filename.size() - 4] != static_cast<Character>('.')) {
        return false;
    }
    const auto equals_ascii_ignore_case = [](Character value, Character expected) {
        return value == expected || value == static_cast<Character>(expected - 'a' + 'A');
    };
    return equals_ascii_ignore_case(filename[filename.size() - 3], static_cast<Character>('t')) &&
        equals_ascii_ignore_case(filename[filename.size() - 2], static_cast<Character>('m')) &&
        equals_ascii_ignore_case(filename[filename.size() - 1], static_cast<Character>('p'));
}

bool is_native_path_separator(std::filesystem::path::value_type value) {
#ifdef _WIN32
    return value == L'/' || value == L'\\';
#else
    return value == '/';
#endif
}

bool has_ambiguous_native_separators(const std::filesystem::path::string_type& path) {
    bool previous_was_separator{};
    for (const auto character : path) {
        const auto is_separator = is_native_path_separator(character);
        if (is_separator && previous_was_separator) return true;
        previous_was_separator = is_separator;
    }
    return previous_was_separator;
}

bool ascii_equal_ignore_case(std::u8string_view left, std::u8string_view right) {
    if (left.size() != right.size()) return false;
    for (std::size_t index = 0; index < left.size(); ++index) {
        auto left_character = left[index];
        auto right_character = right[index];
        if (left_character >= u8'A' && left_character <= u8'Z') {
            left_character += u8'a' - u8'A';
        }
        if (right_character >= u8'A' && right_character <= u8'Z') {
            right_character += u8'a' - u8'A';
        }
        if (left_character != right_character) return false;
    }
    return true;
}

bool is_reserved_windows_device_name(const std::filesystem::path& component) {
    const auto name = component.generic_u8string();
    const auto extension = name.find(u8'.');
    auto basename = name.substr(0, extension);
    while (!basename.empty() && (basename.back() == u8'.' || basename.back() == u8' ')) {
        basename.pop_back();
    }
    if (ascii_equal_ignore_case(basename, u8"CON") ||
        ascii_equal_ignore_case(basename, u8"PRN") ||
        ascii_equal_ignore_case(basename, u8"AUX") ||
        ascii_equal_ignore_case(basename, u8"NUL") ||
        ascii_equal_ignore_case(basename, u8"CONIN$") ||
        ascii_equal_ignore_case(basename, u8"CONOUT$")) {
        return true;
    }
    if (basename.size() < 4) {
        return false;
    }
    const auto prefix = basename.substr(0, 3);
    if (!ascii_equal_ignore_case(prefix, u8"COM") &&
        !ascii_equal_ignore_case(prefix, u8"LPT")) {
        return false;
    }
    const auto suffix = basename.substr(3);
    return (suffix.size() == 1 && suffix.front() >= u8'1' && suffix.front() <= u8'9') ||
        suffix == u8"\u00b9" || suffix == u8"\u00b2" || suffix == u8"\u00b3";
}

#ifdef _WIN32
bool is_safe_windows_component(const std::filesystem::path& component) {
    const auto& name = component.native();
    if (name.empty() || name.back() == L'.' || name.back() == L' ') return false;
    for (const auto character : name) {
        if (character <= 0x1f || character == L'<' || character == L'>' ||
            character == L':' || character == L'"' || character == L'/' ||
            character == L'\\' || character == L'|' || character == L'?' ||
            character == L'*') {
            return false;
        }
    }
    return true;
}
#endif

bool is_safe_relative_path(const std::filesystem::path& path) {
    if (path.empty() || path.is_absolute() || path.has_root_name() || path.has_root_directory()) {
        return false;
    }
    const auto& native_path = path.native();
    if (native_path.find(std::filesystem::path::value_type{}) != native_path.npos) {
        return false;
    }
    if (has_ambiguous_native_separators(native_path)) return false;
    const auto filename = path.filename().native();
    const auto filename_view = std::basic_string_view<std::filesystem::path::value_type>(
        filename.data(), filename.size()
    );
    if (path.lexically_normal() != path || has_temporary_suffix(filename_view)) {
        return false;
    }
    for (const auto& component : path) {
        if (component == "." || component == "..") return false;
        if (is_reserved_windows_device_name(component)) return false;
#ifdef _WIN32
        if (!is_safe_windows_component(component)) return false;
#endif
    }
    return true;
}

struct PathLess {
    bool operator()(
        const std::filesystem::path& left,
        const std::filesystem::path& right
    ) const {
#ifdef _WIN32
        const auto left_name = left.generic_wstring();
        const auto right_name = right.generic_wstring();
        const auto result = CompareStringOrdinal(
            left_name.c_str(), -1, right_name.c_str(), -1, TRUE
        );
        if (result == 0) {
            throw std::runtime_error("cannot compare live artifact paths");
        }
        return result == CSTR_LESS_THAN;
#else
        return left.generic_string() < right.generic_string();
#endif
    }
};

bool is_utf8_continuation_byte(unsigned char value) {
    return value >= 0x80U && value <= 0xbfU;
}

bool is_valid_utf8(std::string_view value) {
    for (std::size_t index = 0; index < value.size();) {
        const auto first = static_cast<unsigned char>(value[index]);
        if (first <= 0x7fU) {
            ++index;
            continue;
        }
        if (first >= 0xc2U && first <= 0xdfU && index + 1 < value.size() &&
            is_utf8_continuation_byte(static_cast<unsigned char>(value[index + 1]))) {
            index += 2;
            continue;
        }
        if (first == 0xe0U && index + 2 < value.size() &&
            static_cast<unsigned char>(value[index + 1]) >= 0xa0U &&
            static_cast<unsigned char>(value[index + 1]) <= 0xbfU &&
            is_utf8_continuation_byte(static_cast<unsigned char>(value[index + 2]))) {
            index += 3;
            continue;
        }
        if (((first >= 0xe1U && first <= 0xecU) || (first >= 0xeeU && first <= 0xefU)) &&
            index + 2 < value.size() &&
            is_utf8_continuation_byte(static_cast<unsigned char>(value[index + 1])) &&
            is_utf8_continuation_byte(static_cast<unsigned char>(value[index + 2]))) {
            index += 3;
            continue;
        }
        if (first == 0xedU && index + 2 < value.size() &&
            static_cast<unsigned char>(value[index + 1]) >= 0x80U &&
            static_cast<unsigned char>(value[index + 1]) <= 0x9fU &&
            is_utf8_continuation_byte(static_cast<unsigned char>(value[index + 2]))) {
            index += 3;
            continue;
        }
        if (first == 0xf0U && index + 3 < value.size() &&
            static_cast<unsigned char>(value[index + 1]) >= 0x90U &&
            static_cast<unsigned char>(value[index + 1]) <= 0xbfU &&
            is_utf8_continuation_byte(static_cast<unsigned char>(value[index + 2])) &&
            is_utf8_continuation_byte(static_cast<unsigned char>(value[index + 3]))) {
            index += 4;
            continue;
        }
        if (first >= 0xf1U && first <= 0xf3U && index + 3 < value.size() &&
            is_utf8_continuation_byte(static_cast<unsigned char>(value[index + 1])) &&
            is_utf8_continuation_byte(static_cast<unsigned char>(value[index + 2])) &&
            is_utf8_continuation_byte(static_cast<unsigned char>(value[index + 3]))) {
            index += 4;
            continue;
        }
        if (first == 0xf4U && index + 3 < value.size() &&
            static_cast<unsigned char>(value[index + 1]) >= 0x80U &&
            static_cast<unsigned char>(value[index + 1]) <= 0x8fU &&
            is_utf8_continuation_byte(static_cast<unsigned char>(value[index + 2])) &&
            is_utf8_continuation_byte(static_cast<unsigned char>(value[index + 3]))) {
            index += 4;
            continue;
        }
        return false;
    }
    return true;
}

std::string path_to_utf8(const std::filesystem::path& path) {
    const auto encoded = path.generic_u8string();
    const std::string value(
        reinterpret_cast<const char*>(encoded.data()), encoded.size()
    );
    if (!is_valid_utf8(value)) {
        throw std::invalid_argument("live artifact path is not valid UTF-8");
    }
    return value;
}

std::filesystem::path path_from_utf8(const std::string& value) {
    if (!is_valid_utf8(value)) {
        throw std::runtime_error("invalid UTF-8 live artifact path");
    }
    std::u8string encoded;
    encoded.reserve(value.size());
    for (const unsigned char byte : value) {
        encoded.push_back(static_cast<char8_t>(byte));
    }
    return std::filesystem::path(encoded);
}

int strict_json_int(const nlohmann::json& value) {
    if (value.is_number_integer()) {
        const auto number = value.get<nlohmann::json::number_integer_t>();
        if (number < std::numeric_limits<int>::min() ||
            number > std::numeric_limits<int>::max()) {
            throw std::runtime_error("invalid live artifact manifest JSON");
        }
        return static_cast<int>(number);
    }
    if (value.is_number_unsigned()) {
        const auto number = value.get<nlohmann::json::number_unsigned_t>();
        if (number > static_cast<nlohmann::json::number_unsigned_t>(
                std::numeric_limits<int>::max()
            )) {
            throw std::runtime_error("invalid live artifact manifest JSON");
        }
        return static_cast<int>(number);
    }
    throw std::runtime_error("invalid live artifact manifest JSON");
}

std::uint64_t strict_json_uint64(const nlohmann::json& value) {
    if (!value.is_number_unsigned()) {
        throw std::runtime_error("invalid live artifact manifest JSON");
    }
    return value.get<nlohmann::json::number_unsigned_t>();
}

bool is_lower_hex_sha256(const std::string& value) {
    return value.size() == 64 && std::all_of(value.begin(), value.end(), [](unsigned char character) {
        return std::isdigit(character) != 0 || (character >= 'a' && character <= 'f');
    });
}

void validate_manifest(const LiveArtifactManifest& manifest) {
    if (manifest.schema_version != 1) {
        throw std::invalid_argument("unsupported live artifact manifest schema version");
    }
    if (manifest.session_id.empty()) {
        throw std::invalid_argument("live artifact manifest session id is empty");
    }
    if (manifest.artifacts.size() > maximum_manifest_artifacts) {
        throw std::invalid_argument(
            "live artifact manifest contains too many artifacts"
        );
    }

    std::set<std::filesystem::path, PathLess> paths;
    for (const auto& artifact : manifest.artifacts) {
        if (artifact.role.empty() || artifact.source.empty() || artifact.container.empty() ||
            artifact.codec.empty()) {
            throw std::invalid_argument("live artifact manifest contains an empty descriptor");
        }
        if (!is_safe_relative_path(artifact.path)) {
            throw std::invalid_argument("live artifact manifest contains an unsafe path");
        }
        if (!paths.insert(artifact.path).second) {
            throw std::invalid_argument("live artifact manifest contains a duplicate path");
        }
        if (artifact.sample_rate <= 0 || artifact.channels <= 0) {
            throw std::invalid_argument("live artifact manifest contains invalid audio geometry");
        }
        if (!is_lower_hex_sha256(artifact.sha256)) {
            throw std::invalid_argument("live artifact manifest contains an invalid sha256");
        }
    }
}

void require_exact_keys(
    const nlohmann::json& value,
    std::initializer_list<const char*> keys
) {
    if (!value.is_object() || value.size() != keys.size()) {
        throw std::runtime_error("invalid live artifact manifest JSON");
    }
    for (const auto* key : keys) {
        if (!value.contains(key)) throw std::runtime_error("invalid live artifact manifest JSON");
    }
}

nlohmann::json to_json(const LiveArtifact& artifact) {
    return {
        {"role", artifact.role},
        {"source", artifact.source},
        {"path", path_to_utf8(artifact.path)},
        {"container", artifact.container},
        {"codec", artifact.codec},
        {"sample_rate", artifact.sample_rate},
        {"channels", artifact.channels},
        {"duration_samples", artifact.duration_samples},
        {"byte_size", artifact.byte_size},
        {"sha256", artifact.sha256},
    };
}

LiveArtifact artifact_from_json(const nlohmann::json& value) {
    require_exact_keys(value, {
        "role", "source", "path", "container", "codec", "sample_rate", "channels",
        "duration_samples", "byte_size", "sha256",
    });
    return {
        .role = value.at("role").get<std::string>(),
        .source = value.at("source").get<std::string>(),
        .path = path_from_utf8(value.at("path").get<std::string>()),
        .container = value.at("container").get<std::string>(),
        .codec = value.at("codec").get<std::string>(),
        .sample_rate = strict_json_int(value.at("sample_rate")),
        .channels = strict_json_int(value.at("channels")),
        .duration_samples = strict_json_uint64(value.at("duration_samples")),
        .byte_size = strict_json_uint64(value.at("byte_size")),
        .sha256 = value.at("sha256").get<std::string>(),
    };
}

nlohmann::json to_json(const LiveArtifactManifest& manifest) {
    nlohmann::json artifacts = nlohmann::json::array();
    for (const auto& artifact : manifest.artifacts) artifacts.push_back(to_json(artifact));
    return {
        {"schema_version", manifest.schema_version},
        {"session_id", manifest.session_id},
        {"artifacts", std::move(artifacts)},
    };
}

LiveArtifactManifest manifest_from_json(const nlohmann::json& value) {
    require_exact_keys(value, {"schema_version", "session_id", "artifacts"});
    if (!value.at("artifacts").is_array()) {
        throw std::runtime_error("invalid live artifact manifest JSON");
    }
    if (value.at("artifacts").size() > maximum_manifest_artifacts) {
        throw std::runtime_error(
            "live artifact manifest contains too many artifacts"
        );
    }

    LiveArtifactManifest manifest{
        .schema_version = strict_json_int(value.at("schema_version")),
        .session_id = value.at("session_id").get<std::string>(),
    };
    for (const auto& artifact : value.at("artifacts")) {
        manifest.artifacts.push_back(artifact_from_json(artifact));
    }
    validate_manifest(manifest);
    return manifest;
}

struct M4aProvenance {
    int schema_version{1};
    std::string session_id;
    std::vector<LiveArtifact> inputs;
    bool operator==(const M4aProvenance&) const = default;
};

std::optional<M4aProvenance> load_m4a_provenance(
    const std::filesystem::path& session_directory
) {
    try {
        const auto path = session_directory / m4a_provenance_name;
        if (!std::filesystem::is_regular_file(path) ||
            std::filesystem::file_size(path) > maximum_manifest_bytes) {
            return std::nullopt;
        }
        std::ifstream input(path, std::ios::binary);
        const auto value = nlohmann::json::parse(input);
        require_exact_keys(value, {"schema_version", "session_id", "inputs"});
        if (strict_json_int(value.at("schema_version")) != 1 ||
            !value.at("inputs").is_array() || value.at("inputs").empty() ||
            value.at("inputs").size() > 2) {
            return std::nullopt;
        }
        M4aProvenance provenance{
            .session_id = value.at("session_id").get<std::string>(),
        };
        for (const auto& input_artifact : value.at("inputs")) {
            provenance.inputs.push_back(artifact_from_json(input_artifact));
        }
        LiveArtifactManifest validation{
            .session_id = provenance.session_id,
            .artifacts = provenance.inputs,
        };
        validate_manifest(validation);
        if (std::any_of(
                provenance.inputs.begin(), provenance.inputs.end(),
                [](const auto& artifact) {
                    return artifact.role != "authoritative" ||
                        artifact.container != "pcm" || artifact.codec != "pcm_s16le";
                }
            )) {
            return std::nullopt;
        }
        return provenance;
    } catch (const std::exception&) {
        return std::nullopt;
    }
}

void commit_m4a_provenance(
    const std::filesystem::path& session_directory,
    const M4aProvenance& provenance
) {
    nlohmann::json inputs = nlohmann::json::array();
    for (const auto& input : provenance.inputs) inputs.push_back(to_json(input));
    auto serialized = nlohmann::json({
        {"schema_version", provenance.schema_version},
        {"session_id", provenance.session_id},
        {"inputs", std::move(inputs)},
    }).dump(2);
    serialized.push_back('\n');
    if (serialized.size() > maximum_manifest_bytes) {
        throw std::runtime_error("M4A provenance exceeds size limit");
    }
    const auto destination = session_directory / m4a_provenance_name;
    const auto temporary = session_directory / temporary_m4a_provenance_name;
    std::error_code ignored;
    std::filesystem::remove(temporary, ignored);
    try {
        std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
        if (!output) throw std::runtime_error("cannot open M4A provenance for write");
        output.write(serialized.data(), static_cast<std::streamsize>(serialized.size()));
        output.flush();
        if (!output) throw std::runtime_error("cannot write M4A provenance");
        output.close();
        detail::flush_file(
            temporary, "cannot open M4A provenance for flush",
            "cannot flush M4A provenance"
        );
        detail::replace_file(
            temporary, destination, "cannot publish M4A provenance"
        );
        detail::flush_directory(
            session_directory,
            "cannot open live artifact directory for flush",
            "cannot flush live artifact directory"
        );
    } catch (...) {
        std::filesystem::remove(temporary, ignored);
        throw;
    }
}

std::uint16_t read_u16_le(
    const std::array<unsigned char, 44>& bytes,
    std::size_t offset
) {
    return static_cast<std::uint16_t>(bytes[offset]) |
        (static_cast<std::uint16_t>(bytes[offset + 1]) << 8U);
}

std::uint32_t read_u32_le(
    const std::array<unsigned char, 44>& bytes,
    std::size_t offset
) {
    return static_cast<std::uint32_t>(bytes[offset]) |
        (static_cast<std::uint32_t>(bytes[offset + 1]) << 8U) |
        (static_cast<std::uint32_t>(bytes[offset + 2]) << 16U) |
        (static_cast<std::uint32_t>(bytes[offset + 3]) << 24U);
}

bool wav_matches_pcm(
    const std::filesystem::path& pcm_path,
    const std::filesystem::path& wav_path,
    std::uint64_t expected_samples,
    int sample_rate
) {
    try {
        const auto pcm_bytes = expected_samples * sizeof(std::int16_t);
        if (!std::filesystem::is_regular_file(pcm_path) ||
            std::filesystem::file_size(pcm_path) != pcm_bytes ||
            !std::filesystem::is_regular_file(wav_path) ||
            std::filesystem::file_size(wav_path) != pcm_bytes + 44ULL) {
            return false;
        }
        std::ifstream pcm(pcm_path, std::ios::binary);
        std::ifstream wav(wav_path, std::ios::binary);
        std::array<unsigned char, 44> header{};
        wav.read(reinterpret_cast<char*>(header.data()), header.size());
        if (wav.gcount() != static_cast<std::streamsize>(header.size()) ||
            !std::equal(header.begin(), header.begin() + 4, "RIFF") ||
            read_u32_le(header, 4) != pcm_bytes + 36ULL ||
            !std::equal(header.begin() + 8, header.begin() + 12, "WAVE") ||
            !std::equal(header.begin() + 12, header.begin() + 16, "fmt ") ||
            read_u32_le(header, 16) != 16 || read_u16_le(header, 20) != 1 ||
            read_u16_le(header, 22) != 1 ||
            read_u32_le(header, 24) != static_cast<std::uint32_t>(sample_rate) ||
            read_u32_le(header, 28) != static_cast<std::uint32_t>(sample_rate * 2) ||
            read_u16_le(header, 32) != 2 || read_u16_le(header, 34) != 16 ||
            !std::equal(header.begin() + 36, header.begin() + 40, "data") ||
            read_u32_le(header, 40) != pcm_bytes) {
            return false;
        }
        std::array<char, 64 * 1024> pcm_buffer{};
        std::array<char, 64 * 1024> wav_buffer{};
        while (pcm) {
            pcm.read(pcm_buffer.data(), static_cast<std::streamsize>(pcm_buffer.size()));
            const auto count = pcm.gcount();
            wav.read(wav_buffer.data(), count);
            if (wav.gcount() != count || !std::equal(
                    pcm_buffer.begin(), pcm_buffer.begin() + count, wav_buffer.begin()
                )) {
                return false;
            }
        }
        return pcm.eof() && wav.peek() == std::char_traits<char>::eof();
    } catch (const std::filesystem::filesystem_error&) {
        return false;
    }
}

void require_authoritative_pcm(
    const std::filesystem::path& path,
    std::uint64_t duration_samples
) {
    if (duration_samples > (std::numeric_limits<std::uint64_t>::max() / 2ULL)) {
        throw std::runtime_error("PCM recording length exceeds supported range");
    }
    if (!std::filesystem::is_regular_file(path)) {
        throw std::runtime_error("PCM recording does not exist");
    }
    const auto bytes = std::filesystem::file_size(path);
    if ((bytes % sizeof(std::int16_t)) != 0) {
        throw std::runtime_error("PCM recording ends with an incomplete sample");
    }
    if (bytes != duration_samples * sizeof(std::int16_t)) {
        throw std::runtime_error("PCM recording length does not match live session");
    }
}

LiveArtifact make_artifact(
    std::string role,
    std::string source,
    std::filesystem::path relative_path,
    std::string container,
    std::string codec,
    int sample_rate,
    std::uint64_t duration_samples,
    const std::filesystem::path& session_directory
) {
    const auto path = session_directory / relative_path;
    return {
        .role = std::move(role),
        .source = std::move(source),
        .path = std::move(relative_path),
        .container = std::move(container),
        .codec = std::move(codec),
        .sample_rate = sample_rate,
        .channels = 1,
        .duration_samples = duration_samples,
        .byte_size = std::filesystem::file_size(path),
        .sha256 = sha256_file(path),
    };
}

bool artifact_descriptor_matches(
    const LiveArtifact& artifact,
    std::string_view role,
    std::string_view source,
    const std::filesystem::path& path,
    std::string_view container,
    std::string_view codec,
    int sample_rate,
    std::uint64_t duration_samples
) {
    return artifact.role == role && artifact.source == source &&
        artifact.path == path && artifact.container == container &&
        artifact.codec == codec && artifact.sample_rate == sample_rate &&
        artifact.channels == 1 && artifact.duration_samples == duration_samples;
}

const LiveArtifact* prior_m4a_with_authoritative_provenance(
    const std::optional<LiveArtifactManifest>& previous,
    const std::optional<M4aProvenance>& previous_provenance,
    const NanoSessionSnapshot& snapshot,
    const std::vector<LiveArtifact>& authoritative_inputs,
    std::string_view source
) {
    if (!previous || previous->session_id != snapshot.session_id ||
        !previous_provenance ||
        previous_provenance->session_id != snapshot.session_id ||
        previous_provenance->inputs != authoritative_inputs) return nullptr;
    const auto found = std::find_if(
        previous->artifacts.begin(), previous->artifacts.end(),
        [&](const auto& artifact) {
            return artifact_descriptor_matches(
                artifact, "playback", source, "recording.m4a", "m4a", "aac",
                snapshot.sample_rate, snapshot.captured_end_sample
            );
        }
    );
    return found == previous->artifacts.end() ? nullptr : &*found;
}

bool reusable_m4a(
    const std::filesystem::path& path,
    std::uint64_t duration_samples,
    const LiveArtifact* previous
) {
    try {
        if (!previous) return false;
        const auto verified = verify_m4a_export(path, duration_samples);
        return previous->byte_size == verified.byte_size &&
            previous->sha256 == sha256_file(path);
    } catch (const std::exception&) {
        return false;
    }
}

void remove_obsolete_wav_artifacts(
    const std::filesystem::path& session_directory
) {
    bool removed_any = false;
    for (const auto* relative : {
             "recording-microphone.wav",
             "recording-microphone.wav.tmp",
             "recording-system.wav",
             "recording-system.wav.tmp",
         }) {
        const auto path = session_directory / relative;
        std::error_code remove_error;
        const auto removed = std::filesystem::remove(path, remove_error);
        if (remove_error) {
            throw std::runtime_error("cannot remove obsolete WAV artifact");
        }
        removed_any = removed_any || removed;
    }
    if (removed_any) {
        detail::flush_directory(
            session_directory,
            "cannot open live artifact directory for flush",
            "cannot flush live artifact directory"
        );
    }
}

}  // namespace

std::optional<LiveArtifactManifest> load_live_artifact_manifest(
    const std::filesystem::path& session_directory
) {
    const auto path = session_directory / manifest_name;
    if (!std::filesystem::exists(path)) return std::nullopt;
    const auto byte_size = std::filesystem::file_size(path);
    if (byte_size > maximum_manifest_bytes) {
        throw std::runtime_error("live artifact manifest exceeds size limit");
    }

    std::ifstream input(path, std::ios::binary);
    if (!input) throw std::runtime_error("cannot open live artifact manifest");
    std::string contents(static_cast<std::size_t>(byte_size), '\0');
    input.read(contents.data(), static_cast<std::streamsize>(contents.size()));
    if (input.gcount() != static_cast<std::streamsize>(contents.size())) {
        throw std::runtime_error("cannot read live artifact manifest");
    }
    if (input.peek() != std::char_traits<char>::eof()) {
        throw std::runtime_error("live artifact manifest exceeds size limit");
    }
    return manifest_from_json(nlohmann::json::parse(contents));
}

void commit_live_artifact_manifest(
    const std::filesystem::path& session_directory,
    const LiveArtifactManifest& manifest
) {
    validate_manifest(manifest);
    auto serialized = to_json(manifest).dump(2);
    serialized.push_back('\n');
    if (serialized.size() > maximum_manifest_bytes) {
        throw std::runtime_error("live artifact manifest exceeds size limit");
    }

    std::filesystem::create_directories(session_directory);
    const auto destination = session_directory / manifest_name;
    const auto temporary = session_directory / temporary_manifest_name;
    std::error_code ignored;
    std::filesystem::remove(temporary, ignored);

    try {
        std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
        if (!output) throw std::runtime_error("cannot open live artifact manifest for write");
        output.write(
            serialized.data(), static_cast<std::streamsize>(serialized.size())
        );
        output.flush();
        if (!output) throw std::runtime_error("cannot write live artifact manifest");
        output.close();
        detail::flush_file(
            temporary,
            "cannot open live artifact manifest for flush",
            "cannot flush live artifact manifest"
        );
        detail::replace_file(
            temporary, destination, "cannot publish live artifact manifest"
        );
        detail::flush_directory(
            session_directory,
            "cannot open live artifact directory for flush",
            "cannot flush live artifact directory"
        );
    } catch (...) {
        std::filesystem::remove(temporary, ignored);
        throw;
    }
}

static LiveArtifactPublication publish_artifacts(
    const std::filesystem::path& session_directory,
    LiveArtifactRequest request,
    bool cloud_capture
) {
    const auto inspection = NanoSessionStore::inspect(session_directory);
    const auto& snapshot = inspection.snapshot;
    if (cloud_capture) {
        if (!is_cloud_capture_session(session_directory) || !inspection.recoverable ||
            snapshot.state != NanoSessionState::capture_stopped) {
            throw std::runtime_error("cloud capture must be stopped before sealing");
        }
    } else if (snapshot.state != NanoSessionState::completed ||
        snapshot.vad_consumed_sample != snapshot.captured_end_sample) {
        throw std::runtime_error("live session must be fully recovered before sealing");
    }
    if (snapshot.source == NanoSessionSource::file) {
        throw std::runtime_error("file transcription sessions cannot be sealed as live audio");
    }

    const auto duration_samples = snapshot.captured_end_sample;
    const auto microphone_pcm = snapshot.source == NanoSessionSource::online
        ? session_directory / "audio-microphone.pcm"
        : session_directory / "audio.pcm";
    require_authoritative_pcm(microphone_pcm, duration_samples);
    std::optional<std::filesystem::path> system_pcm;
    if (snapshot.source == NanoSessionSource::online) {
        system_pcm = session_directory / "audio-system.pcm";
        require_authoritative_pcm(*system_pcm, duration_samples);
    }

    std::optional<LiveArtifactManifest> previous;
    try {
        previous = load_live_artifact_manifest(session_directory);
    } catch (const std::exception&) {
    }
    const auto previous_provenance = load_m4a_provenance(session_directory);

    LiveArtifactManifest manifest{
        .schema_version = 1,
        .session_id = snapshot.session_id,
    };
    const auto publish_wav = [&](
        std::string source,
        const std::filesystem::path& pcm,
        const std::filesystem::path& relative_wav
    ) {
        const auto wav = session_directory / relative_wav;
        if (!wav_matches_pcm(pcm, wav, duration_samples, snapshot.sample_rate)) {
            finalize_pcm16_wav(pcm, wav, snapshot.sample_rate, 1);
        }
        if (!wav_matches_pcm(pcm, wav, duration_samples, snapshot.sample_rate)) {
            throw std::runtime_error("published WAV does not match authoritative PCM");
        }
        manifest.artifacts.push_back(make_artifact(
            "authoritative", std::move(source), relative_wav, "wav", "pcm_s16le",
            snapshot.sample_rate, duration_samples, session_directory
        ));
    };

    if (request.mixed_m4a) {
        std::vector<LiveArtifact> authoritative_inputs;
        authoritative_inputs.push_back(make_artifact(
            "authoritative", "microphone", microphone_pcm.filename(), "pcm",
            "pcm_s16le", snapshot.sample_rate, duration_samples,
            session_directory
        ));
        if (system_pcm) {
            authoritative_inputs.push_back(make_artifact(
                "authoritative", "system", system_pcm->filename(), "pcm",
                "pcm_s16le", snapshot.sample_rate, duration_samples,
                session_directory
            ));
        }
        const auto playback_source = system_pcm ? "mixed" : "microphone";
        const auto m4a_path = session_directory / "recording.m4a";
        const auto* prior = prior_m4a_with_authoritative_provenance(
            previous, previous_provenance, snapshot, authoritative_inputs,
            playback_source
        );
        bool reusable = reusable_m4a(m4a_path, duration_samples, prior);
        if (!reusable && !prior) {
            const auto checkpoint = load_live_m4a_checkpoint(session_directory);
            try {
                reusable = checkpoint &&
                    checkpoint->session_id == snapshot.session_id &&
                    checkpoint->source == snapshot.source &&
                    checkpoint->duration_samples == duration_samples &&
                    checkpoint->m4a_byte_size == std::filesystem::file_size(m4a_path) &&
                    checkpoint->m4a_sha256 == sha256_file(m4a_path) &&
                    (snapshot.source == NanoSessionSource::online
                        ? checkpoint->microphone_pcm_sha256 ==
                              std::optional<std::string>{sha256_file(microphone_pcm)} &&
                          checkpoint->system_pcm_sha256 ==
                              std::optional<std::string>{sha256_file(*system_pcm)} &&
                          !checkpoint->mono_pcm_sha256
                        : checkpoint->mono_pcm_sha256 ==
                              std::optional<std::string>{sha256_file(microphone_pcm)} &&
                          !checkpoint->microphone_pcm_sha256 &&
                          !checkpoint->system_pcm_sha256);
                if (reusable) verify_m4a_export(m4a_path, duration_samples);
            } catch (const std::exception&) {
                reusable = false;
            }
        }
        if (!reusable) {
            export_mixed_m4a({
                .microphone_pcm = microphone_pcm,
                .system_pcm = system_pcm,
                .output = m4a_path,
                .duration_samples = duration_samples,
            });
        }
        manifest.artifacts.push_back(make_artifact(
            "playback", playback_source, "recording.m4a", "m4a", "aac",
            snapshot.sample_rate, duration_samples, session_directory
        ));
        const M4aProvenance provenance{
            .session_id = snapshot.session_id,
            .inputs = std::move(authoritative_inputs),
        };
        if (!previous_provenance || *previous_provenance != provenance) {
            commit_m4a_provenance(session_directory, provenance);
        }
    } else {
        publish_wav("microphone", microphone_pcm, "recording-microphone.wav");
        if (system_pcm) {
            publish_wav("system", *system_pcm, "recording-system.wav");
        }
    }

    if (!previous || *previous != manifest) {
        commit_live_artifact_manifest(session_directory, manifest);
    }
    if (request.mixed_m4a) {
        remove_obsolete_wav_artifacts(session_directory);
    }
    return {
        .snapshot = snapshot,
        .manifest = std::move(manifest),
        .manifest_path = session_directory / manifest_name,
    };
}

LiveArtifactPublication publish_live_artifacts(
    const std::filesystem::path& directory, LiveArtifactRequest request
) {
    if (std::filesystem::exists(directory / "capture-engine.json")) {
        throw std::runtime_error("capture_engine_mismatch");
    }
    return publish_artifacts(directory, request, false);
}

LiveArtifactPublication publish_cloud_capture_artifacts(
    const std::filesystem::path& directory, LiveArtifactRequest request
) {
    auto lease = SessionLease::try_acquire(directory);
    if (!lease) throw std::runtime_error("live_session_in_use");
    if (!is_cloud_capture_session(directory)) throw std::runtime_error("capture_engine_mismatch");
    const auto inspection = NanoSessionStore::inspect(directory);
    if (!inspection.recoverable ||
        (inspection.snapshot.state != NanoSessionState::capturing &&
         inspection.snapshot.state != NanoSessionState::capture_stopped)) {
        throw std::runtime_error("cloud_capture_not_recoverable");
    }
    auto store = NanoSessionStore::open(directory);
    store.transition_to(NanoSessionState::capture_stopped);
    return publish_artifacts(directory, request, true);
}

}  // namespace portable
