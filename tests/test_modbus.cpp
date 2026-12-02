// Tests for the Modbus codec, stream framers and display helpers (src/native/protocol/modbus.h).
#include <cstddef>
#include <cstdint>
#include <limits>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "protocol/modbus.h"
#include "testing.h"

using namespace edt::modbus;

namespace {

using Bytes = std::vector<uint8_t>;
using Frames = std::vector<Frame>;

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

// Appends the CRC, low byte first.
Bytes withCrc(Bytes b) {
  const uint16_t c = crc16(b.data(), b.size());
  b.push_back(static_cast<uint8_t>(c & 0xFF));
  b.push_back(static_cast<uint8_t>(c >> 8));
  return b;
}

Bytes cat(Bytes a, const Bytes& b) {
  a.insert(a.end(), b.begin(), b.end());
  return a;
}

Bytes slice(const Bytes& b, size_t from, size_t to) {
  return Bytes(b.begin() + static_cast<std::ptrdiff_t>(from), b.begin() + static_cast<std::ptrdiff_t>(to));
}

std::vector<uint16_t> u16s(std::vector<uint16_t> v) { return v; }
std::vector<bool> bits(std::vector<bool> v) { return v; }
std::string str(const char* p) { return std::string(p); }

Request makeRequest(uint8_t unit, uint8_t fc, uint16_t address, uint16_t quantity) {
  Request r;
  r.unitId = unit;
  r.functionCode = fc;
  r.address = address;
  r.quantity = quantity;
  return r;
}

// "field: message" of the first broken rule, "" when the request is valid.
std::string verdict(const Request& r, Transport t) {
  const std::optional<FieldError> e = validateRequest(r, t);
  return e ? e->field + ": " + e->message : std::string();
}

std::optional<Request> parsePdu(uint8_t unit, const Bytes& pdu) {
  return parseRequestPdu(unit, pdu.data(), pdu.size());
}

ResponseCheck check(const Request& r, const Bytes& pdu) { return checkResponse(r, pdu.data(), pdu.size()); }

// Golden vectors (docs/ARCHITECTURE.md #modbus-wire): unit 1 reads two holding registers at 0.
const Bytes kRtuRequest = hx("01 03 00 00 00 02 C4 0B");
const Bytes kRtuResponse = hx("01 03 04 00 0A 00 14 DA 3E");
const Bytes kRtuException = hx("01 83 02 C0 F1");
const Bytes kTcpRequest = hx("00 01 00 00 00 06 01 03 00 00 00 02");
const Bytes kTcpResponse = hx("00 01 00 00 00 07 01 03 04 00 0A 00 14");

const RtuTiming k9600 = rtuTiming(9600, 10);  // t3.5 = 3646 us, staleUs = 100 ms

template <typename Framer>
Frames feedAt(Framer& f, const Bytes& b, int64_t t) {
  Frames out;
  f.feed(b.data(), b.size(), t, out);
  return out;
}

template <typename Framer>
Frames pollAt(Framer& f, int64_t t) {
  Frames out;
  f.poll(t, out);
  return out;
}

template <typename Framer>
Frames flushAt(Framer& f, int64_t t) {
  Frames out;
  f.flush(t, out);
  return out;
}

// "status/role@offset+size" of each frame, space separated.
std::string briefs(const Frames& fs) {
  std::string s;
  for (const Frame& f : fs) {
    if (!s.empty()) s += ' ';
    s += str(toString(f.status)) + "/" + toString(f.role) + "@" + std::to_string(f.streamOffset) + "+" +
         std::to_string(f.bytes.size());
  }
  return s;
}

// The single frame in `fs` (a copy; the check fails when there is not exactly one).
Frame only(const Frames& fs) {
  CHECK_EQ(fs.size(), 1u);
  return fs[0];
}

// A frame as the framers emit it for unit 1, built from its PDU.
Frame pduFrame(Transport t, Role role, const Bytes& pdu) {
  Frame f;
  f.transport = t;
  f.role = role;
  f.unitId = 1;
  f.functionCode = pdu.empty() ? uint8_t{0} : pdu[0];
  f.pdu = pdu;
  return f;
}

}  // namespace

// ------------------------------------------------------------------ codec ----

EDT_TEST(crc16_vectors) {
  const Bytes request = hx("01 03 00 00 00 02");
  CHECK_EQ(crc16(request.data(), request.size()), 0x0BC4);
  CHECK_EQ(withCrc(request), kRtuRequest);
  CHECK_EQ(withCrc(hx("01 03 04 00 0A 00 14")), kRtuResponse);
  CHECK_EQ(withCrc(hx("01 83 02")), kRtuException);
  // Widely published examples for slave 0x11.
  CHECK_EQ(withCrc(hx("11 03 00 6B 00 03")), hx("11 03 00 6B 00 03 76 87"));
  CHECK_EQ(withCrc(hx("11 05 00 AC FF 00")), hx("11 05 00 AC FF 00 4E 8B"));
  CHECK_EQ(crc16(nullptr, 0), 0xFFFF);
}

EDT_TEST(build_golden_read) {
  const Request r = makeRequest(1, kReadHoldingRegisters, 0, 2);
  CHECK_EQ(verdict(r, Transport::Rtu), "");
  CHECK_EQ(buildPdu(r), hx("03 00 00 00 02"));
  CHECK_EQ(buildRtuAdu(r), kRtuRequest);
  CHECK_EQ(buildTcpAdu(r, 1), kTcpRequest);
  CHECK_EQ(buildTcpAdu(r, 0xABCD), hx("AB CD 00 00 00 06 01 03 00 00 00 02"));
}

EDT_TEST(build_write_pdus) {
  Request c = makeRequest(1, kWriteMultipleCoils, 0x13, 10);
  c.coils = {true, false, true, true, false, false, true, true, true, false};
  CHECK_EQ(verdict(c, Transport::Rtu), "");
  CHECK_EQ(buildPdu(c), hx("0F 00 13 00 0A 02 CD 01"));
  Request r = makeRequest(1, kWriteMultipleRegisters, 1, 2);
  r.registers = {0x000A, 0x0102};
  CHECK_EQ(verdict(r, Transport::Rtu), "");
  CHECK_EQ(buildPdu(r), hx("10 00 01 00 02 04 00 0A 01 02"));
  CHECK_EQ(buildTcpAdu(r, 7), hx("00 07 00 00 00 0B 01 10 00 01 00 02 04 00 0A 01 02"));
  Request on = makeRequest(0x11, kWriteSingleCoil, 0xAC, 0);
  on.value = 0xFF00;
  CHECK_EQ(verdict(on, Transport::Rtu), "");
  CHECK_EQ(buildPdu(on), hx("05 00 AC FF 00"));
  CHECK_EQ(buildRtuAdu(on), hx("11 05 00 AC FF 00 4E 8B"));
  Request reg = makeRequest(1, kWriteSingleRegister, 1, 0);
  reg.value = 3;
  CHECK_EQ(buildPdu(reg), hx("06 00 01 00 03"));
}

