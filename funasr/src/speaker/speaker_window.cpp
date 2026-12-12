#include "funasr_portable/speaker_window.hpp"

#include <algorithm>
#include <deque>
#include <limits>
#include <map>
#include <set>
#include <stdexcept>
#include <unordered_map>
#include <utility>

namespace portable {
namespace {

Embedding centroid(const std::vector<const Embedding*>& values) {
    if (values.empty()) throw std::runtime_error("cannot compute an empty speaker centroid");
    Embedding sum(values.front()->size(), 0.0F);
    for (const auto* value : values) {
        if (value->size() != sum.size()) throw std::runtime_error("speaker embedding dimensions differ");
        for (std::size_t index = 0; index < sum.size(); ++index) sum[index] += (*value)[index];
    }
    return l2_normalize(std::move(sum));
}

int speaker_number(const std::string& speaker) {
    return std::stoi(speaker.substr(3));
}

}  // namespace

struct RollingSpeakerWindow::Impl {
    SpeakerWindowConfig config;
    std::uint64_t stride{};
    std::uint64_t window_start{};
    std::uint64_t committed_through{};
    int next_speaker{};
    std::vector<SpeakerWindowSegment> segments;
    std::vector<SpeakerWindowAssignment> pending_commits;
    std::unordered_map<std::string, std::string> labels;
    std::set<std::string> anchors;
    std::map<std::string, std::deque<Embedding>> profiles;

    explicit Impl(SpeakerWindowConfig value) : config(value) {
        if (config.window_samples == 0 || config.overlap_samples >= config.window_samples ||
            config.threshold < -1.0 || config.threshold > 1.0 ||
            config.profile_centroids == 0) {
            throw std::invalid_argument("invalid rolling speaker window configuration");
        }
        stride = config.window_samples - config.overlap_samples;
    }

    std::string new_speaker() { return "SPK" + std::to_string(next_speaker++); }

    void remember(const std::string& speaker, const Embedding& value) {
        auto& values = profiles[speaker];
        values.push_back(value);
        while (values.size() > config.profile_centroids) values.pop_front();
    }

    void recompute() {
        std::vector<std::size_t> indices;
        std::vector<Embedding> embeddings;
        const auto window_end = window_start + config.window_samples;
        for (std::size_t index = 0; index < segments.size(); ++index) {
            if (segments[index].end_sample > window_start &&
                segments[index].start_sample < window_end) {
                indices.push_back(index);
                embeddings.push_back(segments[index].embedding);
            }
        }
        if (embeddings.empty()) return;

        SpeakerClusterer clusterer({.threshold = config.threshold, .max_speakers = 0});
        const auto local_labels = clusterer.fit(embeddings);
        std::map<std::string, std::vector<std::size_t>> groups;
        for (std::size_t index = 0; index < local_labels.size(); ++index) {
            groups[local_labels[index]].push_back(index);
        }

        struct LocalCluster {
            std::string local;
            std::vector<std::size_t> members;
            Embedding center;
            std::string canonical;
        };
        std::vector<LocalCluster> locals;
        for (const auto& [local, members] : groups) {
            std::vector<const Embedding*> values;
            for (const auto member : members) values.push_back(&embeddings[member]);
            locals.push_back({local, members, centroid(values), {}});
        }

        struct Candidate {
            double score{};
            std::size_t local{};
            std::string canonical;
        };
        std::vector<Candidate> anchor_candidates;
        for (std::size_t local = 0; local < locals.size(); ++local) {
            std::map<std::string, int> votes;
            for (const auto member : locals[local].members) {
                const auto& id = segments[indices[member]].segment_id;
                if (anchors.contains(id) && labels.contains(id)) ++votes[labels.at(id)];
            }
            for (const auto& [canonical, votes_count] : votes) {
                anchor_candidates.push_back({static_cast<double>(votes_count), local, canonical});
            }
        }
        std::sort(anchor_candidates.begin(), anchor_candidates.end(), [](const auto& left, const auto& right) {
            if (left.score != right.score) return left.score > right.score;
            return speaker_number(left.canonical) < speaker_number(right.canonical);
        });
        std::set<std::string> used;
        for (const auto& candidate : anchor_candidates) {
            if (locals[candidate.local].canonical.empty() && !used.contains(candidate.canonical)) {
                locals[candidate.local].canonical = candidate.canonical;
                used.insert(candidate.canonical);
            }
        }

        std::vector<Candidate> profile_candidates;
        for (std::size_t local = 0; local < locals.size(); ++local) {
            if (!locals[local].canonical.empty()) continue;
            for (const auto& [canonical, centers] : profiles) {
                if (used.contains(canonical)) continue;
                double best = -std::numeric_limits<double>::infinity();
                for (const auto& center : centers) {
                    best = std::max(best, cosine_similarity(locals[local].center, center));
                }
                if (best >= config.threshold) profile_candidates.push_back({best, local, canonical});
            }
        }
        std::sort(profile_candidates.begin(), profile_candidates.end(), [](const auto& left, const auto& right) {
            return left.score > right.score;
        });
        for (const auto& candidate : profile_candidates) {
            if (locals[candidate.local].canonical.empty() && !used.contains(candidate.canonical)) {
                locals[candidate.local].canonical = candidate.canonical;
                used.insert(candidate.canonical);
            }
        }

        for (auto& local : locals) {
            if (local.canonical.empty()) local.canonical = new_speaker();
            remember(local.canonical, local.center);
            for (const auto member : local.members) {
                labels[segments[indices[member]].segment_id] = local.canonical;
            }
        }
    }

