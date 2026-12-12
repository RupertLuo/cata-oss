#include "funasr_portable/asr.hpp"

#include <algorithm>
#include <stdexcept>

#include <nlohmann/json.hpp>

namespace portable {
namespace {

using json = nlohmann::json;

Timestamp parse_timestamp(const json& value) {
    if (!value.is_array() || value.size() != 2 ||
        !value[0].is_number_integer() || !value[1].is_number_integer()) {
        throw std::runtime_error("timestamp must be a two-integer array");
    }

    const Timestamp timestamp{
        value[0].get<std::int64_t>(),
        value[1].get<std::int64_t>(),
    };
    if (timestamp.start_ms < 0 || timestamp.end_ms < timestamp.start_ms) {
        throw std::runtime_error("timestamp range is invalid");
    }
    return timestamp;
}

void validate_order(const Timestamp& current, const Timestamp* previous) {
    if (previous != nullptr &&
        (current.start_ms < previous->start_ms || current.end_ms < previous->end_ms)) {
        throw std::runtime_error("timestamps must be monotonically nondecreasing");
    }
}

std::vector<Timestamp> parse_timestamp_array(const json& values) {
    if (!values.is_array()) {
        throw std::runtime_error("timestamps must be an array");
    }

    std::vector<Timestamp> result;
    result.reserve(values.size());
    for (const auto& value : values) {
        auto timestamp = parse_timestamp(value);
        validate_order(timestamp, result.empty() ? nullptr : &result.back());
        result.push_back(timestamp);
    }
    return result;
}

}  // namespace

std::vector<Timestamp> parse_token_timestamps(const std::string& json_text) {
    if (json_text.empty()) {
        return {};
    }

    try {
        return parse_timestamp_array(json::parse(json_text));
    } catch (const std::runtime_error&) {
        throw;
    } catch (const std::exception& error) {
        throw std::runtime_error(std::string("invalid token timestamp JSON: ") + error.what());
    }
}

std::vector<Sentence> parse_sentence_timestamps(const std::string& json_text) {
    if (json_text.empty()) {
        return {};
    }

    try {
        const auto values = json::parse(json_text);
        if (!values.is_array()) {
            throw std::runtime_error("sentence timestamps must be an array");
        }

        std::vector<Sentence> result;
        result.reserve(values.size());
        for (const auto& value : values) {
            if (!value.is_object()) {
                throw std::runtime_error("sentence timestamp must be an object");
            }

            Sentence sentence;
            sentence.text = value.at("text_seg").get<std::string>();
            sentence.punctuation = value.value("punc", std::string{});
            sentence.start_ms = value.at("start").get<std::int64_t>();
            sentence.end_ms = value.at("end").get<std::int64_t>();
            sentence.token_timestamps = parse_timestamp_array(
                value.value("ts_list", json::array())
            );

            sentence.text.erase(
                std::remove(sentence.text.begin(), sentence.text.end(), ' '),
                sentence.text.end()
            );
            sentence.text += sentence.punctuation;

            const Timestamp range{sentence.start_ms, sentence.end_ms};
            if (range.start_ms < 0 || range.end_ms < range.start_ms) {
                throw std::runtime_error("sentence range is invalid");
            }
            if (!result.empty()) {
                const Timestamp previous{result.back().start_ms, result.back().end_ms};
                validate_order(range, &previous);
            }
            result.push_back(std::move(sentence));
        }
        return result;
    } catch (const std::runtime_error&) {
        throw;
    } catch (const std::exception& error) {
        throw std::runtime_error(std::string("invalid sentence timestamp JSON: ") + error.what());
    }
}

}  // namespace portable
