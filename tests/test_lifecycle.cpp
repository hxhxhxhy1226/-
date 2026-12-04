// Engine lifecycle failures without touching physical devices. In particular a
// transport whose reader cannot start must never advertise a running channel.
#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include "core/clock.h"
#include "core/engine.h"
#include "core/json.h"
#include "testing.h"

using namespace edt;

namespace {

// A deterministic, bounded driver-call barrier. ReleaseOnExit makes failed checks
// safe too: an engine destructor must not wait forever on a test-owned barrier.
class Gate {
 public:
  bool arriveAndWait() {
    std::unique_lock<std::mutex> lock(mu_);
    entered_ = true;
    cv_.notify_all();
    return cv_.wait_for(lock, std::chrono::seconds(3), [&] { return released_; });
  }
  bool waitEntered() {
    std::unique_lock<std::mutex> lock(mu_);
    return cv_.wait_for(lock, std::chrono::seconds(2), [&] { return entered_; });
  }
  void release() {
    std::lock_guard<std::mutex> lock(mu_);
    released_ = true;
    cv_.notify_all();
  }

 private:
  std::mutex mu_;
  std::condition_variable cv_;
  bool entered_ = false, released_ = false;
};

enum class LineOutcome { Success, IoError, DeviceLost, ControlTimeout, ThrowAfterSet, Stopping, Cancelled };

struct Probe {
  std::atomic<int> shutdowns{0}, destroyed{0}, stops{0}, writes{0};
  std::atomic<bool> opening{false}, stopping{false};
  std::atomic<bool> dtr{true}, rts{true};
  std::atomic<int> lineCalls{0}, dtrCalls{0}, rtsCalls{0};
  std::atomic<hal::Sink*> sink{nullptr};
  std::atomic<LineOutcome> dtrOutcome{LineOutcome::Success}, rtsOutcome{LineOutcome::Success};
  bool failStart = false;
  bool waitForCancel = false;
  bool unknownWrite = false;
  bool throwWrite = false;
  bool blockDtr = false, blockRts = false, blockWrite = false;
  Gate lineGate, writeGate;
  std::mutex orderMu;
  std::vector<std::string> order;

