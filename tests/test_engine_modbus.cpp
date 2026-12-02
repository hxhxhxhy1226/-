// Engine/codec/transaction integration without physical devices. The independent
// transport thread delivers RX and explicit timer ticks; write() only records the
// bytes. This allows deadline and immediate-reply races to be exercised directly.
#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "core/bytes.h"
#include "core/clock.h"
#include "core/engine.h"
#include "core/json.h"
#include "protocol/modbus.h"
#include "testing.h"

using namespace edt;

namespace {

using Bytes = std::vector<uint8_t>;

Bytes hx(const char* text) {
  auto parsed = bytes::parseHex(text);
  CHECK(parsed.has_value());
  return *parsed;
}

struct Input {
  Bytes data;
  bool tick = false;
  int64_t timeUs = 0;  // zero: use the actual monotonic clock on delivery
};

struct Wire {
  std::mutex mu;
  std::condition_variable cv;
  std::deque<Input> input;
  std::vector<Bytes> writes;
  bool stopping = false;
  bool partialWrite = false;
  bool writeCountKnown = true;
  bool throwWrite = false;
  size_t partialBytes = 0;
  size_t delivered = 0;

  void inject(Input item) {
    std::unique_lock<std::mutex> lock(mu);
    const size_t target = delivered + input.size() + 1;
    input.push_back(std::move(item));
    cv.notify_all();
    CHECK(cv.wait_for(lock, std::chrono::seconds(2), [&] { return delivered >= target; }));
  }

  void receive(const Bytes& data, int64_t timeUs = 0) { inject(Input{data, false, timeUs}); }
  void tick(int64_t timeUs) { inject(Input{{}, true, timeUs}); }

  Bytes waitWrite(size_t count) {
    std::unique_lock<std::mutex> lock(mu);
    CHECK(cv.wait_for(lock, std::chrono::seconds(2), [&] { return writes.size() >= count; }));
    return writes.at(count - 1);
  }

  size_t writeCount() {
    std::lock_guard<std::mutex> lock(mu);
    return writes.size();
  }
};

class ControlledTransport final : public hal::Transport {
 public:
  explicit ControlledTransport(std::shared_ptr<Wire> wire) : wire_(std::move(wire)) {}
  ~ControlledTransport() override { shutdown(1000); }

  std::optional<hal::Error> open(const std::atomic<bool>& cancel, hal::Endpoint& endpoint) override {
    if (cancel) return hal::Error{"cancelled", "已取消"};
    endpoint.localAddress = "127.0.0.1";
    endpoint.localPort = 12345;
    endpoint.remoteAddress = "127.0.0.1";
    endpoint.remotePort = 502;
    return std::nullopt;
  }

  void start(hal::Sink* sink) override {
    thread_ = std::thread([wire = wire_, sink] {
      std::unique_lock<std::mutex> lock(wire->mu);
      while (!wire->stopping) {
        wire->cv.wait(lock, [&] { return wire->stopping || !wire->input.empty(); });
        if (wire->stopping) break;
        Input item = std::move(wire->input.front());
        wire->input.pop_front();
        lock.unlock();
        const int64_t now = item.timeUs != 0 ? item.timeUs : clock::monotonicUs();
        if (item.tick)
          sink->onTick(now);
        else
          sink->onReceive(hal::RxInfo{}, item.data.data(), item.data.size(), now);
        lock.lock();
        ++wire->delivered;
        wire->cv.notify_all();
      }
    });
  }

  hal::WriteResult write(uint64_t, const uint8_t* data, size_t len) override {
    std::lock_guard<std::mutex> lock(wire_->mu);
    hal::WriteResult result;
    result.bytesWritten = wire_->partialWrite ? std::min(wire_->partialBytes, len) : len;
    result.bytesWrittenKnown = wire_->writeCountKnown;
    if (wire_->partialWrite) result.error = hal::Error{"write_timeout", "测试对端：部分写入"};
    wire_->writes.emplace_back(data, data + result.bytesWritten);
    wire_->cv.notify_all();
    if (wire_->throwWrite) throw std::runtime_error("transport result is unknown");
    return result;
  }

  void requestStop() override {
    {
      std::lock_guard<std::mutex> lock(wire_->mu);
      wire_->stopping = true;
    }
    wire_->cv.notify_all();
  }

