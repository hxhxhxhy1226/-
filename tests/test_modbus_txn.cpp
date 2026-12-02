// Tests for TransactionTracker (src/native/protocol/modbus.h, "transactions").
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

#include "protocol/modbus.h"
#include "testing.h"

using namespace edt::modbus;

namespace {

using Bytes = std::vector<uint8_t>;
using Kind = Outcome::Kind;
using RxResult = TransactionTracker::RxResult;

// "01 03 0a" -> {0x01, 0x03, 0x0A}; characters that are not hex digits are skipped.
Bytes hx(const char* s) {
  Bytes out;
  int hi = -1;
  for (; *s; ++s) {
    const char c = *s;
    int v = -1;
    if (c >= '0' && c <= '9') v = c - '0';
    if (c >= 'A' && c <= 'F') v = c - 'A' + 10;
    if (c >= 'a' && c <= 'f') v = c - 'a' + 10;
    if (v < 0) continue;
    if (hi < 0) {
      hi = v;
    } else {
      out.push_back(static_cast<uint8_t>(hi * 16 + v));
      hi = -1;
    }
  }
  return out;
}

Bytes withCrc(Bytes b) {
  const uint16_t c = crc16(b.data(), b.size());
  b.push_back(static_cast<uint8_t>(c & 0xFF));
  b.push_back(static_cast<uint8_t>(c >> 8));
  return b;
}

// Read `quantity` holding registers from address 0.
Request readRegs(uint16_t quantity, uint8_t unit = 1) {
  Request r;
  r.unitId = unit;
  r.functionCode = kReadHoldingRegisters;
  r.address = 0;
  r.quantity = quantity;
  return r;
}

// Register data 0, 1, ..., q - 1 as in a reply to readRegs(q).
Bytes regsData(uint16_t q) {
  Bytes b;
  for (uint16_t i = 0; i < q; ++i) {
    b.push_back(0);
    b.push_back(static_cast<uint8_t>(i));
  }
  return b;
}

Bytes rtuRegsReply(uint16_t q, uint8_t unit = 1) {
  Bytes b{unit, kReadHoldingRegisters, static_cast<uint8_t>(2 * q)};
  const Bytes data = regsData(q);
  b.insert(b.end(), data.begin(), data.end());
  return withCrc(b);
}

Bytes tcpRegsReply(uint16_t tid, uint16_t q, uint8_t unit = 1) {
  Bytes b{static_cast<uint8_t>(tid >> 8), static_cast<uint8_t>(tid & 0xFF), 0, 0, 0,
          static_cast<uint8_t>(3 + 2 * q), unit, kReadHoldingRegisters, static_cast<uint8_t>(2 * q)};
  const Bytes data = regsData(q);
  b.insert(b.end(), data.begin(), data.end());
  return b;
}

// An Ok frame as the RX framer emits it.
Frame rtuFrame(const Bytes& adu, uint64_t offset = 0, Role role = Role::Response, int64_t t = 0) {
  Frame f;
  f.transport = Transport::Rtu;
  f.bytes = adu;
  f.streamOffset = offset;
  f.firstUs = t;
  f.lastUs = t;
  f.role = role;
  f.unitId = adu[0];
  f.functionCode = adu[1];
  f.pdu.assign(adu.begin() + 1, adu.end() - 2);
  return f;
}

Frame tcpFrame(const Bytes& adu, uint64_t offset = 0, Role role = Role::Response, int64_t t = 0) {
  Frame f;
  f.transport = Transport::Tcp;
  f.bytes = adu;
  f.streamOffset = offset;
  f.firstUs = t;
  f.lastUs = t;
  f.role = role;
  f.transactionId = static_cast<uint16_t>((adu[0] << 8) | adu[1]);
  f.unitId = adu[6];
  f.functionCode = adu[7];
  f.pdu.assign(adu.begin() + 7, adu.end());
  return f;
}

// "status" or "status: reason".
std::string brief(const RxResult& r) {
  std::string s = toString(r.status);
  if (!r.reason.empty()) s += ": " + r.reason;
  return s;
}

// begin() + written() + poll() past the deadline: the request ends as Timeout.
void timeOut(TransactionTracker& t, const Request& r, int64_t nowUs) {
  t.begin(r, 0, 0, nowUs);
  t.written(nowUs, 100);
  const std::optional<Outcome> o = t.poll(nowUs + 100);
  CHECK(o.has_value() && o->kind == Kind::Timeout);
}

const Bytes kRtuRequest = hx("01 03 00 00 00 02 C4 0B");
const Bytes kRtuResponse = hx("01 03 04 00 0A 00 14 DA 3E");
const Bytes kTcpRequest = hx("00 01 00 00 00 06 01 03 00 00 00 02");
const Bytes kTcpResponse = hx("00 01 00 00 00 07 01 03 04 00 0A 00 14");

}  // namespace

