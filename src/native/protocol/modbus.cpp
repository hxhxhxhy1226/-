// Modbus RTU/TCP codec and stream framers (docs/ARCHITECTURE.md #modbus-wire).
#include "protocol/modbus.h"

#include <algorithm>
#include <cmath>
#include <iterator>
#include <utility>

namespace edt::modbus {

namespace {

using ChunkTimes = std::deque<std::pair<uint64_t, int64_t>>;
constexpr size_t kNpos = static_cast<size_t>(-1);
constexpr size_t kListLimit = 16;

uint16_t be16(const uint8_t* p) { return static_cast<uint16_t>((p[0] << 8) | p[1]); }

void putBe16(std::vector<uint8_t>& v, uint16_t x) {
  v.push_back(static_cast<uint8_t>(x >> 8));
  v.push_back(static_cast<uint8_t>(x & 0xFF));
}

std::string hex2(unsigned b) {
  static const char kDigits[] = "0123456789ABCDEF";
  return std::string{kDigits[(b >> 4) & 0xF], kDigits[b & 0xF]};
}
std::string hex4(unsigned v) { return hex2((v >> 8) & 0xFF) + hex2(v & 0xFF); }
std::string num(uint64_t v) { return std::to_string(v); }

struct CrcTable {
  uint16_t v[256];
  constexpr CrcTable() : v() {
    for (unsigned i = 0; i < 256; ++i) {
      unsigned c = i;
      for (int k = 0; k < 8; ++k) c = (c & 1u) ? ((c >> 1) ^ 0xA001u) : (c >> 1);
      v[i] = static_cast<uint16_t>(c);
    }
  }
};
constexpr CrcTable kCrcTable{};

size_t maxQuantity(uint8_t fc) {
  switch (fc) {
    case kReadCoils: case kReadDiscreteInputs: return 2000;
    case kReadHoldingRegisters: case kReadInputRegisters: return 125;
    case kWriteMultipleCoils: return 1968;
    case kWriteMultipleRegisters: return 123;
    default: return 0;
  }
}

// The n bytes at p end with their CRC (low byte first).
bool crcOk(const uint8_t* p, size_t n) {
  if (n < 4) return false;
  const uint16_t c = crc16(p, n - 2);
  return p[n - 2] == (c & 0xFF) && p[n - 1] == (c >> 8);
}

std::string hexList(const uint8_t* p, size_t n) {
  std::string s;
  const size_t shown = std::min(n, kListLimit);
  for (size_t i = 0; i < shown; ++i) {
    if (i) s += ' ';
    s += hex2(p[i]);
  }
  if (n > shown) s += " …";
  return s;
}

std::string registerList(const std::vector<uint16_t>& r) {
  std::string s;
  const size_t shown = std::min(r.size(), kListLimit);
  for (size_t i = 0; i < shown; ++i) {
    if (i) s += ", ";
    s += num(r[i]);
  }
  if (r.size() > shown) s += ", …";
  return s;
}

// Structural rules for a PDU (FC + data) whose length already fits the shape.
// Returns "" when the reading is valid.
std::string pduStructureError(const uint8_t* p, size_t n, bool requestShape) {
  const uint8_t fc = p[0];
  if (fc & 0x80) return (n >= 2 && p[1] == 0) ? "异常码为 0" : "";
  // 05 uses the same value on requests and echoed responses; a valid CRC/MBAP
  // length alone does not make any other 16-bit value a legal coil write.
  if (fc == kWriteSingleCoil && n == 5) {
    const uint16_t value = be16(p + 3);
    if (value != 0xFF00 && value != 0x0000)
      return "写单个线圈的值只能是 FF00（ON）或 0000（OFF）";
  }
  if (!requestShape) {
    if (n < 2) return {};
    const size_t bc = p[1];
    if (fc == kReadHoldingRegisters || fc == kReadInputRegisters) {
      if (bc == 0) return "读寄存器应答的字节数为 0";
      if (bc % 2) return "读寄存器应答的字节数 " + num(bc) + " 不是偶数";
    } else if ((fc == kReadCoils || fc == kReadDiscreteInputs) && bc == 0) {
      return "读线圈/离散输入应答的字节数为 0";
    }
    return {};
  }
  if ((fc == kWriteMultipleCoils || fc == kWriteMultipleRegisters) && n >= 6) {
    const size_t q = be16(p + 3);
    const size_t bc = p[5];
    const size_t want = fc == kWriteMultipleCoils ? (q + 7) / 8 : 2 * q;
    if (bc != want) return "字节数 " + num(bc) + " 与数量 " + num(q) + " 不符（应为 " + num(want) + "）";
  }
  return {};
}

}  // namespace

const char* toString(Transport t) { return t == Transport::Tcp ? "tcp" : "rtu"; }

bool isSupportedFunction(uint8_t fc) {
  switch (fc) {
    case kReadCoils: case kReadDiscreteInputs: case kReadHoldingRegisters:
    case kReadInputRegisters: case kWriteSingleCoil: case kWriteSingleRegister:
    case kWriteMultipleCoils: case kWriteMultipleRegisters:
      return true;
    default:
      return false;
  }
}

bool isWriteFunction(uint8_t fc) {
  return fc == kWriteSingleCoil || fc == kWriteSingleRegister || fc == kWriteMultipleCoils ||
         fc == kWriteMultipleRegisters;
}

const char* functionName(uint8_t fc) {
  switch (fc) {
    case kReadCoils: return "读线圈";
    case kReadDiscreteInputs: return "读离散输入";
    case kReadHoldingRegisters: return "读保持寄存器";
    case kReadInputRegisters: return "读输入寄存器";
    case kWriteSingleCoil: return "写单个线圈";
    case kWriteSingleRegister: return "写单个寄存器";
    case kWriteMultipleCoils: return "写多个线圈";
    case kWriteMultipleRegisters: return "写多个寄存器";
    default: return "未知功能码";
  }
}

const char* exceptionName(uint8_t code) {
  switch (code) {
    case 0x01: return "非法功能";
    case 0x02: return "非法数据地址";
    case 0x03: return "非法数据值";
    case 0x04: return "从站设备故障";
    case 0x05: return "确认";
    case 0x06: return "从站设备忙";
    case 0x08: return "存储奇偶性差错";
    case 0x0A: return "不可用网关路径";
    case 0x0B: return "网关目标设备响应失败";
    default: return "未知异常";
  }
}

std::optional<FieldError> validateRequest(const Request& req, Transport transport) {
  if (transport == Transport::Rtu) {
    if (req.unitId == 0) return FieldError{"unitId", "站号 0 是广播地址，首版不支持广播"};
    if (req.unitId > 247) return FieldError{"unitId", "RTU 站号应为 1–247（248–255 为保留地址）"};
  }
  const uint8_t fc = req.functionCode;
  if (!isSupportedFunction(fc))
    return FieldError{"functionCode", "不支持的功能码 " + num(fc) + "（0x" + hex2(fc) + "）"};
  const size_t quantity = req.quantity;
  size_t span = 1;
  if (fc == kWriteSingleCoil) {
    if (req.value != 0xFF00 && req.value != 0x0000)
      return FieldError{"value", "写单个线圈的值只能是 FF00（ON）或 0000（OFF）"};
  } else if (fc == kWriteMultipleCoils || fc == kWriteMultipleRegisters) {
    const size_t count = fc == kWriteMultipleCoils ? req.coils.size() : req.registers.size();
    const size_t max = maxQuantity(fc);
    if (count < 1 || count > max)
      return FieldError{"values", "写入值应为 1–" + num(max) + " 项，实际 " + num(count) + " 项"};
    if (quantity != count) return FieldError{"quantity", "数量应等于写入值的个数 " + num(count)};
    span = count;
  } else if (fc != kWriteSingleRegister) {
    const size_t max = maxQuantity(fc);
    if (quantity < 1 || quantity > max) return FieldError{"quantity", "数量应为 1–" + num(max)};
    span = quantity;
  }
  if (size_t{req.address} + span > 65536) return FieldError{"address", "起始地址加数量不能超过 65536"};
  return std::nullopt;
}

uint16_t crc16(const uint8_t* data, size_t len) {
  uint16_t crc = 0xFFFF;
  for (size_t i = 0; i < len; ++i)
    crc = static_cast<uint16_t>((crc >> 8) ^ kCrcTable.v[(crc ^ data[i]) & 0xFF]);
  return crc;
}

std::vector<uint8_t> buildPdu(const Request& req) {
  std::vector<uint8_t> pdu{req.functionCode};
  putBe16(pdu, req.address);
  switch (req.functionCode) {
    case kWriteSingleCoil:
    case kWriteSingleRegister:
      putBe16(pdu, req.value);
      break;
    case kWriteMultipleCoils: {
      const size_t n = req.coils.size();
      putBe16(pdu, static_cast<uint16_t>(n));
      pdu.push_back(static_cast<uint8_t>((n + 7) / 8));
      for (size_t i = 0; i < n; i += 8) {
        unsigned byte = 0;
        for (size_t k = 0; k < 8 && i + k < n; ++k)
          if (req.coils[i + k]) byte |= 1u << k;
        pdu.push_back(static_cast<uint8_t>(byte));
      }
      break;
    }
    case kWriteMultipleRegisters:
      putBe16(pdu, static_cast<uint16_t>(req.registers.size()));
      pdu.push_back(static_cast<uint8_t>(req.registers.size() * 2));
      for (uint16_t r : req.registers) putBe16(pdu, r);
      break;
    default:
      putBe16(pdu, req.quantity);
      break;
  }
  return pdu;
}

std::vector<uint8_t> buildRtuAdu(const Request& req) {
  std::vector<uint8_t> adu{req.unitId};
  const std::vector<uint8_t> pdu = buildPdu(req);
  adu.insert(adu.end(), pdu.begin(), pdu.end());
  const uint16_t c = crc16(adu.data(), adu.size());
  adu.push_back(static_cast<uint8_t>(c & 0xFF));
  adu.push_back(static_cast<uint8_t>(c >> 8));
  return adu;
}

std::vector<uint8_t> buildTcpAdu(const Request& req, uint16_t transactionId) {
  const std::vector<uint8_t> pdu = buildPdu(req);
  std::vector<uint8_t> adu;
  adu.reserve(7 + pdu.size());
  putBe16(adu, transactionId);
  putBe16(adu, 0);
  putBe16(adu, static_cast<uint16_t>(1 + pdu.size()));
  adu.push_back(req.unitId);
  adu.insert(adu.end(), pdu.begin(), pdu.end());
  return adu;
}

std::optional<Request> parseRequestPdu(uint8_t unitId, const uint8_t* pdu, size_t len) {
  if (len < 5 || !isSupportedFunction(pdu[0])) return std::nullopt;
  Request r;
  r.unitId = unitId;
  r.functionCode = pdu[0];
  r.address = be16(pdu + 1);
  const uint16_t word = be16(pdu + 3);
  switch (pdu[0]) {
    case kWriteSingleCoil:
      if (len != 5 || (word != 0xFF00 && word != 0x0000)) return std::nullopt;
      r.value = word;
      return r;
    case kWriteSingleRegister:
      if (len != 5) return std::nullopt;
      r.value = word;
      return r;
    case kWriteMultipleCoils:
    case kWriteMultipleRegisters: {
      if (len < 6) return std::nullopt;
      const size_t q = word;
      const size_t bc = pdu[5];
      const bool coils = pdu[0] == kWriteMultipleCoils;
      if (bc != (coils ? (q + 7) / 8 : 2 * q) || len != 6 + bc) return std::nullopt;
      r.quantity = word;
      if (coils) {
        r.coils.resize(q);
        for (size_t i = 0; i < q; ++i) r.coils[i] = (pdu[6 + i / 8] >> (i % 8)) & 1u;
      } else {
        r.registers.resize(q);
        for (size_t i = 0; i < q; ++i) r.registers[i] = be16(pdu + 6 + 2 * i);
      }
      return r;
    }
    default:
      if (len != 5) return std::nullopt;
      r.quantity = word;
      return r;
  }
}

namespace {
std::string lengthReason(size_t want, size_t got) {
  return "PDU 长度不符：应为 " + num(want) + " 字节，实际 " + num(got) + " 字节";
}
}  // namespace

ResponseCheck checkResponse(const Request& req, const uint8_t* pdu, size_t len) {
  ResponseCheck c;
  const uint8_t fc = req.functionCode;
  if (len == 0) { c.mismatchReason = "应答为空"; return c; }
  if (!isSupportedFunction(fc)) { c.mismatchReason = "请求的功能码不受支持"; return c; }
  if (pdu[0] == (fc | 0x80)) {
    if (len != 2) c.mismatchReason = "异常应答长度不符：应为 2 字节，实际 " + num(len) + " 字节";
    else if (pdu[1] == 0) c.mismatchReason = "异常码为 0";
    else { c.matched = true; c.exception = true; c.exceptionCode = pdu[1]; }
    return c;
  }
  if (pdu[0] != fc) {
    c.mismatchReason = "功能码不符：应为 " + hex2(fc) + "，实际 " + hex2(pdu[0]);
    return c;
  }
  if (!isWriteFunction(fc)) {
    const size_t q = req.quantity;
    const bool bits = fc == kReadCoils || fc == kReadDiscreteInputs;
    const size_t want = bits ? (q + 7) / 8 : 2 * q;
    if (len < 2) { c.mismatchReason = lengthReason(2 + want, len); return c; }
    const size_t bc = pdu[1];
    if (bc != want) { c.mismatchReason = "字节数不符：应为 " + num(want) + "，实际 " + num(bc); return c; }
    if (len != 2 + want) { c.mismatchReason = lengthReason(2 + want, len); return c; }
    if (bits) {
      c.bits.resize(q);
      for (size_t i = 0; i < q; ++i) c.bits[i] = (pdu[2 + i / 8] >> (i % 8)) & 1u;
    } else {
      c.registers.resize(q);
      for (size_t i = 0; i < q; ++i) c.registers[i] = be16(pdu + 2 + 2 * i);
    }
    c.matched = true;
    return c;
  }
  if (len != 5) { c.mismatchReason = lengthReason(5, len); return c; }
  const uint16_t addr = be16(pdu + 1);
  const uint16_t val = be16(pdu + 3);
  if (addr != req.address) {
    c.mismatchReason = "回显地址不符：应为 " + num(req.address) + "，实际 " + num(addr);
    return c;
  }
  if (fc == kWriteSingleCoil || fc == kWriteSingleRegister) {
    if (val != req.value) {
      c.mismatchReason = fc == kWriteSingleCoil ? "回显值不符：应为 " + hex4(req.value) + "，实际 " + hex4(val)
                                                : "回显值不符：应为 " + num(req.value) + "，实际 " + num(val);
      return c;
    }
  } else {
    const size_t want = fc == kWriteMultipleCoils ? req.coils.size() : req.registers.size();
    if (size_t{val} != want) { c.mismatchReason = "回显数量不符：应为 " + num(want) + "，实际 " + num(val); return c; }
  }
  c.echoAddress = addr;
  c.echoValue = val;
  c.matched = true;
  return c;
}

FrameFields decodeFields(const Frame& f) {
  FrameFields d;
  const size_t n = f.pdu.size();
  if (n == 0) return d;
  const uint8_t* p = f.pdu.data();
  const uint8_t fc = p[0];
  if (fc & 0x80) {
    d.exception = true;
    if (n >= 2) d.exceptionCode = p[1];
    return d;
  }
  const bool asRequest = f.role != Role::Response;
  const bool asResponse = f.role != Role::Request;
  switch (fc) {
    case kReadCoils: case kReadDiscreteInputs: case kReadHoldingRegisters: case kReadInputRegisters:
      if (asRequest && n == 5) { d.address = be16(p + 1); d.quantity = be16(p + 3); }
      if (asResponse && n >= 2 && n == 2 + size_t{p[1]}) {
        const size_t bc = p[1];
        d.byteCount = p[1];
        if (fc <= kReadDiscreteInputs) d.packedBits.assign(p + 2, p + n);
        else for (size_t i = 0; i + 1 < bc; i += 2) d.registers.push_back(be16(p + 2 + i));
      }
      break;
    case kWriteSingleCoil: case kWriteSingleRegister:
      if (n == 5) { d.address = be16(p + 1); d.value = be16(p + 3); }
      break;
    case kWriteMultipleCoils: case kWriteMultipleRegisters:
      if (asRequest && n >= 6 && n == 6 + size_t{p[5]}) {
        const size_t bc = p[5];
        d.address = be16(p + 1); d.quantity = be16(p + 3); d.byteCount = p[5];
        if (fc == kWriteMultipleCoils) d.packedBits.assign(p + 6, p + n);
        else for (size_t i = 0; i + 1 < bc; i += 2) d.registers.push_back(be16(p + 6 + i));
      }
      if (asResponse && n == 5) { d.address = be16(p + 1); d.quantity = be16(p + 3); }
      break;
    default:
      break;
  }
  return d;
}

namespace {

const char* roleWord(Role r) {
  switch (r) {
    case Role::Request: return "请求";
    case Role::Response: return "响应";
    default: return "请求/响应未判定";
  }
}

std::string registerText(const uint8_t* p, size_t bc) {
  std::vector<uint16_t> regs;
  for (size_t i = 0; i + 1 < bc; i += 2) regs.push_back(be16(p + i));
  return registerList(regs);
}

// One reading of a non-empty PDU of a supported FC; "" if the shape does not fit.
std::string readingText(const std::vector<uint8_t>& pdu, bool request) {
  const size_t n = pdu.size();
  const uint8_t* p = pdu.data();
  const uint8_t fc = p[0];
  const auto addrQty = [&] { return "地址 " + num(be16(p + 1)) + " 数量 " + num(be16(p + 3)); };
  switch (fc) {
    case kReadCoils: case kReadDiscreteInputs: case kReadHoldingRegisters: case kReadInputRegisters: {
      if (request) return n == 5 ? addrQty() : std::string();
      const size_t bc = n >= 2 ? p[1] : 0;
      if (n < 2 || n != 2 + bc) return {};
      if (fc <= kReadDiscreteInputs) return "字节数 " + num(bc) + "：" + hexList(p + 2, bc);
      return num(bc / 2) + " 个寄存器：" + registerText(p + 2, bc);
    }
    case kWriteSingleCoil: case kWriteSingleRegister: {
      if (n != 5) return {};
      const uint16_t v = be16(p + 3);
      const std::string head = "地址 " + num(be16(p + 1)) + " 值 ";
      if (fc == kWriteSingleRegister) return head + num(v);
      return head + hex4(v) + (v == 0xFF00 ? "（ON）" : v == 0 ? "（OFF）" : "");
    }
    case kWriteMultipleCoils: case kWriteMultipleRegisters: {
      if (!request) return n == 5 ? addrQty() : std::string();
      const size_t bc = n >= 6 ? p[5] : 0;
      if (n < 6 || n != 6 + bc) return {};
      if (fc == kWriteMultipleCoils) return addrQty() + "：" + hexList(p + 6, bc);
      return addrQty() + "：" + registerText(p + 6, bc);
    }
    default:
      return {};
  }
}

}  // namespace

std::string summarize(const Frame& f) {
  const auto headerless = [&](const char* what) {
    std::string s = std::string(what) + " · " + num(f.bytes.size()) + " 字节";
    if (!f.reason.empty()) s += " · " + f.reason;
    return s;
  };
  if (f.status == FrameStatus::Unparsed) return headerless("无法成帧");
  if (f.status == FrameStatus::Stale) return headerless("残帧超时");
  if (f.transport == Transport::Tcp && f.status == FrameStatus::Malformed && f.pdu.empty())
    return headerless("格式错误");

  std::string s;
  if (f.transport == Transport::Tcp) s = "事务 " + num(f.transactionId) + " · ";
  const uint8_t fc = f.functionCode;
  const uint8_t base = fc & 0x7F;
  s += "单元 " + num(f.unitId) + " · " + hex2(fc) + " " + functionName(base);
  if (f.status == FrameStatus::CrcError) return s + " · CRC 错误";
  if (f.status == FrameStatus::Malformed) return s + " · 格式错误：" + f.reason;
  if ((fc & 0x80) && isSupportedFunction(base) && f.pdu.size() == 2)
    return s + " · 异常响应 · " + hex2(f.pdu[1]) + " " + exceptionName(f.pdu[1]);

  s += " · ";
  s += roleWord(f.role);
  const std::string dataText = "数据 " + num(f.pdu.empty() ? 0 : f.pdu.size() - 1) + " 字节";
  if (!isSupportedFunction(base) || f.pdu.empty()) return s + " · " + dataText;
  const std::string asReq = readingText(f.pdu, true);
  const std::string asRsp = readingText(f.pdu, false);
  std::string text;
  if (f.role == Role::Request) {
    text = asReq;
  } else if (f.role == Role::Response) {
    text = asRsp;
  } else if (!asReq.empty() && !asRsp.empty() && asReq != asRsp) {
    text = "作请求：" + asReq + "；作响应：" + asRsp;
  } else {
    text = asReq.empty() ? asRsp : asReq;
  }
  return s + " · " + (text.empty() ? dataText : text);
}

RtuTiming rtuTiming(uint32_t baudRate, double bitsPerChar) {
  RtuTiming t{0, 750, 1750};
  if (baudRate == 0 || !(bitsPerChar > 0) || !std::isfinite(bitsPerChar)) return t;
  const auto us = [&](double chars) {
    return static_cast<int64_t>(std::llround(chars * bitsPerChar * 1e6 / baudRate));
  };
  t.charUs = us(1.0);
  if (baudRate <= 19200) {
    t.t15Us = us(1.5);
    t.t35Us = us(3.5);
  }
  return t;
}

const char* toString(Role r) {
  switch (r) {
    case Role::Request: return "request";
    case Role::Response: return "response";
    default: return "undetermined";
  }
}

const char* toString(FrameStatus s) {
  switch (s) {
    case FrameStatus::Ok: return "ok";
    case FrameStatus::Matched: return "matched";
    case FrameStatus::Unmatched: return "unmatched";
    case FrameStatus::Late: return "late";
    case FrameStatus::Duplicate: return "duplicate";
    case FrameStatus::Ambiguous: return "ambiguous";
    case FrameStatus::Observed: return "observed";
    case FrameStatus::CrcError: return "crc_error";
    case FrameStatus::Malformed: return "malformed";
    case FrameStatus::Unparsed: return "unparsed";
    case FrameStatus::Stale: return "stale";
  }
  return "ok";
}

bool isErrorStatus(FrameStatus s) {
  return s == FrameStatus::CrcError || s == FrameStatus::Malformed || s == FrameStatus::Unparsed ||
         s == FrameStatus::Stale;
}

namespace {

// Time passed to the feed() that delivered stream offset `off`.
int64_t chunkTimeAt(const ChunkTimes& chunks, uint64_t off) {
  const auto it = std::upper_bound(chunks.begin(), chunks.end(), off,
                                   [](uint64_t o, const std::pair<uint64_t, int64_t>& c) { return o < c.first; });
  if (it == chunks.begin()) return chunks.empty() ? 0 : chunks.front().second;
  return std::prev(it)->second;
}

// Drop chunk records that no buffered byte refers to any more.
void pruneChunks(ChunkTimes& chunks, uint64_t firstLive) {
  while (chunks.size() >= 2 && chunks[1].first <= firstLive) chunks.pop_front();
}

std::vector<uint8_t>::iterator at(std::vector<uint8_t>& v, size_t i) {
  return v.begin() + static_cast<std::ptrdiff_t>(i);
}

enum class Verdict { Frame, NeedMore, Dead };

struct RtuPick {
  size_t length = 0;
  FrameStatus status = FrameStatus::Ok;
  Role role = Role::Undetermined;
  std::string reason;
};

struct RtuAnalysis {
  Verdict verdict = Verdict::Dead;
  RtuPick pick;                     // Frame
  std::optional<RtuPick> fallback;  // NeedMore: complete Malformed reading held back
  std::vector<size_t> known;        // candidate lengths that are known
  std::vector<size_t> pending;      // incomplete candidates (kNpos = length not known yet)
};

struct RtuCandidate {
  size_t length;      // kNpos while the byte count is not received yet
  bool requestShape;  // shape used for the structural rules
  Role role;          // role if this reading wins
};

// Candidate readings at the start of `b` (see the RtuFramer comment in modbus.h).
RtuAnalysis analyzeRtu(const uint8_t* b, size_t avail, Role hint) {
  RtuAnalysis a;
  if (avail < 2) {
    a.verdict = Verdict::NeedMore;
    a.pending.push_back(kNpos);
    return a;
  }
  const uint8_t fc = b[1];
  std::vector<RtuCandidate> cands;
  if (fc & 0x80) {
    if (isSupportedFunction(fc & 0x7F)) cands.push_back({5, false, Role::Response});
  } else if (fc >= kReadCoils && fc <= kReadInputRegisters) {
    cands.push_back({8, true, Role::Request});
    cands.push_back({avail > 2 ? 5 + size_t{b[2]} : kNpos, false, Role::Response});
  } else if (fc == kWriteSingleCoil || fc == kWriteSingleRegister) {
    cands.push_back({8, true, hint});
  } else if (fc == kWriteMultipleCoils || fc == kWriteMultipleRegisters) {
    cands.push_back({avail > 6 ? 9 + size_t{b[6]} : kNpos, true, Role::Request});
    cands.push_back({8, false, Role::Response});
  }
  cands.erase(std::remove_if(cands.begin(), cands.end(),
                             [](const RtuCandidate& c) { return c.length != kNpos && c.length > kMaxRtuAdu; }),
              cands.end());
  if (hint == Role::Response) {
    std::stable_partition(cands.begin(), cands.end(), [](const RtuCandidate& c) { return !c.requestShape; });
  } else if (hint == Role::Request) {
    std::stable_partition(cands.begin(), cands.end(), [](const RtuCandidate& c) { return c.requestShape; });
  } else {
    std::stable_sort(cands.begin(), cands.end(),
                     [](const RtuCandidate& x, const RtuCandidate& y) { return x.length < y.length; });
  }

  std::vector<bool> valid(cands.size(), false);
  size_t win = kNpos, bad = kNpos;
  std::string badReason;
  for (size_t i = 0; i < cands.size(); ++i) {
    const RtuCandidate& c = cands[i];
    if (c.length != kNpos) a.known.push_back(c.length);
    if (c.length == kNpos || c.length > avail) {
      a.pending.push_back(c.length);
      continue;
    }
    if (!crcOk(b, c.length)) continue;
    std::string err = pduStructureError(b + 1, c.length - 3, c.requestShape);
    if (err.empty()) {
      valid[i] = true;
      if (win == kNpos) win = i;
    } else if (bad == kNpos) {
      bad = i;
      badReason = std::move(err);
    }
  }

  if (win != kNpos) {
    Role role = cands[win].role;
    for (size_t j = 0; j < cands.size(); ++j)
      if (j != win && valid[j] && cands[j].length == cands[win].length) role = hint;
    a.verdict = Verdict::Frame;
    a.pick = RtuPick{cands[win].length, FrameStatus::Ok, role,
                     role == Role::Undetermined ? "请求/响应未判定" : ""};
    return a;
  }
  if (bad != kNpos) {
    RtuPick p{cands[bad].length, FrameStatus::Malformed, cands[bad].role, std::move(badReason)};
    if (a.pending.empty()) {
      a.verdict = Verdict::Frame;
      a.pick = std::move(p);
    } else {
      a.verdict = Verdict::NeedMore;
      a.fallback = std::move(p);
    }
    return a;
  }
  a.verdict = a.pending.empty() ? Verdict::Dead : Verdict::NeedMore;
  return a;
}

std::string staleReason(size_t received, std::vector<size_t> pending) {
  std::string s = "帧不完整：已收 " + num(received) + " 字节";
  if (pending.empty() || std::find(pending.begin(), pending.end(), kNpos) != pending.end()) return s;
  std::sort(pending.begin(), pending.end());
  pending.erase(std::unique(pending.begin(), pending.end()), pending.end());
  s += "，应为 " + num(pending[0]);
  for (size_t i = 1; i < pending.size(); ++i) s += " 或 " + num(pending[i]);
  return s + " 字节";
}

// Works on the private state of one RtuFramer (references keep modbus.h unchanged).
struct RtuCore {
  const RtuTiming& timing;
  Role hint;
  std::vector<uint8_t>& buf;
  uint64_t& offset;
  ChunkTimes& chunks;
  std::vector<Frame>& out;

