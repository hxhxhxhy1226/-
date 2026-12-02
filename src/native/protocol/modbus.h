#pragma once
// Modbus RTU/TCP codec, stream framers and transaction matching
// (docs/ARCHITECTURE.md #modbus-wire). Pure logic: no Win32, no threads, no clock
// reads. All times are monotonic microseconds passed in by the caller. Not thread-safe;
// the owner serializes access.

#include <cstddef>
#include <cstdint>
#include <deque>
#include <optional>
#include <string>
#include <vector>

namespace edt::modbus {

enum class Transport { Rtu, Tcp };
const char* toString(Transport t);  // "rtu", "tcp"

// ---------------------------------------------------------------- requests ----

constexpr uint8_t kReadCoils = 0x01;
constexpr uint8_t kReadDiscreteInputs = 0x02;
constexpr uint8_t kReadHoldingRegisters = 0x03;
constexpr uint8_t kReadInputRegisters = 0x04;
constexpr uint8_t kWriteSingleCoil = 0x05;
constexpr uint8_t kWriteSingleRegister = 0x06;
constexpr uint8_t kWriteMultipleCoils = 0x0F;
constexpr uint8_t kWriteMultipleRegisters = 0x10;

constexpr size_t kMaxRtuAdu = 256;
constexpr size_t kMaxTcpAdu = 260;

bool isSupportedFunction(uint8_t fc);      // the eight codes above
bool isWriteFunction(uint8_t fc);          // 05, 06, 0F, 10
const char* functionName(uint8_t fc);      // Chinese, e.g. "读保持寄存器"; "未知功能码" otherwise
const char* exceptionName(uint8_t code);   // Chinese, e.g. "非法数据地址"; "未知异常" otherwise

struct Request {
  uint8_t unitId = 1;
  uint8_t functionCode = 0;
  uint16_t address = 0;              // 0-based protocol address
  uint16_t quantity = 0;             // 01-04: count to read; 0F/10: must equal values size
  uint16_t value = 0;                // 05: 0xFF00 (ON) or 0x0000 (OFF); 06: register value
  std::vector<bool> coils;           // 0F values
  std::vector<uint16_t> registers;   // 10 values
};

struct FieldError {
  std::string field;    // request member: unitId, functionCode, address, quantity, value, values
  std::string message;  // Chinese
};

// Rules: functionCode supported. RTU unitId 1..247 (0 is broadcast, disabled in v1;
// 248..255 reserved); TCP unitId 0..255. Quantity: 01/02 1..2000, 03/04 1..125,
// 0F 1..1968 and == coils.size(), 10 1..123 and == registers.size().
// address + quantity <= 65536. 05 value only 0xFF00 or 0x0000.
std::optional<FieldError> validateRequest(const Request& req, Transport transport);

// CRC-16/MODBUS (init 0xFFFF, reflected poly 0xA001). On the wire: low byte first.
// crc16 of 01 03 00 00 00 02 is 0x0BC4 (sent as C4 0B).
uint16_t crc16(const uint8_t* data, size_t len);

// Precondition: validateRequest() passed.
std::vector<uint8_t> buildPdu(const Request& req);                               // FC + data
std::vector<uint8_t> buildRtuAdu(const Request& req);                            // unit+PDU+CRC
std::vector<uint8_t> buildTcpAdu(const Request& req, uint16_t transactionId);    // MBAP+PDU

// Interpret a PDU (FC + data) as a request of a supported function. nullopt if the
// shape does not fit (wrong length, byte count not matching quantity, 05 value not
// FF00/0000, ...). Range rules of validateRequest() are not applied.
std::optional<Request> parseRequestPdu(uint8_t unitId, const uint8_t* pdu, size_t len);

struct ResponseCheck {
  bool matched = false;              // well-formed normal or exception reply to `req`
  bool exception = false;            // FC | 0x80 with exactly one exception code byte
  uint8_t exceptionCode = 0;
  std::string mismatchReason;        // Chinese; set when !matched
  std::vector<bool> bits;            // 01/02: exactly req.quantity values, LSB first
  std::vector<uint16_t> registers;   // 03/04: exactly req.quantity values
  uint16_t echoAddress = 0;          // 05/06/0F/10
  uint16_t echoValue = 0;            // 05/06: value written; 0F/10: quantity written
};
// `pdu` is the reply's FC + data (no unit, CRC or MBAP; the caller checks unit and TID).
// 01/02: byteCount == ceil(n/8) and length 2 + byteCount (padding bits are ignored).
// 03/04: byteCount == 2n and length 2 + 2n. 05/06: echo of address and value, length 5.
// 0F/10: echo of address and quantity, length 5. Exception: length 2, code != 0.
ResponseCheck checkResponse(const Request& req, const uint8_t* pdu, size_t len);

// ------------------------------------------------------------------ frames ----

enum class Role { Request, Response, Undetermined };
const char* toString(Role r);  // "request", "response", "undetermined"

enum class FrameStatus {
  Ok,          // framer output: CRC-valid RTU frame or complete MBAP frame (tracker refines it)
  Matched,     // tracker: reply to the pending transaction
  Unmatched,   // tracker: valid frame while a transaction waits, but not its reply
  Late,        // tracker: reply to a timed-out or raw-sent request (consumed that taint)
  Duplicate,   // tracker: another reply to the transaction completed last
  Ambiguous,   // tracker: fits the pending transaction and an earlier unanswered request
  Observed,    // valid frame with nothing to match against (TX side, passive observation)
  CrcError,    // RTU: span with a valid frame length but a wrong CRC
  Malformed,   // CRC-valid / length-valid frame with invalid structure, or bad MBAP header bytes
  Unparsed,    // bytes that could not be framed at all
  Stale,       // incomplete frame: the line went silent before it completed
};
// "ok","matched","unmatched","late","duplicate","ambiguous","observed","crc_error",
// "malformed","unparsed","stale"
const char* toString(FrameStatus s);
bool isErrorStatus(FrameStatus s);  // CrcError, Malformed, Unparsed, Stale

struct Frame {
  Transport transport = Transport::Rtu;
  std::vector<uint8_t> bytes;   // complete raw bytes (ADU, or the raw span for error statuses)
  uint64_t streamOffset = 0;    // offset of bytes[0] in everything ever fed to the framer
  int64_t firstUs = 0;          // time passed to the feed() that delivered bytes[0]
  int64_t lastUs = 0;           // time passed to the feed() that delivered the last byte
  FrameStatus status = FrameStatus::Ok;
  Role role = Role::Undetermined;
  std::string reason;           // Chinese; set for error statuses and undetermined roles
  // Header, valid unless status is CrcError (RTU: unit/fc still filled from the bytes),
  // Unparsed or Stale:
  uint8_t unitId = 0;
  uint8_t functionCode = 0;     // as on the wire, including the 0x80 exception bit
  uint16_t transactionId = 0;   // TCP only
  std::vector<uint8_t> pdu;     // FC + data (no unit, CRC or MBAP header)
};

// Display helpers that need no request. decodeFields() reads whatever the PDU shape
// allows; summarize() gives a Chinese one-liner such as
// "单元 1 · 03 读保持寄存器 · 响应 · 2 个寄存器：10, 20".
struct FrameFields {
  bool exception = false;
  uint8_t exceptionCode = 0;
  std::optional<uint16_t> address;
  std::optional<uint16_t> quantity;
  std::optional<uint16_t> value;
  std::optional<uint8_t> byteCount;
  std::vector<uint16_t> registers;  // 03/04 responses, 10 requests
  std::vector<uint8_t> packedBits;  // 01/02 responses, 0F requests (LSB of byte 0 first)
};
FrameFields decodeFields(const Frame& f);
std::string summarize(const Frame& f);

struct RtuTiming {
  int64_t charUs = 0;  // one character: bitsPerChar / baud
  int64_t t15Us = 0;   // inter-character limit
  int64_t t35Us = 0;   // inter-frame silence
};
// baud <= 19200: t1.5 = 1.5 chars, t3.5 = 3.5 chars (rounded to whole µs).
// baud  > 19200: t1.5 = 750 µs, t3.5 = 1750 µs.
RtuTiming rtuTiming(uint32_t baudRate, double bitsPerChar);

// RTU stream framer. Splitting uses candidate lengths, CRC and silence, never the
// size of individual reads:
//  * Candidates at the buffer start, from unit (byte 0) and FC (byte 1):
//      FC|0x80          -> 5 (exception response)
//      01..04           -> request 8; response 5 + byteCount (byte 2)
//      05, 06           -> 8 (request and response have the same shape)
//      0F, 10           -> request 9 + byteCount (byte 6); response 8
//    Lengths above 256 are not candidates. Candidates are tried in hint order
//    (hint Response: response shapes first; Request: request shapes first).
//  * The first candidate whose CRC is valid is emitted at once (status Ok), so back-to-
//    back frames split without waiting for silence. If both shapes are CRC-valid at the
//    same length, a structurally valid reading wins; if both are valid the role is the
//    hint, or Undetermined when the hint is Undetermined (reason "请求/响应未判定").
//    05/06 frames get the hint as role the same way.
//  * A CRC-valid frame that breaks structural rules (03/04 response with zero or odd
//    byte count, 01/02 response with zero byte count, 0F/10 request whose byte count
//    does not fit its quantity, 05 value other than FF00/0000, exception code 0) is
//    emitted as Malformed.
//  * If no candidate can match any more, the framer looks for the next offset where a
//    complete CRC-valid frame starts; the bytes before it are emitted as one CrcError
//    span (when that span's length is a candidate length) or Unparsed span.
//  * poll(): after >= t3.5 of silence, a buffer in which nothing can complete is
//    flushed (CrcError/Unparsed). A buffer that may still complete (a valid-looking
//    prefix) waits up to staleUs = max(100 ms, 4 * t3.5) of silence, then is emitted as
//    Stale ("帧不完整：已收 N 字节，应为 M 字节"). Unsupported function codes with a valid
//    whole-buffer CRC at flush time are emitted as Ok, role Undetermined.
//  * More than 512 buffered bytes without progress: the oldest bytes beyond 256 are
//    emitted as Unparsed so memory stays bounded.
class RtuFramer {
 public:
  RtuFramer(RtuTiming timing, Role hint);
  void feed(const uint8_t* data, size_t len, int64_t nowUs, std::vector<Frame>& out);
  void poll(int64_t nowUs, std::vector<Frame>& out);
  void flush(int64_t nowUs, std::vector<Frame>& out);  // emit everything now (close)
  uint64_t streamOffset() const { return fedBytes_; }   // total bytes ever fed
  size_t buffered() const { return buffer_.size(); }
  void reset();  // drop buffered bytes; streamOffset keeps counting