  bool shutdown(int) override {
    requestStop();
    if (thread_.joinable()) thread_.join();
    return true;
  }

 private:
  std::shared_ptr<Wire> wire_;
  std::thread thread_;
};

engine::Options optionsFor(const std::shared_ptr<Wire>& wire) {
  engine::Options options;
  options.opWaitMs = 0;
  options.transportFactory = [wire](const project::Channel&, std::atomic<uint64_t>*) {
    return std::make_unique<ControlledTransport>(wire);
  };
  return options;
}

Json awaitOp(engine::Engine& eng, const ApiResult& initial) {
  CHECK(initial.status == 200 || initial.status == 202);
  Json op = initial.body.at("operation");
  const int64_t deadline = clock::monotonicUs() + 2000000;
  while (op.at("state") == "queued" || op.at("state") == "running") {
    CHECK(clock::monotonicUs() < deadline);
    std::this_thread::sleep_for(std::chrono::milliseconds(2));
    const ApiResult result = eng.getOperation(op.at("id").get<std::string>());
    CHECK_EQ(result.status, 200);
    op = result.body.at("operation");
  }
  return op;
}

std::string addChannel(engine::Engine& eng, modbus::Transport transport) {
  Json settings;
  if (transport == modbus::Transport::Rtu) {
    settings = Json{{"portName", "COM9999"}, {"baudRate", 115200}, {"dataBits", 8},
                    {"parity", "even"}, {"stopBits", 1}, {"flowControl", "none"}};
  } else {
    settings = Json{{"host", "127.0.0.1"}, {"port", 502}, {"connectTimeoutMs", 1000}};
  }
  const ApiResult created = eng.createChannel(Json{{"displayName", "独立测试对端"},
      {"type", transport == modbus::Transport::Rtu ? "serial" : "tcpClient"},
      {"settings", settings}, {"expectedRevision", "1"}});
  CHECK_EQ(created.status, 201);
  return created.body.at("channel").at("id").get<std::string>();
}

std::vector<Json> readEvents(engine::Engine& eng) {
  uint64_t cursor = 0;
  std::string text;
  CHECK_EQ(eng.hub().read(cursor, UINT64_MAX, SIZE_MAX, text), edt::events::EventHub::Cursor::Ok);
  std::vector<Json> out;
  size_t pos = 0;
  while ((pos = text.find("\ndata: ", pos)) != std::string::npos) {
    const size_t end = text.find("\n\n", pos);
    CHECK(end != std::string::npos);
    out.push_back(Json::parse(text.substr(pos + 7, end - pos - 7)));
    pos = end;
  }
  return out;
}

struct Fixture {
  std::shared_ptr<Wire> wire = std::make_shared<Wire>();
  engine::Engine eng{optionsFor(wire)};
  modbus::Transport transport;
  std::string id;

  explicit Fixture(modbus::Transport mode) : transport(mode), id(addChannel(eng, mode)) {
    const Json opened = awaitOp(eng, eng.openChannel(id));
    CHECK_EQ(opened.at("state"), Json("succeeded"));
  }

  Json readRequest() const {
    return Json{{"unitId", 1}, {"functionCode", 3}, {"address", 0},
                {"quantity", 2}, {"timeoutMs", 1000}};
  }

  Bytes reply(uint16_t tid = 1) const {
    if (transport == modbus::Transport::Rtu) return hx("01 03 04 00 0A 00 14 DA 3E");
    Bytes data = hx("00 01 00 00 00 07 01 03 04 00 0A 00 14");
    data[0] = static_cast<uint8_t>(tid >> 8);
    data[1] = static_cast<uint8_t>(tid);
    return data;
  }

  Bytes request() const {
    return transport == modbus::Transport::Rtu ? hx("01 03 00 00 00 02 C4 0B")
                                              : hx("00 01 00 00 00 06 01 03 00 00 00 02");
  }

  Json channel() { return eng.snapshot(0).at("channels").at(0); }

  void observe() {
    const ApiResult result = eng.updateSettings(Json{{"expectedRevision", "2"},
        {"parsers", Json::array({Json{{"id", "parser-test"}, {"channelId", id},
          {"protocol", transport == modbus::Transport::Rtu ? "modbusRtu" : "modbusTcp"}}})}});
    CHECK_EQ(result.status, 200);
  }