  RtuAnalysis analyzeAt(size_t i) const { return analyzeRtu(buf.data() + i, buf.size() - i, hint); }

  // First offset >= from where a complete CRC-valid frame starts.
  size_t nextFrame(size_t from) const {
    for (size_t i = from; i < buf.size(); ++i)
      if (analyzeAt(i).verdict == Verdict::Frame) return i;
    return kNpos;
  }

  // First offset >= from where a frame may still complete (at least 2 bytes, not Dead).
  size_t firstMaybe(size_t from) const {
    for (size_t i = from; i + 2 <= buf.size(); ++i)
      if (analyzeAt(i).verdict != Verdict::Dead) return i;
    return kNpos;
  }

  void emit(size_t n, FrameStatus status, Role role, std::string reason) {
    Frame f;
    f.transport = Transport::Rtu;
    f.bytes.assign(buf.begin(), at(buf, n));
    f.streamOffset = offset;
    f.firstUs = chunkTimeAt(chunks, offset);
    f.lastUs = chunkTimeAt(chunks, offset + n - 1);
    f.status = status;
    f.role = role;
    f.reason = std::move(reason);
    if (status != FrameStatus::Unparsed && status != FrameStatus::Stale && n >= 2) {
      f.unitId = buf[0];
      f.functionCode = buf[1];
    }
    if ((status == FrameStatus::Ok || status == FrameStatus::Malformed) && n >= 4)
      f.pdu.assign(at(buf, 1), at(buf, n - 2));
    buf.erase(buf.begin(), at(buf, n));
    offset += n;
    pruneChunks(chunks, offset);
    out.push_back(std::move(f));
  }

