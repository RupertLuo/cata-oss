#pragma once

#include <filesystem>
#include <mutex>
#include <stdexcept>

namespace portable::runtime_detail {

class ModelDirectoryGuard {
public:
    explicit ModelDirectoryGuard(const std::filesystem::path& model_root)
        : lock_(directory_mutex()), previous_(std::filesystem::current_path()) {
        if (model_root.filename().empty()) {
            throw std::invalid_argument("model root must have a directory name");
        }
        std::filesystem::current_path(model_root.parent_path());
    }

    ~ModelDirectoryGuard() {
        std::error_code ignored;
        std::filesystem::current_path(previous_, ignored);
    }

    ModelDirectoryGuard(const ModelDirectoryGuard&) = delete;
    ModelDirectoryGuard& operator=(const ModelDirectoryGuard&) = delete;

private:
    static std::mutex& directory_mutex() {
        static std::mutex value;
        return value;
    }

    std::unique_lock<std::mutex> lock_;
    std::filesystem::path previous_;
};

inline std::filesystem::path relative_model_root(
    const std::filesystem::path& model_root
) {
    return model_root.filename();
}

}  // namespace portable::runtime_detail
