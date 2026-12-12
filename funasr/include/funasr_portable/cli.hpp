#pragma once

#include <chrono>
#include <memory>
#include <string>
#include <vector>

#include "funasr_portable/echo_canceller.hpp"
#include "funasr_portable/types.hpp"

namespace portable {

int run_cli(
    const std::vector<std::string>& args,
    std::chrono::milliseconds finish_live_timeout = std::chrono::minutes(30)
);

#ifdef __APPLE__
std::unique_ptr<IEchoCanceller> make_conference_echo_canceller(
    const AecConfig& config
);
#endif

}  // namespace portable