// --------------------------------------------------------------------- RTU ----

EDT_TEST(rtu_golden_match) {
  TransactionTracker t(Transport::Rtu);
  CHECK(!t.pending());
  CHECK_EQ(t.begin(readRegs(2), 8, 0, 1000), kRtuRequest);
  CHECK(t.pending());
  CHECK(!t.waiting());
  CHECK_EQ(t.transactionId(), 0);
  CHECK_EQ(t.request().quantity, 2);
  t.written(2000, 500000);
  CHECK(t.waiting());
  CHECK(!t.poll(501999).has_value());
  const RxResult r = t.onRxFrame(rtuFrame(kRtuResponse, 8, Role::Response, 3000), 3000);
  CHECK_EQ(brief(r), "matched");
  CHECK(r.resolved.has_value());
  CHECK_EQ(r.resolved->kind, Kind::Success);
  CHECK_EQ(r.resolved->check.registers, (std::vector<uint16_t>{10, 20}));
  CHECK_EQ(r.resolved->responseAdu, kRtuResponse);
  CHECK_EQ(r.resolved->responseUs, 3000);
  CHECK(!t.pending());
  CHECK_EQ(t.taintCount(), 0u);
  CHECK(!t.poll(10000000).has_value());
}

EDT_TEST(rtu_exception_reply_is_not_success) {
  TransactionTracker t(Transport::Rtu);
  t.begin(readRegs(2), 0, 0, 0);
  t.written(0, 1000);
  const RxResult r = t.onRxFrame(rtuFrame(hx("01 83 02 C0 F1")), 10);
  CHECK_EQ(brief(r), "matched");
  CHECK(r.resolved && r.resolved->kind == Kind::Exception);
  CHECK(r.resolved->check.exception);
  CHECK_EQ(r.resolved->check.exceptionCode, 2);
  CHECK_EQ(r.resolved->responseAdu, hx("01 83 02 C0 F1"));
}

EDT_TEST(rtu_non_matching_replies_keep_waiting) {
  TransactionTracker t(Transport::Rtu);
  t.begin(readRegs(2), 100, 0, 0);
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(kRtuResponse, 100), 1)), "unmatched: 请求尚未写完");
  t.written(2, 1000);
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(kRtuResponse, 99), 3)), "unmatched: 应答在请求登记前开始接收");
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(withCrc(hx("02 03 04 00 0A 00 14")), 100), 4)),
           "unmatched: 站号不符：应为 1，实际 2");
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(rtuRegsReply(1), 100), 5)), "unmatched: 字节数不符：应为 4，实际 2");
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(withCrc(hx("01 04 04 00 0A 00 14")), 100), 6)),
           "unmatched: 功能码不符：应为 03，实际 04");
  CHECK(t.waiting());
  CHECK_EQ(t.taintCount(), 0u);
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(kRtuResponse, 100), 7)), "matched");
}

EDT_TEST(rtu_timeout_then_late_reply) {
  TransactionTracker t(Transport::Rtu);
  t.begin(readRegs(2), 0, 0, 0);
  t.written(1000, 100000);
  CHECK(!t.poll(100999).has_value());
  const std::optional<Outcome> o = t.poll(101000);
  CHECK(o.has_value());
  CHECK_EQ(o->kind, Kind::Timeout);
  CHECK(o->responseAdu.empty());
  CHECK(!t.pending());
  CHECK_EQ(t.taintCount(), 1u);
  CHECK(!t.poll(200000).has_value());
  const RxResult r = t.onRxFrame(rtuFrame(kRtuResponse), 200000);
  CHECK_EQ(brief(r), "late: 迟到应答：符合先前超时或未应答的请求");
  CHECK(!r.resolved);
  CHECK_EQ(t.taintCount(), 0u);
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(kRtuResponse), 200001)), "observed");
}