EDT_TEST(validate_unit_and_function) {
  Request r = makeRequest(0, kReadHoldingRegisters, 0, 1);
  CHECK_EQ(verdict(r, Transport::Rtu), "unitId: 站号 0 是广播地址，首版不支持广播");
  CHECK_EQ(verdict(r, Transport::Tcp), "");
  r.unitId = 248;
  CHECK_EQ(verdict(r, Transport::Rtu), "unitId: RTU 站号应为 1–247（248–255 为保留地址）");
  r.unitId = 255;
  CHECK_EQ(verdict(r, Transport::Tcp), "");
  r.unitId = 247;
  CHECK_EQ(verdict(r, Transport::Rtu), "");
  r.unitId = 1;
  r.functionCode = 7;
  CHECK_EQ(verdict(r, Transport::Rtu), "functionCode: 不支持的功能码 7（0x07）");
  r.functionCode = 0x83;
  CHECK_EQ(verdict(r, Transport::Tcp), "functionCode: 不支持的功能码 131（0x83）");
}

EDT_TEST(validate_read_quantities) {
  Request r = makeRequest(1, kReadCoils, 0, 2000);
  CHECK_EQ(verdict(r, Transport::Rtu), "");
  r.quantity = 2001;
  CHECK_EQ(verdict(r, Transport::Rtu), "quantity: 数量应为 1–2000");
  r.functionCode = kReadDiscreteInputs;
  r.quantity = 0;
  CHECK_EQ(verdict(r, Transport::Rtu), "quantity: 数量应为 1–2000");
  r.quantity = 1;
  CHECK_EQ(verdict(r, Transport::Rtu), "");
  r.functionCode = kReadHoldingRegisters;
  r.quantity = 125;
  CHECK_EQ(verdict(r, Transport::Rtu), "");
  r.quantity = 126;
  CHECK_EQ(verdict(r, Transport::Rtu), "quantity: 数量应为 1–125");
  r.functionCode = kReadInputRegisters;
  r.quantity = 0;
  CHECK_EQ(verdict(r, Transport::Tcp), "quantity: 数量应为 1–125");
}

EDT_TEST(validate_address_span) {
  Request r = makeRequest(1, kReadHoldingRegisters, 65535, 1);
  CHECK_EQ(verdict(r, Transport::Rtu), "");
  r.quantity = 2;
  CHECK_EQ(verdict(r, Transport::Rtu), "address: 起始地址加数量不能超过 65536");
  r.address = 65411;  // 65411 + 125 = 65536
  r.quantity = 125;
  CHECK_EQ(verdict(r, Transport::Rtu), "");
  Request w = makeRequest(1, kWriteSingleRegister, 65535, 0);
  w.value = 65535;
  CHECK_EQ(verdict(w, Transport::Rtu), "");
  Request m = makeRequest(1, kWriteMultipleRegisters, 65535, 2);
  m.registers = {1, 2};
  CHECK_EQ(verdict(m, Transport::Rtu), "address: 起始地址加数量不能超过 65536");
}

EDT_TEST(validate_write_values) {
  Request c = makeRequest(1, kWriteSingleCoil, 0, 0);
  c.value = 0xFF00;
  CHECK_EQ(verdict(c, Transport::Rtu), "");
  c.value = 0;
  CHECK_EQ(verdict(c, Transport::Rtu), "");
  c.value = 1;
  CHECK_EQ(verdict(c, Transport::Rtu), "value: 写单个线圈的值只能是 FF00（ON）或 0000（OFF）");
  Request m = makeRequest(1, kWriteMultipleCoils, 0, 0);
  CHECK_EQ(verdict(m, Transport::Rtu), "values: 写入值应为 1–1968 项，实际 0 项");
  m.coils.assign(size_t{1968}, true);
  m.quantity = 1968;
  CHECK_EQ(verdict(m, Transport::Rtu), "");
  m.coils.push_back(false);
  m.quantity = 1969;
  CHECK_EQ(verdict(m, Transport::Rtu), "values: 写入值应为 1–1968 项，实际 1969 项");
  m.coils.assign(size_t{3}, true);
  m.quantity = 4;
  CHECK_EQ(verdict(m, Transport::Rtu), "quantity: 数量应等于写入值的个数 3");
  Request r = makeRequest(1, kWriteMultipleRegisters, 0, 123);
  r.registers.assign(size_t{123}, uint16_t{7});
  CHECK_EQ(verdict(r, Transport::Rtu), "");
  r.registers.push_back(7);
  r.quantity = 124;
  CHECK_EQ(verdict(r, Transport::Rtu), "values: 写入值应为 1–123 项，实际 124 项");
}

EDT_TEST(parse_request_pdu_shapes) {
  const std::optional<Request> r = parsePdu(9, hx("03 00 0A 00 02"));
  CHECK(r.has_value());
  CHECK_EQ(r->unitId, 9);
  CHECK_EQ(r->functionCode, kReadHoldingRegisters);
  CHECK_EQ(r->address, 10);
  CHECK_EQ(r->quantity, 2);
  CHECK(parsePdu(1, hx("01 00 00 00 00")).has_value());  // range rules are not applied
  CHECK(!parsePdu(1, hx("03 00 00 00")));
  CHECK(!parsePdu(1, hx("03 00 00 00 02 00")));
  CHECK(!parsePdu(1, hx("07 00 00 00 02")));
  CHECK(!parsePdu(1, hx("83 02")));
  CHECK(!parsePdu(1, hx("05 00 AC 12 34")));  // 05 value must be FF00 or 0000
  const std::optional<Request> on = parsePdu(1, hx("05 00 AC FF 00"));
  CHECK(on.has_value());
  CHECK_EQ(on->address, 0xAC);
  CHECK_EQ(on->value, 0xFF00);
  const std::optional<Request> reg = parsePdu(1, hx("06 00 01 12 34"));
  CHECK(reg.has_value());
  CHECK_EQ(reg->value, 0x1234);
}

EDT_TEST(parse_request_pdu_round_trips) {
  Request c = makeRequest(4, kWriteMultipleCoils, 0x13, 10);
  c.coils = {true, false, true, true, false, false, true, true, true, false};
  const std::optional<Request> pc = parsePdu(4, buildPdu(c));
  CHECK(pc.has_value());
  CHECK_EQ(pc->unitId, 4);
  CHECK_EQ(pc->address, 0x13);
  CHECK_EQ(pc->quantity, 10);
  CHECK_EQ(pc->coils, c.coils);
  Request r = makeRequest(4, kWriteMultipleRegisters, 1, 2);
  r.registers = {0x000A, 0x0102};
  const std::optional<Request> pr = parsePdu(4, buildPdu(r));
  CHECK(pr.has_value());
  CHECK_EQ(pr->quantity, 2);
  CHECK_EQ(pr->registers, r.registers);
  CHECK(!parsePdu(4, hx("0F 00 13 00 0A 01 CD")));        // byte count 1 for 10 coils
  CHECK(!parsePdu(4, hx("0F 00 13 00 0A 02 CD")));        // data shorter than the byte count
  CHECK(!parsePdu(4, hx("10 00 01 00 02 04 00 0A 01")));  // one byte missing
  CHECK(!parsePdu(4, hx("10 00 01 00 02 03 00 0A 01")));  // byte count does not fit the quantity
}