    void advance() {
        recompute();
        const auto boundary = window_start + stride;
        committed_through = boundary;
        anchors.clear();
        for (const auto& segment : segments) {
            if (segment.start_sample < window_start + config.window_samples &&
                segment.end_sample > boundary) {
                anchors.insert(segment.segment_id);
            }
        }
        segments.erase(
            std::remove_if(segments.begin(), segments.end(), [&](const auto& segment) {
                if (segment.end_sample <= boundary) {
                    pending_commits.push_back({
                        segment.segment_id, labels.at(segment.segment_id), true
                    });
                    labels.erase(segment.segment_id);
                    return true;
                }
                return false;
            }),
            segments.end()
        );
        window_start += stride;
    }

    SpeakerWindowUpdate update(bool commit_all = false) {
        SpeakerWindowUpdate result;
        result.window_start_sample = window_start;
        result.window_end_sample = window_start + config.window_samples;
        result.window_id = std::to_string(result.window_start_sample) + "-" +
                           std::to_string(result.window_end_sample);
        result.committed_through_sample = committed_through;
        result.assignments = std::move(pending_commits);
        pending_commits.clear();
        for (const auto& segment : segments) {
            if (!labels.contains(segment.segment_id)) continue;
            result.assignments.push_back({segment.segment_id, labels.at(segment.segment_id), commit_all});
        }
        return result;
    }
};

RollingSpeakerWindow::RollingSpeakerWindow(SpeakerWindowConfig config)
    : impl_(std::make_unique<Impl>(config)) {}
RollingSpeakerWindow::~RollingSpeakerWindow() = default;
RollingSpeakerWindow::RollingSpeakerWindow(RollingSpeakerWindow&&) noexcept = default;
RollingSpeakerWindow& RollingSpeakerWindow::operator=(RollingSpeakerWindow&&) noexcept = default;

SpeakerWindowUpdate RollingSpeakerWindow::add(SpeakerWindowSegment segment) {
    if (segment.segment_id.empty() || segment.end_sample <= segment.start_sample) {
        throw std::invalid_argument("speaker window segment is invalid");
    }
    if (!impl_->segments.empty() && segment.start_sample < impl_->segments.back().start_sample) {
        throw std::invalid_argument("speaker window segments must be chronological");
    }
    const auto latest_end = segment.end_sample;
    impl_->segments.push_back(std::move(segment));
    while (latest_end > impl_->window_start + impl_->config.window_samples) {
        impl_->advance();
    }
    impl_->recompute();
    return impl_->update();
}

SpeakerWindowUpdate RollingSpeakerWindow::flush() {
    impl_->recompute();
    for (const auto& segment : impl_->segments) {
        impl_->committed_through = std::max(impl_->committed_through, segment.end_sample);
    }
    return impl_->update(true);
}

std::size_t RollingSpeakerWindow::canonical_speaker_count() const {
    return impl_->profiles.size();
}

}  // namespace portable