  void restoreWrites() {
    std::lock_guard<std::mutex> lock(wire->mu);
    wire->partialWrite = false;
    wire->writeCountKnown = true;
    wire->throwWrite = false;
  }

  std::vector<Json> events() { return readEvents(eng); }
};

void checkError(const ApiResult& result, int status, const char* code) {
  CHECK_EQ(result.status, status);
  CHECK_EQ(result.body.at("error").at("code"), Json(code));
}

}  // namespace

EDT_TEST(engine_rtt_exposes_raw_data_and_only_the_bridge_endpoint) {
  for (bool bridge : {false, true}) {
    auto wire = std::make_shared<Wire>();
    engine::Engine eng(optionsFor(wire));
    const Json settings = bridge ? Json{{"mode", "bridge"}, {"host", "127.0.0.1"}, {"port", 19021}, {"connectTimeoutMs", 3000}}
                                 : Json{{"mode", "usb"}, {"device", "STM32F407VG"}, {"interface", "SWD"}, {"speedKHz", 4000}, {"connectTimeoutMs", 10000}};
    const auto created = eng.createChannel(Json{{"displayName", "RTT"}, {"type", "jlinkRtt"},
                                                {"settings", settings}, {"expectedRevision", "1"}});
    CHECK_EQ(created.status, 201);
    const std::string id = created.body.at("channel").at("id").get<std::string>();
    const Json opened = awaitOp(eng, eng.openChannel(id));
    CHECK_EQ(opened.at("state"), Json("succeeded"));
    const Json endpoint = opened.at("result").at("endpoint");
    if (bridge) {
      CHECK_EQ(endpoint.at("remotePort"), Json(502));  // supplied by the test HAL
    } else {
      CHECK(endpoint.is_null());
    }
    Json request{{"unitId", 1}, {"functionCode", 3}, {"address", 0}, {"quantity", 1}};
    checkError(eng.modbusRequest(id, request), 501, "unsupported");
    request["preview"] = true;
    checkError(eng.modbusRequest(id, request), 501, "unsupported");
    CHECK_EQ(wire->writeCount(), 0u);
    const Bytes adu = hx("00 01 00 00 00 06 01 03 00 00 00 01");  // valid Modbus bytes still remain raw
    wire->receive(adu);
    const Json sent = awaitOp(eng, eng.send(id, Json{{"encoding", "hex"}, {"data", bytes::toHex(adu)}}));
    CHECK_EQ(sent.at("state"), Json("succeeded"));
    CHECK_EQ(wire->waitWrite(1), adu);
    const Json snap = eng.snapshot(0);
    const auto& caps = snap.at("capabilities");
    CHECK_EQ(caps.at("jlinkRtt"), Json(true));
    CHECK_EQ(caps.at("rawSend").at("jlinkRtt"), Json(true));
    CHECK(caps.at("modbusRequests").at("jlinkRtt").is_null());
    CHECK(caps.at("modbusObserve").at("jlinkRtt").is_null());
    const Json& channel = snap.at("channels").at(0);
    CHECK_EQ(channel.at("endpoint"), endpoint);
    CHECK_EQ(channel.at("counters").at("rxBytes"), Json(std::to_string(adu.size())));
    CHECK_EQ(channel.at("counters").at("txBytes"), Json(std::to_string(adu.size())));
    size_t running = 0, data = 0;
    for (const auto& event : readEvents(eng)) {
      CHECK_NE(event.at("type"), Json("modbus.frame"));
      if (event.at("type") == "channel.state" && event.at("state") == "running") {
        CHECK_EQ(event.at("endpoint"), endpoint);
        ++running;
      }
      if (event.at("type") == "data") {
        CHECK_EQ(event.at("channelId"), Json(id));
        CHECK_EQ(event.at("data"), Json(bytes::toBase64(adu)));
        ++data;
      }
    }
    CHECK_EQ(running, 1u);
    CHECK_EQ(data, 2u);
  }
}

