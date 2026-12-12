#include <Windows.h>

#include <stdexcept>
#include <string>
#include <vector>

#include "funasr_portable/cli.hpp"

namespace {

std::string utf8_from_wide(const wchar_t* value) {
    const auto length = WideCharToMultiByte(
        CP_UTF8,
        WC_ERR_INVALID_CHARS,
        value,
        -1,
        nullptr,
        0,
        nullptr,
        nullptr
    );
    if (length <= 0) {
        throw std::runtime_error("failed to convert command line to UTF-8");
    }

    std::string output(static_cast<std::size_t>(length), '\0');
    if (WideCharToMultiByte(
            CP_UTF8,
            WC_ERR_INVALID_CHARS,
            value,
            -1,
            output.data(),
            length,
            nullptr,
            nullptr
        ) != length) {
        throw std::runtime_error("failed to convert command line to UTF-8");
    }
    output.resize(static_cast<std::size_t>(length - 1));
    return output;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
    std::vector<std::string> arguments;
    arguments.reserve(static_cast<std::size_t>(argc));
    for (int index = 0; index < argc; ++index) {
        arguments.push_back(utf8_from_wide(argv[index]));
    }
    return portable::run_cli(arguments);
}
