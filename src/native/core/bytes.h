#pragma once
// Byte-string encodings shared by the REST API, project validation and events.

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace edt::bytes {

// Hex input: every byte is exactly two hex digits; whitespace (space, tab, CR, LF) is
// allowed between bytes only. "00 FF41" -> 00 FF 41; "0 FF", "0FF" and "0x01" are errors.
// Empty or all-whitespace input gives zero bytes. On error returns nullopt and, if
// `error` is given, stores a Chinese message naming the 1-based position.
std::optional<std::vector<uint8_t>> parseHex(std::string_view text, std::string* error = nullptr);

// Standard base64 (RFC 4648 alphabet with '+' and '/'). Length must be a multiple of 4,
// '=' padding only at the end, no whitespace, and unused trailing bits must be zero.
std::optional<std::vector<uint8_t>> parseBase64(std::string_view text, std::string* error = nullptr);

std::string toBase64(const uint8_t* data, size_t len);
inline std::string toBase64(const std::vector<uint8_t>& v) { return toBase64(v.data(), v.size()); }

// Upper-case hex; `spaced` separates bytes with one space ("01 03 0A").
std::string toHex(const uint8_t* data, size_t len, bool spaced = true);
inline std::string toHex(const std::vector<uint8_t>& v, bool spaced = true) {
  return toHex(v.data(), v.size(), spaced);
}

}  // namespace edt::bytes