EDT_TEST(engine_modbus_exact_bytes_split_reply_mutex_and_snapshot_without_resend) {
  for (modbus::Transport mode : {modbus::Transport::Rtu, modbus::Transport::Tcp}) {
    Fixture f(mode);
    Json request = f.readRequest();
    request["preview"] = true;
    const ApiResult preview = f.eng.modbusRequest(f.id, request);
    CHECK_EQ(preview.status, 200);
    CHECK_EQ(f.wire->writeCount(), 0u);
    CHECK_EQ(preview.body.at("preview").at("transactionIdPlaceholder"), Json(mode == modbus::Transport::Tcp));
    request.erase("preview");
    const ApiResult pending = f.eng.modbusRequest(f.id, request);
    CHECK_EQ(f.wire->waitWrite(1), f.request());
    CHECK(f.channel().at("modbusBusy").get<bool>());
    checkError(f.eng.send(f.id, Json{{"encoding", "hex"}, {"data", "00 FF"}}), 409, "modbus_busy");
    checkError(f.eng.modbusRequest(f.id, request), 409, "modbus_busy");
    for (int i = 0; i < 3; ++i) {
      CHECK(f.channel().at("modbusBusy").get<bool>());
      CHECK_EQ(f.wire->writeCount(), 1u);
    }
    const Bytes response = f.reply();
    f.wire->receive(Bytes(response.begin(), response.begin() + 4));
    const ApiResult halfReply = f.eng.getOperation(pending.body.at("operation").at("id").get<std::string>());
    CHECK_EQ(halfReply.body.at("operation").at("state"), Json("running"));
    f.wire->receive(Bytes(response.begin() + 4, response.end()));
    const Json done = awaitOp(f.eng, pending);
    CHECK_EQ(done.at("state"), Json("succeeded"));
    CHECK_EQ(done.at("bytesWritten"), Json(f.request().size()));
    CHECK_EQ(done.at("result").at("registers"), Json::array({10, 20}));
    CHECK_EQ(done.at("result").at("responseAdu"), Json(bytes::toHex(response)));
    CHECK(!f.channel().at("modbusBusy").get<bool>());
    const Json afterReply = f.channel();
    CHECK_EQ(afterReply.at("counters").at("rxBytes"), Json(std::to_string(response.size())));
    CHECK_EQ(f.wire->writeCount(), 1u);
    const Json raw = awaitOp(f.eng, f.eng.send(f.id, Json{{"encoding", "hex"}, {"data", "00 FF"}}));
    CHECK_EQ(raw.at("state"), Json("succeeded"));
    CHECK_EQ(f.wire->waitWrite(2), hx("00 FF"));
    CHECK(!f.channel().at("modbusBusy").get<bool>());
  }
}

EDT_TEST(engine_modbus_exception_is_failed_and_keeps_channel_running) {
  for (modbus::Transport mode : {modbus::Transport::Rtu, modbus::Transport::Tcp}) {
    Fixture f(mode);
    const ApiResult pending = f.eng.modbusRequest(f.id, f.readRequest());
    CHECK_EQ(f.wire->waitWrite(1), f.request());
    f.wire->receive(mode == modbus::Transport::Rtu ? hx("01 83 02 C0 F1")
                                                  : hx("00 01 00 00 00 03 01 83 02"));
    const Json done = awaitOp(f.eng, pending);
    CHECK_EQ(done.at("state"), Json("failed"));
    CHECK_EQ(done.at("error").at("code"), Json("modbus_exception"));
    CHECK_EQ(done.at("error").at("exceptionCode"), Json(2));
    CHECK_EQ(done.at("bytesWritten"), Json(f.request().size()));
    const Json afterException = f.channel();
    CHECK_EQ(afterException.at("state"), Json("running"));
    CHECK_EQ(f.wire->writeCount(), 1u);
  }
}

