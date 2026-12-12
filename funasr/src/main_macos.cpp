#include <vector>
#include <string>
#include "funasr_portable/cli.hpp"

int main(int argc, char** argv) {
    std::vector<std::string> arguments;
    arguments.reserve(static_cast<std::size_t>(argc));
    for (int index = 0; index < argc; ++index) {
        arguments.emplace_back(argv[index]);
    }
    return portable::run_cli(arguments);
}
