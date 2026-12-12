#include "funasr_portable/hash.hpp"

#ifdef _WIN32
#include <Windows.h>
#include <bcrypt.h>
#else
#include <CommonCrypto/CommonDigest.h>
#endif

#include <array>
#include <fstream>
#include <iomanip>
#include <sstream>
#include <stdexcept>
#include <vector>

namespace portable {

#ifdef _WIN32
namespace {

void check_ntstatus(NTSTATUS status, const char* operation) {
    if (status < 0) {
        throw std::runtime_error(
            std::string(operation) + " failed with NTSTATUS " + std::to_string(status)
        );
    }
}

class AlgorithmHandle {
public:
    ~AlgorithmHandle() {
        if (value_ != nullptr) {
            BCryptCloseAlgorithmProvider(value_, 0);
        }
    }

    BCRYPT_ALG_HANDLE* out() { return &value_; }
    BCRYPT_ALG_HANDLE get() const { return value_; }

private:
    BCRYPT_ALG_HANDLE value_{nullptr};
};

class HashHandle {
public:
    ~HashHandle() {
        if (value_ != nullptr) {
            BCryptDestroyHash(value_);
        }
    }

    BCRYPT_HASH_HANDLE* out() { return &value_; }
    BCRYPT_HASH_HANDLE get() const { return value_; }

private:
    BCRYPT_HASH_HANDLE value_{nullptr};
};

std::string finish_sha256(BCRYPT_HASH_HANDLE hash) {
    std::array<unsigned char, 32> digest{};
    check_ntstatus(
        BCryptFinishHash(hash, digest.data(), static_cast<ULONG>(digest.size()), 0),
        "BCryptFinishHash"
    );

    std::ostringstream output;
    output << std::hex << std::setfill('0');
    for (const auto byte : digest) {
        output << std::setw(2) << static_cast<unsigned int>(byte);
    }
    return output.str();
}

}  // namespace

std::string sha256_file(const std::filesystem::path& path) {
    std::ifstream input(path, std::ios::binary);
    if (!input) {
        throw std::runtime_error("cannot open file for sha256: " + path.string());
    }

    AlgorithmHandle algorithm;
    check_ntstatus(
        BCryptOpenAlgorithmProvider(algorithm.out(), BCRYPT_SHA256_ALGORITHM, nullptr, 0),
        "BCryptOpenAlgorithmProvider"
    );

    HashHandle hash;
    check_ntstatus(
        BCryptCreateHash(algorithm.get(), hash.out(), nullptr, 0, nullptr, 0, 0),
        "BCryptCreateHash"
    );

    std::vector<unsigned char> buffer(1024 * 1024);
    while (input) {
        input.read(reinterpret_cast<char*>(buffer.data()), static_cast<std::streamsize>(buffer.size()));
        const auto count = input.gcount();
        if (count > 0) {
            check_ntstatus(
                BCryptHashData(hash.get(), buffer.data(), static_cast<ULONG>(count), 0),
                "BCryptHashData"
            );
        }
    }

    return finish_sha256(hash.get());
}

std::string sha256_string(const std::string& value) {
    AlgorithmHandle algorithm;
    check_ntstatus(
        BCryptOpenAlgorithmProvider(algorithm.out(), BCRYPT_SHA256_ALGORITHM, nullptr, 0),
        "BCryptOpenAlgorithmProvider"
    );

    HashHandle hash;
    check_ntstatus(
        BCryptCreateHash(algorithm.get(), hash.out(), nullptr, 0, nullptr, 0, 0),
        "BCryptCreateHash"
    );
    if (!value.empty()) {
        check_ntstatus(
            BCryptHashData(
                hash.get(),
                reinterpret_cast<PUCHAR>(const_cast<char*>(value.data())),
                static_cast<ULONG>(value.size()),
                0
            ),
            "BCryptHashData"
        );
    }
    return finish_sha256(hash.get());
}

#else  // macOS / Linux using CommonCrypto

namespace {

std::string hex_digest(const unsigned char* digest, std::size_t length) {
    std::ostringstream output;
    output << std::hex << std::setfill('0');
    for (std::size_t i = 0; i < length; ++i) {
        output << std::setw(2) << static_cast<unsigned int>(digest[i]);
    }
    return output.str();
}

}  // namespace

std::string sha256_file(const std::filesystem::path& path) {
    std::ifstream input(path, std::ios::binary);
    if (!input) {
        throw std::runtime_error("cannot open file for sha256: " + path.string());
    }

    CC_SHA256_CTX ctx;
    CC_SHA256_Init(&ctx);

    std::vector<unsigned char> buffer(1024 * 1024);
    while (input) {
        input.read(reinterpret_cast<char*>(buffer.data()), static_cast<std::streamsize>(buffer.size()));
        const auto count = input.gcount();
        if (count > 0) {
            CC_SHA256_Update(&ctx, buffer.data(), static_cast<CC_LONG>(count));
        }
    }

    std::array<unsigned char, CC_SHA256_DIGEST_LENGTH> digest{};
    CC_SHA256_Final(digest.data(), &ctx);
    return hex_digest(digest.data(), digest.size());
}

std::string sha256_string(const std::string& value) {
    std::array<unsigned char, CC_SHA256_DIGEST_LENGTH> digest{};
    CC_SHA256(
        reinterpret_cast<const unsigned char*>(value.data()),
        static_cast<CC_LONG>(value.size()),
        digest.data()
    );
    return hex_digest(digest.data(), digest.size());
}

#endif

}  // namespace portable
