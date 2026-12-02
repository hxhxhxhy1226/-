// Modbus transaction matching (docs/ARCHITECTURE.md #modbus-wire).
#include <algorithm>
#include <string>
#include <utility>

#include "protocol/modbus.h"

namespace edt::modbus {

namespace {

constexpr size_t kMaxRtuTaints = 16;
constexpr size_t kMaxTcpQuarantine = 1024;

std::string num(uint64_t v) { return std::to_string(v); }

// Taint is private to TransactionTracker, so the element type is a template parameter.
// TCP keeps one entry per TID (the newest); the oldest entries go first.
template <typename Taints, typename Item>
void addTaint(Taints& taints, Transport transport, Item item) {
  if (transport == Transport::Tcp) {
    taints.erase(std::remove_if(taints.begin(), taints.end(),
                                [&](const Item& t) { return t.tid == item.tid; }),
                 taints.end());
  }
  taints.push_back(std::move(item));
  const size_t limit = transport == Transport::Tcp ? kMaxTcpQuarantine : kMaxRtuTaints;
  while (taints.size() > limit) taints.pop_front();
}

}  // namespace

TransactionTracker::TransactionTracker(Transport transport) : transport_(transport) {}

size_t TransactionTracker::taintCount() const { return taints_.size(); }

std::vector<uint8_t> TransactionTracker::begin(const Request& req, uint64_t rxOffset, int64_t maxResponseUs,
                                               int64_t nowUs) {
  if (pending()) cancel(nowUs);
  if (maxResponseUs > 0) {
    taints_.erase(std::remove_if(taints_.begin(), taints_.end(),
                                 [&](const Taint& t) { return nowUs - t.sinceUs > maxResponseUs; }),
                  taints_.end());
  }
  // RTU Duplicate only applies to the transaction of the last begin(); TCP keeps the
  // last completed TID, which a new transaction cannot be confused with.
  if (transport_ == Transport::Rtu) lastCompleted_.reset();
  writtenUs_ = 0;
  deadlineUs_ = 0;
  anyByteWritten_ = false;
  request_ = req;
  rxOffset_ = rxOffset;
  state_ = State::Writing;
  if (transport_ == Transport::Rtu) {
    tid_ = 0;
    return buildRtuAdu(req);
  }
  // At most 1024 of 65536 IDs are quarantined, so this ends.
  uint16_t id = nextTid_;
  while (std::any_of(taints_.begin(), taints_.end(), [&](const Taint& t) { return t.tid == id; })) ++id;
  tid_ = id;
  nextTid_ = static_cast<uint16_t>(id + 1);
  return buildTcpAdu(req, tid_);
}

void TransactionTracker::written(int64_t nowUs, int64_t timeoutUs) {
  if (state_ != State::Writing) return;
  state_ = State::Waiting;
  anyByteWritten_ = true;
  writtenUs_ = nowUs;
  deadlineUs_ = nowUs + timeoutUs;
}

void TransactionTracker::writeFailed(size_t bytesWritten, int64_t nowUs, bool bytesWrittenKnown) {
  if (state_ == State::Idle) return;
  if (!bytesWrittenKnown || bytesWritten > 0 || anyByteWritten_)
    addTaint(taints_, transport_, Taint{request_, tid_, nowUs});
  state_ = State::Idle;
}

void TransactionTracker::cancel(int64_t nowUs) {
  if (state_ == State::Idle) return;
  // Writing: an unknown part of the ADU may be on the wire already.
  addTaint(taints_, transport_, Taint{request_, tid_, state_ == State::Waiting ? writtenUs_ : nowUs});
  state_ = State::Idle;
}

void TransactionTracker::onRawTxFrame(const Frame& frame, int64_t nowUs) {
  if (isErrorStatus(frame.status) || frame.role == Role::Response) return;
  std::optional<Request> req = parseRequestPdu(frame.unitId, frame.pdu.data(), frame.pdu.size());
  if (!req) return;
  const uint16_t tid = transport_ == Transport::Tcp ? frame.transactionId : uint16_t{0};
  addTaint(taints_, transport_, Taint{std::move(*req), tid, frame.lastUs != 0 ? frame.lastUs : nowUs});
}

std::optional<Outcome> TransactionTracker::poll(int64_t nowUs) {
  if (state_ != State::Waiting || nowUs < deadlineUs_) return std::nullopt;
  addTaint(taints_, transport_, Taint{request_, tid_, writtenUs_});
  state_ = State::Idle;
  Outcome o;
  o.kind = Outcome::Kind::Timeout;
  return o;
}

void TransactionTracker::clear() {
  state_ = State::Idle;
  request_ = Request{};
  tid_ = 0;
  nextTid_ = 1;  // same state as a new tracker
  rxOffset_ = 0;
  writtenUs_ = 0;
  deadlineUs_ = 0;
  anyByteWritten_ = false;
  taints_.clear();
  lastCompleted_.reset();
}

TransactionTracker::RxResult TransactionTracker::onRxFrame(const Frame& frame, int64_t nowUs) {
  RxResult r;
  // Receive callbacks can run before the next timer tick. Enforce the same
  // deadline here so a reply delivered after it cannot turn a timeout into a
  // success. Use the frame's last-byte time: processing a timely frame later
  // (for example after recording the write result) must still accept it.
  const int64_t receivedUs = frame.lastUs != 0 ? frame.lastUs : nowUs;
  r.resolved = poll(receivedUs);
  if (isErrorStatus(frame.status)) {
    r.status = frame.status;
    r.reason = frame.reason;
    return r;
  }
  if (frame.role == Role::Request) return r;  // Observed

  // Ends the pending transaction with a matched reply.
  const auto complete = [&](ResponseCheck check) {
    Outcome o;
    o.kind = check.exception ? Outcome::Kind::Exception : Outcome::Kind::Success;
    o.check = std::move(check);
    o.responseAdu = frame.bytes;
    o.responseUs = frame.lastUs;
    lastCompleted_ = Taint{request_, tid_, writtenUs_};
    state_ = State::Idle;
    r.status = FrameStatus::Matched;
    r.resolved = std::move(o);
  };
  // Why the frame is not the pending reply; "" with `check` set when it is.
  const auto pendingFit = [&](const char* unitLabel, std::optional<ResponseCheck>& check) -> std::string {
    if (state_ == State::Writing) return "请求尚未写完";
    if (frame.streamOffset < rxOffset_) return "应答在请求登记前开始接收";
    if (frame.unitId != request_.unitId)
      return std::string(unitLabel) + "不符：应为 " + num(request_.unitId) + "，实际 " + num(frame.unitId);
    ResponseCheck c = checkResponse(request_, frame.pdu.data(), frame.pdu.size());
    if (!c.matched) return c.mismatchReason;
    check = std::move(c);
    return {};
  };

  if (transport_ == Transport::Rtu) {
    const auto fits = [&](const Request& q) {
      return frame.unitId == q.unitId && checkResponse(q, frame.pdu.data(), frame.pdu.size()).matched;
    };
    std::optional<ResponseCheck> check;
    const std::string why = pending() ? pendingFit("站号", check) : std::string();
    const auto taint =
        std::find_if(taints_.begin(), taints_.end(), [&](const Taint& t) { return fits(t.request); });
    if (check && taint != taints_.end()) {
      // The earlier request keeps its taint: the reply may still be its own.
      Outcome o;
      o.kind = Outcome::Kind::Ambiguous;
      o.responseAdu = frame.bytes;
      o.responseUs = frame.lastUs;
      addTaint(taints_, transport_, Taint{request_, tid_, writtenUs_});
      state_ = State::Idle;
      r.status = FrameStatus::Ambiguous;
      r.reason = "应答同时符合当前请求和先前未应答的请求，无法确定归属";
      r.resolved = std::move(o);
      return r;
    }
    if (check) {
      complete(std::move(*check));
    } else if (taint != taints_.end()) {
      taints_.erase(taint);
      r.status = FrameStatus::Late;
      r.reason = "迟到应答：符合先前超时或未应答的请求";
    } else if (lastCompleted_ && fits(lastCompleted_->request)) {
      r.status = FrameStatus::Duplicate;
      r.reason = "重复应答：符合上一笔已完成的请求";
    } else if (pending()) {
      r.status = FrameStatus::Unmatched;
      r.reason = why;
    }
    return r;
  }

  const uint16_t tid = frame.transactionId;
  if (pending() && tid == tid_) {
    std::optional<ResponseCheck> check;
    std::string why = pendingFit("Unit ID ", check);
    if (check) {
      complete(std::move(*check));
    } else {
      r.status = FrameStatus::Unmatched;  // the transaction keeps waiting
      r.reason = std::move(why);
    }
    return r;
  }
  const auto quarantined =
      std::find_if(taints_.begin(), taints_.end(), [&](const Taint& t) { return t.tid == tid; });
  if (quarantined != taints_.end()) {
    taints_.erase(quarantined);
    r.status = FrameStatus::Late;
    r.reason = "迟到应答：事务 " + num(tid) + " 先前已超时或未应答";
  } else if (lastCompleted_ && lastCompleted_->tid == tid) {
    r.status = FrameStatus::Duplicate;
    r.reason = "重复应答：事务 " + num(tid) + " 已完成";
  } else if (pending()) {
    r.status = FrameStatus::Unmatched;
    r.reason = "事务号不符：应为 " + num(tid_) + "，实际 " + num(tid);
  }
  return r;
}

}  // namespace edt::modbus
