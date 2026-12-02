// Engine lifecycle failures without touching physical devices. In particular a
// transport whose reader cannot start must never advertise a running channel.
#include <algorithm>
#include <atomic>
#include <chrono>
#include <memory>
#include <stdexcept>
#include <string>
#include <thread>

#include "core/clock.h"
#include "core/engine.h"
#include "core/json.h"
#include "testing.h"

using namespace edt;

namespace {

struct Probe {
  std::atomic<int> shutdowns{0}, destroyed{0};
  std::atomic<bool> opening{false};
  bool failStart = false;
  bool waitForCancel = false;
  bool unknownWrite = false;
  bool throwWrite = false;
};

class ProbeTransport final : public hal::Transport {
 public:
  explicit ProbeTransport(std::shared_ptr<Probe> probe) : probe_(std::move(probe)) {}
  ~ProbeTransport() override { ++probe_->destroyed; }
  std::optional<hal::Error> open(const std::atomic<bool>& cancel, hal::Endpoint& ep) override {
    probe_->opening = true;
    if (probe_->waitForCancel) {
      const int64_t deadline = clock::monotonicUs() + 2000000;
      while (!cancel && clock::monotonicUs() < deadline)
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
      if (cancel) return hal::Error{"cancelled", "已取消打开"};
      return hal::Error{"io_error", "测试打开超时"};
    }
    ep.localAddress = "127.0.0.1";
    ep.localPort = 12345;
    return std::nullopt;
  }
  void start(hal::Sink*) override {
    if (probe_->failStart) throw std::runtime_error("cannot create reader");
  }
  hal::WriteResult write(uint64_t, const uint8_t*, size_t len) override {
    if (probe_->throwWrite) throw std::runtime_error("unexpected write exception");
    hal::WriteResult result;
    result.bytesWritten = len;
    if (probe_->unknownWrite) {
      result.bytesWritten = std::min<size_t>(2, len);
      result.error = hal::Error{"write_timeout", "未决 I/O 没有结束，无法确定最终写出量"};
      result.bytesWrittenKnown = false;
    }
    return result;
  }
  void requestStop() override {}
  bool shutdown(int) override {
    ++probe_->shutdowns;
    return true;
  }

 private:
  std::shared_ptr<Probe> probe_;
};

std::string addChannel(engine::Engine& eng) {
  const ApiResult result = eng.createChannel(Json{{"displayName", "lifecycle test"},
      {"type", "tcpServer"}, {"settings", {{"localAddress", "127.0.0.1"}, {"localPort", 0}}},
      {"expectedRevision", "1"}});
  CHECK_EQ(result.status, 201);
  return result.body.at("channel").at("id").get<std::string>();
}

Json awaitOp(engine::Engine& eng, const ApiResult& initial) {
  CHECK(initial.status == 200 || initial.status == 202);
  Json op = initial.body.at("operation");
  const int64_t deadline = clock::monotonicUs() + 2000000;
  while (op.at("state") == "queued" || op.at("state") == "running") {
    CHECK(clock::monotonicUs() < deadline);
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
    const ApiResult fetched = eng.getOperation(op.at("id").get<std::string>());
    CHECK_EQ(fetched.status, 200);
    op = fetched.body.at("operation");
  }
  return op;
}

}  // namespace

EDT_TEST(reader_start_failure_fails_open_without_false_running_event) {
  auto probe = std::make_shared<Probe>();
  probe->failStart = true;
  engine::Options options;
  options.transportFactory = [probe](const project::Channel&, std::atomic<uint64_t>*) {
    return std::make_unique<ProbeTransport>(probe);
  };
  engine::Engine eng(options);
  const std::string id = addChannel(eng);
  const Json opened = awaitOp(eng, eng.openChannel(id));
  CHECK_EQ(opened.at("state"), Json("failed"));
  CHECK_EQ(opened.at("error").at("code"), Json("io_error"));
  CHECK(opened.at("bytesWritten").is_null());
  const Json snap = eng.snapshot(0);
  CHECK_EQ(snap.at("channels").at(0).at("state"), Json("error"));
  CHECK_EQ(snap.at("channels").at(0).at("stateReason").at("code"), Json("io_error"));
  CHECK_EQ(eng.openChannel(id).status, 409);
  uint64_t cursor = 0;
  std::string eventText;
  CHECK(eng.hub().read(cursor, UINT64_MAX, SIZE_MAX, eventText) == events::EventHub::Cursor::Ok);
  size_t at = 0;
  while ((at = eventText.find("\ndata: ", at)) != std::string::npos) {
    const size_t end = eventText.find("\n\n", at);
    CHECK(end != std::string::npos);
    const Json event = Json::parse(eventText.substr(at + 7, end - at - 7));
    if (event.at("type") == "channel.state") CHECK(event.at("state") != "running");
    at = end;
  }
  const Json closed = awaitOp(eng, eng.closeChannel(id));
  CHECK_EQ(closed.at("state"), Json("succeeded"));
  CHECK_EQ(Json(eng.snapshot(0).at("channels").at(0).at("state")), Json("stopped"));
  CHECK_EQ(probe->shutdowns.load(), 1);
  CHECK_EQ(probe->destroyed.load(), 1);
}

