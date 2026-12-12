#include <doctest/doctest.h>

#include "funasr_portable/benchmark.hpp"

TEST_CASE("benchmark math uses wall time and deterministic percentiles") {
    CHECK(portable::realtime_multiple(4355.496, 301.1749657) ==
          doctest::Approx(14.46168));
    CHECK(portable::rtf(4355.496, 301.1749657) ==
          doctest::Approx(0.0691483));
    CHECK(portable::percentile({10, 20, 30, 40, 50}, 0.95) == 50);
    CHECK(portable::percentile({10, 20, 30, 40}, 0.5) == 20);
}

TEST_CASE("invalid benchmark math inputs are rejected") {
    CHECK_THROWS(portable::realtime_multiple(0, 10));
    CHECK_THROWS(portable::rtf(10, 0));
    CHECK_THROWS(portable::percentile({}, 0.5));
    CHECK_THROWS(portable::percentile({1}, 1.1));
}

TEST_CASE("normalized difference ignores whitespace and punctuation") {
    CHECK(portable::normalized_character_difference(
        "你好， 世界！", "你好世界"
    ) == 0.0);
    CHECK(portable::normalized_character_difference(
        "你好", "你们好"
    ) == doctest::Approx(1.0 / 3.0));
}