EDT_TEST(rtu_taint_and_pending_told_apart_by_shape) {
  TransactionTracker t(Transport::Rtu);
  timeOut(t, readRegs(2), 0);
  t.begin(readRegs(3), 0, 0, 1000);
  t.written(1000, 100000);
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(rtuRegsReply(2)), 2000)), "late: 迟到应答：符合先前超时或未应答的请求");
  CHECK(t.waiting());
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(rtuRegsReply(3)), 3000)), "matched");
}

EDT_TEST(rtu_same_shape_reply_after_timeout_is_ambiguous) {
  // A reply that fits the new request and the timed-out one is not given to the new one.
  TransactionTracker t(Transport::Rtu);
  timeOut(t, readRegs(2), 0);
  t.begin(readRegs(2), 0, 0, 1000);
  t.written(1000, 100000);
  const RxResult r = t.onRxFrame(rtuFrame(kRtuResponse, 0, Role::Response, 2000), 2000);
  CHECK_EQ(brief(r), "ambiguous: 应答同时符合当前请求和先前未应答的请求，无法确定归属");
  CHECK(r.resolved && r.resolved->kind == Kind::Ambiguous);
  CHECK_EQ(r.resolved->responseAdu, kRtuResponse);
  CHECK_EQ(r.resolved->responseUs, 2000);
  CHECK(!r.resolved->check.matched);
  CHECK(!t.pending());
  CHECK_EQ(t.taintCount(), 2u);  // the old taint stays; the new request is tainted too
  // Each further copy consumes one taint, oldest first.
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(kRtuResponse), 3000)).substr(0, 4), "late");
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(kRtuResponse), 3001)).substr(0, 4), "late");
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(kRtuResponse), 3002)), "observed");
}

EDT_TEST(rtu_duplicate_reply) {
  TransactionTracker t(Transport::Rtu);
  t.begin(readRegs(2), 0, 0, 0);
  t.written(0, 1000);
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(kRtuResponse), 10)), "matched");
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(kRtuResponse), 11)), "duplicate: 重复应答：符合上一笔已完成的请求");
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(rtuRegsReply(1)), 12)), "observed");
  // A new begin() forgets the completed transaction (RTU replies carry no ID).
  t.begin(readRegs(3), 0, 0, 20);
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(kRtuResponse), 21)), "unmatched: 请求尚未写完");
  t.written(22, 1000);
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(kRtuResponse), 23)), "unmatched: 字节数不符：应为 6，实际 4");
  CHECK_EQ(t.taintCount(), 0u);
}

EDT_TEST(rtu_raw_sent_requests_become_taints) {
  TransactionTracker t(Transport::Rtu);
  t.onRawTxFrame(rtuFrame(kRtuRequest, 0, Role::Response), 0);  // read as a response: not a request
  Frame bad = rtuFrame(kRtuRequest, 0, Role::Request);
  bad.status = FrameStatus::CrcError;
  t.onRawTxFrame(bad, 0);
  t.onRawTxFrame(rtuFrame(kRtuResponse, 0, Role::Undetermined), 0);  // PDU is no request
  CHECK_EQ(t.taintCount(), 0u);
  t.onRawTxFrame(rtuFrame(kRtuRequest, 0, Role::Request), 0);
  t.onRawTxFrame(rtuFrame(kRtuRequest, 8, Role::Undetermined), 0);
  CHECK_EQ(t.taintCount(), 2u);
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(kRtuResponse), 10)).substr(0, 4), "late");
  CHECK_EQ(t.taintCount(), 1u);
}