 private:
  RtuTiming timing_;
  Role hint_;
  std::vector<uint8_t> buffer_;
  uint64_t bufferOffset_ = 0;   // stream offset of buffer_[0]
  uint64_t fedBytes_ = 0;
  int64_t lastUs_ = 0;
  std::deque<std::pair<uint64_t, int64_t>> chunkTimes_;  // (stream offset, feed time)
};

// MBAP (Modbus TCP) stream framer, one per connection and direction.
//  * Header: TID(2) PID(2) LEN(2) UNIT(1); frame length 6 + LEN; PID must be 0 and
//    LEN 2..254 (frame <= 260 bytes). Big-endian.
//  * A position with an invalid header slides one byte; slid bytes are collected and
//    emitted as one Malformed span ("无效的 MBAP 头") before the next valid frame, at
//    poll/flush, or whenever the span reaches 260 bytes.
//  * Half frames wait; several frames in one feed are all extracted.
//  * Role from the PDU shape (01..04 request PDU 5 bytes, response 2 + byteCount;
//    05/06 same shape -> hint; 0F/10 request 6 + byteCount, response 5; FC|0x80 with
//    PDU length 2 -> exception response). A frame whose PDU fits no shape of its
//    supported FC is Malformed (header fields still decoded); unsupported FCs are Ok
//    with role Undetermined.
//  * poll(): a partial frame idle for >= staleUs is emitted as Stale and dropped.
class MbapFramer {
 public:
  explicit MbapFramer(Role hint, int64_t staleUs = 1000000);
  void feed(const uint8_t* data, size_t len, int64_t nowUs, std::vector<Frame>& out);
  void poll(int64_t nowUs, std::vector<Frame>& out);
  void flush(int64_t nowUs, std::vector<Frame>& out);
  uint64_t streamOffset() const { return fedBytes_; }
  size_t buffered() const { return buffer_.size() + junk_.size(); }
  void reset();