EDT_TEST(engine_modbus_late_reply_before_timer_tick_does_not_succeed) {
  for (modbus::Transport mode : {modbus::Transport::Rtu, modbus::Transport::Tcp}) {
    Fixture f(mode);
    Json request = f.readRequest();
    request["timeoutMs"] = 10;
    const ApiResult pending = f.eng.modbusRequest(f.id, request);
    CHECK_EQ(f.wire->waitWrite(1), f.request());
    // Acquire the snapshot lock after the writer, then wait past its deadline.
    CHECK(f.channel().at("modbusBusy").get<bool>());
    std::this_thread::sleep_for(std::chrono::milliseconds(25));
    f.wire->receive(f.reply());  // no timer callback has occurred in this test
    const Json done = awaitOp(f.eng, pending);
    CHECK_EQ(done.at("state"), Json("failed"));
    CHECK_EQ(done.at("error").at("code"), Json("timeout"));
    CHECK_EQ(done.at("bytesWritten"), Json(f.request().size()));
    CHECK(!f.channel().at("modbusBusy").get<bool>());
    size_t late = 0;
    for (const Json& event : f.events()) {
      if (event.at("type") == "modbus.frame" && event.at("direction") == "rx") {
        CHECK_EQ(event.at("status"), Json("late"));
        CHECK_EQ(event.at("bytes"), Json(bytes::toHex(f.reply())));
        ++late;
      }
    }
    CHECK_EQ(late, 1u);
    CHECK_EQ(f.wire->writeCount(), 1u);
  }
}

EDT_TEST(engine_modbus_raw_rtu_request_cannot_claim_a_later_manual_response) {
  Fixture f(modbus::Transport::Rtu);
  const Json raw = awaitOp(f.eng, f.eng.send(f.id,
      Json{{"encoding", "hex"}, {"data", "01 03 00 00 00 02 C4 0B"}}));
  CHECK_EQ(raw.at("state"), Json("succeeded"));
  CHECK_EQ(f.wire->waitWrite(1), f.request());
  const ApiResult pending = f.eng.modbusRequest(f.id, f.readRequest());
  CHECK_EQ(f.wire->waitWrite(2), f.request());
  f.wire->receive(f.reply());
  const Json done = awaitOp(f.eng, pending);
  CHECK_EQ(done.at("state"), Json("failed"));
  CHECK_EQ(done.at("error").at("code"), Json("ambiguous_response"));
  CHECK_EQ(done.at("result").at("responseAdu"), Json(bytes::toHex(f.reply())));
  const Json afterAmbiguous = f.channel();
  CHECK_EQ(afterAmbiguous.at("state"), Json("running"));
  CHECK_EQ(f.wire->writeCount(), 2u);
}

EDT_TEST(engine_modbus_partial_write_and_close_have_accurate_terminal_results) {
  for (bool partial : {true, false}) {
    Fixture f(modbus::Transport::Tcp);
    {
      std::lock_guard<std::mutex> lock(f.wire->mu);
      f.wire->partialWrite = partial;
      f.wire->partialBytes = 3;
    }
    const ApiResult pending = f.eng.modbusRequest(f.id, f.readRequest());
    CHECK_EQ(f.wire->waitWrite(1), partial ? hx("00 01 00") : f.request());
    if (!partial) {
      CHECK(f.channel().at("modbusBusy").get<bool>());
      const Json closed = awaitOp(f.eng, f.eng.closeChannel(f.id));
      CHECK_EQ(closed.at("state"), Json("succeeded"));
    }
    const Json done = awaitOp(f.eng, pending);
    CHECK_EQ(done.at("state"), Json(partial ? "failed" : "cancelled"));
    CHECK_EQ(done.at("bytesWritten"), Json(partial ? size_t{3} : f.request().size()));
    CHECK_EQ(done.at("error").at("code"), Json(partial ? "write_timeout" : "cancelled"));
    CHECK(!f.channel().at("modbusBusy").get<bool>());
    CHECK_EQ(f.wire->writeCount(), 1u);
  }
}

EDT_TEST(engine_modbus_unknown_write_count_is_null_and_later_reply_is_tainted) {
  for (modbus::Transport mode : {modbus::Transport::Rtu, modbus::Transport::Tcp}) {
    Fixture f(mode);
    {
      std::lock_guard<std::mutex> lock(f.wire->mu);
      f.wire->partialWrite = true;
      f.wire->partialBytes = 0;
      f.wire->writeCountKnown = false;
    }
    const ApiResult pending = f.eng.modbusRequest(f.id, f.readRequest());
    CHECK_EQ(f.wire->waitWrite(1), Bytes{});
    const Json done = awaitOp(f.eng, pending);
    CHECK_EQ(done.at("state"), Json("failed"));
    CHECK_EQ(done.at("error").at("code"), Json("write_timeout"));
    CHECK(done.at("bytesWritten").is_null());
    const Json afterWrite = f.channel();
    CHECK_EQ(afterWrite.at("counters").at("txBytes"), Json("0"));
    CHECK(!afterWrite.at("modbusBusy").get<bool>());
    f.wire->receive(f.reply());
    size_t late = 0;
    for (const Json& event : f.events())
      if (event.at("type") == "modbus.frame" && event.at("status") == "late") ++late;
    CHECK_EQ(late, 1u);
    CHECK_EQ(f.wire->writeCount(), 1u);
  }
}