  void emitPick(const RtuPick& p) { emit(p.length, p.status, p.role, p.reason); }

  // Bytes before the next frame (or the whole buffer) that cannot form a frame.
  void emitSpan(size_t k) {
    const RtuAnalysis a = analyzeAt(0);
    const uint8_t* b = buf.data();
    if (std::find(a.known.begin(), a.known.end(), k) != a.known.end()) {
      const uint16_t c = crc16(b, k - 2);
      emit(k, FrameStatus::CrcError, Role::Undetermined,
           "CRC 校验失败：应为 " + hex2(c & 0xFF) + " " + hex2(c >> 8) + "，收到 " + hex2(b[k - 2]) + " " +
               hex2(b[k - 1]));
    } else if (crcOk(b, k)) {
      const uint8_t fc = b[1];
      if (!isSupportedFunction(fc & 0x7F))
        emit(k, FrameStatus::Ok, Role::Undetermined, "功能码 " + hex2(fc) + " 不受支持，请求/响应未判定");
      else
        emit(k, FrameStatus::Malformed, Role::Undetermined,
             "帧长 " + num(k) + " 字节不符合功能码 " + hex2(fc) + " 的帧格式");
    } else {
      emit(k, FrameStatus::Unparsed, Role::Undetermined, "无法识别为 Modbus RTU 帧");
    }
  }

