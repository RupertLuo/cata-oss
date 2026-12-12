#include <doctest/doctest.h>

#include <cstdint>
#include <span>
#include <string>
#include <utility>
#include <vector>

#include "funasr_portable/streaming.hpp"

namespace {

portable::StreamEvent partial(std::string text) {
    return {portable::StreamEventKind::Partial, std::move(text)};
}

portable::StreamEvent final(std::string text, std::int64_t start, std::int64_t end) {
    return {portable::StreamEventKind::Final, std::move(text), start, end};
}

class FakeStreamingAsr final : public portable::IStreamingAsr {
public:
    explicit FakeStreamingAsr(
        std::vector<std::vector<portable::StreamEvent>> replies = {}
    ) : replies_(std::move(replies)) {}

    std::vector<portable::StreamEvent> push(
        std::span<const std::int16_t> pcm,
        bool final_flag
    ) override {
        block_sizes.push_back(pcm.size());
        final_flags.push_back(final_flag);
        if (next_reply_ == replies_.size()) {
            return {};
        }
        return replies_[next_reply_++];
    }

    std::vector<std::size_t> block_sizes;
    std::vector<bool> final_flags;

private:
    std::vector<std::vector<portable::StreamEvent>> replies_;
    std::size_t next_reply_{};
};

}  // namespace

TEST_CASE("session feeds exact 800-sample blocks and retains the remainder") {
    FakeStreamingAsr engine;
    portable::StreamingSession session(engine, 16000, 50);
    const std::vector<std::int16_t> pcm(1700);

    session.accept(pcm);
    CHECK(engine.block_sizes == std::vector<std::size_t>{800, 800});
    session.flush();
    CHECK(engine.block_sizes == std::vector<std::size_t>{800, 800, 100});
    CHECK(engine.final_flags == std::vector<bool>{false, false, true});
}

TEST_CASE("partial text is replaceable and final text is committed once") {
    FakeStreamingAsr engine({
        {partial("one")},
        {partial("one two")},
        {final("one two.", 0, 900)},
    });
    portable::StreamingSession session(engine, 16000, 50);
    const std::vector<std::int16_t> pcm(2400);

    const auto events = session.accept(pcm);
    REQUIRE(events.size() == 3);
    CHECK(events.back().kind == portable::StreamEventKind::Final);
    CHECK(events.back().text == "one two.");
    CHECK(session.current_partial().empty());
    REQUIRE(session.committed().size() == 1);
    CHECK(session.committed().front().text == "one two.");
}

TEST_CASE("flush is idempotent and finalizes an exact-block stream") {
    FakeStreamingAsr engine;
    portable::StreamingSession session(engine, 16000, 50);
    const std::vector<std::int16_t> pcm(800);

    session.accept(pcm);
    session.flush();
    session.flush();

    CHECK(engine.block_sizes == std::vector<std::size_t>{800, 0});
    CHECK(engine.final_flags == std::vector<bool>{false, true});
}

TEST_CASE("invalid streaming geometry is rejected") {
    FakeStreamingAsr engine;
    CHECK_THROWS(portable::StreamingSession(engine, 0, 50));
    CHECK_THROWS(portable::StreamingSession(engine, 16000, 0));
    CHECK_THROWS(portable::StreamingSession(engine, 22050, 1));
}