EDT_TEST(rtu_max_response_time_drops_old_taints) {
  TransactionTracker t(Transport::Rtu);
  timeOut(t, readRegs(2), 0);  // written at 0
  t.begin(readRegs(3), 0, 0, 400000);  // maxResponseUs 0: no expiry
  CHECK_EQ(t.taintCount(), 1u);
  t.writeFailed(0, 400000);
  t.begin(readRegs(3), 0, 500000, 500000);  // exactly maxResponseUs ago: kept
  CHECK_EQ(t.taintCount(), 1u);
  t.writeFailed(0, 500000);
  t.begin(readRegs(3), 0, 500000, 500001);
  CHECK_EQ(t.taintCount(), 0u);
}

EDT_TEST(rtu_write_failures) {
  TransactionTracker t(Transport::Rtu);
  t.begin(readRegs(2), 0, 0, 0);
  t.writeFailed(0, 1);
  CHECK(!t.pending());
  CHECK_EQ(t.taintCount(), 0u);  // nothing reached the wire
  t.begin(readRegs(2), 0, 0, 2);
  t.writeFailed(3, 3);
  CHECK(!t.pending());
  CHECK_EQ(t.taintCount(), 1u);  // a partial request may still get a reply
  t.writeFailed(3, 4);  // idle: no-op
  CHECK_EQ(t.taintCount(), 1u);
}

EDT_TEST(unknown_write_count_taints_a_request_even_without_confirmed_bytes) {
  for (Transport transport : {Transport::Rtu, Transport::Tcp}) {
    TransactionTracker t(transport);
    t.begin(readRegs(2), 0, 0, 0);
    t.writeFailed(0, 1, false);
    CHECK(!t.pending());
    CHECK_EQ(t.taintCount(), 1u);
    const Frame reply = transport == Transport::Rtu ? rtuFrame(kRtuResponse) : tcpFrame(kTcpResponse);
    const RxResult r = t.onRxFrame(reply, 2);
    CHECK_EQ(r.status, FrameStatus::Late);
    CHECK(!r.resolved);
    CHECK_EQ(t.taintCount(), 0u);
  }
}

EDT_TEST(rtu_cancel) {
  TransactionTracker t(Transport::Rtu);
  t.cancel(0);
  CHECK_EQ(t.taintCount(), 0u);
  t.begin(readRegs(2), 0, 0, 0);
  t.cancel(1);  // while writing: part of the ADU may be on the wire
  CHECK(!t.pending());
  CHECK_EQ(t.taintCount(), 1u);
  t.begin(readRegs(3), 0, 0, 2);
  t.written(3, 1000);
  t.cancel(4);
  CHECK_EQ(t.taintCount(), 2u);
  CHECK(!t.poll(100000).has_value());
  t.begin(readRegs(4), 0, 0, 5);
  t.begin(readRegs(5), 0, 0, 6);  // outside the precondition: the old one is cancelled first
  CHECK_EQ(t.taintCount(), 3u);
  CHECK_EQ(t.request().quantity, 5);
}

EDT_TEST(rtu_clear_forgets_everything) {
  TransactionTracker t(Transport::Rtu);
  timeOut(t, readRegs(3), 0);
  t.begin(readRegs(2), 0, 0, 1000);
  t.written(1000, 1000);
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(kRtuResponse), 1500)), "matched");
  t.clear();
  CHECK(!t.pending());
  CHECK_EQ(t.taintCount(), 0u);
  CHECK_EQ(t.request().functionCode, 0);
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(kRtuResponse), 3000)), "observed");    // no Duplicate
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(rtuRegsReply(3)), 3001)), "observed");  // no Late
}

EDT_TEST(rtu_keeps_at_most_16_taints) {
  TransactionTracker t(Transport::Rtu);
  for (uint16_t q = 1; q <= 20; ++q) timeOut(t, readRegs(q), q * 1000);
  CHECK_EQ(t.taintCount(), 16u);
  for (uint16_t q = 1; q <= 4; ++q) CHECK_EQ(brief(t.onRxFrame(rtuFrame(rtuRegsReply(q)), 100000)), "observed");
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(rtuRegsReply(5)), 100000)).substr(0, 4), "late");
  CHECK_EQ(brief(t.onRxFrame(rtuFrame(rtuRegsReply(20)), 100000)).substr(0, 4), "late");
  CHECK_EQ(t.taintCount(), 14u);
}