EDT_TEST(engine_unknown_raw_write_preserves_late_isolation_without_inventing_tx) {
  for (modbus::Transport mode : {modbus::Transport::Rtu, modbus::Transport::Tcp}) {
    for (int failure : {0, 1, 2}) {  // unknown zero, confirmed prefix, throwing write
      Fixture f(mode);
      f.observe();
      const size_t confirmed = failure == 1 ? 3 : 0;
      {
        std::lock_guard<std::mutex> lock(f.wire->mu);
        f.wire->partialWrite = failure != 2;
        f.wire->partialBytes = confirmed;
        f.wire->writeCountKnown = false;
        f.wire->throwWrite = failure == 2;
      }
      const Json raw = awaitOp(f.eng, f.eng.send(f.id,
          Json{{"encoding", "hex"}, {"data", bytes::toHex(f.request())}}));
      CHECK_EQ(raw.at("state"), Json("failed"));
      CHECK(raw.at("bytesWritten").is_null());
      const Json afterRaw = f.channel();
      CHECK_EQ(afterRaw.at("state"), Json("running"));
      CHECK_EQ(afterRaw.at("counters").at("txBytes"), Json(std::to_string(confirmed)));
      size_t txData = 0;
      for (const Json& event : f.events()) {
        if (event.at("type") == "data" && event.at("direction") == "tx") {
          CHECK_EQ(event.at("byteCount"), Json(confirmed));
          ++txData;
        }
        if (event.at("type") == "modbus.frame" && event.at("direction") == "tx")
          CHECK(event.at("bytes") != bytes::toHex(f.request()));
      }
      CHECK_EQ(txData, confirmed == 0 ? size_t{0} : size_t{1});
      f.restoreWrites();
      const ApiResult pending = f.eng.modbusRequest(f.id, f.readRequest());
      Bytes expected = f.request();
      if (mode == modbus::Transport::Tcp) expected[1] = 2;
      CHECK_EQ(f.wire->waitWrite(2), expected);
      f.wire->receive(f.reply());
      if (mode == modbus::Transport::Rtu) {
        const Json done = awaitOp(f.eng, pending);
        CHECK_EQ(done.at("state"), Json("failed"));
        CHECK_EQ(done.at("error").at("code"), Json("ambiguous_response"));
      } else {
        const ApiResult waiting = f.eng.getOperation(pending.body.at("operation").at("id").get<std::string>());
        CHECK_EQ(waiting.body.at("operation").at("state"), Json("running"));
        f.wire->receive(f.reply(2));
        const Json done = awaitOp(f.eng, pending);
        CHECK_EQ(done.at("state"), Json("succeeded"));
        CHECK_EQ(done.at("result").at("transactionId"), Json(2));
        size_t late = 0;
        for (const Json& event : f.events())
          if (event.at("type") == "modbus.frame" && event.at("status") == "late") ++late;
        CHECK_EQ(late, 1u);
      }
      const Json afterReply = f.channel();
      CHECK_EQ(afterReply.at("counters").at("txBytes"), Json(std::to_string(confirmed + expected.size())));
      CHECK_EQ(f.wire->writeCount(), 2u);
    }
  }
}