 private:
  Role hint_;
  int64_t staleUs_;
  std::vector<uint8_t> buffer_;
  std::vector<uint8_t> junk_;
  uint64_t bufferOffset_ = 0;
  uint64_t junkOffset_ = 0;
  uint64_t fedBytes_ = 0;
  int64_t lastUs_ = 0;
  int64_t junkFirstUs_ = 0;
  std::deque<std::pair<uint64_t, int64_t>> chunkTimes_;
};

// ------------------------------------------------------------ transactions ----

struct Outcome {
  enum class Kind {
    Success,    // matched normal reply
    Exception,  // matched exception reply (not a success)
    Ambiguous,  // a reply fitting both this request and an earlier unanswered one
    Timeout,    // "未收到匹配应答"
  };
  Kind kind = Kind::Timeout;
  ResponseCheck check;               // Success / Exception
  std::vector<uint8_t> responseAdu;  // Success / Exception / Ambiguous
  int64_t responseUs = 0;            // lastUs of the reply frame
};

// One tracker per transport stream: per serial channel, per TCP client connection.
// At most one transaction is pending at a time (v1: manual requests only).
//
// Taints (RTU) and quarantined transaction IDs (TCP) record requests that may still
// get a reply: requests that timed out, failed after a partial write, ended as
// Ambiguous, or were sent raw (onRawTxFrame). At most 16 taints / 1024 TIDs are kept
// (oldest dropped). begin() with maxResponseUs > 0 first drops entries whose request
// was written more than maxResponseUs ago — that is the only isolation basis besides a
// late reply consuming its entry or clear().
//
// RTU classification of an Ok RX frame whose role is not Request:
//   1. pending reply candidate: a transaction is waiting (written() called), the frame
//      starts at or after the rxOffset given to begin(), unit equal and
//      checkResponse().matched. If it also fits a taint -> Ambiguous (the transaction
//      ends with Outcome Ambiguous and its own request becomes a taint too);
//      otherwise -> Matched (Outcome Success or Exception).
//   2. else fits a taint -> Late, the oldest fitting taint is removed.
//   3. else fits the transaction completed last (Success/Exception, since the last
//      begin()) -> Duplicate.
//   4. else -> Unmatched while a transaction is pending, Observed otherwise.
// TCP classification of an Ok RX frame whose role is not Request:
//   1. TID == pending TID, unit equal, checkResponse().matched, offset >= rxOffset
//      -> Matched. Same TID but content not fitting -> Unmatched with the reason; the
//      transaction keeps waiting.
//   2. TID quarantined -> Late (removed from quarantine).
//   3. TID of the transaction completed last -> Duplicate.
//   4. else -> Unmatched while pending, Observed otherwise.
// Frames with error statuses are returned unchanged and never resolve a transaction.
// Ok frames with role Request on the RX side are Observed.
// TCP TID allocation: counter starting at 1, +1 per begin() (65535 wraps to 0),
// skipping quarantined IDs.
class TransactionTracker {
 public:
  explicit TransactionTracker(Transport transport);