EDT_TEST(error_frames_pass_through_unchanged) {
  for (Transport transport : {Transport::Rtu, Transport::Tcp}) {
    TransactionTracker t(transport);
    t.begin(readRegs(2), 0, 0, 0);
    t.written(0, 1000);
    const Frame good = transport == Transport::Rtu ? rtuFrame(kRtuResponse) : tcpFrame(kTcpResponse);
    for (FrameStatus s : {FrameStatus::CrcError, FrameStatus::Malformed, FrameStatus::Unparsed, FrameStatus::Stale}) {
      Frame f = good;
      f.status = s;
      f.reason = "原因";
      const RxResult r = t.onRxFrame(f, 10);
      CHECK_EQ(r.status, s);
      CHECK_EQ(r.reason, "原因");
      CHECK(!r.resolved);
    }
    // RX frames that read as requests are only observed.
    Frame request = good;
    request.role = Role::Request;
    CHECK_EQ(brief(t.onRxFrame(request, 11)), "observed");
    CHECK(t.waiting());
    CHECK_EQ(brief(t.onRxFrame(good, 12)), "matched");
  }
}

EDT_TEST(reply_at_or_after_deadline_is_late_without_a_timer_tick) {
  for (Transport transport : {Transport::Rtu, Transport::Tcp}) {
    for (int64_t receivedUs : {int64_t{2000}, int64_t{2001}}) {
      TransactionTracker t(transport);
      t.begin(readRegs(2), 0, 0, 0);
      t.written(1000, 1000);
      const Frame reply = transport == Transport::Rtu
                              ? rtuFrame(kRtuResponse, 0, Role::Response, receivedUs)
                              : tcpFrame(kTcpResponse, 0, Role::Response, receivedUs);
      const RxResult r = t.onRxFrame(reply, receivedUs);
      CHECK_EQ(r.status, FrameStatus::Late);
      CHECK(r.resolved && r.resolved->kind == Kind::Timeout);
      CHECK(!r.resolved->check.matched);
      CHECK(!t.pending());
      CHECK(!t.poll(3000));  // the timeout is reported exactly once
    }
  }
}

EDT_TEST(timely_reply_keeps_its_arrival_time_when_processing_is_delayed) {
  for (Transport transport : {Transport::Rtu, Transport::Tcp}) {
    TransactionTracker t(transport);
    t.begin(readRegs(2), 0, 0, 0);
    t.written(1000, 1000);
    const Frame reply = transport == Transport::Rtu
                            ? rtuFrame(kRtuResponse, 0, Role::Response, 1999)
                            : tcpFrame(kTcpResponse, 0, Role::Response, 1999);
    const RxResult r = t.onRxFrame(reply, 4000);
    CHECK_EQ(r.status, FrameStatus::Matched);
    CHECK(r.resolved && r.resolved->kind == Kind::Success);
    CHECK_EQ(r.resolved->responseUs, 1999);
    CHECK(!t.pending());
  }
}

EDT_TEST(non_reply_after_deadline_also_ends_waiting_once) {
  for (Transport transport : {Transport::Rtu, Transport::Tcp}) {
    for (FrameStatus status : {FrameStatus::Ok, FrameStatus::Malformed}) {
      TransactionTracker t(transport);
      t.begin(readRegs(2), 0, 0, 0);
      t.written(1000, 1000);
      Frame request = transport == Transport::Rtu
                          ? rtuFrame(kRtuRequest, 0, Role::Request, 2001)
                          : tcpFrame(kTcpRequest, 0, Role::Request, 2001);
      request.status = status;
      const RxResult r = t.onRxFrame(request, 2001);
      CHECK_EQ(r.status, status == FrameStatus::Ok ? FrameStatus::Observed : status);
      CHECK(r.resolved && r.resolved->kind == Kind::Timeout);
      CHECK(!t.pending());
      CHECK_EQ(t.taintCount(), 1u);
      CHECK(!t.poll(3000));
    }
  }
}