EDT_TEST(check_response_read_registers) {
  const Request r = makeRequest(1, kReadHoldingRegisters, 0, 2);
  const ResponseCheck c = check(r, hx("03 04 00 0A 00 14"));
  CHECK(c.matched);
  CHECK(!c.exception);
  CHECK(c.mismatchReason.empty());
  CHECK_EQ(c.registers, u16s({10, 20}));
  CHECK_EQ(check(r, hx("03 02 00 0A")).mismatchReason, "字节数不符：应为 4，实际 2");
  CHECK_EQ(check(r, hx("03 04 00 0A 00")).mismatchReason, "PDU 长度不符：应为 6 字节，实际 5 字节");
  CHECK_EQ(check(r, hx("03 04 00 0A 00 14 00")).mismatchReason, "PDU 长度不符：应为 6 字节，实际 7 字节");
  CHECK_EQ(check(r, hx("03")).mismatchReason, "PDU 长度不符：应为 6 字节，实际 1 字节");
  CHECK_EQ(check(r, hx("04 04 00 0A 00 14")).mismatchReason, "功能码不符：应为 03，实际 04");
  CHECK_EQ(check(r, Bytes{}).mismatchReason, "应答为空");
  Request bad = r;
  bad.functionCode = 0x07;
  CHECK_EQ(check(bad, hx("07 00")).mismatchReason, "请求的功能码不受支持");
}

EDT_TEST(check_response_exception) {
  const Request r = makeRequest(1, kReadHoldingRegisters, 0, 2);
  const ResponseCheck c = check(r, hx("83 02"));
  CHECK(c.matched);
  CHECK(c.exception);
  CHECK_EQ(c.exceptionCode, 2);
  CHECK_EQ(check(r, hx("83 00")).mismatchReason, "异常码为 0");
  CHECK_EQ(check(r, hx("83 02 00")).mismatchReason, "异常应答长度不符：应为 2 字节，实际 3 字节");
  CHECK_EQ(check(r, hx("83")).mismatchReason, "异常应答长度不符：应为 2 字节，实际 1 字节");
  CHECK_EQ(check(r, hx("84 02")).mismatchReason, "功能码不符：应为 03，实际 84");
}

EDT_TEST(check_response_read_bits) {
  const Request r = makeRequest(1, kReadCoils, 0, 10);
  const ResponseCheck c = check(r, hx("01 02 CD 01"));
  CHECK(c.matched);
  CHECK_EQ(c.bits, bits({true, false, true, true, false, false, true, true, true, false}));
  CHECK_EQ(check(r, hx("01 02 CD 41")).bits, c.bits);  // padding bits are ignored
  CHECK_EQ(check(r, hx("01 01 CD")).mismatchReason, "字节数不符：应为 2，实际 1");
  CHECK_EQ(check(r, hx("01 02 CD")).mismatchReason, "PDU 长度不符：应为 4 字节，实际 3 字节");
  const Request d = makeRequest(1, kReadDiscreteInputs, 0, 1);
  CHECK_EQ(check(d, hx("02 01 01")).bits, bits({true}));
}

EDT_TEST(check_response_writes) {
  Request on = makeRequest(1, kWriteSingleCoil, 0xAC, 0);
  on.value = 0xFF00;
  ResponseCheck c = check(on, hx("05 00 AC FF 00"));
  CHECK(c.matched);
  CHECK_EQ(c.echoAddress, 0xAC);
  CHECK_EQ(c.echoValue, 0xFF00);
  CHECK_EQ(check(on, hx("05 00 AC 00 00")).mismatchReason, "回显值不符：应为 FF00，实际 0000");
  CHECK_EQ(check(on, hx("05 00 AD FF 00")).mismatchReason, "回显地址不符：应为 172，实际 173");
  CHECK_EQ(check(on, hx("05 00 AC FF")).mismatchReason, "PDU 长度不符：应为 5 字节，实际 4 字节");
  Request reg = makeRequest(1, kWriteSingleRegister, 1, 0);
  reg.value = 3;
  CHECK(check(reg, hx("06 00 01 00 03")).matched);
  CHECK_EQ(check(reg, hx("06 00 01 00 04")).mismatchReason, "回显值不符：应为 3，实际 4");
  Request coils = makeRequest(1, kWriteMultipleCoils, 0x13, 10);
  coils.coils.assign(size_t{10}, true);
  c = check(coils, hx("0F 00 13 00 0A"));
  CHECK(c.matched);
  CHECK_EQ(c.echoAddress, 0x13);
  CHECK_EQ(c.echoValue, 10);
  CHECK_EQ(check(coils, hx("0F 00 13 00 09")).mismatchReason, "回显数量不符：应为 10，实际 9");
  Request regs = makeRequest(1, kWriteMultipleRegisters, 1, 2);
  regs.registers = {10, 258};
  CHECK(check(regs, hx("10 00 01 00 02")).matched);
  CHECK_EQ(check(regs, hx("10 00 01 00 02 00")).mismatchReason, "PDU 长度不符：应为 5 字节，实际 6 字节");
  CHECK_EQ(check(regs, hx("90 03")).exceptionCode, 3);
}

EDT_TEST(rtu_timing_values) {
  RtuTiming t = rtuTiming(9600, 10);
  CHECK_EQ(t.charUs, 1042);
  CHECK_EQ(t.t15Us, 1563);
  CHECK_EQ(t.t35Us, 3646);
  t = rtuTiming(9600, 11);
  CHECK_EQ(t.charUs, 1146);
  CHECK_EQ(t.t15Us, 1719);
  CHECK_EQ(t.t35Us, 4010);
  t = rtuTiming(19200, 11);
  CHECK_EQ(t.charUs, 573);
  CHECK_EQ(t.t15Us, 859);
  CHECK_EQ(t.t35Us, 2005);
  t = rtuTiming(19201, 10);
  CHECK_EQ(t.t15Us, 750);
  CHECK_EQ(t.t35Us, 1750);
  t = rtuTiming(115200, 10);
  CHECK_EQ(t.charUs, 87);
  CHECK_EQ(t.t15Us, 750);
  CHECK_EQ(t.t35Us, 1750);
  for (const RtuTiming& d : {rtuTiming(0, 10), rtuTiming(9600, 0), rtuTiming(9600, -1),
                             rtuTiming(9600, std::numeric_limits<double>::quiet_NaN()),
                             rtuTiming(9600, std::numeric_limits<double>::infinity())}) {
    CHECK_EQ(d.charUs, 0);
    CHECK_EQ(d.t15Us, 750);
    CHECK_EQ(d.t35Us, 1750);
  }
}

