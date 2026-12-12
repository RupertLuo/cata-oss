#include "funasr_portable/speaker.hpp"

#include <algorithm>
#include <cmath>
#include <limits>
#include <numeric>
#include <stdexcept>

namespace portable {
namespace {

Embedding add(const Embedding& left, const Embedding& right) {
    if (left.size() != right.size()) {
        throw std::invalid_argument("embedding dimensions do not match");
    }
    Embedding result(left.size());
    for (std::size_t index = 0; index < result.size(); ++index) {
        result[index] = left[index] + right[index];
    }
    return result;
}

}  // namespace

Embedding l2_normalize(Embedding value) {
    const auto squared_norm = std::inner_product(
        value.begin(), value.end(), value.begin(), 0.0
    );
    const auto norm = std::sqrt(squared_norm);
    if (value.empty() || !std::isfinite(norm) || norm <= std::numeric_limits<double>::epsilon()) {
        throw std::invalid_argument("embedding has zero or invalid norm");
    }
    for (auto& item : value) {
        item = static_cast<float>(item / norm);
    }
    return value;
}

double cosine_similarity(const Embedding& left, const Embedding& right) {
    if (left.empty() || left.size() != right.size()) {
        throw std::invalid_argument("embedding dimensions do not match");
    }
    const auto left_normalized = l2_normalize(left);
    const auto right_normalized = l2_normalize(right);
    return std::inner_product(
        left_normalized.begin(),
        left_normalized.end(),
        right_normalized.begin(),
        0.0
    );
}

SpeakerClusterer::SpeakerClusterer(SpeakerClusterConfig config) : config_(config) {
    if (config_.threshold < -1.0 || config_.threshold > 1.0 || config_.max_speakers < 0) {
        throw std::invalid_argument("invalid speaker clustering configuration");
    }
}

std::vector<std::string> SpeakerClusterer::fit(std::span<const Embedding> embeddings) {
    struct Cluster {
        std::vector<std::size_t> indices;
        Embedding sum;
        Embedding centroid;
    };

    if (embeddings.empty()) {
        return {};
    }

    std::vector<Cluster> clusters;
    clusters.reserve(embeddings.size());
    for (std::size_t index = 0; index < embeddings.size(); ++index) {
        auto normalized = l2_normalize(embeddings[index]);
        clusters.push_back({{index}, normalized, normalized});
    }

    while (clusters.size() > 1) {
        double best_score = -std::numeric_limits<double>::infinity();
        std::size_t best_left{};
        std::size_t best_right{1};
        for (std::size_t left = 0; left < clusters.size(); ++left) {
            for (std::size_t right = left + 1; right < clusters.size(); ++right) {
                const auto score = cosine_similarity(
                    clusters[left].centroid,
                    clusters[right].centroid
                );
                if (score > best_score) {
                    best_score = score;
                    best_left = left;
                    best_right = right;
                }
            }
        }

        if (best_score < config_.threshold &&
            (config_.max_speakers == 0 ||
             clusters.size() <= static_cast<std::size_t>(config_.max_speakers))) {
            break;
        }

        auto& destination = clusters[best_left];
        auto& source = clusters[best_right];
        destination.indices.insert(
            destination.indices.end(),
            source.indices.begin(),
            source.indices.end()
        );
        destination.sum = add(destination.sum, source.sum);
        destination.centroid = l2_normalize(destination.sum);
        clusters.erase(clusters.begin() + static_cast<std::ptrdiff_t>(best_right));
    }

    std::vector<std::size_t> order(clusters.size());
    std::iota(order.begin(), order.end(), 0);
    std::sort(order.begin(), order.end(), [&](std::size_t left, std::size_t right) {
        return *std::min_element(clusters[left].indices.begin(), clusters[left].indices.end()) <
            *std::min_element(clusters[right].indices.begin(), clusters[right].indices.end());
    });

    std::vector<std::string> labels(embeddings.size());
    for (std::size_t label_index = 0; label_index < order.size(); ++label_index) {
        for (const auto segment_index : clusters[order[label_index]].indices) {
            labels[segment_index] = "SPK" + std::to_string(label_index);
        }
    }

    centroids_.clear();
    counts_.clear();
    for (const auto cluster_index : order) {
        centroids_.push_back(clusters[cluster_index].centroid);
        counts_.push_back(clusters[cluster_index].indices.size());
    }
    return labels;
}

std::string SpeakerClusterer::assign_online(const Embedding& embedding) {
    const auto normalized = l2_normalize(embedding);
    if (centroids_.empty()) {
        centroids_.push_back(normalized);
        counts_.push_back(1);
        return "SPK0";
    }

    std::size_t best_index{};
    double best_score = -std::numeric_limits<double>::infinity();
    for (std::size_t index = 0; index < centroids_.size(); ++index) {
        const auto score = cosine_similarity(normalized, centroids_[index]);
        if (score > best_score) {
            best_score = score;
            best_index = index;
        }
    }

    if (best_score < config_.threshold &&
        (config_.max_speakers == 0 ||
         centroids_.size() < static_cast<std::size_t>(config_.max_speakers))) {
        centroids_.push_back(normalized);
        counts_.push_back(1);
        return "SPK" + std::to_string(centroids_.size() - 1);
    }

    Embedding updated(centroids_[best_index].size());
    const auto count = static_cast<float>(counts_[best_index]);
    for (std::size_t dimension = 0; dimension < updated.size(); ++dimension) {
        updated[dimension] = centroids_[best_index][dimension] * count + normalized[dimension];
    }
    centroids_[best_index] = l2_normalize(std::move(updated));
    ++counts_[best_index];
    return "SPK" + std::to_string(best_index);
}

}  // namespace portable