  void record(const char* call) {
    std::lock_guard<std::mutex> lock(orderMu);
    order.emplace_back(call);
  }
  std::vector<std::string> callOrder() {
    std::lock_guard<std::mutex> lock(orderMu);
    return order;
  }
};

struct ReleaseOnExit {
  std::shared_ptr<Probe> probe;
  ~ReleaseOnExit() {
    probe->lineGate.release();
    probe->writeGate.release();
  }
};

class ProbeTransport final : public hal::Transport {
 public:
  explicit ProbeTransport(std::shared_ptr<Probe> probe, bool hardware = false)
      : probe_(std::move(probe)), hardware_(hardware) {}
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
    probe_->dtr = true;
    probe_->rts = !hardware_;
    probe_->stopping = false;
    ep.localAddress = "127.0.0.1";
    ep.localPort = 12345;
    return std::nullopt;
  }
  void start(hal::Sink* sink) override {
    if (probe_->failStart) throw std::runtime_error("cannot create reader");
    probe_->sink = sink;
  }
  hal::WriteResult write(uint64_t, const uint8_t*, size_t len) override {
    ++probe_->writes;
    probe_->record("write");
    if (probe_->blockWrite && !probe_->writeGate.arriveAndWait())
      return hal::WriteResult{0, hal::Error{"io_error", "测试写入屏障超时"}, {}, 0};
    if (probe_->stopping)
      return hal::WriteResult{0, hal::Error{"stopping", "通道正在关闭"}, {}, 0};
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
  std::optional<hal::Error> setModemLines(std::optional<bool> dtr, std::optional<bool> rts) override {
    ++probe_->lineCalls;
    if (dtr.has_value()) {
      ++probe_->dtrCalls;
      probe_->record("dtr");
      probe_->dtr = *dtr;
    }
    if (rts.has_value()) {
      ++probe_->rtsCalls;
      probe_->record("rts");
      probe_->rts = *rts;
    }
    if (((dtr.has_value() && probe_->blockDtr) || (rts.has_value() && probe_->blockRts)) &&
        !probe_->lineGate.arriveAndWait())
      return hal::Error{"io_error", "测试引脚控制屏障超时"};
    // The physical mock pin changes first. Neither a failed return nor a throw proves
    // that the previous level is still present on real hardware.
    const LineOutcome outcome = dtr.has_value() ? probe_->dtrOutcome.load() : probe_->rtsOutcome.load();
    switch (outcome) {
      case LineOutcome::Success: return std::nullopt;
      case LineOutcome::IoError: return hal::Error{"io_error", "引脚控制测试失败，结果未知"};
      case LineOutcome::DeviceLost: return hal::Error{"device_lost", "串口测试断开"};
      case LineOutcome::ControlTimeout: return hal::Error{"control_timeout", "引脚控制 I/O 未能结束"};
      case LineOutcome::ThrowAfterSet: throw std::runtime_error("pin changed before driver threw");
      case LineOutcome::Stopping: return hal::Error{"stopping", "正在停止引脚控制"};
      case LineOutcome::Cancelled: return hal::Error{"cancelled", "引脚控制已取消"};
    }
    return std::nullopt;
  }
  void requestStop() override {
    ++probe_->stops;
    probe_->stopping = true;
  }
  bool shutdown(int) override {
    ++probe_->shutdowns;
    probe_->record("shutdown");
    probe_->sink = nullptr;
    return true;
  }

 private:
  std::shared_ptr<Probe> probe_;
  bool hardware_;
};

engine::Options probeOptions(const std::shared_ptr<Probe>& probe, int waitMs = 250) {
  engine::Options options;
  options.opWaitMs = waitMs;
  options.transportFactory = [probe](const project::Channel& ch, std::atomic<uint64_t>*) {
    const auto* serial = std::get_if<project::SerialSettings>(&ch.settings);
    return std::make_unique<ProbeTransport>(probe, serial && serial->flowControl == project::FlowControl::Hardware);
  };
  return options;
}

std::string addSerial(engine::Engine& eng, const char* flow = "none") {
  const ApiResult result = eng.createChannel(Json{{"displayName", "serial lines test"},
      {"type", "serial"}, {"settings", {{"portName", "COM99"}, {"baudRate", 115200}, {"dataBits", 8},
          {"parity", "none"}, {"stopBits", 1}, {"flowControl", flow}}},
      {"expectedRevision", eng.snapshot(0).at("projectRevision")}});
  CHECK_EQ(result.status, 201);
  return result.body.at("channel").at("id").get<std::string>();
}

std::vector<Json> readEvents(engine::Engine& eng) {
  uint64_t cursor = 0;
  std::string text;
  CHECK(eng.hub().read(cursor, UINT64_MAX, SIZE_MAX, text) == events::EventHub::Cursor::Ok);
  std::vector<Json> result;
  size_t at = 0;
  while ((at = text.find("\ndata: ", at)) != std::string::npos) {
    const size_t end = text.find("\n\n", at);
    CHECK(end != std::string::npos);
    result.push_back(Json::parse(text.substr(at + 7, end - at - 7)));
    at = end;
  }
  return result;
}

void checkOneTerminalEvent(engine::Engine& eng, const Json& op) {
  int terminal = 0;
  for (const Json& event : readEvents(eng)) {
    if (event.at("type") != "operation" || event.at("operation").at("id") != op.at("id")) continue;
    const Json& state = event.at("operation").at("state");
    if (state == "succeeded" || state == "failed" || state == "cancelled") ++terminal;
  }
  CHECK_EQ(terminal, 1);
}

void checkNoLinesAfterClose(engine::Engine& eng, const std::string& id) {
  bool closing = false;
  for (const Json& event : readEvents(eng)) {
    if (event.value("channelId", std::string()) != id) continue;
    if (event.at("type") == "channel.state" && event.at("state") == "closing") closing = true;
    if (closing) CHECK(event.at("type") != "channel.lines");
  }
  CHECK(closing);
}

template <typename F>
void awaitCondition(F&& f) {
  const int64_t deadline = clock::monotonicUs() + 2000000;
  while (!f() && clock::monotonicUs() < deadline)
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
  CHECK(f());
}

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

EDT_TEST(serial_modem_lines_track_state_emit_events_and_enforce_hardware_flow_gate) {
  auto probe = std::make_shared<Probe>();
  engine::Engine eng(probeOptions(probe));
  const std::string idNone = addSerial(eng);
  const std::string idHw = addSerial(eng, "hardware");
  CHECK(eng.snapshot(0).at("channels").at(0).at("modemLines").is_null());
  CHECK_EQ(eng.setModemLines(idNone, Json{{"dtr", false}}).status, 409);
  CHECK_EQ(awaitOp(eng, eng.openChannel(idNone)).at("state"), Json("succeeded"));
  CHECK_EQ(eng.snapshot(0).at("channels").at(0).at("modemLines"),
           (Json{{"dtr", true}, {"rts", true}, {"rtsControllable", true}}));
  for (const Json& request : {Json{{"dtr", false}}, Json{{"rts", false}},
                              Json{{"dtr", true}, {"rts", true}},
                              Json{{"dtr", false}, {"rts", false}}}) {
    const Json op = awaitOp(eng, eng.setModemLines(idNone, request));
    CHECK_EQ(op.at("state"), Json("succeeded"));
    CHECK_EQ(op.at("kind"), Json("serialLines"));
    CHECK(op.at("bytesWritten").is_null());
    CHECK_EQ(op.at("result").at("modemLines"), eng.snapshot(0).at("channels").at(0).at("modemLines"));
    CHECK_EQ(op.at("result").at("modemLines").at("dtr"), Json(probe->dtr.load()));
    CHECK_EQ(op.at("result").at("modemLines").at("rts"), Json(probe->rts.load()));
    checkOneTerminalEvent(eng, op);
  }
  CHECK_EQ(probe->dtr.load(), false);
  CHECK_EQ(probe->rts.load(), false);
  CHECK_EQ(probe->lineCalls.load(), 6);
  CHECK_EQ(awaitOp(eng, eng.closeChannel(idNone)).at("state"), Json("succeeded"));
  CHECK(eng.snapshot(0).at("channels").at(0).at("modemLines").is_null());

  CHECK_EQ(awaitOp(eng, eng.openChannel(idHw)).at("state"), Json("succeeded"));
  CHECK_EQ(eng.snapshot(0).at("channels").at(1).at("modemLines"),
           (Json{{"dtr", true}, {"rts", false}, {"rtsControllable", false}}));
  const int callsBefore = probe->lineCalls.load();
  for (const Json& request : {Json{{"rts", true}}, Json{{"rts", false}},
                              Json{{"dtr", false}, {"rts", false}}}) {
    const ApiResult blocked = eng.setModemLines(idHw, request);
    CHECK_EQ(blocked.status, 400);
    CHECK_EQ(blocked.body.at("error").at("code"), Json("invalid_field"));
    CHECK_EQ(blocked.body.at("error").at("field"), Json("rts"));
    CHECK_EQ(probe->lineCalls.load(), callsBefore);
    CHECK_EQ(probe->dtr.load(), true);  // combined request must not change DTR first
  }
  CHECK_EQ(awaitOp(eng, eng.setModemLines(idHw, Json{{"dtr", false}})).at("state"), Json("succeeded"));
  CHECK_EQ(eng.snapshot(0).at("channels").at(1).at("modemLines"),
           (Json{{"dtr", false}, {"rts", false}, {"rtsControllable", false}}));
  CHECK_EQ(awaitOp(eng, eng.closeChannel(idHw)).at("state"), Json("succeeded"));
}

EDT_TEST(serial_lines_failed_control_preserves_successful_pin_and_marks_only_attempted_pin_unknown) {
  for (LineOutcome outcome : {LineOutcome::IoError, LineOutcome::ThrowAfterSet}) {
    for (bool failRts : {false, true}) {
      for (const char* flow : {"none", "software", "hardware"}) {
        const bool hardware = std::string(flow) == "hardware";
        if (hardware && failRts) continue;
        auto probe = std::make_shared<Probe>();
        (failRts ? probe->rtsOutcome : probe->dtrOutcome) = outcome;
        engine::Engine eng(probeOptions(probe));
        const std::string id = addSerial(eng, flow);
        CHECK_EQ(awaitOp(eng, eng.openChannel(id)).at("state"), Json("succeeded"));
        const Json request = hardware ? Json{{"dtr", false}} : Json{{"dtr", false}, {"rts", false}};
        const Json op = awaitOp(eng, eng.setModemLines(id, request));
        CHECK_EQ(op.at("state"), Json("failed"));
        CHECK_EQ(op.at("error").at("code"), Json("io_error"));
        CHECK(op.at("bytesWritten").is_null());
        CHECK(op.at("result").is_null());
        const Json expected{{"dtr", failRts ? Json(false) : Json(nullptr)},
                            {"rts", failRts ? Json(nullptr) : Json(!hardware)},
                            {"rtsControllable", !hardware}};
        const Json snap = eng.snapshot(0);
        CHECK_EQ(snap.at("channels").at(0).at("state"), Json("running"));
        CHECK_EQ(snap.at("channels").at(0).at("modemLines"), expected);
        CHECK_EQ(probe->dtr.load(), false);  // the mock really changed before throwing/returning error
        CHECK_EQ(probe->rts.load(), failRts ? false : !hardware);
        CHECK_EQ(probe->lineCalls.load(), failRts ? 2 : 1);
        Json lastLines;
        for (const Json& event : readEvents(eng))
          if (event.at("type") == "channel.lines") lastLines = event.at("modemLines");
        CHECK_EQ(lastLines, expected);
        checkOneTerminalEvent(eng, op);
        CHECK(snap.at("operations").empty());  // no retry or compensating control was queued
        probe->dtrOutcome = LineOutcome::Success;
        probe->rtsOutcome = LineOutcome::Success;
        const Json recovery = awaitOp(eng, eng.setModemLines(id, Json{{failRts ? "rts" : "dtr", true}}));
        CHECK_EQ(recovery.at("state"), Json("succeeded"));  // only an explicit user request restores knowledge
        CHECK_EQ(recovery.at("result").at("modemLines").at(failRts ? "rts" : "dtr"), Json(true));
        CHECK_EQ(awaitOp(eng, eng.closeChannel(id)).at("state"), Json("succeeded"));
      }
    }
  }
}

EDT_TEST(serial_lines_device_loss_and_stuck_control_stop_channel_and_fail_queued_work) {
  for (LineOutcome outcome : {LineOutcome::DeviceLost, LineOutcome::ControlTimeout}) {
    auto probe = std::make_shared<Probe>();
    probe->blockRts = true;
    probe->rtsOutcome = outcome;
    engine::Engine eng(probeOptions(probe, 0));
    ReleaseOnExit release{probe};
    const std::string id = addSerial(eng);
    CHECK_EQ(awaitOp(eng, eng.openChannel(id)).at("state"), Json("succeeded"));
    const ApiResult controlling = eng.setModemLines(id, Json{{"dtr", false}, {"rts", false}});
    CHECK(probe->lineGate.waitEntered());
    CHECK_EQ(eng.snapshot(0).at("channels").at(0).at("modemLines"),
             (Json{{"dtr", false}, {"rts", nullptr}, {"rtsControllable", true}}));
    const ApiResult queuedLines = eng.setModemLines(id, Json{{"dtr", true}});
    const ApiResult queuedSend = eng.send(id, Json{{"encoding", "hex"}, {"data", "AA"}});
    const Json readRequest{{"unitId", 1}, {"functionCode", 3}, {"address", 0}, {"quantity", 1}};
    const ApiResult queuedModbus = eng.modbusRequest(id, readRequest);
    CHECK_EQ(queuedLines.status, 202);
    CHECK_EQ(queuedSend.status, 202);
    CHECK_EQ(queuedModbus.status, 202);
    probe->lineGate.release();
    const Json op = awaitOp(eng, controlling);
    const std::string code = outcome == LineOutcome::DeviceLost ? "device_lost" : "control_timeout";
    CHECK_EQ(op.at("state"), Json("failed"));
    CHECK_EQ(op.at("error").at("code"), Json(code));
    CHECK(op.at("bytesWritten").is_null());
    CHECK(op.at("result").is_null());
    const Json lines = awaitOp(eng, queuedLines);
    CHECK_EQ(lines.at("state"), Json("failed"));
    CHECK_EQ(lines.at("error").at("code"), Json(code));
    CHECK(lines.at("bytesWritten").is_null());
    CHECK(lines.at("result").is_null());
    for (const ApiResult& initial : {queuedSend, queuedModbus}) {
      const Json pending = awaitOp(eng, initial);
      CHECK_EQ(pending.at("state"), Json("failed"));
      CHECK_EQ(pending.at("error").at("code"), Json(code));
      CHECK_EQ(pending.at("bytesWritten"), Json(0));
      checkOneTerminalEvent(eng, pending);
    }
    const Json snap = eng.snapshot(0);
    CHECK_EQ(snap.at("channels").at(0).at("state"), Json("error"));
    CHECK_EQ(snap.at("channels").at(0).at("stateReason").at("code"), Json(code));
    CHECK(snap.at("channels").at(0).at("modemLines").is_null());
    CHECK_EQ(snap.at("channels").at(0).at("modbusBusy"), Json(false));
    CHECK_EQ(eng.setModemLines(id, Json{{"dtr", true}}).status, 409);
    CHECK_EQ(eng.send(id, Json{{"encoding", "hex"}, {"data", "BB"}}).status, 409);
    CHECK_EQ(eng.modbusRequest(id, readRequest).status, 409);
    CHECK_EQ(eng.openChannel(id).status, 409);
    CHECK_EQ(probe->lineCalls.load(), 2);
    CHECK_EQ(probe->writes.load(), 0);
    awaitCondition([&] { return probe->destroyed == 1; });
    CHECK_EQ(probe->shutdowns.load(), 1);
    checkOneTerminalEvent(eng, op);
    checkOneTerminalEvent(eng, lines);
    CHECK_EQ(awaitOp(eng, eng.closeChannel(id)).at("state"), Json("succeeded"));
    CHECK_EQ(eng.snapshot(0).at("channels").at(0).at("state"), Json("stopped"));
  }
}

EDT_TEST(serial_lines_hal_stopping_and_cancelled_are_cancelled_without_retries) {
  for (LineOutcome outcome : {LineOutcome::Stopping, LineOutcome::Cancelled}) {
    auto probe = std::make_shared<Probe>();
    probe->dtrOutcome = outcome;
    engine::Engine eng(probeOptions(probe));
    const std::string id = addSerial(eng);
    CHECK_EQ(awaitOp(eng, eng.openChannel(id)).at("state"), Json("succeeded"));
    const Json op = awaitOp(eng, eng.setModemLines(id, Json{{"dtr", false}, {"rts", false}}));
    CHECK_EQ(op.at("state"), Json("cancelled"));
    CHECK_EQ(op.at("error").at("code"), Json("cancelled"));
    CHECK(op.at("result").is_null());
    CHECK(op.at("bytesWritten").is_null());
    CHECK_EQ(probe->dtrCalls.load(), 1);
    CHECK_EQ(probe->rtsCalls.load(), 0);
    CHECK_EQ(eng.snapshot(0).at("channels").at(0).at("modemLines").at("dtr"), Json(nullptr));
    checkOneTerminalEvent(eng, op);
    CHECK_EQ(awaitOp(eng, eng.closeChannel(id)).at("state"), Json("succeeded"));
  }
}

EDT_TEST(serial_lines_close_during_first_pin_skips_second_and_cancels_queued_lines_with_null_count) {
  auto probe = std::make_shared<Probe>();
  probe->blockDtr = true;
  engine::Engine eng(probeOptions(probe, 0));
  ReleaseOnExit release{probe};
  const std::string id = addSerial(eng);
  CHECK_EQ(awaitOp(eng, eng.openChannel(id)).at("state"), Json("succeeded"));
  const ApiResult controlling = eng.setModemLines(id, Json{{"dtr", false}, {"rts", false}});
  CHECK(probe->lineGate.waitEntered());
  const int64_t before = clock::monotonicUs();
  const Json snap = eng.snapshot(0);
  CHECK(clock::monotonicUs() - before < 400000);
  CHECK_EQ(snap.at("channels").at(0).at("modemLines"),
           (Json{{"dtr", nullptr}, {"rts", true}, {"rtsControllable", true}}));
  CHECK_EQ(eng.getOperation(controlling.body.at("operation").at("id").get<std::string>()).
               body.at("operation").at("state"), Json("running"));
  const ApiResult queuedLines = eng.setModemLines(id, Json{{"rts", true}});
  const ApiResult queuedSend = eng.send(id, Json{{"encoding", "hex"}, {"data", "AA"}});
  const int64_t closeBefore = clock::monotonicUs();
  const ApiResult closing = eng.closeChannel(id);
  CHECK(clock::monotonicUs() - closeBefore < 400000);
  CHECK_EQ(closing.status, 202);  // the control is still blocked, but no engine lock is occupied
  CHECK_EQ(probe->stops.load(), 1);
  CHECK_EQ(eng.snapshot(0).at("channels").at(0).at("state"), Json("closing"));
  CHECK(eng.snapshot(0).at("channels").at(0).at("modemLines").is_null());
  CHECK_EQ(eng.setModemLines(id, Json{{"dtr", true}}).status, 409);
  const Json cancelledLines = awaitOp(eng, queuedLines);
  CHECK_EQ(cancelledLines.at("state"), Json("cancelled"));
  CHECK(cancelledLines.at("bytesWritten").is_null());
  CHECK(cancelledLines.at("result").is_null());
  const Json cancelledSend = awaitOp(eng, queuedSend);
  CHECK_EQ(cancelledSend.at("state"), Json("cancelled"));
  CHECK_EQ(cancelledSend.at("bytesWritten"), Json(0));
  CHECK_EQ(probe->destroyed.load(), 0);  // the in-flight pin still owns a live instance
  probe->lineGate.release();
  const Json partial = awaitOp(eng, controlling);
  CHECK_EQ(partial.at("state"), Json("cancelled"));
  CHECK(partial.at("result").is_null());
  CHECK(partial.at("bytesWritten").is_null());
  CHECK_EQ(probe->dtr.load(), false);  // a confirmed first pin is not rolled back
  CHECK_EQ(probe->rts.load(), true);
  CHECK_EQ(probe->rtsCalls.load(), 0);
  CHECK_EQ(probe->writes.load(), 0);
  const Json closed = awaitOp(eng, closing);
  CHECK_EQ(closed.at("state"), Json("succeeded"));
  CHECK_EQ(probe->destroyed.load(), 1);
  checkNoLinesAfterClose(eng, id);
  for (const Json& op : {partial, cancelledLines, cancelledSend, closed}) checkOneTerminalEvent(eng, op);
}

EDT_TEST(serial_lines_fully_confirmed_control_finishing_after_close_succeeds_without_live_result) {
  for (bool combined : {false, true}) {
    auto probe = std::make_shared<Probe>();
    probe->blockDtr = !combined;
    probe->blockRts = combined;
    engine::Engine eng(probeOptions(probe, 0));
    ReleaseOnExit release{probe};
    const std::string id = addSerial(eng);
    CHECK_EQ(awaitOp(eng, eng.openChannel(id)).at("state"), Json("succeeded"));
    const ApiResult controlling = eng.setModemLines(id, combined ? Json{{"dtr", false}, {"rts", false}}
                                                                : Json{{"dtr", false}});
    CHECK(probe->lineGate.waitEntered());
    CHECK_EQ(eng.snapshot(0).at("channels").at(0).at("modemLines"),
             (Json{{"dtr", combined ? Json(false) : Json(nullptr)},
                   {"rts", combined ? Json(nullptr) : Json(true)}, {"rtsControllable", true}}));
    const ApiResult closing = eng.closeChannel(id);
    CHECK_EQ(closing.status, 202);
    probe->lineGate.release();
    const Json controlled = awaitOp(eng, controlling);
    CHECK_EQ(controlled.at("state"), Json("succeeded"));
    CHECK(controlled.at("bytesWritten").is_null());
    CHECK(controlled.at("result").at("modemLines").is_null());
    CHECK_EQ(probe->dtr.load(), false);
    CHECK_EQ(probe->rts.load(), !combined);
    CHECK_EQ(probe->lineCalls.load(), combined ? 2 : 1);
    CHECK_EQ(awaitOp(eng, closing).at("state"), Json("succeeded"));
    CHECK(eng.snapshot(0).at("channels").at(0).at("modemLines").is_null());
    checkNoLinesAfterClose(eng, id);
    checkOneTerminalEvent(eng, controlled);
  }
}

EDT_TEST(serial_lines_device_lost_callback_during_control_keeps_old_instance_alive_and_stops_second_pin) {
  auto probe = std::make_shared<Probe>();
  probe->blockDtr = true;
  engine::Engine eng(probeOptions(probe, 0));
  ReleaseOnExit release{probe};
  const std::string id = addSerial(eng);
  CHECK_EQ(awaitOp(eng, eng.openChannel(id)).at("state"), Json("succeeded"));
  const ApiResult controlling = eng.setModemLines(id, Json{{"dtr", false}, {"rts", false}});
  CHECK(probe->lineGate.waitEntered());
  hal::Sink* sink = probe->sink.load();
  CHECK(sink != nullptr);
  std::thread reader([sink] { sink->onStopped(false, hal::Error{"device_lost", "测试设备断开"}, clock::monotonicUs()); });
  reader.join();
  CHECK_EQ(eng.snapshot(0).at("channels").at(0).at("state"), Json("error"));
  CHECK(eng.snapshot(0).at("channels").at(0).at("modemLines").is_null());
  CHECK_EQ(probe->destroyed.load(), 0);
  probe->lineGate.release();
  const Json controlled = awaitOp(eng, controlling);
  CHECK_EQ(controlled.at("state"), Json("failed"));
  CHECK_EQ(controlled.at("error").at("code"), Json("device_lost"));
  CHECK(controlled.at("result").is_null());
  CHECK(controlled.at("bytesWritten").is_null());
  CHECK_EQ(probe->rtsCalls.load(), 0);
  awaitCondition([&] { return probe->destroyed == 1; });
  CHECK_EQ(probe->shutdowns.load(), 1);
  checkOneTerminalEvent(eng, controlled);
  CHECK_EQ(awaitOp(eng, eng.closeChannel(id)).at("state"), Json("succeeded"));
}

EDT_TEST(serial_lines_device_lost_callback_and_close_in_both_orders_do_not_restore_old_instance) {
  for (bool callbackFirst : {false, true}) {
    auto probe = std::make_shared<Probe>();
    probe->blockDtr = true;
    engine::Engine eng(probeOptions(probe, 0));
    ReleaseOnExit release{probe};
    const std::string id = addSerial(eng);
    CHECK_EQ(awaitOp(eng, eng.openChannel(id)).at("state"), Json("succeeded"));
    const ApiResult controlling = eng.setModemLines(id, Json{{"dtr", false}, {"rts", false}});
    CHECK(probe->lineGate.waitEntered());
    const ApiResult queuedLines = eng.setModemLines(id, Json{{"rts", true}});
    hal::Sink* sink = probe->sink.load();
    CHECK(sink != nullptr);
    const auto deliverLost = [&] {
      // Models a callback already claimed by an I/O thread before requestStop, but
      // delivered on either side of the close request's engine-lock acquisition.
      std::thread reader([sink] { sink->onStopped(false, hal::Error{"device_lost", "测试设备断开"}, clock::monotonicUs()); });
      reader.join();
    };
    if (callbackFirst) deliverLost();
    const ApiResult closing = eng.closeChannel(id);
    CHECK_EQ(closing.status, 202);
    if (!callbackFirst) deliverLost();
    CHECK_EQ(eng.snapshot(0).at("channels").at(0).at("state"), Json("closing"));
    CHECK(eng.snapshot(0).at("channels").at(0).at("modemLines").is_null());
    CHECK_EQ(probe->destroyed.load(), 0);
    const Json queued = awaitOp(eng, queuedLines);
    CHECK_EQ(queued.at("state"), Json(callbackFirst ? "failed" : "cancelled"));
    CHECK(queued.at("bytesWritten").is_null());
    probe->lineGate.release();
    const Json controlled = awaitOp(eng, controlling);
    CHECK_EQ(controlled.at("state"), Json("cancelled"));
    CHECK(controlled.at("result").is_null());
    CHECK_EQ(probe->rtsCalls.load(), 0);
    CHECK_EQ(awaitOp(eng, closing).at("state"), Json("succeeded"));
    CHECK_EQ(probe->shutdowns.load(), 1);
    CHECK_EQ(probe->destroyed.load(), 1);
    CHECK_EQ(eng.snapshot(0).at("channels").at(0).at("state"), Json("stopped"));
    checkNoLinesAfterClose(eng, id);
    checkOneTerminalEvent(eng, controlled);
    checkOneTerminalEvent(eng, queued);
  }
}

EDT_TEST(serial_lines_and_writes_are_worker_serialized_and_close_can_cancel_queued_lines) {
  for (bool closeDuringWrite : {false, true}) {
    auto probe = std::make_shared<Probe>();
    probe->blockWrite = true;
    engine::Engine eng(probeOptions(probe, 0));
    ReleaseOnExit release{probe};
    const std::string id = addSerial(eng);
    CHECK_EQ(awaitOp(eng, eng.openChannel(id)).at("state"), Json("succeeded"));
    const ApiResult firstSend = eng.send(id, Json{{"encoding", "hex"}, {"data", "AA"}});
    CHECK(probe->writeGate.waitEntered());
    const ApiResult lines = eng.setModemLines(id, Json{{"dtr", false}, {"rts", false}});
    const ApiResult secondSend = eng.send(id, Json{{"encoding", "hex"}, {"data", "BB"}});
    CHECK_EQ(lines.status, 202);
    CHECK_EQ(probe->lineCalls.load(), 0);
    CHECK_EQ(eng.snapshot(0).at("channels").at(0).at("modemLines").at("dtr"), Json(true));
    ApiResult closing;
    if (closeDuringWrite) closing = eng.closeChannel(id);
    probe->writeGate.release();
    const Json sent = awaitOp(eng, firstSend);
    const Json controlled = awaitOp(eng, lines);
    const Json sent2 = awaitOp(eng, secondSend);
    if (closeDuringWrite) {
      CHECK_EQ(sent.at("state"), Json("cancelled"));
      CHECK_EQ(controlled.at("state"), Json("cancelled"));
      CHECK(controlled.at("bytesWritten").is_null());
      CHECK_EQ(sent2.at("state"), Json("cancelled"));
      CHECK_EQ(sent2.at("bytesWritten"), Json(0));
      CHECK_EQ(awaitOp(eng, closing).at("state"), Json("succeeded"));
      CHECK_EQ(probe->callOrder(), (std::vector<std::string>{"write", "shutdown"}));
      checkNoLinesAfterClose(eng, id);
    } else {
      CHECK_EQ(sent.at("state"), Json("succeeded"));
      CHECK_EQ(controlled.at("state"), Json("succeeded"));
      CHECK_EQ(sent2.at("state"), Json("succeeded"));
      CHECK_EQ(probe->callOrder(), (std::vector<std::string>{"write", "dtr", "rts", "write"}));
      CHECK_EQ(eng.snapshot(0).at("channels").at(0).at("modemLines"),
               (Json{{"dtr", false}, {"rts", false}, {"rtsControllable", true}}));
      CHECK_EQ(awaitOp(eng, eng.closeChannel(id)).at("state"), Json("succeeded"));
    }
    for (const Json& op : {sent, controlled, sent2}) checkOneTerminalEvent(eng, op);
  }
}

EDT_TEST_MAIN()