EDT_TEST(names_and_strings) {
  CHECK_EQ(str(functionName(kReadHoldingRegisters)), "读保持寄存器");
  CHECK_EQ(str(functionName(kWriteMultipleCoils)), "写多个线圈");
  CHECK_EQ(str(functionName(0x07)), "未知功能码");
  CHECK_EQ(str(exceptionName(0x02)), "非法数据地址");
  CHECK_EQ(str(exceptionName(0x0B)), "网关目标设备响应失败");
  CHECK_EQ(str(exceptionName(0x07)), "未知异常");
  CHECK_EQ(str(toString(Transport::Rtu)), "rtu");
  CHECK_EQ(str(toString(Transport::Tcp)), "tcp");
  CHECK_EQ(str(toString(Role::Request)), "request");
  CHECK_EQ(str(toString(Role::Response)), "response");
  CHECK_EQ(str(toString(Role::Undetermined)), "undetermined");
  for (int fc : {0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x0F, 0x10})
    CHECK(isSupportedFunction(static_cast<uint8_t>(fc)));
  for (int fc : {0x00, 0x07, 0x11, 0x83, 0xFF}) CHECK(!isSupportedFunction(static_cast<uint8_t>(fc)));
  for (int fc : {0x05, 0x06, 0x0F, 0x10}) CHECK(isWriteFunction(static_cast<uint8_t>(fc)));
  for (int fc : {0x01, 0x02, 0x03, 0x04, 0x85}) CHECK(!isWriteFunction(static_cast<uint8_t>(fc)));
}

EDT_TEST(frame_status_strings) {
  const std::pair<FrameStatus, const char*> all[] = {
      {FrameStatus::Ok, "ok"},           {FrameStatus::Matched, "matched"},
      {FrameStatus::Unmatched, "unmatched"}, {FrameStatus::Late, "late"},
      {FrameStatus::Duplicate, "duplicate"}, {FrameStatus::Ambiguous, "ambiguous"},
      {FrameStatus::Observed, "observed"},   {FrameStatus::CrcError, "crc_error"},
      {FrameStatus::Malformed, "malformed"}, {FrameStatus::Unparsed, "unparsed"},
      {FrameStatus::Stale, "stale"}};
  int errors = 0;
  for (const auto& [status, name] : all) {
    CHECK_EQ(str(toString(status)), name);
    if (isErrorStatus(status)) ++errors;
  }
  CHECK_EQ(errors, 4);
  CHECK(isErrorStatus(FrameStatus::CrcError) && isErrorStatus(FrameStatus::Malformed));
  CHECK(isErrorStatus(FrameStatus::Unparsed) && isErrorStatus(FrameStatus::Stale));
}

// -------------------------------------------------------------- RTU framer ----

EDT_TEST(rtu_single_frames) {
  RtuFramer fr(k9600, Role::Request);
  Frame f = only(feedAt(fr, kRtuRequest, 1000));
  CHECK_EQ(briefs({f}), "ok/request@0+8");
  CHECK_EQ(f.transport, Transport::Rtu);
  CHECK_EQ(f.bytes, kRtuRequest);
  CHECK_EQ(f.unitId, 1);
  CHECK_EQ(f.functionCode, 3);
  CHECK_EQ(f.pdu, hx("03 00 00 00 02"));
  CHECK_EQ(f.firstUs, 1000);
  CHECK_EQ(f.lastUs, 1000);
  CHECK(f.reason.empty());
  CHECK_EQ(fr.buffered(), 0u);
  CHECK_EQ(fr.streamOffset(), 8u);
  f = only(feedAt(fr, kRtuResponse, 2000));
  CHECK_EQ(briefs({f}), "ok/response@8+9");
  CHECK_EQ(f.pdu, hx("03 04 00 0A 00 14"));
  f = only(feedAt(fr, kRtuException, 3000));
  CHECK_EQ(briefs({f}), "ok/response@17+5");
  CHECK_EQ(f.functionCode, 0x83);
  CHECK_EQ(f.pdu, hx("83 02"));
  CHECK_EQ(pollAt(fr, 1000000).size(), 0u);
}

EDT_TEST(rtu_back_to_back_frames_under_every_hint) {
  for (Role hint : {Role::Request, Role::Response, Role::Undetermined}) {
    RtuFramer fr(k9600, hint);
    const Frames out = feedAt(fr, cat(cat(kRtuRequest, kRtuResponse), kRtuException), 0);
    CHECK_EQ(briefs(out), "ok/request@0+8 ok/response@8+9 ok/response@17+5");
  }
}

EDT_TEST(rtu_byte_by_byte_and_every_split) {
  RtuFramer fr(k9600, Role::Response);
  Frames all;
  for (size_t i = 0; i < kRtuResponse.size(); ++i)
    fr.feed(&kRtuResponse[i], 1, static_cast<int64_t>(i) * 1042, all);
  const Frame f = only(all);
  CHECK_EQ(f.bytes, kRtuResponse);
  CHECK_EQ(f.firstUs, 0);
  CHECK_EQ(f.lastUs, 8 * 1042);
  for (size_t k = 1; k < kRtuResponse.size(); ++k) {
    RtuFramer split(k9600, Role::Undetermined);
    CHECK_EQ(feedAt(split, slice(kRtuResponse, 0, k), 100).size(), 0u);
    const Frame g = only(feedAt(split, slice(kRtuResponse, k, kRtuResponse.size()), 600));
    CHECK_EQ(briefs({g}), "ok/response@0+9");
    CHECK_EQ(g.firstUs, 100);
    CHECK_EQ(g.lastUs, 600);
  }
}

EDT_TEST(rtu_bad_crc_then_valid_frame) {
  RtuFramer fr(k9600, Role::Request);
  const Frames out = feedAt(fr, cat(hx("01 03 00 00 00 02 C4 0C"), kRtuRequest), 0);
  CHECK_EQ(briefs(out), "crc_error/undetermined@0+8 ok/request@8+8");
  CHECK_EQ(out[0].reason, "CRC 校验失败：应为 C4 0B，收到 C4 0C");
  CHECK_EQ(out[0].unitId, 1);
  CHECK_EQ(out[0].functionCode, 3);
  CHECK(out[0].pdu.empty());
  CHECK_EQ(summarize(out[0]), "单元 1 · 03 读保持寄存器 · CRC 错误");
}

EDT_TEST(rtu_lone_bad_crc_is_emitted_after_t35) {
  RtuFramer fr(k9600, Role::Request);
  CHECK_EQ(feedAt(fr, hx("01 03 00 00 00 02 C4 0C"), 0).size(), 0u);
  CHECK_EQ(pollAt(fr, 3645).size(), 0u);
  CHECK_EQ(briefs(pollAt(fr, 3646)), "crc_error/undetermined@0+8");
  CHECK_EQ(fr.buffered(), 0u);
}