EDT_TEST(rtu_framer_and_tracker_together) {
  TransactionTracker t(Transport::Rtu);
  RtuFramer rx(rtuTiming(9600, 11), Role::Undetermined);
  std::vector<Frame> frames;
  CHECK_EQ(t.begin(readRegs(2), rx.streamOffset(), 0, 0), kRtuRequest);
  t.written(1000, 200000);
  rx.feed(kRtuResponse.data(), 4, 5000, frames);
  rx.feed(kRtuResponse.data() + 4, kRtuResponse.size() - 4, 6000, frames);
  CHECK_EQ(frames.size(), 1u);
  const RxResult r = t.onRxFrame(frames.at(0), 6000);
  CHECK_EQ(brief(r), "matched");
  CHECK(r.resolved && r.resolved->kind == Kind::Success);
  CHECK_EQ(r.resolved->responseUs, 6000);
  CHECK_EQ(r.resolved->check.registers, (std::vector<uint16_t>{10, 20}));
}

// --------------------------------------------------------------------- TCP ----

EDT_TEST(tcp_golden_match) {
  TransactionTracker t(Transport::Tcp);
  CHECK_EQ(t.begin(readRegs(2), 0, 0, 0), kTcpRequest);
  CHECK_EQ(t.transactionId(), 1);
  t.written(10, 1000000);
  const RxResult r = t.onRxFrame(tcpFrame(kTcpResponse, 0, Role::Response, 20), 20);
  CHECK_EQ(brief(r), "matched");
  CHECK(r.resolved && r.resolved->kind == Kind::Success);
  CHECK_EQ(r.resolved->check.registers, (std::vector<uint16_t>{10, 20}));
  CHECK_EQ(r.resolved->responseAdu, kTcpResponse);
  CHECK(!t.pending());
  CHECK_EQ(t.begin(readRegs(2), 13, 0, 30), hx("00 02 00 00 00 06 01 03 00 00 00 02"));
  t.written(40, 1000000);
  const RxResult e = t.onRxFrame(tcpFrame(hx("00 02 00 00 00 03 01 83 02"), 13), 50);
  CHECK_EQ(brief(e), "matched");
  CHECK(e.resolved && e.resolved->kind == Kind::Exception);
  CHECK_EQ(e.resolved->check.exceptionCode, 2);
}

EDT_TEST(tcp_wrong_id_or_content_keeps_waiting) {
  TransactionTracker t(Transport::Tcp);
  t.begin(readRegs(2), 50, 0, 0);
  CHECK_EQ(brief(t.onRxFrame(tcpFrame(kTcpResponse, 50), 1)), "unmatched: 请求尚未写完");
  t.written(2, 1000000);
  CHECK_EQ(brief(t.onRxFrame(tcpFrame(kTcpResponse, 49), 3)), "unmatched: 应答在请求登记前开始接收");
  CHECK_EQ(brief(t.onRxFrame(tcpFrame(tcpRegsReply(2, 2), 50), 4)), "unmatched: 事务号不符：应为 1，实际 2");
  CHECK_EQ(brief(t.onRxFrame(tcpFrame(tcpRegsReply(1, 1), 50), 5)), "unmatched: 字节数不符：应为 4，实际 2");
  CHECK_EQ(brief(t.onRxFrame(tcpFrame(tcpRegsReply(1, 2, 2), 50), 6)), "unmatched: Unit ID 不符：应为 1，实际 2");
  CHECK(t.waiting());
  CHECK_EQ(t.taintCount(), 0u);
  CHECK_EQ(brief(t.onRxFrame(tcpFrame(tcpRegsReply(1, 2), 50), 7)), "matched");
}

EDT_TEST(tcp_transaction_ids_count_and_wrap) {
  TransactionTracker t(Transport::Tcp);
  uint16_t last = 0;
  for (uint32_t i = 0; i < 65535; ++i) {
    t.begin(readRegs(1), 0, 0, 0);
    last = t.transactionId();
    t.writeFailed(0, 0);
  }
  CHECK_EQ(last, 65535);
  CHECK_EQ(t.begin(readRegs(1), 0, 0, 0), hx("00 00 00 00 00 06 01 03 00 00 00 01"));
  CHECK_EQ(t.transactionId(), 0);
  t.writeFailed(0, 0);
  t.begin(readRegs(1), 0, 0, 0);
  CHECK_EQ(t.transactionId(), 1);
  CHECK_EQ(t.taintCount(), 0u);
}