  // Emit everything that is decided without waiting for silence.
  void extract() {
    while (!buf.empty()) {
      const RtuAnalysis a = analyzeAt(0);
      if (a.verdict == Verdict::Frame) {
        emitPick(a.pick);
        continue;
      }
      if (a.verdict == Verdict::NeedMore) return;
      const size_t k = nextFrame(1);
      if (k == kNpos) return;
      emitSpan(k);
    }
  }

  // Memory bound: more than 512 bytes without progress.
  void bound() {
    if (buf.size() <= 2 * kMaxRtuAdu) return;
    emit(buf.size() - kMaxRtuAdu, FrameStatus::Unparsed, Role::Undetermined, "缓冲超过 512 字节仍无法成帧");
    extract();
  }

  // Decisions that need silence: `silence` since the last byte, or `force` (flush).
  void settle(int64_t silence, bool force) {
    const int64_t staleUs = std::max<int64_t>(100000, 4 * timing.t35Us);
    while (!buf.empty()) {
      const RtuAnalysis a = analyzeAt(0);
      if (a.verdict == Verdict::Frame) {
        emitPick(a.pick);
        continue;
      }
      if (a.verdict == Verdict::NeedMore) {
        if (!force && silence < staleUs) return;
        if (a.fallback) {
          emitPick(*a.fallback);
          continue;
        }
        const size_t k = nextFrame(1);
        const size_t n = k == kNpos ? buf.size() : k;
        emit(n, FrameStatus::Stale, Role::Undetermined, staleReason(n, a.pending));
        continue;
      }
      size_t k = nextFrame(1);
      if (k == kNpos) {
        if (!force && silence < timing.t35Us) return;
        k = buf.size();
        if (!force && !crcOk(buf.data(), k)) {
          // Keep a trailing prefix that may still complete; skip the longest candidate at 0.
          size_t from = 1;
          for (size_t len : a.known) from = std::max(from, len);
          k = firstMaybe(from);
          if (k == kNpos) k = buf.size();
        }
      }
      emitSpan(k);
    }
  }
};

}  // namespace

RtuFramer::RtuFramer(RtuTiming timing, Role hint) : timing_(timing), hint_(hint) {}

void RtuFramer::feed(const uint8_t* data, size_t len, int64_t nowUs, std::vector<Frame>& out) {
  if (len == 0) {
    poll(nowUs, out);
    return;
  }
  RtuCore core{timing_, hint_, buffer_, bufferOffset_, chunkTimes_, out};
  if (!buffer_.empty()) core.settle(nowUs - lastUs_, false);
  if (buffer_.empty()) {
    bufferOffset_ = fedBytes_;
    chunkTimes_.clear();
  }
  chunkTimes_.emplace_back(fedBytes_, nowUs);
  buffer_.insert(buffer_.end(), data, data + len);
  fedBytes_ += len;
  lastUs_ = nowUs;
  core.extract();
  core.bound();
}

void RtuFramer::poll(int64_t nowUs, std::vector<Frame>& out) {
  if (buffer_.empty()) return;
  RtuCore{timing_, hint_, buffer_, bufferOffset_, chunkTimes_, out}.settle(nowUs - lastUs_, false);
}

void RtuFramer::flush(int64_t nowUs, std::vector<Frame>& out) {
  if (buffer_.empty()) return;
  RtuCore{timing_, hint_, buffer_, bufferOffset_, chunkTimes_, out}.settle(nowUs - lastUs_, true);
}

void RtuFramer::reset() {
  buffer_.clear();
  chunkTimes_.clear();
  bufferOffset_ = fedBytes_;
}

namespace {

struct MbapClass {
  FrameStatus status;
  Role role;
  std::string reason;
};

MbapClass hintedRole(Role hint) {
  return {FrameStatus::Ok, hint, hint == Role::Undetermined ? "请求/响应未判定" : ""};
}

// Status and role of a complete MBAP frame from its PDU (FC + data, n >= 1).
MbapClass classifyMbap(const uint8_t* p, size_t n, Role hint) {
  const uint8_t fc = p[0];
  if (!isSupportedFunction(fc & 0x7F))
    return {FrameStatus::Ok, Role::Undetermined, "功能码 " + hex2(fc) + " 不受支持，请求/响应未判定"};
  if (fc & 0x80) {
    if (n != 2)
      return {FrameStatus::Malformed, Role::Undetermined,
              "PDU 长度 " + num(n) + " 字节不符合异常应答格式（应为 2 字节）"};
    if (p[1] == 0) return {FrameStatus::Malformed, Role::Response, "异常码为 0"};
    return {FrameStatus::Ok, Role::Response, ""};
  }
  bool req = false, rsp = false;
  if (fc == kWriteSingleCoil || fc == kWriteSingleRegister) {
    req = rsp = n == 5;
  } else if (fc <= kReadInputRegisters) {
    req = n == 5;
    rsp = n >= 2 && n == 2 + size_t{p[1]};
  } else {
    req = n >= 6 && n == 6 + size_t{p[5]};
    rsp = n == 5;
  }
  if (!req && !rsp)
    return {FrameStatus::Malformed, Role::Undetermined,
            "PDU 长度 " + num(n) + " 字节不符合功能码 " + hex2(fc) + " 的请求或应答格式"};
  if (req && rsp) {
    const std::string reqError = pduStructureError(p, n, true);
    const std::string rspError = pduStructureError(p, n, false);
    if (reqError.empty() && rspError.empty()) return hintedRole(hint);
    if (reqError.empty()) return {FrameStatus::Ok, Role::Request, ""};
    if (rspError.empty()) return {FrameStatus::Ok, Role::Response, ""};
    return {FrameStatus::Malformed, hint, hint == Role::Response ? rspError : reqError};
  }
  const Role role = req ? Role::Request : Role::Response;
  std::string err = pduStructureError(p, n, req);
  if (!err.empty()) return {FrameStatus::Malformed, role, std::move(err)};
  return {FrameStatus::Ok, role, ""};
}

// Works on the private state of one MbapFramer. Invariants: offset + buf.size() is the
// stream offset of the next byte; junk (if any) ends right before buf.
struct MbapCore {
  Role hint;
  std::vector<uint8_t>& buf;
  std::vector<uint8_t>& junk;
  uint64_t& offset;
  uint64_t& junkOffset;
  int64_t& junkFirstUs;
  ChunkTimes& chunks;
  std::vector<Frame>& out;