EDT_TEST(rtu_partial_frame_goes_stale) {
  RtuFramer fr(k9600, Role::Response);
  CHECK_EQ(feedAt(fr, hx("01 03 04 00 0A"), 0).size(), 0u);
  CHECK_EQ(pollAt(fr, 3646).size(), 0u);  // a valid-looking prefix waits past t3.5
  CHECK_EQ(pollAt(fr, 99999).size(), 0u);
  const Frame f = only(pollAt(fr, 100000));
  CHECK_EQ(briefs({f}), "stale/undetermined@0+5");
  CHECK_EQ(f.reason, "帧不完整：已收 5 字节，应为 8 或 9 字节");
  CHECK_EQ(f.unitId, 0);
  CHECK(f.pdu.empty());
  CHECK_EQ(summarize(f), "残帧超时 · 5 字节 · 帧不完整：已收 5 字节，应为 8 或 9 字节");
  // staleUs = 4 * t3.5 when that is longer than 100 ms: 300 bit/s 8E1 gives t3.5 = 128333 us.
  RtuFramer slow(rtuTiming(300, 11), Role::Response);
  feedAt(slow, hx("01 03"), 0);
  CHECK_EQ(pollAt(slow, 513331).size(), 0u);
  const Frame g = only(pollAt(slow, 513332));
  CHECK_EQ(g.reason, "帧不完整：已收 2 字节");
}

EDT_TEST(rtu_garbage_is_unparsed_after_t35) {
  RtuFramer fr(k9600, Role::Request);
  CHECK_EQ(feedAt(fr, hx("FF FF FF"), 0).size(), 0u);
  CHECK_EQ(pollAt(fr, 3645).size(), 0u);
  const Frame f = only(pollAt(fr, 3646));
  CHECK_EQ(briefs({f}), "unparsed/undetermined@0+3");
  CHECK_EQ(f.reason, "无法识别为 Modbus RTU 帧");
  CHECK_EQ(summarize(f), "无法成帧 · 3 字节 · 无法识别为 Modbus RTU 帧");
  // A complete frame right behind a stray byte splits it off at once.
  CHECK_EQ(briefs(feedAt(fr, cat(hx("00"), kRtuResponse), 5000)), "unparsed/undetermined@3+1 ok/response@4+9");
}

EDT_TEST(rtu_unsupported_function_is_ok_undetermined) {
  const Bytes frame = withCrc(hx("01 41 00 00"));
  RtuFramer fr(k9600, Role::Response);
  CHECK_EQ(feedAt(fr, frame, 0).size(), 0u);
  const Frame f = only(pollAt(fr, 3646));
  CHECK_EQ(briefs({f}), "ok/undetermined@0+6");
  CHECK_EQ(f.reason, "功能码 41 不受支持，请求/响应未判定");
  CHECK_EQ(f.functionCode, 0x41);
  CHECK_EQ(f.pdu, hx("41 00 00"));
  CHECK_EQ(summarize(f), "单元 1 · 41 未知功能码 · 请求/响应未判定 · 数据 2 字节");
  RtuFramer closing(k9600, Role::Response);
  feedAt(closing, frame, 0);
  CHECK_EQ(briefs(flushAt(closing, 1)), "ok/undetermined@0+6");
}

EDT_TEST(rtu_malformed_reading_waits_for_longer_candidates) {
  const Bytes zeroCount = withCrc(hx("01 03 00"));  // 03 response with byte count 0
  RtuFramer fr(k9600, Role::Response);
  CHECK_EQ(feedAt(fr, zeroCount, 0).size(), 0u);  // the 8-byte request reading may still complete
  CHECK_EQ(pollAt(fr, 3646).size(), 0u);
  const Frame f = only(pollAt(fr, 100000));
  CHECK_EQ(briefs({f}), "malformed/response@0+5");
  CHECK_EQ(f.reason, "读寄存器应答的字节数为 0");
  CHECK_EQ(f.pdu, hx("03 00"));
  CHECK_EQ(summarize(f), "单元 1 · 03 读保持寄存器 · 格式错误：读寄存器应答的字节数为 0");
  // The next frame decides it at once.
  CHECK_EQ(feedAt(fr, zeroCount, 200000).size(), 0u);
  CHECK_EQ(briefs(feedAt(fr, kRtuRequest, 201000)), "malformed/response@5+5 ok/request@10+8");
}

EDT_TEST(rtu_structural_errors_are_malformed) {
  RtuFramer fr(k9600, Role::Request);
  Frame f = only(feedAt(fr, withCrc(hx("01 83 00")), 0));
  CHECK_EQ(briefs({f}), "malformed/response@0+5");
  CHECK_EQ(f.reason, "异常码为 0");
  f = only(feedAt(fr, withCrc(hx("01 0F 00 13 00 0A 01 CD")), 10));
  CHECK_EQ(briefs({f}), "malformed/request@5+10");
  CHECK_EQ(f.reason, "字节数 1 与数量 10 不符（应为 2）");
  CHECK_EQ(f.pdu, hx("0F 00 13 00 0A 01 CD"));
  f = only(feedAt(fr, withCrc(hx("01 03 03 00 0A 00")), 20));  // odd byte count: only the request reading
  CHECK_EQ(briefs({f}), "ok/request@15+8");
}

EDT_TEST(invalid_single_coil_value_is_malformed_in_both_transports) {
  const Bytes badRtu = withCrc(hx("01 05 00 01 12 34"));
  const Bytes badTcp = hx("00 01 00 00 00 06 01 05 00 01 12 34");
  for (Role hint : {Role::Request, Role::Response, Role::Undetermined}) {
    RtuFramer rtu(k9600, hint);
    MbapFramer tcp(hint);
    for (const Frame& f : {only(feedAt(rtu, badRtu, 0)), only(feedAt(tcp, badTcp, 0))}) {
      CHECK_EQ(f.status, FrameStatus::Malformed);
      CHECK_EQ(f.reason, "写单个线圈的值只能是 FF00（ON）或 0000（OFF）");
      CHECK_EQ(f.pdu, hx("05 00 01 12 34"));
      CHECK_EQ(f.bytes, f.transport == Transport::Rtu ? badRtu : badTcp);
    }
  }
}

EDT_TEST(rtu_memory_stays_bounded) {
  RtuFramer fr(k9600, Role::Request);
  const Frame f = only(feedAt(fr, Bytes(600, 0xFF), 0));
  CHECK_EQ(briefs({f}), "unparsed/undetermined@0+344");
  CHECK_EQ(f.reason, "缓冲超过 512 字节仍无法成帧");
  CHECK_EQ(fr.buffered(), 256u);
  CHECK_EQ(feedAt(fr, Bytes(256, 0xFF), 1).size(), 0u);  // 512 bytes are still kept
  CHECK_EQ(briefs(feedAt(fr, Bytes(1, 0xFF), 2)), "unparsed/undetermined@344+257");
  CHECK_EQ(fr.buffered(), 256u);
}