EDT_TEST(engine_unknown_raw_tcp_suffix_uses_previously_confirmed_partial_frame) {
  Fixture f(modbus::Transport::Tcp);
  f.observe();
  const Bytes request = f.request();
  const Bytes head(request.begin(), request.begin() + 5);
  const Bytes tail(request.begin() + 5, request.end());
  const Json first = awaitOp(f.eng, f.eng.send(f.id,
      Json{{"encoding", "hex"}, {"data", bytes::toHex(head)}}));
  CHECK_EQ(first.at("state"), Json("succeeded"));
  CHECK_EQ(f.wire->waitWrite(1), head);
  {
    std::lock_guard<std::mutex> lock(f.wire->mu);
    f.wire->partialWrite = true;
    f.wire->partialBytes = 0;
    f.wire->writeCountKnown = false;
  }
  const Json unknown = awaitOp(f.eng, f.eng.send(f.id,
      Json{{"encoding", "hex"}, {"data", bytes::toHex(tail)}}));
  CHECK_EQ(unknown.at("state"), Json("failed"));
  CHECK(unknown.at("bytesWritten").is_null());
  for (const Json& event : f.events())
    if (event.at("type") == "modbus.frame" && event.at("direction") == "tx")
      CHECK(event.at("bytes") != bytes::toHex(request));
  f.restoreWrites();
  const ApiResult pending = f.eng.modbusRequest(f.id, f.readRequest());
  Bytes expected = request;
  expected[1] = 2;
  CHECK_EQ(f.wire->waitWrite(3), expected);
  f.wire->receive(f.reply());
  CHECK(f.channel().at("modbusBusy").get<bool>());
  f.wire->receive(f.reply(2));
  const Json done = awaitOp(f.eng, pending);
  CHECK_EQ(done.at("state"), Json("succeeded"));
  CHECK_EQ(done.at("result").at("transactionId"), Json(2));
  const Json afterReply = f.channel();
  CHECK_EQ(afterReply.at("counters").at("txBytes"), Json(std::to_string(head.size() + expected.size())));
}

EDT_TEST(engine_unknown_raw_confirmed_frame_is_tainted_only_once) {
  Fixture f(modbus::Transport::Rtu);
  f.observe();
  Bytes attempted = f.request();
  attempted.insert(attempted.end(), {0xFF, 0xFF});
  {
    std::lock_guard<std::mutex> lock(f.wire->mu);
    f.wire->partialWrite = true;
    f.wire->partialBytes = f.request().size();
    f.wire->writeCountKnown = false;
  }
  const Json raw = awaitOp(f.eng, f.eng.send(f.id,
      Json{{"encoding", "hex"}, {"data", bytes::toHex(attempted)}}));
  CHECK_EQ(raw.at("state"), Json("failed"));
  CHECK(raw.at("bytesWritten").is_null());
  CHECK_EQ(f.wire->waitWrite(1), f.request());
  f.restoreWrites();
  f.wire->receive(f.reply());  // consumes the single earlier request taint
  size_t rawTx = 0;
  size_t late = 0;
  for (const Json& event : f.events()) {
    if (event.at("type") != "modbus.frame") continue;
    if (event.at("direction") == "tx" && event.at("bytes") == bytes::toHex(f.request())) ++rawTx;
    if (event.at("status") == "late") ++late;
  }
  CHECK_EQ(rawTx, 1u);
  CHECK_EQ(late, 1u);
  const ApiResult pending = f.eng.modbusRequest(f.id, f.readRequest());
  CHECK_EQ(f.wire->waitWrite(2), f.request());
  f.wire->receive(f.reply());
  const Json done = awaitOp(f.eng, pending);
  CHECK_EQ(done.at("state"), Json("succeeded"));
}

EDT_TEST(engine_modbus_timer_timeout_keeps_taint_for_late_reply) {
  Fixture f(modbus::Transport::Tcp);
  Json request = f.readRequest();
  request["timeoutMs"] = 10;
  const ApiResult pending = f.eng.modbusRequest(f.id, request);
  CHECK_EQ(f.wire->waitWrite(1), f.request());
  CHECK(f.channel().at("modbusBusy").get<bool>());
  std::this_thread::sleep_for(std::chrono::milliseconds(25));
  f.wire->tick(clock::monotonicUs());
  const Json done = awaitOp(f.eng, pending);
  CHECK_EQ(done.at("state"), Json("failed"));
  CHECK_EQ(done.at("error").at("code"), Json("timeout"));
  f.wire->receive(f.reply());
  size_t late = 0;
  for (const Json& event : f.events())
    if (event.at("type") == "modbus.frame" && event.at("status") == "late") ++late;
  CHECK_EQ(late, 1u);
  CHECK_EQ(f.wire->writeCount(), 1u);
}

EDT_TEST_MAIN()