  void prune() { pruneChunks(chunks, junk.empty() ? offset : junkOffset); }

  void emitJunk() {
    if (junk.empty()) return;
    Frame f;
    f.transport = Transport::Tcp;
    f.bytes.swap(junk);
    f.streamOffset = junkOffset;
    f.firstUs = junkFirstUs;
    f.lastUs = chunkTimeAt(chunks, junkOffset + f.bytes.size() - 1);
    f.status = FrameStatus::Malformed;
    f.role = Role::Undetermined;
    f.reason = "无效的 MBAP 头";
    out.push_back(std::move(f));
  }

  // The byte at buf[pos] (stream offset offset + pos) cannot start a frame.
  void slide(size_t pos) {
    if (junk.empty()) {
      junkOffset = offset + pos;
      junkFirstUs = chunkTimeAt(chunks, junkOffset);
    }
    junk.push_back(buf[pos]);
    if (junk.size() >= kMaxTcpAdu) emitJunk();
  }

  void emitFrame(size_t pos, size_t total) {
    const uint8_t* h = buf.data() + pos;
    Frame f;
    f.transport = Transport::Tcp;
    f.bytes.assign(h, h + total);
    f.streamOffset = offset + pos;
    f.firstUs = chunkTimeAt(chunks, f.streamOffset);
    f.lastUs = chunkTimeAt(chunks, f.streamOffset + total - 1);
    f.transactionId = be16(h);
    f.unitId = h[6];
    f.functionCode = h[7];
    f.pdu.assign(h + 7, h + total);
    MbapClass c = classifyMbap(f.pdu.data(), f.pdu.size(), hint);
    f.status = c.status;
    f.role = c.role;
    f.reason = std::move(c.reason);
    out.push_back(std::move(f));
  }