EDT_TEST(rtu_same_shape_frames_take_the_hint) {
  const Bytes on = withCrc(hx("01 05 00 AC FF 00"));
  RtuFramer req(k9600, Role::Request), rsp(k9600, Role::Response), und(k9600, Role::Undetermined);
  CHECK_EQ(briefs(feedAt(req, on, 0)), "ok/request@0+8");
  CHECK_EQ(briefs(feedAt(rsp, on, 0)), "ok/response@0+8");
  const Frame f = only(feedAt(und, on, 0));
  CHECK_EQ(briefs({f}), "ok/undetermined@0+8");
  CHECK_EQ(f.reason, "请求/响应未判定");
  CHECK_EQ(summarize(f), "单元 1 · 05 写单个线圈 · 请求/响应未判定 · 地址 172 值 FF00（ON）");
}

EDT_TEST(rtu_equal_length_readings) {
  // 01 01 03 00 00 10: "read 16 coils at 768" or "3 bytes of coil status"; both are valid.
  const Bytes coils = withCrc(hx("01 01 03 00 00 10"));
  RtuFramer req(k9600, Role::Request), rsp(k9600, Role::Response), und(k9600, Role::Undetermined);
  CHECK_EQ(briefs(feedAt(req, coils, 0)), "ok/request@0+8");
  CHECK_EQ(briefs(feedAt(rsp, coils, 0)), "ok/response@0+8");
  const Frame f = only(feedAt(und, coils, 0));
  CHECK_EQ(briefs({f}), "ok/undetermined@0+8");
  CHECK_EQ(f.reason, "请求/响应未判定");
  CHECK_EQ(summarize(f),
           "单元 1 · 01 读线圈 · 请求/响应未判定 · 作请求：地址 768 数量 16；作响应：字节数 3：00 00 10");
  // With 03 an odd byte count is no valid response, so the request reading wins under every hint.
  for (Role hint : {Role::Request, Role::Response, Role::Undetermined}) {
    RtuFramer fr(k9600, hint);
    CHECK_EQ(briefs(feedAt(fr, withCrc(hx("01 03 03 00 00 10")), 0)), "ok/request@0+8");
  }
}

EDT_TEST(rtu_reset_and_stream_offsets) {
  RtuFramer fr(k9600, Role::Request);
  CHECK_EQ(feedAt(fr, hx("01 03 04"), 0).size(), 0u);
  CHECK_EQ(fr.buffered(), 3u);
  fr.reset();
  CHECK_EQ(fr.buffered(), 0u);
  CHECK_EQ(fr.streamOffset(), 3u);
  CHECK_EQ(pollAt(fr, 1000000).size(), 0u);
  const Frame f = only(feedAt(fr, kRtuRequest, 10));
  CHECK_EQ(briefs({f}), "ok/request@3+8");
  CHECK_EQ(f.firstUs, 10);
  CHECK_EQ(fr.streamOffset(), 11u);
}

EDT_TEST(rtu_flush_emits_everything) {
  RtuFramer fr(k9600, Role::Response);
  feedAt(fr, hx("01 03 04 00"), 0);
  Frame f = only(flushAt(fr, 1));
  CHECK_EQ(briefs({f}), "stale/undetermined@0+4");
  CHECK_EQ(f.reason, "帧不完整：已收 4 字节，应为 8 或 9 字节");
  feedAt(fr, hx("01 03"), 2);
  f = only(flushAt(fr, 3));
  CHECK_EQ(f.reason, "帧不完整：已收 2 字节");
  CHECK_EQ(flushAt(fr, 4).size(), 0u);
  CHECK_EQ(briefs(feedAt(fr, cat(kRtuResponse, hx("01")), 5)), "ok/response@6+9");
  CHECK_EQ(briefs(flushAt(fr, 6)), "stale/undetermined@15+1");
}

EDT_TEST(rtu_new_bytes_after_a_partial_frame) {
  RtuFramer fr(k9600, Role::Response);
  feedAt(fr, hx("01 03 04 00 0A"), 0);
  // Past staleUs the old bytes go out first as Stale.
  CHECK_EQ(briefs(feedAt(fr, kRtuResponse, 200000)), "stale/undetermined@0+5 ok/response@5+9");
  // Before staleUs a complete frame behind them splits them off as Unparsed.
  feedAt(fr, hx("01 03 04 00 0A"), 300000);
  CHECK_EQ(briefs(feedAt(fr, kRtuRequest, 305000)), "unparsed/undetermined@14+5 ok/request@19+8");
  // A zero-length feed is a poll.
  feedAt(fr, hx("01 03 04"), 400000);
  CHECK_EQ(briefs(feedAt(fr, Bytes{}, 500000)), "stale/undetermined@27+3");
}

// ------------------------------------------------------------- MBAP framer ----

EDT_TEST(mbap_golden_frames) {
  MbapFramer srv(Role::Request);
  Frame f = only(feedAt(srv, kTcpRequest, 1000));
  CHECK_EQ(briefs({f}), "ok/request@0+12");
  CHECK_EQ(f.transport, Transport::Tcp);
  CHECK_EQ(f.transactionId, 1);
  CHECK_EQ(f.unitId, 1);
  CHECK_EQ(f.functionCode, 3);
  CHECK_EQ(f.pdu, hx("03 00 00 00 02"));
  CHECK_EQ(f.bytes, kTcpRequest);
  CHECK_EQ(f.firstUs, 1000);
  CHECK(f.reason.empty());
  CHECK_EQ(summarize(f), "事务 1 · 单元 1 · 03 读保持寄存器 · 请求 · 地址 0 数量 2");
  MbapFramer cli(Role::Response);
  f = only(feedAt(cli, kTcpResponse, 2000));
  CHECK_EQ(briefs({f}), "ok/response@0+13");
  CHECK_EQ(f.pdu, hx("03 04 00 0A 00 14"));
  CHECK_EQ(summarize(f), "事务 1 · 单元 1 · 03 读保持寄存器 · 响应 · 2 个寄存器：10, 20");
  CHECK_EQ(cli.buffered(), 0u);
  CHECK_EQ(cli.streamOffset(), 13u);
}

EDT_TEST(mbap_splits_and_back_to_back_frames) {
  for (size_t k = 1; k < kTcpResponse.size(); ++k) {
    MbapFramer fr(Role::Undetermined);
    CHECK_EQ(feedAt(fr, slice(kTcpResponse, 0, k), 10).size(), 0u);
    const Frame f = only(feedAt(fr, slice(kTcpResponse, k, kTcpResponse.size()), 20));
    CHECK_EQ(briefs({f}), "ok/response@0+13");
    CHECK_EQ(f.firstUs, 10);
    CHECK_EQ(f.lastUs, 20);
  }
  MbapFramer fr(Role::Undetermined);
  CHECK_EQ(briefs(feedAt(fr, cat(cat(kTcpRequest, kTcpResponse), kTcpRequest), 0)),
           "ok/request@0+12 ok/response@12+13 ok/request@25+12");
}