EDT_TEST(tcp_skips_quarantined_ids) {
  TransactionTracker t(Transport::Tcp);
  t.onRawTxFrame(tcpFrame(hx("00 02 00 00 00 06 01 03 00 00 00 02"), 0, Role::Request), 0);
  CHECK_EQ(t.taintCount(), 1u);
  t.begin(readRegs(2), 0, 0, 0);
  CHECK_EQ(t.transactionId(), 1);
  t.writeFailed(0, 0);
  CHECK_EQ(t.begin(readRegs(2), 0, 0, 0), hx("00 03 00 00 00 06 01 03 00 00 00 02"));
  CHECK_EQ(t.transactionId(), 3);
}

EDT_TEST(tcp_late_and_duplicate_replies) {
  TransactionTracker t(Transport::Tcp);
  t.begin(readRegs(2), 0, 0, 0);
  t.written(0, 1000);
  CHECK(t.poll(1000).has_value());
  CHECK_EQ(t.taintCount(), 1u);
  t.begin(readRegs(2), 0, 0, 2000);
  CHECK_EQ(t.transactionId(), 2);
  t.written(2000, 1000000);
  const Frame late = tcpFrame(tcpRegsReply(1, 2));
  CHECK_EQ(brief(t.onRxFrame(late, 2500)), "late: 迟到应答：事务 1 先前已超时或未应答");
  CHECK_EQ(t.taintCount(), 0u);
  CHECK(t.waiting());
  CHECK_EQ(brief(t.onRxFrame(late, 2600)), "unmatched: 事务号不符：应为 2，实际 1");
  const Frame reply = tcpFrame(tcpRegsReply(2, 2));
  CHECK_EQ(brief(t.onRxFrame(reply, 2700)), "matched");
  CHECK_EQ(brief(t.onRxFrame(reply, 2800)), "duplicate: 重复应答：事务 2 已完成");
  CHECK_EQ(brief(t.onRxFrame(late, 2900)), "observed");
  // The ID tells a duplicate apart from the reply to the next request.
  t.begin(readRegs(2), 0, 0, 3000);
  t.written(3000, 1000000);
  CHECK_EQ(brief(t.onRxFrame(reply, 3100)), "duplicate: 重复应答：事务 2 已完成");
  CHECK(t.waiting());
}

EDT_TEST(tcp_quarantine_is_bounded_and_deduplicated) {
  TransactionTracker t(Transport::Tcp);
  for (int i = 0; i < 1030; ++i) {
    t.begin(readRegs(1), 0, 0, 0);
    t.writeFailed(1, 0);
  }
  CHECK_EQ(t.taintCount(), 1024u);  // IDs 7..1030; 1..6 were dropped
  CHECK_EQ(brief(t.onRxFrame(tcpFrame(tcpRegsReply(6, 1)), 1)), "observed");
  CHECK_EQ(brief(t.onRxFrame(tcpFrame(tcpRegsReply(7, 1)), 1)).substr(0, 4), "late");
  CHECK_EQ(t.taintCount(), 1023u);
  TransactionTracker u(Transport::Tcp);
  const Frame raw = tcpFrame(hx("00 09 00 00 00 06 01 03 00 00 00 02"), 0, Role::Request);
  u.onRawTxFrame(raw, 0);
  u.onRawTxFrame(raw, 1);
  CHECK_EQ(u.taintCount(), 1u);
}

EDT_TEST(tcp_clear_starts_over) {
  TransactionTracker t(Transport::Tcp);
  timeOut(t, readRegs(2), 0);
  CHECK_EQ(t.taintCount(), 1u);
  t.clear();
  CHECK_EQ(t.taintCount(), 0u);
  CHECK_EQ(t.begin(readRegs(2), 0, 0, 1000), kTcpRequest);  // same as a new tracker
  CHECK_EQ(t.transactionId(), 1);
}

EDT_TEST_MAIN()
