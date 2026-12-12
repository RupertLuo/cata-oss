#include <chrono>
#include <filesystem>
#include <fstream>
#include <thread>

#include "funasr_portable/session_lease.hpp"

int main(int argc, char** argv) {
    if (argc != 3) {
        return 2;
    }

    auto lease = portable::SessionLease::try_acquire(argv[1]);
    if (!lease.has_value()) {
        return 3;
    }

    std::ofstream ready(argv[2], std::ios::trunc);
    ready << "ready\n";
    ready.close();
    if (!ready) {
        return 4;
    }

    for (;;) {
        std::this_thread::sleep_for(std::chrono::hours(1));
    }
}