EDT_TEST(mbap_invalid_header_bytes) {
  MbapFramer fr(Role::Response);
  const Frames out = feedAt(fr, cat(hx("FF FF"), kTcpResponse), 0);
  CHECK_EQ(briefs(out), "malformed/undetermined@0+2 ok/response@2+13");
  CHECK_EQ(out[0].reason, "无效的 MBAP 头");
  CHECK(out[0].pdu.empty());
  CHECK_EQ(summarize(out[0]), "格式错误 · 2 字节 · 无效的 MBAP 头");
  // LEN = 1 is no valid header: the position slides until the next frame starts.
  CHECK_EQ(briefs(feedAt(fr, cat(hx("00 01 00 00 00 01 01"), kTcpResponse), 10)),
           "malformed/undetermined@15+7 ok/response@22+13");
  // Slid bytes without a following frame go out at poll().
  CHECK_EQ(feedAt(fr, hx("FF FF FF FF FF"), 20).size(), 0u);
  CHECK_EQ(fr.buffered(), 5u);
  CHECK_EQ(briefs(pollAt(fr, 21)), "malformed/undetermined@35+2");
  CHECK_EQ(fr.buffered(), 3u);
}

EDT_TEST(mbap_partial_frame_goes_stale) {
  MbapFramer fr(Role::Request);
  CHECK_EQ(feedAt(fr, slice(kTcpRequest, 0, 8), 0).size(), 0u);
  CHECK_EQ(pollAt(fr, 999999).size(), 0u);
  const Frame f = only(pollAt(fr, 1000000));
  CHECK_EQ(briefs({f}), "stale/undetermined@0+8");
  CHECK_EQ(f.reason, "帧不完整：已收 8 字节，应为 12 字节");
  CHECK_EQ(summarize(f), "残帧超时 · 8 字节 · 帧不完整：已收 8 字节，应为 12 字节");
  MbapFramer quick(Role::Request, 5000);
  feedAt(quick, slice(kTcpRequest, 0, 3), 0);
  CHECK_EQ(pollAt(quick, 4999).size(), 0u);
  CHECK_EQ(only(pollAt(quick, 5000)).reason, "帧不完整：已收 3 字节");
  // New bytes after the stale time push the old partial frame out first.
  feedAt(quick, slice(kTcpRequest, 0, 8), 10000);
  CHECK_EQ(briefs(feedAt(quick, kTcpRequest, 15000)), "stale/undetermined@3+8 ok/request@11+12");
}

EDT_TEST(mbap_junk_is_bounded) {
  MbapFramer fr(Role::Request);
  CHECK_EQ(briefs(feedAt(fr, Bytes(300, 0xFF), 0)), "malformed/undetermined@0+260");
  CHECK_EQ(fr.buffered(), 40u);
  CHECK_EQ(briefs(pollAt(fr, 1)), "malformed/undetermined@260+37");
  CHECK_EQ(fr.buffered(), 3u);
  CHECK_EQ(briefs(pollAt(fr, 1000000)), "stale/undetermined@297+3");
  CHECK_EQ(fr.buffered(), 0u);
}

EDT_TEST(mbap_flush_and_reset) {
  MbapFramer fr(Role::Request);
  CHECK_EQ(feedAt(fr, hx("FF FF 00 01 00 00 00 06 01"), 0).size(), 0u);
  const Frames out = flushAt(fr, 1);
  CHECK_EQ(briefs(out), "malformed/undetermined@0+2 stale/undetermined@2+7");
  CHECK_EQ(out[1].reason, "帧不完整：已收 7 字节，应为 12 字节");
  CHECK_EQ(flushAt(fr, 2).size(), 0u);
  feedAt(fr, slice(kTcpRequest, 0, 5), 3);
  fr.reset();
  CHECK_EQ(fr.buffered(), 0u);
  CHECK_EQ(fr.streamOffset(), 14u);
  CHECK_EQ(briefs(feedAt(fr, kTcpRequest, 4)), "ok/request@14+12");
}

EDT_TEST(mbap_frame_classification) {
  MbapFramer fr(Role::Response);
  Frame f = only(feedAt(fr, hx("00 05 00 00 00 04 01 03 00 00"), 0));
  CHECK_EQ(briefs({f}), "malformed/undetermined@0+10");
  CHECK_EQ(f.reason, "PDU 长度 3 字节不符合功能码 03 的请求或应答格式");
  CHECK_EQ(f.transactionId, 5);
  CHECK_EQ(f.unitId, 1);
  CHECK_EQ(f.pdu, hx("03 00 00"));
  CHECK_EQ(summarize(f),
           "事务 5 · 单元 1 · 03 读保持寄存器 · 格式错误：PDU 长度 3 字节不符合功能码 03 的请求或应答格式");
  f = only(feedAt(fr, hx("00 02 00 00 00 03 01 41 00"), 0));
  CHECK_EQ(briefs({f}), "ok/undetermined@10+9");
  CHECK_EQ(f.reason, "功能码 41 不受支持，请求/响应未判定");
  f = only(feedAt(fr, hx("00 03 00 00 00 03 01 83 02"), 0));
  CHECK_EQ(briefs({f}), "ok/response@19+9");
  CHECK_EQ(summarize(f), "事务 3 · 单元 1 · 83 读保持寄存器 · 异常响应 · 02 非法数据地址");
  f = only(feedAt(fr, hx("00 03 00 00 00 03 01 83 00"), 0));
  CHECK_EQ(briefs({f}), "malformed/response@28+9");
  CHECK_EQ(f.reason, "异常码为 0");
  f = only(feedAt(fr, hx("00 03 00 00 00 04 01 83 02 00"), 0));
  CHECK_EQ(briefs({f}), "malformed/undetermined@37+10");
  CHECK_EQ(f.reason, "PDU 长度 3 字节不符合异常应答格式（应为 2 字节）");
}

