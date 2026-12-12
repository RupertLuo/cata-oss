#pragma once

#include <filesystem>
#include <memory>
#include <span>
#include <string>

namespace nano_sidecar {

class INanoRecognizer {
public:
    virtual ~INanoRecognizer() = default;
    virtual std::string decode(std::span<const float> samples) = 0;
};

class SherpaNanoRecognizer final : public INanoRecognizer {
public:
    explicit SherpaNanoRecognizer(const std::filesystem::path& model_directory, int threads = 4);
    ~SherpaNanoRecognizer() override;
    SherpaNanoRecognizer(SherpaNanoRecognizer&&) noexcept;
    SherpaNanoRecognizer& operator=(SherpaNanoRecognizer&&) noexcept;

    std::string decode(std::span<const float> samples) override;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace nano_sidecar