EDT_TEST(close_cancels_opening_without_leaking_a_transport_or_creating_second_open) {
  auto probe = std::make_shared<Probe>();
  probe->waitForCancel = true;
  engine::Options options;
  options.opWaitMs = 0;
  options.transportFactory = [probe](const project::Channel&, std::atomic<uint64_t>*) {
    return std::make_unique<ProbeTransport>(probe);
  };
  engine::Engine eng(options);
  const std::string id = addChannel(eng);
  const ApiResult opening = eng.openChannel(id);
  CHECK_EQ(opening.status, 202);
  const int64_t deadline = clock::monotonicUs() + 1000000;
  while (!probe->opening && clock::monotonicUs() < deadline)
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
  CHECK(probe->opening.load());
  CHECK_EQ(Json(eng.openChannel(id).body.at("error").at("code")), Json("busy"));
  const int64_t before = clock::monotonicUs();
  const Json close = awaitOp(eng, eng.closeChannel(id));
  CHECK_EQ(close.at("state"), Json("succeeded"));
  CHECK(clock::monotonicUs() - before < 400000);
  CHECK_EQ(Json(awaitOp(eng, opening).at("state")), Json("cancelled"));
  CHECK_EQ(Json(eng.snapshot(0).at("channels").at(0).at("state")), Json("stopped"));
  CHECK_EQ(probe->destroyed.load(), 1);
}

EDT_TEST(full_operation_queue_rejects_close_without_discarding_pending_work) {
  for (bool globalLimit : {false, true}) {
    auto probe = std::make_shared<Probe>();
    probe->waitForCancel = true;
    engine::Options options;
    options.opWaitMs = 0;
    options.opLimits.maxPending = globalLimit ? 1 : 64;
    options.opLimits.maxPendingPerChannel = globalLimit ? 16 : 1;
    options.transportFactory = [probe](const project::Channel&, std::atomic<uint64_t>*) {
      return std::make_unique<ProbeTransport>(probe);
    };
    engine::Engine eng(options);
    const std::string id = addChannel(eng);
    const ApiResult opening = eng.openChannel(id);
    CHECK_EQ(opening.status, 202);
    const int64_t deadline = clock::monotonicUs() + 1000000;
    while (!probe->opening && clock::monotonicUs() < deadline)
      std::this_thread::sleep_for(std::chrono::milliseconds(5));
    CHECK(probe->opening.load());
    const ApiResult close = eng.closeChannel(id);
    CHECK_EQ(close.status, 429);
    CHECK_EQ(close.body.at("error").at("code"), Json("quota_exceeded"));
    const Json snap = eng.snapshot(0);
    CHECK_EQ(snap.at("channels").at(0).at("state"), Json("opening"));
    CHECK_EQ(snap.at("operations").size(), size_t{1});
    CHECK_EQ(snap.at("operations").at(0).at("id"), opening.body.at("operation").at("id"));
    CHECK_EQ(eng.getOperation("op-2").status, 404);
    // Exit still cancels the accepted task and releases its resource at the cap.
    eng.shutdown();
    CHECK_EQ(Json(awaitOp(eng, opening).at("state")), Json("cancelled"));
    CHECK_EQ(Json(eng.snapshot(0).at("channels").at(0).at("state")), Json("stopped"));
    CHECK_EQ(probe->destroyed.load(), 1);
  }
}

EDT_TEST(raw_write_unknown_total_reports_null_and_counts_only_confirmed_bytes) {
  for (bool throws : {false, true}) {
    auto probe = std::make_shared<Probe>();
    probe->unknownWrite = !throws;
    probe->throwWrite = throws;
    engine::Options options;
    options.transportFactory = [probe](const project::Channel&, std::atomic<uint64_t>*) {
      return std::make_unique<ProbeTransport>(probe);
    };
    engine::Engine eng(options);
    const ApiResult created = eng.createChannel(Json{{"displayName", "unknown write test"},
        {"type", "tcpClient"}, {"settings", {{"host", "127.0.0.1"}, {"port", 12345},
          {"connectTimeoutMs", 1000}}}, {"expectedRevision", "1"}});
    CHECK_EQ(created.status, 201);
    const std::string id = created.body.at("channel").at("id").get<std::string>();
    CHECK_EQ(Json(awaitOp(eng, eng.openChannel(id)).at("state")), Json("succeeded"));
    const Json sent = awaitOp(eng, eng.send(id, Json{{"encoding", "hex"}, {"data", "00 FF 41 0D 0A"}}));
    CHECK_EQ(sent.at("state"), Json("failed"));
    CHECK(sent.at("bytesWritten").is_null());
    CHECK(sent.at("result").is_null());
    CHECK_EQ(sent.at("error").at("code"), Json(throws ? "io_error" : "write_timeout"));
    const Json snap = eng.snapshot(0);
    CHECK_EQ(snap.at("channels").at(0).at("counters").at("txBytes"), Json(throws ? "0" : "2"));
    CHECK_EQ(snap.at("channels").at(0).at("counters").at("txEvents"), Json(throws ? "0" : "1"));
    // A completed-looking write exception must not be retried by the engine.
    CHECK(snap.at("operations").empty());
    CHECK_EQ(Json(awaitOp(eng, eng.closeChannel(id)).at("state")), Json("succeeded"));
  }
}

EDT_TEST_MAIN()