EDT_TEST(mbap_roles_from_pdu_shape) {
  const auto one = [](Role hint, const char* adu) {
    MbapFramer fr(hint);
    const Frames out = feedAt(fr, hx(adu), 0);
    return out.size() == 1 ? str(toString(out[0].status)) + "/" + toString(out[0].role) : std::string("?");
  };
  // 05/06 requests and responses have the same shape: the hint decides.
  CHECK_EQ(one(Role::Request, "00 01 00 00 00 06 01 05 00 AC FF 00"), "ok/request");
  CHECK_EQ(one(Role::Response, "00 01 00 00 00 06 01 05 00 AC FF 00"), "ok/response");
  CHECK_EQ(one(Role::Undetermined, "00 01 00 00 00 06 01 06 00 01 00 03"), "ok/undetermined");
  // 01 with byte count 3 fits both shapes; 03 with byte count 3 is only a valid request.
  CHECK_EQ(one(Role::Response, "00 01 00 00 00 06 01 01 03 00 00 10"), "ok/response");
  CHECK_EQ(one(Role::Undetermined, "00 01 00 00 00 06 01 01 03 00 00 10"), "ok/undetermined");
  CHECK_EQ(one(Role::Response, "00 01 00 00 00 06 01 03 03 00 0A 00"), "ok/request");
  // Structure errors keep the role of the only shape that fits the length.
  CHECK_EQ(one(Role::Request, "00 01 00 00 00 03 01 03 00"), "malformed/response");
  CHECK_EQ(one(Role::Response, "00 01 00 00 00 08 01 0F 00 13 00 0A 01 CD"), "malformed/request");
  CHECK_EQ(one(Role::Request, "00 01 00 00 00 06 01 0F 00 13 00 0A"), "ok/response");
  CHECK_EQ(one(Role::Response, "00 01 00 00 00 0B 01 10 00 01 00 02 04 00 0A 01 02"), "ok/request");
}

// ----------------------------------------------------------------- display ----

EDT_TEST(summarize_readings) {
  RtuFramer fr(k9600, Role::Response);
  const Frame rsp = only(feedAt(fr, kRtuResponse, 0));
  CHECK_EQ(summarize(rsp), "单元 1 · 03 读保持寄存器 · 响应 · 2 个寄存器：10, 20");
  CHECK_EQ(summarize(pduFrame(Transport::Rtu, Role::Request, hx("03 00 00 00 02"))),
           "单元 1 · 03 读保持寄存器 · 请求 · 地址 0 数量 2");
  CHECK_EQ(summarize(pduFrame(Transport::Rtu, Role::Response, hx("83 02"))),
           "单元 1 · 83 读保持寄存器 · 异常响应 · 02 非法数据地址");
  CHECK_EQ(summarize(pduFrame(Transport::Rtu, Role::Request, hx("05 00 AC 00 00"))),
           "单元 1 · 05 写单个线圈 · 请求 · 地址 172 值 0000（OFF）");
  CHECK_EQ(summarize(pduFrame(Transport::Rtu, Role::Response, hx("06 00 01 00 03"))),
           "单元 1 · 06 写单个寄存器 · 响应 · 地址 1 值 3");
  CHECK_EQ(summarize(pduFrame(Transport::Rtu, Role::Request, hx("0F 00 13 00 0A 02 CD 01"))),
           "单元 1 · 0F 写多个线圈 · 请求 · 地址 19 数量 10：CD 01");
  CHECK_EQ(summarize(pduFrame(Transport::Rtu, Role::Request, hx("10 00 01 00 02 04 00 0A 01 02"))),
           "单元 1 · 10 写多个寄存器 · 请求 · 地址 1 数量 2：10, 258");
  CHECK_EQ(summarize(pduFrame(Transport::Rtu, Role::Response, hx("0F 00 13 00 0A"))),
           "单元 1 · 0F 写多个线圈 · 响应 · 地址 19 数量 10");
  CHECK_EQ(summarize(pduFrame(Transport::Rtu, Role::Response, hx("01 02 CD 01"))),
           "单元 1 · 01 读线圈 · 响应 · 字节数 2：CD 01");
  // No reading fits the role: only the data size.
  CHECK_EQ(summarize(pduFrame(Transport::Rtu, Role::Request, hx("03 00 00"))),
           "单元 1 · 03 读保持寄存器 · 请求 · 数据 2 字节");
}

EDT_TEST(summarize_long_lists) {
  Bytes regs = hx("03 22");  // 17 registers
  Bytes coils = hx("01 11");  // 17 bytes of coil status
  for (int i = 0; i < 17; ++i) {
    regs.push_back(0);
    regs.push_back(static_cast<uint8_t>(i));
    coils.push_back(static_cast<uint8_t>(i));
  }
  CHECK_EQ(summarize(pduFrame(Transport::Rtu, Role::Response, regs)),
           "单元 1 · 03 读保持寄存器 · 响应 · 17 个寄存器：0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, …");
  CHECK_EQ(summarize(pduFrame(Transport::Rtu, Role::Response, coils)),
           "单元 1 · 01 读线圈 · 响应 · 字节数 17：00 01 02 03 04 05 06 07 08 09 0A 0B 0C 0D 0E 0F …");
}

EDT_TEST(decode_fields) {
  FrameFields d = decodeFields(pduFrame(Transport::Rtu, Role::Response, hx("03 04 00 0A 00 14")));
  CHECK_EQ(d.byteCount, 4);
  CHECK_EQ(d.registers, u16s({10, 20}));
  CHECK(!d.address && !d.quantity && !d.value && !d.exception);
  d = decodeFields(pduFrame(Transport::Rtu, Role::Request, hx("03 00 00 00 02")));
  CHECK_EQ(d.address, 0);
  CHECK_EQ(d.quantity, 2);
  CHECK(!d.byteCount);
  CHECK(d.registers.empty());
  // Undetermined: whatever either shape gives.
  d = decodeFields(pduFrame(Transport::Rtu, Role::Undetermined, hx("01 03 00 00 10")));
  CHECK_EQ(d.address, 768);
  CHECK_EQ(d.quantity, 16);
  CHECK_EQ(d.byteCount, 3);
  CHECK_EQ(d.packedBits, hx("00 00 10"));
  d = decodeFields(pduFrame(Transport::Tcp, Role::Response, hx("83 02")));
  CHECK(d.exception);
  CHECK_EQ(d.exceptionCode, 2);
  d = decodeFields(pduFrame(Transport::Rtu, Role::Request, hx("05 00 AC FF 00")));
  CHECK_EQ(d.address, 172);
  CHECK_EQ(d.value, 0xFF00);
  d = decodeFields(pduFrame(Transport::Rtu, Role::Request, hx("0F 00 13 00 0A 02 CD 01")));
  CHECK_EQ(d.address, 19);
  CHECK_EQ(d.quantity, 10);
  CHECK_EQ(d.byteCount, 2);
  CHECK_EQ(d.packedBits, hx("CD 01"));
  d = decodeFields(pduFrame(Transport::Rtu, Role::Request, hx("10 00 01 00 02 04 00 0A 01 02")));
  CHECK_EQ(d.registers, u16s({10, 258}));
  d = decodeFields(pduFrame(Transport::Rtu, Role::Response, hx("10 00 01 00 02")));
  CHECK_EQ(d.address, 1);
  CHECK_EQ(d.quantity, 2);
  CHECK(!d.byteCount);
  d = decodeFields(pduFrame(Transport::Rtu, Role::Response, hx("01 02 CD 01")));
  CHECK_EQ(d.packedBits, hx("CD 01"));
  d = decodeFields(pduFrame(Transport::Rtu, Role::Response, Bytes{}));
  CHECK(!d.exception && !d.address && !d.byteCount && d.registers.empty() && d.packedBits.empty());
}

EDT_TEST_MAIN()