  void extract() {
    const size_t n = buf.size();
    size_t pos = 0;
    while (n - pos >= 4) {
      const uint8_t* h = buf.data() + pos;
      if (be16(h + 2) != 0) {
        slide(pos++);
        continue;
      }
      if (n - pos < 6) break;
      const size_t len = be16(h + 4);
      if (len < 2 || len > kMaxTcpAdu - 6) {
        slide(pos++);
        continue;
      }
      if (n - pos < 6 + len) break;
      emitJunk();
      emitFrame(pos, 6 + len);
      pos += 6 + len;
    }
    buf.erase(buf.begin(), at(buf, pos));
    offset += pos;
    prune();
  }

  // The partial frame in buf went silent (junk must be emitted first).
  void emitStale() {
    if (buf.empty()) return;
    std::string reason = "帧不完整：已收 " + num(buf.size()) + " 字节";
    if (buf.size() >= 6) reason += "，应为 " + num(6 + size_t{be16(buf.data() + 4)}) + " 字节";
    Frame f;
    f.transport = Transport::Tcp;
    f.streamOffset = offset;
    f.firstUs = chunkTimeAt(chunks, offset);
    f.lastUs = chunkTimeAt(chunks, offset + buf.size() - 1);
    f.status = FrameStatus::Stale;
    f.role = Role::Undetermined;
    f.reason = std::move(reason);
    offset += buf.size();
    f.bytes.swap(buf);
    out.push_back(std::move(f));
    prune();
  }
};

}  // namespace

MbapFramer::MbapFramer(Role hint, int64_t staleUs) : hint_(hint), staleUs_(staleUs) {}

void MbapFramer::feed(const uint8_t* data, size_t len, int64_t nowUs, std::vector<Frame>& out) {
  if (len == 0) {
    poll(nowUs, out);
    return;
  }
  MbapCore core{hint_, buffer_, junk_, bufferOffset_, junkOffset_, junkFirstUs_, chunkTimes_, out};
  if ((!buffer_.empty() || !junk_.empty()) && nowUs - lastUs_ >= staleUs_) {
    core.emitJunk();
    core.emitStale();
  }
  if (buffer_.empty() && junk_.empty()) {
    bufferOffset_ = junkOffset_ = fedBytes_;
    chunkTimes_.clear();
  }
  chunkTimes_.emplace_back(fedBytes_, nowUs);
  buffer_.insert(buffer_.end(), data, data + len);
  fedBytes_ += len;
  lastUs_ = nowUs;
  core.extract();
}

void MbapFramer::poll(int64_t nowUs, std::vector<Frame>& out) {
  MbapCore core{hint_, buffer_, junk_, bufferOffset_, junkOffset_, junkFirstUs_, chunkTimes_, out};
  core.emitJunk();
  if (!buffer_.empty() && nowUs - lastUs_ >= staleUs_) core.emitStale();
  core.prune();
}

void MbapFramer::flush(int64_t /*nowUs*/, std::vector<Frame>& out) {
  MbapCore core{hint_, buffer_, junk_, bufferOffset_, junkOffset_, junkFirstUs_, chunkTimes_, out};
  core.emitJunk();
  core.emitStale();
  core.prune();
}

void MbapFramer::reset() {
  buffer_.clear();
  junk_.clear();
  chunkTimes_.clear();
  bufferOffset_ = junkOffset_ = fedBytes_;
}

}  // namespace edt::modbus