  bool pending() const { return state_ != State::Idle; }
  bool waiting() const { return state_ == State::Waiting; }
  const Request& request() const { return request_; }
  uint16_t transactionId() const { return tid_; }  // TCP: ID allocated by begin()
  size_t taintCount() const;  // RTU taints or TCP quarantined IDs

  // Register the request before writing it. Precondition: !pending() and
  // validateRequest() passed. Returns the exact ADU to write.
  std::vector<uint8_t> begin(const Request& req, uint64_t rxOffset, int64_t maxResponseUs, int64_t nowUs);
  // The whole ADU was written at nowUs; the reply deadline is nowUs + timeoutUs.
  void written(int64_t nowUs, int64_t timeoutUs);
  // The write failed after bytesWritten confirmed bytes: the transaction ends; a
  // request with at least one byte on the wire becomes a taint / quarantined TID.
  // An unknown final count also taints the request even when no byte was confirmed.
  void writeFailed(size_t bytesWritten, int64_t nowUs, bool bytesWrittenKnown = true);
  // The channel is closing: same as writeFailed(bytes already written).
  void cancel(int64_t nowUs);

  struct RxResult {
    FrameStatus status = FrameStatus::Observed;
    std::string reason;               // Chinese, for anything but Matched/Observed
    std::optional<Outcome> resolved;  // set when this frame ended the pending transaction
  };
  // Enforces the deadline before classification using frame.lastUs, or nowUs
  // when the frame carries no timestamp. A late frame may both report the one
  // Timeout outcome and be classified as Late; delayed processing of a timely
  // frame does not turn it into a timeout.
  RxResult onRxFrame(const Frame& frame, int64_t nowUs);

  // A raw-sent TX frame: if it parses as a request it becomes a taint (RTU) or its TID
  // is quarantined (TCP).
  void onRawTxFrame(const Frame& frame, int64_t nowUs);

  // Returns the Timeout outcome once the deadline has passed; the request becomes a
  // taint / quarantined TID.
  std::optional<Outcome> poll(int64_t nowUs);

  void clear();  // new connection or channel instance: forget everything

 private:
  enum class State { Idle, Writing, Waiting };
  struct Taint {
    Request request;
    uint16_t tid = 0;
    int64_t sinceUs = 0;
  };
  Transport transport_;
  State state_ = State::Idle;
  Request request_;
  uint16_t tid_ = 0;
  uint16_t nextTid_ = 1;
  uint64_t rxOffset_ = 0;
  int64_t writtenUs_ = 0;
  int64_t deadlineUs_ = 0;
  bool anyByteWritten_ = false;
  std::deque<Taint> taints_;            // RTU taints or TCP quarantined IDs
  std::optional<Taint> lastCompleted_;  // for Duplicate
};

}  // namespace edt::modbus
